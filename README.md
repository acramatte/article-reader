# Article Reader

Turn an online article into something you can listen to. Paste a link, choose a voice and speed, and listen while walking, cooking, or doing something other than looking at a screen. You can also paste text directly.

<p align="center">
  <img src="docs/demo/article-reader-mobile.gif" width="390" alt="Article Reader mobile demo: paste a URL, start narration, pause and resume, scroll the extracted article, and stop playback." />
</p>

*Historical UI demo recorded with the removed server-side Kokoro backend; the current reader runs Pocket TTS directly in the browser.*

## Current features

- **URL-first reading:** extract the article with Mozilla Readability, or paste text when extraction fails.
- **In-browser Pocket TTS:** neural text-to-speech runs inside a browser Web Worker using ONNX Runtime WebAssembly (`onnxruntime-web/wasm`). No hosted TTS server, FFmpeg encoder, or provider token is required.
- **Low-latency gapless playback:** adaptive Mimi batching (`4, 6, 8, 12` frames starting at 320 ms audio), background voice preloading, and sample-accurate Web Audio `AudioBufferSourceNode` scheduling keep audio playing continuously across chunks.
- **English and French voices:** Jane (American English female), Michael (American English male), and Estelle (French female).
- **Adjustable speed:** 0.8–2× pitch-preserving WSOLA time-stretch in the browser. Choose a voice matching the text’s language; narration does not translate it.
- **Sentence highlighting:** follow the narrated sentence, with article-panel auto-scroll that pauses when you scroll manually. Timing is approximate; highlighting needs browser CSS Custom Highlight support.
- **Reload recovery:** saves the article/text, selected voice, speed, chunk index, and position in browser storage so reloading offers explicit **Resume** without losing your place.
- **Same-origin delivery:** model assets are proxied and disk-cached by the Node server under `/api/models/*` and persisted in the browser’s IndexedDB so the strict same-origin CSP holds even on plain-HTTP WireGuard VPN links.

## Quick start

Requirements: **Node 24** (`.nvmrc` pins the exact version CI and the image use). Run from the project root.

```sh
npm ci --include=dev
npm run build
npm start
```

Open **http://127.0.0.1:3001**, paste a link, and click **Read**. If extraction fails, choose **Paste text instead**. The first visit downloads and caches the selected language bundle (~115 MB) in IndexedDB; later visits load from cache and preload in the background.

For hot-reload development, [run Node and Vite separately](docs/development.md#development-servers).

## Limits and safe hosting

- JS-heavy or paywalled pages may not extract; inline ads or consent text can remain. Only public HTTP/HTTPS article URLs are accepted.
- Speech preparation is deliberately limited to English and French. There is no French male voice, translation, or guaranteed pronunciation of every number, identifier, or abbreviation.
- Synthesis performance depends on the user’s device CPU (single-threaded WASM so plain HTTP VPN works without cross-origin isolation).
- Saved bookmarks and the **Recently read** history (last 20 extracted articles, with their text) live in `localStorage` for one playback tab; cross-tab coordination and offline article extraction are not provided.

**Do not expose the app publicly as-is.** It has no built-in user authentication or per-user rate limits. Keep the reader behind a VPN or another access-control layer. The reader answers only to IP literals, `localhost`, and names listed in `ALLOWED_HOSTS` (blocking DNS-rebinding pages), and serves a strict Content-Security-Policy, including in development. See the [deployment runbook](docs/deployment.md).

## Documentation

Start with the [documentation map](docs/README.md). Technical detail lives outside this README:

- [Plain-language visual guide](docs/how-it-works.html): historical overview of the article-to-audio journey.
- [Architecture](docs/architecture.md): context, components, runtime sequences, security policy, decisions, and risks.
- [Development and configuration](docs/development.md): environment variables, tests, and pronunciation checks.
- [Deployment](docs/deployment.md): container packaging, WireGuard access controls, and rollout.
- [Experiments and benchmarks](docs/experiments.md): historical decisions and evidence ledger.
