import { parse, stringify } from "yaml";

export interface ParsedFile {
  data: Record<string, unknown>;
  body: string;
}

const FM = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/;

/** Split a markdown file into YAML frontmatter and body. Dates stay strings. */
export function parseMarkdown(text: string): ParsedFile {
  const m = FM.exec(text);
  if (!m) return { data: {}, body: text };
  let data: unknown;
  try {
    data = parse(m[1], { schema: "core" }) ?? {};
  } catch {
    data = {};
  }
  return {
    data: data && typeof data === "object" && !Array.isArray(data) ? (data as Record<string, unknown>) : {},
    // serializeMarkdown puts one blank line after the frontmatter; don't count it as content.
    body: text.slice(m[0].length).replace(/^\r?\n/, ""),
  };
}

export function serializeMarkdown(data: Record<string, unknown>, body: string): string {
  const clean: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(data)) {
    if (v === undefined || v === null || v === "") continue;
    if (Array.isArray(v) && v.length === 0) continue;
    clean[k] = v;
  }
  const trimmedBody = body.replace(/^\n+/, "");
  if (Object.keys(clean).length === 0) return trimmedBody;
  const yaml = stringify(clean, { lineWidth: 0 }).trimEnd();
  return `---\n${yaml}\n---\n\n${trimmedBody}`;
}

export function parseYaml<T>(text: string): T {
  return parse(text, { schema: "core" }) as T;
}

export function toYaml(value: unknown): string {
  return stringify(value, { lineWidth: 0 });
}

// ---------- wikilinks ----------

const LINK = /^\s*\[\[([^\]|#]+)(?:#[^\]|]*)?(?:\|[^\]]*)?\]\]\s*$/;

/** "[[Website Redesign]]" -> "Website Redesign"; plain strings are returned trimmed. */
export function linkTarget(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const m = LINK.exec(value);
  if (m) return m[1].trim();
  const t = value.trim();
  return t ? t : null;
}

export function toLink(title: string): string {
  return `[[${title}]]`;
}

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Rewrite every [[old]], [[old|alias]] and [[old#heading]] in a text. */
export function rewriteLinks(text: string, oldTitle: string, newTitle: string): string {
  const re = new RegExp(`\\[\\[${escapeRegex(oldTitle)}((?:#[^\\]|]*)?(?:\\|[^\\]]*)?)\\]\\]`, "g");
  return text.replace(re, (_m, rest: string) => `[[${newTitle}${rest}]]`);
}

/** Characters not allowed in file names on macOS/Windows/Obsidian links. */
export function sanitizeTitle(title: string): string {
  const t = title.replace(/[\\/:*?"<>|#^[\]]/g, " ").replace(/\s+/g, " ").trim();
  return t || "Untitled";
}
