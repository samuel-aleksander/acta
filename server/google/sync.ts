// Two-way sync between Acta's time blocks and Google Calendar.
//
// - Acta → Google: each project gets its own Google calendar ("Acta · Job search"),
//   colored like the project; tasks without a project go to "Acta". Each time block
//   becomes one event whose id is derived from the block id, so it can never be
//   duplicated. Changes are pushed a couple of seconds after they happen.
// - Google → Acta: every minute (and on demand) Acta reads what changed in its own
//   calendars. Moving, resizing or deleting an event updates the task's block.
// - Acta stays the source of truth for titles and projects; Google can change times.
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { CalendarEvent, Color } from "../../core/types.ts";
import type { Vault } from "../../core/vault.ts";
import { appSupportDir, GoogleAuthError } from "./auth.ts";
import { GoogleApiError, type CalendarApi, type GCalendar, type GEvent } from "./api.ts";

/** Same tones as the UI's calendar colors. */
export const COLOR_HEX: Record<Color, string> = {
  gray: "#9b9a97",
  brown: "#a27763",
  orange: "#d9730d",
  yellow: "#cb912f",
  green: "#448361",
  blue: "#337ea9",
  purple: "#9065b0",
  pink: "#c14c8a",
  red: "#d44c47",
};

interface SyncState {
  /** Calendar per group (project page id, or "_none"). */
  calendars: Record<string, { id: string; summary: string; color: string }>;
  syncTokens: Record<string, string>;
  /** What was last written to Google for each block, to skip no-op writes and our own echoes. */
  pushed: Record<string, { calendarId: string; eventId: string; hash: string; etag?: string }>;
  lastSync?: string;
  lastError?: string;
}

export interface SyncStatus {
  configured: boolean;
  connected: boolean;
  syncing: boolean;
  lastSync?: string;
  lastError?: string;
  needsReconnect?: boolean;
  calendars: number;
  events: number;
  clientPath?: string;
}

interface Desired {
  /** Block id, or "blockId@YYYY-MM-DD" for one occurrence of a repeating block. */
  key: string;
  blockId: string;
  occurrence?: string;
  pageId: string;
  group: string;
  calendarSummary: string;
  color: Color;
  event: GEvent;
  hash: string;
}

const NO_GROUP = "_none";
/** Occurrences of repeating blocks are mirrored from 60 days back to 180 days ahead. */
const PAST_DAYS = 60;
const AHEAD_DAYS = 180;
const MARKER = "acta-group:";

/**
 * Google refuses calendar-list calls made with only calendar.app.created: 403 for
 * listing, 401 "Invalid Credentials" for one calendar's entry. The API client has
 * already retried a 401 with a fresh token, so a 401 here is a refusal, not a
 * signed-out user (that surfaces as a GoogleAuthError).
 */
function refusedByScope(e: unknown): boolean {
  return e instanceof GoogleApiError && (e.status === 401 || e.status === 403);
}

/** Google event ids allow a–v and 0–9: hex-encode the block id. */
export function eventIdFor(blockId: string): string {
  return `acta${Buffer.from(blockId, "utf8").toString("hex")}`;
}

function pad(n: number) {
  return String(n).padStart(2, "0");
}

/** Google dateTime (with offset) → Acta local "YYYY-MM-DDTHH:mm". */
export function toLocal(dateTime: string): string {
  const d = new Date(dateTime);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export class GoogleSync {
  private state: SyncState = { calendars: {}, syncTokens: {}, pushed: {} };
  private loaded = false;
  private chain: Promise<unknown> = Promise.resolve();
  private pushTimer: NodeJS.Timeout | null = null;
  private interval: NodeJS.Timeout | null = null;
  private syncing = false;
  private needsReconnect = false;
  private calendarListCache: GCalendar[] | null = null;
  readonly timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;

  constructor(
    private vault: Vault,
    private api: CalendarApi,
    private opts: {
      statePath?: string;
      appUrl?: string;
      isConnected: () => Promise<boolean>;
      isConfigured: () => boolean;
      clientPath?: string;
    },
  ) {}

  private get statePath() {
    const id = createHash("sha256").update(this.vault.root).digest("hex").slice(0, 16);
    return this.opts.statePath ?? join(appSupportDir(), `google-sync-${id}.json`);
  }

  private async load() {
    if (this.loaded) return;
    if (existsSync(this.statePath)) {
      try {
        this.state = { calendars: {}, syncTokens: {}, pushed: {}, ...JSON.parse(await readFile(this.statePath, "utf8")) };
      } catch {
        /* start fresh; ids are deterministic so nothing duplicates */
      }
    }
    this.loaded = true;
  }

  private async save() {
    await mkdir(dirname(this.statePath), { recursive: true });
    await writeFile(this.statePath, JSON.stringify(this.state, null, 2), { mode: 0o600 });
  }

  /** Start background sync: on vault changes (debounced) and every minute. */
  start(): void {
    this.vault.on("change", (ev: { actor: string }) => {
      if (ev.actor !== "google") this.schedule(2000);
    });
    this.interval = setInterval(() => void this.syncNow().catch(() => undefined), 60_000);
    this.interval.unref();
    this.schedule(1500);
  }

  stop(): void {
    if (this.interval) clearInterval(this.interval);
    if (this.pushTimer) clearTimeout(this.pushTimer);
  }

  schedule(ms: number): void {
    if (this.pushTimer) clearTimeout(this.pushTimer);
    this.pushTimer = setTimeout(() => void this.syncNow().catch(() => undefined), ms);
    this.pushTimer.unref();
  }

  async status(): Promise<SyncStatus> {
    await this.load();
    const connected = this.opts.isConfigured() && (await this.opts.isConnected());
    return {
      configured: this.opts.isConfigured(),
      connected,
      syncing: this.syncing,
      lastSync: this.state.lastSync,
      lastError: this.state.lastError,
      needsReconnect: this.needsReconnect || undefined,
      calendars: Object.keys(this.state.calendars).length,
      events: Object.keys(this.state.pushed).length,
      clientPath: this.opts.isConfigured() ? undefined : this.opts.clientPath,
    };
  }

  /** Push Acta's changes, then pull Google's. Runs one at a time. */
  syncNow(): Promise<SyncStatus> {
    const run = async () => {
      await this.load();
      if (!this.opts.isConfigured() || !(await this.opts.isConnected())) return this.status();
      this.syncing = true;
      this.calendarListCache = null;
      try {
        await this.push();
        await this.pull();
        this.state.lastSync = new Date().toISOString();
        this.state.lastError = undefined;
        this.needsReconnect = false;
      } catch (e) {
        this.state.lastError = (e as Error).message;
        this.needsReconnect = e instanceof GoogleAuthError && e.needsReconnect;
        console.warn(`[acta] Google sync: ${(e as Error).message}`);
      } finally {
        this.syncing = false;
        await this.save();
      }
      return this.status();
    };
    const next = this.chain.then(run, run);
    this.chain = next.catch(() => undefined);
    return next;
  }

  /** Google ids of the calendars Acta created. */
  async ownCalendarIds(): Promise<string[]> {
    await this.load();
    return Object.values(this.state.calendars).map((c) => c.id);
  }

  /** Forget the sync state (after disconnecting). Google calendars are left as they are. */
  async reset(): Promise<void> {
    this.state = { calendars: {}, syncTokens: {}, pushed: {} };
    this.loaded = true;
    await this.save();
  }

  // ---------------------------------------------------------------- desired state

  private window() {
    const day = 86_400_000;
    return { from: toLocal(new Date(Date.now() - PAST_DAYS * day).toISOString()), to: toLocal(new Date(Date.now() + AHEAD_DAYS * day).toISOString()) };
  }

  private desired(): Map<string, Desired> {
    const out = new Map<string, Desired>();
    const w = this.window();
    for (const e of this.vault.calendarEvents({ from: "0000", to: "9999" })) {
      // Repeating blocks: only occurrences inside the sync window.
      if (e.occurrence && (e.block.end < w.from || e.block.start > w.to)) continue;
      const d = this.describe(e);
      out.set(d.key, d);
    }
    return out;
  }

  private describe(e: CalendarEvent): Desired {
    const group = e.group?.id ?? NO_GROUP;
    const key = e.occurrence ? `${e.block.id}@${e.occurrence}` : e.block.id;
    const where = [...[...e.path].reverse().map((p) => p.title), e.group?.title].filter(Boolean).join(" · ");
    const link = this.opts.appUrl ? `\n\nOpen in Acta: ${this.opts.appUrl}/#/page/${encodeURIComponent(e.pageId)}` : "";
    const event: GEvent = {
      id: eventIdFor(key),
      summary: e.done ? `✓ ${e.title}` : e.title,
      description: `${where ? `${where}\n` : ""}Scheduled in Acta. Moving or deleting this event updates the task.${link}`,
      start: { dateTime: `${e.block.start}:00`, timeZone: this.timeZone },
      end: { dateTime: `${e.block.end}:00`, timeZone: this.timeZone },
      extendedProperties: { private: { actaPage: e.pageId, actaBlock: e.block.id, ...(e.occurrence ? { actaOccurrence: e.occurrence } : {}) } },
    };
    const hash = createHash("sha1")
      .update(JSON.stringify([group, event.summary, event.description, event.start, event.end]))
      .digest("hex");
    return {
      key,
      blockId: e.block.id,
      occurrence: e.occurrence,
      pageId: e.pageId,
      group,
      calendarSummary: e.group ? `Acta · ${e.group.title}` : "Acta",
      color: e.group ? e.color : "gray",
      event,
      hash,
    };
  }

  // ---------------------------------------------------------------- calendars

  private async ensureCalendar(key: string, summary: string, color: Color): Promise<string> {
    const hex = COLOR_HEX[color];
    let cal = this.state.calendars[key];
    if (!cal) {
      // Reading the calendar list needs more than calendar.app.created, so Google
      // refuses it. Then the calendar can't be recovered and a new one is created.
      this.calendarListCache ??= await this.api.listCalendars().catch((e) => {
        if (refusedByScope(e)) return [];
        throw e;
      });
      const found = this.calendarListCache.find((c) => c.description?.includes(`${MARKER}${key}`));
      const id =
        found?.id ??
        (
          await this.api.insertCalendar(
            summary,
            `Managed by Acta. Moving or deleting events here updates Acta; new events here are ignored.\n${MARKER}${key}`,
            this.timeZone,
          )
        ).id;
      cal = { id, summary: found?.summary ?? summary, color: "" };
      this.state.calendars[key] = cal;
    }
    if (cal.summary !== summary) {
      await this.api.patchCalendar(cal.id, { summary });
      cal.summary = summary;
    }
    if (cal.color !== hex) {
      // Colors live in the calendar list too: with only calendar.app.created Google
      // refuses, and the calendar keeps Google's default color.
      await this.api.setCalendarColor(cal.id, hex, "#ffffff").catch((e) => {
        if (!refusedByScope(e)) throw e;
      });
      cal.color = hex;
    }
    return cal.id;
  }

  // ---------------------------------------------------------------- push

  private async push(): Promise<void> {
    const desired = this.desired();
    for (const d of desired.values()) {
      const prev = this.state.pushed[d.key];
      let calendarId = await this.ensureCalendar(d.group, d.calendarSummary, d.color);
      if (prev && prev.hash === d.hash && prev.calendarId === calendarId) continue;
      let written: GEvent;
      try {
        written = await this.write(prev, calendarId, d);
      } catch (e) {
        // The calendar was deleted in Google: make a new one and try once more.
        if (!(e instanceof GoogleApiError && e.status === 404)) throw e;
        delete this.state.calendars[d.group];
        this.calendarListCache = null;
        calendarId = await this.ensureCalendar(d.group, d.calendarSummary, d.color);
        written = await this.write(undefined, calendarId, d);
      }
      this.state.pushed[d.key] = { calendarId, eventId: d.event.id, hash: d.hash, etag: written.etag };
    }
    const windowStart = this.window().from.slice(0, 10);
    for (const [key, prev] of Object.entries(this.state.pushed)) {
      if (desired.has(key)) continue;
      // Past occurrences that just left the window stay in Google as history.
      const occurrence = key.split("@")[1];
      if (occurrence && occurrence < windowStart) {
        delete this.state.pushed[key];
        continue;
      }
      try {
        await this.api.deleteEvent(prev.calendarId, prev.eventId);
      } catch (e) {
        if (!(e instanceof GoogleApiError && (e.status === 404 || e.status === 410))) throw e;
      }
      delete this.state.pushed[key];
    }
  }

  private async write(prev: SyncState["pushed"][string] | undefined, calendarId: string, d: Desired): Promise<GEvent> {
    const body = { ...d.event, status: "confirmed" as const };
    if (prev && prev.calendarId !== calendarId) {
      try {
        await this.api.moveEvent(prev.calendarId, d.event.id, calendarId); // the task changed project
      } catch (e) {
        if (!(e instanceof GoogleApiError && (e.status === 404 || e.status === 410))) throw e;
        prev = undefined;
      }
    }
    if (prev) {
      try {
        return await this.api.updateEvent(calendarId, d.event.id, body);
      } catch (e) {
        if (!(e instanceof GoogleApiError && (e.status === 404 || e.status === 410))) throw e;
      }
    }
    try {
      return await this.api.insertEvent(calendarId, body);
    } catch (e) {
      // Already exists (e.g. sync state was lost, or it was deleted and comes back): update it.
      if (e instanceof GoogleApiError && e.status === 409) return this.api.updateEvent(calendarId, d.event.id, body);
      throw e;
    }
  }

  // ---------------------------------------------------------------- pull

  private async pull(): Promise<void> {
    // Read every Acta calendar first: an event moved between two of them shows up as
    // cancelled in one and confirmed in the other, and must not count as a deletion.
    const seen = new Map<string, { calendarId: string; item: GEvent }>();
    for (const cal of Object.values(this.state.calendars)) {
      for (const item of await this.changedEvents(cal.id)) {
        const blockId = item.extendedProperties?.private?.actaBlock;
        if (!blockId) continue; // created directly in Google: ignored for now
        const occurrence = item.extendedProperties?.private?.actaOccurrence;
        const key = occurrence ? `${blockId}@${occurrence}` : blockId;
        const prior = seen.get(key);
        if (!prior || prior.item.status === "cancelled") seen.set(key, { calendarId: cal.id, item });
      }
    }
    if (seen.size === 0) return;
    const keyOf = (e: CalendarEvent) => (e.occurrence ? `${e.block.id}@${e.occurrence}` : e.block.id);
    const current = () => new Map(this.vault.calendarEvents({ from: "0000", to: "9999" }).map((e) => [keyOf(e), e]));
    let now = current();
    for (const [key, { calendarId, item }] of seen) {
      const prev = this.state.pushed[key];
      if (prev && item.etag && item.etag === prev.etag) continue; // our own write coming back
      const existing = now.get(key);
      const blockId = item.extendedProperties!.private!.actaBlock;
      const occurrence = existing?.occurrence;
      if (item.status === "cancelled") {
        // Deleted in Google: drop that one occurrence, or the whole (non-repeating) block.
        if (existing && occurrence) await this.vault.skipOccurrence(existing.pageId, blockId, occurrence, "google");
        else if (existing) await this.vault.removeBlock(existing.pageId, blockId, "google");
        delete this.state.pushed[key];
        now = current();
        continue;
      }
      if (!existing || !item.start?.dateTime || !item.end?.dateTime) continue; // gone in Acta, or all-day
      const start = toLocal(item.start.dateTime);
      const end = toLocal(item.end.dateTime);
      if (start !== existing.block.start || end !== existing.block.end) {
        if (occurrence) await this.vault.moveOccurrence(existing.pageId, blockId, occurrence, { start, end }, "google");
        else await this.vault.moveBlock(existing.pageId, blockId, { start, end }, "google");
        now = current();
      }
      // Remember what Google has now, so the next push doesn't echo it back.
      const after = now.get(key);
      if (after) {
        const d = this.describe(after);
        this.state.pushed[key] = { calendarId, eventId: item.id, hash: d.hash, etag: item.etag };
        // Title or project differ from Google? Leave the hash stale so Acta's version is pushed.
        if (item.summary !== d.event.summary || calendarId !== this.state.calendars[d.group]?.id) this.state.pushed[key].hash = "";
      }
    }
  }

  private async changedEvents(calendarId: string): Promise<GEvent[]> {
    const items: GEvent[] = [];
    let pageToken: string | undefined;
    let syncToken: string | undefined = this.state.syncTokens[calendarId];
    for (;;) {
      let page;
      try {
        page = await this.api.listEvents(calendarId, { syncToken, pageToken });
      } catch (e) {
        if (e instanceof GoogleApiError && e.status === 410 && syncToken) {
          // Sync token expired: start over with a full read.
          syncToken = undefined;
          delete this.state.syncTokens[calendarId];
          items.length = 0;
          pageToken = undefined;
          continue;
        }
        if (e instanceof GoogleApiError && e.status === 404) return []; // calendar deleted; push recreates it
        throw e;
      }
      items.push(...page.items);
      if (page.nextPageToken) {
        pageToken = page.nextPageToken;
        continue;
      }
      if (page.nextSyncToken) this.state.syncTokens[calendarId] = page.nextSyncToken;
      return items;
    }
  }
}
