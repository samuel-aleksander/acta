import { BlockNoteSchema, defaultBlockSpecs } from "@blocknote/core";
import { calloutBlock, calloutToMarkdown, splitCallouts } from "./Callout.tsx";

// A page body is plain markdown, so it stays readable in Obsidian, on GitHub and
// to Claude. BlockNote's own markdown writer drops what markdown can't express;
// this module saves those parts in forms that Obsidian also shows or hides:
//
// - underline and text/highlight colours: inline HTML (`<u>`, `<span style="color: red">`)
// - toggles, a block's colour/alignment/width, file blocks and blocks indented
//   under a non-list block: between two HTML comments, which readers hide:
//
//     <!-- toggle -->                       or  <!-- block {"textAlignment":"center"} -->
//     ## Title                                  the block itself
//
//     what's inside (its children)              its children, if any
//
//     <!-- /toggle -->                          <!-- /block -->
//
//   The first block inside a marker is the block; the rest are its children.
// - blank lines: a paragraph holding only `&nbsp;`

export const schema = BlockNoteSchema.create({ blockSpecs: { ...defaultBlockSpecs, callout: calloutBlock() } });
export type Doc = typeof schema.BlockNoteEditor;
export type DocBlock = Doc["document"][number];
export type DocPartialBlock = Parameters<Doc["insertBlocks"]>[0][number];

// Blocks are walked generically here; BlockNote's per-type generics don't help.
type AnyBlock = { type: string; props: Record<string, any>; content?: any; children: AnyBlock[] };
type Inline = { type: string; text?: string; styles?: Record<string, unknown>; content?: Inline[] };

// ---------- page links ----------

// Pages link to each other with [[Title]] (rename-safe, Obsidian-compatible). BlockNote
// doesn't know that syntax, so the editor shows them as links to #/page/<Title>.
export const PAGE_HREF = "#/page/";
// Group 1 keeps a heading part ([[Page#Section]]) so it survives saving.
const WIKILINK = /\[\[([^\]|]+)(?:\|([^\]]*))?\]\]/g;
// The target may hold backslash escapes (\( \)) that the markdown writer added.
const PAGE_MD_LINK = /\[([^\]]*)\]\(#\/page\/((?:\\.|[^)\s\\])+)\)/g;

// encodeURIComponent leaves ( ) ! ' * as they are; the markdown writer would
// escape the parentheses, so encode them all and the href needs no escaping.
export function pageHref(title: string): string {
  return PAGE_HREF + encodeURIComponent(title).replace(/[()!'*]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase());
}

function wikiToMarkdown(md: string): string {
  return md.replace(WIKILINK, (_m, title: string, alias?: string) => `[${alias || title}](${pageHref(title.trim())})`);
}

function markdownToWiki(md: string): string {
  return md.replace(PAGE_MD_LINK, (m, text: string, target: string) => {
    let title: string;
    try {
      title = decodeURIComponent(target.replace(/\\(.)/g, "$1"));
    } catch {
      return m;
    }
    return text && text !== title ? `[[${title}|${text}]]` : `[[${title}]]`;
  });
}

// ---------- markers ----------

const OPEN = /^<!--\s*(toggle|block)(?:\s+(\{.*\}))?\s*-->\s*$/;
const CLOSE = /^<!--\s*\/(toggle|block)\s*-->\s*$/;
const FENCE = /^\s*(```|~~~)/;
const BLANK = "&nbsp;";

type Segment = { kind: "md"; text: string } | { kind: "toggle" | "block"; props: Record<string, unknown>; text: string };

/** Splits markdown into plain runs and top-level markers (skipping fenced code). */
function splitMarked(md: string): Segment[] {
  const out: Segment[] = [];
  const lines = md.split("\n");
  let plain: string[] = [];
  let inFence = false;
  const pushPlain = () => {
    if (plain.join("").trim()) out.push({ kind: "md", text: plain.join("\n") });
    plain = [];
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (FENCE.test(line)) inFence = !inFence;
    const m = !inFence && OPEN.exec(line);
    if (!m) {
      plain.push(line);
      continue;
    }
    pushPlain();
    let props: Record<string, unknown> = {};
    try {
      const parsed = m[2] ? JSON.parse(m[2]) : {};
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) props = parsed;
    } catch {
      /* an unreadable marker still groups its blocks */
    }
    // Read to the matching close; nested markers stay inside and are split later.
    const body: string[] = [];
    let depth = 1;
    let innerFence = false;
    while (++i < lines.length) {
      const l = lines[i];
      if (FENCE.test(l)) innerFence = !innerFence;
      if (!innerFence && OPEN.test(l)) depth++;
      if (!innerFence && CLOSE.test(l) && --depth === 0) break;
      body.push(l);
    }
    out.push({ kind: m[1] as "toggle" | "block", props, text: body.join("\n") });
  }
  pushPlain();
  return out;
}

function marker(kind: "toggle" | "block", props: Record<string, unknown>): string {
  // "--" can't appear inside an HTML comment; it only occurs inside JSON strings.
  const json = Object.keys(props).length ? " " + JSON.stringify(props).replace(/--/g, "-\\u002d") : "";
  return `<!-- ${kind}${json} -->`;
}

// ---------- markdown to blocks ----------

/** Page markdown to editor blocks. */
export function markdownToBlocks(editor: Doc, md: string): DocPartialBlock[] {
  return parse(editor, md) as DocPartialBlock[];
}

function propsFor(type: string, props: Record<string, unknown>): Record<string, unknown> {
  const known = (schema.blockSchema as Record<string, { propSchema: Record<string, unknown> }>)[type]?.propSchema ?? {};
  return Object.fromEntries(Object.entries(props).filter(([k]) => k in known));
}

function parse(editor: Doc, md: string): AnyBlock[] {
  return splitMarked(md).flatMap((seg): AnyBlock[] => {
    if (seg.kind === "md") return parseCallouts(editor, seg.text);
    const [first, ...rest] = parse(editor, seg.text);
    if (!first) return [];
    const { type, ...props } = seg.props;
    let block: AnyBlock =
      typeof type === "string" && type in schema.blockSchema
        ? { type, props: propsFor(type, props), children: [] }
        : { ...first, props: { ...first.props, ...propsFor(first.type, props) } };
    if (seg.kind === "toggle") {
      if (block.type === "heading") block = { ...block, props: { ...block.props, isToggleable: true } };
      else if (block.type === "paragraph") block = { ...block, type: "toggleListItem" };
      else return [first, ...rest]; // not a toggle we know: keep the blocks as they are
    }
    return [{ ...block, children: [...(first.children ?? []), ...rest] }];
  });
}

function parseCallouts(editor: Doc, md: string): AnyBlock[] {
  return splitCallouts(md).flatMap((seg): AnyBlock[] => {
    const blocks = (editor.tryParseMarkdownToBlocks(wikiToMarkdown(seg.text)) as AnyBlock[]).map(tidy);
    if (seg.kind === "md") return blocks;
    // A callout holds one run of text: its paragraphs are joined by line breaks.
    const content = blocks.flatMap((b, i) => [
      ...(i ? [{ type: "text", text: "\n", styles: {} }] : []),
      ...(Array.isArray(b.content) ? b.content : []),
    ]);
    return [{ type: "callout", props: { kind: seg.type }, content, children: [] }];
  });
}

/** `&nbsp;` alone is a blank line; the parser also adds a space after each line break. */
function tidy(b: AnyBlock): AnyBlock {
  let content = b.content;
  if (Array.isArray(content) && b.type !== "codeBlock") {
    const text = content.map((c: Inline) => c.text ?? "").join("");
    if (content.every((c: Inline) => c.type === "text") && (text === BLANK || text === " ")) content = [];
    else content = content.map((c: Inline) => (c.type === "text" && c.text ? { ...c, text: c.text.replace(/\n /g, "\n") } : c));
  }
  return { ...b, content, children: (b.children ?? []).map(tidy) };
}

// ---------- blocks to markdown ----------

/** Editor blocks back to page markdown. */
export function blocksToMarkdown(editor: Doc, blocks: DocBlock[]): string {
  const tags: string[] = [];
  const nonce = "acta" + Math.random().toString(36).slice(2, 10);
  const tokenized = (blocks as unknown as AnyBlock[]).map((b) => tokenizeBlock(b, nonce, tags));
  const md = write(editor, tokenized).replace(new RegExp(`${nonce}(\\d+)q`, "g"), (_m, i: string) => tags[Number(i)]);
  return markdownToWiki(md) + "\n";
}

// The markdown writer drops underline and colours and escapes any HTML put in the
// text, so styled text is wrapped in plain-letter tokens that become tags afterwards.
function tokenizeBlock(b: AnyBlock, nonce: string, tags: string[]): AnyBlock {
  const tok = (html: string) => `${nonce}${tags.push(html) - 1}q`;
  const text = (c: Inline): Inline => {
    if (c.type !== "text" || !c.text || !c.styles || c.styles.code) return c;
    const { underline, textColor, backgroundColor, ...styles } = c.styles;
    const css = [
      textColor && textColor !== "default" ? `color: ${textColor}` : "",
      backgroundColor && backgroundColor !== "default" ? `background-color: ${backgroundColor}` : "",
    ].filter(Boolean);
    let open = "";
    let close = "";
    if (css.length) [open, close] = [tok(`<span style="${css.join("; ")}">`), tok("</span>")];
    if (underline) [open, close] = [open + tok("<u>"), tok("</u>") + close];
    return open ? { ...c, text: open + c.text + close, styles } : c;
  };
  const inline = (cs: Inline[]): Inline[] => cs.map((c) => (c.type === "link" && c.content ? { ...c, content: c.content.map(text) } : text(c)));
  let content = b.content;
  if (b.type === "codeBlock") content = b.content;
  else if (Array.isArray(content)) content = inline(content);
  else if (content?.type === "tableContent")
    content = {
      ...content,
      rows: content.rows.map((r: { cells: unknown[] }) => ({
        ...r,
        cells: r.cells.map((cell) =>
          Array.isArray(cell) ? inline(cell) : { ...(cell as object), content: inline((cell as { content: Inline[] }).content) },
        ),
      })),
    };
  return { ...b, content, children: b.children.map((c) => tokenizeBlock(c, nonce, tags)) };
}

const LIST_TYPES = new Set(["bulletListItem", "numberedListItem", "checkListItem"]);
const LOST_PROPS = ["textColor", "backgroundColor", "textAlignment", "previewWidth"];

const isToggle = (b: AnyBlock) => (b.type === "heading" && b.props.isToggleable) || b.type === "toggleListItem";
const isEmpty = (b: AnyBlock) => Array.isArray(b.content) && b.content.length === 0;

/** Props markdown can't hold, which go in the block's marker. */
function lostProps(b: AnyBlock): Record<string, unknown> {
  const spec = (schema.blockSchema as Record<string, { propSchema: Record<string, { default?: unknown }> }>)[b.type]?.propSchema ?? {};
  if (b.type === "file")
    return { type: "file", ...Object.fromEntries(Object.entries(b.props).filter(([k, v]) => v !== spec[k]?.default)) };
  const out: Record<string, unknown> = {};
  for (const k of LOST_PROPS) if (b.props[k] !== undefined && b.props[k] !== spec[k]?.default) out[k] = b.props[k];
  return out;
}

/** Whether BlockNote's markdown writer keeps everything about this block. */
function writerKeeps(b: AnyBlock): boolean {
  if (b.type === "callout" || b.type === "file" || isToggle(b)) return false;
  if (b.type === "paragraph" && isEmpty(b)) return false;
  if (Object.keys(lostProps(b)).length) return false;
  return b.children.length === 0 || (LIST_TYPES.has(b.type) && b.children.every(writerKeeps));
}

function write(editor: Doc, blocks: AnyBlock[]): string {
  const parts: string[] = [];
  let run: AnyBlock[] = [];
  const flush = () => {
    if (run.length) parts.push(editor.blocksToMarkdownLossy(run as unknown as DocBlock[]).trim());
    run = [];
  };
  for (const b of blocks) {
    if (writerKeeps(b)) run.push(b);
    else {
      flush();
      parts.push(writeOwn(editor, b));
    }
  }
  flush();
  // Blank lines count only between blocks.
  while (parts[0] === BLANK) parts.shift();
  while (parts.at(-1) === BLANK) parts.pop();
  return parts.filter(Boolean).join("\n\n");
}

function writeOwn(editor: Doc, b: AnyBlock): string {
  const lost = lostProps(b);
  const own = writeBlockItself(editor, b);
  if (!isToggle(b) && !Object.keys(lost).length && !b.children.length) return own;
  const kind = isToggle(b) ? "toggle" : "block";
  const inside = write(editor, b.children);
  return [marker(kind, lost), own, ...(inside ? ["", inside, ""] : []), `<!-- /${kind} -->`].join("\n");
}

/** The block without its children. */
function writeBlockItself(editor: Doc, b: AnyBlock): string {
  const paragraph = (content: unknown) => editor.blocksToMarkdownLossy([{ type: "paragraph", content }] as unknown as DocBlock[]).trim();
  if (b.type === "callout") return calloutToMarkdown(b.props.kind, paragraph(b.content));
  if (b.type === "heading" && isEmpty(b)) return `${"#".repeat(b.props.level)} ${BLANK}`;
  if ((b.type === "paragraph" || b.type === "toggleListItem") && isEmpty(b)) return BLANK;
  if (b.type === "toggleListItem") return paragraph(b.content);
  // Its marker holds name, url and caption; the link is for other readers.
  if (b.type === "file") return paragraph([{ type: "link", href: b.props.url, content: b.props.name || b.props.url }]);
  if (b.type === "heading") return editor.blocksToMarkdownLossy([{ type: "heading", props: { level: b.props.level }, content: b.content }] as unknown as DocBlock[]).trim();
  return editor.blocksToMarkdownLossy([{ ...b, children: [] }] as unknown as DocBlock[]).trim();
}
