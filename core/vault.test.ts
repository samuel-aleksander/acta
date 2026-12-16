import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { seedDemo } from "./seed.ts";
import type { TreeNode } from "./types.ts";
import { Vault } from "./vault.ts";

let dir: string;
let vault: Vault;

before(async () => {
  dir = await mkdtemp(join(tmpdir(), "acta-test-"));
  vault = new Vault(dir, { commitDebounceMs: 10 });
  await vault.open({ watchFiles: true });
  await seedDemo(vault);
});

after(async () => {
  await vault.close();
  await rm(dir, { recursive: true, force: true });
});

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("vault", () => {
  it("seeds projects and tasks as markdown files with frontmatter", async () => {
    const dbs = vault.listDatabases().map((d) => d.id);
    assert.deepEqual(dbs, ["applications", "projects", "tasks"]);
    const text = await readFile(join(dir, "tasks", "Write landing page copy.md"), "utf8");
    assert.match(text, /^---\nid: /);
    assert.match(text, /projects:\n  - "\[\[Website Redesign\]\]"/);
    assert.match(text, /status: in-progress/);
    assert.match(text, /- \[ \] Headline/);
  });

  it("resolves relations and computes reverse relations", () => {
    const project = vault.resolvePage("Website Redesign", "projects");
    assert.equal(project.backlinks["tasks.projects"].length, 3);
    const task = vault.resolvePage("Write landing page copy", "tasks");
    assert.equal(task.relations.projects[0].id, project.id);
    assert.ok(vault.getDatabase("projects").reverse.some((r) => r.name === "Tasks"));
  });

  it("applies view filters and sorts", () => {
    const open = vault.queryPages("tasks", { view: "Open" });
    assert.ok(open.pages.every((p) => p.properties.status !== "done"));
    assert.equal(open.pages[0].properties.priority, "high");
  });

  it("accepts option labels and adds unknown options", async () => {
    const p = await vault.createPage("tasks", { title: "Try labels", properties: { status: "In progress", tags: ["new-tag"] } }, "user");
    assert.equal(p.properties.status, "in-progress");
    const tags = vault.getDatabase("tasks").schema.properties.tags.options!;
    assert.ok(tags.some((o) => o.value === "new-tag"));
  });

  it("rewrites links everywhere when a page is renamed", async () => {
    const project = vault.resolvePage("Marathon Prep", "projects");
    await vault.updatePage(project.id, { title: "Spring Marathon" }, "user");
    const text = await readFile(join(dir, "tasks", "Buy new running shoes.md"), "utf8");
    assert.match(text, /\[\[Spring Marathon\]\]/);
    assert.equal(vault.getPage(project.id).backlinks["tasks.projects"].length, 2);
  });

  it("renames a property key in every page", async () => {
    const r = await vault.updateProperty("tasks", "timeEstimate", { key: "estimate", name: "Estimate" }, "user");
    assert.ok(r.pagesChanged >= 3);
    const text = await readFile(join(dir, "tasks", "Set up analytics.md"), "utf8");
    assert.match(text, /\nestimate: 45\n/);
    assert.doesNotMatch(text, /timeEstimate/);
  });

  it("converts values when a property changes type", async () => {
    await vault.updateProperty("projects", "area", { type: "text" }, "user");
    assert.equal(vault.resolvePage("Home Office", "projects").properties.area, "Home");
    await vault.updateProperty("projects", "area", { type: "select" }, "user");
    const opts = vault.getDatabase("projects").schema.properties.area.options!.map((o) => o.value);
    assert.deepEqual(opts.sort(), ["Health", "Home", "Work"]);
  });

  it("soft-deletes pages into .trash", async () => {
    const p = vault.resolvePage("Try labels", "tasks");
    const { trashedTo } = await vault.deletePage(p.id, "claude");
    assert.match(trashedTo, /^\.trash\/tasks\/Try labels/);
    assert.throws(() => vault.getPage(p.id));
  });

  it("picks up edits made outside the app", async () => {
    const file = join(dir, "tasks", "Hand written.md");
    await writeFile(file, "---\nstatus: done\n---\n\nWritten in another editor.\n");
    await wait(800);
    const p = vault.resolvePage("Hand written", "tasks");
    assert.equal(p.properties.status, "done");
    assert.ok(p.id, "an id was assigned");
  });

  it("commits changes to the vault's git history", async () => {
    await vault.git.flush();
    await wait(100);
    const log = await vault.history(50);
    assert.ok(log.some((c) => c.author === "Claude (via Acta)" && c.subject.startsWith("Claude: Deleted")));
    assert.ok(log.some((c) => c.author === "You (via Acta)"));
  });

  it("doesn't mistake its own quick successive saves for external edits", async () => {
    const p = vault.resolvePage("Set up analytics", "tasks");
    const events: string[] = [];
    const on = (ev: { actor: string }) => events.push(ev.actor);
    vault.on("change", on);
    await vault.updatePage(p.id, { body: "one" }, "user");
    await vault.updatePage(p.id, { body: "two" }, "user");
    await vault.updatePage(p.id, { properties: { priority: "high" } }, "user");
    await wait(800);
    vault.off("change", on);
    assert.deepEqual(events, ["user", "user", "user"]);
    assert.equal(vault.getPage(p.id).body, "two");
  });

  it("commits changes left over from a session that was killed", async () => {
    const other = await mkdtemp(join(tmpdir(), "acta-test-"));
    try {
      const first = new Vault(other, { commitDebounceMs: 60_000 });
      await first.open({ watchFiles: false });
      await first.createDatabase({ name: "Notes" }, "user"); // pending, never flushed: simulates a kill
      const second = new Vault(other, { commitDebounceMs: 10 });
      await second.open({ watchFiles: false });
      await wait(100);
      await second.git.flush();
      const log = await second.history(5);
      assert.ok(log.some((c) => c.subject.startsWith("Save changes from the previous session")));
      assert.deepEqual(await second.git.uncommittedPaths(), []);
    } finally {
      await rm(other, { recursive: true, force: true });
    }
  });

  it("creates free-standing pages that nest through Parent", async () => {
    const top = await vault.createFreePage({ title: "Reading notes" }, "user");
    assert.equal(top.database, "pages");
    assert.equal(vault.getDatabase("pages").schema.kind, "pages");
    const child = await vault.createFreePage({ title: "Dune", parent: top.id }, "user");
    const grandchild = await vault.createPage("pages", { title: "Chapter 1", properties: { parent: ["Dune"] } }, "claude");
    assert.deepEqual(vault.getPage(grandchild.id).lineage.map((r) => r.title), ["Reading notes", "Dune"]);
    assert.deepEqual(vault.getPage(top.id).backlinks["pages.parent"].map((r) => r.title), ["Dune"]);
    assert.match(await readFile(join(dir, "pages", "Dune.md"), "utf8"), /parent:\n  - "\[\[Reading notes\]\]"/);
    await assert.rejects(vault.createFreePage({ title: "Orphan", parent: "Nope" }, "user"), /No page "Nope"/);
    assert.equal(child.lineage.length, 1);
  });

  it("puts a free page inside a task", async () => {
    const task = vault.resolvePage("Write landing page copy", "tasks");
    const notes = await vault.createFreePage({ title: "Copy drafts", parent: task.id }, "user");
    assert.deepEqual(notes.lineage.map((r) => r.title), ["Website Redesign", "Write landing page copy"]);
    assert.deepEqual(vault.getPage(task.id).backlinks["pages.parent"].map((r) => r.title), ["Copy drafts"]);
  });

  it("builds the sidebar tree from part-of and Parent links", async () => {
    const outline = (n: TreeNode): string => (n.children.length ? `${n.title}(${n.children.map(outline).join(",")})` : n.title);
    const tree = vault.tree();
    assert.deepEqual(tree.pages.map(outline), ["Reading notes(Dune(Chapter 1))"]);
    const projects = tree.databases.find((d) => d.id === "projects")!;
    // Projects (colored) all show; Applications sits inside Job Applications.
    assert.equal(outline(projects.children.find((c) => c.title === "Job Applications")!), "Job Applications(Applications)");
    assert.deepEqual(tree.databases.map((d) => d.id), ["projects", "tasks"]);
    // Tasks only show when something sits inside them.
    assert.deepEqual(tree.databases.find((d) => d.id === "tasks")!.children.map(outline), ["Write landing page copy(Copy drafts)"]);

    // Two databases each part of a page in the other: no endless loop, one ends up on top.
    const a = await vault.createDatabase({ name: "Loop A", id: "loop-a" }, "user");
    const b = await vault.createDatabase({ name: "Loop B", id: "loop-b" }, "user");
    await vault.createPage(a.id, { title: "Page in A" }, "user");
    await vault.createPage(b.id, { title: "Page in B" }, "user");
    await vault.updateDatabase(a.id, { partOf: "Page in B" }, "user");
    await vault.updateDatabase(b.id, { partOf: "Page in A" }, "user");
    const all = (list: TreeNode[]): string[] => list.flatMap((n) => [n.title, ...all(n.children)]);
    const again = vault.tree();
    assert.deepEqual(all([...again.pages, ...again.databases]).filter((t) => t.startsWith("Loop")).sort(), ["Loop A", "Loop B"]);
    await vault.updateDatabase(a.id, { partOf: null }, "user");
  });
});
