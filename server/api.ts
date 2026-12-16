import { Router, type NextFunction, type Request, type Response } from "express";
import { ActaError } from "../core/schema.ts";
import type { ChangeEvent } from "../core/types.ts";
import type { Vault } from "../core/vault.ts";

type Handler = (req: Request, res: Response) => unknown;

const wrap =
  (fn: Handler) =>
  async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const out = await fn(req, res);
      if (out !== undefined && !res.headersSent) res.json(out);
    } catch (e) {
      next(e);
    }
  };

/** JSON API used by the web UI. Everything goes through the Vault. */
export function apiRouter(vault: Vault): Router {
  const r = Router();
  const p = (req: Request, name: string) => String(req.params[name]);

  r.get("/databases", wrap(() => vault.listDatabases()));
  r.get("/tree", wrap(() => vault.tree()));
  r.post("/databases", wrap((req) => vault.createDatabase(req.body, "user")));
  r.get("/databases/:db", wrap((req) => vault.getDatabase(p(req, "db"))));
  r.patch("/databases/:db", wrap((req) => vault.updateDatabase(p(req, "db"), req.body, "user")));

  r.post("/databases/:db/properties", wrap((req) => vault.addProperty(p(req, "db"), req.body, "user")));
  r.patch("/databases/:db/properties/:key", wrap((req) => vault.updateProperty(p(req, "db"), p(req, "key"), req.body, "user")));
  r.delete("/databases/:db/properties/:key", wrap((req) => vault.removeProperty(p(req, "db"), p(req, "key"), "user")));
  r.put("/databases/:db/views", wrap((req) => vault.setViews(p(req, "db"), req.body.views ?? [], "user")));

  r.get(
    "/databases/:db/pages",
    wrap((req) => {
      const view = req.query.view;
      return vault.queryPages(p(req, "db"), { view: view === undefined ? undefined : Number(view) });
    }),
  );
  r.post("/databases/:db/pages", wrap((req) => vault.createPage(p(req, "db"), req.body, "user")));

  // Free-standing pages (Notion-style), optionally inside another page.
  r.post("/pages", wrap((req) => vault.createFreePage(req.body ?? {}, "user")));
  // By id, or by title: links in page text ([[Title]]) open as #/page/<Title>.
  r.get("/pages/:id", wrap((req) => vault.resolvePage(p(req, "id"))));
  r.patch("/pages/:id", wrap((req) => vault.updatePage(p(req, "id"), req.body, "user")));
  r.delete("/pages/:id", wrap((req) => vault.deletePage(p(req, "id"), "user")));

  // Calendar: time blocks live in each task's frontmatter.
  const q = (req: Request, name: string) => (req.query[name] ? String(req.query[name]) : undefined);
  r.get("/calendar/setup", wrap(() => vault.calendarSetup()));
  r.post("/calendar/setup", wrap((req) => vault.setupCalendar(String(req.body.database), "user")));
  r.get(
    "/calendar/events",
    wrap((req) => vault.calendarEvents({ from: q(req, "from") ?? "0000", to: q(req, "to") ?? "9999", group: q(req, "group") })),
  );
  r.get("/calendar/backlog", wrap((req) => vault.backlog({ group: q(req, "group") })));
  r.post("/pages/:id/blocks", wrap((req) => vault.scheduleBlock(p(req, "id"), req.body, "user")));
  // Moving: for a repeating block, `occurrence` + scope "this" changes one date, "all" moves the series.
  r.patch(
    "/pages/:id/blocks/:block",
    wrap((req) => {
      const { start, end, occurrence, scope } = req.body ?? {};
      const [id, block] = [p(req, "id"), p(req, "block")];
      if (occurrence && scope === "all") return vault.shiftSeries(id, block, occurrence, { start, end }, "user");
      if (occurrence) return vault.moveOccurrence(id, block, occurrence, { start, end }, "user");
      return vault.moveBlock(id, block, { start, end }, "user");
    }),
  );
  // Removing: scope "this" skips one date, "following" ends the series there, otherwise the whole block.
  r.delete(
    "/pages/:id/blocks/:block",
    wrap((req) => {
      const [id, block] = [p(req, "id"), p(req, "block")];
      const occurrence = q(req, "occurrence");
      const scope = q(req, "scope");
      if (occurrence && scope === "this") return vault.skipOccurrence(id, block, occurrence, "user");
      if (occurrence && scope === "following") return vault.endSeries(id, block, occurrence, "user");
      return vault.removeBlock(id, block, "user");
    }),
  );
  r.put("/pages/:id/blocks/:block/repeat", wrap((req) => vault.setRepeat(p(req, "id"), p(req, "block"), req.body?.repeat || null, "user")));

  r.get("/search", wrap((req) => vault.search(String(req.query.q ?? ""), req.query.db ? String(req.query.db) : undefined)));
  r.get("/history", wrap(() => vault.history(50)));

  // Claude's changes waiting for review: keep them, or undo one (later edits are kept).
  r.get("/review", wrap((req) => vault.reviewChanges({ page: req.query.page ? String(req.query.page) : undefined })));
  r.get("/review/summary", wrap(() => vault.reviewSummary()));
  r.post("/review/keep-all", wrap(() => vault.keepChange("all")));
  r.post("/review/undo-all", wrap(() => vault.undoAll()));
  r.post("/review/:id/keep", wrap((req) => vault.keepChange(p(req, "id"))));
  r.post("/review/:id/undo", wrap((req) => vault.undoChange(p(req, "id"))));

  // Live updates: the UI refreshes when Claude, another app or another tab changes something.
  r.get("/events", (req, res) => {
    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
    });
    res.write(": connected\n\n");
    const send = (ev: ChangeEvent) => res.write(`data: ${JSON.stringify(ev)}\n\n`);
    const ping = setInterval(() => res.write(": ping\n\n"), 25_000);
    vault.on("change", send);
    req.on("close", () => {
      clearInterval(ping);
      vault.off("change", send);
    });
  });

  r.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    const status = err instanceof ActaError ? err.status : 500;
    if (status === 500) console.error(err);
    res.status(status).json({ error: (err as Error).message ?? String(err) });
  });
  return r;
}
