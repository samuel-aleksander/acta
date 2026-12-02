import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { ActaError } from "../core/schema.ts";
import { COLORS, PROPERTY_TYPES, type Page, type PageSummary, type PropertyDef, type ViewDef } from "../core/types.ts";
import type { Vault } from "../core/vault.ts";

const INSTRUCTIONS = `Acta is the user's personal workspace (a Notion-like app on markdown files).
- Databases (e.g. "projects", "tasks") hold pages. Each page has typed properties and a markdown body.
- Call list_databases first to learn database ids, property keys, types and select options.
- Property values: select/status take an option value or label (new values become new options);
  multi_select takes a list; date is "YYYY-MM-DD" or "YYYY-MM-DDTHH:mm"; relation takes a list of
  page titles or ids from the target database.
- Pages can be referenced by id or by exact title.
- Deleting a page moves it to the vault's trash. Every change is committed to git as "Claude".
- Changes that rewrite many pages (changing a property's type or key, removing a property) first
  return a dry run; repeat the call with confirm: true after the user agrees.`;

const option = z
  .union([z.string(), z.object({ value: z.string(), label: z.string().optional(), color: z.enum(COLORS).optional() })])
  .transform((o) => (typeof o === "string" ? { value: o } : o));
const propertyDef = z.object({
  name: z.string().optional().describe("Display name"),
  type: z.enum(PROPERTY_TYPES),
  options: z.array(option).optional().describe("select / multi_select / status options, in order"),
  database: z.string().optional().describe("relation: target database id"),
  reverse: z.string().optional().describe("relation: name of the reverse property shown on the target database"),
  unit: z.string().optional().describe("number: unit, e.g. min"),
});
const filter = z.object({
  property: z.string().describe('Property key or "title"'),
  op: z.enum(["is", "is_not", "contains", "not_contains", "is_empty", "is_not_empty", "before", "after", "gt", "lt"]),
  value: z.union([z.string(), z.number(), z.boolean()]).optional(),
});
const sort = z.object({ property: z.string(), direction: z.enum(["asc", "desc"]) });
const view = z.object({
  name: z.string(),
  type: z.enum(["table", "board"]),
  groupBy: z.string().optional().describe("board: select/status property key"),
  columns: z.array(z.string()).optional(),
  filter: z.array(filter).optional(),
  sort: z.array(sort).optional(),
});
const pageRef = z.string().describe("Page id or exact title");

function ok(value: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }] };
}

function fail(e: unknown) {
  return { content: [{ type: "text" as const, text: `Error: ${(e as Error).message}` }], isError: true };
}

/** Wrap a handler so Acta errors come back as readable tool errors. */
function tool<A>(fn: (args: A) => unknown) {
  return async (args: A) => {
    try {
      return ok(await fn(args));
    } catch (e) {
      if (!(e instanceof ActaError)) console.error(e);
      return fail(e);
    }
  };
}

function describeDatabase(vault: Vault, id: string) {
  const db = vault.getDatabase(id);
  return {
    id: db.id,
    name: db.schema.name,
    icon: db.schema.icon,
    pageCount: db.pageCount,
    properties: Object.fromEntries(
      Object.entries(db.schema.properties).map(([key, d]) => [
        key,
        {
          name: d.name ?? key,
          type: d.type,
          ...(d.options ? { options: d.options.map((o) => (o.label ? `${o.value} (${o.label})` : o.value)) } : {}),
          ...(d.database ? { database: d.database } : {}),
          ...(d.unit ? { unit: d.unit } : {}),
        },
      ]),
    ),
    computed: db.reverse.map((r) => ({ name: r.name, from: `${r.sourceDatabase}.${r.sourceProperty}` })),
    views: db.schema.views,
    template: db.schema.template,
  };
}

function describePage(vault: Vault, p: PageSummary | Page, includeBody: boolean) {
  const db = vault.getDatabase(p.database);
  const props: Record<string, unknown> = {};
  for (const [key] of Object.entries(db.schema.properties)) {
    if (p.relations[key]) props[key] = p.relations[key].map((r) => r.title);
    else if (p.properties[key] !== undefined) props[key] = p.properties[key];
  }
  for (const r of db.reverse) if (p.backlinks[r.key]?.length) props[r.name] = p.backlinks[r.key].map((b) => b.title);
  return {
    id: p.id,
    title: p.title,
    database: p.database,
    ...(p.icon ? { icon: p.icon } : {}),
    properties: props,
    created: p.created,
    updated: p.updated,
    ...(includeBody && "body" in p ? { body: p.body } : {}),
  };
}

function countPagesWith(vault: Vault, dbId: string, key: string): number {
  return vault.queryPages(dbId).pages.filter((p) => p.properties[key] !== undefined).length;
}

export function createMcpServer(vault: Vault): McpServer {
  const server = new McpServer({ name: "acta", version: "0.1.0" }, { instructions: INSTRUCTIONS });

  server.registerTool(
    "list_databases",
    { title: "List databases", description: "List all databases with their properties, options and views.", inputSchema: {} },
    tool(() => vault.listDatabases().map((d) => describeDatabase(vault, d.id))),
  );

  server.registerTool(
    "create_database",
    {
      title: "Create database",
      description:
        "Create a new database (a folder of pages). Property keys become frontmatter keys, so use short camelCase keys and put the human name in `name`.",
      inputSchema: {
        name: z.string(),
        icon: z.string().optional().describe("An emoji"),
        properties: z.record(z.string(), propertyDef).optional(),
        views: z.array(view).optional().describe("Defaults to one table view"),
        template: z.string().optional().describe("Markdown body for new pages"),
      },
    },
    tool(async (a: { name: string; icon?: string; properties?: Record<string, PropertyDef>; views?: ViewDef[]; template?: string }) => {
      const db = await vault.createDatabase(a, "claude");
      return describeDatabase(vault, db.id);
    }),
  );

  server.registerTool(
    "update_database",
    {
      title: "Update database",
      description: "Rename a database or change its icon or new-page template.",
      inputSchema: { database: z.string(), name: z.string().optional(), icon: z.string().optional(), template: z.string().optional() },
    },
    tool(async (a: { database: string; name?: string; icon?: string; template?: string }) => {
      await vault.updateDatabase(a.database, a, "claude");
      return describeDatabase(vault, a.database);
    }),
  );

  server.registerTool(
    "add_property",
    {
      title: "Add property",
      description: "Add a property (column) to a database. Existing pages simply have it empty.",
      inputSchema: {
        database: z.string(),
        name: z.string(),
        type: z.enum(PROPERTY_TYPES),
        key: z.string().optional().describe("Frontmatter key; derived from name if omitted"),
        options: z.array(option).optional(),
        relation_database: z.string().optional().describe("relation: target database id"),
        reverse: z.string().optional().describe("relation: name of the reverse property on the target"),
        unit: z.string().optional(),
      },
    },
    tool(async (a: { database: string; name: string; type: PropertyDef["type"]; key?: string; options?: PropertyDef["options"]; relation_database?: string; reverse?: string; unit?: string }) => {
      const r = await vault.addProperty(
        a.database,
        { name: a.name, type: a.type, key: a.key, options: a.options, database: a.relation_database, reverse: a.reverse, unit: a.unit },
        "claude",
      );
      return { added: r.key, database: describeDatabase(vault, a.database) };
    }),
  );

  server.registerTool(
    "update_property",
    {
      title: "Update property",
      description:
        "Rename a property, change its options, or change its type/key. Type and key changes rewrite pages and need confirm: true (the first call returns a dry run).",
      inputSchema: {
        database: z.string(),
        property: z.string().describe("Current property key"),
        name: z.string().optional(),
        new_key: z.string().optional(),
        type: z.enum(PROPERTY_TYPES).optional(),
        options: z.array(option).optional().describe("Replaces the full option list"),
        relation_database: z.string().optional(),
        reverse: z.string().optional(),
        unit: z.string().optional(),
        confirm: z.boolean().optional(),
      },
    },
    tool(async (a: { database: string; property: string; name?: string; new_key?: string; type?: PropertyDef["type"]; options?: PropertyDef["options"]; relation_database?: string; reverse?: string; unit?: string; confirm?: boolean }) => {
      const current = vault.getDatabase(a.database).schema.properties[a.property];
      if (!current) throw new ActaError(`Property "${a.property}" not found in ${a.database}.`);
      const rewrites = (a.type && a.type !== current.type) || (a.new_key && a.new_key !== a.property);
      const affected = rewrites ? countPagesWith(vault, a.database, a.property) : 0;
      if (affected > 0 && !a.confirm) {
        return {
          dryRun: true,
          message: `This rewrites ${affected} page(s) in ${a.database}${a.type ? ` (converting values ${current.type} -> ${a.type}; values that can't convert are dropped)` : ""}. Ask the user, then repeat with confirm: true.`,
        };
      }
      const patch: Partial<PropertyDef> & { key?: string } = {};
      if (a.name !== undefined) patch.name = a.name;
      if (a.new_key) patch.key = a.new_key;
      if (a.type) patch.type = a.type;
      if (a.options) patch.options = a.options as PropertyDef["options"];
      if (a.relation_database) patch.database = a.relation_database;
      if (a.reverse !== undefined) patch.reverse = a.reverse;
      if (a.unit !== undefined) patch.unit = a.unit;
      const r = await vault.updateProperty(a.database, a.property, patch, "claude");
      return { property: r.key, pagesChanged: r.pagesChanged, database: describeDatabase(vault, a.database) };
    }),
  );

  server.registerTool(
    "remove_property",
    {
      title: "Remove property",
      description: "Remove a property and its values from every page. Needs confirm: true (the first call returns a dry run).",
      inputSchema: { database: z.string(), property: z.string(), confirm: z.boolean().optional() },
    },
    tool(async (a: { database: string; property: string; confirm?: boolean }) => {
      if (!a.confirm) {
        const n = countPagesWith(vault, a.database, a.property);
        return { dryRun: true, message: `This removes "${a.property}" from the schema and its values from ${n} page(s). Ask the user, then repeat with confirm: true.` };
      }
      const r = await vault.removeProperty(a.database, a.property, "claude");
      return { removed: a.property, pagesChanged: r.pagesChanged };
    }),
  );

  server.registerTool(
    "set_views",
    {
      title: "Set views",
      description: "Replace a database's saved views (table or board, with filters, sorts and columns).",
      inputSchema: { database: z.string(), views: z.array(view) },
    },
    tool(async (a: { database: string; views: ViewDef[] }) => (await vault.setViews(a.database, a.views, "claude")).schema.views),
  );

  server.registerTool(
    "query_pages",
    {
      title: "Query pages",
      description: "List pages in a database, optionally through a saved view and/or extra filters and sorts.",
      inputSchema: {
        database: z.string(),
        view: z.string().optional().describe("Saved view name"),
        filter: z.array(filter).optional(),
        sort: z.array(sort).optional(),
        limit: z.number().int().positive().max(500).optional().describe("Default 50"),
        include_body: z.boolean().optional(),
      },
    },
    tool((a: { database: string; view?: string; filter?: z.infer<typeof filter>[]; sort?: z.infer<typeof sort>[]; limit?: number; include_body?: boolean }) => {
      const r = vault.queryPages(a.database, { view: a.view, filter: a.filter, sort: a.sort, limit: a.limit ?? 50 });
      return {
        total: r.total,
        pages: r.pages.map((p) => describePage(vault, a.include_body ? vault.getPage(p.id) : p, !!a.include_body)),
      };
    }),
  );

  server.registerTool(
    "get_page",
    {
      title: "Get page",
      description: "Read one page: properties, related pages and the markdown body.",
      inputSchema: { page: pageRef, database: z.string().optional() },
    },
    tool((a: { page: string; database?: string }) => describePage(vault, vault.resolvePage(a.page, a.database), true)),
  );

  server.registerTool(
    "create_page",
    {
      title: "Create page",
      description: "Create a page (row) in a database.",
      inputSchema: {
        database: z.string(),
        title: z.string(),
        properties: z.record(z.string(), z.unknown()).optional().describe("Property key (or name) -> value"),
        body: z.string().optional().describe("Markdown content; defaults to the database template"),
        icon: z.string().optional(),
      },
    },
    tool(async (a: { database: string; title: string; properties?: Record<string, unknown>; body?: string; icon?: string }) => {
      const p = await vault.createPage(a.database, a, "claude");
      return describePage(vault, p, true);
    }),
  );

  server.registerTool(
    "update_page",
    {
      title: "Update page",
      description: "Change a page's title (links to it are updated everywhere), properties, icon or body. Set a property to null to clear it.",
      inputSchema: {
        page: pageRef,
        database: z.string().optional(),
        title: z.string().optional(),
        properties: z.record(z.string(), z.unknown()).optional(),
        body: z.string().optional().describe("Replaces the whole body"),
        append_body: z.string().optional().describe("Appended to the end of the body"),
        icon: z.string().optional(),
      },
    },
    tool(async (a: { page: string; database?: string; title?: string; properties?: Record<string, unknown>; body?: string; append_body?: string; icon?: string }) => {
      const page = vault.resolvePage(a.page, a.database);
      let body = a.body;
      if (a.append_body) body = `${(body ?? page.body).replace(/\s*$/, "")}\n\n${a.append_body}\n`;
      const p = await vault.updatePage(page.id, { title: a.title, properties: a.properties, body, icon: a.icon }, "claude");
      return describePage(vault, p, true);
    }),
  );

  server.registerTool(
    "delete_page",
    {
      title: "Delete page",
      description: "Move a page to the vault's trash folder (recoverable).",
      inputSchema: { page: pageRef, database: z.string().optional() },
    },
    tool(async (a: { page: string; database?: string }) => {
      const page = vault.resolvePage(a.page, a.database);
      const r = await vault.deletePage(page.id, "claude");
      return { deleted: page.title, ...r };
    }),
  );

  server.registerTool(
    "search_pages",
    {
      title: "Search pages",
      description: "Find pages by title across all databases (or one).",
      inputSchema: { query: z.string(), database: z.string().optional() },
    },
    tool((a: { query: string; database?: string }) => vault.search(a.query, a.database)),
  );

  server.registerTool(
    "recent_changes",
    {
      title: "Recent changes",
      description: "The vault's recent change history (who changed what, from git).",
      inputSchema: { limit: z.number().int().positive().max(200).optional() },
    },
    tool((a: { limit?: number }) => vault.history(a.limit ?? 20)),
  );

  return server;
}
