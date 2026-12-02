import { useEffect, useRef, useState } from "react";
import { useCreateBlockNote } from "@blocknote/react";
import { BlockNoteView } from "@blocknote/mantine";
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
export function Editor({ markdown, onSave }: { markdown: string; onSave: (md: string) => Promise<void> }) {
  const editor = useCreateBlockNote();
  const dark = useDarkMode();
  const ready = useRef(false);
  const lastSynced = useRef<string | null>(null);
  const timer = useRef<number | undefined>(undefined);
  const dirty = useRef(false);
  const [status, setStatus] = useState<"" | "saving" | "saved">("");

  useEffect(() => {
    if (dirty.current || markdown === lastSynced.current) return;
    ready.current = false;
    editor.replaceBlocks(editor.document, editor.tryParseMarkdownToBlocks(markdown));
    lastSynced.current = markdown;
    // Let BlockNote's own onChange from replaceBlocks pass before tracking edits.
    window.setTimeout(() => (ready.current = true), 0);
  }, [markdown, editor]);

  const flush = async () => {
    window.clearTimeout(timer.current);
    if (!dirty.current) return;
    const md = editor.blocksToMarkdownLossy(editor.document);
    lastSynced.current = md;
    setStatus("saving");
    await onSave(md);
    dirty.current = false;
    setStatus("saved");
  };

  useEffect(() => () => void flush(), []); // save on leave

  return (
    <div className="editor">
      <BlockNoteView
        editor={editor}
        theme={dark ? "dark" : "light"}
        onChange={() => {
          if (!ready.current) return;
          dirty.current = true;
          setStatus("");
          window.clearTimeout(timer.current);
          timer.current = window.setTimeout(() => void flush(), 700);
        }}
      />
      <div className="save-status">{status === "saving" ? "Saving…" : status === "saved" ? "Saved" : ""}</div>
    </div>
  );
}
