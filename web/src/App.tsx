import { useEffect, useState } from "react";
import { notifyError } from "./dialogs.tsx";
import { api, type DatabaseInfo, type SidebarTree, type TreeNode } from "./api.ts";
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
  const review = useReviewSummary();
  const { data: tree } = useLiveQuery(() => api.tree(), []);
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
      <Tree tree={tree} databases={databases} active={activePage ?? active} />
      <button className="side-item add" onClick={pop.open}>
        <span className="side-icon">＋</span> New database
      </button>
      {pop.anchor && <NewDatabase anchor={pop.anchor} onClose={pop.close} databases={databases} />}
      <div className="side-foot muted small">Plain markdown files · versioned with git</div>
    </aside>
  );
}

const OPEN_KEY = "acta.sidebar.openPages";
/** Key of a tree item in the remembered open set: page ids as they are, databases as "db:<id>". */
const nodeKey = (n: TreeNode) => (n.kind === "database" ? `db:${n.id}` : n.id);

/**
 * Pages and databases as one tree, nested by what they are part of: a database under its
 * project, a page under its Parent. Projects show under their database; tasks only when
 * something sits inside them.
 */
function Tree({ tree, databases, active }: { tree?: SidebarTree; databases: DatabaseInfo[]; active?: string }) {
  const { bump } = useLive();
  const [open, setOpen] = useState<Set<string>>(() => new Set(JSON.parse(localStorage.getItem(OPEN_KEY) ?? "[]") as string[]));
  const update = (change: (next: Set<string>) => void) =>
    setOpen((prev) => {
      const next = new Set(prev);
      change(next);
      if (next.size === prev.size && [...next].every((k) => prev.has(k))) return prev;
      localStorage.setItem(OPEN_KEY, JSON.stringify([...next]));
      return next;
    });
  const toggle = (key: string, value?: boolean) => update((next) => ((value ?? !next.has(key)) ? next.add(key) : next.delete(key)));

  // Open the way down to what's on screen, so it shows in the tree.
  useEffect(() => {
    if (!tree || !active) return;
    const find = (list: TreeNode[], path: string[]): string[] | undefined => {
      for (const n of list) {
        if (n.id === active) return path;
        const found = find(n.children, [...path, nodeKey(n)]);
        if (found) return found;
      }
    };
    const path = find([...tree.pages, ...tree.databases], []);
    if (path?.length) update((next) => path.forEach((k) => next.add(k)));
  }, [tree, active]);

  const pagesDb = databases.find((d) => d.schema.kind === "pages");
  const create = async (inside?: TreeNode) => {
    try {
      const page =
        inside?.kind === "database"
          ? await api.createPage(inside.id, { title: "Untitled" })
          : await api.createFreePage({ title: "Untitled", parent: inside?.id });
      if (inside) toggle(nodeKey(inside), true);
      bump();
      go({ name: "page", id: page.id });
    } catch (e) {
      notifyError((e as Error).message);
    }
  };

  const render = (n: TreeNode, depth: number) => {
    const key = nodeKey(n);
    const isOpen = open.has(key);
    const isDb = n.kind === "database";
    return (
      <div key={key}>
        <a
          href={href(isDb ? { name: "db", db: n.id } : { name: "page", id: n.id })}
          className={`side-item tree-item${n.id === active ? " active" : ""}`}
          style={{ paddingLeft: 4 + depth * 14 }}
        >
          <button
            className="tree-toggle"
            title={isOpen ? "Collapse" : "Expand"}
            onClick={(e) => {
              e.preventDefault();
              toggle(key);
            }}
          >
            {n.children.length ? (isOpen ? "▾" : "▸") : ""}
          </button>
          <span className="side-icon">{n.icon ?? (isDb ? "🗂️" : "📄")}</span>
          <span className="side-name">{n.title}</span>
          {isDb ? <span className="side-count">{n.count}</span> : <ClaudeMark pageId={n.id} />}
          <button
            className="tree-add"
            title={isDb ? `New page in ${n.title}` : "Add a page inside"}
            onClick={(e) => {
              e.preventDefault();
              void create(n);
            }}
          >
            ＋
          </button>
        </a>
        {isOpen && n.children.map((c) => render(c, depth + 1))}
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
      <nav>{tree?.pages.map((n) => render(n, 0))}</nav>
      {tree && !tree.pages.length && !pagesDb?.pageCount && (
        <button className="side-item add" onClick={() => void create()}>
          <span className="side-icon">＋</span> New page
        </button>
      )}
      <div className="side-label">Databases</div>
      <nav>{tree?.databases.map((n) => render(n, 0))}</nav>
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
