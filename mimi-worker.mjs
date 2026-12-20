import * as ort from "onnxruntime-web/wasm";
import { parseMimiInit } from "./pocket-tts-binary.mjs";
import { StreamingTimeStretch } from "./time-stretch.mjs";

ort.env.wasm.wasmPaths = {
  mjs: new URL("/ort/ort-wasm-simd-threaded.mjs", self.location.origin).href,
};
ort.env.wasm.proxy = false;
ort.env.wasm.numThreads = 1;
ort.env.logLevel = "error";

const INTER_CHUNK_PAUSE_SECONDS = 0.14;
const SILENCE_THRESHOLD = 0.008;
const SILENCE_WINDOW_SECONDS = 0.01;
const HEAD_KEEP_SECONDS = 0.03;
const TAIL_KEEP_SECONDS = 0.06;
const hasFloat16Array = typeof Float16Array === "function";

// Zero-clamp macrotask yield so stop messages from the main thread run between decode batches
// even though single-threaded WASM session.run() resolves in microtasks.
const yieldChannel = new MessageChannel();
let yieldResolvers = [];
yieldChannel.port1.onmessage = () => {
  const waiters = yieldResolvers;
  yieldResolvers = [];
  for (const resolve of waiters) resolve();
};
function yieldMacrotask() {
  return new Promise((resolve) => {
    yieldResolvers.push(resolve);
    yieldChannel.port2.postMessage(null);
  });
}

let mimiPort = null;
let taskQueue = Promise.resolve();
let ortInitialized = false;
let latestLoadId = 0;
const abortedLoadIds = new Set();
let stoppedUpTo = 0;
let activeRunId = 0;
let loadedMimi = null; // { loadId, bundle, sampleRate, latentDim, mimiInit, session }

let mimiState = null; // { feeds, initialSet }
let stretcher = null;
let currentSampleRate = 24_000;
let currentSpeed = 1;
let cumulativeSeconds = 0;
let chunkDurationSeconds = 0;
let charsPerSec = 15;
let currentChunk = null; // { from, weights, chunkChars, startSeconds, estimatedDuration }
let subchunkTrimmer = null;

function float16Tensor(u16, dims) {
  const data = hasFloat16Array ? new Float16Array(u16.buffer, u16.byteOffset, u16.length) : u16;
  return new ort.Tensor("float16", data, dims);
}

function roundMs(seconds) {
  return Math.round(seconds * 1000) / 1000;
}

function buildTimings(startSeconds, durationSeconds, weights) {
  const list = Array.isArray(weights) && weights.length ? weights : [1];
  const totalWeight = list.reduce((sum, w) => sum + w, 0) || 1;
  let cursor = startSeconds;
  return list.map((weight) => {
    const begin = cursor;
    cursor += (durationSeconds * weight) / totalWeight;
    return [roundMs(begin), roundMs(cursor)];
  });
}

function applyEdgeFade(samples, sampleRate, fadeIn, fadeOut) {
  const fadeSamples = Math.min(Math.floor(sampleRate * 0.005), Math.floor(samples.length / 2));
  if (fadeSamples <= 1) return;
  if (fadeIn) {
    for (let i = 0; i < fadeSamples; i++) {
      samples[i] *= i / fadeSamples;
    }
  }
  if (fadeOut) {
    const start = samples.length - fadeSamples;
    for (let i = 0; i < fadeSamples; i++) {
      samples[start + i] *= (fadeSamples - 1 - i) / fadeSamples;
    }
  }
}

function windowRms(samples, offset, len) {
  let sum = 0;
  for (let i = 0; i < len; i++) {
    const v = samples[offset + i];
    sum += v * v;
  }
  return Math.sqrt(sum / len);
}

export function trimLeadingSilence(samples, sampleRate, threshold = SILENCE_THRESHOLD, keepSeconds = HEAD_KEEP_SECONDS) {
  const win = Math.max(1, Math.round(sampleRate * SILENCE_WINDOW_SECONDS));
  const keep = Math.max(0, Math.round(sampleRate * keepSeconds));
  for (let i = 0; i + win <= samples.length; i += win) {
    if (windowRms(samples, i, win) >= threshold) {
      return { active: true, samples: samples.subarray(Math.max(0, i - keep)) };
    }
  }
  const tailStart = Math.max(0, samples.length - keep);
  return { active: false, samples: samples.subarray(tailStart) };
}

export function trimTrailingSilence(samples, sampleRate, threshold = SILENCE_THRESHOLD, keepSeconds = TAIL_KEEP_SECONDS) {
  const win = Math.max(1, Math.round(sampleRate * SILENCE_WINDOW_SECONDS));
  const keep = Math.max(0, Math.round(sampleRate * keepSeconds));
  for (let i = samples.length - win; i >= 0; i -= win) {
    if (windowRms(samples, i, win) >= threshold) {
      return samples.subarray(0, Math.min(samples.length, i + win + keep));
    }
  }
  return samples.subarray(0, 0);
}

function concatF32(a, b) {
  if (!a?.length) return b;
  if (!b?.length) return a;
  const out = new Float32Array(a.length + b.length);
  out.set(a);
  out.set(b, a.length);
  return out;
}

function lastActiveEnd(samples, sampleRate, threshold = SILENCE_THRESHOLD) {
  const win = Math.max(1, Math.round(sampleRate * SILENCE_WINDOW_SECONDS));
  for (let i = samples.length - win; i >= 0; i -= win) {
    if (windowRms(samples, i, win) >= threshold) {
      return i + win;
    }
  }
  return 0;
}

export function createSubchunkTrimmer(sampleRate, {
  threshold = SILENCE_THRESHOLD,
  headKeepSeconds = HEAD_KEEP_SECONDS,
  tailKeepSeconds = TAIL_KEEP_SECONDS,
} = {}) {
  const tailKeep = Math.max(0, Math.round(sampleRate * tailKeepSeconds));
  let awaitingSpeech = true;
  let needFadeIn = false;
  let preRoll = null;
  let heldSilence = null;

  return {
    push(pcm, { fadeIn = false, fadeOut = false } = {}) {
      let clip = pcm;
      if (awaitingSpeech) {
        const input = concatF32(preRoll, clip);
        const lead = trimLeadingSilence(input, sampleRate, threshold, headKeepSeconds);
        if (lead.active) {
          awaitingSpeech = false;
          needFadeIn = true;
          preRoll = null;
          clip = lead.samples === input ? input : lead.samples.slice();
        } else if (fadeOut) {
          awaitingSpeech = false;
          needFadeIn = false;
          preRoll = null;
          heldSilence = null;
          const out = lead.samples.slice();
          applyEdgeFade(out, sampleRate, true, true);
          return out.length ? out : null;
        } else {
          preRoll = lead.samples.slice();
          return null;
        }
      }

      const activeEnd = lastActiveEnd(clip, sampleRate, threshold);
      if (activeEnd > 0) {
        const speech = concatF32(heldSilence, clip.subarray(0, activeEnd));
        const tail = clip.subarray(activeEnd);
        if (fadeOut) {
          heldSilence = null;
          const keep = Math.min(tail.length, tailKeep);
          const out = keep ? concatF32(speech, tail.subarray(0, keep)).slice() : speech.slice();
          applyEdgeFade(out, sampleRate, needFadeIn || fadeIn, true);
          needFadeIn = false;
          return out.length ? out : null;
        }
        heldSilence = tail.length ? tail.slice() : null;
        const out = speech.slice();
        applyEdgeFade(out, sampleRate, needFadeIn || fadeIn, false);
        needFadeIn = false;
        return out.length ? out : null;
      }

      const combinedTail = concatF32(heldSilence, clip);
      if (fadeOut) {
        heldSilence = null;
        const keep = Math.min(combinedTail.length, tailKeep);
        if (!keep) return null;
        const out = combinedTail.subarray(0, keep).slice();
        applyEdgeFade(out, sampleRate, needFadeIn || fadeIn, true);
        needFadeIn = false;
        return out;
      }
      heldSilence = combinedTail?.length ? combinedTail.slice() : null;
      return null;
    },
    flush() {
      const pending = awaitingSpeech ? preRoll : (heldSilence ? heldSilence.subarray(0, Math.min(heldSilence.length, tailKeep)) : null);
      awaitingSpeech = true;
      needFadeIn = false;
      preRoll = null;
      heldSilence = null;
      if (!pending?.length) return null;
      const out = pending.slice();
      applyEdgeFade(out, sampleRate, false, true);
      return out;
    },
  };
}

function disposeTensorMap(map, skipSet) {
  if (!map) return;
  for (const tensor of Object.values(map)) {
    if (tensor && !skipSet?.has(tensor) && typeof tensor.dispose === "function") {
      tensor.dispose();
    }
  }
}

function clearMimiState() {
  subchunkTrimmer = null;
  if (!mimiState) return;
  disposeTensorMap(mimiState.feeds, mimiState.initialSet);
  mimiState = null;
}

function createInitialMimiState(mimiInit) {
  const feeds = {};
  const initialSet = new Set();
  for (let i = 0; i < mimiInit.length; i++) {
    const entry = mimiInit[i];
    const tensor = entry.dtype === "float16"
      ? float16Tensor(entry.data, entry.dims)
      : new ort.Tensor(entry.dtype, entry.data, entry.dims);
    feeds[`state_${i}`] = tensor;
    initialSet.add(tensor);
  }
  return { feeds, initialSet };
}

function emitAudio(runId, chunkIndex, samples) {
  if (!samples?.length || runId <= stoppedUpTo || runId !== activeRunId) return;
  const owned = samples.byteOffset === 0 && samples.byteLength === samples.buffer.byteLength
    ? samples
    : samples.slice();
  const durationSeconds = owned.length / currentSampleRate;
  chunkDurationSeconds += durationSeconds;
  self.postMessage(
    { type: "audio", runId, chunkIndex, samples: owned.buffer, sampleRate: currentSampleRate, durationSeconds },
    [owned.buffer],
  );
}

async function releaseLoadedMimi() {
  clearMimiState();
  const session = loadedMimi?.session;
  loadedMimi = null;
  try {
    await session?.release?.();
  } catch {
    /* Ignore release errors: the decoder is being discarded. */
  }
}

async function handlePortMessage(msg) {
  if (!msg || typeof msg !== "object") return;
  if (msg.type === "abort-load") {
    // Queued behind its load-mimi, so that load has settled: release it if it went live anyway.
    abortedLoadIds.delete(msg.loadId);
    if (loadedMimi?.loadId === msg.loadId) await releaseLoadedMimi();
    return;
  }
  if (msg.type === "load-mimi") {
    if (msg.loadId < latestLoadId || abortedLoadIds.has(msg.loadId)) {
      abortedLoadIds.delete(msg.loadId);
      mimiPort?.postMessage({ type: "mimi-load-error", loadId: msg.loadId, error: "Aborted" });
      return;
    }
    await releaseLoadedMimi();
    let session = null;
    try {
      const mimiInit = parseMimiInit(new Uint8Array(msg.mimiInitBuf));
      if (msg.ortWasmBuf && !ortInitialized) {
        ort.env.wasm.wasmBinary = new Uint8Array(msg.ortWasmBuf);
      }
      session = await ort.InferenceSession.create(new Uint8Array(msg.mimiModelBuf), {
        executionProviders: ["wasm"],
        graphOptimizationLevel: "all",
      });
      if (msg.ortWasmBuf && !ortInitialized) {
        ortInitialized = true;
        ort.env.wasm.wasmBinary = undefined;
      }
      if (msg.loadId < latestLoadId || abortedLoadIds.has(msg.loadId)) {
        abortedLoadIds.delete(msg.loadId);
        await session.release?.().catch(() => {});
        mimiPort?.postMessage({ type: "mimi-load-error", loadId: msg.loadId, error: "Aborted" });
        return;
      }
      loadedMimi = {
        loadId: msg.loadId,
        bundle: msg.bundle,
        sampleRate: msg.sampleRate,
        latentDim: msg.latentDim,
        mimiInit,
        session,
      };
      mimiPort?.postMessage({ type: "mimi-loaded", loadId: msg.loadId, ortInitialized });
    } catch (error) {
      if (session) await session.release?.().catch(() => {});
      mimiPort?.postMessage({
        type: "mimi-load-error",
        loadId: msg.loadId,
        error: error.message || "Could not load Mimi decoder.",
      });
    }
    return;
  }

  const runId = msg.runId;
  try {
    if (msg.type === "run-begin") {
      if (runId <= stoppedUpTo) return;
      clearMimiState();
      activeRunId = runId;
      currentSampleRate = msg.sampleRate || loadedMimi?.sampleRate || 24_000;
      currentSpeed = msg.speed || 1;
      stretcher = new StreamingTimeStretch({ sampleRate: currentSampleRate, speed: currentSpeed });
      cumulativeSeconds = msg.startSeconds || 0;
      chunkDurationSeconds = 0;
      currentChunk = null;
      return;
    }

    if (runId <= stoppedUpTo || runId !== activeRunId) return;

    if (msg.type === "chunk-begin") {
      const chunkChars = msg.chunkChars || 0;
      const estimatedDuration = Math.max(0.4, ((chunkChars || 1) / charsPerSec) / currentSpeed);
      currentChunk = {
        from: msg.from,
        weights: msg.weights,
        chunkChars,
        startSeconds: cumulativeSeconds,
        estimatedDuration,
      };
      self.postMessage({
        type: "timing",
        runId,
        from: msg.from,
        timings: buildTimings(cumulativeSeconds, estimatedDuration, msg.weights),
      });
      return;
    }

    if (msg.type === "subchunk-reset") {
      clearMimiState();
      if (!loadedMimi) throw new Error("Mimi decoder is not loaded.");
      mimiState = createInitialMimiState(loadedMimi.mimiInit);
      subchunkTrimmer = createSubchunkTrimmer(currentSampleRate);
      return;
    }

    if (msg.type === "decode-batch") {
      if (!loadedMimi || !mimiState) throw new Error("Mimi decoder state is not initialized.");
      const latentArray = new Float32Array(msg.latents);
      const latentTensor = new ort.Tensor("float32", latentArray, [1, msg.count, loadedMimi.latentDim]);
      const outputs = await loadedMimi.session.run({ latent: latentTensor, ...mimiState.feeds });
      const rawAudio = outputs.audio_frame.data;
      const pcm = new Float32Array(rawAudio.length);
      pcm.set(rawAudio);
      outputs.audio_frame.dispose?.();
      latentTensor.dispose?.();

      const nextFeeds = {};
      for (let i = 0; i < mimiState.initialSet.size; i++) {
        nextFeeds[`state_${i}`] = outputs[`out_state_${i}`];
      }
      disposeTensorMap(mimiState.feeds, mimiState.initialSet);
      mimiState.feeds = nextFeeds;

      if (runId > stoppedUpTo && runId === activeRunId) {
        subchunkTrimmer ??= createSubchunkTrimmer(currentSampleRate);
        const clip = subchunkTrimmer.push(pcm, { fadeIn: msg.fadeIn, fadeOut: msg.fadeOut });
        if (clip?.length) {
          emitAudio(runId, msg.chunkIndex, stretcher.process(clip));
        }
        if (msg.fadeOut && Number.isFinite(msg.pauseSeconds) && msg.pauseSeconds > 0) {
          const pauseSamples = Math.round(currentSampleRate * msg.pauseSeconds);
          emitAudio(runId, msg.chunkIndex, stretcher.process(new Float32Array(pauseSamples)));
        }
        if (currentChunk && chunkDurationSeconds > currentChunk.estimatedDuration * 0.9) {
          currentChunk.estimatedDuration = chunkDurationSeconds + 0.8;
          self.postMessage({
            type: "timing",
            runId,
            from: currentChunk.from,
            timings: buildTimings(currentChunk.startSeconds, currentChunk.estimatedDuration, currentChunk.weights),
          });
        }
      }
      await yieldMacrotask();
      return;
    }

    if (msg.type === "chunk-end") {
      if (subchunkTrimmer) {
        const trailing = subchunkTrimmer.flush();
        if (trailing?.length) emitAudio(runId, msg.chunkIndex, stretcher.process(trailing));
      }
      if (msg.isLast) {
        emitAudio(runId, msg.chunkIndex, stretcher.flush());
      } else if (!msg.subchunkPauses) {
        const pauseSamples = Math.round(currentSampleRate * INTER_CHUNK_PAUSE_SECONDS);
        emitAudio(runId, msg.chunkIndex, stretcher.process(new Float32Array(pauseSamples)));
      }
      const unstretchedSeconds = chunkDurationSeconds * currentSpeed;
      if (unstretchedSeconds > 0.4 && currentChunk?.chunkChars > 10) {
        const measured = currentChunk.chunkChars / unstretchedSeconds;
        charsPerSec = Math.max(8, Math.min(25, charsPerSec * 0.4 + measured * 0.6));
      }
      const timings = buildTimings(cumulativeSeconds, chunkDurationSeconds, msg.weights);
      cumulativeSeconds += chunkDurationSeconds;
      chunkDurationSeconds = 0;
      currentChunk = null;
      self.postMessage({
        type: "chunk-done",
        runId,
        chunkIndex: msg.chunkIndex,
        completed: msg.completed,
        total: msg.total,
        from: msg.from,
        timings,
      });
      await yieldMacrotask();
      return;
    }

    if (msg.type === "run-end") {
      clearMimiState();
      currentChunk = null;
      activeRunId = 0;
      self.postMessage({ type: "done", runId });
    }
  } catch (error) {
    clearMimiState();
    currentChunk = null;
    if (runId && runId === activeRunId && runId > stoppedUpTo) {
      activeRunId = 0;
      self.postMessage({
        type: "error",
        runId,
        error: error.message || "Audio decoding failed.",
      });
    }
  }
}

self.addEventListener("message", (event) => {
  const msg = event.data;
  if (!msg || typeof msg !== "object") return;
  if (msg.type === "init-port" && msg.port) {
    mimiPort = msg.port;
    mimiPort.onmessage = (portEvent) => {
      const payload = portEvent.data;
      if (payload?.type === "load-mimi" && payload.loadId > latestLoadId) {
        latestLoadId = payload.loadId;
      } else if (payload?.type === "abort-load" && payload.loadId != null) {
        abortedLoadIds.add(payload.loadId);
      }
      taskQueue = taskQueue.then(() => handlePortMessage(payload));
    };
  } else if (msg.type === "stop") {
    stoppedUpTo = Math.max(stoppedUpTo, msg.runId || activeRunId);
    if (activeRunId <= stoppedUpTo) {
      activeRunId = 0;
      currentChunk = null;
    }
  }
});
