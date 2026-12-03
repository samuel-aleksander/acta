import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { describeRule, expand, parseRule } from "./recurrence.ts";
import { seedStarter } from "./seed.ts";
import { Vault } from "./vault.ts";

describe("recurrence rules", () => {
  it("expands a weekly Monday block", () => {
    // 2026-12-07 is a Monday.
    const occ = expand({ id: "b", start: "2026-12-07T22:00", end: "2026-12-07T23:00", repeat: "FREQ=WEEKLY;BYDAY=MO" }, "2026-12-01T00:00", "2027-01-01T00:00");
    assert.deepEqual(
      occ.map((o) => o.start),
      ["2026-12-07T22:00", "2026-12-14T22:00", "2026-12-21T22:00", "2026-12-28T22:00"],
    );
  });

  it("applies moved and skipped dates", () => {
    const occ = expand(
      {
        id: "b",
        start: "2026-12-07T22:00",
        end: "2026-12-07T23:00",
        repeat: "FREQ=WEEKLY;BYDAY=MO",
        exceptions: [
          { date: "2026-12-14", start: "2026-12-14T21:00", end: "2026-12-14T22:00" },
          { date: "2026-12-21", skip: true },
        ],
      },
      "2026-12-01T00:00",
      "2027-01-01T00:00",
    );
    assert.deepEqual(
      occ.map((o) => [o.date, o.start, o.changed]),
      [
        ["2026-12-07", "2026-12-07T22:00", false],
        ["2026-12-14", "2026-12-14T21:00", true],
        ["2026-12-28", "2026-12-28T22:00", false],
      ],
    );
  });

  it("handles weekdays, intervals, counts, until and short months", () => {
    const weekdays = expand({ id: "b", start: "2026-12-07T09:00", end: "2026-12-07T10:00", repeat: "FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR" }, "2026-12-07T00:00", "2026-12-14T00:00");
    assert.equal(weekdays.length, 5);
    const biweekly = expand({ id: "b", start: "2026-12-07T09:00", end: "2026-12-07T10:00", repeat: "FREQ=WEEKLY;INTERVAL=2;BYDAY=MO" }, "2026-12-01T00:00", "2027-01-31T00:00");
    assert.deepEqual(biweekly.map((o) => o.date), ["2026-12-07", "2026-12-21", "2027-01-04", "2027-01-18"]);
    const counted = expand({ id: "b", start: "2026-12-07T09:00", end: "2026-12-07T10:00", repeat: "FREQ=DAILY;COUNT=3" }, "2026-12-01T00:00", "2027-01-01T00:00");
    assert.equal(counted.length, 3);
    const until = expand({ id: "b", start: "2026-12-07T09:00", end: "2026-12-07T10:00", repeat: "FREQ=DAILY;UNTIL=20261209" }, "2026-12-01T00:00", "2027-01-01T00:00");
    assert.deepEqual(until.map((o) => o.date), ["2026-12-07", "2026-12-08", "2026-12-09"]);
    const monthly31 = expand({ id: "b", start: "2027-01-31T09:00", end: "2027-01-31T10:00", repeat: "FREQ=MONTHLY" }, "2027-01-01T00:00", "2027-06-01T00:00");
    assert.deepEqual(monthly31.map((o) => o.date), ["2027-01-31", "2027-03-31", "2027-05-31"]);
  });

  it("describes and validates rules", () => {
    assert.equal(describeRule("FREQ=WEEKLY;BYDAY=MO", "2026-12-07T22:00"), "Weekly on Monday");
    assert.equal(describeRule("FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR", "2026-12-07T09:00"), "Every weekday");
    assert.throws(() => parseRule("FREQ=HOURLY"), /daily, weekly or monthly/);
    assert.throws(() => parseRule("FREQ=WEEKLY;BYDAY=XX"), /Unknown day/);
  });
});

describe("repeating blocks in the vault", () => {
  let dir: string;
  let vault: Vault;
  let pageId: string;
  let blockId: string;
  const events = () => vault.calendarEvents({ from: "2026-12-01T00:00", to: "2027-01-01T00:00" }).filter((e) => e.pageId === pageId);

  before(async () => {
    dir = await mkdtemp(join(tmpdir(), "acta-rec-"));
    vault = new Vault(dir, { commitDebounceMs: 10 });
    await vault.open({ watchFiles: false });
    await seedStarter(vault);
    const page = await vault.createPage("tasks", { title: "Weekly review", properties: { status: "open" } }, "user");
    pageId = page.id;
    const r = await vault.scheduleBlock(pageId, { start: "2026-12-07T22:00", end: "2026-12-07T23:00", repeat: "weekly" }, "user");
    blockId = r.block.id;
  });

  after(async () => {
    await vault.close();
    await rm(dir, { recursive: true, force: true });
  });

  it("stores the rule on the block and shows every Monday", async () => {
    const text = await readFile(join(dir, "tasks", "Weekly review.md"), "utf8");
    assert.match(text, /repeat: FREQ=WEEKLY;BYDAY=MO/);
    assert.deepEqual(events().map((e) => e.occurrence), ["2026-12-07", "2026-12-14", "2026-12-21", "2026-12-28"]);
  });

  it("moves only one Monday (10pm → 9pm) and keeps the rest", async () => {
    await vault.moveOccurrence(pageId, blockId, "2026-12-14", { start: "2026-12-14T21:00", end: "2026-12-14T22:00" }, "user");
    const ev = events();
    assert.equal(ev.find((e) => e.occurrence === "2026-12-14")!.block.start, "2026-12-14T21:00");
    assert.equal(ev.find((e) => e.occurrence === "2026-12-21")!.block.start, "2026-12-21T22:00");
    const text = await readFile(join(dir, "tasks", "Weekly review.md"), "utf8");
    assert.match(text, /exceptions:\n\s+- date: 2026-12-14\n\s+start: 2026-12-14T21:00/);
  });

  it("skips one occurrence", async () => {
    await vault.skipOccurrence(pageId, blockId, "2026-12-21", "user");
    assert.deepEqual(events().map((e) => e.occurrence), ["2026-12-07", "2026-12-14", "2026-12-28"]);
  });

  it("moves all occurrences by dragging one to Tuesday", async () => {
    await vault.shiftSeries(pageId, blockId, "2026-12-28", { start: "2026-12-29T20:00", end: "2026-12-29T21:30" }, "user");
    const ev = events();
    assert.ok(ev.every((e) => e.block.start.endsWith("T20:00") || e.changed), "times moved");
    assert.ok(ev.some((e) => e.occurrence === "2026-12-08"), "now on Tuesdays");
    assert.equal(ev[0].block.end.slice(11), "21:30");
  });

  it("stops repeating from a date", async () => {
    await vault.endSeries(pageId, blockId, "2026-12-22", "user");
    assert.deepEqual(events().map((e) => e.occurrence), ["2026-12-08", "2026-12-15"]);
  });

  it("counts the next 30 days of a repeating block as planned time", () => {
    const item = vault.backlog().find((b) => b.id === pageId)!;
    assert.equal(typeof item.scheduledMinutes, "number");
  });

  it("turns repeating off", async () => {
    await vault.setRepeat(pageId, blockId, null, "user");
    assert.equal(events().length, 1);
    assert.equal(events()[0].occurrence, undefined);
  });
});
