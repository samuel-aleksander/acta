// Highlights Claude's text changes inside the page editor, like a document's version
// history: added words are marked, removed words stay visible struck through, and whole
// blocks added or removed are marked as such. The highlights are decorations only (never
// part of the text), and they follow along while you keep editing.
import { createExtension } from "@blocknote/core";
import type { Node as PMNode } from "prosemirror-model";
import { Plugin, PluginKey } from "prosemirror-state";
import { Decoration, DecorationSet } from "prosemirror-view";
import { markdownToBlocks, type Doc } from "./pageMarkdown.ts";

const key = new PluginKey<DecorationSet>("claudeChanges");

/** Register in useCreateBlockNote({ extensions }). */
export const claudeChangesExtension = createExtension({
  key: "claudeChanges",
  prosemirrorPlugins: [
    new Plugin<DecorationSet>({
      key,
      state: {
        init: () => DecorationSet.empty,
        apply: (tr, set) => (tr.getMeta(key) as DecorationSet | undefined) ?? set.map(tr.mapping, tr.doc),
      },
      props: { decorations: (state) => key.getState(state) },
    }),
  ],
});

/**
 * Show what Claude changed from `before` (page markdown) to what the editor holds now;
 * `claudeAfter` is the text as Claude left it, so later edits aren't marked as Claude's.
 * Without `before`, the highlights are cleared.
 */
export function showChanges(editor: Doc, before: string | undefined, claudeAfter?: string): void {
  const view = editor.prosemirrorView;
  if (!view) return;
  let set = DecorationSet.empty;
  if (before !== undefined) {
    try {
      set = DecorationSet.create(view.state.doc, buildDecorations(editor, view.state.doc, before, claudeAfter));
    } catch (e) {
      console.warn("[acta] couldn't highlight changes", e);
    }
  }
  view.dispatch(view.state.tr.setMeta(key, set).setMeta("addToHistory", false));
}

// ------------------------------------------------------------------ blocks as text

interface Flat {
  id?: string;
  type: string;
  text: string;
  /** Type and text: blocks that match on this count as unchanged. */
  key: string;
}

type AnyBlock = { id?: string; type: string; props?: Record<string, unknown>; content?: unknown; children?: AnyBlock[] };
type AnyInline = { type: string; text?: string; content?: unknown };

/** A block's text as the editor counts it: text and link text, one character per other inline node. */
function inlineText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return content ? JSON.stringify(content) : ""; // tables: compared whole
  return (content as AnyInline[]).map((c) => (c.type === "text" ? (c.text ?? "") : c.type === "link" ? inlineText(c.content) : "￼")).join("");
}

function flatten(blocks: AnyBlock[], out: Flat[] = []): Flat[] {
  for (const b of blocks) {
    const text = inlineText(b.content);
    const extra = b.type === "checkListItem" ? (b.props?.checked ? "x" : "") : b.type === "heading" ? String(b.props?.level ?? 1) : "";
    out.push({ id: b.id, type: b.type, text, key: `${b.type}|${extra}|${text}` });
    flatten(b.children ?? [], out);
  }
  return out;
}

// ------------------------------------------------------------------ diffing

type Op<T> = { op: "same"; a: T; b: T } | { op: "del"; a: T } | { op: "add"; b: T };

/** Longest common subsequence diff of two lists. */
function diff<T>(a: T[], b: T[], eq: (x: T, y: T) => boolean): Op<T>[] | null {
  const n = a.length;
  const m = b.length;
  if (n * m > 2_000_000) return null;
  const lcs: Uint32Array[] = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) lcs[i][j] = eq(a[i], b[j]) ? lcs[i + 1][j + 1] + 1 : Math.max(lcs[i + 1][j], lcs[i][j + 1]);
  const out: Op<T>[] = [];
  let i = 0;
  let j = 0;
  while (i < n || j < m) {
    if (i < n && j < m && eq(a[i], b[j])) out.push({ op: "same", a: a[i++], b: b[j++] });
    else if (i < n && (j === m || lcs[i + 1][j] >= lcs[i][j + 1])) out.push({ op: "del", a: a[i++] });
    else out.push({ op: "add", b: b[j++] });
  }
  return out;
}

/** Word-level changes inside one block: ranges added (in the new text) and text removed (at an offset in the new text). */
function wordChanges(before: string, after: string): { added: [number, number][]; removed: { at: number; text: string }[] } | null {
  const tokens = (s: string) => s.match(/\s+|[^\s]+/g) ?? [];
  const ops = diff(tokens(before), tokens(after), (x, y) => x === y);
  if (!ops) return null;
  const added: [number, number][] = [];
  const removed: { at: number; text: string }[] = [];
  let at = 0;
  for (const o of ops) {
    if (o.op === "same") at += o.b.length;
    else if (o.op === "add") {
      const last = added[added.length - 1];
      if (last && last[1] === at) last[1] += o.b.length;
      else added.push([at, at + o.b.length]);
      at += o.b.length;
    } else {
      const last = removed[removed.length - 1];
      if (last && last.at === at) last.text += o.a;
      else removed.push({ at, text: o.a });
    }
  }
  // Whitespace alone isn't worth a highlight.
  return { added: added.filter(([f, t]) => after.slice(f, t).trim()), removed: removed.filter((r) => r.text.trim()) };
}

/** Share of words two lines have in common (0–1). */
function similarity(a: string, b: string): number {
  const words = (s: string) => s.toLowerCase().match(/[^\s]+/g) ?? [];
  const wa = words(a);
  const wb = words(b);
  if (!wa.length || !wb.length) return 0;
  const pool = new Map<string, number>();
  for (const w of wa) pool.set(w, (pool.get(w) ?? 0) + 1);
  let common = 0;
  for (const w of wb) {
    const n = pool.get(w) ?? 0;
    if (n) {
      common++;
      pool.set(w, n - 1);
    }
  }
  return (2 * common) / (wa.length + wb.length);
}

/**
 * In a run of removed and added blocks, which added block is an edit of which removed
 * one: in order, and only when they share enough words. The rest were added or removed whole.
 */
function pairUp(dels: Flat[], adds: Flat[]): Map<Flat, Flat> {
  const pairs = new Map<Flat, Flat>(); // added -> removed
  let from = 0;
  for (const add of adds) {
    let best = -1;
    let score = 0.34;
    for (let i = from; i < dels.length; i++) {
      const s = dels[i].text === add.text ? 1 : similarity(dels[i].text, add.text);
      if (s > score) [best, score] = [i, s];
    }
    if (best >= 0) {
      pairs.set(add, dels[best]);
      from = best + 1;
    }
  }
  return pairs;
}

// ------------------------------------------------------------------ positions in the document

interface Located {
  pos: number; // the blockContainer
  node: PMNode; // the blockContainer
}

function locateBlocks(doc: PMNode): Map<string, Located> {
  const out = new Map<string, Located>();
  doc.descendants((node, pos) => {
    if (node.type.name === "blockContainer" && typeof node.attrs.id === "string") out.set(node.attrs.id, { pos, node });
    return true;
  });
  return out;
}

/** Document position of a character offset inside a block's text. */
function posAt(b: Located, offset: number): number {
  const content = b.node.firstChild;
  const start = b.pos + 2; // into the container, then into its content node
  if (!content) return start;
  let acc = 0;
  let pos = start;
  let result = start + content.content.size;
  content.forEach((child) => {
    if (result !== start + content.content.size) return;
    const len = child.isText ? (child.text ?? "").length : 1;
    if (offset <= acc + len) result = child.isText ? pos + (offset - acc) : offset === acc ? pos : pos + child.nodeSize;
    acc += len;
    pos += child.nodeSize;
  });
  return Math.min(result, start + content.content.size);
}

function contentRange(b: Located): [number, number] {
  const content = b.node.firstChild;
  return [b.pos + 1, b.pos + 1 + (content?.nodeSize ?? 0)];
}

function deletedSpan(text: string): HTMLElement {
  const el = document.createElement("span");
  el.className = "claude-del";
  el.textContent = text;
  el.contentEditable = "false";
  el.title = "Removed by Claude";
  return el;
}

function deletedBlocks(texts: string[]): HTMLElement {
  const el = document.createElement("div");
  el.className = "claude-del-block";
  el.contentEditable = "false";
  el.title = "Removed by Claude";
  for (const t of texts) {
    const line = document.createElement("div");
    line.textContent = t;
    el.appendChild(line);
  }
  return el;
}

interface Comparison {
  /** Blocks that are new as a whole. */
  added: Set<Flat>;
  /** Blocks with the same words but a new type or checkbox. */
  format: Set<Flat>;
  /** Blocks edited word by word. */
  words: Map<Flat, { added: [number, number][]; removed: { at: number; text: string }[] }>;
  /** Blocks removed as a whole, shown before `next` (or at the end). */
  removed: { next?: Flat; blocks: Flat[] }[];
}

/**
 * Compare two versions block by block. Runs of changes between unchanged blocks are
 * paired up where blocks share enough words (edited word by word); the rest were
 * added or removed whole.
 */
function compare(before: Flat[], now: Flat[]): Comparison {
  const out: Comparison = { added: new Set(), format: new Set(), words: new Map(), removed: [] };
  const blockOps = diff(before, now, (x, y) => x.key === y.key) ?? [...before.map((a) => ({ op: "del" as const, a })), ...now.map((b) => ({ op: "add" as const, b }))];
  for (let k = 0; k < blockOps.length; ) {
    if (blockOps[k].op === "same") {
      k++;
      continue;
    }
    const dels: Flat[] = [];
    const adds: Flat[] = [];
    while (k < blockOps.length && blockOps[k].op !== "same") {
      const o = blockOps[k++];
      if (o.op === "del") dels.push(o.a);
      else if (o.op === "add") adds.push(o.b);
    }
    const next = (blockOps.slice(k).find((o) => o.op !== "del") as { b: Flat } | undefined)?.b;
    const pairs = pairUp(dels, adds);
    const paired = new Set(pairs.values());
    let pending: Flat[] = [];
    const flushRemoved = (at: Flat | undefined) => {
      if (pending.length) out.removed.push({ next: at, blocks: pending });
      pending = [];
    };
    let di = 0;
    for (const cur of adds) {
      const old = pairs.get(cur);
      if (old) {
        while (di < dels.length && dels[di] !== old) {
          if (!paired.has(dels[di])) pending.push(dels[di]);
          di++;
        }
        di++;
      }
      flushRemoved(cur);
      if (!old) out.added.add(cur);
      else if (old.text === cur.text) out.format.add(cur);
      else {
        const w = wordChanges(old.text, cur.text);
        if (w) out.words.set(cur, w);
        else out.added.add(cur);
      }
    }
    for (; di < dels.length; di++) if (!paired.has(dels[di])) pending.push(dels[di]);
    flushRemoved(next);
  }
  return out;
}

/** Ranges minus other ranges. */
function subtract(ranges: [number, number][], minus: [number, number][]): [number, number][] {
  let out = ranges;
  for (const [mf, mt] of minus) {
    out = out.flatMap(([f, t]): [number, number][] => {
      if (mt <= f || mf >= t) return [[f, t]];
      return [
        ...(f < mf ? [[f, mf] as [number, number]] : []),
        ...(mt < t ? [[mt, t] as [number, number]] : []),
      ];
    });
  }
  return out;
}

/**
 * Decorations for what Claude changed from `beforeMarkdown`. With `claudeMarkdown` (the
 * text as Claude left it), edits made since then are told apart and not marked.
 */
function buildDecorations(editor: Doc, doc: PMNode, beforeMarkdown: string, claudeMarkdown?: string): Decoration[] {
  const now = flatten(editor.document as AnyBlock[]);
  const claude = compare(flatten(markdownToBlocks(editor, beforeMarkdown) as AnyBlock[]), now);
  const yours = claudeMarkdown === undefined ? undefined : compare(flatten(markdownToBlocks(editor, claudeMarkdown) as AnyBlock[]), now);
  const isYours = (b: Flat) => !!yours?.added.has(b);
  const located = locateBlocks(doc);
  const decos: Decoration[] = [];

  const markBlock = (b: Flat, cls: string) => {
    const loc = b.id ? located.get(b.id) : undefined;
    if (loc) decos.push(Decoration.node(...contentRange(loc), { class: cls }));
  };
  for (const b of claude.added) if (!isYours(b) && (b.text.trim() || b.type !== "paragraph")) markBlock(b, "claude-added-block");
  for (const b of claude.format) if (!isYours(b) && !yours?.format.has(b)) markBlock(b, "claude-changed-block");
  for (const [b, w] of claude.words) {
    const loc = b.id ? located.get(b.id) : undefined;
    if (!loc || isYours(b)) continue;
    const added = subtract(w.added, yours?.words.get(b)?.added ?? []).filter(([f, t]) => b.text.slice(f, t).trim());
    for (const [f, t] of added) decos.push(Decoration.inline(posAt(loc, f), posAt(loc, t), { class: "claude-ins" }));
    for (const r of w.removed) {
      const pos = posAt(loc, r.at);
      decos.push(Decoration.widget(pos, () => deletedSpan(r.text), { side: -1, ignoreSelection: true, key: `del-${pos}-${r.text}` }));
    }
  }
  for (const r of claude.removed) {
    const texts = r.blocks.map((x) => x.text).filter((t) => t.trim());
    if (!texts.length) continue;
    const loc = r.next?.id ? located.get(r.next.id) : undefined;
    const last = now.length ? located.get(now[now.length - 1].id ?? "") : undefined;
    const pos = loc ? loc.pos : last ? last.pos + last.node.nodeSize : 0;
    decos.push(Decoration.widget(pos, () => deletedBlocks(texts), { side: -1, ignoreSelection: true, key: `del-${pos}-${texts.join("|")}` }));
  }
  return decos;
}
