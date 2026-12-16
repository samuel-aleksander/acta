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
  "color",
  "time_blocks",
] as const;
export type PropertyType = (typeof PROPERTY_TYPES)[number];

/** Folder of the free-standing pages database, created the first time you add a page. */
export const PAGES_DB = "pages";

/** Relation target meaning "a page in any database", used for Parent links between layers. */
export const ANY_DATABASE = "*";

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
  /** relation: id of the target database, or "*" to link pages in any database (e.g. a Parent) */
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
  /** Column widths in pixels, by property key ("title" for Name). */
  widths?: Record<string, number>;
  /** Page ids in the order they were dragged into. Used when the view has no sort. */
  order?: string[];
}

/** Contents of `<database folder>/_database.yaml`. */
export interface DatabaseSchema {
  name: string;
  icon?: string;
  /** Page body template for new pages. */
  template?: string;
  /**
   * The page this whole database is part of, e.g. "[[Job search]]" for a companies
   * database. Its pages inherit that project (color, grouping) unless their own
   * relations say otherwise.
   */
  partOf?: string;
  /**
   * "pages": the vault's free-standing pages (Notion-style documents). The sidebar shows
   * them as a tree instead of a table; they nest through their Parent property.
   */
  kind?: "pages";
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
  /** The page from schema.partOf, if it exists. */
  partOfPage?: PageRef;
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
  /** Ancestors from the top (e.g. project) down to the direct parent, for breadcrumbs. */
  lineage: PageRef[];
}

/** One entry in the sidebar tree: a database or a page, with what sits inside it. */
export interface TreeNode {
  kind: "database" | "page";
  /** Database id (its folder) or page id. */
  id: string;
  title: string;
  icon?: string;
  /** Pages: the database the page is in. */
  database?: string;
  /** Databases: how many pages they hold. */
  count?: number;
  children: TreeNode[];
}

/**
 * The sidebar as one tree, built from links (nothing is nested on disk). A database sits
 * under the page it is part of, a free-standing page under its Parent.
 */
export interface SidebarTree {
  /** Top-level free-standing pages. */
  pages: TreeNode[];
  /** Top-level databases. */
  databases: TreeNode[];
}

/** A planned block of time for a page (task) on the calendar. Times are local, "YYYY-MM-DDTHH:mm". */
export interface TimeBlock {
  id: string;
  /** For a repeating block: the first occurrence. */
  start: string;
  end: string;
  /** Repeat rule (RRULE subset), e.g. "FREQ=WEEKLY;BYDAY=MO". */
  repeat?: string;
  /** Per-date changes to a repeating block: moved/resized, or skipped. */
  exceptions?: BlockException[];
}

export interface BlockException {
  /** Date of the original occurrence, "YYYY-MM-DD". */
  date: string;
  start?: string;
  end?: string;
  skip?: boolean;
}

export interface CalendarEvent {
  pageId: string;
  database: string;
  title: string;
  /** The occurrence's actual times (for a repeating block, this one occurrence). */
  block: TimeBlock;
  /** Repeating blocks: the occurrence's date ("YYYY-MM-DD"), its identity within the series. */
  occurrence?: string;
  /** Repeating blocks: true when this occurrence was moved on its own. */
  changed?: boolean;
  color: Color;
  /** The page that gives this event its color, e.g. the task's project. */
  group?: PageRef;
  /** Layers between the page and its group, top first, e.g. [Acme] for Job applications → Acme → task. */
  path: PageRef[];
  done: boolean;
}

export interface BacklogItem extends PageRef {
  color: Color;
  group?: PageRef;
  path: PageRef[];
  due?: string;
  /** Default length when dropped on the calendar (from a number property with unit "min"). */
  estimateMinutes?: number;
  /** Minutes already blocked from now on. */
  scheduledMinutes: number;
}

export interface CalendarSetup {
  /** Databases that have a time_blocks property: id -> property key. */
  sources: { database: string; property: string; name: string }[];
  /** Pages that color events (e.g. projects), for the project filter. */
  groups: (PageRef & { color: Color })[];
}

export type Actor = "user" | "claude" | "external" | "google";

export interface ChangeEvent {
  /** "review": the list of Claude's changes waiting for review changed. */
  kind: "page" | "database" | "vault" | "review";
  database?: string;
  page?: string;
  actor: Actor;
}

// ---------------------------------------------------------------- reviewing Claude's changes

/** One line of a text diff. "gap" stands for `count` unchanged lines left out. */
export interface DiffLine {
  op: "same" | "add" | "del" | "gap";
  text: string;
  count?: number;
}

export interface ReviewPropChange {
  key: string;
  name: string;
  before?: unknown;
  after?: unknown;
}

/** One file changed by one of Claude's actions, as a readable diff. */
export interface ReviewFile {
  path: string;
  /** Renames: where the file was before. */
  oldPath?: string;
  status: "added" | "modified" | "deleted" | "renamed";
  kind: "page" | "schema" | "file";
  /** Page files: the page (title as it is now, if it still exists). */
  page?: PageRef;
  /** Database the file belongs to (its folder), when it is one. */
  database?: string;
  /** Renamed pages: old and new title. */
  rename?: { before: string; after: string };
  properties: ReviewPropChange[];
  body: DiffLine[];
  /** Pages whose text changed: the text before this change, for highlighting it inside the editor. */
  bodyBefore?: string;
  /** ...and the text as Claude left it. */
  bodyAfter?: string;
  /** Schema files: what changed, one readable line each. */
  schema: string[];
}

/** One action Claude took (one git commit), waiting for you to keep or undo it. */
export interface ReviewChange {
  /** The commit hash. */
  id: string;
  message: string;
  /** ISO time. */
  at: string;
  /** Pages it touched; `created` when Claude made the page in this action. */
  pages: (PageRef & { created?: boolean })[];
  databases: string[];
  files: ReviewFile[];
}

/** Which pages have Claude changes waiting for review (for markers in lists and the calendar). */
export interface ReviewSummary {
  count: number;
  pages: Record<string, "created" | "edited">;
  databases: string[];
}
