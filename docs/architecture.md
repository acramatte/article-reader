# Architecture

Article Reader turns extracted web articles or pasted text into English or French narration entirely inside the user’s browser. Listening starts before the whole article is synthesized, uses sample-accurate Web Audio scheduling for gapless playback, keeps the displayed article unchanged while speech preparation improves pronunciation, and persists recovery state locally.

## 1. Constraints

- **Browser-owned synthesis:** Pocket TTS runs across two pipelined Module Web Workers via `onnxruntime-web/wasm` (`numThreads = 1` each) connected over a `MessageChannel` — `tts-worker.mjs` for text conditioning/flow LM and `mimi-worker.mjs` for Mimi audio decoding & WSOLA time-stretching — using pinned 6-layer INT8 KV-delta ONNX bundles (`justdataplz/pocket-tts-web` at commit `6b4b63629eade4a8fe97304421305ebe1d3e0deb`).
- **Plain-HTTP VPN compatibility:** No `SharedArrayBuffer`, `AudioWorklet`, `Cache API`, or `WebGPU` is required. Persistent browser caching uses **IndexedDB** (`model-cache.mjs`), playback uses `AudioBufferSourceNode`, and mobile Media Session / iOS mute-switch keep-alive uses a looping same-origin `/silence.wav` `<audio>` element.
- **Same-origin delivery:** The Node server proxies and disk-caches allowlisted model files under `/api/models/*` and serves `onnxruntime-web` WASM files under `/ort/`. No external origins are permitted by CSP.
- **Strict security:** Host allowlist (`ALLOWED_HOSTS`), SSRF-protected isolated extraction worker (`isolate.mjs`), strict CSP with `'wasm-unsafe-eval'` and `trusted-types tts-worker` (`createScriptURL` only — no `createHTML`).

## 2. Context and scope

```mermaid
flowchart LR
    User[Reader] --> Browser[Browser UI, Web Audio and Workers]
    Browser -->|Same-origin /api/article, /api/config, /api/models/*| Reader[Node reader server]
    Browser -->|Persistent cache| IDB[(IndexedDB)]
    Reader -->|Validated HTTP/HTTPS fetch| Article[Public article website]
    Reader -->|Allowlisted model proxy and disk cache| HF[Hugging Face model files]
```

## 3. Building block view

- **`server.mjs`:** Serves static assets (with `.wasm` as `application/wasm`, `.mjs` as `text/javascript`, `.wav` as `audio/wav`), `/api/health`, `/api/config`, `/api/article`, and `/api/models/*`.
- **`model-assets.mjs`:** Streams and atomically caches allowlisted model files validated by `tts-catalog.mjs` under `MODEL_CACHE_DIR`.
- **`article.mjs` + `isolate.mjs` + `isolated-worker.mjs`:** Safe public URL fetch (DNS pinning, redirect revalidation) and bounded JSDOM/Readability parsing in a worker thread.
- **`tts-catalog.mjs`:** Defines the pinned revision, voice catalog (`jane`, `michael`, `estelle`), and strict model path allowlist.
- **`tts-worker.mjs` + `mimi-worker.mjs` + `tts-engine.mjs`:** Two pipelined module workers connected by a `MessageChannel` running `onnxruntime-web/wasm` inference (`tts-worker.mjs` for text conditioning/flow LM and `mimi-worker.mjs` for Mimi audio decoding & WSOLA time-stretching), reusing `chunks.mjs`, `speech-text.mjs`, and `number-words.mjs`, with `sentencepiece.mjs`, `pocket-tts-binary.mjs`, `time-stretch.mjs`, and `model-cache.mjs`.
- **`browser-player.mjs`:** Phase state machine (`loading`, `generating`, `playing`, `paused`, `stopping`, `stopped`, `finished`, `error`, `disposed`), synchronous mobile audio unlock, sample-accurate `AudioBufferSourceNode` scheduler, rebuffer hysteresis, backpressure demand reporting, Media Session controls, and `PlaybackBookmark` recovery.
- **`narration-highlight.mjs`:** CSS Custom Highlight API sentence follower synchronized with `BrowserPlayer.position()`.
- **`reader-mode.mjs`:** Pure page-mode and status view derivation, including model download/loading progress.
- **`public/article-history.js`:** `ArticleHistory`, the **Recently read** list: up to 20 extracted articles (URL, title, byline, text) in `localStorage`, most recently read first, deduplicated by URL, evicting the oldest when storage is full. Reopening one narrates its stored text without calling `/api/article`.

## 4. Runtime flow

1. On page load, `main.js` fetches `/api/config`, configures `BrowserTtsEngine`, restores any valid bookmark paused, and silently preloads the selected voice bundle in the background.
2. When the user clicks **Read** or **Read text**, `main.js` synchronously calls `session.unlockAudio()` inside the click/submit gesture before any `await`.
3. For URL reads, Node extracts the article via `/api/article`, and `main.js` adds it to the **Recently read** history. Picking a history entry skips this step.
4. `tts-worker.mjs` runs `planNarration(text, { language, firstLimit: 500, limit: 500, packLimit: 180 })`, posts the sentence ranges immediately, ensures the model/voice is loaded (compiling flow and Mimi sessions in parallel across the two workers), greedily packs sentences and clauses up to the bundle's `meta.max_tokens` (`50`, counting worst-case capitalization/punctuation variants, keeping abbreviations fused, using native `framesAfterEos` on terminal sub-chunks and `5` on non-terminal splits, and treating paragraph ends as terminal boundaries), yields macrotasks between steps for immediate Stop/Restart cancellation, and streams latent batches (`[6, 6, 6, 8]` frames on the first sub-chunk, `8` thereafter) over the `MessageChannel` to `mimi-worker.mjs`. `mimi-worker.mjs` decodes PCM, trims excess leading and cross-batch trailing silence, inserts boundary-calibrated pauses (`0.38 s` terminal, `0.14 s` clause, `0 s` continuation), stretches audio via stateful WSOLA when `speed !== 1`, and transfers PCM buffers zero-copy to the main thread.
5. `browser-player.mjs` holds a brief `0.6 s` initial pre-buffer (of trimmed speech), schedules buffers seamlessly back-to-back (`nextStartTime += buffer.duration`), and sends rolling buffer depth (`demand`) to pause worker generation above 30 seconds buffered ahead and resume below 20 seconds.
6. Explicit **Stop** halts both workers immediately, tears down audio nodes, and clears the bookmark. Reload restores the saved bookmark paused at its saved chunk index and position.

## 5. Speech preparation and text normalization

`speech-text.mjs` and `number-words.mjs` are reused verbatim inside `tts-worker.mjs` (with a `RegExp.escape` fallback for older mobile browsers and Node 22). Default `planNarration` limits remain unchanged so all normalization and chunking tests specify the exact behavior.

## 6. Security posture

- `csp.mjs` sets `default-src 'none'`, `script-src 'self' 'wasm-unsafe-eval'`, `worker-src 'self'`, `style-src 'self'`, `img-src 'self'`, `media-src 'self'`, `connect-src 'self'`, `require-trusted-types-for 'script'`, and `trusted-types tts-worker`.
- `tts-engine.mjs` creates the sole Trusted Types policy `"tts-worker"`, exposing only `createScriptURL` and rejecting cross-origin URLs. No `createHTML` policy exists.
- `server.mjs` enforces `ALLOWED_HOSTS`, `X-Content-Type-Options: nosniff`, `Cross-Origin-Resource-Policy: same-origin`, and same-origin checks on `POST` and `/api/models/*`.
