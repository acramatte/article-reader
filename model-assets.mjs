import { createReadStream } from "node:fs";
import { mkdir, open, rename, rm, stat } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { once } from "node:events";
import { DEFAULT_MODEL_UPSTREAM, MODEL_REVISION, MODEL_ASSETS } from "./tts-catalog.mjs";
import { userError } from "./errors.mjs";

const HEADER_TIMEOUT_MS = 30_000;

export function createModelAssets({
  cacheDir = process.env.MODEL_CACHE_DIR || join(tmpdir(), "article-reader-models"),
  upstreamBase = process.env.MODEL_UPSTREAM_BASE || DEFAULT_MODEL_UPSTREAM,
  fetchImpl = fetch,
} = {}) {
  const base = upstreamBase.replace(/\/+$/, "");
  const routes = new Map(
    [...MODEL_ASSETS.entries()].map(([key, asset]) => [
      key,
      {
        asset,
        cachedPath: join(cacheDir, MODEL_REVISION, asset.relativePath),
        upstreamUrl: `${base}/${asset.relativePath}`,
      },
    ]),
  );

  async function serveCached(cachedPath, method, response, headers) {
    let info;
    try {
      info = await stat(cachedPath);
      if (!info.isFile()) return false;
    } catch {
      return false;
    }
    response.writeHead(200, { ...headers, "Content-Length": String(info.size) });
    if (method === "HEAD") {
      response.end();
      return true;
    }
    const stream = createReadStream(cachedPath);
    const abortStream = () => stream.destroy();
    response.on("close", abortStream);
    stream.on("error", () => { if (!response.destroyed) response.destroy(); });
    stream.on("close", () => response.off("close", abortStream));
    stream.pipe(response);
    return true;
  }

  async function openTempFile(cachedPath) {
    const tmpPath = `${cachedPath}.${process.pid}.${randomUUID()}.tmp`;
    try {
      await mkdir(dirname(cachedPath), { recursive: true, mode: 0o700 });
      const handle = await open(tmpPath, "wx", 0o600);
      return { tmpPath, handle };
    } catch {
      return null;
    }
  }

  async function handle(url, request, response, json, signal) {
    if (!url.pathname.startsWith("/api/models/")) return false;
    if (request.method !== "GET" && request.method !== "HEAD") {
      json(405, { error: "Method not allowed." });
      return true;
    }
    const method = request.method === "HEAD" ? "HEAD" : "GET";
    const rawPath = (request.url || "").split("?")[0];
    const key = rawPath.startsWith("/api/models/") ? rawPath.slice("/api/models/".length) : "";
    const entry = routes.get(key);
    if (!entry) {
      json(404, { error: "Model asset not found." });
      return true;
    }
    const { asset, cachedPath, upstreamUrl } = entry;
    const headers = {
      "Content-Type": asset.contentType,
      "Cache-Control": "public, max-age=31536000, immutable",
      "X-Content-Type-Options": "nosniff",
      "Cross-Origin-Resource-Policy": "same-origin",
    };
    if (await serveCached(cachedPath, method, response, headers)) return true;

    const headerController = new AbortController();
    const headerTimer = setTimeout(() => headerController.abort(new DOMException("Model download timed out.", "TimeoutError")), HEADER_TIMEOUT_MS);
    headerTimer.unref?.();
    const upstreamSignal = signal ? AbortSignal.any([signal, headerController.signal]) : headerController.signal;
    let upstream;
    try {
      upstream = await fetchImpl(upstreamUrl, {
        method,
        headers: { "Accept-Encoding": "identity" },
        redirect: "follow",
        signal: upstreamSignal,
      });
    } catch (error) {
      clearTimeout(headerTimer);
      if (signal?.aborted) return true;
      throw userError("Could not fetch voice model asset.", 502);
    }
    clearTimeout(headerTimer);

    if (!upstream.ok) {
      await upstream.body?.cancel();
      throw userError("Could not fetch voice model asset.", 502);
    }

    const rawLength = upstream.headers.get("content-length");
    const hasContentEncoding = Boolean(upstream.headers.get("content-encoding"));
    const expectedLength = !hasContentEncoding && rawLength && /^\d+$/.test(rawLength) ? Number(rawLength) : null;
    if (expectedLength !== null) headers["Content-Length"] = String(expectedLength);

    if (method === "HEAD") {
      await upstream.body?.cancel();
      response.writeHead(200, headers);
      response.end();
      return true;
    }

    const temp = await openTempFile(cachedPath);
    let cacheOk = Boolean(temp);
    let bytesWritten = 0;
    let completed = false;
    let tempFinalized = false;
    const finalizeTemp = async () => {
      if (!temp || tempFinalized) return;
      tempFinalized = true;
      await temp.handle.close().catch(() => {});
      if (completed && cacheOk && (expectedLength === null || bytesWritten === expectedLength)) {
        await rename(temp.tmpPath, cachedPath).catch(() => rm(temp.tmpPath, { force: true }).catch(() => {}));
      } else {
        await rm(temp.tmpPath, { force: true }).catch(() => {});
      }
    };
    let pending = null;
    try {
      response.writeHead(200, headers);
      response.flushHeaders?.();
      for await (const chunk of upstream.body ?? []) {
        if (signal?.aborted) return true;
        if (pending !== null) {
          if (!response.write(pending)) {
            await once(response, "drain", signal ? { signal } : undefined);
          }
        }
        if (cacheOk && temp) {
          try {
            let offset = 0;
            while (offset < chunk.byteLength) {
              const written = await temp.handle.write(chunk, offset, chunk.byteLength - offset, bytesWritten);
              if (!written.bytesWritten) throw new Error("Short cache write.");
              offset += written.bytesWritten;
              bytesWritten += written.bytesWritten;
            }
          } catch {
            cacheOk = false;
          }
        }
        pending = chunk;
      }
      if (!signal?.aborted) {
        completed = true;
        await finalizeTemp();
        if (pending) response.end(pending);
        else response.end();
      }
    } catch {
      if (!response.destroyed) response.destroy();
      return true;
    } finally {
      await finalizeTemp();
    }
    return true;
  }

  return { handle, cacheDir, upstreamBase: base };
}
