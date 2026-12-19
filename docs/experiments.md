# Experiments and decision evidence

This ledger maps decisions to their evidence. See [architecture](architecture.md) for the current design and [development](development.md) for repeatable commands.

## In-browser Pocket TTS (ONNX/WASM): adopted

**Status / decision:** Promoted to replace server-side Pocket TTS/Kokoro inference and FFmpeg streaming. The reader now executes 6-layer INT8 KV-delta Pocket TTS ONNX models (`justdataplz/pocket-tts-web` at commit `6b4b63629eade4a8fe97304421305ebe1d3e0deb`) directly inside a dedicated Module Web Worker via `onnxruntime-web/wasm` (`numThreads = 1`). Model binaries are proxied same-origin via `/api/models/*` and cached in IndexedDB. Audio plays gaplessly via Web Audio `AudioBufferSourceNode` scheduling with adaptive `[4, 6, 8, 12]` Mimi batching, stateful WSOLA speed adjustment, and `/silence.wav` keep-alive for mobile Media Session compatibility.

## Removed server-side streaming and inference services: historical

**Status / decision:** Removed after switching to in-browser synthesis. The prior architecture ran Pocket TTS (default) or optional Kokoro in separate Python CPU containers and encoded complete WAV chunks into a growing MP3 with FFmpeg. Historical records remain in [streaming spike notes](streaming-spike.md) and git history; they no longer describe current runtime behavior.

## Pronunciation preparation: diagnostic protocol

The offline WER scoring helper (`scripts/pronunciation.mjs`) and unit tests (`tests/pronunciation.test.mjs`) remain. Text normalization rules (`speech-text.mjs`, `number-words.mjs`) are unchanged and reused directly in the browser worker.
