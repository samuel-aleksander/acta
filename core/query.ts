import type { DatabaseSchema, Filter, PageSummary, Sort } from "./types.ts";
import { optionLabel } from "./schema.ts";

function valueOf(page: PageSummary, property: string): unknown {
  if (property === "title") return page.title;
  const rel = page.relations[property];
  if (rel) return rel.map((r) => r.title);
  return page.properties[property];
}

function isEmpty(v: unknown): boolean {
  return v === undefined || v === null || v === "" || (Array.isArray(v) && v.length === 0);
}

function lower(v: unknown): string {
  return String(v ?? "").toLowerCase();
}

export function matches(page: PageSummary, f: Filter): boolean {
  const v = valueOf(page, f.property);
  const target = f.value;
  switch (f.op) {
    case "is_empty":
      return isEmpty(v);
    case "is_not_empty":
      return !isEmpty(v);
    case "is":
      if (Array.isArray(v)) return v.some((x) => lower(x) === lower(target));
      if (typeof v === "boolean") return v === (target === true || target === "true");
      return lower(v) === lower(target);
    case "is_not":
      if (Array.isArray(v)) return !v.some((x) => lower(x) === lower(target));
      if (typeof v === "boolean") return v !== (target === true || target === "true");
      return lower(v) !== lower(target);
    case "contains":
      if (Array.isArray(v)) return v.some((x) => lower(x).includes(lower(target)));
      return lower(v).includes(lower(target));
    case "not_contains":
      if (Array.isArray(v)) return !v.some((x) => lower(x).includes(lower(target)));
      return !lower(v).includes(lower(target));
    case "before":
      return !isEmpty(v) && String(v) < String(target);
    case "after":
      return !isEmpty(v) && String(v) > String(target);
    case "gt":
      return typeof v === "number" && v > Number(target);
    case "lt":
      return typeof v === "number" && v < Number(target);
    default:
      return true;
  }
}

function sortKey(page: PageSummary, property: string, schema: DatabaseSchema): string | number | null {
  const v = valueOf(page, property);
  if (isEmpty(v)) return null;
  const def = schema.properties[property];
  if (def && (def.type === "select" || def.type === "status")) {
    // Sort by option order, like Notion.
    const idx = def.options?.findIndex((o) => o.value === v) ?? -1;
    return idx >= 0 ? idx : 999;
  }
  if (def?.type === "time_blocks") return Array.isArray(v) && v[0] ? String((v[0] as { start?: string }).start ?? "") : null;
  if (typeof v === "number") return v;
  if (typeof v === "boolean") return v ? 1 : 0;
  if (Array.isArray(v)) return v.map(String).join(", ").toLowerCase();
  return String(v).toLowerCase();
}

export function applyQuery(
  pages: PageSummary[],
  schema: DatabaseSchema,
  opts: { filter?: Filter[]; sort?: Sort[]; order?: string[] },
): PageSummary[] {
  let out = pages.filter((p) => (opts.filter ?? []).every((f) => matches(p, f)));
  // A manual (dragged) order applies when nothing sorts the view; pages not in it go last.
  if (!opts.sort?.length && opts.order?.length) {
    const rank = new Map(opts.order.map((id, i) => [id, i]));
    return [...out].sort((a, b) => (rank.get(a.id) ?? Infinity) - (rank.get(b.id) ?? Infinity) || a.created.localeCompare(b.created) || a.title.localeCompare(b.title));
  }
  const sorts = opts.sort?.length ? opts.sort : [{ property: "created", direction: "asc" as const }];
  out = [...out].sort((a, b) => {
    for (const s of sorts) {
      const ka = s.property === "created" ? a.created : sortKey(a, s.property, schema);
      const kb = s.property === "created" ? b.created : sortKey(b, s.property, schema);
      if (ka === kb) continue;
      if (ka === null) return 1; // empty values last
      if (kb === null) return -1;
      const cmp = ka < kb ? -1 : 1;
      return s.direction === "desc" ? -cmp : cmp;
    }
    return a.title.localeCompare(b.title);
  });
  return out;
}

export { optionLabel };
