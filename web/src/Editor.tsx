import { useEffect, useRef, useState } from "react";
import { filterSuggestionItems, insertOrUpdateBlockForSlashMenu } from "@blocknote/core";
import { getDefaultReactSlashMenuItems, SuggestionMenuController, useCreateBlockNote } from "@blocknote/react";
import { BlockNoteView } from "@blocknote/mantine";
import { go } from "./router.ts";
import { claudeChangesExtension, showChanges } from "./changeHighlights.ts";
import { blocksToMarkdown, markdownToBlocks, PAGE_HREF, pageHref, schema } from "./pageMarkdown.ts";
import "@blocknote/core/fonts/inter.css";
import "@blocknote/mantine/style.css";

function useDarkMode(): boolean {
  const [dark, setDark] = useState(() => window.matchMedia("(prefers-color-scheme: dark)").matches);
  useEffect(() => {
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    const on = () => setDark(mq.matches);
    mq.addEventListener("change", on);
    return () => mq.removeEventListener("change", on);
  }, []);
  return dark;
}

/**
 * Notion-style block editor over the page's markdown body. It saves only after
 * you type, so opening a page never rewrites its file. If the file changes
 * elsewhere (Claude, Obsidian) while you aren't editing, it reloads.
 */
export function Editor({
  markdown,
  onSave,
  onNewPage,
  highlightFrom,
  highlightClaudeText,
}: {
  markdown: string;
  /** The text before Claude's unreviewed changes: what changed since is highlighted. */
  highlightFrom?: string;
  /** The text as Claude left it, so edits made since aren't marked as Claude's. */
  highlightClaudeText?: string;
  onSave: (md: string) => Promise<void>;
  /** "/page": creates a page (inside this one) and returns it, so the editor can link to it. */
  onNewPage?: () => Promise<{ id: string; title: string }>;
}) {
  const editor = useCreateBlockNote({ schema, extensions: [claudeChangesExtension] });
  const dark = useDarkMode();
  const ready = useRef(false);
  const lastSynced = useRef<string | null>(null);
  const timer = useRef<number | undefined>(undefined);
  const dirty = useRef(false);
  const [status, setStatus] = useState<"" | "saving" | "saved">("");

  // Claude's changes are highlighted against this text. They're worked out again when the
  // text comes from elsewhere (loading, Claude, another app); while you type here they
  // just move along with your edits, so your own words aren't marked as Claude's.
  const highlightRef = useRef({ from: highlightFrom, claude: highlightClaudeText });
  highlightRef.current = { from: highlightFrom, claude: highlightClaudeText };
  const [synced, setSynced] = useState(0);

  useEffect(() => {
    if (dirty.current || markdown === lastSynced.current) return;
    ready.current = false;
    editor.replaceBlocks(editor.document, markdownToBlocks(editor, markdown));
    lastSynced.current = markdown;
    setSynced((n) => n + 1);
    // Let BlockNote's own onChange from replaceBlocks pass before tracking edits.
    window.setTimeout(() => (ready.current = true), 0);
  }, [markdown, editor]);

  useEffect(() => {
    let frame = 0;
    const apply = (tries: number) => {
      try {
        showChanges(editor, highlightRef.current.from, highlightRef.current.claude);
      } catch {
        if (tries > 0) frame = requestAnimationFrame(() => apply(tries - 1)); // not mounted yet
      }
    };
    apply(20);
    return () => cancelAnimationFrame(frame);
  }, [highlightFrom, highlightClaudeText, synced, editor]);

  const flush = async () => {
    window.clearTimeout(timer.current);
    if (!dirty.current) return;
    const md = blocksToMarkdown(editor, editor.document);
    lastSynced.current = md;
    setStatus("saving");
    await onSave(md);
    dirty.current = false;
    setStatus("saved");
  };

  useEffect(() => () => void flush(), []); // save on leave

  const newPage = async () => {
    if (!onNewPage) return;
    const page = await onNewPage();
    editor.insertInlineContent([{ type: "link", href: pageHref(page.title), content: page.title }]);
    dirty.current = true;
    await flush(); // the link is saved before we leave for the new page
    go({ name: "page", id: page.id });
  };

  // The menu shows a group header wherever the group changes, so the callout goes
  // right after the last built-in basic block rather than in a group of its own.
  const slashItemsWithCallout = () => {
    const items = getDefaultReactSlashMenuItems(editor);
    const at = items.findLastIndex((i) => i.group === "Basic blocks") + 1;
    items.splice(at, 0, {
      title: "Callout",
      subtext: "Make writing stand out",
      aliases: ["callout", "note", "tip", "warning", "info", "aside"],
      group: "Basic blocks",
      icon: <span>💡</span>,
      onItemClick: () => void insertOrUpdateBlockForSlashMenu(editor, { type: "callout" }),
    });
    return items;
  };

  return (
    <div
      className="editor"
      onClickCapture={(e) => {
        // A link to another page opens it, like a page block in Notion.
        const a = (e.target as HTMLElement).closest("a");
        const href = a?.getAttribute("href");
        if (!href?.startsWith(PAGE_HREF)) return;
        e.preventDefault();
        e.stopPropagation();
        let title = href.slice(PAGE_HREF.length);
        try {
          title = decodeURIComponent(title);
        } catch {
          /* keep it as written */
        }
        go({ name: "page", id: title.split("#")[0].trim() });
      }}
    >
      <BlockNoteView
        editor={editor}
        theme={dark ? "dark" : "light"}
        slashMenu={false}
        onChange={() => {
          if (!ready.current) return;
          dirty.current = true;
          setStatus("");
          window.clearTimeout(timer.current);
          timer.current = window.setTimeout(() => void flush(), 700);
        }}
      >
        <SuggestionMenuController
          triggerCharacter="/"
          getItems={async (query) =>
            filterSuggestionItems(
              [
                ...(onNewPage
                  ? [
                      {
                        title: "Page",
                        subtext: "Add a page inside this page",
                        aliases: ["page", "subpage", "doc", "note"],
                        group: "Pages",
                        icon: <span>📄</span>,
                        onItemClick: () => void newPage(),
                      },
                    ]
                  : []),
                ...slashItemsWithCallout(),
              ],
              query,
            )
          }
        />
      </BlockNoteView>
      <div className="save-status">{status === "saving" ? "Saving…" : status === "saved" ? "Saved" : ""}</div>
    </div>
  );
}
