import type {
  BacklogItem,
  CalendarEvent,
  CalendarSetup,
  DatabaseInfo,
  Page,
  PageRef,
  PageSummary,
  PropertyDef,
  ReviewChange,
  ReviewSummary,
  SidebarTree,
  TimeBlock,
  ViewDef,
} from "../../core/types.ts";

export type * from "../../core/types.ts";
export { PROPERTY_TYPES, COLORS, ANY_DATABASE } from "../../core/types.ts";

async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(`/api${path}`, {
    method,
    // X-Acta marks requests from this UI (needed for body-less DELETEs; see server/index.ts).
    headers: body !== undefined ? { "content-type": "application/json", "x-acta": "1" } : { "x-acta": "1" },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error((data as { error?: string }).error ?? res.statusText);
  return data as T;
}

const enc = encodeURIComponent;

export const api = {
  databases: () => call<DatabaseInfo[]>("GET", "/databases"),
  /** The sidebar: databases and pages nested by what they are part of. */
  tree: () => call<SidebarTree>("GET", "/tree"),
  database: (db: string) => call<DatabaseInfo>("GET", `/databases/${enc(db)}`),
  createDatabase: (input: { name: string; icon?: string; partOf?: string; properties?: Record<string, PropertyDef> }) => call<DatabaseInfo>("POST", "/databases", input),
  updateDatabase: (db: string, patch: { name?: string; icon?: string | null; partOf?: string | null }) => call<DatabaseInfo>("PATCH", `/databases/${enc(db)}`, patch),
  addProperty: (db: string, def: PropertyDef & { name: string }) => call<{ key: string }>("POST", `/databases/${enc(db)}/properties`, def),
  updateProperty: (db: string, key: string, patch: Partial<PropertyDef> & { key?: string }) =>
    call<{ key: string; pagesChanged: number }>("PATCH", `/databases/${enc(db)}/properties/${enc(key)}`, patch),
  removeProperty: (db: string, key: string) => call<{ pagesChanged: number }>("DELETE", `/databases/${enc(db)}/properties/${enc(key)}`),
  setViews: (db: string, views: ViewDef[]) => call<DatabaseInfo>("PUT", `/databases/${enc(db)}/views`, { views }),
  pages: (db: string, view?: number) =>
    call<{ view?: ViewDef; pages: PageSummary[]; total: number }>("GET", `/databases/${enc(db)}/pages${view !== undefined ? `?view=${view}` : ""}`),
  createFreePage: (input: { title: string; parent?: string; icon?: string }) => call<Page>("POST", "/pages", input),
  createPage: (db: string, input: { title: string; properties?: Record<string, unknown> }) => call<Page>("POST", `/databases/${enc(db)}/pages`, input),
  page: (id: string) => call<Page>("GET", `/pages/${enc(id)}`),
  updatePage: (id: string, input: { title?: string; icon?: string | null; properties?: Record<string, unknown>; body?: string }) =>
    call<Page>("PATCH", `/pages/${enc(id)}`, input),
  deletePage: (id: string) => call<{ trashedTo: string }>("DELETE", `/pages/${enc(id)}`),
  calendarSetup: () => call<CalendarSetup>("GET", "/calendar/setup"),
  setupCalendar: (database: string) => call<CalendarSetup>("POST", "/calendar/setup", { database }),
  calendarEvents: (from: string, to: string, group?: string) =>
    call<CalendarEvent[]>("GET", `/calendar/events?from=${enc(from)}&to=${enc(to)}${group ? `&group=${enc(group)}` : ""}`),
  backlog: (group?: string) => call<BacklogItem[]>("GET", `/calendar/backlog${group ? `?group=${enc(group)}` : ""}`),
  scheduleBlock: (pageId: string, time: { start: string; end: string; repeat?: string }) =>
    call<{ block: TimeBlock }>("POST", `/pages/${enc(pageId)}/blocks`, time),
  /** For a repeating block pass the occurrence date and whether to change "this" one or "all". */
  moveBlock: (pageId: string, blockId: string, time: { start: string; end: string; occurrence?: string; scope?: "this" | "all" }) =>
    call<unknown>("PATCH", `/pages/${enc(pageId)}/blocks/${enc(blockId)}`, time),
  removeBlock: (pageId: string, blockId: string, occurrence?: string, scope?: "this" | "following" | "all") =>
    call<unknown>("DELETE", `/pages/${enc(pageId)}/blocks/${enc(blockId)}${occurrence ? `?occurrence=${enc(occurrence)}&scope=${scope ?? "all"}` : ""}`),
  setRepeat: (pageId: string, blockId: string, repeat: string | null) =>
    call<unknown>("PUT", `/pages/${enc(pageId)}/blocks/${enc(blockId)}/repeat`, { repeat }),
  googleStatus: () => call<GoogleStatus>("GET", "/google/status"),
  googleConnect: (returnTo: string) => call<{ url: string }>("POST", "/google/connect", { returnTo }),
  googleSync: () => call<GoogleStatus>("POST", "/google/sync"),
  googleDisconnect: () => call<GoogleStatus>("POST", "/google/disconnect"),
  /** Your other Google calendars (read-only), and which ones Acta shows. */
  googleCalendars: () => call<GoogleCalendars>("GET", "/google/calendars"),
  setGoogleCalendars: (shown: string[]) => call<GoogleCalendars>("PUT", "/google/calendars", { shown }),
  googleEvents: (from: string, to: string) => call<GoogleEvent[]>("GET", `/google/events?from=${enc(from)}&to=${enc(to)}`),
  /** Claude's changes waiting for review, newest first (optionally only those touching a page). */
  review: (page?: string) => call<ReviewChange[]>("GET", `/review${page ? `?page=${enc(page)}` : ""}`),
  reviewSummary: () => call<ReviewSummary>("GET", "/review/summary"),
  keepChange: (id: string) => call<ReviewSummary>("POST", `/review/${enc(id)}/keep`),
  undoChange: (id: string) => call<ReviewSummary>("POST", `/review/${enc(id)}/undo`),
  keepAll: () => call<ReviewSummary>("POST", "/review/keep-all"),
  undoAll: () => call<{ undone: number; failed: { id: string; message: string; error: string }[] }>("POST", "/review/undo-all"),
  search: (q: string, db?: string) => call<PageRef[]>("GET", `/search?q=${enc(q)}${db ? `&db=${enc(db)}` : ""}`),
};

export function propName(key: string, def?: PropertyDef): string {
  if (def?.name) return def.name;
  const spaced = key.replace(/([a-z])([A-Z])/g, "$1 $2").replace(/[_-]+/g, " ");
  return spaced.charAt(0).toUpperCase() + spaced.slice(1);
}

export interface GoogleStatus {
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

export interface GoogleCalendars {
  /** False until you allow Acta to read your Google calendars. */
  canRead: boolean;
  calendars: { id: string; name: string; color: string; primary: boolean; shown: boolean }[];
}

/** An event from one of your other Google calendars (read-only in Acta). */
export interface GoogleEvent {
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

/** Date -> local "YYYY-MM-DDTHH:mm" (how Acta stores times). */
export function localTime(d: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function formatMinutes(min: number): string {
  if (min < 60) return `${min}m`;
  const h = Math.floor(min / 60);
  const m = min % 60;
  return m ? `${h}h ${m}m` : `${h}h`;
}
