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

  return (
    <div className="app">
      <Sidebar databases={databases ?? []} active={route.name === "db" ? route.db : route.name === "calendar" ? "#calendar" : undefined} />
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

function Sidebar({ databases, active }: { databases: DatabaseInfo[]; active?: string }) {
  const pop = usePopover();
  return (
    <aside className="sidebar">
      <div className="brand">
        <span className="brand-mark">📜</span> Acta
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
  const [parent, setParent] = useState("");
  const create = async () => {
    if (!name.trim()) return;
    try {
      // A layer: each page in the new database belongs to a page in the parent database.
      const properties = parent ? { parent: { name: "Parent", type: "relation" as const, database: parent, reverse: name.trim() } } : undefined;
      const db = await api.createDatabase({ name: name.trim(), icon: icon.trim() || undefined, properties });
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
        <label className="small muted">Each page belongs to</label>
        <select className="input" value={parent} onChange={(e) => setParent(e.target.value)}>
          <option value="">Nothing (a top-level database)</option>
          {databases.map((d) => (
            <option key={d.id} value={d.id}>
              a page in {d.schema.icon} {d.schema.name}
            </option>
          ))}
        </select>
        <button className="btn primary" onClick={create} disabled={!name.trim()}>
          Create database
        </button>
        <div className="hint">
          A layer, e.g. Applications under Projects. Tasks whose Parent is one of its pages show up under the project on the calendar.
        </div>
      </div>
    </Popover>
  );
}
