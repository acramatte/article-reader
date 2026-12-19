import { test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import http from "node:http";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "../server.mjs";
import { userError } from "../errors.mjs";
import { contentSecurityPolicy } from "../csp.mjs";
import { MODEL_ASSETS, MODEL_REVISION, TTS_CATALOG, validateModelPath } from "../tts-catalog.mjs";
import { html } from "./fixture.mjs";
import { setTimeout as delay } from "node:timers/promises";

async function startServer(t, options = {}) {
  const server = createApp(options).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.shutdown());
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = (path, body, extra = {}) => fetch(base + path, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...extra },
    body: JSON.stringify(body),
  });
  return { server, base, post };
}

test("server exposes browser TTS config, health, and article extraction without server TTS routes", async (t) => {
  const { base, post } = await startServer(t, { fetchPage: async () => ({ html, url: "https://example.com/story" }) });
  const health = await fetch(`${base}/api/health`);
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), { status: "ok" });

  const config = await (await fetch(`${base}/api/config`)).json();
  assert.equal(config.maxTextChars, 100_000);
  assert.deepEqual(config.tts, TTS_CATALOG);

  const article = await post("/api/article", { url: "https://example.com/story" });
  assert.equal(article.status, 200);
  assert.equal((await article.json()).title, "A garden for everyone");

  assert.equal((await post("/api/tts", { text: "Hello", voice: "jane", speed: 1 })).status, 404);
  assert.equal((await post("/api/streaming", { text: "Hello", voice: "jane", speed: 1 })).status, 404);
});

test("model proxy allowlists files, streams and caches on disk, handles HEAD and rejects invalid paths/origins/upstream errors", async (t) => {
  const cacheDir = await mkdtemp(join(tmpdir(), "reader-model-cache-"));
  t.after(() => rm(cacheDir, { recursive: true, force: true }));
  const payload = Buffer.from(JSON.stringify({ ok: true, sample: "bundle" }));
  let upstreamCalls = 0;
  let failUpstream = false;

  const { base } = await startServer(t, {
    modelCacheDir: cacheDir,
    modelUpstreamBase: "https://models.example.test/rev",
    fetchModel: async (url, options) => {
      upstreamCalls++;
      assert.ok(url.startsWith("https://models.example.test/rev/"));
      if (failUpstream) return new Response("upstream down", { status: 503 });
      return new Response(options.method === "HEAD" ? null : payload, {
        status: 200,
        headers: { "Content-Length": String(payload.byteLength) },
      });
    },
  });

  // Allowlist helper returns static descriptors and rejects traversal, prototype keys, and unknown files.
  assert.equal(MODEL_ASSETS.size, 17);
  assert.equal(validateModelPath("english/bundle.json"), MODEL_ASSETS.get("english/bundle.json"));
  assert.equal(validateModelPath("english/bundle.json")?.contentType, "application/json");
  assert.equal(validateModelPath("english/voices/jane.bin")?.contentType, "application/octet-stream");
  assert.equal(validateModelPath("french/voices/estelle.bin")?.bundle, "french");
  for (const bad of [
    "../secret",
    "english/../french/bundle.json",
    "english/%2e%2e/french/bundle.json",
    "english/voices/unknown.bin",
    "english/evil.onnx",
    "english\\bundle.json",
    "__proto__",
    "constructor",
    "",
  ]) {
    assert.equal(validateModelPath(bad), null, bad);
    const res = await new Promise((resolve, reject) => {
      http.get({ host: "127.0.0.1", port: Number(new URL(base).port), path: `/api/models/${bad}` }, (response) => {
        response.resume();
        resolve(response.statusCode);
      }).on("error", reject);
    });
    assert.equal(res, 404, bad);
  }

  // Cross-origin blocked.
  const cross = await fetch(`${base}/api/models/english/bundle.json`, { headers: { Origin: "https://evil.example" } });
  assert.equal(cross.status, 403);

  // HEAD works without populating cache.
  const head = await fetch(`${base}/api/models/english/bundle.json`, { method: "HEAD" });
  assert.equal(head.status, 200);
  assert.equal(head.headers.get("content-length"), String(payload.byteLength));
  assert.equal(head.headers.get("cache-control"), "public, max-age=31536000, immutable");
  assert.equal(head.headers.get("x-content-type-options"), "nosniff");
  assert.equal(upstreamCalls, 1);

  // First GET streams and writes cache.
  const first = await fetch(`${base}/api/models/english/bundle.json`);
  assert.equal(first.status, 200);
  assert.equal(first.headers.get("content-type"), "application/json");
  assert.equal(first.headers.get("cross-origin-resource-policy"), "same-origin");
  assert.deepEqual(Buffer.from(await first.arrayBuffer()), payload);
  assert.equal(upstreamCalls, 2);
  const cachedFile = await readFile(join(cacheDir, MODEL_REVISION, "english/bundle.json"));
  assert.deepEqual(cachedFile, payload);

  // Second GET hits disk cache without calling upstream.
  const second = await fetch(`${base}/api/models/english/bundle.json`);
  assert.equal(second.status, 200);
  assert.deepEqual(Buffer.from(await second.arrayBuffer()), payload);
  assert.equal(upstreamCalls, 2);

  // Upstream failure returns bounded 502 without leaking upstream details.
  failUpstream = true;
  const failed = await fetch(`${base}/api/models/french/bundle.json`);
  assert.equal(failed.status, 502);
  const problem = await failed.json();
  assert.equal(problem.error, "Could not fetch voice model asset.");
  assert.doesNotMatch(problem.error, /models\.example\.test|upstream down/);
});

test("model proxy falls back to pass-through streaming when cacheDir is unwritable", async (t) => {
  const payload = Buffer.from("wasm-bytes");
  const { base } = await startServer(t, {
    modelCacheDir: "/dev/null/not-a-directory",
    fetchModel: async () => new Response(payload, { status: 200, headers: { "Content-Length": String(payload.length) } }),
  });
  const res = await fetch(`${base}/api/models/english/mimi_init.bin`);
  assert.equal(res.status, 200);
  assert.deepEqual(Buffer.from(await res.arrayBuffer()), payload);
});

test("model proxy ignores compressed Content-Length when upstream sends Content-Encoding", async (t) => {
  const { gzipSync } = await import("node:zlib");
  const cacheDir = await mkdtemp(join(tmpdir(), "reader-model-gzip-"));
  t.after(() => rm(cacheDir, { recursive: true, force: true }));
  const payload = Buffer.from(JSON.stringify({ ok: true, padding: "compressible ".repeat(200) }));
  const compressed = gzipSync(payload);
  assert.ok(compressed.byteLength < payload.byteLength);
  let upstreamCalls = 0;
  let seenAcceptEncoding = null;
  const upstream = http.createServer((req, res) => {
    upstreamCalls++;
    seenAcceptEncoding = req.headers["accept-encoding"] ?? null;
    res.writeHead(200, {
      "Content-Type": "application/json",
      "Content-Encoding": "gzip",
      "Content-Length": String(compressed.byteLength),
    });
    res.end(compressed);
  }).listen(0, "127.0.0.1");
  await once(upstream, "listening");
  t.after(() => new Promise((resolve) => upstream.close(resolve)));

  const { base } = await startServer(t, {
    modelCacheDir: cacheDir,
    modelUpstreamBase: `http://127.0.0.1:${upstream.address().port}`,
  });

  const first = await fetch(`${base}/api/models/english/bundle.json`);
  assert.equal(first.status, 200);
  assert.equal(seenAcceptEncoding, "identity");
  assert.equal(first.headers.get("content-length"), null);
  assert.deepEqual(Buffer.from(await first.arrayBuffer()), payload);
  assert.equal(upstreamCalls, 1);

  const cachedFile = await readFile(join(cacheDir, MODEL_REVISION, "english/bundle.json"));
  assert.deepEqual(cachedFile, payload);

  const second = await fetch(`${base}/api/models/english/bundle.json`);
  assert.equal(second.status, 200);
  assert.equal(second.headers.get("content-length"), String(payload.byteLength));
  assert.deepEqual(Buffer.from(await second.arrayBuffer()), payload);
  assert.equal(upstreamCalls, 1);
});

test("API validates requests, body bounds, and cross-origin protections", async (t) => {
  const { post } = await startServer(t);
  assert.equal((await post("/api/article", {})).status, 400);
  assert.equal((await post("/api/article", { url: "https://example.com", padding: "x".repeat(150_000) })).status, 413);
  const local = await post("/api/article", { url: "http://localhost" });
  assert.equal(local.status, 400);
  assert.match((await local.json()).error, /not allowed/);
  const file = await post("/api/article", { url: "file:///etc/passwd" });
  assert.equal(file.status, 400);
  assert.equal((await file.json()).error, "Only HTTP/HTTPS URLs on standard ports without credentials are supported.");
  assert.equal((await post("/api/article", {}, { Origin: "https://evil.example" })).status, 403);
});

test("unexpected errors return generic messages, while extraction errors stay user-facing", async (t) => {
  const lines = [];
  const consoleError = console.error;
  t.after(() => { console.error = consoleError; });
  console.error = (...parts) => lines.push(parts.join(" "));
  const { base, post } = await startServer(t, { staticDir: "dist" });
  for (const path of ["/a%00b", "/a%zzb"]) {
    const response = await fetch(base + path);
    const problem = await response.json();
    assert.equal(response.status, 400);
    assert.equal(problem.error, "The request could not be completed.");
    assert.match(lines.at(-1), new RegExp(`^GET ${path} `), "details are logged server-side");
    assert.doesNotMatch(problem.error, /workspace|dist|Received|URI/);
  }
  const extraction = await startServer(t, { fetchPage: async () => ({ html: "<html><p>x</p></html>", url: "https://example.com/story" }) });
  const article = await extraction.post("/api/article", { url: "https://example.com/story" });
  assert.equal(article.status, 422);
  assert.match((await article.json()).error, /readable|enough/);
  const timeout = await startServer(t, { fetchPage: async () => { throw Object.assign(new DOMException("hung", "TimeoutError")); } });
  const expired = await timeout.post("/api/article", { url: "https://example.com/story" });
  assert.equal(expired.status, 400);
  assert.equal((await expired.json()).error, "The request timed out.");
  assert.equal(userError("ok", 418).status, 418);
});

function requestAs(server, host, path, { method = "GET", body, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const request = http.request({
      host: "127.0.0.1", port: server.address().port, path, method,
      headers: { Host: host, ...(body ? { "Content-Type": "application/json" } : {}), ...headers },
    }, (response) => {
      let text = "";
      response.on("data", piece => { text += piece; }).on("end", () => resolve({ status: response.statusCode, text, headers: new Headers(response.headers) }));
    });
    request.on("error", reject);
    request.end(body && JSON.stringify(body));
  });
}

test("DNS-rebinding host names are rejected; IP literals, localhost and ALLOWED_HOSTS names are served", async (t) => {
  const { server } = await startServer(t, {
    allowedHosts: ["reader.vpn"],
    staticDir: "public",
    fetchPage: async () => ({ html, url: "https://example.com/story" }),
  });
  const rebound = { headers: { Origin: "http://rebind.attacker.example:8084" } };
  for (const [path, options] of [["/api/config", rebound], ["/api/models/english/bundle.json", rebound],
    ["/api/article", { ...rebound, method: "POST", body: { url: "https://example.com/story" } }]]) {
    const response = await requestAs(server, "rebind.attacker.example:8084", path, options);
    assert.equal(response.status, 403, path);
    assert.match(response.text, /ALLOWED_HOSTS/);
  }
  for (const host of ["127.0.0.1:3001", "10.0.0.1:8084", "[::1]:3001", "localhost:5173", "reader.vpn"]) {
    assert.equal((await requestAs(server, host, "/api/config")).status, 200, host);
  }
  for (const host of ["evil.example@127.0.0.1", "1.2.3.4.nip.io", "reader.vpn.attacker.example"]) {
    assert.equal((await requestAs(server, host, "/api/config")).status, 403, host);
  }
  let status;
  await server.listeners("request")[0]({ url: "/api/config", method: "GET", headers: {} },
    { setHeader() {}, writeHead(code) { status = code; }, end() {} });
  assert.equal(status, 403);
});

test("one article is extracted at a time; others are told to retry", async (t) => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const { post } = await startServer(t, { fetchPage: async () => { await gate; return { html, url: "https://example.com/story" }; } });
  const first = post("/api/article", { url: "https://example.com/story" });
  await delay(50);
  const busy = await post("/api/article", { url: "https://example.com/other" });
  assert.equal(busy.status, 429);
  assert.equal(busy.headers.get("Retry-After"), "2");
  release();
  assert.equal((await first).status, 200);
  assert.equal((await post("/api/article", { url: "https://example.com/story" })).status, 200);
});

test("static responses carry exact strict CSP, nosniff, CORP, and WASM/MJS/WAV MIME types", async (t) => {
  const staticDir = await mkdtemp(join(tmpdir(), "reader-static-"));
  await mkdir(join(staticDir, "assets"));
  await mkdir(join(staticDir, "ort"));
  await Promise.all([
    writeFile(join(staticDir, "index.html"), "<!doctype html><title>Reader</title>"),
    writeFile(join(staticDir, "assets/main.js"), "export {};"),
    writeFile(join(staticDir, "ort/ort.mjs"), "export {};"),
    writeFile(join(staticDir, "ort/ort.wasm"), Buffer.from([0x00, 0x61, 0x73, 0x6d])),
    writeFile(join(staticDir, "silence.wav"), Buffer.from("RIFF")),
    writeFile(join(staticDir, "favicon.svg"), '<svg xmlns="http://www.w3.org/2000/svg"/>'),
  ]);
  t.after(() => rm(staticDir, { recursive: true, force: true }));
  const { base, post, server } = await startServer(t, { staticDir });
  const directives = [
    "default-src 'none'",
    "script-src 'self' 'wasm-unsafe-eval'",
    "worker-src 'self'",
    "style-src 'self'",
    "img-src 'self'",
    "media-src 'self'",
    "connect-src 'self'",
    "form-action 'none'",
    "base-uri 'none'",
    "frame-ancestors 'none'",
    "object-src 'none'",
    "require-trusted-types-for 'script'",
    "trusted-types tts-worker",
  ];
  assert.equal(contentSecurityPolicy, directives.join("; "));
  for (const [path, mime, immutable] of [
    ["/", "text/html", false],
    ["/assets/main.js", "text/javascript", true],
    ["/ort/ort.mjs", "text/javascript", true],
    ["/ort/ort.wasm", "application/wasm", true],
    ["/silence.wav", "audio/wav", false],
    ["/favicon.svg", "image/svg+xml", false],
  ]) {
    const res = await fetch(base + path);
    assert.equal(res.status, 200, path);
    assert.equal(res.headers.get("content-type"), mime, path);
    assert.equal(res.headers.get("content-security-policy"), contentSecurityPolicy, path);
    assert.equal(res.headers.get("x-content-type-options"), "nosniff", path);
    assert.equal(res.headers.get("cross-origin-resource-policy"), "same-origin", path);
    if (immutable) assert.equal(res.headers.get("cache-control"), "public, max-age=31536000, immutable", path);
  }
  assert.equal((await fetch(base + "/missing.html")).status, 404);
  assert.equal((await fetch(base + "/api/health")).headers.get("x-content-type-options"), "nosniff");
  assert.equal((await post("/api/article", {})).headers.get("x-content-type-options"), "nosniff");
  assert.equal((await requestAs(server, "evil.example", "/api/health")).headers.get("x-content-type-options"), "nosniff");
});
