import { useEffect, useState } from "react";
import { notifyError } from "./dialogs.tsx";
import { api, type DatabaseInfo } from "./api.ts";
import { Popover, usePopover } from "./components.tsx";
import { CalendarView } from "./CalendarView.tsx";
import { DatabaseView } from "./DatabaseView.tsx";
import { useLive, useLiveQuery } from "./live.tsx";
import { PageView } from "./PageView.tsx";
import { go, href, useRoute } from "./router.ts";

export function App() {
  const route = useRoute();
  const { data: databases, error } = useLiveQuery(() => api.databases(), []);

  // Land on the first database.
  useEffect(() => {
    if (route.name === "home" && databases?.length) go({ name: "db", db: databases[0].id });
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
          active={route.name === "db" ? route.db : route.name === "calendar" ? "#calendar" : undefined}
          onHide={() => setHidden(true)}
        />
      )}
      <main className="main">
        {error && <div className="error">Can't reach the Acta server: {error}</div>}
        {databases && route.name === "db" && <DatabaseView key={route.db} dbId={route.db} viewIndex={route.view} databases={databases} />}
        {databases && route.name === "page" && <PageView id={route.id} databases={databases} />}
        {databases && route.name === "calendar" && <CalendarView databases={databases} />}
        {databases && route.name === "home" && databases.length === 0 && <div className="empty">No databases yet. Create one from the sidebar.</div>}
      </main>
    </div>
  );
}

const HIDDEN_KEY = "acta.sidebar.hidden";

function Sidebar({ databases, active, onHide }: { databases: DatabaseInfo[]; active?: string; onHide: () => void }) {
  const pop = usePopover();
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
      <div className="side-label">Databases</div>
      <nav>
        {databases.map((d) => (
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
