import {
  COLORS,
  PROPERTY_TYPES,
  type Color,
  type DatabaseSchema,
  type PropertyDef,
  type PropertyType,
  type SelectOption,
  type ViewDef,
} from "./types.ts";
import { linkTarget, toLink } from "./markdown.ts";
import { newId } from "./ids.ts";
import { ANY_DATABASE, type BlockException, type TimeBlock } from "./types.ts";
import { formatRule, isOccurrence, parseRule, presetRule } from "./recurrence.ts";

/** Frontmatter keys managed by Acta itself; never usable as property keys. */
export const RESERVED_KEYS = new Set(["id", "icon", "title", "dateCreated", "dateModified"]);

export class ActaError extends Error {
  constructor(
    message: string,
    public status = 400,
  ) {
    super(message);
  }
}

export function isOptionType(t: PropertyType): boolean {
  return t === "select" || t === "multi_select" || t === "status";
}

export function nextColor(options: SelectOption[]): Color {
  const used = new Set(options.map((o) => o.color));
  return COLORS.find((c) => !used.has(c) && c !== "gray") ?? COLORS[options.length % COLORS.length];
}

export function validateProperty(key: string, def: PropertyDef, knownDatabases?: Set<string>): PropertyDef {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
    throw new ActaError(`Property key "${key}" must be letters, digits or _ and not start with a digit.`);
  }
  if (RESERVED_KEYS.has(key)) throw new ActaError(`"${key}" is reserved and can't be used as a property key.`);
  if (!def || !PROPERTY_TYPES.includes(def.type)) {
    throw new ActaError(`Property "${key}" has unknown type "${def?.type}". Use one of: ${PROPERTY_TYPES.join(", ")}.`);
  }
  const out: PropertyDef = { type: def.type };
  if (def.name && def.name !== key) out.name = String(def.name);
  if (isOptionType(def.type)) {
    const options: SelectOption[] = [];
    for (const raw of def.options ?? []) {
      const o: SelectOption = typeof raw === "string" ? { value: raw } : { ...raw, value: String(raw.value) };
      if (!o.value || options.some((x) => x.value === o.value)) continue;
      if (o.color && !COLORS.includes(o.color)) o.color = undefined;
      if (!o.color) o.color = nextColor(options);
      if (o.label === o.value) delete o.label;
      options.push(o);
    }
    out.options = options;
  }
  if (def.type === "relation") {
    if (!def.database) throw new ActaError(`Relation "${key}" needs a target database.`);
    if (knownDatabases && def.database !== ANY_DATABASE && !knownDatabases.has(def.database)) {
      throw new ActaError(`Relation "${key}" points to unknown database "${def.database}".`);
    }
    out.database = def.database;
    if (def.reverse) out.reverse = String(def.reverse);
  }
  if (def.type === "number" && def.unit) out.unit = String(def.unit);
  return out;
}

export function validateSchema(input: Partial<DatabaseSchema>, knownDatabases?: Set<string>): DatabaseSchema {
  if (!input || typeof input !== "object") throw new ActaError("Schema must be an object.");
  const name = String(input.name ?? "").trim();
  if (!name) throw new ActaError("Database needs a name.");
  const properties: Record<string, PropertyDef> = {};
  for (const [key, def] of Object.entries(input.properties ?? {})) {
    properties[key] = validateProperty(key, def, knownDatabases);
  }
  const schema: DatabaseSchema = { name, properties, views: [] };
  if (input.icon) schema.icon = String(input.icon);
  if (input.template) schema.template = String(input.template);
  const partOf = linkTarget(input.partOf);
  if (partOf) schema.partOf = toLink(partOf);
  if (input.kind === "pages") schema.kind = "pages";
  schema.views = (input.views ?? []).map((v) => validateView(v, schema));
  if (schema.views.length === 0) schema.views = [{ name: "Table", type: "table" }];
  return schema;
}

export function validateView(v: ViewDef, schema: DatabaseSchema): ViewDef {
  const name = String(v?.name ?? "").trim() || "View";
  const type = v?.type === "board" ? "board" : "table";
  const view: ViewDef = { name, type };
  const known = (k: string) => k === "title" || k in schema.properties;
  if (type === "board") {
    const groupable = Object.entries(schema.properties).filter(([, d]) => d.type === "select" || d.type === "status");
    const groupBy = v.groupBy && schema.properties[v.groupBy] ? v.groupBy : groupable[0]?.[0];
    if (!groupBy) throw new ActaError(`Board view "${name}" needs a select or status property to group by.`);
    view.groupBy = groupBy;
  }
  if (v.columns) view.columns = v.columns.filter((c) => c !== "title" && known(c));
  if (v.filter?.length) view.filter = v.filter.filter((f) => f && known(f.property));
  if (v.sort?.length) view.sort = v.sort.filter((s) => s && known(s.property)).map((s) => ({ property: s.property, direction: s.direction === "desc" ? "desc" : "asc" }));
  if (v.widths && typeof v.widths === "object") {
    const widths = Object.entries(v.widths)
      .filter(([k, w]) => known(k) && Number.isFinite(Number(w)))
      .map(([k, w]) => [k, Math.min(1200, Math.max(60, Math.round(Number(w))))] as const);
    if (widths.length) view.widths = Object.fromEntries(widths);
  }
  if (Array.isArray(v.order)) {
    const order = [...new Set(v.order.map(String))];
    if (order.length) view.order = order;
  }
  return view;
}

// ---------- values ----------

const DATE = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2})?)?$/;
const DATETIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?$/;

/** Validate and normalize a list of time blocks (ids assigned, minute precision, sorted). */
export function normalizeBlocks(key: string, value: unknown): TimeBlock[] {
  const list = Array.isArray(value) ? value : [value];
  const out: TimeBlock[] = [];
  for (const raw of list) {
    if (!raw || typeof raw !== "object") throw new ActaError(`"${key}" items need start and end.`);
    const b = raw as Partial<TimeBlock>;
    const start = String(b.start ?? "").trim();
    const end = String(b.end ?? "").trim();
    if (!DATETIME.test(start) || !DATETIME.test(end)) {
      throw new ActaError(`"${key}" times must look like 2026-12-31T14:30 (local time).`);
    }
    const block: TimeBlock = { id: b.id ? String(b.id) : newId(), start: start.slice(0, 16), end: end.slice(0, 16) };
    if (block.end <= block.start) throw new ActaError(`A time block must end after it starts (${block.start} – ${block.end}).`);
    if (b.repeat) {
      const text = presetRule(String(b.repeat), block.start) ?? String(b.repeat);
      try {
        block.repeat = formatRule(parseRule(text));
      } catch (e) {
        throw new ActaError((e as Error).message);
      }
      const exceptions: BlockException[] = [];
      for (const ex of Array.isArray(b.exceptions) ? b.exceptions : []) {
        const date = String(ex?.date ?? "").slice(0, 10);
        if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new ActaError(`Exception dates must look like 2026-12-14.`);
        if (ex.skip) {
          exceptions.push({ date, skip: true });
          continue;
        }
        const s = String(ex.start ?? "").slice(0, 16);
        const e = String(ex.end ?? "").slice(0, 16);
        if (!DATETIME.test(s) || !DATETIME.test(e) || e <= s) throw new ActaError(`The change for ${date} needs a valid start and end.`);
        exceptions.push({ date, start: s, end: e });
      }
      // One entry per date; drop dates that are no longer part of the series.
      const byDate = new Map(exceptions.map((x) => [x.date, x]));
      const kept = [...byDate.values()].filter((x) => isOccurrence(block, x.date)).sort((x, y) => x.date.localeCompare(y.date));
      if (kept.length) block.exceptions = kept;
    }
    out.push(block);
  }
  return out.sort((a, b) => a.start.localeCompare(b.start));
}

export function isColor(v: unknown): v is Color {
  return typeof v === "string" && (COLORS as readonly string[]).includes(v);
}

function asStringList(value: unknown): string[] {
  if (value === undefined || value === null || value === "") return [];
  if (Array.isArray(value)) return value.flatMap(asStringList);
  return String(value)
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * Normalize a value written by the UI or MCP for a property. Returns undefined to clear it.
 * Relations are returned as an array of target titles (the vault turns them into links).
 */
export function coerceValue(key: string, def: PropertyDef, value: unknown): unknown {
  if (value === undefined || value === null || value === "") return undefined;
  switch (def.type) {
    case "text":
    case "url":
      return String(value);
    case "number": {
      const n = typeof value === "number" ? value : Number(String(value).trim());
      if (!Number.isFinite(n)) throw new ActaError(`"${key}" must be a number.`);
      return n;
    }
    case "checkbox":
      if (typeof value === "boolean") return value;
      return ["true", "yes", "1", "x"].includes(String(value).toLowerCase());
    case "date": {
      const s = String(value).trim();
      if (!DATE.test(s)) throw new ActaError(`"${key}" must be a date like 2026-12-31 or 2026-12-31T14:30.`);
      return s;
    }
    case "select":
    case "status": {
      const list = asStringList(value);
      return list[0];
    }
    case "multi_select": {
      const list = [...new Set(asStringList(value))];
      return list.length ? list : undefined;
    }
    case "relation": {
      const raw = Array.isArray(value) ? value : [value];
      const titles = raw.map((v) => linkTarget(v)).filter((t): t is string => !!t);
      return titles.length ? [...new Set(titles)] : undefined;
    }
    case "color": {
      const c = String(value).trim().toLowerCase();
      if (!isColor(c)) throw new ActaError(`"${key}" must be one of: ${COLORS.join(", ")}.`);
      return c;
    }
    case "time_blocks": {
      const blocks = normalizeBlocks(key, value);
      return blocks.length ? blocks : undefined;
    }
  }
}

/** Best-effort conversion of a stored value when a property changes type. */
export function convertValue(value: unknown, from: PropertyDef, to: PropertyDef): unknown {
  if (value === undefined || value === null || value === "") return undefined;
  if (from.type === "time_blocks") {
    // Blocks only make sense as blocks; keep a readable trace when converting to text.
    if (to.type === "time_blocks") return value;
    if (to.type !== "text" || !Array.isArray(value)) return undefined;
    return (value as TimeBlock[]).map((b) => `${b.start} – ${b.end}`).join(", ") || undefined;
  }
  if (to.type === "time_blocks") return undefined;
  if (to.type === "color") {
    const c = String(Array.isArray(value) ? value[0] : value).toLowerCase();
    return isColor(c) ? c : undefined;
  }
  const asText = (): string => {
    if (Array.isArray(value)) return value.map((v) => (from.type === "relation" ? linkTarget(v) : String(v))).join(", ");
    if (from.type === "relation") return linkTarget(value) ?? "";
    return String(value);
  };
  try {
    switch (to.type) {
      case "text":
      case "url":
        return asText() || undefined;
      case "number": {
        const n = Number(Array.isArray(value) ? value[0] : value);
        return Number.isFinite(n) ? n : undefined;
      }
      case "checkbox":
        return Boolean(value) && value !== "false";
      case "date": {
        const s = String(Array.isArray(value) ? value[0] : value);
        return DATE.test(s) ? s : undefined;
      }
      case "select":
      case "status":
        return asStringList(asText())[0];
      case "multi_select": {
        const l = asStringList(asText());
        return l.length ? l : undefined;
      }
      case "relation": {
        const l = asStringList(Array.isArray(value) ? value.map((v) => linkTarget(v) ?? "") : asText());
        return l.length ? l.map(toLink) : undefined;
      }
    }
  } catch {
    return undefined;
  }
}

/** Distinct option values present in a set of stored values. */
export function collectOptionValues(values: unknown[]): string[] {
  const seen = new Set<string>();
  for (const v of values) for (const s of asStringList(v)) seen.add(s);
  return [...seen];
}

export function optionLabel(def: PropertyDef, value: string): string {
  return def.options?.find((o) => o.value === value)?.label ?? value;
}
