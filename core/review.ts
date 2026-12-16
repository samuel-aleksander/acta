// Reviewing Claude's changes: readable diffs of one commit, and taking a change back
// while keeping whatever was edited after it.
import { parseMarkdown, parseYaml } from "./markdown.ts";
import type { DatabaseSchema, DiffLine, PropertyDef, ReviewPropChange } from "./types.ts";

/** Frontmatter keys Acta manages itself; never shown as changes. */
const HIDDEN_KEYS = new Set(["id", "dateCreated", "dateModified"]);

export function displayName(key: string, def?: PropertyDef): string {
  if (key === "icon") return "Icon";
  if (def?.name) return def.name;
  const spaced = key.replace(/([a-z])([A-Z])/g, "$1 $2").replace(/[_-]+/g, " ");
  return spaced.charAt(0).toUpperCase() + spaced.slice(1);
}

export function sameValue(a: unknown, b: unknown): boolean {
  const empty = (v: unknown) => v === undefined || v === null || v === "" || (Array.isArray(v) && v.length === 0);
  if (empty(a) && empty(b)) return true;
  return JSON.stringify(a) === JSON.stringify(b);
}

/** Line diff (longest common subsequence), with long unchanged stretches folded into "gap" lines. */
export function lineDiff(before: string, after: string, context = 2): DiffLine[] {
  if (before === after) return [];
  const a = before === "" ? [] : before.replace(/\n$/, "").split("\n");
  const b = after === "" ? [] : after.replace(/\n$/, "").split("\n");
  // Trim the common start and end first: most edits touch a few lines of a long page.
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }
  const midA = a.slice(start, endA);
  const midB = b.slice(start, endB);
  const mid: DiffLine[] = [];
  if (midA.length * midB.length > 4_000_000) {
    // Too big to align line by line: show it as replaced.
    for (const t of midA) mid.push({ op: "del", text: t });
    for (const t of midB) mid.push({ op: "add", text: t });
  } else {
    const n = midA.length;
    const m = midB.length;
    const lcs: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
    for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) lcs[i][j] = midA[i] === midB[j] ? lcs[i + 1][j + 1] + 1 : Math.max(lcs[i + 1][j], lcs[i][j + 1]);
    let i = 0;
    let j = 0;
    while (i < n || j < m) {
      if (i < n && j < m && midA[i] === midB[j]) {
        mid.push({ op: "same", text: midA[i++] });
        j++;
      } else if (i < n && (j === m || lcs[i + 1][j] >= lcs[i][j + 1])) mid.push({ op: "del", text: midA[i++] });
      else mid.push({ op: "add", text: midB[j++] });
    }
  }
  const all: DiffLine[] = [...a.slice(0, start).map((t) => ({ op: "same" as const, text: t })), ...mid, ...a.slice(endA).map((t) => ({ op: "same" as const, text: t }))];
  // Fold unchanged runs, keeping `context` lines next to each change.
  const out: DiffLine[] = [];
  const near = all.map((l, idx) => l.op !== "same" || all.slice(Math.max(0, idx - context), idx + context + 1).some((x) => x.op !== "same"));
  for (let k = 0; k < all.length; ) {
    if (near[k]) {
      out.push(all[k++]);
      continue;
    }
    let run = 0;
    while (k < all.length && !near[k]) {
      run++;
      k++;
    }
    out.push({ op: "gap", text: "", count: run });
  }
  return out;
}

/** What changed in a page file: its properties and its text. */
export function diffPage(
  before: string | null,
  after: string | null,
  properties: Record<string, PropertyDef> = {},
): { properties: ReviewPropChange[]; body: DiffLine[] } {
  const b = before === null ? { data: {}, body: "" } : parseMarkdown(before);
  const a = after === null ? { data: {}, body: "" } : parseMarkdown(after);
  const keys = [...new Set([...Object.keys(b.data), ...Object.keys(a.data)])].filter((k) => !HIDDEN_KEYS.has(k));
  const props: ReviewPropChange[] = [];
  for (const key of keys) {
    if (sameValue(b.data[key], a.data[key])) continue;
    props.push({ key, name: displayName(key, properties[key]), before: b.data[key], after: a.data[key] });
  }
  return { properties: props, body: lineDiff(b.body, a.body) };
}

/** Readable lines describing a schema (_database.yaml) change. */
export function diffSchema(before: string | null, after: string | null): string[] {
  const parse = (t: string | null) => {
    if (t === null) return undefined;
    try {
      return parseYaml<DatabaseSchema>(t) ?? undefined;
    } catch {
      return undefined;
    }
  };
  const b = parse(before);
  const a = parse(after);
  if (!b && a) return [`Created the database "${a.name}" with ${Object.keys(a.properties ?? {}).length} properties`];
  if (b && !a) return [`Removed the database "${b.name}"`];
  if (!a || !b) return [];
  const out: string[] = [];
  if (a.name !== b.name) out.push(`Renamed from "${b.name}" to "${a.name}"`);
  if (a.icon !== b.icon) out.push(`Icon: ${b.icon ?? "none"} → ${a.icon ?? "none"}`);
  if (a.partOf !== b.partOf) out.push(`Part of: ${b.partOf ?? "nothing"} → ${a.partOf ?? "nothing"}`);
  if ((a.template ?? "") !== (b.template ?? "")) out.push("Changed the template for new pages");
  const bp = b.properties ?? {};
  const ap = a.properties ?? {};
  for (const [key, def] of Object.entries(ap)) {
    const old = bp[key];
    const name = displayName(key, def);
    if (!old) {
      out.push(`Added property "${name}" (${def.type})`);
      continue;
    }
    if (old.type !== def.type) out.push(`"${name}": type ${old.type} → ${def.type}`);
    if ((old.name ?? key) !== (def.name ?? key)) out.push(`Renamed property "${displayName(key, old)}" to "${name}"`);
    const oldOpts = new Set((old.options ?? []).map((o) => o.value));
    const newOpts = new Set((def.options ?? []).map((o) => o.value));
    const added = [...newOpts].filter((v) => !oldOpts.has(v));
    const removed = [...oldOpts].filter((v) => !newOpts.has(v));
    if (added.length) out.push(`"${name}": added option${added.length > 1 ? "s" : ""} ${added.map((v) => `"${v}"`).join(", ")}`);
    if (removed.length) out.push(`"${name}": removed option${removed.length > 1 ? "s" : ""} ${removed.map((v) => `"${v}"`).join(", ")}`);
    if (!added.length && !removed.length && JSON.stringify(old.options ?? []) !== JSON.stringify(def.options ?? []) && old.type === def.type) {
      out.push(`"${name}": changed option labels or colors`);
    }
    if (old.database !== def.database || old.reverse !== def.reverse || old.unit !== def.unit) out.push(`"${name}": changed settings`);
  }
  for (const [key, def] of Object.entries(bp)) if (!(key in ap)) out.push(`Removed property "${displayName(key, def)}"`);
  const bv = new Map((b.views ?? []).map((v) => [v.name, JSON.stringify(v)]));
  const av = new Map((a.views ?? []).map((v) => [v.name, JSON.stringify(v)]));
  for (const [name, v] of av) {
    if (!bv.has(name)) out.push(`Added view "${name}"`);
    else if (bv.get(name) !== v) out.push(`Changed view "${name}"`);
  }
  for (const name of bv.keys()) if (!av.has(name)) out.push(`Removed view "${name}"`);
  if (!out.length) out.push("Reformatted the schema file");
  return out;
}

export type Merge3 = (current: string, base: string, other: string) => Promise<{ text: string; conflict: boolean }>;

/**
 * Take back the change `before → after` from a page that now reads `current`.
 * Properties are reverted one by one and only where they still hold the changed
 * value; the text is merged, so edits made later survive. Returns the new
 * frontmatter and body, or what stands in the way.
 */
export async function revertPage(
  current: string,
  after: string,
  before: string,
  merge3: Merge3,
): Promise<{ data: Record<string, unknown>; body: string } | { conflicts: string[] }> {
  const c = parseMarkdown(current);
  const a = parseMarkdown(after);
  const b = parseMarkdown(before);
  const data = { ...c.data };
  const conflicts: string[] = [];
  for (const key of new Set([...Object.keys(a.data), ...Object.keys(b.data)])) {
    if (HIDDEN_KEYS.has(key) || sameValue(a.data[key], b.data[key])) continue;
    if (sameValue(c.data[key], a.data[key])) {
      if (b.data[key] === undefined) delete data[key];
      else data[key] = b.data[key];
    } else if (!sameValue(c.data[key], b.data[key])) conflicts.push(displayName(key));
  }
  let body = c.body;
  if (a.body !== b.body && c.body !== b.body) {
    if (c.body === a.body) body = b.body;
    else {
      const merged = await merge3(c.body, a.body, b.body);
      if (merged.conflict) conflicts.push("the page text");
      else body = merged.text;
    }
  }
  return conflicts.length ? { conflicts } : { data, body };
}
