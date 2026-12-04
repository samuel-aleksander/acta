import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { describeRule } from "../../core/recurrence.ts";
import { notifyError, promptDialog } from "./dialogs.tsx";
import { createPortal } from "react-dom";
import { htmlToInlineMarkdown, inlineMarkdownToHtml } from "./richText.ts";
import {
  ANY_DATABASE,
  api,
  COLORS,
  formatMinutes,
  localTime,
  type Color,
  type DatabaseInfo,
  type PageRef,
  type PageSummary,
  type PropertyDef,
  type SelectOption,
  type TimeBlock,
} from "./api.ts";
import { useLive, useLiveQuery } from "./live.tsx";
import { go } from "./router.ts";

// ------------------------------------------------------------------ popover

/** Shows `name` in the browser tab while the view is open ("Acta" until it is known). */
export function useDocumentTitle(name: string | undefined) {
  useEffect(() => {
    document.title = name?.trim() || "Acta";
  }, [name]);
  useEffect(() => () => void (document.title = "Acta"), []);
}

export function Popover({
  anchor,
  onClose,
  children,
  width = 260,
}: {
  anchor: DOMRect;
  onClose: () => void;
  children: ReactNode;
  width?: number;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState({ top: anchor.bottom + 4, left: anchor.left });
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const h = el.offsetHeight;
    const top = anchor.bottom + 4 + h > window.innerHeight - 8 ? Math.max(8, anchor.top - h - 4) : anchor.bottom + 4;
    const left = Math.min(anchor.left, window.innerWidth - width - 8);
    setPos({ top, left: Math.max(8, left) });
  }, [anchor, width]);
  useEffect(() => {
    const down = (e: MouseEvent) => {
      // Clicks in a dialog opened from this popover don't count as "outside".
      if ((e.target as Element).closest?.(".acta-dialog")) return;
      if (ref.current && !ref.current.contains(e.target as Node)) onClose();
    };
    const key = (e: KeyboardEvent) => e.key === "Escape" && !document.querySelector(".acta-dialog") && onClose();
    const t = window.setTimeout(() => document.addEventListener("mousedown", down), 0);
    document.addEventListener("keydown", key);
    return () => {
      window.clearTimeout(t);
      document.removeEventListener("mousedown", down);
      document.removeEventListener("keydown", key);
    };
  }, [onClose]);
  return createPortal(
    <div ref={ref} className="popover" style={{ top: pos.top, left: pos.left, width }}>
      {children}
    </div>,
    document.body,
  );
}

/** Small hook for "click something, show a popover under it". */
export function usePopover() {
  const [anchor, setAnchor] = useState<DOMRect | null>(null);
  return {
    anchor,
    open: (e: { currentTarget: Element }) => setAnchor(e.currentTarget.getBoundingClientRect()),
    close: () => setAnchor(null),
  };
}

// ------------------------------------------------------------------ display

export function Chip({ color = "gray", children, onRemove }: { color?: Color; children: ReactNode; onRemove?: () => void }) {
  return (
    <span className={`chip c-${color}`}>
      {children}
      {onRemove && (
        <button
          className="chip-x"
          onClick={(e) => {
            e.stopPropagation();
            onRemove();
          }}
        >
          ×
        </button>
      )}
    </span>
  );
}

function optionFor(def: PropertyDef, value: string): SelectOption {
  return def.options?.find((o) => o.value === value) ?? { value, color: "gray" };
}

export function formatDate(value: string): string {
  const [d, t] = value.split("T");
  const [y, m, day] = d.split("-").map(Number);
  const date = new Date(y, m - 1, day);
  const s = date.toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });
  return t ? `${s} ${t.slice(0, 5)}` : s;
}

export function PageLink({ page }: { page: PageRef }) {
  return (
    <a
      className={`page-link${page.id ? "" : " missing"}`}
      href={page.id ? `#/page/${encodeURIComponent(page.id)}` : undefined}
      onClick={(e) => e.stopPropagation()}
      title={page.id ? page.title : `"${page.title}" doesn't exist yet`}
    >
      <span className="page-link-icon">↗</span>
      {page.title}
    </a>
  );
}

export function ValueView({ def, value, relations }: { def: PropertyDef; value: unknown; relations?: PageRef[] }) {
  if (def.type === "relation") return <span className="chips">{(relations ?? []).map((r, i) => <PageLink key={i} page={r} />)}</span>;
  if (value === undefined || value === null || value === "") return null;
  switch (def.type) {
    case "select":
    case "status": {
      const o = optionFor(def, String(value));
      return <Chip color={o.color}>{o.label ?? o.value}</Chip>;
    }
    case "multi_select":
      return (
        <span className="chips">
          {(Array.isArray(value) ? value : [value]).map((v) => {
            const o = optionFor(def, String(v));
            return (
              <Chip key={o.value} color={o.color}>
                {o.label ?? o.value}
              </Chip>
            );
          })}
        </span>
      );
    case "date":
      return <span>{formatDate(String(value))}</span>;
    case "checkbox":
      return <span>{value ? "☑" : "☐"}</span>;
    case "number":
      return (
        <span className="num">
          {String(value)}
          {def.unit ? ` ${def.unit}` : ""}
        </span>
      );
    case "url":
      return (
        <a href={String(value)} target="_blank" rel="noreferrer" onClick={(e) => e.stopPropagation()}>
          {String(value).replace(/^https?:\/\//, "")}
        </a>
      );
    case "color":
      return (
        <span className="row small">
          <span className={`swatch s-${String(value)}`} /> {COLOR_NAMES[String(value)] ?? String(value)}
        </span>
      );
    case "time_blocks": {
      const blocks = Array.isArray(value) ? (value as TimeBlock[]) : [];
      if (!blocks.length) return null;
      const nowStr = localTime(new Date());
      const next = blocks.find((b) => b.end > nowStr);
      const total = blocks.reduce((s, b) => s + (new Date(b.end).getTime() - new Date(b.start).getTime()) / 60_000, 0);
      return (
        <span className="small nowrap" title={blocks.map(formatBlock).join("\n")}>
          {blocks.some((b) => b.repeat) ? "↻ " : ""}
          {formatMinutes(Math.round(total))} · {blocks.length} block{blocks.length === 1 ? "" : "s"}
          {next ? <span className="muted"> · next {formatDate(next.start.split("T")[0])}</span> : null}
        </span>
      );
    }
    case "text":
      return <span className="text-value" dangerouslySetInnerHTML={{ __html: inlineMarkdownToHtml(String(value)) }} />;
    default:
      return <span className="text-value">{String(value)}</span>;
  }
}

// ------------------------------------------------------------------ editing

export async function savePageProperty(pageId: string, key: string, value: unknown, bump: () => void) {
  try {
    await api.updatePage(pageId, { properties: { [key]: value ?? null } });
  } catch (e) {
    notifyError((e as Error).message);
  }
  bump();
}

/** A property value that can be clicked to edit (table cells, page property rows, board cards). */
export function PropertyField({
  db,
  page,
  propKey,
  className = "",
  placeholder = "",
}: {
  db: DatabaseInfo;
  page: PageSummary;
  propKey: string;
  className?: string;
  placeholder?: string;
}) {
  const def = db.schema.properties[propKey];
  const { bump } = useLive();
  const pop = usePopover();
  const value = page.properties[propKey];
  const save = (v: unknown) => savePageProperty(page.id, propKey, v, bump);
  if (!def) return null;
  if (def.type === "checkbox") {
    return (
      <div className={`field ${className}`}>
        <input type="checkbox" checked={!!value} onChange={(e) => save(e.target.checked)} />
      </div>
    );
  }
  const empty = value === undefined && !(page.relations[propKey]?.length);
  return (
    <>
      <div className={`field ${className}${pop.anchor ? " editing" : ""}`} onClick={pop.open}>
        {empty ? <span className="placeholder">{placeholder}</span> : <ValueView def={def} value={value} relations={page.relations[propKey]} />}
      </div>
      {pop.anchor && (
        <Popover anchor={pop.anchor} onClose={pop.close} width={def.type === "time_blocks" ? 320 : def.type === "text" ? 360 : def.type === "relation" || def.type === "multi_select" || def.type === "select" || def.type === "status" ? 300 : 260}>
          <ValueEditor db={db} def={def} propKey={propKey} page={page} value={value} onSave={save} onClose={pop.close} />
        </Popover>
      )}
    </>
  );
}

function ValueEditor({
  def,
  page,
  propKey,
  value,
  onSave,
  onClose,
}: {
  db: DatabaseInfo;
  def: PropertyDef;
  page: PageSummary;
  propKey: string;
  value: unknown;
  onSave: (v: unknown) => Promise<void>;
  onClose: () => void;
}) {
  switch (def.type) {
    case "select":
    case "status":
    case "multi_select":
      return <OptionEditor def={def} value={value} onSave={onSave} onClose={onClose} />;
    case "relation":
      return <RelationEditor def={def} current={page.relations[propKey] ?? []} onSave={onSave} />;
    case "date":
      return <DateEditor value={value as string | undefined} onSave={onSave} onClose={onClose} />;
    case "color":
      return <ColorEditor value={value as string | undefined} onSave={onSave} onClose={onClose} />;
    case "time_blocks":
      return <BlocksEditor pageId={page.id} blocks={Array.isArray(value) ? (value as TimeBlock[]) : []} />;
    default:
      return <TextEditor def={def} value={value} onSave={onSave} onClose={onClose} />;
  }
}

function TextEditor({ def, value, onSave, onClose }: { def: PropertyDef; value: unknown; onSave: (v: unknown) => Promise<void>; onClose: () => void }) {
  const [text, setText] = useState(value === undefined ? "" : String(value));
  const done = async () => {
    if (text !== (value === undefined ? "" : String(value))) await onSave(def.type === "number" ? (text.trim() === "" ? null : Number(text)) : text);
    onClose();
  };
  if (def.type === "text") return <RichTextEditor value={value === undefined ? "" : String(value)} onSave={onSave} onClose={onClose} />;
  return (
    <div className="pad">
      <input
        autoFocus
        className="input"
        type={def.type === "number" ? "number" : def.type === "url" ? "url" : "text"}
        value={text}
        placeholder={def.type === "url" ? "https://" : "Empty"}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => e.key === "Enter" && done()}
        onBlur={done}
      />
    </div>
  );
}

/** Text properties: Shift+Enter for a new line, ⌘B / ⌘I / ⌘U for bold, italic and underline; Enter saves. */
function RichTextEditor({ value, onSave, onClose }: { value: string; onSave: (v: unknown) => Promise<void>; onClose: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  const saved = useRef(false);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.innerHTML = inlineMarkdownToHtml(value);
    el.focus();
    const range = document.createRange();
    range.selectNodeContents(el);
    range.collapse(false);
    const sel = window.getSelection();
    sel?.removeAllRanges();
    sel?.addRange(range);
  }, []);
  const done = async () => {
    if (saved.current || !ref.current) return;
    saved.current = true;
    const text = htmlToInlineMarkdown(ref.current);
    if (text !== value) await onSave(text);
    onClose();
  };
  const format = (cmd: "bold" | "italic" | "underline") => document.execCommand(cmd);
  return (
    <div className="pad">
      <div
        ref={ref}
        className="input text-area rich"
        contentEditable
        suppressContentEditableWarning
        role="textbox"
        aria-multiline
        data-placeholder="Empty"
        onInput={(e) => {
          // Keep :empty (and the placeholder) working once everything is deleted.
          const el = e.currentTarget;
          if (!el.textContent && el.querySelectorAll("br").length <= 1) el.innerHTML = "";
        }}
        onKeyDown={(e) => {
          const mod = e.metaKey || e.ctrlKey;
          if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
            e.preventDefault();
            void done();
          } else if (e.key === "Enter" && e.shiftKey) {
            e.preventDefault();
            document.execCommand("insertLineBreak");
          } else if (mod && !e.altKey && ["b", "i", "u"].includes(e.key.toLowerCase())) {
            e.preventDefault();
            format(({ b: "bold", i: "italic", u: "underline" } as const)[e.key.toLowerCase() as "b" | "i" | "u"]);
          }
        }}
        onPaste={(e) => {
          e.preventDefault();
          document.execCommand("insertText", false, e.clipboardData.getData("text/plain"));
        }}
        onBlur={done}
      />
      <div className="row small muted hint">
        <button type="button" className="fmt" title="Bold (⌘B)" onMouseDown={(e) => (e.preventDefault(), format("bold"))}>
          <b>B</b>
        </button>
        <button type="button" className="fmt" title="Italic (⌘I)" onMouseDown={(e) => (e.preventDefault(), format("italic"))}>
          <i>I</i>
        </button>
        <button type="button" className="fmt" title="Underline (⌘U)" onMouseDown={(e) => (e.preventDefault(), format("underline"))}>
          <u>U</u>
        </button>
        <span className="hint-text">Shift+Enter for a new line</span>
      </div>
    </div>
  );
}

function DateEditor({ value, onSave, onClose }: { value?: string; onSave: (v: unknown) => Promise<void>; onClose: () => void }) {
  const hasTime = !!value?.includes("T");
  const [withTime, setWithTime] = useState(hasTime);
  const [v, setV] = useState(value ?? "");
  const commit = async (next: string) => {
    setV(next);
    if (next) await onSave(next);
  };
  return (
    <div className="pad stack">
      <input
        autoFocus
        className="input"
        type={withTime ? "datetime-local" : "date"}
        value={withTime ? (v.includes("T") ? v.slice(0, 16) : v ? `${v}T09:00` : "") : v.split("T")[0]}
        onChange={(e) => commit(e.target.value)}
      />
      <label className="row small">
        <input
          type="checkbox"
          checked={withTime}
          onChange={(e) => {
            setWithTime(e.target.checked);
            if (v) void commit(e.target.checked ? `${v.split("T")[0]}T09:00` : v.split("T")[0]);
          }}
        />
        Include time
      </label>
      <div className="row">
        <button
          className="btn ghost small"
          onClick={async () => {
            await onSave(null);
            onClose();
          }}
        >
          Clear
        </button>
        <button className="btn ghost small" onClick={() => commit(new Date().toISOString().slice(0, 10))}>
          Today
        </button>
      </div>
    </div>
  );
}

function OptionEditor({ def, value, onSave, onClose }: { def: PropertyDef; value: unknown; onSave: (v: unknown) => Promise<void>; onClose: () => void }) {
  const multi = def.type === "multi_select";
  const selected = new Set((Array.isArray(value) ? value : value ? [value] : []).map(String));
  const [q, setQ] = useState("");
  const options = (def.options ?? []).filter((o) => (o.label ?? o.value).toLowerCase().includes(q.toLowerCase()));
  const exact = (def.options ?? []).some((o) => (o.label ?? o.value).toLowerCase() === q.trim().toLowerCase());
  const pick = async (v: string) => {
    if (multi) {
      const next = new Set(selected);
      if (next.has(v)) next.delete(v);
      else next.add(v);
      await onSave([...next]);
    } else {
      await onSave(selected.has(v) ? null : v);
      onClose();
    }
    setQ("");
  };
  return (
    <div>
      <div className="pad">
        <input
          autoFocus
          className="input"
          placeholder={multi ? "Search or add tags…" : "Search or create an option…"}
          value={q}
          onChange={(e) => setQ(e.target.value)}
          onKeyDown={(e) => {
            if (e.key !== "Enter" || !q.trim()) return;
            // Enter picks the exact match, else the first match, else creates a new option.
            const hit = options.find((o) => (o.label ?? o.value).toLowerCase() === q.trim().toLowerCase()) ?? options[0];
            void pick(hit ? hit.value : q.trim());
          }}
        />
      </div>
      <div className="menu-list">
        {options.map((o) => (
          <div key={o.value} className={`menu-item${selected.has(o.value) ? " active" : ""}`} onClick={() => pick(o.value)}>
            <Chip color={o.color}>{o.label ?? o.value}</Chip>
            {selected.has(o.value) && <span className="check">✓</span>}
          </div>
        ))}
        {q.trim() && !exact && (
          <div className="menu-item" onClick={() => pick(q.trim())}>
            Create <Chip>{q.trim()}</Chip>
          </div>
        )}
        {!options.length && !q && <div className="menu-empty">No options yet. Type to create one.</div>}
      </div>
    </div>
  );
}

function RelationEditor({ def, current, onSave }: { def: PropertyDef; current: PageRef[]; onSave: (v: unknown) => Promise<void> }) {
  const [q, setQ] = useState("");
  const [results, setResults] = useState<PageRef[]>([]);
  const { version } = useLive();
  const anywhere = def.database === ANY_DATABASE;
  const { data: databases } = useLiveQuery(() => (anywhere ? api.databases() : Promise.resolve([])), [anywhere]);
  const dbName = (id: string) => databases?.find((d) => d.id === id)?.schema;
  useEffect(() => {
    let alive = true;
    api.search(q, anywhere ? undefined : def.database).then((r) => alive && setResults(r));
    return () => {
      alive = false;
    };
  }, [q, def.database, anywhere, version]);
  const titles = current.map((c) => c.title);
  const set = (list: string[]) => onSave(list.length ? list : null);
  const exists = results.some((r) => r.title.toLowerCase() === q.trim().toLowerCase());
  const create = async (db: string) => {
    await api.createPage(db, { title: q.trim() });
    await set([...titles, q.trim()]);
    setQ("");
  };
  return (
    <div>
      {current.length > 0 && (
        <div className="pad chips">
          {current.map((c) => (
            <Chip key={c.title} onRemove={() => set(titles.filter((t) => t !== c.title))}>
              {c.title}
            </Chip>
          ))}
        </div>
      )}
      <div className="pad">
        <input autoFocus className="input" placeholder={anywhere ? "Link a page from any database…" : "Link a page…"} value={q} onChange={(e) => setQ(e.target.value)} />
      </div>
      <div className="menu-list">
        {results
          .filter((r) => !titles.includes(r.title))
          .map((r) => (
            <div key={r.id} className="menu-item" onClick={() => set([...titles, r.title])}>
              <span className="page-link-icon">↗</span> {r.title}
              {anywhere && (
                <span className="muted small check">
                  {dbName(r.database)?.icon} {dbName(r.database)?.name ?? r.database}
                </span>
              )}
            </div>
          ))}
        {q.trim() &&
          !exists &&
          (anywhere ? (databases ?? []).map((d) => ({ id: d.id, label: `${d.schema.icon ?? ""} ${d.schema.name}` })) : [{ id: def.database!, label: "" }]).map((d) => (
            <div key={d.id} className="menu-item" onClick={() => create(d.id)}>
              + Create “{q.trim()}”{d.label && <span className="muted small"> in {d.label}</span>}
            </div>
          ))}
      </div>
    </div>
  );
}

export const COLOR_NAMES: Record<string, string> = {
  gray: "Gray",
  brown: "Brown",
  orange: "Orange",
  yellow: "Yellow",
  green: "Green",
  blue: "Blue",
  purple: "Purple",
  pink: "Pink",
  red: "Red",
};

function ColorEditor({ value, onSave, onClose }: { value?: string; onSave: (v: unknown) => Promise<void>; onClose: () => void }) {
  return (
    <div className="pad swatch-grid">
      {COLORS.map((c) => (
        <button
          key={c}
          className={`swatch-btn${c === value ? " active" : ""}`}
          title={COLOR_NAMES[c]}
          onClick={async () => {
            await onSave(c);
            onClose();
          }}
        >
          <span className={`swatch big s-${c}`} />
          <span className="small">{COLOR_NAMES[c]}</span>
        </button>
      ))}
    </div>
  );
}

export function formatBlock(b: TimeBlock): string {
  const [d, t1] = b.start.split("T");
  const [d2, t2] = b.end.split("T");
  return `${formatDate(d)} ${t1}–${d2 === d ? t2 : `${formatDate(d2)} ${t2}`}`;
}

function BlocksEditor({ pageId, blocks }: { pageId: string; blocks: TimeBlock[] }) {
  const { bump } = useLive();
  const [start, setStart] = useState("");
  const [end, setEnd] = useState("");
  const run = async (fn: () => Promise<unknown>) => {
    try {
      await fn();
    } catch (e) {
      notifyError((e as Error).message);
    }
    bump();
  };
  return (
    <div className="pad stack">
      {blocks.length === 0 && <div className="menu-empty">Not scheduled yet.</div>}
      {blocks.map((b) => (
        <div key={b.id} className="row small block-row">
          <span className="spacer">
            {b.repeat ? `↻ ${describeRule(b.repeat, b.start)}, ${b.start.slice(11)}–${b.end.slice(11)} (from ${formatDate(b.start.slice(0, 10))})` : formatBlock(b)}
          </span>
          <button className="btn ghost small" onClick={() => run(() => api.removeBlock(pageId, b.id))} title="Remove from calendar">
            ×
          </button>
        </div>
      ))}
      <div className="menu-label">Add a block</div>
      <input className="input" type="datetime-local" value={start} onChange={(e) => setStart(e.target.value)} />
      <input className="input" type="datetime-local" value={end} min={start} onChange={(e) => setEnd(e.target.value)} />
      <div className="row">
        <button
          className="btn primary small"
          disabled={!start || !end}
          onClick={() =>
            run(async () => {
              await api.scheduleBlock(pageId, { start, end });
              setStart("");
              setEnd("");
            })
          }
        >
          Add
        </button>
        <a className="small muted" href="#/calendar">
          Or drag it onto the calendar →
        </a>
      </div>
    </div>
  );
}

export const TYPE_ICONS: Record<string, string> = {
  title: "Aa",
  text: "≡",
  number: "#",
  select: "◉",
  multi_select: "☰",
  status: "◔",
  date: "▦",
  checkbox: "☑",
  url: "🔗",
  relation: "↗",
  color: "◐",
  time_blocks: "◷",
};

export const TYPE_LABELS: Record<string, string> = {
  text: "Text",
  number: "Number",
  select: "Select",
  multi_select: "Multi-select",
  status: "Status",
  date: "Date",
  checkbox: "Checkbox",
  url: "URL",
  relation: "Relation",
  color: "Color",
  time_blocks: "Time blocks",
};

export function EmojiInput({ value, onChange, placeholder = "📄" }: { value?: string; onChange: (v: string | null) => void; placeholder?: string }) {
  return (
    <button
      className="emoji-btn"
      title="Change icon (type or paste an emoji)"
      onClick={async () => {
        const v = await promptDialog("Icon: type or paste an emoji. Leave empty to remove it.", { defaultValue: value ?? "", confirmLabel: "Save" });
        if (v !== null) onChange(v.trim() || null);
      }}
    >
      {value || placeholder}
    </button>
  );
}

export function goPage(id: string) {
  go({ name: "page", id });
}
