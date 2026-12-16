import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { lineDiff } from "./review.ts";
import { Vault } from "./vault.ts";

let dir: string;
let vault: Vault;

/** Wait until Acta's git commits (and the review list) have caught up. */
const settle = async () => {
  await vault.git.flush();
  await vault.git.flush();
};

before(async () => {
  dir = await mkdtemp(join(tmpdir(), "acta-review-"));
  vault = new Vault(dir, { commitDebounceMs: 10 });
  await vault.open({ watchFiles: false });
  await vault.createDatabase(
    {
      name: "Tasks",
      properties: {
        status: { type: "select", options: [{ value: "todo" }, { value: "done" }] },
        priority: { type: "select", options: [{ value: "low" }, { value: "medium" }, { value: "high" }] },
        projects: { type: "relation", database: "tasks" },
      },
    },
    "user",
  );
  await vault.createPage("tasks", { title: "Write report", properties: { status: "todo", priority: "low" }, body: "Intro\n\nMiddle\n\nEnd\n" }, "user");
  await vault.createPage("tasks", { title: "Linked", properties: { projects: ["Write report"] } }, "user");
  await settle();
});

after(async () => {
  await vault.close();
  await rm(dir, { recursive: true, force: true });
});

const page = (title: string) => vault.resolvePage(title, "tasks");

describe("reviewing Claude's changes", () => {
  it("lists only Claude's changes, with property and text diffs", async () => {
    assert.equal(vault.reviewSummary().count, 0, "your own edits aren't listed");
    const p = page("Write report");
    await vault.updatePage(p.id, { properties: { status: "done" }, body: "Intro\n\nMiddle, longer\n\nEnd\n" }, "claude");
    await settle();
    const [change] = await vault.reviewChanges();
    assert.match(change.message, /Edited "Write report"/);
    assert.equal(vault.reviewSummary().pages[p.id], "edited");
    const file = change.files.find((f) => f.page?.id === p.id)!;
    assert.deepEqual(file.properties, [{ key: "status", name: "Status", before: "todo", after: "done" }]);
    assert.deepEqual(
      file.body.filter((l) => l.op !== "same"),
      [
        { op: "del", text: "Middle" },
        { op: "add", text: "Middle, longer" },
      ],
    );
    assert.equal(file.bodyBefore, "Intro\n\nMiddle\n\nEnd\n");
  });

  it("undoes a change that nothing touched since", async () => {
    const [change] = await vault.reviewChanges();
    await vault.undoChange(change.id);
    const p = vault.getPage(page("Write report").id);
    assert.equal(p.properties.status, "todo");
    assert.equal(p.body, "Intro\n\nMiddle\n\nEnd\n");
    assert.equal(vault.reviewSummary().count, 0);
    await settle();
    assert.ok((await vault.history(3)).some((c) => c.subject.startsWith("Undo Claude's change")));
  });

  it("keeps edits made after Claude's change when undoing it", async () => {
    const p = page("Write report");
    await vault.updatePage(p.id, { properties: { status: "done" }, body: "Claude's intro\n\nMiddle\n\nEnd\n" }, "claude");
    await settle();
    await vault.updatePage(p.id, { properties: { priority: "high" }, body: "Claude's intro\n\nMiddle\n\nEnd, edited by me\n" }, "user");
    const [change] = await vault.reviewChanges();
    await vault.undoChange(change.id);
    const now = vault.getPage(p.id);
    assert.equal(now.properties.status, "todo");
    assert.equal(now.properties.priority, "high");
    assert.equal(now.body, "Intro\n\nMiddle\n\nEnd, edited by me\n");
  });

  it("has nothing to take back when you already reverted it by hand", async () => {
    const p = page("Write report");
    await vault.updatePage(p.id, { properties: { status: "done" } }, "claude");
    await settle();
    await vault.updatePage(p.id, { properties: { status: "todo" } }, "user");
    const [change] = await vault.reviewChanges();
    await vault.undoChange(change.id);
    assert.equal(vault.getPage(p.id).properties.status, "todo");
    assert.equal(vault.reviewSummary().count, 0);
  });

  it("refuses to undo when the same thing changed again since, and changes nothing", async () => {
    const p = page("Write report");
    assert.equal(p.properties.priority, "high");
    await vault.updatePage(p.id, { properties: { priority: "low" } }, "claude");
    await settle();
    await vault.updatePage(p.id, { properties: { priority: "medium" } }, "user");
    const before = await readFile(join(dir, "tasks", "Write report.md"), "utf8");
    const [clash] = await vault.reviewChanges();
    await assert.rejects(vault.undoChange(clash.id), /Can't undo this change: "Write report": Priority changed again since/);
    assert.equal(await readFile(join(dir, "tasks", "Write report.md"), "utf8"), before);
    assert.equal(vault.reviewSummary().count, 1, "it stays listed");
    await vault.keepChange(clash.id);
    assert.equal(vault.reviewSummary().count, 0);
  });

  it("undoing a page Claude created puts it in the trash", async () => {
    const created = await vault.createPage("tasks", { title: "Claude's idea" }, "claude");
    await settle();
    assert.equal(vault.reviewSummary().pages[created.id], "created");
    const [change] = await vault.reviewChanges();
    assert.equal(change.pages[0].created, true);
    await vault.undoChange(change.id);
    assert.throws(() => vault.getPage(created.id));
    assert.ok((await readdir(join(dir, ".trash", "tasks"))).some((n) => n.startsWith("Claude's idea")));
  });

  it("undoing a deletion brings the page back with the same id", async () => {
    const p = page("Linked");
    await vault.deletePage(p.id, "claude");
    await settle();
    const [change] = await vault.reviewChanges();
    assert.equal(change.files[0].status, "deleted");
    await vault.undoChange(change.id);
    assert.equal(vault.getPage(p.id).title, "Linked");
  });

  it("undoing a rename moves the page back and restores links to it", async () => {
    const p = page("Write report");
    await vault.updatePage(p.id, { title: "Final report" }, "claude");
    await settle();
    assert.match(await readFile(join(dir, "tasks", "Linked.md"), "utf8"), /\[\[Final report\]\]/);
    const [change] = await vault.reviewChanges();
    assert.deepEqual(change.files.find((f) => f.rename)?.rename, { before: "Write report", after: "Final report" });
    await vault.undoChange(change.id);
    assert.equal(vault.getPage(p.id).title, "Write report");
    assert.ok(!existsSync(join(dir, "tasks", "Final report.md")));
    assert.match(await readFile(join(dir, "tasks", "Linked.md"), "utf8"), /\[\[Write report\]\]/);
    assert.equal(vault.getPage(page("Linked").id).relations.projects[0].id, p.id);
  });

  it("undoes schema changes", async () => {
    await vault.addProperty("tasks", { name: "Effort", type: "number" }, "claude");
    await settle();
    const [change] = await vault.reviewChanges();
    assert.deepEqual(change.files[0].schema, ['Added property "Effort" (number)']);
    assert.ok(vault.reviewSummary().databases.includes("tasks"));
    await vault.undoChange(change.id);
    assert.ok(!("effort" in vault.getDatabase("tasks").schema.properties));
  });

  it("remembers what's waiting across restarts", async () => {
    await vault.updatePage(page("Linked").id, { body: "Note from Claude\n" }, "claude");
    await settle();
    const again = new Vault(dir, { commitDebounceMs: 10 });
    await again.open({ watchFiles: false });
    assert.equal(again.reviewSummary().count, 1);
    await again.close();
    await vault.keepChange("all");
    assert.equal(vault.reviewSummary().count, 0);
  });
});

describe("lineDiff", () => {
  it("folds long unchanged stretches", () => {
    const before = Array.from({ length: 20 }, (_, i) => `line ${i}`).join("\n");
    const after = before.replace("line 10", "line ten");
    const d = lineDiff(before, after);
    assert.deepEqual(
      d.map((l) => l.op),
      ["gap", "same", "same", "del", "add", "same", "same", "gap"],
    );
    assert.equal(d[0].count, 8);
  });
});
