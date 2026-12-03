import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { GoogleApiError, type CalendarReadApi, type GCalendar, type GEvent } from "./api.ts";
import { GoogleOverlay } from "./overlay.ts";

// The expected local times below are Pacific.
process.env.TZ = "America/Los_Angeles";

class FakeRead implements CalendarReadApi {
  calls: string[] = [];
  refuse = false;
  calendars: GCalendar[] = [
    { id: "me@example.com", summary: "me@example.com", primary: true, selected: true, backgroundColor: "#7986cb" },
    { id: "work", summary: "Work", summaryOverride: "Job", selected: true, backgroundColor: "#33b679" },
    { id: "holidays", summary: "Holidays", selected: false },
    { id: "acta-own", summary: "Acta · Job search", description: "Managed by Acta.\nacta-group:x", selected: true },
    { id: "acta-state", summary: "Acta", selected: true },
  ];
  events: Record<string, GEvent[]> = {
    "me@example.com": [
      { id: "a", summary: "Dentist", start: { dateTime: "2026-12-03T10:00:00-08:00" }, end: { dateTime: "2026-12-03T11:00:00-08:00" }, location: "Main St" },
      { id: "b", summary: "Trip", start: { date: "2026-12-04" }, end: { date: "2026-12-06" } },
      { id: "c", status: "cancelled" },
    ],
    work: [{ id: "d", start: { dateTime: "2026-12-03T14:00:00-08:00" }, end: { dateTime: "2026-12-03T15:00:00-08:00" } }],
    holidays: [{ id: "e", summary: "Holiday", start: { date: "2026-12-05" }, end: { date: "2026-12-06" } }],
  };
  async listCalendars() {
    this.calls.push("list");
    if (this.refuse) throw new GoogleApiError("Request had insufficient authentication scopes.", 403);
    return this.calendars;
  }
  async eventsBetween(calendarId: string) {
    this.calls.push(`events ${calendarId}`);
    return this.events[calendarId] ?? [];
  }
}

let dir: string;
before(async () => {
  dir = await mkdtemp(join(tmpdir(), "acta-overlay-"));
});
after(async () => {
  await rm(dir, { recursive: true, force: true });
});

const make = (api: FakeRead, canRead = true) =>
  new GoogleOverlay(api, {
    statePath: join(dir, `view-${Math.random()}.json`),
    canRead: async () => canRead,
    ownCalendarIds: async () => ["acta-state"],
  });

describe("google overlay", () => {
  it("lists your other calendars, primary first, shown as in Google", async () => {
    const { canRead, calendars } = await make(new FakeRead()).calendars();
    assert.equal(canRead, true);
    assert.deepEqual(
      calendars.map((c) => [c.id, c.name, c.shown]),
      [
        ["me@example.com", "me@example.com", true],
        ["holidays", "Holidays", false],
        ["work", "Job", true],
      ],
    );
  });

  it("shows events of the shown calendars, read once a minute", async () => {
    const api = new FakeRead();
    const overlay = make(api);
    const events = await overlay.events("2026-11-30T00:00", "2026-12-07T00:00");
    assert.deepEqual(
      events.map((e) => [e.title, e.start, e.end, e.allDay, e.calendar]),
      [
        ["Dentist", "2026-12-03T10:00", "2026-12-03T11:00", false, "me@example.com"],
        ["Trip", "2026-12-04", "2026-12-06", true, "me@example.com"],
        ["Busy", "2026-12-03T14:00", "2026-12-03T15:00", false, "Job"],
      ],
    );
    assert.equal(events[0].location, "Main St");
    api.calls = [];
    await overlay.events("2026-11-30T00:00", "2026-12-07T00:00");
    assert.deepEqual(api.calls, []);
  });

  it("remembers which calendars you picked", async () => {
    const api = new FakeRead();
    const path = join(dir, "picked.json");
    const overlay = new GoogleOverlay(api, { statePath: path, canRead: async () => true, ownCalendarIds: async () => [] });
    await overlay.setShown(["holidays"]);
    assert.deepEqual(JSON.parse(await readFile(path, "utf8")), { shown: ["holidays"] });
    const events = await overlay.events("2026-11-30T00:00", "2026-12-07T00:00");
    assert.deepEqual(events.map((e) => e.title), ["Holiday"]);
  });

  it("shows nothing until reading is allowed", async () => {
    const api = new FakeRead();
    assert.deepEqual(await make(api, false).calendars(), { canRead: false, calendars: [] });
    assert.deepEqual(await make(api, false).events("2026-11-30T00:00", "2026-12-07T00:00"), []);
    assert.deepEqual(api.calls, []);
    api.refuse = true;
    assert.deepEqual(await make(api).calendars(), { canRead: false, calendars: [] });
  });
});
