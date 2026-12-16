import { useEffect, useState } from "react";
import { confirmDialog, notifyError } from "./dialogs.tsx";
import { api, propName, type DatabaseInfo, type Filter, type FilterOp, type PageRef, type PageSummary, type ViewDef } from "./api.ts";
import { EmojiInput, goPage, PageLink, Popover, PropertyField, TYPE_ICONS, useDocumentTitle, usePopover } from "./components.tsx";
import { useLive, useLiveQuery } from "./live.tsx";
import { AddPropertyMenu, PropertyMenu } from "./PropertyMenus.tsx";
import { go, href } from "./router.ts";
import { ClaudeMark } from "./Review.tsx";

export function DatabaseView({ dbId, viewIndex = 0, databases }: { dbId: string; viewIndex?: number; databases: DatabaseInfo[] }) {
  const { bump } = useLive();
  const db = databases.find((d) => d.id === dbId);
  const [name, setName] = useState<string | null>(null);
  useDocumentTitle(db?.schema.name);
  if (!db) return <div className="empty">Database “{dbId}” not found.</div>;

  return (
    <div className="db-view">
      <div className="db-header">
        <EmojiInput value={db.schema.icon} placeholder="🗂️" onChange={(icon) => api.updateDatabase(db.id, { icon }).then(bump)} />
        <input
          className="db-title"
          value={name ?? db.schema.name}
          onChange={(e) => setName(e.target.value)}
          onBlur={() => {
            if (name !== null && name.trim() && name !== db.schema.name) void api.updateDatabase(db.id, { name: name.trim() }).then(bump);
            setName(null);
          }}
          onKeyDown={(e) => e.key === "Enter" && (e.target as HTMLInputElement).blur()}
        />
      </div>
      <PartOf db={db} />
      <DatabaseBody db={db} databases={databases} viewIndex={viewIndex} onView={(i) => go({ name: "db", db: db.id, view: i })} />
    </div>
  );
}

/**
 * A database shown inside a page: one that is part of the page (Applications inside Job
 * Applications), or the pages that link to it through a relation (a project's Tasks,
 * filtered to that project). Views and their settings are the database's own.
 */
export function EmbeddedDatabase({
  db,
  databases,
  linkedTo,
  title,
}: {
  db: DatabaseInfo;
  databases: DatabaseInfo[];
  /** Only pages whose `property` links to `page`; new ones get that link. */
  linkedTo?: { property: string; page: PageRef };
  /** Heading, when it isn't the database's name (e.g. the reverse relation's "Tasks"). */
  title?: string;
}) {
  const [vi, setVi] = useState(0);
  return (
    <section className="embedded-db">
      <a className="embedded-db-title" href={href({ name: "db", db: db.id })} title={`Open ${db.schema.name}`}>
        <span>{db.schema.icon ?? "🗂️"}</span> {title ?? db.schema.name}
      </a>
      <DatabaseBody db={db} databases={databases} viewIndex={vi} onView={setVi} linkedTo={linkedTo} />
    </section>
  );
}

function DatabaseBody({
  db,
  databases,
  viewIndex,
  onView,
  linkedTo,
}: {
  db: DatabaseInfo;
  databases: DatabaseInfo[];
  viewIndex: number;
  onView: (i: number) => void;
  linkedTo?: { property: string; page: PageRef };
}) {
  const { bump } = useLive();
  const vi = viewIndex < db.schema.views.length ? viewIndex : 0;
  const { data, error } = useLiveQuery(() => api.pages(db.id, vi), [db.id, vi]);
  const addView = usePopover();
  const settings = usePopover();
  const view = db.schema.views[vi];
  const pages = (data?.pages ?? []).filter((p) => !linkedTo || p.relations[linkedTo.property]?.some((r) => r.id === linkedTo.page.id));

  const createPage = async (title: string, properties: Record<string, unknown> = {}) => {
    // New rows inherit simple "is" filters of the current view, like Notion.
    const inherited: Record<string, unknown> = {};
    for (const f of view.filter ?? []) if (f.op === "is" && f.property !== "title") inherited[f.property] = f.value;
    // Inside a page: link the new row to it (a new task in a project belongs to that project).
    if (linkedTo) inherited[linkedTo.property] = [linkedTo.page.title];
    try {
      const page = await api.createPage(db.id, { title: title || "Untitled", properties: { ...inherited, ...properties } });
      bump();
      return page;
    } catch (e) {
      notifyError((e as Error).message);
    }
  };

  const saveView = async (next: ViewDef) => {
    try {
      await api.setViews(db.id, db.schema.views.map((v, i) => (i === vi ? next : v)));
    } catch (e) {
      notifyError((e as Error).message);
    }
    bump();
  };

  return (
    <>
      <div className="view-bar">
        <div className="tabs">
          {db.schema.views.map((v, i) => (
            <button key={i} className={`tab${i === vi ? " active" : ""}`} onClick={() => onView(i)}>
              {v.type === "board" ? "▥" : "▤"} {v.name}
            </button>
          ))}
          <button className="tab add" onClick={addView.open} title="Add a view">
            +
          </button>
        </div>
        <div className="row">
          <span className="muted small">{data ? `${pages.length} page${pages.length === 1 ? "" : "s"}` : ""}</span>
          <button className="btn ghost small" onClick={settings.open}>
            {(view.filter?.length ?? 0) + (view.sort?.length ?? 0) > 0 ? "● " : ""}View settings
          </button>
          <button className="btn primary small" onClick={() => createPage("Untitled").then((p) => p && goPage(p.id))}>
            New
          </button>
        </div>
      </div>
      {error && <div className="error">{error}</div>}
      {view.type === "board" ? (
        <BoardView db={db} view={view} pages={pages} onCreate={createPage} onSaveView={saveView} />
      ) : (
        <TableView db={db} view={view} pages={pages} databases={databases} onCreate={createPage} onSaveView={saveView} />
      )}
      {addView.anchor && <AddViewMenu db={db} anchor={addView.anchor} onClose={addView.close} onAdded={onView} />}
      {settings.anchor && <ViewSettings db={db} viewIndex={vi} anchor={settings.anchor} onClose={settings.close} />}
    </>
  );
}

// ------------------------------------------------------------------ ordering

/**
 * The view's new manual order after dropping `dragId` before or after `targetId`.
 * Works on the whole order, so pages a filter hides keep their place.
 */
function reorderedIds(view: ViewDef, shown: PageSummary[], dragId: string, targetId: string, after: boolean): string[] {
  // A sorted view starts its manual order from what's on screen.
  const ids = view.sort?.length ? shown.map((p) => p.id) : [...(view.order ?? [])];
  for (const p of shown) if (!ids.includes(p.id)) ids.push(p.id);
  const rest = ids.filter((id) => id !== dragId);
  const at = rest.indexOf(targetId);
  rest.splice(at < 0 ? rest.length : at + (after ? 1 : 0), 0, dragId);
  return rest;
}

/** Saves a dragged order, asking first if that means dropping the view's sort. */
async function saveOrder(db: DatabaseInfo, view: ViewDef, order: string[], onSaveView: (v: ViewDef) => Promise<void>): Promise<boolean> {
  if (view.sort?.length) {
    const by = view.sort.map((x) => (x.property === "title" ? "Name" : propName(x.property, db.schema.properties[x.property]))).join(", ");
    const ok = await confirmDialog(`This view is sorted by ${by}. Remove the sort to keep the order you drag pages into?`, { confirmLabel: "Remove sort" });
    if (!ok) return false;
  }
  const { sort: _sort, ...rest } = view;
  await onSaveView({ ...rest, order });
  return true;
}

/** Shows pages in a just-dropped order until the saved order comes back from the server. */
function useOptimisticOrder(pages: PageSummary[]) {
  const [order, setOrder] = useState<string[] | null>(null);
  useEffect(() => setOrder(null), [pages]);
  const shown = order ? [...pages].sort((a, b) => order.indexOf(a.id) - order.indexOf(b.id)) : pages;
  return { shown, setOrder };
}

const dropSide = (e: React.DragEvent, axis: "x" | "y") => {
  const r = e.currentTarget.getBoundingClientRect();
  return axis === "x" ? e.clientX > r.left + r.width / 2 : e.clientY > r.top + r.height / 2;
};

// ------------------------------------------------------------------ table

const TITLE_WIDTH = 260;
const COLUMN_WIDTH = 180;
const ADD_WIDTH = 40;

function TableView({
  db,
  view,
  pages,
  databases,
  onCreate,
  onSaveView,
}: {
  db: DatabaseInfo;
  view: ViewDef;
  pages: PageSummary[];
  databases: DatabaseInfo[];
  onCreate: (title: string) => Promise<unknown>;
  onSaveView: (v: ViewDef) => Promise<void>;
}) {
  const keys = view.columns ?? Object.keys(db.schema.properties);
  const [menu, setMenu] = useState<{ key: string; anchor: DOMRect } | null>(null);
  const add = usePopover();
  const [newTitle, setNewTitle] = useState("");
  // Free pages inside a task show on the task's page, not as a table column.
  const freePages = new Set(databases.filter((d) => d.schema.kind === "pages" && d.id !== db.id).map((d) => d.id));
  const reverse = db.reverse.filter((r) => !freePages.has(r.sourceDatabase));

  // Column widths: dragged live, saved in the view on release.
  const [resizing, setResizing] = useState<Record<string, number> | null>(null);
  const widthsKey = JSON.stringify(view.widths ?? {});
  useEffect(() => setResizing(null), [widthsKey]);
  const width = (k: string) => resizing?.[k] ?? view.widths?.[k] ?? (k === "title" ? TITLE_WIDTH : COLUMN_WIDTH);
  const startResize = (e: React.MouseEvent, k: string) => {
    e.preventDefault();
    e.stopPropagation();
    const x0 = e.clientX;
    const w0 = width(k);
    let w = w0;
    document.body.classList.add("col-resizing");
    const move = (ev: MouseEvent) => {
      w = Math.max(60, Math.min(1200, w0 + ev.clientX - x0));
      setResizing((r) => ({ ...r, [k]: w }));
    };
    const up = () => {
      window.removeEventListener("mousemove", move);
      window.removeEventListener("mouseup", up);
      document.body.classList.remove("col-resizing");
      if (w !== w0) void onSaveView({ ...view, widths: { ...view.widths, [k]: Math.round(w) } });
      else setResizing(null);
    };
    window.addEventListener("mousemove", move);
    window.addEventListener("mouseup", up);
  };
  const resizer = (k: string) => (
    <span className="col-resize" title="Drag to resize" draggable={false} onClick={(e) => e.stopPropagation()} onMouseDown={(e) => startResize(e, k)} />
  );
  const tableWidth = width("title") + keys.reduce((sum, k) => sum + width(k), 0) + reverse.length * COLUMN_WIDTH + ADD_WIDTH;

  // Dragging column headers to reorder properties.
  const [colDrag, setColDrag] = useState<{ key: string; over?: string; after?: boolean } | null>(null);
  const dropColumn = (target: string, after: boolean) => {
    if (!colDrag || colDrag.key === target) return setColDrag(null);
    const rest = keys.filter((k) => k !== colDrag.key);
    rest.splice(rest.indexOf(target) + (after ? 1 : 0), 0, colDrag.key);
    setColDrag(null);
    void onSaveView({ ...view, columns: rest });
  };

  // Dragging rows (by their handle) to reorder pages.
  const { shown, setOrder } = useOptimisticOrder(pages);
  const [rowDrag, setRowDrag] = useState<{ id: string; over?: string; after?: boolean } | null>(null);
  const dropRow = async (target: string, after: boolean) => {
    const id = rowDrag?.id;
    setRowDrag(null);
    if (!id || id === target) return;
    const order = reorderedIds(view, shown, id, target, after);
    setOrder(order);
    if (!(await saveOrder(db, view, order, onSaveView))) setOrder(null);
  };

  return (
    <div className="table-wrap">
      <table className="table" style={{ width: tableWidth }}>
        <colgroup>
          <col style={{ width: width("title") }} />
          {keys.map((k) => (
            <col key={k} style={{ width: width(k) }} />
          ))}
          {reverse.map((r) => (
            <col key={r.key} style={{ width: COLUMN_WIDTH }} />
          ))}
          <col />
        </colgroup>
        <thead>
          <tr>
            <th className="col-title">
              <span className="type-icon">{TYPE_ICONS.title}</span> Name
              {resizer("title")}
            </th>
            {keys.map((k) => (
              <th
                key={k}
                draggable
                className={colDrag?.over === k ? (colDrag.after ? "drop-after" : "drop-before") : colDrag?.key === k ? "dragging" : ""}
                onClick={(e) => setMenu({ key: k, anchor: e.currentTarget.getBoundingClientRect() })}
                onDragStart={(e) => {
                  e.dataTransfer.effectAllowed = "move";
                  e.dataTransfer.setData("text/acta-column", k);
                  setColDrag({ key: k });
                }}
                onDragOver={(e) => {
                  if (!colDrag) return;
                  e.preventDefault();
                  const after = dropSide(e, "x");
                  if (colDrag.over !== k || colDrag.after !== after) setColDrag({ ...colDrag, over: k, after });
                }}
                onDrop={(e) => {
                  e.preventDefault();
                  dropColumn(k, dropSide(e, "x"));
                }}
                onDragEnd={() => setColDrag(null)}
              >
                <span className="th-label">
                  <span className="type-icon">{TYPE_ICONS[db.schema.properties[k]?.type]}</span> {propName(k, db.schema.properties[k])}
                </span>
                {resizer(k)}
              </th>
            ))}
            {reverse.map((r) => (
              <th key={r.key} className="computed" title={`Computed from ${r.sourceDatabase}`}>
                <span className="type-icon">↖</span> {r.name}
              </th>
            ))}
            <th className="col-add" onClick={add.open} title="Add a property">
              +
            </th>
          </tr>
        </thead>
        <tbody>
          {shown.map((p) => (
            <tr
              key={p.id}
              className={rowDrag?.over === p.id ? (rowDrag.after ? "drop-after" : "drop-before") : rowDrag?.id === p.id ? "dragging" : ""}
              onDragOver={(e) => {
                if (!rowDrag) return;
                e.preventDefault();
                const after = dropSide(e, "y");
                if (rowDrag.over !== p.id || rowDrag.after !== after) setRowDrag({ ...rowDrag, over: p.id, after });
              }}
              onDrop={(e) => {
                e.preventDefault();
                void dropRow(p.id, dropSide(e, "y"));
              }}
            >
              <td className="col-title" onClick={() => goPage(p.id)}>
                <span
                  className="row-handle"
                  draggable
                  title="Drag to reorder"
                  onClick={(e) => e.stopPropagation()}
                  onDragStart={(e) => {
                    e.dataTransfer.effectAllowed = "move";
                    e.dataTransfer.setData("text/acta-row", p.id);
                    const row = e.currentTarget.closest("tr");
                    if (row) e.dataTransfer.setDragImage(row, 20, 16);
                    setRowDrag({ id: p.id });
                  }}
                  onDragEnd={() => setRowDrag(null)}
                >
                  ⋮⋮
                </span>
                <span className="row-icon">{p.icon ?? "📄"}</span>
                <span className="row-title">{p.title}</span>
                <ClaudeMark pageId={p.id} />
                <span className="open-hint">Open</span>
              </td>
              {keys.map((k) => (
                <td key={k}>
                  <PropertyField db={db} page={p} propKey={k} />
                </td>
              ))}
              {reverse.map((r) => (
                <td key={r.key}>
                  <span className="chips">
                    {(p.backlinks[r.key] ?? []).map((b) => (
                      <PageLink key={b.id} page={b} />
                    ))}
                  </span>
                </td>
              ))}
              <td />
            </tr>
          ))}
          <tr className="new-row">
            <td colSpan={keys.length + reverse.length + 2}>
              <input
                className="new-input"
                placeholder="+ New page"
                value={newTitle}
                onChange={(e) => setNewTitle(e.target.value)}
                onKeyDown={async (e) => {
                  if (e.key === "Enter" && newTitle.trim()) {
                    await onCreate(newTitle.trim());
                    setNewTitle("");
                  }
                }}
              />
            </td>
          </tr>
        </tbody>
      </table>
      {menu && (
        <PropertyMenu
          db={db}
          propKey={menu.key}
          anchor={menu.anchor}
          onClose={() => setMenu(null)}
          usedBy={pages.filter((p) => p.properties[menu.key] !== undefined).length}
        />
      )}
      {add.anchor && <AddPropertyMenu db={db} anchor={add.anchor} onClose={add.close} databases={databases} />}
    </div>
  );
}

// ------------------------------------------------------------------ board

function BoardView({
  db,
  view,
  pages,
  onCreate,
  onSaveView,
}: {
  db: DatabaseInfo;
  view: ViewDef;
  pages: PageSummary[];
  onCreate: (title: string, props?: Record<string, unknown>) => Promise<unknown>;
  onSaveView: (v: ViewDef) => Promise<void>;
}) {
  const { bump } = useLive();
  const { shown, setOrder } = useOptimisticOrder(pages);
  const [cardDrag, setCardDrag] = useState<{ id: string; over?: string; after?: boolean } | null>(null);
  const groupKey = view.groupBy!;
  const def = db.schema.properties[groupKey];
  const [dragOver, setDragOver] = useState<string | null>(null);
  const [adding, setAdding] = useState<string | null>(null);
  const [title, setTitle] = useState("");
  if (!def) return <div className="empty">This board groups by a property that no longer exists. Pick another in View settings.</div>;
  const columns = [...(def.options ?? []).map((o) => ({ value: o.value, label: o.label ?? o.value, color: o.color })), { value: "", label: `No ${propName(groupKey, def)}`, color: undefined }];
  const cardProps = (view.columns ?? Object.keys(db.schema.properties)).filter((k) => k !== groupKey).slice(0, 4);
  const move = async (pageId: string, value: string) => {
    if (String(pages.find((p) => p.id === pageId)?.properties[groupKey] ?? "") === value) return;
    try {
      await api.updatePage(pageId, { properties: { [groupKey]: value || null } });
    } catch (e) {
      notifyError((e as Error).message);
    }
    bump();
  };
  // Dropped on a card: lands before or after it, in that card's column.
  const dropCard = async (target: PageSummary, after: boolean) => {
    const id = cardDrag?.id;
    setCardDrag(null);
    if (!id || id === target.id) return;
    const order = reorderedIds(view, shown, id, target.id, after);
    setOrder(order);
    await move(id, String(target.properties[groupKey] ?? ""));
    if (!(await saveOrder(db, view, order, onSaveView))) setOrder(null);
  };
  return (
    <div className="board">
      {columns.map((col) => {
        const items = shown.filter((p) => String(p.properties[groupKey] ?? "") === col.value);
        if (col.value === "" && items.length === 0) return null;
        return (
          <div
            key={col.value || "_none"}
            className={`board-col${dragOver === col.value ? " over" : ""}`}
            onDragOver={(e) => {
              e.preventDefault();
              setDragOver(col.value);
            }}
            onDragLeave={() => setDragOver(null)}
            onDrop={(e) => {
              setDragOver(null);
              setCardDrag(null);
              const id = e.dataTransfer.getData("text/acta-page");
              if (id) void move(id, col.value);
            }}
          >
            <div className="board-col-head">
              <span className={`chip c-${col.color ?? "gray"}`}>{col.label}</span>
              <span className="muted small">{items.length}</span>
            </div>
            {items.map((p) => (
              <div
                key={p.id}
                className={`card${cardDrag?.over === p.id ? (cardDrag.after ? " drop-after" : " drop-before") : cardDrag?.id === p.id ? " dragging" : ""}`}
                draggable
                onDragStart={(e) => {
                  e.dataTransfer.setData("text/acta-page", p.id);
                  setCardDrag({ id: p.id });
                }}
                onDragEnd={() => setCardDrag(null)}
                onDragOver={(e) => {
                  if (!cardDrag) return;
                  e.preventDefault();
                  e.stopPropagation();
                  setDragOver(null);
                  const after = dropSide(e, "y");
                  if (cardDrag.over !== p.id || cardDrag.after !== after) setCardDrag({ ...cardDrag, over: p.id, after });
                }}
                onDrop={(e) => {
                  e.preventDefault();
                  e.stopPropagation();
                  void dropCard(p, dropSide(e, "y"));
                }}
                onClick={() => goPage(p.id)}
              >
                <div className="card-title">
                  {p.icon && <span>{p.icon} </span>}
                  {p.title}
                  <ClaudeMark pageId={p.id} />
                </div>
                {cardProps.map((k) =>
                  p.properties[k] !== undefined || p.relations[k]?.length ? (
                    <div key={k} className="card-prop" onClick={(e) => e.stopPropagation()}>
                      <PropertyField db={db} page={p} propKey={k} />
                    </div>
                  ) : null,
                )}
              </div>
            ))}
            {adding === col.value ? (
              <input
                autoFocus
                className="input"
                placeholder="Title, then Enter"
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                onBlur={() => setAdding(null)}
                onKeyDown={async (e) => {
                  if (e.key === "Escape") setAdding(null);
                  if (e.key === "Enter" && title.trim()) {
                    await onCreate(title.trim(), col.value ? { [groupKey]: col.value } : {});
                    setTitle("");
                  }
                }}
              />
            ) : (
              <button className="btn ghost small add-card" onClick={() => setAdding(col.value)}>
                + New
              </button>
            )}
          </div>
        );
      })}
    </div>
  );
}

// ------------------------------------------------------------------ views

function AddViewMenu({ db, anchor, onClose, onAdded }: { db: DatabaseInfo; anchor: DOMRect; onClose: () => void; onAdded: (view: number) => void }) {
  const { bump } = useLive();
  const [name, setName] = useState("");
  const groupable = Object.entries(db.schema.properties).filter(([, d]) => d.type === "select" || d.type === "status");
  const add = async (type: "table" | "board") => {
    const views = [...db.schema.views, { name: name.trim() || (type === "board" ? "Board" : "Table"), type, ...(type === "board" ? { groupBy: groupable[0]?.[0] } : {}) }];
    try {
      await api.setViews(db.id, views);
      bump();
      onAdded(views.length - 1);
      onClose();
    } catch (e) {
      notifyError((e as Error).message);
    }
  };
  return (
    <Popover anchor={anchor} onClose={onClose}>
      <div className="pad stack">
        <input autoFocus className="input" placeholder="View name" value={name} onChange={(e) => setName(e.target.value)} />
        <div className="row">
          <button className="btn small" onClick={() => add("table")}>
            ▤ Table
          </button>
          <button className="btn small" onClick={() => add("board")} disabled={!groupable.length} title={groupable.length ? "" : "Needs a select or status property"}>
            ▥ Board
          </button>
        </div>
      </div>
    </Popover>
  );
}

const OPS: { op: FilterOp; label: string; needsValue: boolean }[] = [
  { op: "is", label: "is", needsValue: true },
  { op: "is_not", label: "is not", needsValue: true },
  { op: "contains", label: "contains", needsValue: true },
  { op: "not_contains", label: "doesn't contain", needsValue: true },
  { op: "is_empty", label: "is empty", needsValue: false },
  { op: "is_not_empty", label: "is not empty", needsValue: false },
  { op: "before", label: "is before", needsValue: true },
  { op: "after", label: "is after", needsValue: true },
  { op: "gt", label: ">", needsValue: true },
  { op: "lt", label: "<", needsValue: true },
];

function ViewSettings({ db, viewIndex, anchor, onClose }: { db: DatabaseInfo; viewIndex: number; anchor: DOMRect; onClose: () => void }) {
  const { bump } = useLive();
  const view = db.schema.views[viewIndex];
  const props = Object.entries(db.schema.properties);
  const save = async (next: ViewDef | null) => {
    const views = db.schema.views.flatMap((v, i) => (i === viewIndex ? (next ? [next] : []) : [v]));
    try {
      await api.setViews(db.id, views);
    } catch (e) {
      notifyError((e as Error).message);
    }
    bump();
  };
  const filters = view.filter ?? [];
  const setFilter = (i: number, f: Filter | null) => save({ ...view, filter: filters.flatMap((x, j) => (j === i ? (f ? [f] : []) : [x])) });
  const allCols = Object.keys(db.schema.properties);
  const visible = new Set(view.columns ?? allCols);
  const propOptions = [
    <option key="title" value="title">
      Name
    </option>,
    ...props.map(([k, d]) => (
      <option key={k} value={k}>
        {propName(k, d)}
      </option>
    )),
  ];
  return (
    <Popover anchor={anchor} onClose={onClose} width={420}>
      <div className="pad stack">
        <div className="row">
          <input className="input" defaultValue={view.name} onBlur={(e) => e.target.value.trim() && e.target.value !== view.name && save({ ...view, name: e.target.value.trim() })} />
          <select className="input narrow" value={view.type} onChange={(e) => save({ ...view, type: e.target.value as ViewDef["type"] })}>
            <option value="table">Table</option>
            <option value="board">Board</option>
          </select>
        </div>
        {view.type === "board" && (
          <label className="row small">
            Group by
            <select className="input" value={view.groupBy} onChange={(e) => save({ ...view, groupBy: e.target.value })}>
              {props
                .filter(([, d]) => d.type === "select" || d.type === "status")
                .map(([k, d]) => (
                  <option key={k} value={k}>
                    {propName(k, d)}
                  </option>
                ))}
            </select>
          </label>
        )}
        <div className="menu-label">Filters</div>
        {filters.map((f, i) => {
          const op = OPS.find((o) => o.op === f.op);
          return (
            <div key={i} className="row">
              <select className="input" value={f.property} onChange={(e) => setFilter(i, { ...f, property: e.target.value })}>
                {propOptions}
              </select>
              <select className="input" value={f.op} onChange={(e) => setFilter(i, { ...f, op: e.target.value as FilterOp })}>
                {OPS.map((o) => (
                  <option key={o.op} value={o.op}>
                    {o.label}
                  </option>
                ))}
              </select>
              {op?.needsValue && (
                <FilterValue db={db} filter={f} onChange={(value) => setFilter(i, { ...f, value })} />
              )}
              <button className="btn ghost small" onClick={() => setFilter(i, null)}>
                ×
              </button>
            </div>
          );
        })}
        <button className="btn ghost small" onClick={() => save({ ...view, filter: [...filters, { property: props[0]?.[0] ?? "title", op: "is", value: "" }] })}>
          + Add filter
        </button>
        <div className="menu-label">Sort</div>
        {(view.sort ?? []).map((s, i) => (
          <div key={i} className="row">
            <select className="input" value={s.property} onChange={(e) => save({ ...view, sort: view.sort!.map((x, j) => (j === i ? { ...x, property: e.target.value } : x)) })}>
              {propOptions}
            </select>
            <select className="input narrow" value={s.direction} onChange={(e) => save({ ...view, sort: view.sort!.map((x, j) => (j === i ? { ...x, direction: e.target.value as "asc" | "desc" } : x)) })}>
              <option value="asc">Ascending</option>
              <option value="desc">Descending</option>
            </select>
            <button className="btn ghost small" onClick={() => save({ ...view, sort: view.sort!.filter((_, j) => j !== i) })}>
              ×
            </button>
          </div>
        ))}
        <button className="btn ghost small" onClick={() => save({ ...view, sort: [...(view.sort ?? []), { property: props[0]?.[0] ?? "title", direction: "asc" }] })}>
          + Add sort
        </button>
        <div className="menu-label">Visible properties</div>
        <div className="col-toggles">
          {allCols.map((k) => (
            <label key={k} className="row small">
              <input
                type="checkbox"
                checked={visible.has(k)}
                onChange={(e) => {
                  const order = view.columns ?? allCols;
                  const next = e.target.checked ? [...order.filter((c) => c !== k), k] : order.filter((c) => c !== k);
                  void save({ ...view, columns: next.length === allCols.length && e.target.checked ? undefined : next });
                }}
              />
              {propName(k, db.schema.properties[k])}
            </label>
          ))}
        </div>
        <div className="menu-sep" />
        <button
          className="btn ghost small danger"
          disabled={db.schema.views.length <= 1}
          onClick={async () => {
            if (await confirmDialog(`Delete the view "${view.name}"? Pages are not affected.`, { confirmLabel: "Delete view", danger: true })) {
              void save(null);
              go({ name: "db", db: db.id });
              onClose();
            }
          }}
        >
          Delete view
        </button>
      </div>
    </Popover>
  );
}

function FilterValue({ db, filter, onChange }: { db: DatabaseInfo; filter: Filter; onChange: (v: unknown) => void }) {
  const def = db.schema.properties[filter.property];
  const [text, setText] = useState(String(filter.value ?? ""));
  if (def && (def.type === "select" || def.type === "status" || def.type === "multi_select")) {
    return (
      <select className="input" value={String(filter.value ?? "")} onChange={(e) => onChange(e.target.value)}>
        <option value="">—</option>
        {(def.options ?? []).map((o) => (
          <option key={o.value} value={o.value}>
            {o.label ?? o.value}
          </option>
        ))}
      </select>
    );
  }
  if (def?.type === "checkbox") {
    return (
      <select className="input" value={String(filter.value ?? "true")} onChange={(e) => onChange(e.target.value === "true")}>
        <option value="true">Checked</option>
        <option value="false">Unchecked</option>
      </select>
    );
  }
  return (
    <input
      className="input"
      type={def?.type === "date" ? "date" : def?.type === "number" ? "number" : "text"}
      value={text}
      onChange={(e) => setText(e.target.value)}
      onBlur={() => onChange(def?.type === "number" ? Number(text) : text)}
      onKeyDown={(e) => e.key === "Enter" && (e.target as HTMLInputElement).blur()}
    />
  );
}

/** "Part of: Job search": the page (project) this whole database belongs to. */
function PartOf({ db }: { db: DatabaseInfo }) {
  const { bump } = useLive();
  const pop = usePopover();
  const [q, setQ] = useState("");
  const { data: results } = useLiveQuery(() => (pop.anchor ? api.search(q) : Promise.resolve([] as PageRef[])), [q, !!pop.anchor]);
  const { data: databases } = useLiveQuery(() => (pop.anchor ? api.databases() : Promise.resolve([] as DatabaseInfo[])), [!!pop.anchor]);
  const save = async (partOf: string | null) => {
    try {
      await api.updateDatabase(db.id, { partOf });
      bump();
    } catch (e) {
      notifyError((e as Error).message);
    }
    pop.close();
    setQ("");
  };
  const label = (id: string) => databases?.find((d) => d.id === id)?.schema;
  return (
    <div className="part-of">
      <span className="muted small">Part of</span>
      {db.partOfPage ? (
        <>
          <PageLink page={db.partOfPage} />
          <button className="btn ghost small" onClick={pop.open}>
            Change
          </button>
        </>
      ) : (
        <button className="btn ghost small" onClick={pop.open}>
          {db.schema.partOf ? `${db.schema.partOf} (missing) · change` : "Nothing · set a project"}
        </button>
      )}
      {pop.anchor && (
        <Popover anchor={pop.anchor} onClose={pop.close} width={320}>
          <div className="pad">
            <div className="small muted">Every page in {db.schema.name} belongs under this page, unless its own Parent says otherwise.</div>
            <input autoFocus className="input" placeholder="Search a project or page…" value={q} onChange={(e) => setQ(e.target.value)} />
          </div>
          <div className="menu-list">
            {(results ?? [])
              .filter((r) => r.database !== db.id)
              .map((r) => (
                <div key={r.id} className="menu-item" onClick={() => save(r.title)}>
                  <span className="page-link-icon">↗</span> {r.title}
                  <span className="muted small check">
                    {label(r.database)?.icon} {label(r.database)?.name ?? r.database}
                  </span>
                </div>
              ))}
            {db.schema.partOf && (
              <div className="menu-item danger" onClick={() => save(null)}>
                Remove (not part of anything)
              </div>
            )}
          </div>
        </Popover>
      )}
    </div>
  );
}
