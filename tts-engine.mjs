import ttsWorkerUrl from "./tts-worker.mjs?worker&url";
import mimiWorkerUrl from "./mimi-worker.mjs?worker&url";

let trustedPolicy = null;

function createWorkerScriptUrl(rawUrl) {
  const resolved = new URL(rawUrl, location.href);
  if (resolved.origin !== location.origin) {
    throw new Error("Refusing to load cross-origin TTS worker.");
  }
  if (globalThis.trustedTypes?.createPolicy) {
    trustedPolicy ??= globalThis.trustedTypes.createPolicy("tts-worker", {
      createScriptURL(url) {
        const parsed = new URL(url, location.href);
        if (parsed.origin !== location.origin) {
          throw new TypeError("Only same-origin worker URLs are allowed.");
        }
        return parsed.href;
      },
    });
    return trustedPolicy.createScriptURL(resolved.href);
  }
  return resolved.href;
}

export class BrowserTtsEngine {
  constructor({
    workerUrl = ttsWorkerUrl,
    mimiUrl = mimiWorkerUrl,
    createWorker,
    createMimiWorker,
  } = {}) {
    this.workerUrl = workerUrl;
    this.mimiUrl = mimiUrl;
    this.createWorker = createWorker;
    this.createMimiWorker = createMimiWorker;
    this.worker = null;
    this.mimiWorker = null;
    this.runSeq = 0;
    this.activeHandlers = null;
    this.activeRunId = 0;
    this.preloadListeners = new Set();
    this.catalog = null;
    this.modelState = { stage: "idle", bundle: null, voice: null, percent: null };
  }

  configure(catalog) {
    this.catalog = catalog;
  }

  ensureWorker() {
    if (this.worker) return this.worker;
    const worker = this.createWorker
      ? this.createWorker()
      : new Worker(createWorkerScriptUrl(this.workerUrl), { type: "module" });
    worker.addEventListener("message", (event) => this.handleMessage(event.data));
    worker.addEventListener("error", (event) => {
      const error = event?.message || "Speech worker crashed.";
      this.handleCrash(error);
    });
    this.worker = worker;

    // Pair flow worker with dedicated Mimi decoder worker unless a unit test supplies only a mock worker.
    if (!this.createWorker || this.createMimiWorker) {
      const mimiWorker = this.createMimiWorker
        ? this.createMimiWorker()
        : new Worker(createWorkerScriptUrl(this.mimiUrl), { type: "module" });
      mimiWorker.addEventListener("message", (event) => this.handleMessage(event.data));
      mimiWorker.addEventListener("error", (event) => {
        const error = event?.message || "Audio decoder worker crashed.";
        this.handleCrash(error);
      });
      this.mimiWorker = mimiWorker;
      const channel = new MessageChannel();
      worker.postMessage({ type: "init-port", port: channel.port1 }, [channel.port1]);
      mimiWorker.postMessage({ type: "init-port", port: channel.port2 }, [channel.port2]);
    }
    return worker;
  }

  handleCrash(message) {
    const handlers = this.activeHandlers;
    this.activeHandlers = null;
    this.activeRunId = 0;
    this.worker?.terminate();
    this.worker = null;
    this.mimiWorker?.terminate();
    this.mimiWorker = null;
    this.modelState = { stage: "idle", bundle: null, voice: null, percent: null };
    handlers?.onError?.(message);
  }

  handleMessage(data) {
    if (!data || typeof data !== "object") return;
    if (data.type === "progress") {
      this.modelState = {
        stage: data.stage,
        bundle: data.bundle,
        voice: data.voice,
        percent: data.percent,
      };
      for (const listener of this.preloadListeners) listener(this.modelState);
      this.activeHandlers?.onProgress?.(this.modelState);
      return;
    }
    if (data.type === "preload-error") {
      this.modelState = { stage: "error", bundle: data.bundle, voice: data.voice, percent: null, error: data.error };
      for (const listener of this.preloadListeners) listener(this.modelState);
      return;
    }
    if (data.runId !== this.activeRunId || !this.activeHandlers) return;
    if (data.type === "plan") {
      this.activeHandlers.onPlan?.(data);
    } else if (data.type === "timing") {
      this.activeHandlers.onTiming?.(data);
    } else if (data.type === "audio") {
      this.activeHandlers.onAudio?.(data);
    } else if (data.type === "chunk-done") {
      this.activeHandlers.onChunkDone?.(data);
    } else if (data.type === "done") {
      const handlers = this.activeHandlers;
      this.activeHandlers = null;
      this.activeRunId = 0;
      handlers.onDone?.(data);
    } else if (data.type === "error") {
      const handlers = this.activeHandlers;
      const runId = data.runId;
      this.activeHandlers = null;
      this.activeRunId = 0;
      this.worker?.postMessage({ type: "stop", runId });
      this.mimiWorker?.postMessage({ type: "stop", runId });
      handlers.onError?.(data.error);
    }
  }

  onProgress(listener) {
    this.preloadListeners.add(listener);
    return () => this.preloadListeners.delete(listener);
  }

  resolveVoice(voiceId) {
    const voice = this.catalog?.voices?.find((item) => item.id === voiceId);
    if (!voice) throw new Error(`Unsupported voice: ${voiceId}`);
    return voice;
  }

  preload(voiceId) {
    if (!this.catalog) return;
    const voice = this.resolveVoice(voiceId);
    const worker = this.ensureWorker();
    worker.postMessage({
      type: "preload",
      bundle: voice.bundle,
      voice: voice.id,
      modelBaseUrl: this.catalog.modelBaseUrl,
      revision: this.catalog.revision,
    });
  }

  start({ text, voice: voiceId, speed = 1, startChunk = 0, startSeconds = 0 }, handlers) {
    const voice = this.resolveVoice(voiceId);
    const worker = this.ensureWorker();
    this.activeRunId = ++this.runSeq;
    this.activeHandlers = handlers;
    worker.postMessage({
      type: "start",
      runId: this.activeRunId,
      text,
      language: voice.language,
      bundle: voice.bundle,
      voice: voice.id,
      speed,
      modelBaseUrl: this.catalog.modelBaseUrl,
      revision: this.catalog.revision,
      startChunk,
      startSeconds,
    });
    return this.activeRunId;
  }

  sendDemand(bufferedAheadSeconds, runId) {
    if (!this.worker || !this.activeRunId || (runId != null && runId !== this.activeRunId)) return;
    this.worker.postMessage({ type: "demand", runId: this.activeRunId, bufferedAheadSeconds });
  }

  stop(runId) {
    if (runId != null && runId !== this.activeRunId) return;
    const stoppingRunId = this.activeRunId;
    this.activeHandlers = null;
    this.activeRunId = 0;
    if (stoppingRunId) {
      this.worker?.postMessage({ type: "stop", runId: stoppingRunId });
      this.mimiWorker?.postMessage({ type: "stop", runId: stoppingRunId });
    }
  }

  dispose() {
    this.activeHandlers = null;
    this.activeRunId = 0;
    this.preloadListeners.clear();
    this.worker?.terminate();
    this.worker = null;
    this.mimiWorker?.terminate();
    this.mimiWorker = null;
  }
}
