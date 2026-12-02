import { useEffect, useState } from "react";
import { api, type DatabaseInfo } from "./api.ts";
import { Popover, usePopover } from "./components.tsx";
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
      <Sidebar databases={databases ?? []} active={route.name === "db" ? route.db : undefined} />
      <main className="main">
        {error && <div className="error">Can't reach the Acta server: {error}</div>}
        {databases && route.name === "db" && <DatabaseView key={route.db} dbId={route.db} viewIndex={route.view} databases={databases} />}
        {databases && route.name === "page" && <PageView id={route.id} databases={databases} />}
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
      {pop.anchor && <NewDatabase anchor={pop.anchor} onClose={pop.close} />}
      <div className="side-foot muted small">Plain markdown files · versioned with git</div>
    </aside>
  );
}

function NewDatabase({ anchor, onClose }: { anchor: DOMRect; onClose: () => void }) {
  const { bump } = useLive();
  const [name, setName] = useState("");
  const [icon, setIcon] = useState("");
  const create = async () => {
    if (!name.trim()) return;
    try {
      const db = await api.createDatabase({ name: name.trim(), icon: icon.trim() || undefined });
      bump();
      onClose();
      go({ name: "db", db: db.id });
    } catch (e) {
      alert((e as Error).message);
    }
  };
  return (
    <Popover anchor={anchor} onClose={onClose}>
      <div className="pad stack">
        <div className="row">
          <input className="input emoji-input" placeholder="🗂️" value={icon} onChange={(e) => setIcon(e.target.value)} />
          <input autoFocus className="input" placeholder="Database name" value={name} onChange={(e) => setName(e.target.value)} onKeyDown={(e) => e.key === "Enter" && create()} />
        </div>
        <button className="btn primary" onClick={create} disabled={!name.trim()}>
          Create database
        </button>
        <div className="hint">Creates a folder with a _database.yaml schema. Add properties from the table header.</div>
      </div>
    </Popover>
  );
}
