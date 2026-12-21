# Development and checks

For prerequisites and quick start, see the [reader README](../README.md#quick-start). See [architecture](architecture.md) for the system design and [experiments](experiments.md) for historical evidence.

## Development servers

Start Node and Vite in separate terminals:

```sh
npm run backend
npm run dev
```

Open **http://localhost:5173**. Vite serves the UI and `/ort/` WASM runtime files directly from `node_modules/onnxruntime-web/dist/`, and proxies `/api` to the Node backend at `127.0.0.1:3001`. If you change backend `PORT`, set `READER_BACKEND_PORT` to the same value when starting Vite.

## Backend configuration

Set these environment variables on the **Node backend**, not Vite. `npm test` checks that this table lists every variable the backend reads, with the code's defaults:

| Variable | Default | Purpose |
| --- | --- | --- |
| `PORT` | `3001` | Reader backend port. |
| `HOST` | `127.0.0.1` | Reader backend bind address. |
| `ALLOWED_HOSTS` | Unset | Comma-separated host names the reader answers to, besides IP addresses and `localhost` (always allowed). Other `Host` headers get 403, blocking DNS-rebinding pages. |
| `MODEL_CACHE_DIR` | OS temporary directory (`article-reader-models`) | Writable directory where the server caches allowlisted Pocket TTS ONNX model files fetched from `MODEL_UPSTREAM_BASE`. Falls back to pass-through streaming if unwritable. |
| `MODEL_UPSTREAM_BASE` | Pinned Hugging Face URL (`justdataplz/pocket-tts-web`) | Base URL for the allowlisted ONNX model bundles served through `/api/models/*`. |

`/api/config` exposes only public catalog metadata (`engine`, `name`, `revision`, `modelBaseUrl`, `voices`, and `maxTextChars`).

## Tests

```sh
npm test
npm run build
```

Unit/integration tests cover article extraction and SSRF protections, speech preparation and chunking, SentencePiece tokenization and token-budget splitting, PTS1/PKV1 binary parsers and KV-delta scattering, WSOLA pitch-preserving time stretching, `BrowserPlayer` state machine and gapless scheduling, `PlaybackBookmark` validation, `server.mjs` and `/api/models/*` proxying/caching, CSP and Trusted Types rules, packaging (`Dockerfile`, `.dockerignore`, `compose.yaml`), and guide links.

`scripts/check-commits.mjs` holds the commit, branch, and pull-request conventions; run it by hand with `node scripts/check-commits.mjs origin/main HEAD`.

For browser tests under the production CSP:

```sh
npx playwright install chromium
npm run test:browser
```

The browser suite starts dedicated servers on UI port 5197 and backend port 3017; override them with `READER_UI_PORT` and `READER_BACKEND_PORT`. Traces and screenshots go to `.ui-review/playwright/`. Synthetic UI tests mock the TTS worker module under the real CSP; real end-to-end tests load actual Pocket TTS ONNX weights through `/api/models/*` and verify English (`jane`, `michael`) and French (`estelle`) playback, warm startup latency, multi-chunk continuity, text normalization, and mobile layout.

## Releases

[release-please](https://github.com/googleapis/release-please) reads the conventional commits on `main` and keeps one release pull request open that bumps the version in `package.json` and writes `CHANGELOG.md`: `fix` makes a patch release, `feat` a minor one, and `!` or a `BREAKING CHANGE:` footer a major one; `refactor`, `docs`, `test` and `chore` commits are left out. Squash or rebase-merge that pull request (no merge commits) to tag `vX.Y.Z` and publish the GitHub release; `.github/workflows/release.yml` then tags the release commit's tested GHCR image `sha-<commit>` as `vX.Y.Z` too. It runs after the Container workflow succeeds on `main`, so CI does not run on the release pull request itself, and it holds the release until the release commit's own Container run has succeeded: if a newer push cancelled that run, or it failed, re-run it (`gh run rerun <run-id>`) to release. To backfill or retry the image tag of an existing release, run it by hand: `gh workflow run release.yml -f tag=vX.Y.Z`. The release state lives in `release-please-config.json` and `.release-please-manifest.json`.

## Manual pronunciation regression check

`scripts/pronunciation.mjs` and `tests/pronunciation.test.mjs` retain the offline WER scoring helper and tests. Running Whisper against synthesized clips requires supplying WAVs generated externally or locally because the standalone Python TTS services were removed.
