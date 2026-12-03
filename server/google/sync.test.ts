import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { seedDemo } from "../../core/seed.ts";
import { Vault } from "../../core/vault.ts";
import { GoogleApiError, type CalendarApi, type EventPage, type GCalendar, type GEvent } from "./api.ts";
import { eventIdFor, GoogleSync } from "./sync.ts";

/** In-memory Google Calendar with etags and sync tokens. */
class FakeGoogle implements CalendarApi {
  calendars = new Map<string, GCalendar & { color?: string }>();
  events = new Map<string, Map<string, GEvent & { seq: number }>>();
  seq = 0;
  calls: string[] = [];
  private bump(cal: string, e: GEvent) {
    const stored = { ...e, seq: ++this.seq, etag: `"${this.seq}"`, updated: new Date().toISOString() };
    this.events.get(cal)!.set(e.id, stored);
    return stored;
  }
  async listCalendars() {
    return [...this.calendars.values()];
  }
  async insertCalendar(summary: string, description: string) {
    const id = `cal${this.calendars.size + 1}@group.calendar.google.com`;
    this.calendars.set(id, { id, summary, description });
    this.events.set(id, new Map());
    this.calls.push(`insertCalendar ${summary}`);
    return { id, summary, description };
  }
  async patchCalendar(id: string, patch: { summary?: string }) {
    Object.assign(this.calendars.get(id)!, patch);
  }
  async setCalendarColor(id: string, bg: string) {
    this.calendars.get(id)!.color = bg;
  }
  private cal(id: string) {
    const c = this.events.get(id);
    if (!c) throw new GoogleApiError("Not Found", 404);
    return c;
  }
  async insertEvent(calendarId: string, event: GEvent) {
    this.calls.push(`insert ${event.summary}`);
    const c = this.cal(calendarId);
    if (c.has(event.id)) throw new GoogleApiError("Duplicate", 409);
    return this.bump(calendarId, { ...event, status: "confirmed" });
  }
  async updateEvent(calendarId: string, eventId: string, event: Partial<GEvent>) {
    this.calls.push(`update ${event.summary}`);
    const c = this.cal(calendarId);
    const old = c.get(eventId);
    if (!old) throw new GoogleApiError("Not Found", 404);
    return this.bump(calendarId, { ...old, ...event, id: eventId });
  }
  async moveEvent(calendarId: string, eventId: string, destination: string) {
    this.calls.push(`move ${eventId}`);
    const from = this.cal(calendarId);
    const e = from.get(eventId)!;
    this.bump(calendarId, { ...e, status: "cancelled" });
    return this.bump(destination, { ...e });
  }
  async deleteEvent(calendarId: string, eventId: string) {
    this.calls.push(`delete ${eventId}`);
    const e = this.cal(calendarId).get(eventId);
    if (!e || e.status === "cancelled") throw new GoogleApiError("Gone", 410);
    this.bump(calendarId, { ...e, status: "cancelled" });
  }
  async listEvents(calendarId: string, opts: { syncToken?: string }): Promise<EventPage> {
    const since = opts.syncToken ? Number(opts.syncToken) : 0;
    const items = [...this.cal(calendarId).values()].filter((e) => e.seq > since);
    return { items, nextSyncToken: String(this.seq) };
  }
  /** Simulate an edit made in Google Calendar (phone, web). */
  editInGoogle(calendarId: string, eventId: string, patch: Partial<GEvent>) {
    const e = this.cal(calendarId).get(eventId)!;
    this.bump(calendarId, { ...e, ...patch });
  }
}

let dir: string;
let vault: Vault;
let google: FakeGoogle;
let sync: GoogleSync;

const findEvent = (title: string) => {
  for (const [calId, evs] of google.events) for (const e of evs.values()) if (e.summary === title && e.status !== "cancelled") return { calId, e };
  return undefined;
};

before(async () => {
  dir = await mkdtemp(join(tmpdir(), "acta-gsync-"));
  vault = new Vault(join(dir, "vault"), { commitDebounceMs: 10 });
  await vault.open({ watchFiles: false });
  await seedDemo(vault);
  google = new FakeGoogle();
  sync = new GoogleSync(vault, google, {
    statePath: join(dir, "state.json"),
    appUrl: "http://localhost:5173",
    isConnected: async () => true,
    isConfigured: () => true,
  });
});

after(async () => {
  await vault.close();
  await rm(dir, { recursive: true, force: true });
});

describe("google sync", () => {
  it("creates one colored calendar per project and an event per block", async () => {
    const status = await sync.syncNow();
    assert.equal(status.lastError, undefined);
    const summaries = [...google.calendars.values()].map((c) => c.summary).sort();
    assert.deepEqual(summaries, ["Acta · Home Office", "Acta · Job Applications", "Acta · Marathon Prep", "Acta · Website Redesign"]);
    const blocks = vault.calendarEvents({ from: "0000", to: "9999" });
    assert.equal(status.events, blocks.length);
    const copy = findEvent("Write landing page copy")!;
    assert.equal(google.calendars.get(copy.calId)!.summary, "Acta · Website Redesign");
    assert.match(google.calendars.get(copy.calId)!.color!, /^#[0-9a-f]{6}$/);
    const acme = findEvent("Prepare for Acme technical interview")!;
    assert.equal(google.calendars.get(acme.calId)!.summary, "Acta · Job Applications");
    assert.match(acme.e.description!, /^Acme · Job Applications/);
  });

  it("does nothing when nothing changed", async () => {
    google.calls = [];
    await sync.syncNow();
    assert.deepEqual(google.calls, []);
  });

  it("pushes a block moved in Acta", async () => {
    const ev = vault.calendarEvents({ from: "0000", to: "9999" }).find((e) => e.title === "Set up analytics")!;
    await vault.moveBlock(ev.pageId, ev.block.id, { start: "2030-02-01T10:00", end: "2030-02-01T11:00" }, "user");
    await sync.syncNow();
    assert.equal(findEvent("Set up analytics")!.e.start!.dateTime, "2030-02-01T10:00:00");
  });

  it("pulls a time change made in Google into the task file", async () => {
    const ev = vault.calendarEvents({ from: "0000", to: "9999" }).find((e) => e.title === "Plan long runs for January")!;
    const g = findEvent("Plan long runs for January")!;
    google.editInGoogle(g.calId, g.e.id, { start: { dateTime: "2030-03-05T07:00:00-08:00" }, end: { dateTime: "2030-03-05T08:30:00-08:00" } });
    google.calls = [];
    await sync.syncNow();
    const moved = vault.calendarEvents({ from: "0000", to: "9999" }).find((e) => e.block.id === ev.block.id)!;
    const local = new Date("2030-03-05T07:00:00-08:00");
    assert.equal(moved.block.start.slice(11), `${String(local.getHours()).padStart(2, "0")}:00`);
    // ...and doesn't echo it back to Google.
    google.calls = [];
    await sync.syncNow();
    assert.deepEqual(google.calls, []);
  });

  it("removes the block when the event is deleted in Google", async () => {
    const g = findEvent("Measure the desk space")!;
    google.editInGoogle(g.calId, g.e.id, { status: "cancelled" });
    await sync.syncNow();
    assert.ok(!vault.calendarEvents({ from: "0000", to: "9999" }).some((e) => e.title === "Measure the desk space"));
    google.calls = [];
    await sync.syncNow();
    assert.deepEqual(google.calls, []);
  });

  it("deletes the event when the block is removed in Acta", async () => {
    const ev = vault.calendarEvents({ from: "0000", to: "9999" }).find((e) => e.title === "Buy new running shoes")!;
    await vault.removeBlock(ev.pageId, ev.block.id, "user");
    await sync.syncNow();
    assert.equal(findEvent("Buy new running shoes"), undefined);
  });

  it("moves the event to another calendar when the task changes project, without losing it", async () => {
    const task = vault.resolvePage("Set up analytics", "tasks");
    await vault.updatePage(task.id, { properties: { projects: ["Home Office"] } }, "user");
    await sync.syncNow();
    const g = findEvent("Set up analytics")!;
    assert.equal(google.calendars.get(g.calId)!.summary, "Acta · Home Office");
    assert.ok(vault.calendarEvents({ from: "0000", to: "9999" }).some((e) => e.title === "Set up analytics"), "block kept");
  });

  it("renames the calendar when the project is renamed, and never duplicates events", async () => {
    const project = vault.resolvePage("Home Office", "projects");
    await vault.updatePage(project.id, { title: "Home Setup" }, "user");
    await sync.syncNow();
    assert.ok([...google.calendars.values()].some((c) => c.summary === "Acta · Home Setup"));
    const ids = [...google.events.values()].flatMap((m) => [...m.values()].filter((e) => e.status !== "cancelled").map((e) => e.id));
    assert.equal(new Set(ids).size, ids.length);
  });

  it("recovers from lost sync state without duplicating", async () => {
    const fresh = new GoogleSync(vault, google, {
      statePath: join(dir, "state-lost.json"),
      isConnected: async () => true,
      isConfigured: () => true,
    });
    const before = [...google.events.values()].reduce((n, m) => n + [...m.values()].filter((e) => e.status !== "cancelled").length, 0);
    const status = await fresh.syncNow();
    assert.equal(status.lastError, undefined);
    const after = [...google.events.values()].reduce((n, m) => n + [...m.values()].filter((e) => e.status !== "cancelled").length, 0);
    assert.equal(after, before);
    assert.equal(google.calendars.size, 4, "reuses the calendars it already made");
  });

  it("uses Google-safe event ids", () => {
    assert.match(eventIdFor("mx6nz3vp-f0ymn4"), /^[a-v0-9]{5,1024}$/);
  });
  it("mirrors each occurrence of a repeating block, and takes one-off changes from Google", async () => {
    const pad = (n: number) => String(n).padStart(2, "0");
    const d = new Date(Date.now() + 2 * 86_400_000);
    const day = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
    const task = vault.resolvePage("Write landing page copy", "tasks");
    const { block } = await vault.scheduleBlock(task.id, { start: `${day}T22:00`, end: `${day}T23:00`, repeat: "weekly" }, "user");
    await sync.syncNow();
    const mine = () => [...google.events.values()].flatMap((m) => [...m.values()]).filter((e) => e.extendedProperties?.private?.actaBlock === block.id && e.status !== "cancelled");
    const count = mine().length;
    assert.ok(count >= 25 && count <= 27, `about 26 weeks ahead, got ${count}`);

    // Move just the second occurrence one hour earlier, in Google.
    const second = mine().sort((a, b) => a.start!.dateTime!.localeCompare(b.start!.dateTime!))[1];
    const calId = [...google.events].find(([, m]) => m.has(second.id))![0];
    const date = second.extendedProperties!.private!.actaOccurrence;
    google.editInGoogle(calId, second.id, { start: { dateTime: `${date}T21:00:00` }, end: { dateTime: `${date}T22:00:00` } });
    await sync.syncNow();
    const ev = vault.calendarEvents({ from: "0000", to: "9999" }).filter((e) => e.block.id === block.id);
    assert.equal(ev.find((e) => e.occurrence === date)!.block.start, `${date}T21:00`);
    assert.ok(ev.filter((e) => e.occurrence !== date).every((e) => e.block.start.endsWith("T22:00")));

    // Delete the third one in Google: that date is skipped in Acta.
    const third = mine().sort((a, b) => a.start!.dateTime!.localeCompare(b.start!.dateTime!))[2];
    const thirdDate = third.extendedProperties!.private!.actaOccurrence;
    google.editInGoogle(calId, third.id, { status: "cancelled" });
    await sync.syncNow();
    assert.ok(!vault.calendarEvents({ from: "0000", to: "9999" }).some((e) => e.block.id === block.id && e.occurrence === thirdDate));

    // Nothing echoes back.
    google.calls = [];
    await sync.syncNow();
    assert.deepEqual(google.calls, []);

    // Stop repeating in Acta: the future occurrences disappear from Google.
    await vault.setRepeat(task.id, block.id, null, "user");
    await sync.syncNow();
    assert.equal(mine().length, 1);
  });
});

/** Google as it really answers with only calendar.app.created: no calendar list. */
class AppCreatedOnlyGoogle extends FakeGoogle {
  async listCalendars(): Promise<GCalendar[]> {
    throw new GoogleApiError("Request had insufficient authentication scopes.", 403);
  }
  async setCalendarColor(): Promise<void> {
    throw new GoogleApiError("Invalid Credentials", 401);
  }
}

describe("google sync with only calendar.app.created", () => {
  it("still creates the calendars and events", async () => {
    const dir2 = await mkdtemp(join(tmpdir(), "acta-gsync-narrow-"));
    const vault2 = new Vault(join(dir2, "vault"), { commitDebounceMs: 10 });
    try {
      await vault2.open({ watchFiles: false });
      await seedDemo(vault2);
      const narrow = new AppCreatedOnlyGoogle();
      const sync2 = new GoogleSync(vault2, narrow, {
        statePath: join(dir2, "state.json"),
        appUrl: "http://localhost:5173",
        isConnected: async () => true,
        isConfigured: () => true,
      });
      const status = await sync2.syncNow();
      assert.equal(status.lastError, undefined);
      assert.equal(narrow.calendars.size, 4);
      assert.equal(status.events, vault2.calendarEvents({ from: "0000", to: "9999" }).length);
      narrow.calls = [];
      await sync2.syncNow();
      assert.deepEqual(narrow.calls, []);
    } finally {
      await vault2.close();
      await rm(dir2, { recursive: true, force: true });
    }
  });
});
