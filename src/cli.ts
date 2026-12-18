#!/usr/bin/env node
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

if (existsSync(".env")) {
  try { process.loadEnvFile?.(".env"); } catch { /* ignore malformed .env */ }
}
import { loadConfig } from "./config.js";
import { type Coverage, type ZoteroRelation, openData, openIndex } from "./db.js";
import { parseAuthorName } from "./extract/types.js";
import { ingestFile } from "./files.js";
import { indexReadings } from "./indexer.js";
import { stopPdfWorkers } from "./pdf.js";
import { publishSnapshot } from "./public/snapshot.js";
import { pinCitekey, readingsStatus, type Stores } from "./readings.js";
import { refresh, startRefreshLoop } from "./refresh.js";
import { createHttpServer, createPublicServer, serveStdio } from "./server.js";

function parseFlags(args: string[]): { positional: string[]; flags: Record<string, string | boolean | string[]> } {
  const positional: string[] = [];
  const flags: Record<string, string | boolean | string[]> = {};
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a.startsWith("--")) {
      const eq = a.indexOf("=");
      const key = (eq >= 0 ? a.slice(2, eq) : a.slice(2)).toLowerCase();
      let val: string | boolean;
      if (eq >= 0) {
        val = a.slice(eq + 1);
      } else if (i + 1 < args.length && !args[i + 1].startsWith("--")) {
        val = args[++i];
      } else {
        val = true;
      }
      const existing = flags[key];
      if (existing === undefined) flags[key] = val;
      else if (Array.isArray(existing)) existing.push(String(val));
      else flags[key] = [String(existing), String(val)];
    } else {
      positional.push(a);
    }
  }
  return { positional, flags };
}

const strFlag = (flags: Record<string, string | boolean | string[]>, key: string): string | undefined => {
  const v = flags[key];
  if (typeof v === "string") return v;
  if (Array.isArray(v)) return v[0];
  return undefined;
};

const listFlag = (flags: Record<string, string | boolean | string[]>, key: string): string[] => {
  const v = flags[key];
  if (typeof v === "string") return [v];
  if (Array.isArray(v)) return v;
  return [];
};

function openStores(): Stores {
  const config = loadConfig();
  const data = openData(config.dataDbPath);
  const index = openIndex(config.dbPath);
  return { data, index, config };
}

function closeStores(stores: Stores) {
  stores.index.close();
  stores.data.close();
}

function usage(): void {
  console.log(`readings-mcp <command> [options]

Commands:
  ingest <file> [opts]   Archive a local file (pdf/html/md/epub/docx) into readings-mcp and index it
                         --title, --author (repeatable), --year, --date, --venue, --url, --type,
                         --coverage full|excerpt, --excerpt-range, --zotero-key, --relation same|excerpt_of,
                         --citekey, --no-index
  index [--force] [ids]  Index active readings whose bytes or extractor changed
  reindex [ids]          Force re-extraction of all (or listed) readings
  sync                   Sync Zotero mirror from holdings-mcp and index readings
  publish                Rebuild the public catalogue snapshot (public.db) immediately
  serve                  Start the HTTP MCP + LAN API server (and public catalogue on port 8001 if enabled)
  stdio                  Run the MCP server over stdio
  status                 Print inventory and index summary JSON
  backup <dest>          Create an online SQLite backup of data.db at <dest>`);
}

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  if (!cmd || cmd === "-h" || cmd === "--help") {
    usage();
    return;
  }

  const { positional, flags } = parseFlags(rest);
  const stores = openStores();

  try {
    if (cmd === "ingest") {
      const target = positional[0];
      if (!target) throw new Error("Usage: readings-mcp ingest <file> [options]");
      const abs = resolve(target);
      const bytes = new Uint8Array(readFileSync(abs));
      const authors = listFlag(flags, "author").map(parseAuthorName).filter((a): a is NonNullable<typeof a> => a !== null);
      const yearStr = strFlag(flags, "year");
      const coverage = (strFlag(flags, "coverage") as Coverage | undefined) ?? "full";
      const res = ingestFile(stores.data, stores.config.filesDir, {
        bytes,
        filename: basename(abs),
        sourceKind: "cli",
        sourceRef: abs,
        title: strFlag(flags, "title"),
        authors,
        date: strFlag(flags, "date") ?? null,
        year: yearStr ? Number(yearStr) : null,
        venue: strFlag(flags, "venue") ?? null,
        url: strFlag(flags, "url") ?? null,
        itemType: strFlag(flags, "type"),
        coverage,
        excerptRange: strFlag(flags, "excerpt-range") ?? null,
        createdBy: "cli",
      });

      const zotKey = strFlag(flags, "zotero-key");
      const citekey = strFlag(flags, "citekey");
      if (zotKey || citekey) {
        pinCitekey(stores, {
          reading: res.uuid,
          citekey,
          zotero_key: zotKey,
          relation: (strFlag(flags, "relation") as ZoteroRelation | undefined) ?? (coverage === "excerpt" ? "excerpt_of" : "same"),
          actor: "cli",
        });
      }

      let indexSummary = null;
      if (!flags["no-index"]) {
        indexSummary = await indexReadings(stores.data, stores.index, {
          filesDir: stores.config.filesDir,
          pandocPath: stores.config.pandocPath,
          uuids: [res.uuid],
        });
      }
      console.log(JSON.stringify({ ingested: res, indexed: indexSummary }, null, 2));
      return;
    }

    if (cmd === "index" || cmd === "reindex") {
      const force = cmd === "reindex" || Boolean(flags.force);
      const uuids = positional.map((s) => s.replace(/^reading:/i, ""));
      const summary = await indexReadings(stores.data, stores.index, {
        filesDir: stores.config.filesDir,
        pandocPath: stores.config.pandocPath,
        force,
        uuids: uuids.length ? uuids : undefined,
      });
      console.log(JSON.stringify(summary, null, 2));
      return;
    }

    if (cmd === "sync") {
      const summary = await refresh(stores, { trigger: "cli", force: Boolean(flags.force) });
      console.log(JSON.stringify(summary, null, 2));
      return;
    }

    if (cmd === "publish") {
      if (!stores.config.public) {
        throw new Error("Public catalogue is off (set READINGS_PUBLIC=catalogue to enable it).");
      }
      const summary = await publishSnapshot(stores, stores.config.public, (line) => console.error(line));
      console.log(JSON.stringify({ file: stores.config.public.file, ...summary }, null, 2));
      return;
    }

    if (cmd === "status") {
      console.log(JSON.stringify(readingsStatus(stores), null, 2));
      return;
    }

    if (cmd === "backup") {
      const dir = strFlag(flags, "dir");
      const keep = Number(strFlag(flags, "keep") ?? 14);
      let dest: string;
      if (dir) {
        const absDir = resolve(dir);
        mkdirSync(absDir, { recursive: true });
        const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\..*/, "").replace("T", "-");
        dest = join(absDir, `data-${stamp}.db`);
      } else {
        const target = positional[0];
        if (!target) throw new Error("Usage: readings-mcp backup <dest> | readings-mcp backup --dir <dir> [--keep 14]");
        dest = resolve(target);
        mkdirSync(dirname(dest), { recursive: true });
      }
      await stores.data.backup(dest);
      let pruned = 0;
      if (dir && keep > 0) {
        const absDir = resolve(dir);
        const files = readdirSync(absDir)
          .filter((f) => /^data-\d{8}-\d{6}\.db$/.test(f))
          .sort()
          .reverse();
        for (const old of files.slice(keep)) {
          rmSync(join(absDir, old), { force: true });
          pruned += 1;
        }
      }
      console.log(JSON.stringify({ backed_up: stores.config.dataDbPath, to: dest, pruned }));
      return;
    }

    if (cmd === "stdio") {
      await serveStdio(stores);
      return;
    }

    if (cmd === "serve") {
      const host = strFlag(flags, "host") ?? stores.config.host;
      const port = Number(strFlag(flags, "port") ?? stores.config.port);
      const server = createHttpServer(stores);
      let publicServer: ReturnType<typeof createPublicServer> | null = null;
      let stopLoop: (() => void) | null = null;

      await new Promise<void>((resolveListen, rejectListen) => {
        server.once("error", rejectListen);
        server.listen(port, host, () => resolveListen());
      });
      console.log(`[readings-mcp] listening on http://${host}:${port}`);

      if (stores.config.public && stores.config.public.port !== null) {
        publicServer = createPublicServer(stores.config.public.file);
        await new Promise<void>((resolveListen, rejectListen) => {
          publicServer!.once("error", rejectListen);
          publicServer!.listen(stores.config.public!.port!, host, () => resolveListen());
        });
        console.log(`[readings-mcp] public catalogue on http://${host}:${stores.config.public.port}`);
      }

      // Initial background refresh at startup + periodic timer
      refresh(stores, { trigger: "startup" }).catch((err) => {
        console.error("[readings-mcp] startup refresh failed:", err);
      });
      stopLoop = startRefreshLoop(stores, stores.config.refreshSeconds);

      const shutdown = async () => {
        stopLoop?.();
        if (publicServer) await new Promise<void>((r) => publicServer!.close(() => r()));
        await new Promise<void>((r) => server.close(() => r()));
        await stopPdfWorkers();
        closeStores(stores);
        process.exit(0);
      };
      process.on("SIGINT", shutdown);
      process.on("SIGTERM", shutdown);
      return;
    }

    throw new Error(`Unknown command: ${cmd}`);
  } finally {
    if (cmd !== "serve" && cmd !== "stdio") {
      await stopPdfWorkers();
      closeStores(stores);
    }
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
