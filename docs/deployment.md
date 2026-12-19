# Private VPS deployment

## Architecture and scope

The reader container serves the production frontend, the `onnxruntime-web` WASM runtime (`/ort/`), Node article extraction (`/api/article`), and the allowlisted same-origin model proxy (`/api/models/*`). It includes no FFmpeg, no Python service, no hosted TTS endpoint, and no provider credentials. All synthesis runs locally in the user’s browser.

## Build and verify locally

- `npm test`
- `npm run build`
- `docker build -t article-reader:local .`
- `node scripts/smoke-container.mjs article-reader:local`
- Optional real network extraction: `node scripts/smoke-container.mjs article-reader:local https://www.paulgraham.com/greatwork.html`

The smoke test runs the container under production hardening/resource limits and verifies `/api/health`, non-root execution (UID 1000), built UI assets, `/api/config`, `/ort/ort-wasm-simd-threaded.wasm` (`application/wasm`), `/silence.wav`, and SSRF rejection.

## Prepare the VPS

Use a separate Compose project, `article-reader`. Suggested reader address is `10.0.0.1:8084`; confirm port 8084 is free and `10.0.0.1` is assigned by WireGuard before starting Compose.

Set these Compose interpolation variables in the deployment directory's `.env` or shell:

- `READER_IMAGE`: full published image reference (required).
- `READER_PORT`: optional, defaults to 8084.

`compose.yaml` mounts a dedicated 300-MiB `/models` tmpfs owned by UID 1000 (plus a 16-MiB `/tmp` tmpfs) so both the English and French INT8 bundles (~115 MB each plus voices) stay cached server-side after the first fetch. If disk/tmpfs fills, `model-assets.mjs` gracefully streams files directly without failing requests.

The service runs non-root, read-only, without Linux capabilities, with `no-new-privileges`, bounded logs, and limits of 768 MiB / one CPU / 128 PIDs.

## VPN-only access and plain HTTP

`compose.yaml` publishes only on `10.0.0.1`. `npm test` validates this through `docker compose config`. Because `http://10.0.0.1:8084` is not a browser secure context, browser caching uses IndexedDB, audio scheduling uses `AudioBufferSourceNode`, and WASM runs single-threaded (`numThreads = 1`) — no HTTPS or COOP/COEP headers are required.
