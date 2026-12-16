// Reviewing Claude's changes: they land straight away, and wait here until you keep
// or undo them. A sidebar entry with the count, a page listing every change as a diff,
// a banner on pages Claude touched, a ✦ on its rows, cards and calendar blocks, and a
// toast when a change arrives.
import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import { api, type DatabaseInfo, type DiffLine, type PropertyDef, type ReviewChange, type ReviewFile, type ReviewSummary } from "./api.ts";
import { Chip, PageLink, ValueView } from "./components.tsx";
import { notifyError } from "./dialogs.tsx";
import { useLive, useLiveQuery } from "./live.tsx";
import { go, href } from "./router.ts";

const EMPTY: ReviewSummary = { count: 0, pages: {}, databases: [] };
const ReviewContext = createContext<ReviewSummary>(EMPTY);

/** Which pages have Claude changes waiting for review; refreshed on every vault change. */
export function ReviewProvider({ children }: { children: ReactNode }) {
  const { data } = useLiveQuery(() => api.reviewSummary(), []);
  return <ReviewContext.Provider value={data ?? EMPTY}>{children}</ReviewContext.Provider>;
}

export const useReviewSummary = () => useContext(ReviewContext);

/** ✦ next to a page Claude created or changed that you haven't reviewed yet. */
export function ClaudeMark({ pageId }: { pageId: string }) {
  const state = useReviewSummary().pages[pageId];
  if (!state) return null;
  return (
    <span className="claude-mark" title={state === "created" ? "Claude created this page. Review it." : "Claude changed this page. Review it."}>
      ✦
    </span>
  );
}

export function timeAgo(iso: string): string {
  const s = (Date.now() - new Date(iso).getTime()) / 1000;
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  return new Date(iso).toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

async function act(fn: () => Promise<unknown>, bump: () => void): Promise<boolean> {
  try {
    await fn();
    return true;
  } catch (e) {
    notifyError((e as Error).message);
    return false;
  } finally {
    bump();
  }
}

// ------------------------------------------------------------------ the Review page

export function ReviewView({ databases }: { databases: DatabaseInfo[] }) {
  const { bump } = useLive();
  const { data: changes, error } = useLiveQuery(() => api.review(), []);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    document.title = "Review · Acta";
  }, []);
  const all = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    await act(fn, bump);
    setBusy(false);
  };
  return (
    <div className="review-view">
      <div className="review-head">
        <h1>
          <span className="claude-mark big">✦</span> Claude's changes
        </h1>
        <span className="spacer" />
        {!!changes?.length && (
          <>
            <button className="btn" disabled={busy} onClick={() => all(() => api.keepAll())}>
              Keep all
            </button>
            <button
              className="btn"
              disabled={busy}
              onClick={() =>
                all(async () => {
                  const r = await api.undoAll();
                  if (r.failed.length) throw new Error(`Undid ${r.undone}. ${r.failed.length} couldn't be undone: ${r.failed[0].error}`);
                })
              }
            >
              Undo all
            </button>
          </>
        )}
      </div>
      <p className="muted review-intro">
        Changes Claude makes through MCP are saved right away, so it can build on them. They stay here until you keep them or undo them. Undo takes back that
        one change and keeps anything edited after it.
      </p>
      {error && <div className="error">{error}</div>}
      {changes && !changes.length && <div className="empty">Nothing to review. Claude's next changes will show up here.</div>}
      {changes?.map((c) => <ChangeCard key={c.id} change={c} databases={databases} />)}
    </div>
  );
}

export function ChangeCard({ change, databases, focusPage }: { change: ReviewChange; databases: DatabaseInfo[]; focusPage?: string }) {
  const { bump } = useLive();
  const [busy, setBusy] = useState(false);
  const run = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    await act(fn, bump);
    setBusy(false);
  };
  // On a page's own banner, show that page's file first.
  const files = focusPage ? [...change.files].sort((a, b) => Number(b.page?.id === focusPage) - Number(a.page?.id === focusPage)) : change.files;
  return (
    <div className="change-card">
      <div className="change-head">
        <span className="claude-mark">✦</span>
        <span className="change-title">{change.message}</span>
        <span className="muted small nowrap" title={new Date(change.at).toLocaleString()}>
          {timeAgo(change.at)}
        </span>
        <span className="spacer" />
        <button className="btn small" disabled={busy} onClick={() => run(() => api.keepChange(change.id))} title="Keep this change as it is">
          Keep
        </button>
        <button
          className="btn small"
          disabled={busy}
          onClick={() => run(() => api.undoChange(change.id))}
          title={change.files.length > 1 ? `Takes back the whole change (${change.files.length} files)` : "Take this change back"}
        >
          Undo
        </button>
      </div>
      {files.map((f) => (
        <FileDiff key={f.path + (f.oldPath ?? "")} file={f} databases={databases} />
      ))}
    </div>
  );
}

const STATUS: Record<ReviewFile["status"], string> = { added: "New", modified: "Edited", deleted: "Deleted", renamed: "Renamed" };

function FileDiff({ file, databases }: { file: ReviewFile; databases: DatabaseInfo[] }) {
  const db = databases.find((d) => d.id === file.database);
  const title =
    file.kind === "schema" ? (
      <span>
        {db?.schema.icon ?? "🗂️"} {db ? <a href={href({ name: "db", db: db.id })}>{db.schema.name}</a> : file.database} <span className="muted">· database settings</span>
      </span>
    ) : file.page?.id ? (
      <PageLink page={file.page} />
    ) : (
      <span>{file.page?.title ?? file.path}</span>
    );
  const status = file.kind === "schema" ? (file.status === "added" ? "New" : file.status === "deleted" ? "Removed" : "Changed") : STATUS[file.status];
  return (
    <div className="file-diff">
      <div className="file-head">
        <span className={`diff-badge ${file.status}`}>{status}</span>
        {title}
        {file.page && db && <span className="muted small">in {db.schema.name}</span>}
      </div>
      {file.rename && (
        <div className="diff-props">
          <div className="diff-prop">
            <span className="diff-name">Title</span>
            <span className="diff-old">{file.rename.before}</span>
            <span className="diff-arrow">→</span>
            <span className="diff-new">{file.rename.after}</span>
          </div>
        </div>
      )}
      {file.schema.length > 0 && (
        <ul className="diff-schema">
          {file.schema.map((line, i) => (
            <li key={i}>{line}</li>
          ))}
        </ul>
      )}
      {file.status !== "deleted" && file.properties.length > 0 && (
        <div className="diff-props">
          {file.properties.map((p) => {
            const def = db?.schema.properties[p.key];
            return (
              <div className="diff-prop" key={p.key}>
                <span className="diff-name">{p.name}</span>
                {file.status !== "added" && (
                  <>
                    <span className="diff-old">{isEmpty(p.before) ? <span className="muted">Empty</span> : <DiffValue def={def} value={p.before} />}</span>
                    <span className="diff-arrow">→</span>
                  </>
                )}
                <span className="diff-new">{isEmpty(p.after) ? <span className="muted">Empty</span> : <DiffValue def={def} value={p.after} />}</span>
              </div>
            );
          })}
        </div>
      )}
      {file.body.length > 0 && file.status !== "deleted" && <BodyDiff lines={file.body} />}
      {file.status === "deleted" && <div className="muted small diff-note">Moved to the vault's .trash folder. Undo brings it back.</div>}
    </div>
  );
}

const isEmpty = (v: unknown) => v === undefined || v === null || v === "" || (Array.isArray(v) && v.length === 0);

function DiffValue({ def, value }: { def?: PropertyDef; value: unknown }) {
  if (!def) return <span>{typeof value === "object" ? JSON.stringify(value) : String(value)}</span>;
  if (def.type === "relation") {
    const titles = (Array.isArray(value) ? value : [value]).map((v) => String(v).replace(/^\[\[|\]\]$/g, ""));
    return (
      <span className="chips">
        {titles.map((t) => (
          <Chip key={t}>{t}</Chip>
        ))}
      </span>
    );
  }
  return <ValueView def={def} value={value} />;
}

function BodyDiff({ lines }: { lines: DiffLine[] }) {
  return (
    <div className="body-diff">
      {lines.map((l, i) =>
        l.op === "gap" ? (
          <div key={i} className="diff-line gap">
            ⋯ {l.count} unchanged line{l.count === 1 ? "" : "s"}
          </div>
        ) : (
          <div key={i} className={`diff-line ${l.op}`}>
            <span className="diff-sign">{l.op === "add" ? "+" : l.op === "del" ? "−" : " "}</span>
            {l.text || " "}
          </div>
        ),
      )}
    </div>
  );
}

// ------------------------------------------------------------------ on a page

/**
 * Claude's unreviewed changes to one page, the property keys they changed, and the page
 * text from before the oldest of them (to highlight what changed since; not for pages
 * Claude created, where all of it is new).
 */
export function usePageReview(pageId: string): { changes: ReviewChange[]; changedKeys: Set<string>; textBefore?: string; textAfter?: string } {
  const marked = !!useReviewSummary().pages[pageId];
  const { data } = useLiveQuery(() => (marked ? api.review(pageId) : Promise.resolve([])), [pageId, marked]);
  const changes = data ?? [];
  const changedKeys = new Set(changes.flatMap((c) => c.files.filter((f) => f.page?.id === pageId).flatMap((f) => f.properties.map((p) => p.key))));
  const created = changes.some((c) => c.pages.some((p) => p.id === pageId && p.created));
  const withText = changes.flatMap((c) => c.files.filter((f) => f.page?.id === pageId && f.bodyBefore !== undefined));
  // Newest first: the last is the oldest. The text as Claude left it tells later edits apart.
  const textBefore = created ? undefined : withText[withText.length - 1]?.bodyBefore;
  return { changes, changedKeys, textBefore, textAfter: withText[0]?.bodyAfter };
}

export function PageReviewBanner({
  pageId,
  changes,
  databases,
  highlights,
}: {
  pageId: string;
  changes: ReviewChange[];
  databases: DatabaseInfo[];
  /** Present when the page text changed: whether it's highlighted in the editor. */
  highlights?: { on: boolean; toggle: () => void };
}) {
  const { bump } = useLive();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  if (!changes.length) return null;
  const created = changes.some((c) => c.pages.some((p) => p.id === pageId && p.created));
  const what =
    changes.length > 1 ? `Claude made ${changes.length} changes to this page` : created ? "Claude created this page" : "Claude changed this page";
  const run = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    await act(fn, bump);
    setBusy(false);
  };
  return (
    <div className="claude-banner">
      <div className="claude-banner-row">
        <span className="claude-mark">✦</span>
        <span>
          {what} <span className="muted">· {timeAgo(changes[0].at)}</span>
        </span>
        <span className="spacer" />
        {highlights && (
          <button className="btn ghost small" onClick={highlights.toggle} title="Highlight Claude's changes in the page text below">
            {highlights.on ? "Hide highlights" : "Highlight text"}
          </button>
        )}
        <button className="btn ghost small" onClick={() => setOpen((o) => !o)}>
          {open ? "Hide changes" : "See changes"}
        </button>
        <button className="btn small" disabled={busy} onClick={() => run(async () => { for (const c of changes) await api.keepChange(c.id); })}>
          Keep
        </button>
        <button
          className="btn small"
          disabled={busy}
          title={created ? "Moves the page to the trash" : "Takes back Claude's changes and keeps your later edits"}
          onClick={() =>
            run(async () => {
              for (const c of changes) await api.undoChange(c.id); // newest first
              if (created) go({ name: "review" });
            })
          }
        >
          Undo
        </button>
      </div>
      {open && (
        <div className="claude-banner-changes">
          {changes.map((c) => (
            <ChangeCard key={c.id} change={c} databases={databases} focusPage={pageId} />
          ))}
        </div>
      )}
    </div>
  );
}

// ------------------------------------------------------------------ live toast

/** A note at the bottom when Claude changes something, with a link to review it. */
export function ClaudeToast() {
  const { last } = useLive();
  const [toast, setToast] = useState<{ change: ReviewChange; key: number } | null>(null);
  useEffect(() => {
    if (last?.kind !== "review" || last.actor !== "claude") return;
    let alive = true;
    api
      .review()
      .then(([latest]) => alive && latest && setToast({ change: latest, key: Date.now() }))
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [last]);
  useEffect(() => {
    if (!toast) return;
    const t = window.setTimeout(() => setToast(null), 8000);
    return () => window.clearTimeout(t);
  }, [toast]);
  if (!toast) return null;
  const page = toast.change.pages.find((p) => p.id);
  return (
    <div className="claude-toast" key={toast.key}>
      <span className="claude-mark">✦</span>
      <span className="claude-toast-text">{toast.change.message}</span>
      {page && (
        <button className="btn ghost small" onClick={() => (go({ name: "page", id: page.id }), setToast(null))}>
          Open
        </button>
      )}
      <button className="btn small" onClick={() => (go({ name: "review" }), setToast(null))}>
        Review
      </button>
      <button className="claude-toast-close" title="Dismiss" onClick={() => setToast(null)}>
        ×
      </button>
    </div>
  );
}
