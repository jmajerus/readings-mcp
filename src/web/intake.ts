import type { IncomingMessage, ServerResponse } from "node:http";
import { PassThrough } from "node:stream";
import { captureUrl } from "../capture.js";
import { configureExcerpt, dismissIntake, fileReading, filingIdent, intakeWorklist } from "../filing.js";
import { tellQuotes } from "../quoteMcp.js";
import { type Stores, ToolError } from "../readings.js";
import { refresh } from "../refresh.js";
import { type SaveUploadResult, saveUploadStream } from "../uploads.js";
import { markSent, sendPrepared } from "../zoteroMcp.js";
import {
  badge,
  cspWithScript,
  esc,
  readForm,
  redirect,
  renderAdminPage,
  sameOrigin,
  sendHtml,
  sendJson,
} from "./layout.js";

const INTAKE_SCRIPT = `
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
`;
const INTAKE_CSP = cspWithScript(INTAKE_SCRIPT);

/**
 * Streams a single-file `multipart/form-data` form upload directly into `onFile()`
 * without buffering the file body in RAM (uses a small rolling tail buffer only to strip the
 * closing `\r\n--boundary` footer).
 */
export async function streamMultipartFile<T>(
  req: IncomingMessage,
  contentType: string,
  onFile: (filename: string, stream: PassThrough) => Promise<T>,
): Promise<T> {
  const m = /boundary=(?:"([^"]+)"|([^\s;]+))/i.exec(contentType);
  if (!m) throw new ToolError("Missing multipart boundary.", "bad_upload");
  const boundaryStr = m[1] ?? m[2];
  const openDelim = Buffer.from(`--${boundaryStr}`);
  const closeDelim = Buffer.from(`\r\n--${boundaryStr}`);
  const headerSep = Buffer.from("\r\n\r\n");

  let headerBuf = Buffer.alloc(0);
  let headerParsed = false;
  let tail = Buffer.alloc(0);
  let finishedFile = false;

  const fileStream = new PassThrough();
  let savePromise: Promise<T> | null = null;
  let callbackError: Error | null = null;

  const writeChunk = async (buf: Buffer): Promise<void> => {
    if (callbackError) throw callbackError;
    if (fileStream.destroyed) throw new Error("Upload stream closed early.");
    if (!fileStream.write(buf)) {
      await new Promise<void>((resolveWrite, rejectWrite) => {
        if (callbackError) {
          rejectWrite(callbackError);
          return;
        }
        if (fileStream.destroyed) {
          rejectWrite(new Error("Upload stream closed early."));
          return;
        }
        const cleanup = () => {
          fileStream.off("drain", onDrain);
          fileStream.off("close", onAbort);
          fileStream.off("error", onAbort);
        };
        const onDrain = () => {
          cleanup();
          resolveWrite();
        };
        const onAbort = (err?: unknown) => {
          cleanup();
          rejectWrite(callbackError ?? (err instanceof Error ? err : new Error("Upload stream closed early.")));
        };
        fileStream.once("drain", onDrain);
        fileStream.once("close", onAbort);
        fileStream.once("error", onAbort);
      });
    }
  };

  try {
    for await (const rawChunk of req) {
      if (callbackError) throw callbackError;
      const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
      if (finishedFile) continue;

      if (!headerParsed) {
        headerBuf = Buffer.concat([headerBuf, chunk]);
        if (headerBuf.length > 64 * 1024) {
          throw new ToolError("Multipart headers too large.", "bad_upload");
        }
        const bPos = headerBuf.indexOf(openDelim);
        if (bPos < 0) continue;
        const hEnd = headerBuf.indexOf(headerSep, bPos + openDelim.length);
        if (hEnd < 0) continue;

        const headersText = headerBuf.subarray(bPos + openDelim.length, hEnd).toString("utf8");
        const fnMatch = /filename="([^"]+)"/i.exec(headersText);
        const filename = fnMatch?.[1] || "upload.bin";
        headerParsed = true;
        savePromise = onFile(filename, fileStream);
        savePromise.catch((err) => {
          callbackError = err instanceof Error ? err : new Error(String(err));
          if (!fileStream.destroyed) fileStream.destroy(callbackError);
        });

        const bodyPiece = headerBuf.subarray(hEnd + 4);
        headerBuf = Buffer.alloc(0);
        if (bodyPiece.length) tail = bodyPiece;
      } else {
        tail = tail.length ? Buffer.concat([tail, chunk]) : chunk;
      }

      if (headerParsed && tail.length) {
        const endPos = tail.indexOf(closeDelim);
        if (endPos >= 0) {
          if (endPos > 0) {
            await writeChunk(tail.subarray(0, endPos));
          }
          tail = Buffer.alloc(0);
          finishedFile = true;
          fileStream.end();
        } else {
          const safeLen = tail.length - closeDelim.length;
          if (safeLen > 0) {
            const flush = tail.subarray(0, safeLen);
            tail = tail.subarray(safeLen);
            await writeChunk(flush);
          }
        }
      }
    }

    if (callbackError) throw callbackError;
    if (!headerParsed || !savePromise) {
      throw new ToolError("Malformed multipart upload (missing file part).", "bad_upload");
    }
    if (!finishedFile) {
      if (tail.length) await writeChunk(tail);
      fileStream.end();
    }
    return await savePromise;
  } catch (err) {
    if (!fileStream.destroyed) {
      fileStream.destroy(err instanceof Error ? err : new Error(String(err)));
    }
    throw callbackError ?? err;
  }
}

async function uploadMultipartStream(
  req: IncomingMessage,
  contentType: string,
  stores: Stores,
  actor: string,
): Promise<SaveUploadResult> {
  return streamMultipartFile(req, contentType, (filename, stream) => saveUploadStream(stores, filename, stream, actor));
}

function renderIntakePage(stores: Stores, actor: string, notice?: string | null, error?: string | null): string {
  const work = intakeWorklist(stores, { limit: 100 });

  const rowsHtml = work.readings.length
    ? work.readings
        .map(
          (r) => `
      <tr>
        <td><input type="checkbox" name="reading" value="${esc(r.uuid)}" data-ident="${esc(r.ident)}" data-state="${esc(r.state)}"></td>
        <td>
          <a href="/admin/readings/${encodeURIComponent(r.uuid)}"><strong>${esc(r.title)}</strong></a>
          ${r.needs_review ? ` ${badge("review", "warn")}` : ""}
          ${r.index_status === "no_text" ? ` ${badge("no text", "warn")}` : r.index_status === "failed" || r.index_status === "missing" ? ` ${badge(r.index_status, "bad")}` : ""}
          <div class="note">
            ${esc(r.authors || "No author")}${r.year ? ` (${r.year})` : ""}${r.venue ? ` · ${esc(r.venue)}` : ""}
            · <code>${esc(r.format)}</code> · <code>${esc(r.item_type)}</code> · <code>${esc(r.source_kind)}</code>
            ${r.coverage === "excerpt" ? ` · <em>excerpt${r.excerpt_range ? `: ${esc(r.excerpt_range)}` : ""}</em>` : ""}
          </div>
          <div class="note"><code>${esc(r.key)}</code> · citekey: <code>${esc(r.prepared_citekey ?? r.citekey)}</code> (${esc(r.citekey_source)})</div>
          ${r.blockers.length ? `<div class="note" style="color:var(--warn)">Blockers: ${esc(r.blockers.join(", "))}</div>` : ""}
          ${r.prepared_error ? `<div class="note" style="color:var(--danger)">Error: ${esc(r.prepared_error)}</div>` : ""}
        </td>
        <td>${badge(r.state)}</td>
      </tr>`,
        )
        .join("")
    : `<tr><td colspan="3" class="empty">No unfiled or pending readings in the intake queue.</td></tr>`;

  const paperlessScans = intakeWorklist(stores, { source_kind: "paperless", limit: 50 }).readings.filter(
    (r) => r.state !== "filed",
  );
  const shelfBooks = paperlessScans.length
    ? (stores.index
        .prepare("SELECT key, title, year, citekey FROM zotero_items WHERE trashed = 0 AND item_type = 'book' ORDER BY title COLLATE NOCASE LIMIT 1500")
        .all() as { key: string; title: string; year: number | null; citekey: string | null }[])
    : [];
  const shelfBooksDatalist = shelfBooks.length
    ? `<datalist id="shelf-books">${shelfBooks
        .map(
          (b) =>
            `<option value="${esc(b.key)}">${esc(b.title)}${b.year ? ` (${b.year})` : ""}${b.citekey ? ` · ${esc(b.citekey)}` : ""}</option>`,
        )
        .join("")}</datalist>`
    : "";

  const paperlessExcerptHtml = paperlessScans.length
    ? `<section class="card">
        <h2>Paperless Scans · Quick Shelf-Book Excerpt (${paperlessScans.length})</h2>
        <p class="note">Mark a scanned chapter or excerpt from a print shelf book, link it to its parent Zotero <code>book</code>, and optionally pin its first printed page number in one step.</p>
        ${shelfBooksDatalist}
        ${paperlessScans
          .map(
            (r) => `<form method="post" action="/admin/intake/excerpt" style="border-top:1px solid var(--border);padding:10px 0">
              <input type="hidden" name="reading" value="${esc(r.uuid)}">
              <div style="margin-bottom:6px">
                <a href="/admin/readings/${encodeURIComponent(r.uuid)}"><strong>${esc(r.title)}</strong></a>
                <span class="note"> · ${esc(r.authors || "No correspondent")}${r.year ? ` (${r.year})` : ""} · <a href="/admin/readings/${encodeURIComponent(r.uuid)}/read">Open in Reader</a></span>
              </div>
              <div class="actions" style="margin-top:4px">
                <input type="text" name="excerpt_range" value="${esc(r.excerpt_range ?? "")}" placeholder="Excerpt range (e.g. chap. 4, pp. 82–115)" style="flex:1;min-width:190px">
                <input type="text" name="zotero_key" list="shelf-books" placeholder="Parent shelf book Zotero key (opt.)" style="flex:1;min-width:190px">
                <input type="number" name="file_page" min="1" value="1" title="PDF file page number" style="width:68px">
                <input type="text" name="page_label" placeholder="Printed p. (opt.)" title="Printed page label at that file page" style="width:125px">
                <button type="submit" class="primary">Save as excerpt</button>
              </div>
            </form>`,
          )
          .join("")}
      </section>`
    : "";

  const paperlessErrorsHtml = work.paperless_errors.length
    ? `<section class="card">
        <h2>Paperless-ngx scan errors (${work.paperless_errors.length})</h2>
        <ul style="font-size:0.88rem">
          ${work.paperless_errors
            .map((e) => `<li style="margin-bottom:6px"><code>paperless:${e.paperless_id}</code> (${esc(e.title)}) — ${esc(e.error)}</li>`)
            .join("")}
        </ul>
      </section>`
    : "";

  const failedHtml = work.failed_urls.length
    ? `<section class="card">
        <h2>Failed URL captures</h2>
        <p class="note">Paywalled or JS-rendered pages can be saved with SingleFile in your browser and dropped above.</p>
        <ul style="font-size:0.88rem">
          ${work.failed_urls
            .map(
              (f) => `<li style="margin-bottom:8px">
                <code>${esc(f.url)}</code> — ${esc(f.error)}
                <form method="post" action="/admin/intake/dismiss" style="display:inline;margin-left:8px">
                  <input type="hidden" name="target" value="${esc(f.ident)}">
                  <button type="submit" style="padding:2px 8px;font-size:0.8rem">Dismiss</button>
                </form>
              </li>`,
            )
            .join("")}
        </ul>
      </section>`
    : "";

  const paperlessFilterLabel = [
    work.paperless.tag ? `tag "${work.paperless.tag}"` : null,
    work.paperless.doc_type ? `type "${work.paperless.doc_type}"` : null,
  ]
    .filter(Boolean)
    .join(" + ");

  const body = `<h1>readings-mcp · Intake</h1>
    <p class="sub">
      Staging collection: <code>${esc(work.staging_collection)}</code> ·
      Upload dir: <code>${esc(work.uploads.folder)}</code>
      ${work.uploads.error ? `<span style="color:var(--danger)">(${esc(work.uploads.error)})</span>` : ""} ·
      Paperless: <code>${esc(work.paperless.configured ? `${paperlessFilterLabel || "configured"} (${work.paperless.docs_total} docs)` : "off")}</code>
      ${work.paperless.error ? `<span style="color:var(--danger)">(${esc(work.paperless.error)})</span>` : ""}
    </p>

    <div class="two-col">
      <section class="card">
        <h2>Capture web URL</h2>
        <form method="post" action="/admin/intake/capture">
          <label class="note" style="display:block;margin-bottom:6px">Article, essay, newsletter, or PDF URL</label>
          <input type="url" name="url" required placeholder="https://example.org/essay" style="width:100%">
          <div class="actions">
            <button type="submit" class="primary">Capture &amp; Index</button>
            <label class="note"><input type="checkbox" name="force" value="1"> Force new snapshot</label>
          </div>
        </form>
      </section>

      <section class="card">
        <h2>Upload reading file</h2>
        <div id="dropzone">Drop .pdf, .html (SingleFile), .md, .epub, or .docx files here</div>
        <form method="post" action="/admin/intake/upload" enctype="multipart/form-data" class="actions">
          <input type="file" name="file" accept=".pdf,.html,.htm,.md,.markdown,.epub,.docx" required>
          <button type="submit" class="primary">Upload</button>
        </form>
        <div id="upload-status" class="note"></div>
      </section>
    </div>

    ${paperlessExcerptHtml}

    <section class="card">
      <h2>Intake worklist (${work.total})</h2>
      <p class="note">
        Unfiled: <strong>${work.counts.unfiled}</strong> ·
        Needs metadata: <strong>${work.counts.needs_metadata}</strong> ·
        Review: <strong>${work.counts.review}</strong> ·
        Prepared: <strong>${work.counts.prepared}</strong> ·
        Stalled: <strong>${work.counts.stalled}</strong> ·
        Filed: <strong>${work.counts.filed}</strong>
      </p>
      <form method="post" id="worklist-form">
        <div class="actions">
          <button type="submit" formaction="/admin/intake/prepare">Prepare filing</button>
          <button type="submit" formaction="/admin/intake/send" class="primary" ${work.zotero_mcp_enabled ? "" : "disabled title='READINGS_ZOTERO_MCP_URL is off'"}>File in Zotero</button>
          <button type="submit" formaction="/admin/intake/retry" ${work.zotero_mcp_enabled ? "" : "disabled"}>Retry stalled</button>
          <button type="submit" formaction="/admin/intake/mark-sent">Mark stalled sent</button>
          <button type="submit" formaction="/admin/intake/dismiss">Dismiss review</button>
          <button type="submit" formaction="/admin/intake/skip">Skip filing</button>
        </div>
        <div class="scroll">
          <table>
            <thead><tr><th style="width:28px"><input type="checkbox" id="toggle-all"></th><th>Reading</th><th style="width:120px">Status</th></tr></thead>
            <tbody>${rowsHtml}</tbody>
          </table>
        </div>
      </form>
    </section>

    ${paperlessErrorsHtml}
    ${failedHtml}`;

  return renderAdminPage(
    { title: "Intake", current: "/admin/intake", actor, notice, error, script: INTAKE_SCRIPT },
    body,
  );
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
    sendHtml(res, 200, renderIntakePage(stores, actor, notice, error), INTAKE_CSP);
    return true;
  }

  if (!pathname.startsWith("/admin/intake/") || method !== "POST") return false;

  if (!sameOrigin(req)) {
    sendJson(res, 403, { error: "Cross-site or non-same-origin POST rejected." });
    return true;
  }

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
        const result = await uploadMultipartStream(req, ct, stores, actor);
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

    const uuids = form.getAll("reading").map((r) => r.replace(/^reading:/i, "").trim()).filter(Boolean);
    const readings = uuids.map((u) => `reading:${u}`);
    const idents = uuids.map((u) => filingIdent(u));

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
      if (pathname === "/admin/intake/send") {
        fileReading(stores, { readings, actor });
      }
      const sent = await sendPrepared(stores, idents, actor, { retry: pathname === "/admin/intake/retry" });
      const okCount = sent.filter((x) => x.ok).length;
      const errs = sent.filter((x) => !x.ok).map((x) => x.error).filter(Boolean);
      if (okCount > 0) {
        tellQuotes(stores);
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

    if (pathname === "/admin/intake/excerpt") {
      const target = form.get("reading")?.trim() ?? "";
      if (!target) {
        redirect(res, `/admin/intake?error=${encodeURIComponent("Missing reading identifier.")}`);
        return true;
      }
      const excerptRange = form.get("excerpt_range")?.trim() || null;
      const zoteroKey = form.get("zotero_key")?.trim() || null;
      const pageLabel = form.get("page_label")?.trim() || null;
      const filePageRaw = form.get("file_page")?.trim() || "";
      const filePage = filePageRaw ? Number(filePageRaw) : 1;
      const unpaginated = form.get("unpaginated") === "1";

      const result = configureExcerpt(stores, {
        reading: target,
        excerpt_range: excerptRange,
        zotero_key: zoteroKey,
        file_page: pageLabel ? filePage : null,
        page_label: pageLabel,
        unpaginated,
        actor,
      });
      if (zoteroKey) tellQuotes(stores);
      const parts = [`Saved ${result.reading.reading} as shelf-book excerpt`];
      if (zoteroKey) parts.push(`linked to ${zoteroKey.toUpperCase()}`);
      if (result.labels) parts.push(`labels: ${result.labels.label_source}`);
      redirect(res, `/admin/intake?notice=${encodeURIComponent(parts.join(" · ") + ".")}`);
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
