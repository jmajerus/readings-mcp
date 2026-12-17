import { existsSync, readFileSync } from "node:fs";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import { dirname, join } from "node:path";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { AccessError, authorizeRequest, requestAccessConfig, type RequestAccessConfig } from "./http-access.js";
import { SERVER_VERSION, createMcpServer } from "./mcp.js";
import { type Stores, ToolError, cslAnswer, readingsFeed, readingsStatus } from "./readings.js";
import { refresh } from "./refresh.js";
import { handleIntakeRoute } from "./web/intake.js";
import { FAVICON } from "./web/layout.js";
import { handleOpsRoute } from "./web/ops.js";
import { handleReadingsRoute } from "./web/readings.js";

const LAN_HOSTS = ["readings-mcp.localdomain", "readings-mcp"];

function readDeployedInfo(dataDbPath: string): Record<string, unknown> | null {
  const candidates = [
    join(dirname(dataDbPath), "deployed.json"),
    "/var/lib/readings-mcp/deployed.json",
  ];
  for (const p of candidates) {
    if (existsSync(p)) {
      try { return JSON.parse(readFileSync(p, "utf8")) as Record<string, unknown>; } catch { /* ignore */ }
    }
  }
  return null;
}

function sendJson(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) {
  const text = typeof body === "string" ? body : JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", ...headers });
  res.end(text);
}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buf.length;
    if (size > 16 * 1024 * 1024) throw new AccessError(413, "Request body too large.");
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return undefined;
  return JSON.parse(raw);
}

export function createHttpServer(
  stores: Stores,
  options: { accessConfig?: RequestAccessConfig } = {},
): http.Server {
  const accessConfig = options.accessConfig ?? requestAccessConfig(process.env, LAN_HOSTS);

  return http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", "http://localhost");
      const pathname = url.pathname;
      const method = (req.method ?? "GET").toUpperCase();

      if (pathname === "/favicon.svg" && method === "GET") {
        res.writeHead(200, { "content-type": "image/svg+xml; charset=utf-8", "cache-control": "public, max-age=86400" });
        res.end(FAVICON);
        return;
      }

      if (pathname === "/health" && method === "GET") {
        const st = readingsStatus(stores);
        const filesCount = Number(stores.index.prepare("SELECT COUNT(*) FROM files").pluck().get());
        return sendJson(res, 200, {
          ok: true,
          version: SERVER_VERSION,
          readings: st.readings,
          files: filesCount,
          errors: st.errors,
          deployed: readDeployedInfo(stores.config.dataDbPath),
        });
      }

      const who = await authorizeRequest(req, pathname, accessConfig);
      const actor = who.via === "access" ? (who.email ?? who.subject) : "lan";

      if (pathname === "/" && method === "GET") {
        res.writeHead(302, { location: "/admin" });
        res.end();
        return;
      }

      if (pathname === "/admin" || pathname.startsWith("/admin/")) {
        if (await handleIntakeRoute(req, res, url, stores, actor)) return;
        if (await handleReadingsRoute(req, res, url, stores, actor)) return;
        if (await handleOpsRoute(req, res, url, stores, actor)) return;
      }

      // Suite LAN-only APIs: return 404 when accessed via Cloudflare Access tunnel.
      if (pathname.startsWith("/api/")) {
        if (who.via !== "lan") {
          return sendJson(res, 404, { error: "Not found" });
        }

        if (pathname === "/api/holdings/readings" && method === "GET") {
          const feed = readingsFeed(stores);
          const inm = req.headers["if-none-match"];
          if (typeof inm === "string" && inm.split(",").map((s) => s.trim()).includes(feed.etag)) {
            res.writeHead(304, { etag: feed.etag, "cache-control": "no-cache" });
            res.end();
            return;
          }
          return sendJson(res, 200, feed.body, { etag: feed.etag, "cache-control": "no-cache" });
        }

        if (pathname === "/api/csl" && method === "GET") {
          const key = (url.searchParams.get("reading") ?? url.searchParams.get("key"))?.trim();
          if (!key) return sendJson(res, 400, { error: "Missing ?reading= parameter." });
          try {
            const answer = await cslAnswer(stores, key);
            return sendJson(res, 200, answer);
          } catch (err) {
            if (err instanceof ToolError && err.code === "not_found") {
              return sendJson(res, 404, { error: err.message });
            }
            throw err;
          }
        }

        if (pathname === "/api/refresh" && method === "POST") {
          const force = url.searchParams.get("force") === "1" || url.searchParams.get("force") === "true";
          const summary = await refresh(stores, { trigger: "api", force });
          return sendJson(res, 200, summary);
        }

        return sendJson(res, 404, { error: "Not found" });
      }

      if (pathname === "/mcp") {
        if (method !== "POST") {
          res.writeHead(405, { allow: "POST" });
          res.end();
          return;
        }
        const body = await readJsonBody(req);
        const mcpServer = createMcpServer(stores, { actor });
        const transport = new StreamableHTTPServerTransport({
          sessionIdGenerator: undefined,
          enableJsonResponse: true,
        });
        res.on("close", () => {
          transport.close().catch(() => {});
          mcpServer.close().catch(() => {});
        });
        await mcpServer.connect(transport);
        await transport.handleRequest(req, res, body);
        return;
      }

      sendJson(res, 404, { error: "Not found" });
    } catch (err) {
      if (err instanceof AccessError) {
        sendJson(res, err.status, { error: err.message });
        return;
      }
      if (err instanceof SyntaxError) {
        sendJson(res, 400, { error: "Invalid JSON body." });
        return;
      }
      const message = err instanceof Error ? err.message : String(err);
      if (!res.headersSent) sendJson(res, 500, { error: message });
    }
  });
}

export async function serveStdio(stores: Stores): Promise<void> {
  const mcpServer = createMcpServer(stores, { actor: "stdio" });
  const transport = new StdioServerTransport();
  await mcpServer.connect(transport);
}
