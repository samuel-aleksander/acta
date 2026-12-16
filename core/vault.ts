import { EventEmitter } from "node:events";
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, rename, rmdir, stat, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, join, relative, sep } from "node:path";
import { watch, type FSWatcher } from "chokidar";
import { VaultGit, type CommitInfo } from "./git.ts";
import { newId, propertyKey, slugify } from "./ids.ts";
import {
  linkTarget,
  parseMarkdown,
  parseYaml,
  rewriteLinks,
  sanitizeTitle,
  serializeMarkdown,
  toLink,
  toYaml,
} from "./markdown.ts";
import { applyQuery } from "./query.ts";
import { diffPage, diffSchema, lineDiff, revertPage } from "./review.ts";
import { describeRule, expand, formatRule, fromDate, isOccurrence, parseRule, presetRule, toDate } from "./recurrence.ts";
import {
  ActaError,
  isColor,
  normalizeBlocks,
  RESERVED_KEYS,
  coerceValue,
  collectOptionValues,
  convertValue,
  isOptionType,
  nextColor,
  validateProperty,
  validateSchema,
  validateView,
} from "./schema.ts";
import { ANY_DATABASE, PAGES_DB } from "./types.ts";
import type {
  Actor,
  BacklogItem,
  CalendarEvent,
  CalendarSetup,
  Color,
  TimeBlock,
  ChangeEvent,
  DatabaseInfo,
  DatabaseSchema,
  Filter,
  Page,
  PageRef,
  PageSummary,
  PropertyDef,
  ReverseProperty,
  ReviewChange,
  ReviewFile,
  ReviewSummary,
  SidebarTree,
  Sort,
  TreeNode,
  ViewDef,
} from "./types.ts";

export const SCHEMA_FILE = "_database.yaml";
const IGNORED_DIRS = new Set([".git", ".trash", ".obsidian", "node_modules"]);

interface DbRecord {
  id: string;
  dir: string; // absolute
  schema: DatabaseSchema;
}

interface PageRecord {
  id: string;
  database: string;
  title: string;
  file: string; // absolute
  data: Record<string, unknown>;
  body: string;
  created: string;
  updated: string;
}

export interface PageInput {
  title?: string;
  icon?: string | null;
  properties?: Record<string, unknown>;
  body?: string;
}

export interface NewDatabaseInput {
  name: string;
  id?: string;
  icon?: string;
  template?: string;
  /** Title of the page (e.g. a project) the whole database is part of. */
  partOf?: string;
  properties?: Record<string, PropertyDef & { name?: string }>;
  views?: ViewDef[];
}

/** A change Claude made that you haven't kept or undone yet (stored in .git/acta-review.json). */
interface ReviewEntry {
  id: string;
  message: string;
  at: string;
  pages: (PageRef & { created?: boolean })[];
  databases: string[];
}

const REVIEW_FILE = "acta-review.json";
/** Oldest unreviewed changes are forgotten (kept) past this many. */
const REVIEW_LIMIT = 300;

/** Folder of a vault-relative path ("" at the top). */
function dirOf(rel: string): string {
  const i = rel.lastIndexOf("/");
  return i < 0 ? "" : rel.slice(0, i);
}

const isSchemaPath = (rel: string) => rel === SCHEMA_FILE || rel.endsWith(`/${SCHEMA_FILE}`);
const isHiddenPath = (rel: string) => rel.split("/").some((part) => IGNORED_DIRS.has(part) || (part.startsWith(".") && part.length > 1));

export interface QueryOptions {
  view?: string | number;
  filter?: Filter[];
  sort?: Sort[];
  limit?: number;
}

/** Local time without offset, e.g. 2026-12-02T13:18:12 (what you'd write by hand). */
function localStamp(d = new Date()): string {
  return new Date(d.getTime() - d.getTimezoneOffset() * 60_000).toISOString().slice(0, 19);
}
const now = () => localStamp();

/**
 * The vault is the only code that reads or writes the markdown folder.
 * The HTTP API (UI) and the MCP server both call into it.
 */
export class Vault extends EventEmitter {
  private dbs = new Map<string, DbRecord>();
  private pages = new Map<string, PageRecord>();
  // abs path -> contents Acta wrote recently, so the watcher can tell our own writes from external edits
  private recentWrites = new Map<string, { texts: string[]; at: number }>();
  private touched = new Set<string>(); // vault-relative paths written by the current operation
  private expectedRemovals = new Set<string>();
  private lock: Promise<unknown> = Promise.resolve();
  private watcher: FSWatcher | null = null;
  private reloadTimer: NodeJS.Timeout | null = null;
  private pendingExternal = new Set<string>();
  private reviewEntries: ReviewEntry[] = [];
  private reviewFiles = new Map<string, ReviewFile[]>(); // commit -> diff (commits never change)
  private reviewSave: Promise<unknown> = Promise.resolve();
  readonly git: VaultGit;

  constructor(
    readonly root: string,
    opts: { commitDebounceMs?: number } = {},
  ) {
    super();
    this.git = new VaultGit(root, opts.commitDebounceMs);
  }

  // ---------------------------------------------------------------- lifecycle

  async open({ watchFiles = true } = {}): Promise<void> {
    await mkdir(this.root, { recursive: true });
    await this.git.init();
    await this.loadReview();
    this.git.onCommit = (info) => this.recordReview(info);
    this.touched.clear();
    await this.loadAll();
    if (this.touched.size) this.git.record("external", "Assign ids to pages added outside Acta", [...this.touched]);
    this.touched.clear();
    if (await this.widenPagesParent()) this.git.record("user", "Let pages nest under any page (tasks, projects…)", [...this.touched]);
    // Changes that never got committed (app killed before its batch was saved).
    const leftover = await this.git.uncommittedPaths();
    if (leftover.length) this.git.record("user", "Save changes from the previous session", leftover);
    if (watchFiles) this.startWatcher();
  }

  async close(): Promise<void> {
    await this.watcher?.close();
    await this.git.flush();
  }

  /**
   * Serialize all mutations so files and memory never disagree. Each operation
   * tracks the files it touched so its git commit contains only those.
   */
  private run<T>(actor: Actor, fn: () => Promise<T>): Promise<T> {
    const task = async () => {
      // Commit pending batched edits first, so Claude's commit holds only Claude's change.
      if (actor === "claude") await this.git.flush();
      this.touched.clear();
      return fn();
    };
    const next = this.lock.then(task, task);
    this.lock = next.catch(() => undefined);
    return next;
  }

  private rel(file: string): string {
    return relative(this.root, file).split(sep).join("/");
  }

  private changed(ev: ChangeEvent, message: string): void {
    this.git.record(ev.actor, message, [...this.touched]);
    this.emit("change", ev);
  }

  private async loadAll(): Promise<void> {
    this.dbs.clear();
    this.pages.clear();
    const dirs = await this.findDatabaseDirs(this.root);
    for (const dir of dirs) await this.loadDatabase(dir);
  }

  private async findDatabaseDirs(dir: string): Promise<string[]> {
    const out: string[] = [];
    const entries = await readdir(dir, { withFileTypes: true });
    if (entries.some((e) => e.isFile() && e.name === SCHEMA_FILE)) out.push(dir);
    for (const e of entries) {
      if (e.isDirectory() && !IGNORED_DIRS.has(e.name) && !e.name.startsWith(".")) {
        out.push(...(await this.findDatabaseDirs(join(dir, e.name))));
      }
    }
    return out;
  }

  private dbIdFor(dir: string): string {
    return relative(this.root, dir).split(sep).join("/");
  }

  private async loadDatabase(dir: string): Promise<void> {
    const id = this.dbIdFor(dir);
    let schema: DatabaseSchema;
    try {
      const raw = parseYaml<Partial<DatabaseSchema>>(await readFile(join(dir, SCHEMA_FILE), "utf8"));
      schema = validateSchema({ ...raw, name: raw?.name ?? basename(dir) });
    } catch (e) {
      console.warn(`[acta] skipping database "${id}": ${(e as Error).message}`);
      return;
    }
    this.dbs.set(id, { id, dir, schema });
    for (const p of [...this.pages.values()]) if (p.database === id) this.pages.delete(p.id);
    const files = (await readdir(dir, { withFileTypes: true })).filter((e) => e.isFile() && e.name.endsWith(".md"));
    for (const f of files) await this.loadPage(id, join(dir, f.name));
  }

  private async loadPage(database: string, file: string): Promise<PageRecord | null> {
    let text: string;
    try {
      text = await readFile(file, "utf8");
    } catch {
      return null;
    }
    const { data, body } = parseMarkdown(text);
    const st = await stat(file);
    let id = typeof data.id === "string" && data.id ? data.id : "";
    const existing = id ? this.pages.get(id) : undefined;
    const needsId = !id || (existing && existing.file !== file);
    if (needsId) id = newId();
    // Drop any stale record for this file (e.g. after an external edit).
    for (const p of this.pages.values()) if (p.file === file && p.id !== id) this.pages.delete(p.id);
    const rec: PageRecord = {
      id,
      database,
      title: basename(file, ".md"),
      file,
      data: { ...data, id },
      body,
      created: typeof data.dateCreated === "string" ? data.dateCreated : localStamp(st.birthtime),
      updated: typeof data.dateModified === "string" ? data.dateModified : localStamp(st.mtime),
    };
    this.pages.set(id, rec);
    if (needsId) await this.writePage(rec); // persist the new id
    return rec;
  }

  // ---------------------------------------------------------------- file io

  private rememberWrite(file: string, text: string): void {
    const prev = this.recentWrites.get(file);
    const fresh = prev && Date.now() - prev.at < 60_000 ? prev.texts : [];
    this.recentWrites.set(file, { texts: [...fresh.slice(-9), text], at: Date.now() });
  }

  private isOwnWrite(file: string, text: string): boolean {
    const entry = this.recentWrites.get(file);
    return !!entry && Date.now() - entry.at < 60_000 && entry.texts.includes(text);
  }

  private async writeText(file: string, text: string): Promise<void> {
    await mkdir(dirname(file), { recursive: true });
    this.rememberWrite(file, text);
    this.touched.add(this.rel(file));
    await writeFile(file, text, "utf8");
  }

  private async writePage(p: PageRecord): Promise<void> {
    await this.writeText(p.file, pageText(p.data, p.body));
  }

  private async writeSchema(db: DbRecord): Promise<void> {
    const header = `# Acta database schema. Edit in the app, or by hand.\n`;
    await this.writeText(join(db.dir, SCHEMA_FILE), header + toYaml(db.schema));
  }

  private async moveFile(from: string, to: string): Promise<void> {
    await mkdir(dirname(to), { recursive: true });
    this.expectedRemovals.add(from);
    this.touched.add(this.rel(from));
    this.touched.add(this.rel(to));
    const text = await readFile(from, "utf8");
    this.rememberWrite(to, text);
    await rename(from, to);
  }

  // ---------------------------------------------------------------- watcher

  private startWatcher(): void {
    this.watcher = watch(this.root, {
      ignoreInitial: true,
      ignored: (path) => {
        const rel = relative(this.root, path);
        return rel.split(sep).some((part) => IGNORED_DIRS.has(part) || (part.startsWith(".") && part.length > 1));
      },
      awaitWriteFinish: { stabilityThreshold: 120, pollInterval: 40 },
    });
    const onEvent = async (kind: "add" | "change" | "unlink", path: string) => {
      if (!path.endsWith(".md") && !path.endsWith(SCHEMA_FILE)) return;
      if (kind === "unlink") {
        if (this.expectedRemovals.delete(path)) return;
      } else {
        // Several watcher events can arrive for quick successive writes; any
        // content Acta wrote in the last minute counts as our own.
        try {
          if (this.isOwnWrite(path, await readFile(path, "utf8"))) return;
        } catch {
          /* deleted in the meantime: treat as external */
        }
      }
      this.pendingExternal.add(path);
      if (this.reloadTimer) clearTimeout(this.reloadTimer);
      this.reloadTimer = setTimeout(() => void this.applyExternalChanges(), 200);
    };
    this.watcher.on("add", (p) => void onEvent("add", p));
    this.watcher.on("change", (p) => void onEvent("change", p));
    this.watcher.on("unlink", (p) => void onEvent("unlink", p));
    this.watcher.on("addDir", () => undefined);
  }

  private applyExternalChanges(): Promise<void> {
    const paths = [...this.pendingExternal];
    this.pendingExternal.clear();
    return this.run("external", async () => {
      for (const path of paths) this.touched.add(this.rel(path));
      const schemaDirs = new Set<string>();
      for (const path of paths) {
        if (path.endsWith(SCHEMA_FILE)) schemaDirs.add(dirname(path));
      }
      for (const dir of schemaDirs) {
        if (existsSync(join(dir, SCHEMA_FILE))) await this.loadDatabase(dir);
        else {
          const id = this.dbIdFor(dir);
          this.dbs.delete(id);
          for (const p of [...this.pages.values()]) if (p.database === id) this.pages.delete(p.id);
        }
        this.changed({ kind: "database", database: this.dbIdFor(dir), actor: "external" }, `Edited schema of ${this.dbIdFor(dir)}`);
      }
      for (const path of paths) {
        if (!path.endsWith(".md")) continue;
        const db = this.dbs.get(this.dbIdFor(dirname(path)));
        if (!db || schemaDirs.has(db.dir)) continue;
        if (existsSync(path)) {
          const rec = await this.loadPage(db.id, path);
          if (rec) this.changed({ kind: "page", database: db.id, page: rec.id, actor: "external" }, `Edited "${rec.title}"`);
        } else {
          const rec = [...this.pages.values()].find((p) => p.file === path);
          if (rec) {
            this.pages.delete(rec.id);
            this.changed({ kind: "page", database: db.id, page: rec.id, actor: "external" }, `Removed "${rec.title}"`);
          }
        }
      }
    });
  }

  // ---------------------------------------------------------------- reads

  private requireDb(id: string): DbRecord {
    const db = this.dbs.get(id);
    if (!db) throw new ActaError(`Database "${id}" not found. Existing: ${[...this.dbs.keys()].join(", ") || "none"}.`, 404);
    return db;
  }

  private requirePage(id: string): PageRecord {
    const p = this.pages.get(id);
    if (!p) throw new ActaError(`Page "${id}" not found.`, 404);
    return p;
  }

  private reverseFor(dbId: string): ReverseProperty[] {
    const out: ReverseProperty[] = [];
    for (const db of this.dbs.values()) {
      for (const [key, def] of Object.entries(db.schema.properties)) {
        if (def.type === "relation" && (def.database === dbId || def.database === ANY_DATABASE)) {
          out.push({
            key: `${db.id}.${key}`,
            name: def.reverse || db.schema.name,
            sourceDatabase: db.id,
            sourceProperty: key,
          });
        }
      }
    }
    return out;
  }

  listDatabases(): DatabaseInfo[] {
    return [...this.dbs.values()]
      .map((db) => this.databaseInfo(db))
      .sort((a, b) => a.schema.name.localeCompare(b.schema.name));
  }

  getDatabase(id: string): DatabaseInfo {
    return this.databaseInfo(this.requireDb(id));
  }

  private databaseInfo(db: DbRecord): DatabaseInfo {
    let pageCount = 0;
    for (const p of this.pages.values()) if (p.database === db.id) pageCount++;
    const partOf = this.partOfPage(db);
    return { id: db.id, schema: db.schema, reverse: this.reverseFor(db.id), pageCount, partOfPage: partOf ? this.ref(partOf) : undefined };
  }

  private findByTitle(dbId: string | undefined, title: string): PageRecord | undefined {
    const t = title.toLowerCase();
    let fallback: PageRecord | undefined;
    for (const p of this.pages.values()) {
      if (p.title.toLowerCase() !== t) continue;
      if (!dbId || p.database === dbId) return p;
      fallback ??= p;
    }
    return dbId ? undefined : fallback;
  }

  private ref(p: PageRecord): PageRef {
    return { id: p.id, database: p.database, title: p.title };
  }

  private summarize(p: PageRecord, reverse?: ReverseProperty[]): PageSummary {
    const db = this.requireDb(p.database);
    const properties: Record<string, unknown> = {};
    const relations: Record<string, PageRef[]> = {};
    for (const [key, def] of Object.entries(db.schema.properties)) {
      const v = p.data[key];
      if (v === undefined || v === null || v === "") continue;
      properties[key] = v;
      if (def.type === "relation") {
        const list = Array.isArray(v) ? v : [v];
        relations[key] = list
          .map((x) => linkTarget(x))
          .filter((t): t is string => !!t)
          .map((title) => {
            const target = this.findByTitle(scope(def.database), title);
            return target ? this.ref(target) : { id: "", database: scope(def.database) ?? "", title };
          });
      }
    }
    const backlinks: Record<string, PageRef[]> = {};
    for (const r of reverse ?? this.reverseFor(p.database)) {
      const t = p.title.toLowerCase();
      backlinks[r.key] = [...this.pages.values()]
        .filter((src) => {
          if (src.database !== r.sourceDatabase) return false;
          const v = src.data[r.sourceProperty];
          const list = Array.isArray(v) ? v : v ? [v] : [];
          return list.some((x) => linkTarget(x)?.toLowerCase() === t);
        })
        .map((src) => this.ref(src));
    }
    return {
      id: p.id,
      database: p.database,
      title: p.title,
      icon: typeof p.data.icon === "string" ? p.data.icon : undefined,
      properties,
      relations,
      backlinks,
      created: p.created,
      updated: p.updated,
    };
  }

  queryPages(dbId: string, opts: QueryOptions = {}): { view?: ViewDef; pages: PageSummary[]; total: number } {
    const db = this.requireDb(dbId);
    let view: ViewDef | undefined;
    if (opts.view !== undefined) {
      view =
        typeof opts.view === "number"
          ? db.schema.views[opts.view]
          : db.schema.views.find((v) => v.name.toLowerCase() === String(opts.view).toLowerCase());
      if (!view) throw new ActaError(`View "${opts.view}" not found in ${dbId}.`, 404);
    }
    const reverse = this.reverseFor(dbId);
    const all = [...this.pages.values()].filter((p) => p.database === dbId).map((p) => this.summarize(p, reverse));
    const pages = applyQuery(all, db.schema, {
      filter: [...(view?.filter ?? []), ...(opts.filter ?? [])],
      sort: opts.sort?.length ? opts.sort : view?.sort,
      order: view?.order,
    });
    return { view, pages: opts.limit ? pages.slice(0, opts.limit) : pages, total: pages.length };
  }

  getPage(id: string): Page {
    const p = this.requirePage(id);
    const db = this.requireDb(p.database);
    let lineage: PageRef[];
    if (db.schema.kind === "pages") lineage = this.parentChain(p, db);
    else {
      const where = this.colorOf(p);
      lineage = where.group && where.group.id !== p.id ? [where.group, ...where.path] : [];
    }
    return { ...this.summarize(p), body: p.body, path: relative(this.root, p.file).split(sep).join("/"), lineage };
  }

  /** Find a page by id, or by title (optionally within a database). */
  resolvePage(idOrTitle: string, dbId?: string): Page {
    if (this.pages.has(idOrTitle)) return this.getPage(idOrTitle);
    const p = this.findByTitle(dbId, linkTarget(idOrTitle) ?? idOrTitle);
    if (!p) throw new ActaError(`No page "${idOrTitle}"${dbId ? ` in ${dbId}` : ""}.`, 404);
    return this.getPage(p.id);
  }

  search(q: string, dbId?: string, limit = 20): PageRef[] {
    const t = q.trim().toLowerCase();
    const out: (PageRef & { score: number })[] = [];
    for (const p of this.pages.values()) {
      if (dbId && p.database !== dbId) continue;
      const title = p.title.toLowerCase();
      const score = !t ? 1 : title === t ? 3 : title.startsWith(t) ? 2 : title.includes(t) ? 1 : 0;
      if (score) out.push({ ...this.ref(p), score });
    }
    return out
      .sort((a, b) => b.score - a.score || a.title.localeCompare(b.title))
      .slice(0, limit)
      .map(({ score: _s, ...r }) => r);
  }

  // ---------------------------------------------------------------- database writes

  createDatabase(input: NewDatabaseInput, actor: Actor): Promise<DatabaseInfo> {
    return this.run(actor, async () => {
      const id = slugify(input.id || input.name);
      if (this.dbs.has(id) || existsSync(join(this.root, id))) {
        throw new ActaError(`A database or folder named "${id}" already exists.`, 409);
      }
      const known = new Set([...this.dbs.keys(), id]);
      const properties: Record<string, PropertyDef> = {};
      for (const [rawKey, def] of Object.entries(input.properties ?? {})) {
        const key = /^[A-Za-z_][A-Za-z0-9_]*$/.test(rawKey) ? rawKey : propertyKey(rawKey);
        properties[key] = { ...def, name: def.name ?? (key === rawKey ? undefined : rawKey) };
      }
      const schema = validateSchema(
        { name: input.name, icon: input.icon, template: input.template, partOf: input.partOf, properties, views: input.views },
        known,
      );
      const db: DbRecord = { id, dir: join(this.root, ...id.split("/")), schema };
      await mkdir(db.dir, { recursive: true });
      this.dbs.set(id, db);
      await this.writeSchema(db);
      this.changed({ kind: "database", database: id, actor }, `Created database "${schema.name}"`);
      return this.databaseInfo(db);
    });
  }

  updateDatabase(
    id: string,
    patch: { name?: string; icon?: string | null; template?: string | null; partOf?: string | null },
    actor: Actor,
  ): Promise<DatabaseInfo> {
    return this.run(actor, async () => {
      const db = this.requireDb(id);
      const next = { ...db.schema };
      if (patch.name !== undefined) {
        if (!patch.name.trim()) throw new ActaError("Database name can't be empty.");
        next.name = patch.name.trim();
      }
      if (patch.icon !== undefined) next.icon = patch.icon || undefined;
      if (patch.template !== undefined) next.template = patch.template || undefined;
      if (patch.partOf !== undefined) {
        const title = patch.partOf ? (linkTarget(patch.partOf) ?? "") : "";
        const page = title ? (this.pages.get(title) ?? this.findByTitle(undefined, title)) : undefined;
        if (title && !page) throw new ActaError(`No page "${title}" to make ${db.schema.name} part of.`, 404);
        if (page && page.database === id) throw new ActaError("A database can't be part of one of its own pages.");
        next.partOf = page ? toLink(page.title) : undefined;
      }
      db.schema = next;
      await this.writeSchema(db);
      this.changed({ kind: "database", database: id, actor }, `Updated database "${next.name}"`);
      return this.databaseInfo(db);
    });
  }

  addProperty(dbId: string, input: PropertyDef & { key?: string; name: string }, actor: Actor): Promise<{ key: string; database: DatabaseInfo }> {
    return this.run(actor, async () => {
      const db = this.requireDb(dbId);
      let key = input.key || propertyKey(input.name);
      const base = key;
      for (let i = 2; key in db.schema.properties || RESERVED_KEYS.has(key); i++) key = `${base}${i}`;
      const { key: _k, ...def } = input;
      const prop = validateProperty(key, { ...def, name: input.name }, new Set(this.dbs.keys()));
      db.schema = {
        ...db.schema,
        properties: { ...db.schema.properties, [key]: prop },
        // Views that list their columns (e.g. after reordering them) show the new one too.
        views: db.schema.views.map((v) => (v.columns ? { ...v, columns: [...v.columns, key] } : v)),
      };
      await this.writeSchema(db);
      this.changed({ kind: "database", database: dbId, actor }, `Added property "${input.name}" to ${db.schema.name}`);
      return { key, database: this.databaseInfo(db) };
    });
  }

  /**
   * Change a property: display name, options, type (values are converted) or key
   * (the frontmatter key is renamed in every page).
   */
  updateProperty(
    dbId: string,
    key: string,
    patch: Partial<PropertyDef> & { key?: string },
    actor: Actor,
  ): Promise<{ key: string; database: DatabaseInfo; pagesChanged: number }> {
    return this.run(actor, async () => {
      const db = this.requireDb(dbId);
      const old = db.schema.properties[key];
      if (!old) throw new ActaError(`Property "${key}" not found in ${dbId}.`, 404);
      const newKey = patch.key && patch.key !== key ? patch.key : key;
      if (newKey !== key && newKey in db.schema.properties) throw new ActaError(`Property "${newKey}" already exists.`, 409);
      const { key: _k, ...defPatch } = patch;
      const merged: PropertyDef = { ...old, ...defPatch };
      if (merged.type !== old.type && isOptionType(merged.type) && !defPatch.options) {
        // Build options from the values that are already there.
        const values = [...this.pages.values()].filter((p) => p.database === dbId).map((p) => convertValue(p.data[key], old, merged));
        const opts = isOptionType(old.type) ? [...(old.options ?? [])] : [];
        for (const v of collectOptionValues(values)) if (!opts.some((o) => o.value === v)) opts.push({ value: v, color: nextColor(opts) });
        merged.options = opts;
      }
      if (merged.type !== "relation") {
        delete merged.database;
        delete merged.reverse;
      }
      const def = validateProperty(newKey, merged, new Set(this.dbs.keys()));
      // Rewrite pages when the key or type changed.
      let pagesChanged = 0;
      if (newKey !== key || def.type !== old.type || (old.type === "relation" && def.database !== old.database)) {
        for (const p of this.pages.values()) {
          if (p.database !== dbId || !(key in p.data)) continue;
          const value = def.type === old.type && def.database === old.database ? p.data[key] : convertValue(p.data[key], old, def);
          const data: Record<string, unknown> = {};
          for (const [k, v] of Object.entries(p.data)) {
            if (k === key) {
              if (value !== undefined) data[newKey] = value;
            } else data[k] = v;
          }
          p.data = data;
          await this.writePage(p);
          pagesChanged++;
        }
      }
      const properties: Record<string, PropertyDef> = {};
      for (const [k, d] of Object.entries(db.schema.properties)) properties[k === key ? newKey : k] = k === key ? def : d;
      const views = db.schema.views.map((v) => renameInView(v, key, newKey));
      db.schema = { ...db.schema, properties, views: views.map((v) => validateView(v, { ...db.schema, properties })) };
      await this.writeSchema(db);
      this.changed({ kind: "database", database: dbId, actor }, `Updated property "${def.name ?? newKey}" in ${db.schema.name}`);
      return { key: newKey, database: this.databaseInfo(db), pagesChanged };
    });
  }

  removeProperty(dbId: string, key: string, actor: Actor): Promise<{ database: DatabaseInfo; pagesChanged: number }> {
    return this.run(actor, async () => {
      const db = this.requireDb(dbId);
      const def = db.schema.properties[key];
      if (!def) throw new ActaError(`Property "${key}" not found in ${dbId}.`, 404);
      let pagesChanged = 0;
      for (const p of this.pages.values()) {
        if (p.database !== dbId || !(key in p.data)) continue;
        const { [key]: _removed, ...rest } = p.data;
        p.data = rest;
        await this.writePage(p);
        pagesChanged++;
      }
      const { [key]: _gone, ...properties } = db.schema.properties;
      const schema = { ...db.schema, properties };
      schema.views = db.schema.views
        .map((v) => ({
          ...v,
          columns: v.columns?.filter((c) => c !== key),
          filter: v.filter?.filter((f) => f.property !== key),
          sort: v.sort?.filter((s) => s.property !== key),
          groupBy: v.groupBy === key ? undefined : v.groupBy,
        }))
        .flatMap((v) => {
          try {
            return [validateView(v, schema)];
          } catch {
            return [{ name: v.name, type: "table" as const }];
          }
        });
      db.schema = schema;
      await this.writeSchema(db);
      this.changed({ kind: "database", database: dbId, actor }, `Removed property "${def.name ?? key}" from ${db.schema.name}`);
      return { database: this.databaseInfo(db), pagesChanged };
    });
  }

  setViews(dbId: string, views: ViewDef[], actor: Actor): Promise<DatabaseInfo> {
    return this.run(actor, async () => {
      const db = this.requireDb(dbId);
      const ids = new Set([...this.pages.values()].filter((p) => p.database === dbId).map((p) => p.id));
      const next = views.map((v) => validateView(v, db.schema));
      // Forget pages that no longer exist, so the order doesn't grow forever.
      for (const v of next) {
        if (v.order) v.order = v.order.filter((id) => ids.has(id));
        if (!v.order?.length) delete v.order;
      }
      db.schema = { ...db.schema, views: next.length ? next : [{ name: "Table", type: "table" }] };
      await this.writeSchema(db);
      this.changed({ kind: "database", database: dbId, actor }, `Updated views of ${db.schema.name}`);
      return this.databaseInfo(db);
    });
  }

  // ---------------------------------------------------------------- page writes

  /** Turn validated input values into frontmatter values; adds unknown select options. */
  private async applyProperties(db: DbRecord, data: Record<string, unknown>, props: Record<string, unknown>): Promise<boolean> {
    let schemaChanged = false;
    for (const [rawKey, raw] of Object.entries(props)) {
      const key =
        rawKey in db.schema.properties
          ? rawKey
          : Object.entries(db.schema.properties).find(([, d]) => d.name?.toLowerCase() === rawKey.toLowerCase())?.[0];
      if (!key) {
        throw new ActaError(
          `Unknown property "${rawKey}" in ${db.id}. Properties: ${Object.keys(db.schema.properties).join(", ") || "none"}. Add it to the schema first.`,
        );
      }
      const def = db.schema.properties[key];
      let value = coerceValue(key, def, raw);
      if (value !== undefined && isOptionType(def.type)) {
        // Accept labels as well as values, and add new options like Notion does.
        const values = (Array.isArray(value) ? value : [value]).map((v: string) => {
          const hit = def.options?.find((o) => o.value === v || o.label?.toLowerCase() === v.toLowerCase() || o.value.toLowerCase() === v.toLowerCase());
          if (hit) return hit.value;
          const options = def.options ?? [];
          options.push({ value: v, color: nextColor(options) });
          def.options = options;
          schemaChanged = true;
          return v;
        });
        value = def.type === "multi_select" ? values : values[0];
      }
      if (value !== undefined && def.type === "relation") {
        value = (value as string[]).map((t) => {
          const target = this.pages.get(t) ?? this.findByTitle(scope(def.database), t);
          return toLink(target ? target.title : t);
        });
      }
      if (value === undefined) delete data[key];
      else data[key] = value;
    }
    if (schemaChanged) await this.writeSchema(db);
    return schemaChanged;
  }

  private uniqueFile(db: DbRecord, title: string, except?: string): { title: string; file: string } {
    let t = sanitizeTitle(title);
    const base = t;
    for (let i = 2; ; i++) {
      const file = join(db.dir, `${t}.md`);
      const taken = [...this.pages.values()].some((p) => p.file.toLowerCase() === file.toLowerCase() && p.id !== except);
      if (!taken && (!existsSync(file) || this.pages.get(except ?? "")?.file === file)) return { title: t, file };
      t = `${base} ${i}`;
    }
  }

  /** The free-standing pages database, if the vault has one. */
  private pagesDb(): DbRecord | undefined {
    return [...this.dbs.values()].find((d) => d.schema.kind === "pages");
  }

  /** Create the free-standing pages database (pages/) the first time it's needed. */
  private async ensurePagesDb(actor: Actor): Promise<DbRecord> {
    const existing = this.pagesDb();
    if (existing) return existing;
    if (this.dbs.has(PAGES_DB) || existsSync(join(this.root, PAGES_DB))) {
      throw new ActaError(`A database or folder named "${PAGES_DB}" already exists; add \`kind: pages\` to its ${SCHEMA_FILE} to use it for pages.`, 409);
    }
    const schema = validateSchema(
      {
        name: "Pages",
        icon: "📄",
        kind: "pages",
        // Any page: a free page can sit inside another one, or inside a task or project.
        properties: { parent: { name: "Parent", type: "relation", database: ANY_DATABASE, reverse: "Sub-pages" } },
        views: [{ name: "All pages", type: "table" }],
      },
    );
    const db: DbRecord = { id: PAGES_DB, dir: join(this.root, PAGES_DB), schema };
    await mkdir(db.dir, { recursive: true });
    this.dbs.set(db.id, db);
    await this.writeSchema(db);
    this.changed({ kind: "database", database: db.id, actor }, "Created the Pages database");
    return db;
  }

  /**
   * Create a free-standing page (not a row of a project or task database), optionally
   * inside another page. The Pages database is created on first use.
   */
  createFreePage(input: PageInput & { parent?: string }, actor: Actor): Promise<Page> {
    return this.run(actor, async () => {
      const db = await this.ensurePagesDb(actor);
      const parentKey = this.parentKey(db);
      const properties = { ...(input.properties ?? {}) };
      if (input.parent && parentKey) {
        const parent = this.pages.get(input.parent) ?? this.findByTitle(undefined, linkTarget(input.parent) ?? input.parent);
        if (!parent) throw new ActaError(`No page "${input.parent}" to put the new page in.`, 404);
        properties[parentKey] = [parent.title];
      }
      return this.createPageIn(db, { ...input, properties }, actor);
    });
  }

  /**
   * The sidebar as one tree, from links only (folders stay flat on disk):
   * - a database sits under the page it is part of (Applications under Job Applications);
   * - a free-standing page sits under its Parent, which can be a page in any database;
   * - another database's pages show, under their database, when something sits inside
   *   them or when they are projects (their database has a color). Tasks stay out.
   */
  tree(): SidebarTree {
    const pagesDb = this.pagesDb();
    const parentKey = pagesDb && this.parentKey(pagesDb);
    // Item -> the item it sits under ("" = top level). Databases are keyed "db:<id>".
    const parentOf = new Map<string, string>();
    for (const db of this.dbs.values()) {
      if (db === pagesDb) continue;
      parentOf.set(`db:${db.id}`, this.partOfPage(db)?.id ?? "");
    }
    const byCreated = [...this.pages.values()].sort((a, b) => a.created.localeCompare(b.created));
    for (const p of byCreated) {
      if (!pagesDb || p.database !== pagesDb.id) continue;
      const v = parentKey ? p.data[parentKey] : undefined;
      const t = linkTarget(Array.isArray(v) ? v[0] : v);
      const parent = t ? this.findByTitle(scope(pagesDb.schema.properties[parentKey!].database), t) : undefined;
      parentOf.set(p.id, parent && parent.id !== p.id ? parent.id : "");
    }
    const holders = new Set(parentOf.values());
    for (const p of byCreated) {
      if (p.database === pagesDb?.id) continue;
      const db = this.dbs.get(p.database);
      if (db && (holders.has(p.id) || this.colorKey(db))) parentOf.set(p.id, `db:${db.id}`);
    }
    // A loop (a database part of one of its own pages): the item where it closes goes on top.
    for (const start of parentOf.keys()) {
      const seen = new Set<string>();
      let cur = start;
      while (cur && !seen.has(cur)) {
        seen.add(cur);
        const up = parentOf.get(cur);
        cur = up !== undefined && parentOf.has(up) ? up : "";
      }
      if (cur) parentOf.set(cur, "");
    }
    // A parent that isn't in the tree (shouldn't happen): top level.
    for (const [k, up] of parentOf) if (up && !parentOf.has(up)) parentOf.set(k, "");

    const nodes = new Map<string, TreeNode>();
    for (const k of parentOf.keys()) {
      if (k.startsWith("db:")) {
        const db = this.dbs.get(k.slice(3))!;
        let count = 0;
        for (const p of this.pages.values()) if (p.database === db.id) count++;
        nodes.set(k, { kind: "database", id: db.id, title: db.schema.name, icon: db.schema.icon, count, children: [] });
      } else {
        const p = this.pages.get(k)!;
        const icon = typeof p.data.icon === "string" ? p.data.icon : undefined;
        nodes.set(k, { kind: "page", id: p.id, title: p.title, icon, database: p.database, children: [] });
      }
    }
    const roots: TreeNode[] = [];
    for (const [k, up] of parentOf) (up ? nodes.get(up)!.children : roots).push(nodes.get(k)!);
    // Databases first (by name), then pages: free-standing ones in the order they were made, others by title.
    const created = (n: TreeNode) => this.pages.get(n.id)?.created ?? "";
    const order = (a: TreeNode, b: TreeNode) =>
      a.kind !== b.kind
        ? a.kind === "database" ? -1 : 1
        : a.kind === "database" || a.database !== pagesDb?.id || b.database !== pagesDb?.id
          ? a.title.localeCompare(b.title)
          : created(a).localeCompare(created(b));
    const sortAll = (list: TreeNode[]) => {
      list.sort(order);
      for (const n of list) sortAll(n.children);
    };
    sortAll(roots);
    return { pages: roots.filter((n) => n.kind === "page"), databases: roots.filter((n) => n.kind === "database") };
  }

  /** Pages database: the relation that nests its pages (Parent). */
  private parentKey(db: DbRecord): string | undefined {
    const relations = Object.entries(db.schema.properties).filter(([, d]) => d.type === "relation");
    return (relations.find(([k]) => k === "parent") ?? relations.find(([, d]) => d.database === db.id || d.database === ANY_DATABASE))?.[0];
  }

  /** Vaults from before pages could nest under tasks: their Parent only linked other pages. */
  private async widenPagesParent(): Promise<boolean> {
    const db = this.pagesDb();
    const key = db && this.parentKey(db);
    if (!db || !key || db.schema.properties[key].database !== db.id) return false;
    db.schema = { ...db.schema, properties: { ...db.schema.properties, [key]: { ...db.schema.properties[key], database: ANY_DATABASE } } };
    await this.writeSchema(db);
    return true;
  }

  /**
   * Pages database: a page's ancestors through Parent, top first. Inside a task, the
   * task's own place follows (project → task → page).
   */
  private parentChain(p: PageRecord, db: DbRecord): PageRef[] {
    const key = this.parentKey(db);
    const out: PageRef[] = [];
    const seen = new Set([p.id]);
    let cur = p;
    while (key && out.length < 20) {
      const v = cur.data[key];
      const t = linkTarget(Array.isArray(v) ? v[0] : v);
      const next = t ? this.findByTitle(scope(db.schema.properties[key].database), t) : undefined;
      if (!next || seen.has(next.id)) break;
      seen.add(next.id);
      out.unshift(this.ref(next));
      if (next.database !== db.id) {
        const where = this.colorOf(next);
        const above = where.group && where.group.id !== next.id ? [where.group, ...where.path] : [];
        out.unshift(...above.filter((r) => !seen.has(r.id)));
        break;
      }
      cur = next;
    }
    return out;
  }

  createPage(dbId: string, input: PageInput, actor: Actor): Promise<Page> {
    if (dbId === PAGES_DB && !this.dbs.has(dbId)) return this.createFreePage(input, actor);
    return this.run(actor, async () => this.createPageIn(this.requireDb(dbId), input, actor));
  }

  private async createPageIn(db: DbRecord, input: PageInput, actor: Actor): Promise<Page> {
    const dbId = db.id;
    const { title, file } = this.uniqueFile(db, input.title || "Untitled");
    const stamp = now();
    const data: Record<string, unknown> = { id: newId() };
    if (input.icon) data.icon = input.icon;
    await this.applyProperties(db, data, input.properties ?? {});
    // Give each new page (e.g. project) its own calendar color unless one was set.
    const colorKey = this.colorKey(db);
    if (colorKey && data[colorKey] === undefined) data[colorKey] = this.leastUsedColor(db, colorKey);
    data.dateCreated = stamp;
    data.dateModified = stamp;
    const rec: PageRecord = {
      id: data.id as string,
      database: dbId,
      title,
      file,
      data,
      body: input.body ?? db.schema.template ?? "",
      created: stamp,
      updated: stamp,
    };
    this.pages.set(rec.id, rec);
    await this.writePage(rec);
    this.changed({ kind: "page", database: dbId, page: rec.id, actor }, `Created "${title}" in ${db.schema.name}`);
    return this.getPage(rec.id);
  }

  updatePage(id: string, input: PageInput, actor: Actor): Promise<Page> {
    return this.run(actor, async () => {
      const p = this.requirePage(id);
      const db = this.requireDb(p.database);
      const parts: string[] = [];
      if (input.properties && Object.keys(input.properties).length) {
        const data = { ...p.data };
        await this.applyProperties(db, data, input.properties);
        p.data = data;
        parts.push(Object.keys(input.properties).join(", "));
      }
      if (input.icon !== undefined) {
        if (input.icon) p.data.icon = input.icon;
        else delete p.data.icon;
        parts.push("icon");
      }
      if (input.body !== undefined) {
        p.body = input.body;
        parts.push("content");
      }
      if (input.title !== undefined && sanitizeTitle(input.title) !== p.title) {
        const oldTitle = p.title;
        const { title, file } = this.uniqueFile(db, input.title, p.id);
        await this.moveFile(p.file, file);
        p.file = file;
        p.title = title;
        await this.rewriteLinksEverywhere(oldTitle, title, p.id);
        for (const other of this.dbs.values()) {
          if (linkTarget(other.schema.partOf)?.toLowerCase() !== oldTitle.toLowerCase()) continue;
          other.schema = { ...other.schema, partOf: toLink(title) };
          await this.writeSchema(other);
        }
        parts.push(`renamed from "${oldTitle}"`);
      }
      p.updated = now();
      p.data.dateModified = p.updated;
      await this.writePage(p);
      this.changed({ kind: "page", database: p.database, page: p.id, actor }, `Edited "${p.title}"${parts.length ? ` (${parts.join("; ")})` : ""}`);
      return this.getPage(p.id);
    });
  }

  /** After a rename, update [[links]] in every page and loose note in the vault. */
  private async rewriteLinksEverywhere(oldTitle: string, newTitle: string, skipId: string): Promise<void> {
    const tracked = new Set<string>();
    for (const p of this.pages.values()) {
      tracked.add(p.file);
      const before = serializeMarkdown(p.data, p.body);
      const after = rewriteLinks(before, oldTitle, newTitle);
      if (before === after) continue;
      const parsed = parseMarkdown(after);
      p.data = { ...parsed.data, id: p.id };
      p.body = parsed.body;
      if (p.id !== skipId) await this.writePage(p);
    }
    for (const file of await this.allMarkdownFiles(this.root)) {
      if (tracked.has(file)) continue;
      const text = await readFile(file, "utf8");
      const next = rewriteLinks(text, oldTitle, newTitle);
      if (next !== text) await this.writeText(file, next);
    }
  }

  private async allMarkdownFiles(dir: string): Promise<string[]> {
    const out: string[] = [];
    for (const e of await readdir(dir, { withFileTypes: true })) {
      if (e.isDirectory() && !IGNORED_DIRS.has(e.name) && !e.name.startsWith(".")) out.push(...(await this.allMarkdownFiles(join(dir, e.name))));
      else if (e.isFile() && e.name.endsWith(".md")) out.push(join(dir, e.name));
    }
    return out;
  }

  /** Soft delete: the file moves to .trash/ (and stays in git history). */
  deletePage(id: string, actor: Actor): Promise<{ trashedTo: string }> {
    return this.run(actor, async () => {
      const p = this.requirePage(id);
      const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
      const to = join(this.root, ".trash", p.database, `${p.title} (${stamp}).md`);
      await this.moveFile(p.file, to);
      this.recentWrites.delete(to);
      this.pages.delete(id);
      this.changed({ kind: "page", database: p.database, page: id, actor }, `Deleted "${p.title}"`);
      return { trashedTo: relative(this.root, to).split(sep).join("/") };
    });
  }


  // ---------------------------------------------------------------- calendar

  private colorKey(db: DbRecord): string | undefined {
    return Object.entries(db.schema.properties).find(([, d]) => d.type === "color")?.[0];
  }

  private blocksKey(db: DbRecord): string | undefined {
    return Object.entries(db.schema.properties).find(([, d]) => d.type === "time_blocks")?.[0];
  }

  private leastUsedColor(db: DbRecord, key: string): Color {
    const counts = new Map<Color, number>(COLOR_CYCLE.map((c) => [c, 0]));
    for (const p of this.pages.values()) {
      const c = p.database === db.id ? p.data[key] : undefined;
      if (isColor(c) && counts.has(c)) counts.set(c, counts.get(c)! + 1);
    }
    return [...counts.entries()].sort((a, b) => a[1] - b[1])[0][0];
  }

  private blocksOf(p: PageRecord, key: string): TimeBlock[] {
    const v = p.data[key];
    if (!Array.isArray(v)) return [];
    return v.filter((b): b is TimeBlock => !!b && typeof b === "object" && typeof b.start === "string" && typeof b.end === "string" && b.end > b.start);
  }

  /** Pages a page links to through its relations; relations to colored databases (projects) first. */
  private relatedPages(p: PageRecord): PageRecord[] {
    const db = this.dbs.get(p.database);
    if (!db) return [];
    const rank = (d: PropertyDef) => (this.colorKeyOf(d.database) ? 0 : d.database === ANY_DATABASE ? 1 : 2);
    const relations = Object.entries(db.schema.properties)
      .filter(([, d]) => d.type === "relation")
      .sort(([, a], [, b]) => rank(a) - rank(b));
    const out: PageRecord[] = [];
    for (const [key, def] of relations) {
      const v = p.data[key];
      for (const x of Array.isArray(v) ? v : v ? [v] : []) {
        const t = linkTarget(x);
        const target = t ? this.findByTitle(scope(def.database), t) : undefined;
        if (target && target.id !== p.id) out.push(target);
      }
    }
    // Then the page the whole database is part of (e.g. companies → Job search).
    const partOf = this.partOfPage(db);
    if (partOf && partOf.id !== p.id && !out.includes(partOf)) out.push(partOf);
    return out;
  }

  private partOfPage(db: DbRecord): PageRecord | undefined {
    const title = linkTarget(db.schema.partOf);
    return title ? this.findByTitle(undefined, title) : undefined;
  }

  private ownColor(p: PageRecord): Color | undefined {
    const ck = this.colorKeyOf(p.database);
    const c = ck ? p.data[ck] : undefined;
    return isColor(c) ? c : undefined;
  }

  /**
   * Where a page sits: walks up its relations (task → Acme → Job applications…) to the
   * first page with a color. That page is its group (project) and gives the calendar color;
   * the pages in between are its path (layers).
   */
  private colorOf(p: PageRecord): { color: Color; group?: PageRef; path: PageRef[] } {
    const own = this.ownColor(p);
    if (own) return { color: own, path: [] };
    const climb = (page: PageRecord, seen: Set<string>, depth: number): PageRecord[] | null => {
      if (this.ownColor(page)) return [page];
      if (depth >= 8) return null;
      for (const next of this.relatedPages(page)) {
        if (seen.has(next.id)) continue;
        seen.add(next.id);
        const chain = climb(next, seen, depth + 1);
        if (chain) return [page, ...chain];
      }
      return null;
    };
    const chain = climb(p, new Set([p.id]), 0);
    if (chain) {
      const group = chain[chain.length - 1];
      return { color: this.ownColor(group)!, group: this.ref(group), path: chain.slice(1, -1).map((x) => this.ref(x)).reverse() };
    }
    // No colored ancestor: group by the first linked page, in gray.
    const first = this.relatedPages(p)[0];
    return { color: "gray", group: first ? this.ref(first) : undefined, path: [] };
  }

  private inGroup(p: PageRecord, where: { group?: PageRef; path: PageRef[] }, filter?: string): boolean {
    if (!filter) return true;
    return p.id === filter || where.group?.id === filter || where.path.some((x) => x.id === filter);
  }

  private colorKeyOf(dbId?: string): string | undefined {
    const db = dbId ? this.dbs.get(dbId) : undefined;
    return db ? this.colorKey(db) : undefined;
  }

  /** Done = the last option of a status property, or a value that says so. */
  private isDone(p: PageRecord): boolean {
    const db = this.dbs.get(p.database);
    for (const [key, def] of Object.entries(db?.schema.properties ?? {})) {
      if (def.type !== "status") continue;
      const v = p.data[key];
      if (typeof v !== "string") return false;
      const last = def.options?.[def.options.length - 1]?.value;
      return v === last || ["done", "completed", "complete", "cancelled", "canceled"].includes(v.toLowerCase());
    }
    return false;
  }

  calendarSetup(): CalendarSetup {
    const sources = [...this.dbs.values()].flatMap((db) => {
      const key = this.blocksKey(db);
      return key ? [{ database: db.id, property: key, name: db.schema.name }] : [];
    });
    const groups = [...this.pages.values()]
      .flatMap((p) => {
        const ck = this.colorKeyOf(p.database);
        if (!ck) return [];
        const c = p.data[ck];
        return [{ ...this.ref(p), color: isColor(c) ? c : ("gray" as Color) }];
      })
      .sort((a, b) => a.title.localeCompare(b.title));
    return { sources, groups };
  }

  /** Time blocks overlapping [from, to), optionally only for one group (project). */
  calendarEvents(range: { from: string; to: string; group?: string }): CalendarEvent[] {
    const out: CalendarEvent[] = [];
    for (const db of this.dbs.values()) {
      const key = this.blocksKey(db);
      if (!key) continue;
      for (const p of this.pages.values()) {
        if (p.database !== db.id) continue;
        const occurrences = this.blocksOf(p, key).flatMap((b) => occurrencesOf(b, range.from, range.to).map((o) => ({ b, o })));
        if (!occurrences.length) continue;
        const where = this.colorOf(p);
        if (!this.inGroup(p, where, range.group)) continue;
        const done = this.isDone(p);
        for (const { b, o } of occurrences) {
          out.push({
            pageId: p.id,
            database: p.database,
            title: p.title,
            block: { ...b, start: o.start, end: o.end },
            ...(b.repeat ? { occurrence: o.date, changed: o.changed || undefined } : {}),
            ...where,
            done,
          });
        }
      }
    }
    return out.sort((a, b) => a.block.start.localeCompare(b.block.start));
  }

  /** Open pages that can be scheduled, with how much time is already blocked ahead. */
  backlog(opts: { group?: string; includeDone?: boolean } = {}): BacklogItem[] {
    const nowStamp = localStamp().slice(0, 16);
    const out: BacklogItem[] = [];
    for (const db of this.dbs.values()) {
      const key = this.blocksKey(db);
      if (!key) continue;
      const props = Object.entries(db.schema.properties);
      const dueKey = props.find(([k, d]) => d.type === "date" && k === "due")?.[0] ?? props.find(([, d]) => d.type === "date")?.[0];
      const estKey = props.find(([, d]) => d.type === "number" && d.unit === "min")?.[0];
      for (const p of this.pages.values()) {
        if (p.database !== db.id || (!opts.includeDone && this.isDone(p))) continue;
        const where = this.colorOf(p);
        if (!this.inGroup(p, where, opts.group)) continue;
        // Repeating blocks count over the next 30 days.
        const horizon = fromDate(new Date(Date.now() + 30 * 86_400_000));
        const scheduledMinutes = this.blocksOf(p, key)
          .flatMap((b) => occurrencesOf(b, nowStamp, b.repeat ? horizon : "9999"))
          .reduce((sum, o) => sum + minutesBetween(o.start > nowStamp ? o.start : nowStamp, o.end), 0);
        const due = dueKey && typeof p.data[dueKey] === "string" ? (p.data[dueKey] as string) : undefined;
        const est = estKey && typeof p.data[estKey] === "number" ? (p.data[estKey] as number) : undefined;
        out.push({ ...this.ref(p), ...where, due, estimateMinutes: est, scheduledMinutes });
      }
    }
    return out.sort((a, b) => (a.due ?? "9999").localeCompare(b.due ?? "9999") || a.title.localeCompare(b.title));
  }

  private requireBlocks(p: PageRecord): { db: DbRecord; key: string } {
    const db = this.requireDb(p.database);
    const key = this.blocksKey(db);
    if (!key) throw new ActaError(`${db.schema.name} has no time blocks property. Set up the calendar for it first.`);
    return { db, key };
  }

  private async writeBlocks(p: PageRecord, key: string, blocks: TimeBlock[]): Promise<void> {
    if (blocks.length) p.data[key] = blocks;
    else delete p.data[key];
    p.updated = now();
    p.data.dateModified = p.updated;
    await this.writePage(p);
  }

  /** Read-modify-write a page's blocks under the vault lock. */
  private editBlocks<T>(
    pageId: string,
    blockId: string | null,
    actor: Actor,
    edit: (blocks: TimeBlock[], block: TimeBlock | undefined, p: PageRecord) => { blocks: TimeBlock[]; message: string; result?: T },
  ): Promise<{ page: PageSummary; result?: T }> {
    return this.run(actor, async () => {
      const p = this.requirePage(pageId);
      const { key } = this.requireBlocks(p);
      const blocks = this.blocksOf(p, key);
      const block = blockId ? blocks.find((b) => b.id === blockId) : undefined;
      if (blockId && !block) throw new ActaError(`Time block "${blockId}" not found on "${p.title}".`, 404);
      const { blocks: next, message, result } = edit(blocks, block, p);
      await this.writeBlocks(p, key, normalizeBlocks(key, next));
      this.changed({ kind: "page", database: p.database, page: p.id, actor }, message);
      return { page: this.summarize(p), result };
    });
  }

  /** Add a block; `repeat` (rule or preset like "weekly") makes it repeat. */
  async scheduleBlock(
    pageId: string,
    time: { start: string; end: string; repeat?: string },
    actor: Actor,
  ): Promise<{ page: PageSummary; block: TimeBlock }> {
    const p = this.requirePage(pageId);
    const { key } = this.requireBlocks(p);
    const [block] = normalizeBlocks(key, [time]);
    const r = await this.editBlocks(pageId, null, actor, (blocks) => ({
      blocks: [...blocks, block],
      message: `Scheduled "${p.title}" ${describeRange(block)}${block.repeat ? ` (${describeRule(block.repeat, block.start)})` : ""}`,
    }));
    return { page: r.page, block };
  }

  /** Move a block. For a repeating block this moves the whole series (its first occurrence). */
  async moveBlock(pageId: string, blockId: string, time: { start: string; end: string }, actor: Actor): Promise<{ page: PageSummary; block: TimeBlock }> {
    const r = await this.editBlocks<TimeBlock>(pageId, blockId, actor, (blocks, b, p) => {
      const moved = { ...b!, start: time.start, end: time.end };
      return {
        blocks: blocks.map((x) => (x.id === blockId ? moved : x)),
        message: b!.repeat ? `Rescheduled all "${p.title}" (${describeRule(b!.repeat, time.start)}, ${describeRange(moved)})` : `Rescheduled "${p.title}" ${describeRange(moved)}`,
        result: moved,
      };
    });
    return { page: r.page, block: r.result! };
  }

  /** Change one occurrence of a repeating block (e.g. this Monday at 9pm instead of 10pm). */
  async moveOccurrence(pageId: string, blockId: string, date: string, time: { start: string; end: string }, actor: Actor): Promise<{ page: PageSummary }> {
    return this.editBlocks(pageId, blockId, actor, (blocks, b, p) => {
      if (!b!.repeat) throw new ActaError("This block doesn't repeat; move the block itself.");
      if (!isOccurrence(b!, date)) throw new ActaError(`"${p.title}" doesn't repeat on ${date}.`);
      const exceptions = (b!.exceptions ?? []).filter((e) => e.date !== date);
      exceptions.push({ date, start: time.start, end: time.end });
      return {
        blocks: blocks.map((x) => (x.id === blockId ? { ...x, exceptions } : x)),
        message: `Rescheduled "${p.title}" on ${date} only, to ${describeRange({ id: "", ...time })}`,
      };
    });
  }

  /** Move a whole series by dragging one occurrence: the same shift applies to all. */
  async shiftSeries(pageId: string, blockId: string, date: string, time: { start: string; end: string }, actor: Actor): Promise<{ page: PageSummary }> {
    const p = this.requirePage(pageId);
    const { key } = this.requireBlocks(p);
    const b = this.blocksOf(p, key).find((x) => x.id === blockId);
    if (!b?.repeat) throw new ActaError("This block doesn't repeat.");
    // Where did this occurrence originally start (ignoring its own exception)?
    const original = occurrencesOf({ ...b, exceptions: undefined }, `${date}T00:00`, `${date}T23:59`)[0];
    if (!original) throw new ActaError(`"${p.title}" doesn't repeat on ${date}.`);
    const shift = toDate(time.start).getTime() - toDate(original.start).getTime();
    const length = toDate(time.end).getTime() - toDate(time.start).getTime();
    const start = fromDate(new Date(toDate(b.start).getTime() + shift));
    const end = fromDate(new Date(toDate(start).getTime() + length));
    return this.editBlocks(pageId, blockId, actor, (blocks, x, page) => {
      // Moving to another weekday changes which days repeat: keep the rule's days in step.
      let repeat = x!.repeat!;
      const dayShift = Math.round(shift / 86_400_000);
      if (dayShift % 7 !== 0 && /BYDAY=/.test(repeat)) {
        const rule = parseRule(repeat);
        rule.byDay = rule.byDay?.map((d) => (((d + dayShift) % 7) + 7) % 7).sort();
        repeat = formatRule(rule);
      }
      const moved = { ...x!, start, end, repeat, exceptions: x!.exceptions?.filter((e) => e.date !== date) };
      return {
        blocks: blocks.map((y) => (y.id === blockId ? moved : y)),
        message: `Rescheduled all "${page.title}" (${describeRule(repeat, start)}, ${describeRange({ id: "", start, end })})`,
      };
    });
  }

  /** Skip one occurrence of a repeating block. */
  async skipOccurrence(pageId: string, blockId: string, date: string, actor: Actor): Promise<{ page: PageSummary }> {
    return this.editBlocks(pageId, blockId, actor, (blocks, b, p) => {
      if (!b!.repeat) throw new ActaError("This block doesn't repeat; remove the block itself.");
      const exceptions = (b!.exceptions ?? []).filter((e) => e.date !== date);
      exceptions.push({ date, skip: true });
      return { blocks: blocks.map((x) => (x.id === blockId ? { ...x, exceptions } : x)), message: `Skipped "${p.title}" on ${date}` };
    });
  }

  /** Stop a repeating block from `date` on (that occurrence and all later ones go). */
  async endSeries(pageId: string, blockId: string, date: string, actor: Actor): Promise<{ page: PageSummary }> {
    return this.editBlocks(pageId, blockId, actor, (blocks, b, p) => {
      if (!b!.repeat) throw new ActaError("This block doesn't repeat.");
      if (date <= b!.start.slice(0, 10)) {
        return { blocks: blocks.filter((x) => x.id !== blockId), message: `Unscheduled all "${p.title}"` };
      }
      const rule = parseRule(b!.repeat);
      rule.until = fromDate(new Date(toDate(`${date}T00:00`).getTime() - 86_400_000)).slice(0, 10);
      delete rule.count;
      return {
        blocks: blocks.map((x) => (x.id === blockId ? { ...x, repeat: formatRule(rule) } : x)),
        message: `Stopped "${p.title}" repeating from ${date}`,
      };
    });
  }

  /** Make a block repeat, change how, or stop it repeating (null). */
  async setRepeat(pageId: string, blockId: string, repeat: string | null, actor: Actor): Promise<{ page: PageSummary }> {
    return this.editBlocks(pageId, blockId, actor, (blocks, b, p) => {
      const next: TimeBlock = { ...b! };
      if (repeat) next.repeat = repeat;
      else {
        delete next.repeat;
        delete next.exceptions;
      }
      return {
        blocks: blocks.map((x) => (x.id === blockId ? next : x)),
        message: repeat ? `Set "${p.title}" to repeat (${describeRule(presetRule(repeat, next.start) ?? repeat, next.start)})` : `Stopped "${p.title}" repeating`,
      };
    });
  }

  async removeBlock(pageId: string, blockId: string, actor: Actor): Promise<{ page: PageSummary }> {
    return this.editBlocks(pageId, blockId, actor, (blocks, b, p) => ({
      blocks: blocks.filter((x) => x.id !== blockId),
      message: b!.repeat ? `Unscheduled all "${p.title}" (${describeRule(b!.repeat, b!.start)})` : `Unscheduled "${p.title}" ${describeRange(b!)}`,
    }));
  }

  /**
   * Turn on the calendar for a database (e.g. Tasks): adds a time blocks property, and a
   * color property to the database it relates to (e.g. Projects), giving each page a color.
   */
  setupCalendar(dbId: string, actor: Actor): Promise<CalendarSetup> {
    return this.run(actor, async () => {
      const db = this.requireDb(dbId);
      if (!this.blocksKey(db)) {
        const key = "timeBlocks" in db.schema.properties ? "scheduledBlocks" : "timeBlocks";
        db.schema = { ...db.schema, properties: { ...db.schema.properties, [key]: { name: "Time blocks", type: "time_blocks" } } };
        await this.writeSchema(db);
      }
      const rel = Object.values(db.schema.properties).find((d) => d.type === "relation" && d.database && d.database !== dbId);
      // A Parent that links anywhere: color the Projects database (or the first other one).
      const targetId = rel?.database === ANY_DATABASE ? (this.dbs.has("projects") ? "projects" : [...this.dbs.keys()].find((k) => k !== dbId)) : rel?.database;
      const target = targetId ? this.dbs.get(targetId) : undefined;
      if (target && !this.colorKey(target)) {
        const key = "color" in target.schema.properties ? "calendarColor" : "color";
        target.schema = { ...target.schema, properties: { ...target.schema.properties, [key]: { name: "Color", type: "color" } } };
        await this.writeSchema(target);
        const pages = [...this.pages.values()].filter((p) => p.database === target.id).sort((a, b) => a.created.localeCompare(b.created));
        pages.forEach((p, i) => (p.data[key] = COLOR_CYCLE[i % COLOR_CYCLE.length]));
        for (const p of pages) await this.writePage(p);
      }
      this.changed({ kind: "database", database: dbId, actor }, `Set up the calendar for ${db.schema.name}`);
      return this.calendarSetup();
    });
  }

  // ---------------------------------------------------------------- reviewing Claude's changes
  //
  // Claude's changes are written straight away (it often builds on them in its next
  // step) and each one is its own git commit. They wait here until you keep them, or
  // undo them: undoing takes back that one change and keeps anything edited since.

  private async loadReview(): Promise<void> {
    if (!this.git.enabled) return;
    try {
      const raw = JSON.parse(await readFile(this.git.gitFile(REVIEW_FILE), "utf8")) as { pending?: ReviewEntry[] };
      this.reviewEntries = Array.isArray(raw.pending) ? raw.pending : [];
    } catch {
      this.reviewEntries = [];
    }
  }

  private saveReview(): Promise<unknown> {
    const text = JSON.stringify({ pending: this.reviewEntries }, null, 2);
    this.reviewSave = this.reviewSave
      .then(() => writeFile(this.git.gitFile(REVIEW_FILE), text))
      .catch((e) => console.warn(`[acta] couldn't save the review list: ${(e as Error).message}`));
    return this.reviewSave;
  }

  /** After each commit: queue Claude's for review. */
  private async recordReview(info: CommitInfo): Promise<void> {
    if (info.actor !== "claude") return;
    const files = (await this.git.commitFiles(info.hash)).filter((f) => !isHiddenPath(f.path));
    if (!files.length) return;
    const pages: ReviewEntry["pages"] = [];
    const databases = new Set<string>();
    for (const f of files) {
      if (isSchemaPath(f.path)) {
        databases.add(dirOf(f.path));
        continue;
      }
      if (!f.path.endsWith(".md")) continue;
      const text = f.status === "deleted" ? await this.git.fileAt(`${info.hash}^`, f.path) : await this.git.fileAt(info.hash, f.path);
      const id = text === null ? undefined : parseMarkdown(text).data.id;
      if (typeof id !== "string" || pages.some((p) => p.id === id)) continue;
      const database = dirOf(f.path);
      pages.push({ id, database, title: basename(f.path, ".md"), ...(f.status === "added" ? { created: true } : {}) });
      if (this.dbs.has(database)) databases.add(database);
    }
    const message = info.messages.length === 1 ? info.messages[0] : `${info.messages[0]} (+${info.messages.length - 1} more)`;
    this.reviewEntries.push({ id: info.hash, message, at: info.at, pages, databases: [...databases] });
    if (this.reviewEntries.length > REVIEW_LIMIT) this.reviewEntries = this.reviewEntries.slice(-REVIEW_LIMIT);
    await this.saveReview();
    this.emit("change", { kind: "review", actor: "claude" } satisfies ChangeEvent);
  }

  /** Which pages have changes waiting for review, for markers in lists and the calendar. */
  reviewSummary(): ReviewSummary {
    const pages: ReviewSummary["pages"] = {};
    const databases = new Set<string>();
    for (const e of this.reviewEntries) {
      for (const p of e.pages) {
        if (!this.pages.has(p.id)) continue;
        if (p.created) pages[p.id] = "created";
        else pages[p.id] ??= "edited";
      }
      for (const d of e.databases) databases.add(d);
    }
    return { count: this.reviewEntries.length, pages, databases: [...databases] };
  }

  /** Claude's changes waiting for review, newest first, with readable diffs. Optionally only those touching a page. */
  async reviewChanges(opts: { page?: string } = {}): Promise<ReviewChange[]> {
    const entries = [...this.reviewEntries].reverse().filter((e) => !opts.page || e.pages.some((p) => p.id === opts.page));
    const out: ReviewChange[] = [];
    for (const e of entries) {
      let files = this.reviewFiles.get(e.id);
      if (!files) {
        files = await this.commitDiff(e.id);
        this.reviewFiles.set(e.id, files);
      }
      out.push({
        id: e.id,
        message: e.message,
        at: e.at,
        pages: e.pages.map((p) => {
          const now = this.pages.get(p.id);
          return now ? { ...this.ref(now), ...(p.created ? { created: true } : {}) } : { ...p, id: "" };
        }),
        databases: e.databases,
        files: files.map((f) => {
          const now = f.page && this.pages.get(f.page.id);
          return f.page ? { ...f, page: now ? this.ref(now) : { ...f.page, id: "" } } : f;
        }),
      });
    }
    return out;
  }

  /** A commit's changes as readable diffs. */
  private async commitDiff(hash: string): Promise<ReviewFile[]> {
    const out: ReviewFile[] = [];
    for (const f of await this.git.commitFiles(hash)) {
      if (isHiddenPath(f.path)) continue;
      const before = f.status === "added" ? null : await this.git.fileAt(`${hash}^`, f.oldPath ?? f.path);
      const after = f.status === "deleted" ? null : await this.git.fileAt(hash, f.path);
      const database = dirOf(f.path);
      const base: ReviewFile = { path: f.path, oldPath: f.oldPath, status: f.status, kind: "file", properties: [], body: [], schema: [] };
      if (isSchemaPath(f.path)) {
        out.push({ ...base, kind: "schema", database, schema: diffSchema(before, after) });
      } else if (f.path.endsWith(".md")) {
        const db = this.dbs.get(database);
        const { properties, body } = diffPage(before, after, db?.schema.properties);
        const id = parseMarkdown(after ?? before ?? "").data.id;
        out.push({
          ...base,
          kind: db ? "page" : "file",
          database: db ? database : undefined,
          page: db && typeof id === "string" ? { id, database, title: basename(f.path, ".md") } : undefined,
          rename: f.oldPath ? { before: basename(f.oldPath, ".md"), after: basename(f.path, ".md") } : undefined,
          properties,
          body,
          ...(body.length ? { bodyBefore: before === null ? "" : parseMarkdown(before).body, bodyAfter: after === null ? "" : parseMarkdown(after).body } : {}),
        });
      } else {
        out.push({ ...base, body: lineDiff(before ?? "", after ?? "") });
      }
    }
    return out;
  }

  /** Keep a change (or "all"): it stays as it is and leaves the review list. */
  async keepChange(id: string): Promise<ReviewSummary> {
    const before = this.reviewEntries.length;
    this.reviewEntries = id === "all" ? [] : this.reviewEntries.filter((e) => e.id !== id);
    if (this.reviewEntries.length === before && id !== "all") throw new ActaError("That change isn't waiting for review.", 404);
    await this.saveReview();
    this.emit("change", { kind: "review", actor: "user" } satisfies ChangeEvent);
    return this.reviewSummary();
  }

  /**
   * Undo one of Claude's changes. Edits made after it are kept: properties go back
   * only where they still hold Claude's value, and text is merged. If something
   * changed since in a way that clashes, nothing is touched and the error says what.
   */
  undoChange(id: string): Promise<ReviewSummary> {
    return this.run("user", async () => {
      const entry = this.reviewEntries.find((e) => e.id === id);
      if (!entry) throw new ActaError("That change isn't waiting for review.", 404);
      await this.git.flush(); // your earlier batched edits go in their own commit, before the undo
      await this.revertCommit(entry.id);
      this.reviewEntries = this.reviewEntries.filter((e) => e !== entry);
      await this.saveReview();
      this.changed({ kind: "vault", actor: "user" }, `Undo Claude's change: ${entry.message}`);
      void this.git.flush(); // its own commit, not part of a later batch
      return this.reviewSummary();
    });
  }

  /** Undo every change waiting for review, newest first. Ones that clash with later edits stay listed. */
  async undoAll(): Promise<{ undone: number; failed: { id: string; message: string; error: string }[]; summary: ReviewSummary }> {
    let undone = 0;
    const failed: { id: string; message: string; error: string }[] = [];
    for (const e of [...this.reviewEntries].reverse()) {
      try {
        await this.undoChange(e.id);
        undone++;
      } catch (err) {
        failed.push({ id: e.id, message: e.message, error: (err as Error).message });
      }
    }
    return { undone, failed, summary: this.reviewSummary() };
  }

  private async revertCommit(hash: string): Promise<void> {
    type Step = { kind: "write"; path: string; text: string } | { kind: "remove"; path: string } | { kind: "trash"; path: string };
    const steps: Step[] = [];
    const conflicts: string[] = [];
    const read = async (rel: string) => {
      try {
        return await readFile(join(this.root, rel), "utf8");
      } catch {
        return null;
      }
    };
    const label = (rel: string) =>
      isSchemaPath(rel) ? `the ${this.dbs.get(dirOf(rel))?.schema.name ?? dirOf(rel)} database settings` : `"${basename(rel, ".md")}"`;
    const merge3 = (c: string, b: string, o: string) => this.git.merge3(c, b, o);

    for (const f of await this.git.commitFiles(hash)) {
      if (isHiddenPath(f.path)) continue;
      const beforePath = f.oldPath ?? f.path;
      const before = f.status === "added" ? null : await this.git.fileAt(`${hash}^`, beforePath);
      const after = f.status === "deleted" ? null : await this.git.fileAt(hash, f.path);
      const isPage = f.path.endsWith(".md");
      if (after === null) {
        // Claude deleted it: bring it back.
        const current = await read(beforePath);
        if (current === null && before !== null) steps.push({ kind: "write", path: beforePath, text: before });
        else if (current !== before) conflicts.push(`${label(beforePath)} exists again`);
        continue;
      }
      const current = await read(f.path);
      if (before === null) {
        // Claude created it: pages go to the trash (recoverable), other files are removed.
        if (current === null) continue;
        if (isPage) steps.push({ kind: "trash", path: f.path });
        else if (current !== after) conflicts.push(`${label(f.path)} changed since`);
        else if (isSchemaPath(f.path) && (await readdir(join(this.root, dirOf(f.path)))).some((n) => n.endsWith(".md"))) {
          conflicts.push(`the ${this.dbs.get(dirOf(f.path))?.schema.name ?? dirOf(f.path)} database has pages now`);
        } else steps.push({ kind: "remove", path: f.path });
        continue;
      }
      if (current === null) {
        conflicts.push(`${label(f.path)} was deleted since`);
        continue;
      }
      let text: string;
      if (current === after) text = before;
      else if (isPage) {
        const r = await revertPage(current, after, before, merge3);
        if ("conflicts" in r) {
          conflicts.push(`${label(f.path)}: ${r.conflicts.join(", ")} changed again since`);
          continue;
        }
        text = pageText({ ...r.data, dateModified: now() }, r.body);
      } else {
        const m = await this.git.merge3(current, after, before);
        if (m.conflict) {
          conflicts.push(`${label(f.path)} changed again since`);
          continue;
        }
        text = m.text;
      }
      if (beforePath !== f.path) {
        // Renamed: move it back, unless the old name is taken now.
        if (beforePath.toLowerCase() !== f.path.toLowerCase() && existsSync(join(this.root, beforePath))) {
          conflicts.push(`there's another "${basename(beforePath, ".md")}" now`);
          continue;
        }
        steps.push({ kind: "remove", path: f.path }, { kind: "write", path: beforePath, text });
      } else steps.push({ kind: "write", path: f.path, text });
    }
    if (conflicts.length) throw new ActaError(`Can't undo this change: ${conflicts.join("; ")}. Change it by hand instead.`, 409);

    const forget = (abs: string) => {
      for (const p of this.pages.values()) if (p.file === abs) this.pages.delete(p.id);
    };
    for (const step of steps) {
      const abs = join(this.root, ...step.path.split("/"));
      if (step.kind === "remove") {
        this.expectedRemovals.add(abs);
        this.touched.add(step.path);
        await unlink(abs);
        forget(abs);
        if (isSchemaPath(step.path)) await rmdir(dirname(abs)).catch(() => undefined); // only if empty
      } else if (step.kind === "trash") {
        const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
        const to = join(this.root, ".trash", dirOf(step.path), `${basename(step.path, ".md")} (${stamp}).md`);
        await this.moveFile(abs, to);
        this.recentWrites.delete(to);
        forget(abs);
      }
    }
    for (const step of steps) if (step.kind === "write") await this.writeText(join(this.root, ...step.path.split("/")), step.text);

    // Read back what changed, as if edited outside the app.
    const schemaDirs = new Set(steps.filter((s) => isSchemaPath(s.path)).map((s) => dirOf(s.path)));
    for (const dir of schemaDirs) {
      const abs = join(this.root, ...dir.split("/"));
      if (existsSync(join(abs, SCHEMA_FILE))) await this.loadDatabase(abs);
      else {
        this.dbs.delete(dir);
        for (const p of [...this.pages.values()]) if (p.database === dir) this.pages.delete(p.id);
      }
    }
    for (const step of steps) {
      if (step.kind !== "write" || !step.path.endsWith(".md")) continue;
      const db = this.dbs.get(dirOf(step.path));
      if (db && !schemaDirs.has(db.id)) await this.loadPage(db.id, join(this.root, ...step.path.split("/")));
    }
  }

  history(limit?: number) {
    return this.git.log(limit);
  }
}

/** A page file's text: id and icon first, dates last. */
function pageText(data: Record<string, unknown>, body: string): string {
  const { id, icon, dateCreated, dateModified, ...rest } = data;
  const ordered: Record<string, unknown> = { id, ...(icon ? { icon } : {}), ...rest };
  if (dateCreated) ordered.dateCreated = dateCreated;
  if (dateModified) ordered.dateModified = dateModified;
  return serializeMarkdown(ordered, body);
}

/** Occurrences of a block in [from, to); repeating blocks never look more than ~400 days ahead. */
function occurrencesOf(b: TimeBlock, from: string, to: string) {
  const cap = fromDate(new Date(Date.now() + 400 * 86_400_000));
  try {
    return expand(b, from, b.repeat && to > cap ? cap : to);
  } catch {
    return []; // a hand-edited rule Acta doesn't understand: show nothing rather than fail
  }
}

/** A relation's search scope: undefined means every database. */
function scope(database?: string): string | undefined {
  return database === ANY_DATABASE ? undefined : database;
}

/** Calendar colors in the order new projects get them (gray is the "no color" color). */
const COLOR_CYCLE: Color[] = ["blue", "green", "orange", "purple", "pink", "yellow", "red", "brown"];

function minutesBetween(a: string, b: string): number {
  return Math.max(0, Math.round((new Date(b).getTime() - new Date(a).getTime()) / 60_000));
}

function describeRange(b: TimeBlock): string {
  const [d1, t1] = b.start.split("T");
  const [d2, t2] = b.end.split("T");
  return d1 === d2 ? `on ${d1} ${t1}–${t2}` : `from ${d1} ${t1} to ${d2} ${t2}`;
}

function renameInView(v: ViewDef, from: string, to: string): ViewDef {
  if (from === to) return v;
  const r = (k: string) => (k === from ? to : k);
  return {
    ...v,
    groupBy: v.groupBy ? r(v.groupBy) : undefined,
    columns: v.columns?.map(r),
    filter: v.filter?.map((f) => ({ ...f, property: r(f.property) })),
    sort: v.sort?.map((s) => ({ ...s, property: r(s.property) })),
  };
}
