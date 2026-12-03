// A thin Google Calendar REST client, plus the interface the sync engine needs
// (so tests can use an in-memory fake instead of Google).
import type { GoogleAuth } from "./auth.ts";

export interface GCalendar {
  id: string;
  summary?: string;
  /** The name you gave it in Google, if you renamed a shared calendar. */
  summaryOverride?: string;
  description?: string;
  backgroundColor?: string;
  primary?: boolean;
  /** Shown in Google Calendar's own list. */
  selected?: boolean;
}

export interface GEventTime {
  dateTime?: string;
  date?: string;
  timeZone?: string;
}

export interface GEvent {
  id: string;
  status?: "confirmed" | "tentative" | "cancelled";
  etag?: string;
  updated?: string;
  summary?: string;
  description?: string;
  start?: GEventTime;
  end?: GEventTime;
  extendedProperties?: { private?: Record<string, string> };
  location?: string;
  htmlLink?: string;
}

export interface EventPage {
  items: GEvent[];
  nextPageToken?: string;
  nextSyncToken?: string;
}

export class GoogleApiError extends Error {
  constructor(
    message: string,
    public status: number,
  ) {
    super(message);
  }
}

export interface CalendarApi {
  listCalendars(): Promise<GCalendar[]>;
  insertCalendar(summary: string, description: string, timeZone: string): Promise<GCalendar>;
  patchCalendar(id: string, patch: { summary?: string; description?: string }): Promise<void>;
  setCalendarColor(id: string, background: string, foreground: string): Promise<void>;
  insertEvent(calendarId: string, event: GEvent): Promise<GEvent>;
  updateEvent(calendarId: string, eventId: string, event: Partial<GEvent>): Promise<GEvent>;
  moveEvent(calendarId: string, eventId: string, destination: string): Promise<GEvent>;
  deleteEvent(calendarId: string, eventId: string): Promise<void>;
  /** Throws GoogleApiError with status 410 when the sync token is too old. */
  listEvents(calendarId: string, opts: { syncToken?: string; pageToken?: string }): Promise<EventPage>;
}

/** Read-only access to your other calendars (needs the read scopes). */
export interface CalendarReadApi {
  listCalendars(): Promise<GCalendar[]>;
  /** Every event (repeating ones expanded) overlapping timeMin..timeMax (RFC 3339). */
  eventsBetween(calendarId: string, timeMin: string, timeMax: string): Promise<GEvent[]>;
}

const BASE = "https://www.googleapis.com/calendar/v3";
const enc = encodeURIComponent;

export class GoogleCalendarApi implements CalendarApi, CalendarReadApi {
  constructor(private auth: GoogleAuth) {}

  private async request<T>(method: string, path: string, query: Record<string, string> = {}, body?: unknown, retried = false): Promise<T> {
    const token = await this.auth.accessToken(retried);
    const qs = new URLSearchParams(query).toString();
    const res = await fetch(`${BASE}${path}${qs ? `?${qs}` : ""}`, {
      method,
      headers: { authorization: `Bearer ${token}`, ...(body ? { "content-type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (res.status === 401 && !retried) return this.request(method, path, query, body, true);
    if (res.status === 204) return undefined as T;
    const data = (await res.json().catch(() => ({}))) as { error?: { message?: string } };
    if (!res.ok) throw new GoogleApiError(data.error?.message ?? res.statusText, res.status);
    return data as T;
  }

  async listCalendars(): Promise<GCalendar[]> {
    const out: GCalendar[] = [];
    let pageToken: string | undefined;
    do {
      const r = await this.request<{ items?: GCalendar[]; nextPageToken?: string }>("GET", "/users/me/calendarList", {
        maxResults: "250",
        ...(pageToken ? { pageToken } : {}),
      });
      out.push(...(r.items ?? []));
      pageToken = r.nextPageToken;
    } while (pageToken);
    return out;
  }

  insertCalendar(summary: string, description: string, timeZone: string) {
    return this.request<GCalendar>("POST", "/calendars", {}, { summary, description, timeZone });
  }

  async patchCalendar(id: string, patch: { summary?: string; description?: string }) {
    await this.request("PATCH", `/calendars/${enc(id)}`, {}, patch);
  }

  async setCalendarColor(id: string, backgroundColor: string, foregroundColor: string) {
    await this.request("PATCH", `/users/me/calendarList/${enc(id)}`, { colorRgbFormat: "true" }, { backgroundColor, foregroundColor });
  }

  insertEvent(calendarId: string, event: GEvent) {
    return this.request<GEvent>("POST", `/calendars/${enc(calendarId)}/events`, {}, event);
  }

  updateEvent(calendarId: string, eventId: string, event: Partial<GEvent>) {
    return this.request<GEvent>("PUT", `/calendars/${enc(calendarId)}/events/${enc(eventId)}`, {}, event);
  }

  moveEvent(calendarId: string, eventId: string, destination: string) {
    return this.request<GEvent>("POST", `/calendars/${enc(calendarId)}/events/${enc(eventId)}/move`, { destination });
  }

  async deleteEvent(calendarId: string, eventId: string) {
    await this.request("DELETE", `/calendars/${enc(calendarId)}/events/${enc(eventId)}`);
  }

  async eventsBetween(calendarId: string, timeMin: string, timeMax: string): Promise<GEvent[]> {
    const out: GEvent[] = [];
    let pageToken: string | undefined;
    do {
      const r = await this.request<EventPage>("GET", `/calendars/${enc(calendarId)}/events`, {
        timeMin,
        timeMax,
        singleEvents: "true",
        orderBy: "startTime",
        maxResults: "2500",
        ...(pageToken ? { pageToken } : {}),
      });
      out.push(...r.items);
      pageToken = r.nextPageToken;
    } while (pageToken);
    return out;
  }

  listEvents(calendarId: string, opts: { syncToken?: string; pageToken?: string }) {
    return this.request<EventPage>("GET", `/calendars/${enc(calendarId)}/events`, {
      maxResults: "250",
      showDeleted: "true",
      ...(opts.syncToken ? { syncToken: opts.syncToken } : {}),
      ...(opts.pageToken ? { pageToken: opts.pageToken } : {}),
    });
  }
}
