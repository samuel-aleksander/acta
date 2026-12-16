import { useEffect, useState } from "react";
import { confirmDialog, notifyError, promptDialog } from "./dialogs.tsx";
import { api, propName, type DatabaseInfo } from "./api.ts";
import { EmojiInput, goPage, PageLink, PropertyField, TYPE_ICONS, formatDate, useDocumentTitle, usePopover } from "./components.tsx";
import { EmbeddedDatabase } from "./DatabaseView.tsx";
import { Editor } from "./Editor.tsx";
import { useLive, useLiveQuery } from "./live.tsx";
import { AddPropertyMenu, PropertyMenu } from "./PropertyMenus.tsx";
import { PageReviewBanner, usePageReview } from "./Review.tsx";
import { go, href } from "./router.ts";

export function PageView({ id, databases }: { id: string; databases: DatabaseInfo[] }) {
  const { bump } = useLive();
  const { data: page, error } = useLiveQuery(() => api.page(id), [id]);
  const [title, setTitle] = useState<string | null>(null);
  const [menu, setMenu] = useState<{ key: string; anchor: DOMRect } | null>(null);
  const add = usePopover();
  const review = usePageReview(id);
  const [highlight, setHighlight] = useState(true);
  useDocumentTitle(page?.title);
  // Opened by title (a [[link]] in page text): switch the address to the page's id.
  useEffect(() => {
    if (page && page.id !== id) window.location.replace(href({ name: "page", id: page.id }));
  }, [page, id]);
  if (error) return <div className="empty">{error.includes("not found") || error.startsWith("No page") ? "This page doesn't exist anymore (deleted or renamed outside Acta)." : error}</div>;
  if (!page) return <div className="empty muted">Loading…</div>;
  const db = databases.find((d) => d.id === page.database);
  if (!db) return null;
  // Free-standing pages read like documents: only show computed links that have something in them.
  // On a task or project, its sub-pages show once it has some (made with /page).
  const isDoc = db.schema.kind === "pages";
  const isFreePages = (dbId: string) => databases.find((d) => d.id === dbId)?.schema.kind === "pages";
  const reverse = db.reverse.filter((r) =>
    isDoc ? r.sourceDatabase === db.id || page.backlinks[r.key]?.length : !isFreePages(r.sourceDatabase) || page.backlinks[r.key]?.length,
  );
  // Pages from other databases that link here (a project's tasks) show as a table under the
  // text, like the databases that are part of this page; the rest stay as chips.
  const ownDbs = databases.filter((d) => d.partOfPage?.id === page.id);
  const linked = reverse.filter(
    (r) => !isFreePages(r.sourceDatabase) && page.backlinks[r.key]?.length && !ownDbs.some((d) => d.id === r.sourceDatabase),
  );
  const chips = reverse.filter((r) => !linked.includes(r));
  // Breadcrumb starts at the top ancestor's database (e.g. Projects for a page inside a task).
  const rootDb = (isDoc && databases.find((d) => d.id === page.lineage[0]?.database)) || db;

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
        <a href={href({ name: "db", db: rootDb.id })}>
          {rootDb.schema.icon} {rootDb.schema.name}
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
            const parent = page.lineage[page.lineage.length - 1];
            go(isDoc && parent ? { name: "page", id: parent.id } : { name: "db", db: db.id });
          }}
        >
          Delete
        </button>
      </div>
      <PageReviewBanner
        pageId={page.id}
        changes={review.changes}
        databases={databases}
        highlights={review.textBefore !== undefined ? { on: highlight, toggle: () => setHighlight((h) => !h) } : undefined}
      />
      <div className="page-head">
        <EmojiInput value={page.icon} onChange={(icon) => api.updatePage(page.id, { icon }).then(bump)} />
        <input
          className="page-title"
          // A fresh page from the sidebar: start by naming it.
          autoFocus={isDoc && /^Untitled( \d+)?$/.test(page.title) && !page.body}
          onFocus={(e) => isDoc && /^Untitled( \d+)?$/.test(page.title) && e.target.select()}
          value={title ?? page.title}
          onChange={(e) => setTitle(e.target.value)}
          onBlur={saveTitle}
          onKeyDown={(e) => e.key === "Enter" && (e.target as HTMLInputElement).blur()}
        />
      </div>
      <div className="props">
        {Object.entries(db.schema.properties).map(([k, def]) => (
          <div className={`prop-row${review.changedKeys.has(k) ? " claude-changed" : ""}`} key={k} title={review.changedKeys.has(k) ? "Changed by Claude, waiting for review" : undefined}>
            <div className="prop-label" onClick={(e) => setMenu({ key: k, anchor: e.currentTarget.getBoundingClientRect() })}>
              <span className="type-icon">{TYPE_ICONS[def.type]}</span> {propName(k, def)}
            </div>
            <PropertyField db={db} page={page} propKey={k} className="prop-value" placeholder="Empty" />
          </div>
        ))}
        {chips.map((r) => (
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
        highlightFrom={highlight ? review.textBefore : undefined}
        highlightClaudeText={review.textAfter}
        // The new page goes inside this one, whatever it is (a page, a task, a project).
        onNewPage={async () => {
          const created = await api.createFreePage({ title: "Untitled", parent: page.id });
          bump();
          return created;
        }}
        onSave={async (body) => {
          try {
            await api.updatePage(page.id, { body });
          } catch (e) {
            notifyError((e as Error).message);
          }
        }}
      />
      {linked.map((r) => {
        const source = databases.find((d) => d.id === r.sourceDatabase);
        return source && <EmbeddedDatabase key={r.key} db={source} databases={databases} title={r.name} linkedTo={{ property: r.sourceProperty, page }} />;
      })}
      {ownDbs.map((d) => (
        <EmbeddedDatabase key={d.id} db={d} databases={databases} />
      ))}
      <button
        className="btn ghost small add-inside"
        title={`A database that is part of “${page.title}”, shown here and under it in the sidebar`}
        onClick={async () => {
          const name = await promptDialog(`New database inside “${page.title}”`, { placeholder: "Database name", confirmLabel: "Create" });
          if (!name?.trim()) return;
          try {
            await api.createDatabase({ name: name.trim(), partOf: page.title });
          } catch (e) {
            notifyError((e as Error).message);
          }
          bump();
        }}
      >
        + Add a database inside
      </button>
      {menu && <PropertyMenu db={db} propKey={menu.key} anchor={menu.anchor} onClose={() => setMenu(null)} usedBy={db.pageCount} />}
      {add.anchor && <AddPropertyMenu db={db} anchor={add.anchor} onClose={add.close} databases={databases} />}
    </div>
  );
}
