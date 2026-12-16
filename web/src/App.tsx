import { useEffect, useState } from "react";
import { notifyError } from "./dialogs.tsx";
import { ANY_DATABASE, api, type DatabaseInfo, type PageSummary } from "./api.ts";
import { Popover, usePopover } from "./components.tsx";
import { CalendarView } from "./CalendarView.tsx";
import { DatabaseView } from "./DatabaseView.tsx";
import { useLive, useLiveQuery } from "./live.tsx";
import { PageView } from "./PageView.tsx";
import { ClaudeMark, ReviewView, useReviewSummary } from "./Review.tsx";
import { go, href, useRoute } from "./router.ts";

export function App() {
  const route = useRoute();
  const { data: databases, error } = useLiveQuery(() => api.databases(), []);

  // Land on the first database (the free-standing Pages live in the sidebar tree).
  useEffect(() => {
    const first = databases?.find((d) => d.schema.kind !== "pages") ?? databases?.[0];
    if (route.name === "home" && first) go({ name: "db", db: first.id });
  }, [route.name, databases]);

  // Hide the sidebar (⌘\ / Ctrl+\ or its « button); remembered across reloads.
  const [sideHidden, setSideHidden] = useState(() => localStorage.getItem(HIDDEN_KEY) === "1");
  const setHidden = (hidden: boolean) => {
    localStorage.setItem(HIDDEN_KEY, hidden ? "1" : "0");
    setSideHidden(hidden);
  };
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "\\" && (e.metaKey || e.ctrlKey)) {
        e.preventDefault();
        setSideHidden((h) => {
          localStorage.setItem(HIDDEN_KEY, h ? "0" : "1");
          return !h;
        });
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  return (
    <div className="app">
      {sideHidden ? (
        <button className="side-show" title="Show sidebar (⌘\)" onClick={() => setHidden(false)}>
          »
        </button>
      ) : (
        <Sidebar
          databases={databases ?? []}
          active={route.name === "db" ? route.db : route.name === "calendar" ? "#calendar" : route.name === "review" ? "#review" : undefined}
          activePage={route.name === "page" ? route.id : undefined}
          onHide={() => setHidden(true)}
        />
      )}
      <main className="main">
        {error && <div className="error">Can't reach the Acta server: {error}</div>}
        {databases && route.name === "db" && <DatabaseView key={route.db} dbId={route.db} viewIndex={route.view} databases={databases} />}
        {databases && route.name === "page" && <PageView key={route.id} id={route.id} databases={databases} />}
        {databases && route.name === "calendar" && <CalendarView databases={databases} />}
        {databases && route.name === "review" && <ReviewView databases={databases} />}
        {databases && route.name === "home" && databases.length === 0 && <div className="empty">No databases yet. Create one from the sidebar.</div>}
      </main>
    </div>
  );
}

const HIDDEN_KEY = "acta.sidebar.hidden";

function Sidebar({ databases, active, activePage, onHide }: { databases: DatabaseInfo[]; active?: string; activePage?: string; onHide: () => void }) {
  const pop = usePopover();
  const pagesDb = databases.find((d) => d.schema.kind === "pages");
  const review = useReviewSummary();
  return (
    <aside className="sidebar">
      <div className="brand">
        <span className="brand-mark">📜</span> Acta
        <button className="side-hide" title="Hide sidebar (⌘\)" onClick={onHide}>
          «
        </button>
      </div>
      <a href={href({ name: "calendar" })} className={`side-item${active === "#calendar" ? " active" : ""}`}>
        <span className="side-icon">📅</span>
        <span className="side-name">Calendar</span>
      </a>
      {(review.count > 0 || active === "#review") && (
        <a href={href({ name: "review" })} className={`side-item${active === "#review" ? " active" : ""}`} title="Changes Claude made that you haven't reviewed">
          <span className="side-icon claude-mark">✦</span>
          <span className="side-name">Review</span>
          {review.count > 0 && <span className="side-badge">{review.count}</span>}
        </a>
      )}
      <PageTree pagesDb={pagesDb} activePage={activePage} />
      <div className="side-label">Databases</div>
      <nav>
        {databases.filter((d) => d !== pagesDb).map((d) => (
          <a key={d.id} href={href({ name: "db", db: d.id })} className={`side-item${d.id === active ? " active" : ""}`}>
            <span className="side-icon">{d.schema.icon ?? "🗂️"}</span>
            <span className="side-name">{d.schema.name}</span>
            <span className="side-count">{d.pageCount}</span>
          </a>
        ))}
      </nav>
      <button className="side-item add" onClick={pop.open}>
        <span className="side-icon">＋</span> New database
      </button>
      {pop.anchor && <NewDatabase anchor={pop.anchor} onClose={pop.close} databases={databases} />}
      <div className="side-foot muted small">Plain markdown files · versioned with git</div>
    </aside>
  );
}

const OPEN_KEY = "acta.sidebar.openPages";

/** Free-standing pages as a tree (nested through their Parent), Notion-style. */
function PageTree({ pagesDb, activePage }: { pagesDb?: DatabaseInfo; activePage?: string }) {
  const { bump } = useLive();
  const { data } = useLiveQuery(() => (pagesDb ? api.pages(pagesDb.id) : Promise.resolve(undefined)), [pagesDb?.id]);
  const [open, setOpen] = useState<Set<string>>(() => new Set(JSON.parse(localStorage.getItem(OPEN_KEY) ?? "[]") as string[]));
  const toggle = (id: string, value?: boolean) =>
    setOpen((prev) => {
      const next = new Set(prev);
      if (value ?? !next.has(id)) next.add(id);
      else next.delete(id);
      localStorage.setItem(OPEN_KEY, JSON.stringify([...next]));
      return next;
    });

  // Group by parent; a page whose parent is missing (deleted, renamed outside Acta) shows at the top level.
  // Pages inside a task or project are left out: they're reached from that page.
  const pages = [...(data?.pages ?? [])].sort((a, b) => a.created.localeCompare(b.created));
  const ids = new Set(pages.map((p) => p.id));
  // Same rule as the server's Vault.parentKey: the "parent" relation, else one to this database or to any.
  const relations = Object.entries(pagesDb?.schema.properties ?? {}).filter(([, d]) => d.type === "relation");
  const parentKey = (
    relations.find(([k]) => k === "parent") ?? relations.find(([, d]) => d.database === pagesDb?.id || d.database === ANY_DATABASE)
  )?.[0];
  const parentOf = (p: PageSummary) => {
    const id = parentKey ? p.relations[parentKey]?.[0]?.id : undefined;
    return id && ids.has(id) && id !== p.id ? id : "";
  };
  const children = new Map<string, PageSummary[]>();
  const insideOther = (p: PageSummary) => {
    const id = parentKey ? p.relations[parentKey]?.[0]?.id : undefined;
    return !!id && !ids.has(id);
  };
  for (const p of pages) if (!insideOther(p)) children.set(parentOf(p), [...(children.get(parentOf(p)) ?? []), p]);

  const create = async (parent?: string) => {
    try {
      const page = await api.createFreePage({ title: "Untitled", parent });
      if (parent) toggle(parent, true);
      bump();
      go({ name: "page", id: page.id });
    } catch (e) {
      notifyError((e as Error).message);
    }
  };

  const render = (p: PageSummary, depth: number, seen: Set<string>) => {
    const kids = seen.has(p.id) ? [] : (children.get(p.id) ?? []);
    const isOpen = open.has(p.id);
    return (
      <div key={p.id}>
        <a href={href({ name: "page", id: p.id })} className={`side-item tree-item${p.id === activePage ? " active" : ""}`} style={{ paddingLeft: 4 + depth * 14 }}>
          <button
            className="tree-toggle"
            title={isOpen ? "Collapse" : "Expand"}
            onClick={(e) => {
              e.preventDefault();
              toggle(p.id);
            }}
          >
            {kids.length ? (isOpen ? "▾" : "▸") : ""}
          </button>
          <span className="side-icon">{p.icon ?? "📄"}</span>
          <span className="side-name">{p.title}</span>
          <ClaudeMark pageId={p.id} />
          <button
            className="tree-add"
            title="Add a page inside"
            onClick={(e) => {
              e.preventDefault();
              void create(p.id);
            }}
          >
            ＋
          </button>
        </a>
        {isOpen && kids.map((k) => render(k, depth + 1, new Set([...seen, p.id])))}
      </div>
    );
  };

  return (
    <>
      <div className="side-label side-label-row">
        <span>Pages</span>
        <button className="tree-add visible" title="New page" onClick={() => void create()}>
          ＋
        </button>
      </div>
      <nav>{(children.get("") ?? []).map((p) => render(p, 0, new Set()))}</nav>
      {!pages.length && (
        <button className="side-item add" onClick={() => void create()}>
          <span className="side-icon">＋</span> New page
        </button>
      )}
    </>
  );
}

function NewDatabase({ anchor, onClose, databases }: { anchor: DOMRect; onClose: () => void; databases: DatabaseInfo[] }) {
  const { bump } = useLive();
  const [name, setName] = useState("");
  const [icon, setIcon] = useState("");
  const [partOf, setPartOf] = useState("");
  const { data: setup } = useLiveQuery(() => api.calendarSetup(), []);
  const create = async () => {
    if (!name.trim()) return;
    try {
      // A layer: the whole database is part of a project (e.g. companies → Job search).
      const db = await api.createDatabase({ name: name.trim(), icon: icon.trim() || undefined, partOf: partOf || undefined });
      bump();
      onClose();
      go({ name: "db", db: db.id });
    } catch (e) {
      notifyError((e as Error).message);
    }
  };
  return (
    <Popover anchor={anchor} onClose={onClose}>
      <div className="pad stack">
        <div className="row">
          <input className="input emoji-input" placeholder="🗂️" value={icon} onChange={(e) => setIcon(e.target.value)} />
          <input autoFocus className="input" placeholder="Database name" value={name} onChange={(e) => setName(e.target.value)} onKeyDown={(e) => e.key === "Enter" && create()} />
        </div>
        <label className="small muted">Part of</label>
        <select className="input" value={partOf} onChange={(e) => setPartOf(e.target.value)}>
          <option value="">Nothing (a top-level database)</option>
          {(setup?.groups ?? []).map((g) => (
            <option key={g.id} value={g.title}>
              {g.title}
            </option>
          ))}
        </select>
        <button className="btn primary" onClick={create} disabled={!name.trim()}>
          Create database
        </button>
        <div className="hint">
          A layer, e.g. Companies as part of Job search. Its pages, and tasks whose Parent is one of them, show up under that project with its color.
        </div>
      </div>
    </Popover>
  );
}
