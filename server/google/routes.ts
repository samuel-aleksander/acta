import { Router, type Request, type Response } from "express";
import type { GoogleAuth } from "./auth.ts";
import type { GoogleOverlay } from "./overlay.ts";
import type { GoogleSync } from "./sync.ts";

const LOCAL = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?(\/.*)?$/;

function page(title: string, message: string, back?: string): string {
  const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
  return `<!doctype html><meta charset="utf-8"><title>${esc(title)}</title>
<body style="font:15px/1.5 -apple-system,system-ui,sans-serif;max-width:480px;margin:15vh auto;padding:0 16px;color:#37352f">
<h2>${esc(title)}</h2><p>${esc(message)}</p>${back ? `<p><a href="${esc(back)}">Back to Acta</a></p>` : ""}</body>`;
}

/** /api/google: connect, status, sync now, disconnect, and your other calendars (read-only). */
export function googleRouter(auth: GoogleAuth, sync: GoogleSync, overlay: GoogleOverlay, port: number): Router {
  const r = Router();
  const redirect = `http://127.0.0.1:${port}/api/google/callback`;
  let returnTo = "http://localhost:5173/#/calendar";

  r.get("/status", async (_req, res) => {
    res.json(await sync.status());
  });

  r.post("/connect", async (req: Request, res: Response) => {
    try {
      const back = typeof req.body?.returnTo === "string" ? req.body.returnTo : "";
      if (LOCAL.test(back)) returnTo = back;
      res.json({ url: await auth.authUrl(redirect) });
    } catch (e) {
      res.status(400).json({ error: (e as Error).message });
    }
  });

  // Google sends the browser back here after sign-in.
  r.get("/callback", async (req: Request, res: Response) => {
    const { code, state, error } = req.query as Record<string, string | undefined>;
    if (error || !code || !state) {
      res.status(400).send(page("Google Calendar not connected", error === "access_denied" ? "You cancelled the sign-in." : `Google returned: ${error ?? "no code"}.`, returnTo));
      return;
    }
    try {
      await auth.finish(code, state);
      overlay.reset();
      sync.schedule(100);
      res.redirect(returnTo);
    } catch (e) {
      res.status(400).send(page("Google Calendar not connected", (e as Error).message, returnTo));
    }
  });

  r.post("/sync", async (_req, res) => {
    res.json(await sync.syncNow());
  });

  r.post("/disconnect", async (_req, res) => {
    await auth.disconnect();
    await sync.reset();
    overlay.reset();
    res.json(await sync.status());
  });

  // Your other Google calendars, shown read-only next to your tasks.
  r.get("/calendars", async (_req, res) => {
    try {
      res.json(await overlay.calendars());
    } catch (e) {
      res.status(502).json({ error: (e as Error).message });
    }
  });

  r.put("/calendars", async (req: Request, res: Response) => {
    const ids = req.body?.shown;
    if (!Array.isArray(ids) || !ids.every((x) => typeof x === "string")) {
      res.status(400).json({ error: "Send { shown: [calendar ids] }." });
      return;
    }
    await overlay.setShown(ids);
    res.json(await overlay.calendars());
  });

  r.get("/events", async (req: Request, res: Response) => {
    const { from, to } = req.query as Record<string, string | undefined>;
    const TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/;
    if (!from || !to || !TIME.test(from) || !TIME.test(to)) {
      res.status(400).json({ error: 'from and to must look like "YYYY-MM-DDTHH:mm".' });
      return;
    }
    try {
      res.json(await overlay.events(from, to));
    } catch (e) {
      res.status(502).json({ error: (e as Error).message });
    }
  });

  return r;
}
