import { useEffect, useMemo, useRef, useState } from "react";
import { describeRule } from "../../core/recurrence.ts";
import { chooseDialog, confirmDialog, notifyError } from "./dialogs.tsx";
import { ClaudeMark } from "./Review.tsx";
import FullCalendar from "@fullcalendar/react";
import timeGridPlugin from "@fullcalendar/timegrid";
import dayGridPlugin from "@fullcalendar/daygrid";
import interactionPlugin, { Draggable } from "@fullcalendar/interaction";
import type { EventClickArg, EventDropArg, EventInput, DateSelectArg, EventContentArg } from "@fullcalendar/core";
import type { EventReceiveArg, EventResizeDoneArg } from "@fullcalendar/interaction";
import {
  api,
  formatMinutes,
  localTime,
  type BacklogItem,
  type CalendarEvent,
  type DatabaseInfo,
  type GoogleCalendars,
  type GoogleEvent,
  type GoogleStatus,
  type PageRef,
} from "./api.ts";
import { formatBlock, formatDate, goPage, Popover, useDocumentTitle } from "./components.tsx";
import { useLive, useLiveQuery } from "./live.tsx";

const GROUP_KEY = "acta.calendar.group";
const VIEW_KEY = "acta.calendar.view";
const GOOGLE_KEY = "acta.calendar.hideGoogle";

function readPref(key: string): string | undefined {
  try {
    return localStorage.getItem(key) ?? undefined;
  } catch {
    return undefined;
  }
}

function writePref(key: string, value?: string) {
  try {
    if (value) localStorage.setItem(key, value);
    else localStorage.removeItem(key);
  } catch {
    /* private mode */
  }
}

async function attempt(fn: () => Promise<unknown>, onError?: () => void) {
  try {
    await fn();
  } catch (e) {
    onError?.();
    notifyError((e as Error).message);
  }
}

export function CalendarView({ databases }: { databases: DatabaseInfo[] }) {
  const { bump } = useLive();
  useDocumentTitle("Calendar");
  const { data: setup } = useLiveQuery(() => api.calendarSetup(), []);
  const [group, setGroup] = useState<string | undefined>(() => readPref(GROUP_KEY));
  const [range, setRange] = useState<{ from: string; to: string } | null>(null);
  const { data: events } = useLiveQuery(
    () => (range ? api.calendarEvents(range.from, range.to, group) : Promise.resolve([] as CalendarEvent[])),
    [range?.from, range?.to, group],
  );
  const { data: backlog } = useLiveQuery(() => api.backlog(group), [group]);
  // Your other Google calendars, read-only. The server keeps them for a minute.
  const [hideGoogle, setHideGoogle] = useState(() => readPref(GOOGLE_KEY) === "1");
  const { data: gcals, reload: reloadGcals } = useLiveQuery(() => api.googleCalendars().catch(() => undefined), []);
  const { data: gevents, reload: reloadGevents } = useLiveQuery(
    () => (range && gcals?.canRead && !hideGoogle ? api.googleEvents(range.from, range.to).catch(() => [] as GoogleEvent[]) : Promise.resolve([] as GoogleEvent[])),
    [range?.from, range?.to, gcals, hideGoogle],
  );
  useEffect(() => {
    const t = window.setInterval(reloadGevents, 60_000);
    return () => window.clearInterval(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const [gdetail, setGdetail] = useState<{ anchor: DOMRect; event: GoogleEvent } | null>(null);
  const [picker, setPicker] = useState<{ anchor: DOMRect; start: string; end: string } | null>(null);
  const [detail, setDetail] = useState<{ anchor: DOMRect; event: CalendarEvent } | null>(null);
  const [query, setQuery] = useState("");
  const backlogRef = useRef<HTMLDivElement>(null);
  const calRef = useRef<FullCalendar>(null);
  const closePicker = () => {
    setPicker(null);
    calRef.current?.getApi().unselect(); // clear the highlighted selection
  };

  // Make backlog items draggable onto the calendar.
  useEffect(() => {
    if (!backlogRef.current) return;
    const d = new Draggable(backlogRef.current, {
      itemSelector: ".backlog-item",
      eventData: (el) => ({
        title: el.getAttribute("data-title") ?? "",
        duration: { minutes: Number(el.getAttribute("data-minutes") ?? 60) },
        extendedProps: { pageId: el.getAttribute("data-id") },
        create: true,
      }),
    });
    return () => d.destroy();
  }, [setup?.sources.length]);

  const fcEvents: EventInput[] = useMemo(
    () =>
      (events ?? []).map((e): EventInput => ({
        id: `${e.pageId}:${e.block.id}:${e.occurrence ?? ""}`,
        title: e.title,
        start: e.block.start,
        end: e.block.end,
        backgroundColor: `var(--${e.color}-bg)`,
        borderColor: `var(--${e.color}-strong)`,
        textColor: `var(--${e.color}-fg)`,
        classNames: e.done ? ["ev-done"] : [],
        extendedProps: { event: e },
      })).concat(
        (hideGoogle ? [] : gevents ?? []).map((g) => ({
          id: `g:${g.id}`,
          title: g.title,
          start: g.start,
          end: g.end,
          allDay: g.allDay,
          editable: false,
          backgroundColor: `color-mix(in srgb, ${g.color} 16%, var(--bg))`,
          borderColor: g.color,
          textColor: "var(--text)",
          classNames: ["ev-google"],
          extendedProps: { google: g },
        })),
      ),
    [events, gevents, hideGoogle],
  );
  const hasAllDay = !hideGoogle && (gevents ?? []).some((g) => g.allDay);

  if (!setup) return <div className="empty muted">Loading…</div>;
  if (setup.sources.length === 0) return <CalendarSetupCard databases={databases} />;

  const groupInfo = setup.groups.find((g) => g.id === group);
  const visibleBacklog = (backlog ?? []).filter((b) => b.title.toLowerCase().includes(query.toLowerCase()));

  const onReceive = (info: EventReceiveArg) => {
    const pageId = info.event.extendedProps.pageId as string;
    const start = info.event.start!;
    const end = info.event.end ?? new Date(start.getTime() + 60 * 60_000);
    info.event.remove(); // the real event comes back from the server
    void attempt(() => api.scheduleBlock(pageId, { start: localTime(start), end: localTime(end) })).then(bump);
  };
  const onMove = async (info: EventDropArg | EventResizeDoneArg) => {
    const e = info.event.extendedProps.event as CalendarEvent;
    const time = { start: localTime(info.event.start!), end: localTime(info.event.end!) };
    let scope: "this" | "all" | undefined;
    if (e.occurrence) {
      // A repeating block: just this date, or the whole series?
      const choice = await chooseDialog(`“${e.title}” repeats (${describeRule(e.block.repeat!, e.block.start).toLowerCase()}). Change:`, [
        { value: "this", label: "Only this event" },
        { value: "all", label: "All events" },
      ]);
      if (!choice) return info.revert();
      scope = choice as "this" | "all";
    }
    await attempt(() => api.moveBlock(e.pageId, e.block.id, { ...time, occurrence: e.occurrence, scope }), info.revert);
    bump();
  };
  const onSelect = (info: DateSelectArg) => {
    const js = info.jsEvent as MouseEvent | null;
    const anchor = js ? new DOMRect(js.clientX, js.clientY, 0, 0) : new DOMRect(window.innerWidth / 2, 200, 0, 0);
    setPicker({ anchor, start: localTime(info.start), end: localTime(info.end) });
  };
  const onClick = (info: EventClickArg) => {
    const g = info.event.extendedProps.google as GoogleEvent | undefined;
    if (g) return setGdetail({ anchor: info.el.getBoundingClientRect(), event: g });
    setDetail({ anchor: info.el.getBoundingClientRect(), event: info.event.extendedProps.event as CalendarEvent });
  };

  return (
    <div className="calendar-page">
      <aside className="backlog">
        <div className="backlog-head">
          <h2>📅 Calendar</h2>
          <select
            className="input"
            value={group ?? ""}
            onChange={(e) => {
              const v = e.target.value || undefined;
              setGroup(v);
              writePref(GROUP_KEY, v);
            }}
          >
            <option value="">All projects</option>
            {setup.groups.map((g) => (
              <option key={g.id} value={g.id}>
                {g.title}
              </option>
            ))}
          </select>
          <GoogleBar
            calendars={gcals}
            hidden={hideGoogle}
            onHiddenChange={(h) => {
              setHideGoogle(h);
              writePref(GOOGLE_KEY, h ? "1" : undefined);
            }}
            onCalendarsChange={() => {
              reloadGcals();
              reloadGevents();
            }}
          />
          {groupInfo && (
            <a className="small muted" href={`#/page/${encodeURIComponent(groupInfo.id)}`}>
              <span className={`swatch s-${groupInfo.color}`} /> Open {groupInfo.title} →
            </a>
          )}
        </div>
        <div className="backlog-label">
          To schedule <span className="muted small">drag onto the calendar</span>
        </div>
        <input className="input" placeholder="Filter tasks…" value={query} onChange={(e) => setQuery(e.target.value)} />
        <div className="backlog-list" ref={backlogRef}>
          {visibleBacklog.map((b) => (
            <BacklogRow key={b.id} item={b} />
          ))}
          {backlog && visibleBacklog.length === 0 && <div className="menu-empty">Nothing open{groupInfo ? ` in ${groupInfo.title}` : ""}.</div>}
        </div>
      </aside>
      <div className="calendar-main">
        <FullCalendar
          ref={calRef}
          plugins={[timeGridPlugin, dayGridPlugin, interactionPlugin]}
          initialView={readPref(VIEW_KEY) ?? "timeGridWeek"}
          headerToolbar={{ left: "prev,next today", center: "title", right: "timeGridDay,timeGridWeek,dayGridMonth" }}
          buttonText={{ today: "Today", day: "Day", week: "Week", month: "Month" }}
          firstDay={1}
          height="100%"
          nowIndicator
          allDaySlot={hasAllDay}
          scrollTime="07:30:00"
          slotDuration="00:30:00"
          snapDuration="00:15:00"
          slotLabelFormat={{ hour: "numeric", minute: "2-digit", meridiem: "short" }}
          editable
          droppable
          selectable
          selectMirror
          events={fcEvents}
          datesSet={(arg) => {
            setRange({ from: localTime(arg.start), to: localTime(arg.end) });
            writePref(VIEW_KEY, arg.view.type);
          }}
          eventReceive={onReceive}
          eventDrop={onMove}
          eventResize={onMove}
          select={onSelect}
          eventClick={onClick}
          eventContent={(arg: EventContentArg) => <EventChip arg={arg} />}
        />
      </div>
      {picker && (
        <TaskPicker
          anchor={picker.anchor}
          items={backlog ?? []}
          label={`${formatBlock({ id: "", start: picker.start, end: picker.end })}`}
          onClose={closePicker}
          onPick={async (item) => {
            await attempt(() => api.scheduleBlock(item.id, { start: picker.start, end: picker.end }));
            closePicker();
            bump();
          }}
        />
      )}
      {gdetail && (
        <Popover anchor={gdetail.anchor} onClose={() => setGdetail(null)} width={280}>
          <div className="pad stack">
            <div className="event-detail-title">
              <span className="swatch" style={{ background: gdetail.event.color }} /> {gdetail.event.title}
            </div>
            <div className="small muted">{formatGoogleTime(gdetail.event)}</div>
            {gdetail.event.location && <div className="small">{gdetail.event.location}</div>}
            <div className="small muted">
              {gdetail.event.calendar} · Google Calendar, read-only
            </div>
            {gdetail.event.link && (
              <div className="row">
                <a className="btn small" href={gdetail.event.link} target="_blank" rel="noopener noreferrer">
                  Open in Google Calendar
                </a>
              </div>
            )}
          </div>
        </Popover>
      )}
      {detail && (
        <Popover anchor={detail.anchor} onClose={() => setDetail(null)} width={280}>
          <div className="pad stack">
            <div className="event-detail-title">
              <span className={`swatch s-${detail.event.color}`} /> {detail.event.title}
            </div>
            <div className="small muted">
              {formatBlock(detail.event.block)}
              {detail.event.changed ? " · moved on its own" : ""}
            </div>
            {where(detail.event) && <div className="small">{where(detail.event)}</div>}
            <RepeatPicker
              event={detail.event}
              onChange={async (repeat) => {
                await attempt(() => api.setRepeat(detail.event.pageId, detail.event.block.id, repeat));
                setDetail(null);
                bump();
              }}
            />
            <div className="row">
              <button className="btn small" onClick={() => goPage(detail.event.pageId)}>
                Open task
              </button>
              <button
                className="btn ghost small danger"
                onClick={async () => {
                  const e = detail.event;
                  let scope: "this" | "following" | "all" = "all";
                  if (e.occurrence) {
                    const choice = await chooseDialog(`Remove “${e.title}” from the calendar:`, [
                      { value: "this", label: "Only this event" },
                      { value: "following", label: "This and following events" },
                      { value: "all", label: "All events", danger: true },
                    ]);
                    if (!choice) return;
                    scope = choice as typeof scope;
                  }
                  await attempt(() => api.removeBlock(e.pageId, e.block.id, e.occurrence, scope));
                  setDetail(null);
                  bump();
                }}
              >
                Remove from calendar
              </button>
            </div>
          </div>
        </Popover>
      )}
    </div>
  );
}

/** "Acme · Job Applications": the layers and the project a page sits under. */
function where(x: { group?: PageRef; path: PageRef[] }): string {
  return [...[...x.path].reverse().map((p) => p.title), x.group?.title].filter(Boolean).join(" · ");
}

/** "Dec 4, 2026 09:00–10:00", or "Dec 4, 2026 · all day" (end date is exclusive). */
function formatGoogleTime(g: GoogleEvent): string {
  if (!g.allDay) return formatBlock({ id: "", start: g.start, end: g.end });
  const last = new Date(`${g.end}T00:00`);
  last.setDate(last.getDate() - 1);
  const lastDay = localTime(last).slice(0, 10);
  return lastDay <= g.start ? `${formatDate(g.start)} · all day` : `${formatDate(g.start)} – ${formatDate(lastDay)} · all day`;
}

function EventChip({ arg }: { arg: EventContentArg }) {
  const g = arg.event.extendedProps.google as GoogleEvent | undefined;
  if (g) {
    return (
      <div className="ev">
        <div className="ev-title">{arg.event.title}</div>
        {!g.allDay && (
          <div className="ev-meta">
            {arg.timeText} · {g.calendar}
          </div>
        )}
      </div>
    );
  }
  const e = arg.event.extendedProps.event as CalendarEvent | undefined;
  return (
    <div className="ev">
      <div className="ev-title">
        {e && <ClaudeMark pageId={e.pageId} />}
        {e?.occurrence && <span className="rep">↻</span>}
        {arg.event.title}
      </div>
      <div className="ev-meta">
        {arg.timeText}
        {e && where(e) ? ` · ${where(e)}` : ""}
      </div>
    </div>
  );
}

function BacklogRow({ item }: { item: BacklogItem }) {
  const minutes = item.estimateMinutes ?? 60;
  return (
    <div className="backlog-item" data-id={item.id} data-title={item.title} data-minutes={minutes} title="Drag onto the calendar">
      <span className={`swatch s-${item.color}`} />
      <div className="backlog-body">
        <a
          className="backlog-title"
          href={`#/page/${encodeURIComponent(item.id)}`}
          onClick={(e) => e.stopPropagation()}
          draggable={false}
        >
          {item.title}
        </a>
        <div className="backlog-meta">
          {where(item) && <span>{where(item)}</span>}
          {item.due && <span>Due {formatDate(item.due)}</span>}
          {item.estimateMinutes ? <span>{formatMinutes(item.estimateMinutes)} est.</span> : null}
          {item.scheduledMinutes > 0 && <span className="scheduled">{formatMinutes(item.scheduledMinutes)} planned</span>}
        </div>
      </div>
    </div>
  );
}

function TaskPicker({
  anchor,
  items,
  label,
  onPick,
  onClose,
}: {
  anchor: DOMRect;
  items: BacklogItem[];
  label: string;
  onPick: (item: BacklogItem) => void;
  onClose: () => void;
}) {
  const [q, setQ] = useState("");
  const matches = items.filter((i) => i.title.toLowerCase().includes(q.toLowerCase())).slice(0, 12);
  return (
    <Popover anchor={anchor} onClose={onClose} width={300}>
      <div className="pad">
        <div className="small muted">Schedule a task for {label}</div>
        <input
          autoFocus
          className="input"
          placeholder="Search tasks…"
          value={q}
          onChange={(e) => setQ(e.target.value)}
          onKeyDown={(e) => e.key === "Enter" && matches[0] && onPick(matches[0])}
        />
      </div>
      <div className="menu-list">
        {matches.map((m) => (
          <div key={m.id} className="menu-item" onClick={() => onPick(m)}>
            <span className={`swatch s-${m.color}`} /> {m.title}
            {where(m) && <span className="muted small"> · {where(m)}</span>}
          </div>
        ))}
        {matches.length === 0 && <div className="menu-empty">No open tasks match.</div>}
      </div>
    </Popover>
  );
}

function CalendarSetupCard({ databases }: { databases: DatabaseInfo[] }) {
  const { bump } = useLive();
  const candidates = databases.filter((d) => Object.values(d.schema.properties).some((p) => p.type === "relation"));
  const [db, setDb] = useState(candidates.find((d) => d.id === "tasks")?.id ?? candidates[0]?.id ?? databases[0]?.id);
  const target = databases.find((d) => d.id === db);
  const rel = target && Object.values(target.schema.properties).find((p) => p.type === "relation");
  const related = rel && databases.find((d) => d.id === rel.database);
  return (
    <div className="setup-card">
      <h2>📅 Set up your calendar</h2>
      <p className="muted">
        Pick the database whose pages you schedule. Acta adds a <b>Time blocks</b> property to it
        {related ? (
          <>
            , and a <b>Color</b> to {related.schema.icon} {related.schema.name} so each one gets its own color on the calendar
          </>
        ) : null}
        .
      </p>
      <div className="row">
        <select className="input" value={db} onChange={(e) => setDb(e.target.value)}>
          {databases.map((d) => (
            <option key={d.id} value={d.id}>
              {d.schema.icon} {d.schema.name}
            </option>
          ))}
        </select>
        <button className="btn primary" disabled={!db} onClick={() => attempt(() => api.setupCalendar(db!)).then(bump)}>
          Turn on calendar
        </button>
      </div>
    </div>
  );
}

function ago(iso?: string): string {
  if (!iso) return "never";
  const s = Math.round((Date.now() - new Date(iso).getTime()) / 1000);
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  return `${Math.round(s / 3600)} h ago`;
}

/** Google Calendar connection and sync status, and which of your calendars to show. */
function GoogleBar({
  calendars,
  hidden,
  onHiddenChange,
  onCalendarsChange,
}: {
  calendars?: GoogleCalendars;
  /** Your Google events are hidden from the calendar (sync goes on). */
  hidden: boolean;
  onHiddenChange: (hidden: boolean) => void;
  onCalendarsChange: () => void;
}) {
  const [pick, setPick] = useState<DOMRect | null>(null);
  const { version } = useLive();
  const [status, setStatus] = useState<GoogleStatus>();
  const [busy, setBusy] = useState(false);
  const refresh = () => api.googleStatus().then(setStatus).catch(() => undefined);
  useEffect(() => {
    void refresh();
    const t = window.setInterval(refresh, 20_000);
    return () => window.clearInterval(t);
  }, [version]);
  useEffect(() => {
    // Pull changes made in Google when the calendar opens.
    api.googleSync().then(setStatus).catch(() => undefined);
  }, []);
  if (!status) return null;
  const act = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    try {
      await fn();
    } catch (e) {
      notifyError((e as Error).message);
    }
    setBusy(false);
    void refresh();
  };
  const connect = () =>
    act(async () => {
      const { url } = await api.googleConnect(`${window.location.origin}/#/calendar`);
      window.location.href = url;
    });
  if (!status.configured) {
    return (
      <div className="gbar muted small" title={status.clientPath}>
        <span className="gdot off" /> Google Calendar: add the OAuth client file to connect (see README)
      </div>
    );
  }
  if (!status.connected || status.needsReconnect) {
    return (
      <div className="gbar">
        <button className="btn small" disabled={busy} onClick={connect}>
          {status.needsReconnect ? "Reconnect Google Calendar" : "Connect Google Calendar"}
        </button>
        {status.lastError && <div className="small gerr">{status.lastError}</div>}
      </div>
    );
  }
  return (
    <div className="gbar small">
      <span className={`gdot${status.lastError ? " err" : ""}`} />
      <span className="muted">
        Google · {status.syncing || busy ? "syncing…" : `synced ${ago(status.lastSync)}`}
      </span>
      <button className="btn ghost small" disabled={busy} onClick={() => act(() => api.googleSync())}>
        Sync
      </button>
      {calendars?.canRead ? (
        <>
          <button className="btn ghost small" disabled={busy} onClick={(e) => setPick(e.currentTarget.getBoundingClientRect())}>
            Calendars
          </button>
          <button
            className="btn ghost small"
            title={hidden ? "Show events from your Google calendars" : "Hide events from your Google calendars (your tasks stay synced)"}
            onClick={() => onHiddenChange(!hidden)}
          >
            {hidden ? "Show Google events" : "Hide Google events"}
          </button>
        </>
      ) : (
        <button
          className="btn ghost small"
          disabled={busy}
          title="Show events from your own Google calendars here (read-only). Google asks you to allow it."
          onClick={connect}
        >
          Show my calendars
        </button>
      )}
      {pick && calendars && (
        <Popover anchor={pick} onClose={() => setPick(null)} width={280}>
          <div className="pad small muted">Show on Acta's calendar (read-only)</div>
          <div className="menu-list">
            {calendars.calendars.map((c) => (
              <label key={c.id} className="menu-item gcal-pick">
                <input
                  type="checkbox"
                  checked={c.shown}
                  onChange={(e) => {
                    const shown = calendars.calendars.filter((x) => (x.id === c.id ? e.target.checked : x.shown)).map((x) => x.id);
                    void attempt(() => api.setGoogleCalendars(shown)).then(onCalendarsChange);
                  }}
                />
                <span className="swatch" style={{ background: c.color }} />
                <span className="gcal-name">{c.name}</span>
              </label>
            ))}
            {calendars.calendars.length === 0 && <div className="menu-empty">No other calendars in this Google account.</div>}
          </div>
        </Popover>
      )}
      <button
        className="btn ghost small"
        disabled={busy}
        onClick={async () => {
          const ok = await confirmDialog(
            "Disconnect Google Calendar? Acta stops syncing. The Acta calendars stay in your Google account; delete them there if you don't want them.",
            { confirmLabel: "Disconnect", danger: true },
          );
          if (ok) await act(() => api.googleDisconnect());
        }}
      >
        Disconnect
      </button>
      {status.lastError && <div className="small gerr">{status.lastError}</div>}
    </div>
  );
}

const WEEKDAY_CODES = ["SU", "MO", "TU", "WE", "TH", "FR", "SA"];
const WEEKDAY_NAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

/** Repeat options for a block, based on its first occurrence's day. */
function repeatOptions(start: string): { value: string; label: string }[] {
  const d = new Date(`${start}:00`);
  const wd = d.getDay();
  return [
    { value: "", label: "Does not repeat" },
    { value: "FREQ=DAILY", label: "Every day" },
    { value: "FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR", label: "Every weekday (Mon–Fri)" },
    { value: `FREQ=WEEKLY;BYDAY=${WEEKDAY_CODES[wd]}`, label: `Weekly on ${WEEKDAY_NAMES[wd]}` },
    { value: `FREQ=WEEKLY;INTERVAL=2;BYDAY=${WEEKDAY_CODES[wd]}`, label: `Every 2 weeks on ${WEEKDAY_NAMES[wd]}` },
    { value: "FREQ=MONTHLY", label: `Monthly on day ${d.getDate()}` },
  ];
}

function RepeatPicker({ event, onChange }: { event: CalendarEvent; onChange: (repeat: string | null) => void }) {
  // The series' own first occurrence decides which weekday "weekly" means.
  const current = event.block.repeat ?? "";
  const options = repeatOptions(event.occurrence ? event.block.start : event.block.start);
  const known = options.some((o) => o.value === current.replace(/;UNTIL=\d+|;COUNT=\d+/g, ""));
  return (
    <label className="repeat-row small">
      ↻
      <select
        className="input"
        value={known ? current.replace(/;UNTIL=\d+|;COUNT=\d+/g, "") : current}
        onChange={(e) => onChange(e.target.value || null)}
      >
        {!known && current && <option value={current}>{describeRule(current, event.block.start)}</option>}
        {options.map((o) => (
          <option key={o.value} value={o.value}>
            {o.label}
          </option>
        ))}
      </select>
    </label>
  );
}
