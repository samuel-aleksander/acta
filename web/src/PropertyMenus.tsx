import { useState } from "react";
import { confirmDialog, notifyError } from "./dialogs.tsx";
import { ANY_DATABASE, api, propName, PROPERTY_TYPES, type DatabaseInfo, type PropertyType } from "./api.ts";
import { Popover, TYPE_ICONS, TYPE_LABELS } from "./components.tsx";
import { useLive, useLiveQuery } from "./live.tsx";

const toKey = (name: string) => {
  const words = name.replace(/[^A-Za-z0-9]+/g, " ").trim().split(" ").filter(Boolean);
  const k = words.map((w, i) => (i === 0 ? w.toLowerCase() : w[0].toUpperCase() + w.slice(1).toLowerCase())).join("");
  return /^[0-9]/.test(k) ? `p${k}` : k;
};

/** Menu for an existing property: rename, change type, delete. */
export function PropertyMenu({ db, propKey, anchor, onClose, usedBy }: { db: DatabaseInfo; propKey: string; anchor: DOMRect; onClose: () => void; usedBy: number }) {
  const def = db.schema.properties[propKey];
  const { bump } = useLive();
  const { data: databases } = useLiveQuery(() => api.databases(), []);
  const [name, setName] = useState(propName(propKey, def));
  const run = async (fn: () => Promise<unknown>) => {
    try {
      await fn();
    } catch (e) {
      notifyError((e as Error).message);
    }
    bump();
  };
  const rename = () => {
    const n = name.trim();
    if (!n || n === propName(propKey, def)) return;
    // Keep the file key in step with the name when the key was derived from it.
    const derived = toKey(propName(propKey, def)) === propKey;
    const newKey = derived ? toKey(n) : undefined;
    void run(() => api.updateProperty(db.id, propKey, { name: n, ...(newKey && newKey !== propKey && !(newKey in db.schema.properties) ? { key: newKey } : {}) }));
  };
  if (!def) return null;
  return (
    <Popover anchor={anchor} onClose={() => (rename(), onClose())} width={260}>
      <div className="pad">
        <input
          autoFocus
          className="input"
          value={name}
          onChange={(e) => setName(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              rename();
              onClose();
            }
          }}
        />
        <div className="hint">
          Stored as <code>{propKey}</code> in each page's frontmatter
        </div>
      </div>
      {def.type === "relation" && (
        <div className="pad">
          <div className="small muted">Links to</div>
          <select
            className="input"
            value={def.database}
            onChange={async (e) => {
              const next = e.target.value;
              if (next !== ANY_DATABASE && usedBy > 0 && !(await confirmDialog("Existing links stay as they are; links to pages outside the new database will show as missing. Continue?"))) return;
              void run(() => api.updateProperty(db.id, propKey, { database: next }));
            }}
          >
            {(databases ?? []).map((d) => (
              <option key={d.id} value={d.id}>
                {d.schema.icon} {d.schema.name}
              </option>
            ))}
            <option value={ANY_DATABASE}>Any database (a parent in any layer)</option>
          </select>
        </div>
      )}
      <div className="menu-label">Type</div>
      <div className="menu-list">
        {PROPERTY_TYPES.filter((t) => t !== "relation" || def.type === "relation").map((t) => (
          <div
            key={t}
            className={`menu-item${t === def.type ? " active" : ""}`}
            onClick={async () => {
              if (t === def.type) return;
              if (usedBy > 0 && !(await confirmDialog(`Change "${propName(propKey, def)}" to ${TYPE_LABELS[t]}? Values in ${usedBy} page(s) will be converted; values that can't convert are removed.`, { confirmLabel: "Change type" }))) return;
              void run(() => api.updateProperty(db.id, propKey, { type: t }));
              onClose();
            }}
          >
            <span className="type-icon">{TYPE_ICONS[t]}</span> {TYPE_LABELS[t]}
            {t === def.type && <span className="check">✓</span>}
          </div>
        ))}
      </div>
      <div className="menu-sep" />
      <div
        className="menu-item danger"
        onClick={async () => {
          if (!(await confirmDialog(`Delete property "${propName(propKey, def)}"? Its values are removed from ${usedBy} page(s). (Recoverable from the vault's git history.)`, { confirmLabel: "Delete property", danger: true }))) return;
          void run(() => api.removeProperty(db.id, propKey));
          onClose();
        }}
      >
        Delete property
      </div>
    </Popover>
  );
}

/** "+" column: add a property. */
export function AddPropertyMenu({ db, anchor, onClose, databases }: { db: DatabaseInfo; anchor: DOMRect; onClose: () => void; databases: DatabaseInfo[] }) {
  const { bump } = useLive();
  const [name, setName] = useState("");
  const [type, setType] = useState<PropertyType>("text");
  const [target, setTarget] = useState(databases.find((d) => d.id !== db.id)?.id ?? db.id);
  const [reverse, setReverse] = useState(db.schema.name);
  const create = async () => {
    if (!name.trim()) return;
    try {
      await api.addProperty(db.id, {
        name: name.trim(),
        type,
        ...(type === "relation" ? { database: target, reverse: reverse.trim() || db.schema.name } : {}),
      });
      bump();
      onClose();
    } catch (e) {
      notifyError((e as Error).message);
    }
  };
  return (
    <Popover anchor={anchor} onClose={onClose} width={280}>
      <div className="pad stack">
        <input autoFocus className="input" placeholder="Property name" value={name} onChange={(e) => setName(e.target.value)} onKeyDown={(e) => e.key === "Enter" && create()} />
        <select className="input" value={type} onChange={(e) => setType(e.target.value as PropertyType)}>
          {PROPERTY_TYPES.map((t) => (
            <option key={t} value={t}>
              {TYPE_ICONS[t]} {TYPE_LABELS[t]}
            </option>
          ))}
        </select>
        {type === "relation" && (
          <>
            <label className="small muted">Links to database</label>
            <select className="input" value={target} onChange={(e) => setTarget(e.target.value)}>
              {databases.map((d) => (
                <option key={d.id} value={d.id}>
                  {d.schema.icon} {d.schema.name}
                </option>
              ))}
              <option value={ANY_DATABASE}>Any database (a parent in any layer)</option>
            </select>
            <label className="small muted">Shown on the other side as</label>
            <input className="input" value={reverse} onChange={(e) => setReverse(e.target.value)} />
          </>
        )}
        <button className="btn primary" onClick={create} disabled={!name.trim()}>
          Add property
        </button>
      </div>
    </Popover>
  );
}
