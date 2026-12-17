import type { IncomingMessage, ServerResponse } from "node:http";
import { captureUrl } from "../capture.js";
import { dismissIntake, fileReading, filingIdent, intakeWorklist } from "../filing.js";
import { type Stores, ToolError } from "../readings.js";
import { refresh } from "../refresh.js";
import { saveUploadBytes, saveUploadStream } from "../uploads.js";
import { markSent, sendPrepared } from "../zoteroMcp.js";

const esc = (s: unknown): string =>
  String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");

function sendHtml(res: ServerResponse, status: number, html: string) {
  res.writeHead(status, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
  res.end(html);
}

function redirect(res: ServerResponse, location: string) {
  res.writeHead(303, { location, "cache-control": "no-store" });
  res.end();
}

function sendJson(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  res.end(JSON.stringify(body));
}

/** Basic same-origin check on state-changing admin POSTs to prevent cross-site form submits. */
function checkSameOrigin(req: IncomingMessage): void {
  const sfs = req.headers["sec-fetch-site"];
  if (typeof sfs === "string" && sfs !== "same-origin" && sfs !== "none") {
    throw new ToolError("Cross-site POST rejected.", "csrf");
  }
  const origin = req.headers.origin;
  const host = req.headers.host;
  if (typeof origin === "string" && host) {
    try {
      if (new URL(origin).host.toLowerCase() !== host.toLowerCase()) {
        throw new ToolError("Cross-origin POST rejected.", "csrf");
      }
    } catch (err) {
      if (err instanceof ToolError) throw err;
      throw new ToolError("Invalid Origin header.", "csrf");
    }
  }
}

async function readForm(req: IncomingMessage): Promise<URLSearchParams> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buf.length;
    if (size > 2 * 1024 * 1024) throw new ToolError("Form body too large.", "too_large");
    chunks.push(buf);
  }
  return new URLSearchParams(Buffer.concat(chunks).toString("utf8"));
}

/** Minimal multipart/form-data parser for single-file HTML form uploads (fallback when JS is off). */
async function readMultipartFile(req: IncomingMessage, contentType: string): Promise<{ filename: string; bytes: Uint8Array }> {
  const m = /boundary=(?:"([^"]+)"|([^\s;]+))/i.exec(contentType);
  if (!m) throw new ToolError("Missing multipart boundary.", "bad_upload");
  const boundary = Buffer.from(`--${m[1] ?? m[2]}`);
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buf.length;
    if (size > 205 * 1024 * 1024) throw new ToolError("Upload exceeds 200 MB limit.", "too_large");
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks);
  const start = raw.indexOf(boundary);
  if (start < 0) throw new ToolError("Malformed multipart body.", "bad_upload");
  const headerEnd = raw.indexOf(Buffer.from("\r\n\r\n"), start + boundary.length);
  if (headerEnd < 0) throw new ToolError("Malformed multipart headers.", "bad_upload");
  const headersText = raw.subarray(start + boundary.length, headerEnd).toString("utf8");
  const fnMatch = /filename="([^"]+)"/i.exec(headersText);
  const filename = fnMatch?.[1] || "upload.bin";
  const bodyStart = headerEnd + 4;
  const nextBoundary = raw.indexOf(Buffer.from(`\r\n--${m[1] ?? m[2]}`), bodyStart);
  const bodyEnd = nextBoundary >= 0 ? nextBoundary : raw.length;
  return { filename, bytes: new Uint8Array(raw.subarray(bodyStart, bodyEnd)) };
}

function renderIntakePage(stores: Stores, notice?: string | null, error?: string | null): string {
  const work = intakeWorklist(stores, { limit: 100 });
  const badge = (state: string) => {
    const colors: Record<string, string> = {
      unfiled: "#334155",
      needs_metadata: "#92400e",
      prepared: "#1d4ed8",
      sending: "#0369a1",
      stalled: "#b91c1c",
      sent: "#047857",
      filed: "#15803d",
      skipped: "#64748b",
    };
    return `<span style="display:inline-block;padding:2px 8px;border-radius:999px;font-size:12px;color:#fff;background:${colors[state] ?? "#475569"}">${esc(state)}</span>`;
  };

  const rowsHtml = work.readings.length
    ? work.readings
        .map(
          (r) => `
      <tr>
        <td><input type="checkbox" name="reading" value="${esc(r.key)}" data-ident="${esc(r.ident)}" data-state="${esc(r.state)}"></td>
        <td>
          <strong>${esc(r.title)}</strong>
          ${r.needs_review ? '<span style="margin-left:6px;padding:1px 6px;border-radius:4px;font-size:11px;background:#fef3c7;color:#92400e">review</span>' : ""}
          <div style="font-size:12px;color:#475569">
            ${esc(r.authors || "No author")} ${r.year ? `(${r.year})` : ""} ${r.venue ? `· ${esc(r.venue)}` : ""}
            · <code>${esc(r.format)}</code> · <code>${esc(r.item_type)}</code> · <code>${esc(r.source_kind)}</code>
            ${r.coverage === "excerpt" ? `· <em>excerpt${r.excerpt_range ? `: ${esc(r.excerpt_range)}` : ""}</em>` : ""}
          </div>
          <div style="font-size:11px;color:#64748b"><code>${esc(r.key)}</code> · citekey: <code>${esc(r.prepared_citekey ?? r.citekey)}</code> (${esc(r.citekey_source)})</div>
          ${r.blockers.length ? `<div style="font-size:12px;color:#92400e">Blockers: ${esc(r.blockers.join(", "))}</div>` : ""}
          ${r.prepared_error ? `<div style="font-size:12px;color:#b91c1c">Error: ${esc(r.prepared_error)}</div>` : ""}
        </td>
        <td>${badge(r.state)}</td>
      </tr>`,
        )
        .join("")
    : `<tr><td colspan="3" style="color:#64748b;padding:16px">No unfiled or pending readings in the intake queue.</td></tr>`;

  const failedHtml = work.failed_urls.length
    ? `<section style="margin-top:24px">
        <h2>Failed URL captures</h2>
        <p style="font-size:13px;color:#475569">Paywalled or JS-rendered pages can be saved with SingleFile in your browser and dropped above.</p>
        <ul style="font-size:13px">
          ${work.failed_urls
            .map(
              (f) => `<li style="margin-bottom:8px">
                <code>${esc(f.url)}</code> — ${esc(f.error)}
                <form method="post" action="/admin/intake/dismiss" style="display:inline;margin-left:8px">
                  <input type="hidden" name="target" value="${esc(f.ident)}">
                  <button type="submit" style="font-size:11px">Dismiss</button>
                </form>
              </li>`,
            )
            .join("")}
        </ul>
      </section>`
    : "";

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>Intake · readings-mcp</title>
  <style>
    body { font-family: system-ui, -apple-system, sans-serif; max-width: 1040px; margin: 24px auto; padding: 0 16px; color: #0f172a; background: #f8fafc; }
    h1, h2 { margin: 0 0 12px; }
    .card { background: #fff; border: 1px solid #e2e8f0; border-radius: 10px; padding: 16px; margin-bottom: 18px; }
    .grid { display: grid; grid-template-columns: 1fr 1fr; gap: 16px; }
    @media (max-width: 760px) { .grid { grid-template-columns: 1fr; } }
    .banner { padding: 10px 14px; border-radius: 8px; margin-bottom: 16px; font-size: 14px; }
    .ok { background: #dcfce7; color: #166534; border: 1px solid #86efac; }
    .err { background: #fee2e2; color: #991b1b; border: 1px solid #fca5a5; }
    input[type="url"], input[type="text"] { width: 100%; box-sizing: border-box; padding: 8px 10px; border: 1px solid #cbd5e1; border-radius: 6px; font-size: 14px; }
    button { padding: 7px 13px; border-radius: 6px; border: 1px solid #cbd5e1; background: #fff; cursor: pointer; font-size: 13px; }
    button.primary { background: #1d4ed8; color: #fff; border-color: #1d4ed8; }
    table { width: 100%; border-collapse: collapse; }
    th, td { text-align: left; padding: 10px 8px; border-bottom: 1px solid #e2e8f0; vertical-align: top; }
    #dropzone { border: 2px dashed #94a3b8; border-radius: 8px; padding: 18px; text-align: center; background: #f8fafc; color: #475569; }
    #dropzone.over { border-color: #1d4ed8; background: #eff6ff; color: #1d4ed8; }
    .actions { display: flex; flex-wrap: wrap; gap: 8px; margin-bottom: 12px; }
    .meta { font-size: 13px; color: #475569; margin-bottom: 12px; }
  </style>
</head>
<body>
  <header style="display:flex;justify-content:space-between;align-items:baseline;margin-bottom:18px">
    <h1>readings-mcp · Intake</h1>
    <div style="font-size:13px;color:#475569">
      Staging collection: <code>${esc(work.staging_collection)}</code> ·
      Upload dir: <code>${esc(work.uploads.folder)}</code>
      ${work.uploads.error ? `<span style="color:#b91c1c">(${esc(work.uploads.error)})</span>` : ""}
    </div>
  </header>

  ${notice ? `<div class="banner ok">${esc(notice)}</div>` : ""}
  ${error ? `<div class="banner err">${esc(error)}</div>` : ""}

  <div class="grid">
    <section class="card">
      <h2>Capture web URL</h2>
      <form method="post" action="/admin/intake/capture">
        <label style="display:block;font-size:13px;margin-bottom:6px">Article, essay, newsletter, or PDF URL</label>
        <input type="url" name="url" required placeholder="https://example.org/essay">
        <div style="margin-top:10px;display:flex;gap:8px;align-items:center">
          <button type="submit" class="primary">Capture &amp; Index</button>
          <label style="font-size:12px;color:#475569"><input type="checkbox" name="force" value="1"> Force new snapshot</label>
        </div>
      </form>
    </section>

    <section class="card">
      <h2>Upload reading file</h2>
      <div id="dropzone">Drop .pdf, .html (SingleFile), .md, .epub, or .docx files here</div>
      <form method="post" action="/admin/intake/upload" enctype="multipart/form-data" style="margin-top:10px;display:flex;gap:8px;align-items:center">
        <input type="file" name="file" accept=".pdf,.html,.htm,.md,.markdown,.epub,.docx" required>
        <button type="submit" class="primary">Upload</button>
      </form>
      <div id="upload-status" style="font-size:12px;color:#334155;margin-top:8px"></div>
    </section>
  </div>

  <section class="card">
    <h2>Intake worklist (${work.total})</h2>
    <div class="meta">
      Unfiled: <strong>${work.counts.unfiled}</strong> ·
      Needs metadata: <strong>${work.counts.needs_metadata}</strong> ·
      Review: <strong>${work.counts.review}</strong> ·
      Prepared: <strong>${work.counts.prepared}</strong> ·
      Stalled: <strong>${work.counts.stalled}</strong> ·
      Filed: <strong>${work.counts.filed}</strong>
    </div>
    <form method="post" id="worklist-form">
      <div class="actions">
        <button type="submit" formaction="/admin/intake/prepare">Prepare filing</button>
        <button type="submit" formaction="/admin/intake/send" class="primary" ${work.zotero_mcp_enabled ? "" : "disabled title='READINGS_ZOTERO_MCP_URL is off'"}>File in Zotero</button>
        <button type="submit" formaction="/admin/intake/retry" ${work.zotero_mcp_enabled ? "" : "disabled"}>Retry stalled</button>
        <button type="submit" formaction="/admin/intake/mark-sent">Mark stalled sent</button>
        <button type="submit" formaction="/admin/intake/dismiss">Dismiss review</button>
        <button type="submit" formaction="/admin/intake/skip">Skip filing</button>
      </div>
      <table>
        <thead><tr><th style="width:28px"><input type="checkbox" id="toggle-all"></th><th>Reading</th><th style="width:120px">Status</th></tr></thead>
        <tbody>${rowsHtml}</tbody>
      </table>
    </form>
  </section>

  ${failedHtml}

  <script>
    const toggle = document.getElementById("toggle-all");
    toggle?.addEventListener("change", () => {
      document.querySelectorAll('input[name="reading"]').forEach((cb) => { cb.checked = toggle.checked; });
    });
    const dz = document.getElementById("dropzone");
    const status = document.getElementById("upload-status");
    if (dz) {
      ["dragenter", "dragover"].forEach((ev) => dz.addEventListener(ev, (e) => { e.preventDefault(); dz.classList.add("over"); }));
      ["dragleave", "drop"].forEach((ev) => dz.addEventListener(ev, (e) => { e.preventDefault(); dz.classList.remove("over"); }));
      dz.addEventListener("drop", async (e) => {
        const files = Array.from(e.dataTransfer?.files ?? []);
        if (!files.length) return;
        status.textContent = "Uploading " + files.length + " file(s)...";
        const msgs = [];
        for (const f of files) {
          const res = await fetch("/admin/intake/upload", {
            method: "POST",
            headers: { "x-filename": encodeURIComponent(f.name), "content-type": f.type || "application/octet-stream" },
            body: f,
          });
          const data = await res.json().catch(() => ({ error: res.statusText }));
          msgs.push(res.ok ? data.message : f.name + ": " + (data.error || res.status));
        }
        status.textContent = msgs.join(" | ");
        setTimeout(() => location.reload(), 600);
      });
    }
  </script>
</body>
</html>`;
}

/** Handles `/admin/intake` and `/admin/intake/*` routes. Returns true if handled. */
export async function handleIntakeRoute(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  stores: Stores,
  actor: string,
): Promise<boolean> {
  const pathname = url.pathname;
  const method = (req.method ?? "GET").toUpperCase();

  if (pathname === "/admin/intake" && method === "GET") {
    const notice = url.searchParams.get("notice");
    const error = url.searchParams.get("error");
    sendHtml(res, 200, renderIntakePage(stores, notice, error));
    return true;
  }

  if (!pathname.startsWith("/admin/intake/") || method !== "POST") return false;

  checkSameOrigin(req);

  try {
    if (pathname === "/admin/intake/upload") {
      const xFile = req.headers["x-filename"];
      const ct = req.headers["content-type"] ?? "";
      if (typeof xFile === "string" && xFile.trim()) {
        const filename = decodeURIComponent(xFile.trim());
        const result = await saveUploadStream(stores, filename, req, actor);
        sendJson(res, 200, result);
        return true;
      }
      if (ct.toLowerCase().includes("multipart/form-data")) {
        const { filename, bytes } = await readMultipartFile(req, ct);
        const result = await saveUploadBytes(stores, filename, bytes, actor);
        redirect(res, `/admin/intake?notice=${encodeURIComponent(result.message)}`);
        return true;
      }
      throw new ToolError("Provide X-Filename header with raw bytes or multipart/form-data.", "bad_upload");
    }

    const form = await readForm(req);

    if (pathname === "/admin/intake/capture") {
      const targetUrl = form.get("url")?.trim() ?? "";
      const force = form.get("force") === "1";
      const result = await captureUrl(stores, { url: targetUrl, force, actor });
      const msg = result.deduplicated
        ? `Already captured: ${result.title} (${result.key})`
        : `Captured and indexed "${result.title}" (${result.key})`;
      redirect(res, `/admin/intake?notice=${encodeURIComponent(msg)}`);
      return true;
    }

    const readings = form.getAll("reading").filter(Boolean);
    const idents = readings.map((r) => filingIdent(r.replace(/^reading:/i, "")));

    if (pathname === "/admin/intake/prepare") {
      if (!readings.length) {
        redirect(res, `/admin/intake?error=${encodeURIComponent("Select at least one reading to prepare.")}`);
        return true;
      }
      const resPrep = fileReading(stores, { readings, actor });
      redirect(res, `/admin/intake?notice=${encodeURIComponent(`Prepared ${resPrep.batch.length} filing(s) for ${resPrep.collection}.`)}`);
      return true;
    }

    if (pathname === "/admin/intake/send" || pathname === "/admin/intake/retry") {
      if (!readings.length) {
        redirect(res, `/admin/intake?error=${encodeURIComponent("Select at least one reading to file in Zotero.")}`);
        return true;
      }
      // Prepare any selected readings that aren't prepared yet before sending
      if (pathname === "/admin/intake/send") {
        fileReading(stores, { readings, actor });
      }
      const sent = await sendPrepared(stores, idents, actor, { retry: pathname === "/admin/intake/retry" });
      const okCount = sent.filter((x) => x.ok).length;
      const errs = sent.filter((x) => !x.ok).map((x) => x.error).filter(Boolean);
      if (okCount > 0) {
        refresh(stores, { trigger: "admin-file" }).catch(() => {});
      }
      const qs = errs.length
        ? `notice=${encodeURIComponent(`Filed ${okCount} in Zotero.`)}&error=${encodeURIComponent(errs.join("; "))}`
        : `notice=${encodeURIComponent(`Filed ${okCount} reading(s) in Zotero.`)}`;
      redirect(res, `/admin/intake?${qs}`);
      return true;
    }

    if (pathname === "/admin/intake/mark-sent") {
      const n = markSent(stores, idents, actor);
      redirect(res, `/admin/intake?notice=${encodeURIComponent(`Marked ${n} stalled filing(s) as sent.`)}`);
      return true;
    }

    if (pathname === "/admin/intake/skip") {
      if (!readings.length) {
        redirect(res, `/admin/intake?error=${encodeURIComponent("Select at least one reading to skip.")}`);
        return true;
      }
      fileReading(stores, { readings, skip: true, actor });
      redirect(res, `/admin/intake?notice=${encodeURIComponent(`Skipped ${readings.length} reading(s).`)}`);
      return true;
    }

    if (pathname === "/admin/intake/dismiss") {
      const single = form.get("target");
      const targets = single ? [single] : readings;
      let count = 0;
      for (const t of targets) count += dismissIntake(stores, t, actor);
      redirect(res, `/admin/intake?notice=${encodeURIComponent(`Dismissed ${count} intake item(s).`)}`);
      return true;
    }

    return false;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (pathname === "/admin/intake/upload" && req.headers["x-filename"]) {
      sendJson(res, 400, { error: message });
      return true;
    }
    redirect(res, `/admin/intake?error=${encodeURIComponent(message)}`);
    return true;
  }
}
