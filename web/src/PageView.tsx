import { useState } from "react";
import { confirmDialog, notifyError, promptDialog } from "./dialogs.tsx";
import { api, propName, type DatabaseInfo } from "./api.ts";
import { EmojiInput, goPage, PageLink, PropertyField, TYPE_ICONS, formatDate, usePopover } from "./components.tsx";
import { Editor } from "./Editor.tsx";
import { useLive, useLiveQuery } from "./live.tsx";
import { AddPropertyMenu, PropertyMenu } from "./PropertyMenus.tsx";
import { go, href } from "./router.ts";

export function PageView({ id, databases }: { id: string; databases: DatabaseInfo[] }) {
  const { bump } = useLive();
  const { data: page, error } = useLiveQuery(() => api.page(id), [id]);
  const [title, setTitle] = useState<string | null>(null);
  const [menu, setMenu] = useState<{ key: string; anchor: DOMRect } | null>(null);
  const add = usePopover();
  if (error) return <div className="empty">{error.includes("not found") ? "This page doesn't exist anymore (deleted or renamed outside Acta)." : error}</div>;
  if (!page) return <div className="empty muted">Loading…</div>;
  const db = databases.find((d) => d.id === page.database);
  if (!db) return null;

  const saveTitle = async () => {
    if (title !== null && title.trim() && title.trim() !== page.title) {
      try {
        await api.updatePage(page.id, { title: title.trim() });
      } catch (e) {
        notifyError((e as Error).message);
      }
      bump();
    }
    setTitle(null);
  };

  return (
    <div className="page-view" key={page.id}>
      <div className="breadcrumb">
        <a href={href({ name: "db", db: db.id })}>
          {db.schema.icon} {db.schema.name}
        </a>
        {page.lineage.map((a) => (
          <span key={a.id}>
            <span className="muted"> / </span>
            <a href={href({ name: "page", id: a.id })}>{a.title}</a>
          </span>
        ))}
        <span className="muted"> / </span>
        <span>{page.title}</span>
        <span className="spacer" />
        <span className="muted small" title="The markdown file for this page">
          {page.path}
        </span>
        <button
          className="btn ghost small danger"
          onClick={async () => {
            const ok = await confirmDialog(`Move “${page.title}” to the trash? You can recover it from the vault's .trash folder.`, {
              confirmLabel: "Move to trash",
              danger: true,
            });
            if (!ok) return;
            try {
              await api.deletePage(page.id);
            } catch (e) {
              notifyError((e as Error).message);
              return;
            }
            bump();
            go({ name: "db", db: db.id });
          }}
        >
          Delete
        </button>
      </div>
      <div className="page-head">
        <EmojiInput value={page.icon} onChange={(icon) => api.updatePage(page.id, { icon }).then(bump)} />
        <input
          className="page-title"
          value={title ?? page.title}
          onChange={(e) => setTitle(e.target.value)}
          onBlur={saveTitle}
          onKeyDown={(e) => e.key === "Enter" && (e.target as HTMLInputElement).blur()}
        />
      </div>
      <div className="props">
        {Object.entries(db.schema.properties).map(([k, def]) => (
          <div className="prop-row" key={k}>
            <div className="prop-label" onClick={(e) => setMenu({ key: k, anchor: e.currentTarget.getBoundingClientRect() })}>
              <span className="type-icon">{TYPE_ICONS[def.type]}</span> {propName(k, def)}
            </div>
            <PropertyField db={db} page={page} propKey={k} className="prop-value" placeholder="Empty" />
          </div>
        ))}
        {db.reverse.map((r) => (
          <div className="prop-row" key={r.key}>
            <div className="prop-label computed" title={`Pages in ${r.sourceDatabase} that link here`}>
              <span className="type-icon">↖</span> {r.name}
            </div>
            <div className="prop-value static">
              <span className="chips">
                {(page.backlinks[r.key] ?? []).map((b) => (
                  <PageLink key={b.id} page={b} />
                ))}
              </span>
              <button
                className="btn ghost small"
                onClick={async () => {
                  const name = await promptDialog(`New page in ${r.sourceDatabase}, linked to “${page.title}”`, { placeholder: "Title", confirmLabel: "Create" });
                  if (!name?.trim()) return;
                  const created = await api.createPage(r.sourceDatabase, { title: name.trim(), properties: { [r.sourceProperty]: [page.title] } });
                  bump();
                  goPage(created.id);
                }}
              >
                + Add
              </button>
            </div>
          </div>
        ))}
        <div className="prop-row">
          <button className="btn ghost small" onClick={add.open}>
            + Add a property
          </button>
          <span className="muted small timestamps">
            Created {formatDate(page.created)} · Edited {formatDate(page.updated)}
          </span>
        </div>
      </div>
      <div className="divider" />
      <Editor
        key={page.id}
        markdown={page.body}
        onSave={async (body) => {
          try {
            await api.updatePage(page.id, { body });
          } catch (e) {
            notifyError((e as Error).message);
          }
        }}
      />
      {menu && <PropertyMenu db={db} propKey={menu.key} anchor={menu.anchor} onClose={() => setMenu(null)} usedBy={db.pageCount} />}
      {add.anchor && <AddPropertyMenu db={db} anchor={add.anchor} onClose={add.close} databases={databases} />}
    </div>
  );
}
