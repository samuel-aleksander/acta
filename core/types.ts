// Shared data model for Acta. The UI imports these types too.

export const PROPERTY_TYPES = [
  "text",
  "number",
  "select",
  "multi_select",
  "status",
  "date",
  "checkbox",
  "url",
  "relation",
] as const;
export type PropertyType = (typeof PROPERTY_TYPES)[number];

export const COLORS = [
  "gray",
  "brown",
  "orange",
  "yellow",
  "green",
  "blue",
  "purple",
  "pink",
  "red",
] as const;
export type Color = (typeof COLORS)[number];

export interface SelectOption {
  /** Value stored in frontmatter. */
  value: string;
  /** Display label (defaults to value). */
  label?: string;
  color?: Color;
}

export interface PropertyDef {
  /** Display name (defaults to the frontmatter key). */
  name?: string;
  type: PropertyType;
  /** select / multi_select / status */
  options?: SelectOption[];
  /** relation: id of the target database */
  database?: string;
  /** relation: label of the computed reverse property shown on the target database */
  reverse?: string;
  /** number: unit suffix shown in the UI */
  unit?: string;
}

export type FilterOp =
  | "is"
  | "is_not"
  | "contains"
  | "not_contains"
  | "is_empty"
  | "is_not_empty"
  | "before"
  | "after"
  | "gt"
  | "lt";

export interface Filter {
  /** Property key, or "title". */
  property: string;
  op: FilterOp;
  value?: unknown;
}

export interface Sort {
  property: string;
  direction: "asc" | "desc";
}

export type ViewType = "table" | "board";

export interface ViewDef {
  name: string;
  type: ViewType;
  /** board: property (select/status) to group columns by */
  groupBy?: string;
  /** Visible property keys, in order. Omitted = all. */
  columns?: string[];
  filter?: Filter[];
  sort?: Sort[];
}

/** Contents of `<database folder>/_database.yaml`. */
export interface DatabaseSchema {
  name: string;
  icon?: string;
  /** Page body template for new pages. */
  template?: string;
  properties: Record<string, PropertyDef>;
  views: ViewDef[];
}

/** A computed reverse relation, e.g. "Tasks" on a project. */
export interface ReverseProperty {
  key: string; // `${sourceDb}.${sourceProperty}`
  name: string;
  sourceDatabase: string;
  sourceProperty: string;
}

export interface DatabaseInfo {
  /** Folder path relative to the vault root, e.g. "tasks". */
  id: string;
  schema: DatabaseSchema;
  reverse: ReverseProperty[];
  pageCount: number;
}

export interface PageRef {
  id: string;
  database: string;
  title: string;
}

export interface PageSummary extends PageRef {
  icon?: string;
  properties: Record<string, unknown>;
  /** Resolved relations: property key -> linked pages (unresolved links get id ""). */
  relations: Record<string, PageRef[]>;
  /** Reverse relations: reverse key -> pages linking here. */
  backlinks: Record<string, PageRef[]>;
  created: string;
  updated: string;
}

export interface Page extends PageSummary {
  body: string;
  path: string;
}

export type Actor = "user" | "claude" | "external";

export interface ChangeEvent {
  kind: "page" | "database" | "vault";
  database?: string;
  page?: string;
  actor: Actor;
}
