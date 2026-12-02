// Bridge for MCP clients that only speak stdio (e.g. the Claude desktop app's
// local config). It forwards every message to the running Acta server, so the
// server stays the only process that writes your files.
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";

const url = process.env.ACTA_MCP_URL || `http://localhost:${process.env.ACTA_PORT || 4317}/mcp`;
const transport = new StdioServerTransport();

transport.onmessage = async (message: JSONRPCMessage) => {
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify(message),
    });
    if (res.status === 202 || res.status === 204) return; // notification
    await transport.send((await res.json()) as JSONRPCMessage);
  } catch (e) {
    if ("id" in message && message.id !== undefined) {
      await transport.send({
        jsonrpc: "2.0",
        id: message.id,
        error: { code: -32000, message: `Acta isn't reachable at ${url}. Start it with "npm run dev". (${(e as Error).message})` },
      } as JSONRPCMessage);
    }
  }
};

await transport.start();
