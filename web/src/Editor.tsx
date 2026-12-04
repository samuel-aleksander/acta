import { useEffect, useRef, useState } from "react";
import { BlockNoteSchema, defaultBlockSpecs, filterSuggestionItems, insertOrUpdateBlockForSlashMenu } from "@blocknote/core";
import { getDefaultReactSlashMenuItems, SuggestionMenuController, useCreateBlockNote } from "@blocknote/react";
import { BlockNoteView } from "@blocknote/mantine";
import { calloutBlock, calloutToMarkdown, splitCallouts } from "./Callout.tsx";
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

const schema = BlockNoteSchema.create({ blockSpecs: { ...defaultBlockSpecs, callout: calloutBlock() } });
type Doc = typeof schema.BlockNoteEditor;
type DocBlock = Doc["document"][number];
type DocPartialBlock = Parameters<Doc["insertBlocks"]>[0][number];

/** Page markdown to blocks; Obsidian callouts become callout blocks. */
function markdownToBlocks(editor: Doc, md: string): DocPartialBlock[] {
  return splitCallouts(md).flatMap((seg): DocPartialBlock[] => {
    const blocks = editor.tryParseMarkdownToBlocks(seg.text);
    if (seg.kind === "md") return blocks;
    // A callout holds one run of text: its paragraphs are joined by line breaks.
    const content = blocks.flatMap((b, i) => [
      ...(i ? [{ type: "text" as const, text: "\n", styles: {} }] : []),
      ...(Array.isArray(b.content) ? b.content : []),
    ]);
    return [{ type: "callout" as const, props: { kind: seg.type }, content }];
  });
}

/** Blocks back to page markdown, writing callouts as Obsidian callouts. */
function blocksToMarkdown(editor: Doc, blocks: DocBlock[]): string {
  const parts: string[] = [];
  let run: DocBlock[] = [];
  const flushRun = () => {
    if (run.length) parts.push(editor.blocksToMarkdownLossy(run).trim());
    run = [];
  };
  for (const b of blocks) {
    if (b.type !== "callout") {
      run.push(b);
      continue;
    }
    flushRun();
    const text = editor.blocksToMarkdownLossy([{ type: "paragraph", content: b.content }]).trim();
    parts.push(calloutToMarkdown(b.props.kind, text));
  }
  flushRun();
  return parts.filter(Boolean).join("\n\n") + "\n";
}

/**
 * Notion-style block editor over the page's markdown body. It saves only after
 * you type, so opening a page never rewrites its file. If the file changes
 * elsewhere (Claude, Obsidian) while you aren't editing, it reloads.
 */
export function Editor({ markdown, onSave }: { markdown: string; onSave: (md: string) => Promise<void> }) {
  const editor = useCreateBlockNote({ schema });
  const dark = useDarkMode();
  const ready = useRef(false);
  const lastSynced = useRef<string | null>(null);
  const timer = useRef<number | undefined>(undefined);
  const dirty = useRef(false);
  const [status, setStatus] = useState<"" | "saving" | "saved">("");

  useEffect(() => {
    if (dirty.current || markdown === lastSynced.current) return;
    ready.current = false;
    editor.replaceBlocks(editor.document, markdownToBlocks(editor, markdown));
    lastSynced.current = markdown;
    // Let BlockNote's own onChange from replaceBlocks pass before tracking edits.
    window.setTimeout(() => (ready.current = true), 0);
  }, [markdown, editor]);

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
    <div className="editor">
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
          getItems={async (query) => filterSuggestionItems(slashItemsWithCallout(), query)}
        />
      </BlockNoteView>
      <div className="save-status">{status === "saving" ? "Saving…" : status === "saved" ? "Saved" : ""}</div>
    </div>
  );
}
