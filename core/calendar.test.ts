import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { seedDemo } from "./seed.ts";
import { Vault } from "./vault.ts";

let dir: string;
let vault: Vault;
const today = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};

before(async () => {
  dir = await mkdtemp(join(tmpdir(), "acta-cal-"));
  vault = new Vault(dir, { commitDebounceMs: 10 });
  await vault.open({ watchFiles: false });
  await seedDemo(vault);
});

after(async () => {
  await vault.close();
  await rm(dir, { recursive: true, force: true });
});

describe("calendar", () => {
  it("gives each project its own color", () => {
    const { groups, sources } = vault.calendarSetup();
    assert.deepEqual(sources, [{ database: "tasks", property: "timeBlocks", name: "Tasks" }]);
    const colors = groups.map((g) => g.color);
    assert.equal(new Set(colors).size, colors.length);
    assert.ok(!colors.includes("gray"));
  });

  it("returns today's blocks colored by the task's project", () => {
    const events = vault.calendarEvents({ from: `${today()}T00:00`, to: `${today()}T23:59` });
    const copy = events.find((e) => e.title === "Write landing page copy")!;
    const project = vault.calendarSetup().groups.find((g) => g.title === "Website Redesign")!;
    assert.equal(copy.block.start, `${today()}T09:00`);
    assert.equal(copy.color, project.color);
    assert.equal(copy.group?.id, project.id);
  });

  it("filters events and backlog by project", () => {
    const project = vault.calendarSetup().groups.find((g) => g.title === "Marathon Prep")!;
    const events = vault.calendarEvents({ from: "2000-01-01T00:00", to: "2100-01-01T00:00", group: project.id });
    assert.ok(events.length > 0 && events.every((e) => e.group?.id === project.id));
    const backlog = vault.backlog({ group: project.id });
    assert.deepEqual(backlog.map((b) => b.title).sort(), ["Buy new running shoes", "Plan long runs for January"]);
  });

  it("leaves done tasks out of the backlog", () => {
    assert.ok(!vault.backlog().some((b) => b.title === "Pick a color palette"));
  });

  it("schedules, moves and removes blocks in the task's frontmatter", async () => {
    const task = vault.resolvePage("Measure the desk space", "tasks");
    const { block } = await vault.scheduleBlock(task.id, { start: "2030-01-07T09:00", end: "2030-01-07T09:30" }, "claude");
    let text = await readFile(join(dir, "tasks", "Measure the desk space.md"), "utf8");
    assert.match(text, /  - id: .+\n    start: 2030-01-07T09:00\n    end: 2030-01-07T09:30/);
    await vault.moveBlock(task.id, block.id, { start: "2030-01-08T10:00", end: "2030-01-08T11:00" }, "user");
    text = await readFile(join(dir, "tasks", "Measure the desk space.md"), "utf8");
    assert.match(text, /start: 2030-01-08T10:00/);
    await vault.removeBlock(task.id, block.id, "user");
    text = await readFile(join(dir, "tasks", "Measure the desk space.md"), "utf8");
    assert.doesNotMatch(text, /2030-01-08/);
  });

  it("rejects blocks that end before they start", async () => {
    const task = vault.resolvePage("Measure the desk space", "tasks");
    await assert.rejects(vault.scheduleBlock(task.id, { start: "2030-01-07T10:00", end: "2030-01-07T09:00" }, "user"), /end after it starts/);
  });

  it("sets up the calendar on a vault that doesn't have it yet", async () => {
    const other = await mkdtemp(join(tmpdir(), "acta-cal-"));
    const v = new Vault(other, { commitDebounceMs: 10 });
    try {
      await v.open({ watchFiles: false });
      await v.createDatabase({ name: "Projects", properties: { status: { type: "status", options: [{ value: "active" }, { value: "done" }] } } }, "user");
      await v.createDatabase({ name: "Tasks", properties: { projects: { type: "relation", database: "projects" } } }, "user");
      await v.createPage("projects", { title: "A" }, "user");
      await v.createPage("projects", { title: "B" }, "user");
      const setup = await v.setupCalendar("tasks", "user");
      assert.equal(setup.sources[0].property, "timeBlocks");
      assert.equal(setup.groups.length, 2);
      assert.notEqual(setup.groups[0].color, setup.groups[1].color);
    } finally {
      await v.close();
      await rm(other, { recursive: true, force: true });
    }
  });
  it("follows layers up to the project for color, grouping and breadcrumbs", () => {
    const project = vault.calendarSetup().groups.find((g) => g.title === "Job Applications")!;
    const item = vault.backlog().find((b) => b.title === "Prepare for Acme technical interview")!;
    assert.equal(item.color, project.color);
    assert.equal(item.group?.title, "Job Applications");
    assert.deepEqual(item.path.map((x) => x.title), ["Acme"]);
    const page = vault.resolvePage("Prepare for Acme technical interview", "tasks");
    assert.deepEqual(page.lineage.map((x) => x.title), ["Job Applications", "Acme"]);
  });

  it("filters by a project or by a layer under it", () => {
    const project = vault.calendarSetup().groups.find((g) => g.title === "Job Applications")!;
    const acme = vault.resolvePage("Acme", "applications");
    assert.deepEqual(vault.backlog({ group: project.id }).map((b) => b.title).sort(), ["Follow up with Globex recruiter", "Prepare for Acme technical interview"]);
    assert.deepEqual(vault.backlog({ group: acme.id }).map((b) => b.title), ["Prepare for Acme technical interview"]);
  });

  it("lets a Parent link to pages in any database and shows them back", () => {
    const acme = vault.resolvePage("Acme", "applications");
    assert.deepEqual(acme.backlinks["tasks.projects"].map((b) => b.title), ["Prepare for Acme technical interview"]);
  });

  it("puts every page of a database under the page it is part of", async () => {
    assert.equal(vault.getDatabase("applications").partOfPage?.title, "Job Applications");
    // A new company with no links at all still lands under Job Applications.
    await vault.createPage("applications", { title: "Initech" }, "user");
    const t = await vault.createPage("tasks", { title: "Research Initech", properties: { projects: ["Initech"], status: "open" } }, "user");
    const item = vault.backlog().find((b) => b.id === t.id)!;
    const project = vault.calendarSetup().groups.find((g) => g.title === "Job Applications")!;
    assert.equal(item.color, project.color);
    assert.deepEqual(vault.getPage(t.id).lineage.map((x) => x.title), ["Job Applications", "Initech"]);
  });

  it("lets a page's own links win over its database's", async () => {
    await vault.addProperty("applications", { name: "Project", type: "relation", database: "projects" }, "user");
    const acme = vault.resolvePage("Acme", "applications");
    await vault.updatePage(acme.id, { properties: { project: ["Home Office"] } }, "user");
    const item = vault.backlog().find((b) => b.title === "Prepare for Acme technical interview")!;
    assert.equal(item.group?.title, "Home Office");
    await vault.updatePage(acme.id, { properties: { project: null } }, "user");
    assert.equal(vault.backlog().find((b) => b.title === "Prepare for Acme technical interview")!.group?.title, "Job Applications");
  });

  it("keeps the database link when the project is renamed", async () => {
    const project = vault.resolvePage("Job Applications", "projects");
    await vault.updatePage(project.id, { title: "Job Search" }, "user");
    assert.equal(vault.getDatabase("applications").schema.partOf, "[[Job Search]]");
    assert.equal(vault.getDatabase("applications").partOfPage?.title, "Job Search");
    await vault.updatePage(project.id, { title: "Job Applications" }, "user");
  });
});
