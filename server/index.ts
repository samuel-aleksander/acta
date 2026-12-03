import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import express, { type NextFunction, type Request, type Response } from "express";
import { createMcpExpressApp } from "@modelcontextprotocol/sdk/server/express.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { seedDemo, seedStarter } from "../core/seed.ts";
import { Vault } from "../core/vault.ts";
import { apiRouter } from "./api.ts";
import { loadConfig } from "./config.ts";
import { GoogleCalendarApi } from "./google/api.ts";
import { appSupportDir, GoogleAuth } from "./google/auth.ts";
import { GoogleOverlay } from "./google/overlay.ts";
import { googleRouter } from "./google/routes.ts";
import { GoogleSync } from "./google/sync.ts";
import { createMcpServer } from "./mcp.ts";

const config = loadConfig();
const vault = new Vault(config.vaultPath);
await vault.open();
if (config.seed === "demo") await seedDemo(vault);
else await seedStarter(vault);

// Binds to 127.0.0.1 with Host-header checks (DNS rebinding protection).
const app = createMcpExpressApp({ host: "127.0.0.1" });
app.use(express.json({ limit: "5mb" }));

// Block cross-site requests: only same-machine pages may call the API.
app.use((req: Request, res: Response, next: NextFunction) => {
  const origin = req.headers.origin;
  if (origin && !/^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(origin)) {
    res.status(403).json({ error: "Cross-origin requests are not allowed." });
    return;
  }
  // Changes must be JSON or carry the X-Acta header. Both force a CORS preflight,
  // so a web page on another site can't send them (a plain form post can't).
  // Body-less requests (DELETE) use the header, since they have no content type.
  if (!["GET", "HEAD", "OPTIONS"].includes(req.method) && !req.is("application/json") && !req.get("x-acta")) {
    res.status(415).json({ error: "Send JSON (or the X-Acta header for requests without a body)." });
    return;
  }
  next();
});

// Google Calendar sync (does nothing until you connect it from the Calendar screen).
const googleAuth = new GoogleAuth(config.vaultPath);
const googleSync = new GoogleSync(vault, new GoogleCalendarApi(googleAuth), {
  appUrl: process.env.ACTA_APP_URL || "http://localhost:5173",
  isConnected: () => googleAuth.connected(),
  isConfigured: () => googleAuth.configured(),
  clientPath: googleAuth.clientPath,
});
googleSync.start();
const calendarApi = new GoogleCalendarApi(googleAuth);
const googleOverlay = new GoogleOverlay(calendarApi, {
  statePath: join(appSupportDir(), `google-view-${createHash("sha256").update(config.vaultPath).digest("hex").slice(0, 16)}.json`),
  canRead: async () => googleAuth.configured() && (await googleAuth.canReadCalendars()),
  ownCalendarIds: () => googleSync.ownCalendarIds(),
});
app.use("/api/google", googleRouter(googleAuth, googleSync, googleOverlay, config.port));

app.use("/api", apiRouter(vault));

// MCP over Streamable HTTP (stateless: one server per request, sharing the vault).
app.post("/mcp", async (req: Request, res: Response) => {
  const server = createMcpServer(vault, googleSync);
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  res.on("close", () => {
    void transport.close();
    void server.close();
  });
  try {
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  } catch (e) {
    console.error(e);
    if (!res.headersSent) res.status(500).json({ jsonrpc: "2.0", error: { code: -32603, message: "Internal error" }, id: null });
  }
});
app.all("/mcp", (_req: Request, res: Response) => {
  res.status(405).json({ jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed." }, id: null });
});

// Serve the built UI (npm start). In development, Vite serves it instead.
const dist = join(dirname(fileURLToPath(import.meta.url)), "..", "web", "dist");
if (existsSync(dist)) {
  app.use(express.static(dist));
  app.get(/^\/(?!api|mcp).*/, (_req: Request, res: Response) => res.sendFile(join(dist, "index.html")));
}

// Express 5 passes listen errors (e.g. port already in use) to this callback.
const httpServer = app.listen(config.port, "127.0.0.1", (err?: Error) => {
  if (err) {
    const inUse = (err as NodeJS.ErrnoException).code === "EADDRINUSE";
    console.error(
      inUse
        ? `\n  Port ${config.port} is already in use. Is Acta (or npm run demo) already running?\n  Stop it first, or set ACTA_PORT to use another port.\n`
        : `\n  Could not start the server: ${err.message}\n`,
    );
    void vault.close().then(() => process.exit(1));
    return;
  }
  console.log(`\n  Acta is running`);
  console.log(`  Vault:  ${config.vaultPath}`);
  console.log(`  API:    http://localhost:${config.port}/api`);
  console.log(`  MCP:    http://localhost:${config.port}/mcp\n`);
});

const shutdown = async () => {
  httpServer.close();
  googleSync.stop();
  await vault.close(); // commits any pending edits
  process.exit(0);
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
