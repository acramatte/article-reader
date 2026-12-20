import * as ort from "onnxruntime-web/wasm";
import { planNarration } from "./chunks.mjs";
import { SentencePieceTokenizer, classifyBoundary, prepareBundleText, splitByTokenBudget } from "./sentencepiece.mjs";
import { applyKvDelta, initLayerKvFromVoice, parseVoiceKv } from "./pocket-tts-binary.mjs";
import { fetchCachedAsset } from "./model-cache.mjs";
import { MAX_TEXT_CHARS } from "./tts-catalog.mjs";

const isWorker = typeof self !== "undefined" && typeof self.addEventListener === "function";

if (isWorker) {
  ort.env.wasm.wasmPaths = {
    mjs: new URL("/ort/ort-wasm-simd-threaded.mjs", self.location.origin).href,
  };
  ort.env.wasm.proxy = false;
  ort.env.wasm.numThreads = 1;
  ort.env.logLevel = "error";
}

const SENTENCE_PAUSE_CHARS = 12;
const FIRST_CHUNK_LIMIT = 500;
const CHUNK_LIMIT = 500;
const CHUNK_PACK_LIMIT = 180;
const DEFAULT_MAX_TOKENS_PER_SUBCHUNK = 50;
const PAUSE_SECONDS_BY_BOUNDARY = {
  terminal: 0.38,
  clause: 0.14,
  continuation: 0,
};
const HIGH_WATER_SECONDS = 30;
const LOW_WATER_SECONDS = 20;
const FIRST_MIMI_BATCHES = [6, 6, 6, 8];
const DEFAULT_MIMI_BATCH = 8;

// Zero-clamp macrotask yield so stop/start messages from the main thread run between flow steps
// even though single-threaded WASM session.run() resolves in microtasks.
const yieldChannel = isWorker ? new MessageChannel() : null;
let yieldResolvers = [];
if (yieldChannel) {
  yieldChannel.port1.onmessage = () => {
    const waiters = yieldResolvers;
    yieldResolvers = [];
    for (const resolve of waiters) resolve();
  };
}
function yieldMacrotask() {
  return new Promise((resolve) => {
    yieldResolvers.push(resolve);
    yieldChannel.port2.postMessage(null);
  });
}

let ortInitialized = false;
let mimiOrtInitialized = false;
let mimiPort = null;
let mimiLoadSeq = 0;
const mimiLoadWaiters = new Map();

let loadedBundle = null; // { name, meta, tokenizer, sessions: { textConditioner, flowLmMain, flowLmFlow } }
const loadedVoices = new Map(); // `${bundle}/${voice}` -> parsed PKV1
let loadPromise = null;
let loadQueue = Promise.resolve();
let loadSeq = 0;
let loadKey = null;
let loadAbort = null;

let activeRunId = 0;
let activeRunBundle = null;
let runQueue = Promise.resolve();
// Settles once the narration holding the loaded sessions stops calling them. A stop clears activeRunId
// at once, but the stopped narration keeps running until its next activeRunId check.
let synthesisInFlight = null;
let bufferedAheadSeconds = 0;
let demandWaiter = null;

const hasFloat16Array = typeof Float16Array === "function";

function float16Tensor(u16, dims) {
  const data = hasFloat16Array ? new Float16Array(u16.buffer, u16.byteOffset, u16.length) : u16;
  return new ort.Tensor("float16", data, dims);
}

function tensorToU16(tensor) {
  const data = tensor.data;
  return new Uint16Array(data.buffer, data.byteOffset, data.length);
}

function toOwnedArrayBuffer(bytes) {
  if (bytes instanceof ArrayBuffer) return bytes;
  if (bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength) {
    return bytes.buffer;
  }
  return bytes.slice().buffer;
}

function sampleNormal(std) {
  let u1 = 0;
  let u2 = 0;
  while (u1 === 0) u1 = Math.random();
  while (u2 === 0) u2 = Math.random();
  return std * Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
}

function wakeDemand() {
  if (demandWaiter) {
    const resolve = demandWaiter;
    demandWaiter = null;
    resolve();
  }
}

async function waitForDemand(runId) {
  while (activeRunId === runId && bufferedAheadSeconds >= HIGH_WATER_SECONDS) {
    await new Promise((resolve) => {
      demandWaiter = resolve;
    });
  }
}

async function waitForSynthesisIdle() {
  while (synthesisInFlight) await synthesisInFlight;
}

async function releaseBundleSessions() {
  if (!loadedBundle) return;
  const sessions = loadedBundle.sessions;
  loadedBundle = null;
  for (const session of Object.values(sessions)) {
    try {
      await session?.release?.();
    } catch {
      /* Ignore release errors when switching bundles. */
    }
  }
}

async function ensureOrtWasm(signal) {
  if (ortInitialized && mimiOrtInitialized) {
    return { flowWasm: null, mimiWasmBuf: null };
  }
  const wasmUrl = new URL("/ort/ort-wasm-simd-threaded.wasm", self.location.origin).href;
  const buf = await fetchCachedAsset(wasmUrl, { key: "ort/ort-wasm-simd-threaded.wasm", signal });
  return {
    flowWasm: ortInitialized ? null : new Uint8Array(buf),
    mimiWasmBuf: mimiOrtInitialized ? null : buf.slice(0),
  };
}

export async function compileFlowBundle({ createSession, assetBuffers, mimiLoad, signal, onAfterFirstCreate }) {
  const created = [];
  const releaseCreated = async () => {
    while (created.length) {
      const session = created.pop();
      try {
        await session?.release?.();
      } catch {
        /* Ignore release errors during abort cleanup. */
      }
    }
  };
  try {
    signal?.throwIfAborted?.();
    const textConditioner = await createSession(assetBuffers.get("text_conditioner.onnx"));
    created.push(textConditioner);
    onAfterFirstCreate?.();
    signal?.throwIfAborted?.();
    const flowLmMain = await createSession(assetBuffers.get("flow_lm_main.onnx"));
    created.push(flowLmMain);
    signal?.throwIfAborted?.();
    const flowLmFlow = await createSession(assetBuffers.get("flow_lm_flow.onnx"));
    created.push(flowLmFlow);
    signal?.throwIfAborted?.();
    await mimiLoad;
    signal?.throwIfAborted?.();
    return { textConditioner, flowLmMain, flowLmFlow };
  } catch (error) {
    await releaseCreated();
    throw error;
  }
}

function sendLoadMimi({ bundle, meta, mimiInitBytes, mimiModelBytes, ortWasmBuf }) {
  if (!mimiPort) {
    return { loadId: null, promise: Promise.reject(new Error("Mimi worker channel is not initialized.")) };
  }
  const loadId = ++mimiLoadSeq;
  const mimiInitBuf = toOwnedArrayBuffer(mimiInitBytes);
  const mimiModelBuf = toOwnedArrayBuffer(mimiModelBytes);
  const transfer = [mimiInitBuf, mimiModelBuf];
  const payload = {
    type: "load-mimi",
    loadId,
    bundle,
    sampleRate: meta.sample_rate,
    latentDim: meta.latent_dim,
    mimiInitBuf,
    mimiModelBuf,
  };
  if (ortWasmBuf) {
    payload.ortWasmBuf = ortWasmBuf;
    transfer.push(ortWasmBuf);
  }
  const promise = new Promise((resolve, reject) => {
    mimiLoadWaiters.set(loadId, { resolve, reject });
    mimiPort.postMessage(payload, transfer);
  });
  return { loadId, promise };
}

function sendAbortMimi(loadId) {
  if (loadId == null || !mimiPort) return;
  mimiPort.postMessage({ type: "abort-load", loadId });
}

function postProgress(bundle, voice, stage, percent) {
  self.postMessage({ type: "progress", bundle, voice, stage, percent });
}

async function ensureLoaded({ bundle, voice, modelBaseUrl, revision, isPreload = false }) {
  const targetKey = `${revision}:${bundle}:${voice}`;
  if (!loadPromise && loadedBundle?.name === bundle && loadedVoices.has(`${bundle}/${voice}`)) {
    return { bundle: loadedBundle, voiceKv: loadedVoices.get(`${bundle}/${voice}`) };
  }
  if (loadPromise && loadKey === targetKey) {
    return loadPromise;
  }
  const myLoadSeq = ++loadSeq;
  loadAbort?.abort();
  const controller = new AbortController();
  loadAbort = controller;
  loadKey = targetKey;

  const prevLoad = loadQueue;
  const task = (async () => {
    await prevLoad.catch(() => {});
    controller.signal.throwIfAborted();
    if (loadedBundle?.name === bundle && loadedVoices.has(`${bundle}/${voice}`)) {
      postProgress(bundle, voice, "ready", 100);
      return { bundle: loadedBundle, voiceKv: loadedVoices.get(`${bundle}/${voice}`) };
    }

    const base = modelBaseUrl.replace(/\/+$/, "");
    const bundleUrl = `${base}/${bundle}/bundle.json`;
    const metaBuf = await fetchCachedAsset(bundleUrl, {
      key: `${revision}/${bundle}/bundle.json`,
      signal: controller.signal,
    });
    controller.signal.throwIfAborted();
    const meta = JSON.parse(new TextDecoder().decode(metaBuf));
    const needBundle = loadedBundle?.name !== bundle;
    const filesToFetch = needBundle ? meta.files : [];
    const voiceRel = `${bundle}/voices/${voice}.bin`;
    const needVoice = !loadedVoices.has(`${bundle}/${voice}`);

    let knownTotal = filesToFetch.reduce((sum, file) => sum + (file.bytes || 0), 0);
    if (needVoice) knownTotal += 3_700_000;
    const loadedByFile = new Map();
    let lastPercent = -1;

    const report = (fileKey, loaded, total) => {
      if (controller.signal.aborted) return;
      loadedByFile.set(fileKey, loaded);
      let sum = 0;
      for (const value of loadedByFile.values()) sum += value;
      const denom = Math.max(knownTotal, sum, total || 0, 1);
      const percent = Math.min(100, Math.round((sum / denom) * 100));
      if (percent !== lastPercent) {
        lastPercent = percent;
        postProgress(bundle, voice, "downloading", percent);
      }
    };

    const assetBuffers = new Map();
    const downloads = filesToFetch.map(async (file) => {
      const data = await fetchCachedAsset(`${base}/${bundle}/${file.name}`, {
        key: `${revision}/${bundle}/${file.name}`,
        expectedBytes: file.bytes,
        expectedSha256: file.sha256,
        signal: controller.signal,
        onProgress: ({ loaded, total }) => report(file.name, loaded, total),
      });
      assetBuffers.set(file.name, data);
    });

    if (needVoice) {
      downloads.push((async () => {
        const data = await fetchCachedAsset(`${base}/${voiceRel}`, {
          key: `${revision}/${voiceRel}`,
          signal: controller.signal,
          onProgress: ({ loaded, total }) => report(voiceRel, loaded, total),
        });
        if (!controller.signal.aborted) {
          loadedVoices.set(`${bundle}/${voice}`, parseVoiceKv(data));
        }
      })());
    }

    let ortWasm = { flowWasm: null, mimiWasmBuf: null };
    if (needBundle) {
      downloads.push((async () => {
        ortWasm = await ensureOrtWasm(controller.signal);
      })());
    }

    await Promise.all(downloads);
    controller.signal.throwIfAborted();

    if (needBundle) {
      if (isPreload && activeRunBundle !== null && activeRunBundle !== bundle) {
        throw new DOMException("Aborted", "AbortError");
      }
      await waitForSynthesisIdle();
      controller.signal.throwIfAborted();
      await releaseBundleSessions();
      controller.signal.throwIfAborted();
      postProgress(bundle, voice, "compiling", 100);
      // Kick off Mimi compilation on the second worker before compiling flow sessions so both compile in parallel.
      const { loadId: mimiLoadId, promise: mimiLoad } = sendLoadMimi({
        bundle,
        meta,
        mimiInitBytes: assetBuffers.get("mimi_init.bin"),
        mimiModelBytes: assetBuffers.get("mimi_decoder.onnx"),
        ortWasmBuf: ortWasm.mimiWasmBuf,
      });
      mimiLoad.catch(() => {});

      const tokenizer = new SentencePieceTokenizer(JSON.parse(new TextDecoder().decode(assetBuffers.get("tokenizer.json"))));
      const sessionOptions = { executionProviders: ["wasm"], graphOptimizationLevel: "all" };
      if (ortWasm.flowWasm) {
        ort.env.wasm.wasmBinary = ortWasm.flowWasm;
      }
      let sessions;
      try {
        sessions = await compileFlowBundle({
          createSession: (modelBytes) => ort.InferenceSession.create(modelBytes, sessionOptions),
          assetBuffers,
          mimiLoad,
          signal: controller.signal,
          onAfterFirstCreate: () => {
            if (ortWasm.flowWasm) {
              ortInitialized = true;
              ort.env.wasm.wasmBinary = undefined;
            }
          },
        });
      } catch (error) {
        sendAbortMimi(mimiLoadId);
        throw error;
      }
      if (controller.signal.aborted) {
        sendAbortMimi(mimiLoadId);
        for (const session of Object.values(sessions)) {
          await session?.release?.().catch(() => {});
        }
        controller.signal.throwIfAborted();
      }
      await waitForSynthesisIdle();
      await releaseBundleSessions();
      if (controller.signal.aborted) {
        sendAbortMimi(mimiLoadId);
        for (const session of Object.values(sessions)) {
          await session?.release?.().catch(() => {});
        }
        controller.signal.throwIfAborted();
      }
      loadedBundle = { name: bundle, meta, tokenizer, sessions };
    }

    if (myLoadSeq === loadSeq && !controller.signal.aborted) {
      postProgress(bundle, voice, "ready", 100);
    }
    return { bundle: loadedBundle, voiceKv: loadedVoices.get(`${bundle}/${voice}`) };
  })();

  loadQueue = task;
  loadPromise = task;
  try {
    return await task;
  } finally {
    if (loadPromise === task) loadPromise = null;
  }
}

async function synthesizeSubChunk(text, bundleObj, voiceKv, runId, { isFirstSubChunk, boundary = "terminal", isContinuation = false, onLatentBatch }) {
  const { meta, tokenizer, sessions } = bundleObj;
  const {
    latent_dim: latentDim,
    conditioning_dim: conditioningDim,
    layers,
    heads,
    head_dim: headDim,
    capacity,
    temperature,
    eos_threshold: eosThreshold,
    frames_after_eos: framesAfterEosOverride,
    text: textRules,
  } = meta;

  const isTerminal = boundary === "terminal";
  const resolvedFramesAfterEos = framesAfterEosOverride != null
    ? framesAfterEosOverride
    : (isTerminal ? null : 5);
  const { text: prepared, framesAfterEos } = prepareBundleText(text, textRules, resolvedFramesAfterEos, {
    preserveBoundary: !isTerminal,
    continuation: isContinuation,
  });
  if (!prepared) return;
  const ids = tokenizer.encode(prepared);
  if (!ids.length) return;

  // 1. Condition text tokens.
  const tokenTensor = new ort.Tensor("int64", BigInt64Array.from(ids, BigInt), [1, ids.length]);
  const condOut = await sessions.textConditioner.run({ token_ids: tokenTensor });
  const textEmbeddings = condOut.embeddings;
  tokenTensor.dispose?.();
  if (activeRunId !== runId) {
    textEmbeddings.dispose?.();
    return;
  }

  // 2. Initialize per-layer KV caches and reuse their float16 Tensor wrappers and offset buffers across frames.
  const kvLayers = [];
  const kvTensors = [];
  const offsets = new Int32Array(layers);
  for (let l = 0; l < layers; l++) {
    const layer = initLayerKvFromVoice(voiceKv, l, capacity);
    kvLayers.push(layer);
    offsets[l] = voiceKv.voicePos;
    kvTensors.push({
      k: float16Tensor(layer.kU16, [1, heads, capacity, headDim]),
      v: float16Tensor(layer.vU16, [1, heads, capacity, headDim]),
      offBuf: new BigInt64Array([BigInt(voiceKv.voicePos)]),
    });
  }

  const runFlowMain = async (sequenceTensor, embeddingsTensor) => {
    const feeds = {
      sequence: sequenceTensor,
      text_embeddings: embeddingsTensor,
    };
    for (let l = 0; l < layers; l++) {
      kvTensors[l].offBuf[0] = BigInt(offsets[l]);
      feeds[`state_${3 * l}`] = kvTensors[l].k;
      feeds[`state_${3 * l + 1}`] = kvTensors[l].v;
      feeds[`state_${3 * l + 2}`] = new ort.Tensor("int64", kvTensors[l].offBuf, [1]);
    }
    const outputs = await sessions.flowLmMain.run(feeds);
    for (let l = 0; l < layers; l++) {
      const outK = outputs[`out_state_${3 * l}`];
      const outV = outputs[`out_state_${3 * l + 1}`];
      const outOffset = outputs[`out_state_${3 * l + 2}`];
      const newLen = Number(outK.dims[2]);
      const prevOffset = offsets[l];
      applyKvDelta(kvLayers[l].kU16, kvLayers[l].vU16, tensorToU16(outK), tensorToU16(outV), {
        heads,
        capacity,
        headDim,
        prevOffset,
        newLen,
      });
      offsets[l] = Number(outOffset.data[0]);
      outK.dispose?.();
      outV.dispose?.();
      outOffset.dispose?.();
    }
    const conditioning = new Float32Array(outputs.conditioning.data.length);
    conditioning.set(outputs.conditioning.data);
    const eosLogit = Number(outputs.eos_logit.data[0]);
    outputs.conditioning.dispose?.();
    outputs.eos_logit.dispose?.();
    return { conditioning, eosLogit };
  };

  // 3. Prefill text prompt.
  const emptySeq = new ort.Tensor("float32", new Float32Array(0), [1, 0, latentDim]);
  await runFlowMain(emptySeq, textEmbeddings);
  emptySeq.dispose?.();
  textEmbeddings.dispose?.();
  await yieldMacrotask();
  if (activeRunId !== runId) return;

  // 4. Autoregressive flow loop streaming latent batches to mimi-worker.
  const emptyText = new ort.Tensor("float32", new Float32Array(0), [1, 0, conditioningDim]);
  const sTensor = new ort.Tensor("float32", new Float32Array([0]), [1, 1]);
  const tTensor = new ort.Tensor("float32", new Float32Array([1]), [1, 1]);
  const std = Math.sqrt(temperature);
  const maxFrames = Math.max(1, Math.min(capacity - offsets[0] - 1, Math.ceil((ids.length / 3 + 2) * 12.5)));

  const batchSchedule = isFirstSubChunk ? FIRST_MIMI_BATCHES : [DEFAULT_MIMI_BATCH];
  let scheduleIndex = 0;
  let batchSize = batchSchedule[0];
  let pendingLatents = [];
  let emittedAny = false;
  let eosStep = null;
  let latent = new Float32Array(latentDim).fill(NaN);

  try {
    for (let step = 0; step < maxFrames; step++) {
      if (activeRunId !== runId || offsets[0] >= capacity - 1) break;
      const seqTensor = new ort.Tensor("float32", latent, [1, 1, latentDim]);
      const { conditioning, eosLogit } = await runFlowMain(seqTensor, emptyText);
      seqTensor.dispose?.();
      if (activeRunId !== runId) break;

      if (eosStep === null && step >= 1 && eosLogit > eosThreshold) {
        eosStep = step;
      }

      const x = new Float32Array(latentDim);
      for (let i = 0; i < latentDim; i++) x[i] = sampleNormal(std);
      const cTensor = new ort.Tensor("float32", conditioning, [conditioningDim]);
      const xTensor = new ort.Tensor("float32", x, [1, latentDim]);
      const flowOut = await sessions.flowLmFlow.run({ c: cTensor, s: sTensor, t: tTensor, x: xTensor });
      const nextLatent = new Float32Array(latentDim);
      const dir = flowOut.flow_dir.data;
      for (let i = 0; i < latentDim; i++) nextLatent[i] = x[i] + dir[i];
      flowOut.flow_dir.dispose?.();
      cTensor.dispose?.();
      xTensor.dispose?.();

      latent = nextLatent;
      pendingLatents.push(nextLatent);

      const hitEnd = eosStep !== null && step >= eosStep + framesAfterEos;
      const lastStep = hitEnd || step === maxFrames - 1 || offsets[0] >= capacity - 1;
      if (pendingLatents.length >= batchSize || lastStep) {
        const count = pendingLatents.length;
        const packed = new Float32Array(count * latentDim);
        for (let i = 0; i < count; i++) {
          packed.set(pendingLatents[i], i * latentDim);
        }
        onLatentBatch({
          packed,
          count,
          fadeIn: !emittedAny,
          fadeOut: lastStep,
        });
        pendingLatents = [];
        emittedAny = true;
        if (scheduleIndex < batchSchedule.length - 1) {
          scheduleIndex++;
          batchSize = batchSchedule[scheduleIndex];
        }
      }
      if (hitEnd) break;
      await yieldMacrotask();
    }
  } finally {
    emptyText.dispose?.();
    sTensor.dispose?.();
    tTensor.dispose?.();
  }
}

async function runNarration(message) {
  const { runId, text, language, bundle, voice, speed = 1, modelBaseUrl, revision, startChunk = 0, startSeconds = 0 } = message;
  if (activeRunId !== runId) return;

  let endSynthesis = null;
  try {
    if (typeof text !== "string" || text.length > MAX_TEXT_CHARS) {
      if (activeRunId === runId) {
        self.postMessage({
          type: "error",
          runId,
          error: `Narration supports at most ${MAX_TEXT_CHARS.toLocaleString("en-US")} characters.`,
        });
      }
      return;
    }

    let plan;
    try {
      plan = planNarration(text, { language, firstLimit: FIRST_CHUNK_LIMIT, limit: CHUNK_LIMIT, packLimit: CHUNK_PACK_LIMIT });
    } catch (error) {
      if (activeRunId === runId) {
        self.postMessage({ type: "error", runId, error: error.message || "Could not prepare narration text." });
      }
      return;
    }

    if (!plan.chunks.length) {
      if (activeRunId === runId) {
        const error = /[\p{L}\p{N}]/u.test(text)
          ? "Nothing to narrate: the text only contains links."
          : "Narration requires at least one letter or number.";
        self.postMessage({ type: "error", runId, error });
      }
      return;
    }

    self.postMessage({
      type: "plan",
      runId,
      sentences: plan.sentences.map(({ start, end }) => [start, end]),
      totalChunks: plan.chunks.length,
    });

    let loaded;
    try {
      loaded = await ensureLoaded({ bundle, voice, modelBaseUrl, revision });
    } catch (error) {
      if (activeRunId === runId) {
        self.postMessage({ type: "error", runId, error: error.message || "Could not load voice model." });
      }
      return;
    }
    synthesisInFlight = new Promise((resolve) => { endSynthesis = resolve; });
    if (activeRunId !== runId) return;

    const sampleRate = loaded.bundle.meta.sample_rate;
    const samplesPerFrame = loaded.bundle.meta.samples_per_frame;
    const frameSeconds = samplesPerFrame / sampleRate;
    mimiPort.postMessage({ type: "run-begin", runId, speed, sampleRate, startSeconds });
    let firstSubChunk = true;
    let prevBoundary = null;
    const maxTokens = Math.max(1, loaded.bundle.meta.max_tokens || DEFAULT_MAX_TOKENS_PER_SUBCHUNK);

    try {
      for (let chunkIndex = Math.max(0, startChunk); chunkIndex < plan.chunks.length; chunkIndex++) {
        if (activeRunId !== runId) return;
        await waitForDemand(runId);
        if (activeRunId !== runId) return;

        const chunk = plan.chunks[chunkIndex];
        const sentenceIndexes = chunk.sentences;
        const weights = sentenceIndexes.map((idx) => plan.sentences[idx].length + SENTENCE_PAUSE_CHARS);
        const isLast = chunkIndex === plan.chunks.length - 1;
        mimiPort.postMessage({
          type: "chunk-begin",
          runId,
          chunkIndex,
          from: sentenceIndexes[0],
          weights,
          chunkChars: chunk.text.length,
        });

        const subChunks = splitByTokenBudget(
          chunk.text,
          loaded.bundle.tokenizer,
          loaded.bundle.meta.text,
          maxTokens,
        );

        for (let subIndex = 0; subIndex < subChunks.length; subIndex++) {
          const subChunk = subChunks[subIndex];
          if (activeRunId !== runId) return;
          await waitForDemand(runId);
          if (activeRunId !== runId) return;
          const isLastInChunk = subIndex === subChunks.length - 1;
          const boundary = (chunk.paragraphEnd && isLastInChunk) ? "terminal" : classifyBoundary(subChunk);
          const isContinuation = prevBoundary !== null && prevBoundary !== "terminal";
          const isLastSubChunk = isLast && isLastInChunk;
          const pauseSeconds = isLastSubChunk ? 0 : (PAUSE_SECONDS_BY_BOUNDARY[boundary] ?? 0);
          mimiPort.postMessage({ type: "subchunk-reset", runId });
          await synthesizeSubChunk(subChunk, loaded.bundle, loaded.voiceKv, runId, {
            isFirstSubChunk: firstSubChunk,
            boundary,
            isContinuation,
            onLatentBatch: ({ packed, count, fadeIn, fadeOut }) => {
              if (activeRunId !== runId) return;
              bufferedAheadSeconds += (count * frameSeconds) / speed;
              mimiPort.postMessage(
                {
                  type: "decode-batch",
                  runId,
                  chunkIndex,
                  count,
                  latents: packed.buffer,
                  fadeIn,
                  fadeOut,
                  ...(fadeOut ? { pauseSeconds } : null),
                },
                [packed.buffer],
              );
            },
          });
          prevBoundary = boundary;
          firstSubChunk = false;
        }

        if (activeRunId !== runId) return;
        mimiPort.postMessage({
          type: "chunk-end",
          runId,
          chunkIndex,
          completed: chunkIndex + 1,
          total: plan.chunks.length,
          isLast,
          from: sentenceIndexes[0],
          weights,
          subchunkPauses: true,
        });
      }

      if (activeRunId === runId) {
        mimiPort.postMessage({ type: "run-end", runId });
      }
    } catch (error) {
      if (activeRunId === runId) {
        self.postMessage({ type: "error", runId, error: error.message || "Speech synthesis failed." });
      }
    }
  } finally {
    if (endSynthesis) {
      synthesisInFlight = null;
      endSynthesis();
    }
    if (activeRunId === runId) {
      activeRunId = 0;
      activeRunBundle = null;
    }
  }
}

if (isWorker) {
  self.addEventListener("message", (event) => {
    const message = event.data;
    if (!message || typeof message !== "object") return;
    if (message.type === "init-port" && message.port) {
      mimiPort = message.port;
      mimiPort.onmessage = (portEvent) => {
        const reply = portEvent.data;
        if (!reply || typeof reply !== "object") return;
        if (reply.ortInitialized) mimiOrtInitialized = true;
        const waiter = mimiLoadWaiters.get(reply.loadId);
        if (!waiter) return;
        mimiLoadWaiters.delete(reply.loadId);
        if (reply.type === "mimi-loaded") waiter.resolve();
        else waiter.reject(new Error(reply.error || "Could not load Mimi decoder."));
      };
    } else if (message.type === "preload") {
      if (activeRunBundle !== null && activeRunBundle !== message.bundle) return;
      const targetKey = `${message.revision}:${message.bundle}:${message.voice}`;
      void ensureLoaded({ ...message, isPreload: true }).catch((error) => {
        if (error?.name === "AbortError" || loadKey !== targetKey) return;
        self.postMessage({
          type: "preload-error",
          bundle: message.bundle,
          voice: message.voice,
          error: error.message || "Could not load voice model.",
        });
      });
    } else if (message.type === "start") {
      activeRunId = message.runId;
      activeRunBundle = message.bundle;
      bufferedAheadSeconds = 0;
      wakeDemand();
      runQueue = runQueue.then(() => runNarration(message));
    } else if (message.type === "demand") {
      if (message.runId != null && message.runId !== activeRunId) return;
      if (Number.isFinite(message.bufferedAheadSeconds)) {
        bufferedAheadSeconds = message.bufferedAheadSeconds;
        if (bufferedAheadSeconds < LOW_WATER_SECONDS) wakeDemand();
      }
    } else if (message.type === "stop") {
      if (!message.runId || activeRunId === message.runId) {
        activeRunId = 0;
        activeRunBundle = null;
        bufferedAheadSeconds = 0;
        wakeDemand();
      }
    }
  });
}
