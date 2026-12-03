// Your other Google calendars, shown read-only on Acta's calendar.
//
// Nothing here touches the vault: events are fetched for the range on screen and
// kept in memory for a minute. Which calendars to show is a local preference;
// by default, the ones you show in Google Calendar itself. Acta's own calendars
// are left out, since their events are already on the calendar as tasks.
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { GoogleApiError, type CalendarReadApi, type GCalendar, type GEvent } from "./api.ts";
import { toLocal } from "./sync.ts";

export interface GoogleCalendarInfo {
  id: string;
  name: string;
  /** Hex color, as in Google Calendar. */
  color: string;
  primary: boolean;
  shown: boolean;
}

export interface GoogleEventView {
  id: string;
  calendarId: string;
  calendar: string;
  title: string;
  /** Timed: local "YYYY-MM-DDTHH:mm". All-day: "YYYY-MM-DD", end exclusive. */
  start: string;
  end: string;
  allDay: boolean;
  color: string;
  location?: string;
  link?: string;
}

const LIST_TTL = 5 * 60_000;
const EVENTS_TTL = 60_000;
const DEFAULT_COLOR = "#039be5";

/** Google says no: the read permissions weren't granted. */
function refused(e: unknown): boolean {
  return e instanceof GoogleApiError && (e.status === 401 || e.status === 403);
}

export class GoogleOverlay {
  private prefs: { shown?: string[] } | null = null;
  private list: { at: number; calendars: GCalendar[] } | null = null;
  private cache = new Map<string, { at: number; events: GEvent[] }>();

  constructor(
    private api: CalendarReadApi,
    private opts: {
      statePath: string;
      canRead: () => Promise<boolean>;
      /** Calendars Acta created (their events are tasks already). */
      ownCalendarIds: () => Promise<string[]>;
    },
  ) {}

  /** Forget cached calendars and events, e.g. after connecting another account. */
  reset(): void {
    this.list = null;
    this.cache.clear();
  }

  private async loadPrefs() {
    if (this.prefs) return this.prefs;
    this.prefs = {};
    if (existsSync(this.opts.statePath)) {
      try {
        this.prefs = JSON.parse(await readFile(this.opts.statePath, "utf8"));
      } catch {
        /* back to the default */
      }
    }
    return this.prefs!;
  }

  private async others(): Promise<GCalendar[]> {
    if (!this.list || Date.now() - this.list.at > LIST_TTL) {
      this.list = { at: Date.now(), calendars: await this.api.listCalendars() };
    }
    const own = new Set(await this.opts.ownCalendarIds());
    return this.list.calendars.filter((c) => !own.has(c.id) && !c.description?.includes("acta-group:"));
  }

  /** Your calendars and which of them Acta shows. canRead is false until you allow it. */
  async calendars(): Promise<{ canRead: boolean; calendars: GoogleCalendarInfo[] }> {
    if (!(await this.opts.canRead())) return { canRead: false, calendars: [] };
    let cals: GCalendar[];
    try {
      cals = await this.others();
    } catch (e) {
      if (refused(e)) return { canRead: false, calendars: [] };
      throw e;
    }
    const { shown } = await this.loadPrefs();
    return {
      canRead: true,
      calendars: cals
        .map((c) => ({
          id: c.id,
          name: c.summaryOverride ?? c.summary ?? c.id,
          color: c.backgroundColor ?? DEFAULT_COLOR,
          primary: !!c.primary,
          shown: shown ? shown.includes(c.id) : !!c.selected,
        }))
        .sort((a, b) => Number(b.primary) - Number(a.primary) || a.name.localeCompare(b.name)),
    };
  }

  async setShown(ids: string[]): Promise<void> {
    this.prefs = { shown: [...new Set(ids)] };
    await mkdir(dirname(this.opts.statePath), { recursive: true });
    await writeFile(this.opts.statePath, JSON.stringify(this.prefs, null, 2), { mode: 0o600 });
  }

  /** Events of the shown calendars between two local times ("YYYY-MM-DDTHH:mm"). */
  async events(from: string, to: string): Promise<GoogleEventView[]> {
    const { canRead, calendars } = await this.calendars();
    if (!canRead) return [];
    const timeMin = new Date(`${from}:00`).toISOString();
    const timeMax = new Date(`${to}:00`).toISOString();
    const shown = calendars.filter((c) => c.shown);
    const perCalendar = await Promise.all(
      shown.map(async (cal) => {
        const key = `${cal.id}|${timeMin}|${timeMax}`;
        let hit = this.cache.get(key);
        if (!hit || Date.now() - hit.at > EVENTS_TTL) {
          try {
            hit = { at: Date.now(), events: await this.api.eventsBetween(cal.id, timeMin, timeMax) };
          } catch (e) {
            // One unreadable calendar (removed, or access withdrawn) shouldn't hide the rest.
            if (e instanceof GoogleApiError && [401, 403, 404, 410].includes(e.status)) return [];
            throw e;
          }
          this.cache.set(key, hit);
        }
        return hit.events.flatMap((e) => view(e, cal));
      }),
    );
    // Keep the cache from growing while you page through weeks.
    for (const [k, v] of this.cache) if (Date.now() - v.at > EVENTS_TTL * 5) this.cache.delete(k);
    return perCalendar.flat();
  }
}

function view(e: GEvent, cal: GoogleCalendarInfo): GoogleEventView[] {
  if (e.status === "cancelled") return [];
  const allDay = !e.start?.dateTime;
  const start = e.start?.dateTime ? toLocal(e.start.dateTime) : e.start?.date;
  const end = e.end?.dateTime ? toLocal(e.end.dateTime) : e.end?.date;
  if (!start || !end) return [];
  return [
    {
      id: `${cal.id}|${e.id}`,
      calendarId: cal.id,
      calendar: cal.name,
      // Calendars shared as free/busy only come without a title.
      title: e.summary ?? "Busy",
      start,
      end,
      allDay,
      color: cal.color,
      location: e.location,
      link: e.htmlLink,
    },
  ];
}
