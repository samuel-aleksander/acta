import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { ActaError } from "../core/schema.ts";
import { COLORS, PROPERTY_TYPES, type Page, type PageSummary, type PropertyDef, type ViewDef } from "../core/types.ts";
import type { Vault } from "../core/vault.ts";
import type { GoogleSync } from "./google/sync.ts";
import { describeRule } from "../core/recurrence.ts";

const INSTRUCTIONS = `Acta is the user's personal workspace (a Notion-like app on markdown files).
- Databases (e.g. "projects", "tasks") hold pages. Each page has typed properties and a markdown body.
- Call list_databases first to learn database ids, property keys, types and select options.
- Property values: select/status take an option value or label (new values become new options);
  multi_select takes a list; date is "YYYY-MM-DD" or "YYYY-MM-DDTHH:mm"; relation takes a list of
  page titles or ids from the target database.
- Pages can be referenced by id or by exact title.
- A whole database can be "part of" a project (database setting part_of): its pages inherit that project.
- Layers: a page's Parent (a relation, often to "any database") can point to a project or to a page in a
  middle layer, e.g. Projects → Applications (companies) → Tasks. To add a layer, create a database with a
  relation "parent" to the layer above, and set tasks' Parent to its pages. Colors and project filters follow
  the chain up to the first page with a color (the project).
- Repeating blocks: schedule_task with repeat ("weekly", RRULE…). Each occurrence has a date; move or remove
  one date with occurrence + scope "this", or all of them with scope "all".
- Calendar: tasks are scheduled as time blocks (local times "YYYY-MM-DDTHH:mm") stored on the task.
  Events take the color of the task's project. Use get_calendar before scheduling to avoid overlaps.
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
    partOf: db.partOfPage?.title,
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

export function createMcpServer(vault: Vault, google?: GoogleSync): McpServer {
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
        part_of: z.string().optional().describe("Title of the project (or page) this whole database is part of, e.g. a companies layer under 'Job search'"),
      },
    },
    tool(async (a: { name: string; icon?: string; properties?: Record<string, PropertyDef>; views?: ViewDef[]; template?: string; part_of?: string }) => {
      const db = await vault.createDatabase({ ...a, partOf: a.part_of }, "claude");
      return describeDatabase(vault, db.id);
    }),
  );

  server.registerTool(
    "update_database",
    {
      title: "Update database",
      description: "Rename a database, change its icon or new-page template, or set the project (page) the whole database is part of.",
      inputSchema: {
        database: z.string(),
        name: z.string().optional(),
        icon: z.string().optional(),
        template: z.string().optional(),
        part_of: z.string().optional().describe('Page title the whole database belongs under ("" to clear)'),
      },
    },
    tool(async (a: { database: string; name?: string; icon?: string; template?: string; part_of?: string }) => {
      await vault.updateDatabase(a.database, { name: a.name, icon: a.icon, template: a.template, partOf: a.part_of === undefined ? undefined : a.part_of || null }, "claude");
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
      description:
        'Create a page (row) in a database. For a free-standing page (a document not tied to a project or task), use database "pages" (created on first use) and set properties.parent to the title of the page to put it in (any page: another page, a task, a project).',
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


  // ---------------------------------------------------------------- calendar

  const dayStart = (s: string) => (s.length === 10 ? `${s}T00:00` : s);
  const dayEnd = (s: string) => (s.length === 10 ? `${s}T23:59` : s);
  const addMinutes = (start: string, minutes: number) => {
    const d = new Date(start);
    d.setMinutes(d.getMinutes() + minutes);
    const pad = (n: number) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
  };
  // A project, or any page in a layer under one (e.g. a company).
  const resolveGroup = (project?: string) => {
    if (!project) return undefined;
    const g = vault.calendarSetup().groups.find((x) => x.id === project || x.title.toLowerCase() === project.toLowerCase());
    return g ? g.id : vault.resolvePage(project).id;
  };
  // "Job Applications › Acme": from the project down to the direct parent.
  const under = (x: { group?: { title: string }; path: { title: string }[] }) => [x.group?.title, ...x.path.map((p) => p.title)].filter(Boolean).join(" › ") || undefined;
  const when = z.string().describe('Local time "YYYY-MM-DDTHH:mm"');

  server.registerTool(
    "get_calendar",
    {
      title: "Get calendar",
      description: "Time blocks between two dates (inclusive), optionally for one project.",
      inputSchema: {
        from: z.string().describe('"YYYY-MM-DD" or "YYYY-MM-DDTHH:mm"'),
        to: z.string().describe('"YYYY-MM-DD" (whole day) or "YYYY-MM-DDTHH:mm"'),
        project: z.string().optional().describe("Project (or a layer page under one, e.g. a company): title or id"),
      },
    },
    tool((a: { from: string; to: string; project?: string }) =>
      vault.calendarEvents({ from: dayStart(a.from), to: dayEnd(a.to), group: resolveGroup(a.project) }).map((e) => ({
        task: e.title,
        pageId: e.pageId,
        blockId: e.block.id,
        ...(e.occurrence ? { occurrence: e.occurrence, repeats: describeRule(e.block.repeat!, e.block.start), movedOnItsOwn: e.changed ?? false } : {}),
        start: e.block.start,
        end: e.block.end,
        project: e.group?.title,
        under: under(e),
        color: e.color,
        done: e.done,
      })),
    ),
  );

  server.registerTool(
    "get_backlog",
    {
      title: "Get backlog",
      description: "Open tasks that can be scheduled, with due dates, estimates and how many minutes are already blocked ahead.",
      inputSchema: { project: z.string().optional() },
    },
    tool((a: { project?: string }) =>
      vault.backlog({ group: resolveGroup(a.project) }).map((b) => ({
        task: b.title,
        pageId: b.id,
        project: b.group?.title,
        under: under(b),
        due: b.due,
        estimateMinutes: b.estimateMinutes,
        scheduledMinutes: b.scheduledMinutes,
      })),
    ),
  );

  server.registerTool(
    "schedule_task",
    {
      title: "Schedule task",
      description:
        "Put a task on the calendar as a time block. Give end, or duration_minutes (defaults to the task's estimate, else 60). Optional repeat makes it recurring.",
      inputSchema: {
        page: pageRef,
        database: z.string().optional(),
        start: when,
        end: when.optional(),
        duration_minutes: z.number().int().positive().max(24 * 60).optional(),
        repeat: z
          .string()
          .optional()
          .describe('"daily", "weekdays", "weekly", "biweekly", "monthly", or an RRULE like "FREQ=WEEKLY;BYDAY=MO,WE;UNTIL=20270301"'),
      },
    },
    tool(async (a: { page: string; database?: string; start: string; end?: string; duration_minutes?: number; repeat?: string }) => {
      const page = vault.resolvePage(a.page, a.database);
      const estimate = vault.backlog({ includeDone: true }).find((b) => b.id === page.id)?.estimateMinutes;
      const end = a.end ?? addMinutes(a.start, a.duration_minutes ?? estimate ?? 60);
      const r = await vault.scheduleBlock(page.id, { start: a.start, end, repeat: a.repeat }, "claude");
      return {
        scheduled: page.title,
        blockId: r.block.id,
        start: r.block.start,
        end: r.block.end,
        ...(r.block.repeat ? { repeats: describeRule(r.block.repeat, r.block.start) } : {}),
      };
    }),
  );

  server.registerTool(
    "move_time_block",
    {
      title: "Move time block",
      description:
        "Move or resize a time block (keeps its length if only start is given). For a repeating block, give occurrence (its date) and scope: 'this' changes only that date, 'all' moves every occurrence the same way.",
      inputSchema: {
        page: pageRef,
        database: z.string().optional(),
        block_id: z.string(),
        start: when,
        end: when.optional(),
        occurrence: z.string().optional().describe('Repeating blocks: the date of the occurrence to move, "YYYY-MM-DD"'),
        scope: z.enum(["this", "all"]).optional().describe("Repeating blocks: default 'this'"),
      },
    },
    tool(async (a: { page: string; database?: string; block_id: string; start: string; end?: string; occurrence?: string; scope?: "this" | "all" }) => {
      const page = vault.resolvePage(a.page, a.database);
      const current = vault
        .calendarEvents({ from: "0000", to: "9999" })
        .find((e) => e.pageId === page.id && e.block.id === a.block_id && (!a.occurrence || e.occurrence === a.occurrence));
      if (!current) throw new ActaError(`Time block "${a.block_id}"${a.occurrence ? ` on ${a.occurrence}` : ""} not found on "${page.title}".`);
      const length = (new Date(current.block.end).getTime() - new Date(current.block.start).getTime()) / 60_000;
      const time = { start: a.start, end: a.end ?? addMinutes(a.start, length) };
      if (current.occurrence && a.scope === "all") await vault.shiftSeries(page.id, a.block_id, current.occurrence, time, "claude");
      else if (current.occurrence) await vault.moveOccurrence(page.id, a.block_id, current.occurrence, time, "claude");
      else await vault.moveBlock(page.id, a.block_id, time, "claude");
      return { moved: page.title, ...time, ...(current.occurrence ? { occurrence: current.occurrence, scope: a.scope ?? "this" } : {}) };
    }),
  );

  server.registerTool(
    "remove_time_block",
    {
      title: "Remove time block",
      description:
        "Take a time block off the calendar (the task itself stays). For a repeating block, give occurrence and scope: 'this' (that date), 'following' (that date and later) or 'all'.",
      inputSchema: {
        page: pageRef,
        database: z.string().optional(),
        block_id: z.string(),
        occurrence: z.string().optional(),
        scope: z.enum(["this", "following", "all"]).optional(),
      },
    },
    tool(async (a: { page: string; database?: string; block_id: string; occurrence?: string; scope?: "this" | "following" | "all" }) => {
      const page = vault.resolvePage(a.page, a.database);
      if (a.occurrence && (a.scope ?? "this") === "this") await vault.skipOccurrence(page.id, a.block_id, a.occurrence, "claude");
      else if (a.occurrence && a.scope === "following") await vault.endSeries(page.id, a.block_id, a.occurrence, "claude");
      else await vault.removeBlock(page.id, a.block_id, "claude");
      return { removed: a.block_id, from: page.title, ...(a.occurrence ? { occurrence: a.occurrence, scope: a.scope ?? "this" } : {}) };
    }),
  );

  server.registerTool(
    "set_block_repeat",
    {
      title: "Set block repeat",
      description: 'Make a time block repeat, change how it repeats, or stop it ("" or "none").',
      inputSchema: { page: pageRef, database: z.string().optional(), block_id: z.string(), repeat: z.string() },
    },
    tool(async (a: { page: string; database?: string; block_id: string; repeat: string }) => {
      const page = vault.resolvePage(a.page, a.database);
      const off = !a.repeat || a.repeat.toLowerCase() === "none";
      await vault.setRepeat(page.id, a.block_id, off ? null : a.repeat, "claude");
      return { page: page.title, block_id: a.block_id, repeat: off ? "none" : a.repeat };
    }),
  );

  server.registerTool(
    "setup_calendar",
    {
      title: "Set up calendar",
      description: "Enable scheduling for a database (adds a time blocks property, and a color to the database it relates to, e.g. Projects).",
      inputSchema: { database: z.string() },
    },
    tool((a: { database: string }) => vault.setupCalendar(a.database, "claude")),
  );

  server.registerTool(
    "sync_google_calendar",
    {
      title: "Sync Google Calendar",
      description: "Sync time blocks with Google Calendar now and report the status (connected, last sync, errors).",
      inputSchema: {},
    },
    tool(async () => {
      if (!google) throw new ActaError("Google sync isn't available in this server.");
      const s = await google.syncNow();
      if (!s.configured) return { ...s, hint: "The Google OAuth client file is missing. The user sets it up once (see README)." };
      if (!s.connected) return { ...s, hint: "Not connected. The user connects it from Acta's Calendar screen (Connect Google Calendar)." };
      return s;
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
