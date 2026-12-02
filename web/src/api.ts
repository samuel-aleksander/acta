import type {
  DatabaseInfo,
  Page,
  PageRef,
  PageSummary,
  PropertyDef,
  ViewDef,
} from "../../core/types.ts";

export type * from "../../core/types.ts";
export { PROPERTY_TYPES, COLORS } from "../../core/types.ts";

async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(`/api${path}`, {
    method,
    headers: body !== undefined ? { "content-type": "application/json" } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error((data as { error?: string }).error ?? res.statusText);
  return data as T;
}

const enc = encodeURIComponent;

export const api = {
  databases: () => call<DatabaseInfo[]>("GET", "/databases"),
  database: (db: string) => call<DatabaseInfo>("GET", `/databases/${enc(db)}`),
  createDatabase: (input: { name: string; icon?: string }) => call<DatabaseInfo>("POST", "/databases", input),
  updateDatabase: (db: string, patch: { name?: string; icon?: string | null }) => call<DatabaseInfo>("PATCH", `/databases/${enc(db)}`, patch),
  addProperty: (db: string, def: PropertyDef & { name: string }) => call<{ key: string }>("POST", `/databases/${enc(db)}/properties`, def),
  updateProperty: (db: string, key: string, patch: Partial<PropertyDef> & { key?: string }) =>
    call<{ key: string; pagesChanged: number }>("PATCH", `/databases/${enc(db)}/properties/${enc(key)}`, patch),
  removeProperty: (db: string, key: string) => call<{ pagesChanged: number }>("DELETE", `/databases/${enc(db)}/properties/${enc(key)}`),
  setViews: (db: string, views: ViewDef[]) => call<DatabaseInfo>("PUT", `/databases/${enc(db)}/views`, { views }),
  pages: (db: string, view?: number) =>
    call<{ view?: ViewDef; pages: PageSummary[]; total: number }>("GET", `/databases/${enc(db)}/pages${view !== undefined ? `?view=${view}` : ""}`),
  createPage: (db: string, input: { title: string; properties?: Record<string, unknown> }) => call<Page>("POST", `/databases/${enc(db)}/pages`, input),
  page: (id: string) => call<Page>("GET", `/pages/${enc(id)}`),
  updatePage: (id: string, input: { title?: string; icon?: string | null; properties?: Record<string, unknown>; body?: string }) =>
    call<Page>("PATCH", `/pages/${enc(id)}`, input),
  deletePage: (id: string) => call<{ trashedTo: string }>("DELETE", `/pages/${enc(id)}`),
  search: (q: string, db?: string) => call<PageRef[]>("GET", `/search?q=${enc(q)}${db ? `&db=${enc(db)}` : ""}`),
};

export function propName(key: string, def?: PropertyDef): string {
  if (def?.name) return def.name;
  const spaced = key.replace(/([a-z])([A-Z])/g, "$1 $2").replace(/[_-]+/g, " ");
  return spaced.charAt(0).toUpperCase() + spaced.slice(1);
}
