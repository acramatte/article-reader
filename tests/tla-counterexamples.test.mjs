import test from "node:test";
import assert from "node:assert/strict";
import * as ort from "onnxruntime-web/wasm";
import { BrowserPlayer } from "../browser-player.mjs";
import { PlaybackBookmark } from "../public/streaming-state.js";

const content = {
  text: "First sentence. Second sentence.",
  title: "A test article",
  byline: "Fixture",
  sourceUrl: "https://example.com/article",
  voice: "jane",
  speed: 1,
};

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flushMicrotasks(turns = 12) {
  for (let i = 0; i < turns; i++) {
    await Promise.resolve();
  }
}

class FakeBufferSource {
  constructor(ctx) {
    this.ctx = ctx;
    this.buffer = null;
    this.onended = null;
    this.startedAt = null;
  }
  connect() {}
  disconnect() {}
  start(at) {
    this.startedAt = at;
    this.ctx.sources.push(this);
  }
  stop() {}
  finish() {
    this.ctx.currentTime = this.startedAt + this.buffer.duration;
    this.onended?.();
  }
}

class ControlledAudioContext {
  constructor({ state = "running", deferSuspend = false, deferResume = false } = {}) {
    this.state = state;
    this.sampleRate = 24_000;
    this.currentTime = 0;
    this.destination = {};
    this.sources = [];
    this.deferSuspend = deferSuspend;
    this.deferResume = deferResume;
    this.pendingSuspends = [];
    this.pendingResumes = [];
  }
  createBuffer(channels, length, sampleRate) {
    return { channels, length, sampleRate, duration: length / sampleRate, copyToChannel() {} };
  }
  createBufferSource() {
    return new FakeBufferSource(this);
  }
  suspend() {
    if (!this.deferSuspend) {
      this.state = "suspended";
      return Promise.resolve();
    }
    const d = deferred();
    this.pendingSuspends.push(() => {
      this.state = "suspended";
      d.resolve();
    });
    return d.promise;
  }
  resume() {
    if (!this.deferResume) {
      this.state = "running";
      return Promise.resolve();
    }
    const d = deferred();
    this.pendingResumes.push(() => {
      this.state = "running";
      d.resolve();
    });
    return d.promise;
  }
  close() {
    return Promise.resolve();
  }
}

class FakeAudioElement {
  constructor() {
    this.src = null;
    this.loop = false;
    this.currentTime = 0;
    this.paused = true;
  }
  getAttribute(name) { return this[name]; }
  play() { this.paused = false; return Promise.resolve(); }
  pause() { this.paused = true; }
}

function makeEngine() {
  return {
    started: [],
    stopped: 0,
    demands: [],
    handlers: null,
    start(args, handlers) {
      this.started.push(args);
      this.handlers = handlers;
      return this.started.length;
    },
    sendDemand(seconds) { this.demands.push(seconds); },
    stop() { this.stopped++; this.handlers = null; },
  };
}

function makeBookmark() {
  const storage = new Map();
  return {
    storage,
    bookmark: new PlaybackBookmark({
      storage: () => ({
        getItem: (k) => storage.get(k) ?? null,
        setItem: (k, v) => storage.set(k, v),
        removeItem: (k) => storage.delete(k),
      }),
    }),
  };
}

function playerFixture(t, { audioCtxOptions, bookmarkReady, bookmark } = {}) {
  const bm = bookmark ? { bookmark } : makeBookmark();
  const engine = makeEngine();
  const audio = new FakeAudioElement();
  const ctx = new ControlledAudioContext(audioCtxOptions);
  const updates = [];
  const player = new BrowserPlayer({
    engine,
    audio,
    bookmarkReady: bookmarkReady ?? Promise.resolve(bm.bookmark),
    createAudioContext: () => ctx,
    onUpdate: (u) => updates.push(u),
    now: () => 1000,
    setIntervalImpl: () => 1,
    clearIntervalImpl: () => {},
  });
  t.after(() => player.dispose());
  return { player, engine, audio, ctx, bookmark: bm.bookmark, updates };
}

function makeWorkerSelf(t) {
  const listeners = new Map();
  const posted = [];
  const channels = [];
  const origSelf = globalThis.self;
  const OrigMessageChannel = globalThis.MessageChannel;
  globalThis.MessageChannel = class TrackedMessageChannel extends OrigMessageChannel {
    constructor() {
      super();
      channels.push(this);
    }
  };
  const selfShim = {
    location: { origin: "http://127.0.0.1:3001" },
    addEventListener(type, fn) {
      const list = listeners.get(type) ?? [];
      list.push(fn);
      listeners.set(type, list);
    },
    postMessage(msg) {
      posted.push(msg);
    },
    dispatch(type, data) {
      for (const fn of listeners.get(type) ?? []) fn({ data });
    },
  };
  globalThis.self = selfShim;
  t.after(() => {
    for (const ch of channels) {
      ch.port1.close();
      ch.port2.close();
    }
    globalThis.self = origSelf;
    globalThis.MessageChannel = OrigMessageChannel;
  });
  return { selfShim, posted };
}

function makeMimiInitBytes() {
  // Minimal valid PTS1 header with 0 state tensors.
  const buf = new ArrayBuffer(8);
  const view = new DataView(buf);
  view.setUint8(0, 0x50); // P
  view.setUint8(1, 0x54); // T
  view.setUint8(2, 0x53); // S
  view.setUint8(3, 0x31); // 1
  view.setUint32(4, 0, true);
  return buf;
}

function makeVoiceKvBytes() {
  // Minimal valid 20-byte PKV1 buffer (layers = 0, voicePos = 0, heads = 1, headDim = 1).
  const buf = new ArrayBuffer(20);
  const view = new DataView(buf);
  view.setUint8(0, 0x50); // P
  view.setUint8(1, 0x4b); // K
  view.setUint8(2, 0x56); // V
  view.setUint8(3, 0x31); // 1
  view.setUint32(4, 0, true); // layers
  view.setUint32(8, 0, true); // voicePos
  view.setUint32(12, 1, true); // heads
  view.setUint32(16, 1, true); // headDim
  return buf;
}

function makeBundleJson(bundle, tokenizerBytes) {
  return JSON.stringify({
    name: bundle,
    sample_rate: 24_000,
    samples_per_frame: 1920,
    latent_dim: 2,
    conditioning_dim: 2,
    layers: 0,
    heads: 1,
    head_dim: 1,
    capacity: 64,
    temperature: 0,
    eos_threshold: -1,
    text: {
      remove_semicolons: false,
      append_terminal_punctuation: true,
      capitalize_first_letter: true,
      pad_with_spaces_for_short_inputs: false,
      replace_characters: {},
    },
    files: [
      { name: "tokenizer.json", bytes: tokenizerBytes },
      { name: "mimi_init.bin", bytes: 8 },
      { name: "mimi_decoder.onnx", bytes: 1 },
      { name: "text_conditioner.onnx", bytes: 1 },
      { name: "flow_lm_main.onnx", bytes: 1 },
      { name: "flow_lm_flow.onnx", bytes: 1 },
    ],
  });
}

function makeTokenizerJson() {
  return JSON.stringify({
    unk: 0,
    byte_fallback: true,
    add_dummy_prefix: true,
    remove_extra_whitespaces: false,
    pieces: [
      ["<unk>", 0, 2],
      ["<s>", 0, 3],
      ["</s>", 0, 3],
      ["\u2581", -2.0, 1],
      ["\u2581Hello", -1.0, 1],
      [".", -1.0, 1],
    ],
  });
}

function makeFakeIndexedDb(t, { entries = new Map(), onGet = null } = {}) {
  const orig = globalThis.indexedDB;
  globalThis.indexedDB = {
    open() {
      const req = { result: null, onupgradeneeded: null, onsuccess: null, onerror: null, onblocked: null };
      queueMicrotask(() => {
        req.result = {
          objectStoreNames: { contains: () => true },
          createObjectStore() {},
          transaction() {
            const tx = {
              oncomplete: null,
              onerror: null,
              onabort: null,
              objectStore() {
                return {
                  get(key) {
                    const getReq = { result: undefined, onsuccess: null, onerror: null };
                    const deliver = () => {
                      const entry = entries.get(key);
                      getReq.result = entry ? { ...entry, data: entry.data.slice(0) } : null;
                      getReq.onsuccess?.();
                    };
                    if (onGet) onGet(key, deliver);
                    else queueMicrotask(deliver);
                    return getReq;
                  },
                  put(val, key) {
                    entries.set(key, val);
                    queueMicrotask(() => tx.oncomplete?.());
                  },
                };
              },
            };
            return tx;
          },
        };
        req.onsuccess?.();
      });
      return req;
    },
  };
  t.after(() => { globalThis.indexedDB = orig; });
}

function makeModelEntries() {
  const enc = new TextEncoder();
  const entries = new Map();
  const tokBuf = enc.encode(makeTokenizerJson()).buffer;
  for (const bundle of ["english", "french"]) {
    entries.set(`rev/${bundle}/bundle.json`, { data: enc.encode(makeBundleJson(bundle, tokBuf.byteLength)).buffer });
    entries.set(`rev/${bundle}/tokenizer.json`, { data: tokBuf.slice(0) });
    entries.set(`rev/${bundle}/mimi_init.bin`, { data: makeMimiInitBytes() });
    entries.set(`rev/${bundle}/mimi_decoder.onnx`, { data: new ArrayBuffer(1) });
    entries.set(`rev/${bundle}/text_conditioner.onnx`, { data: new ArrayBuffer(1) });
    entries.set(`rev/${bundle}/flow_lm_main.onnx`, { data: new ArrayBuffer(1) });
    entries.set(`rev/${bundle}/flow_lm_flow.onnx`, { data: new ArrayBuffer(1) });
  }
  entries.set("rev/english/voices/jane.bin", { data: makeVoiceKvBytes() });
  entries.set("rev/french/voices/estelle.bin", { data: makeVoiceKvBytes() });
  entries.set("ort/ort-wasm-simd-threaded.wasm", { data: new ArrayBuffer(1) });
  return entries;
}

function makeOrtMock(t, { onCreate, onRun } = {}) {
  const origCreate = ort.InferenceSession.create;
  let seq = 0;
  let live = 0;
  let released = 0;
  let activeCreates = 0;
  let maxConcurrentCreates = 0;
  const sessions = [];

  ort.InferenceSession.create = async (bytes) => {
    const id = ++seq;
    activeCreates++;
    maxConcurrentCreates = Math.max(maxConcurrentCreates, activeCreates);
    try {
      if (onCreate) await onCreate(id, bytes);
    } finally {
      activeCreates--;
    }
    live++;
    const session = {
      id,
      released: false,
      async run(feeds) {
        if (session.released) throw new Error(`Use-after-release on session ${id}`);
        if (onRun) return onRun(session, feeds);
        if (feeds.token_ids) {
          return { embeddings: { data: new Float32Array(2), dispose() {} } };
        }
        if (feeds.c) {
          return { flow_dir: { data: new Float32Array(2), dispose() {} } };
        }
        if (feeds.latent) {
          return { audio_frame: { data: new Float32Array(1920), dispose() {} } };
        }
        return {
          conditioning: { data: new Float32Array(2), dispose() {} },
          eos_logit: { data: new Float32Array([1]), dispose() {} },
        };
      },
      async release() {
        if (!session.released) {
          session.released = true;
          live--;
          released++;
        }
      },
    };
    sessions.push(session);
    return session;
  };
  t.after(() => { ort.InferenceSession.create = origCreate; });
  return {
    sessions,
    stats: () => ({ created: seq, live, released, maxConcurrentCreates }),
  };
}

function wireMimiPort(selfShim, { onLoad } = {}) {
  const channel = new MessageChannel();
  selfShim.dispatch("message", { type: "init-port", port: channel.port1 });
  channel.port2.onmessage = (event) => {
    const msg = event.data;
    if (msg?.type === "load-mimi") {
      if (onLoad) onLoad(msg, channel.port2);
      else channel.port2.postMessage({ type: "mimi-loaded", loadId: msg.loadId, ortInitialized: true });
    }
  };
  return channel.port2;
}

// ---------------------------------------------------------------------------
// CE-1: PlaybackPipeline.NoStaleStopKillsNewerRun
// ---------------------------------------------------------------------------
test("CE-1 (NoStaleStopKillsNewerRun): delayed stop(1) must not kill active run 2 in mimi-worker", async (t) => {
  const { selfShim, posted } = makeWorkerSelf(t);
  makeOrtMock(t);
  await import(`../mimi-worker.mjs?ce=1&t=${Date.now()}`);

  const channel = new MessageChannel();
  selfShim.dispatch("message", { type: "init-port", port: channel.port1 });
  const loaded = deferred();
  channel.port2.onmessage = (ev) => {
    if (ev.data?.type === "mimi-loaded") loaded.resolve();
    if (ev.data?.type === "mimi-load-error") loaded.reject(new Error(ev.data.error));
  };

  channel.port2.postMessage({
    type: "load-mimi",
    loadId: 1,
    bundle: "english",
    sampleRate: 24_000,
    latentDim: 2,
    mimiInitBuf: makeMimiInitBytes(),
    mimiModelBuf: new ArrayBuffer(1),
  });
  await loaded.promise;

  // Run 2 starts on mimiPort, then delayed stop(1) arrives on self.
  channel.port2.postMessage({ type: "run-begin", runId: 2, speed: 1, sampleRate: 24_000, startSeconds: 0 });
  await new Promise((r) => setTimeout(r, 15));
  selfShim.dispatch("message", { type: "stop", runId: 1 });

  const latents = new Float32Array(2).buffer;
  channel.port2.postMessage({ type: "chunk-begin", runId: 2, chunkIndex: 0, from: 0, weights: [1], chunkChars: 10 });
  channel.port2.postMessage({ type: "subchunk-reset", runId: 2 });
  channel.port2.postMessage({ type: "decode-batch", runId: 2, chunkIndex: 0, count: 1, latents, fadeIn: true, fadeOut: true }, [latents]);
  channel.port2.postMessage({ type: "chunk-end", runId: 2, chunkIndex: 0, completed: 1, total: 1, isLast: true, from: 0, weights: [1] });
  channel.port2.postMessage({ type: "run-end", runId: 2 });
  await new Promise((r) => setTimeout(r, 40));

  channel.port1.close();
  channel.port2.close();
  assert.ok(posted.some((m) => m.type === "audio" && m.runId === 2), "expected audio for run 2");
  assert.ok(posted.some((m) => m.type === "done" && m.runId === 2), "expected done for run 2");
});

// ---------------------------------------------------------------------------
// CE-2a & CE-2b: PlaybackPipeline.NoStuckPlayingAfterDone
// ---------------------------------------------------------------------------
test("CE-2a (NoStuckPlayingAfterDone): resume after done during deferred suspend must finish", async (t) => {
  const f = playerFixture(t, { audioCtxOptions: { deferSuspend: true } });
  await f.player.start(async () => content);
  f.engine.handlers.onAudio({ chunkIndex: 0, samples: new Float32Array(24_000), sampleRate: 24_000, durationSeconds: 1.0 });
  assert.equal(f.updates.at(-1).state, "playing");

  // User pauses (suspend() stays pending, ctx.state is still "running").
  await f.player.togglePause();
  // Last scheduled buffer finishes and done arrives while paused.
  f.ctx.sources[0].finish();
  f.engine.handlers.onDone();
  // User resumes while suspend() is still pending, then suspend() resolves.
  await f.player.togglePause();
  f.ctx.pendingSuspends.shift()();
  await flushMicrotasks();

  assert.equal(f.updates.at(-1).state, "finished");
});

test("CE-2b (NoStuckPlayingAfterDone): resume after underrun, pause, and done must finish", async (t) => {
  const f = playerFixture(t);
  await f.player.start(async () => content);
  f.engine.handlers.onAudio({ chunkIndex: 0, samples: new Float32Array(24_000), sampleRate: 24_000, durationSeconds: 1.0 });
  f.ctx.sources[0].finish(); // underrun -> rebuffering
  await f.player.togglePause();
  f.engine.handlers.onDone();
  await f.player.togglePause();
  await flushMicrotasks();

  assert.equal(f.updates.at(-1).state, "finished");
});

// ---------------------------------------------------------------------------
// CE-3a & CE-3b: PlaybackPipeline.AudioContextMatchesPlaybackState
// ---------------------------------------------------------------------------
test("CE-3a (AudioContextMatchesPlaybackState): resume during pending suspend must end running", async (t) => {
  const f = playerFixture(t, { audioCtxOptions: { deferSuspend: true } });
  await f.player.start(async () => content);
  f.engine.handlers.onAudio({ chunkIndex: 0, samples: new Float32Array(24_000), sampleRate: 24_000, durationSeconds: 1.0 });
  assert.equal(f.updates.at(-1).state, "playing");

  await f.player.togglePause();
  await f.player.play();
  f.ctx.pendingSuspends.shift()();
  await flushMicrotasks();

  assert.equal(f.updates.at(-1).state, "playing");
  assert.equal(f.ctx.state, "running");
});

test("CE-3b (AudioContextMatchesPlaybackState): stale resume settling after pause must end suspended", async (t) => {
  const f = playerFixture(t, { audioCtxOptions: { state: "suspended", deferResume: true } });
  await f.player.start(async () => content);
  f.engine.handlers.onAudio({ chunkIndex: 0, samples: new Float32Array(24_000), sampleRate: 24_000, durationSeconds: 1.0 });
  assert.equal(f.ctx.pendingResumes.length, 1);

  await f.player.togglePause();
  assert.equal(f.ctx.state, "suspended");
  assert.equal(f.updates.at(-1).paused, true);

  // Stale resume() from before pause finally resolves.
  f.ctx.pendingResumes.shift()();
  await flushMicrotasks();

  assert.equal(f.updates.at(-1).paused, true);
  assert.equal(f.ctx.state, "suspended");
});

// ---------------------------------------------------------------------------
// CE-4: PlaybackPipeline.DisposedShutdownDoesNotClobberNewPlayer
// ---------------------------------------------------------------------------
test("CE-4 (DisposedShutdownDoesNotClobberNewPlayer): late shutdown() after dispose() must not clear new player bookmark", async (t) => {
  const { bookmark } = makeBookmark();
  const ready1 = deferred();
  const f1 = playerFixture(t, { bookmarkReady: ready1.promise });
  const stopPromise = f1.player.shutdown();
  f1.player.dispose();

  // New player starts and saves its bookmark while player1 is still awaiting ready1.
  const f2 = playerFixture(t, { bookmark });
  await f2.player.start(async () => content);
  f2.player.savePosition(true);
  assert.ok(bookmark.load() !== null);

  ready1.resolve(bookmark);
  await stopPromise;

  assert.ok(bookmark.load() !== null, "player1's late shutdown cleared player2's bookmark");
});

// ---------------------------------------------------------------------------
// CE-5: ModelLoading.NoUseAfterReleaseDuringSynthesis
// ---------------------------------------------------------------------------
test("CE-5 (NoUseAfterReleaseDuringSynthesis): aborted preload cache hit must not release active synthesis bundle", async (t) => {
  const { selfShim, posted } = makeWorkerSelf(t);
  const entries = makeModelEntries();
  const gate = deferred();
  let holdFrBundle = false;
  makeFakeIndexedDb(t, {
    entries,
    onGet(key, deliver) {
      if (holdFrBundle && key === "rev/french/bundle.json") {
        void gate.promise.then(deliver);
      } else {
        queueMicrotask(deliver);
      }
    },
  });
  const synthEntered = deferred();
  const synthRelease = deferred();
  const ortMock = makeOrtMock(t, {
    async onRun(session, feeds) {
      if (feeds.token_ids) {
        synthEntered.resolve();
        await synthRelease.promise;
        return { embeddings: { data: new Float32Array(2), dispose() {} } };
      }
      if (feeds.c) return { flow_dir: { data: new Float32Array(2), dispose() {} } };
      return {
        conditioning: { data: new Float32Array(2), dispose() {} },
        eos_logit: { data: new Float32Array([1]), dispose() {} },
      };
    },
  });

  await import(`../tts-worker.mjs?ce=5&t=${Date.now()}`);
  const port = wireMimiPort(selfShim);

  // Warm english bundle.
  selfShim.dispatch("message", { type: "preload", bundle: "english", voice: "jane", modelBaseUrl: "/api/models", revision: "rev" });
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(ortMock.stats().live, 3);

  // Start french preload whose IndexedDB cache read for bundle.json is delayed.
  holdFrBundle = true;
  selfShim.dispatch("message", { type: "preload", bundle: "french", voice: "estelle", modelBaseUrl: "/api/models", revision: "rev" });
  await new Promise((r) => setTimeout(r, 15));

  // Start english narration, aborting the french preload and entering active synthesis.
  selfShim.dispatch("message", {
    type: "start",
    runId: 1,
    text: "Hello.",
    language: "en",
    bundle: "english",
    voice: "jane",
    speed: 1,
    modelBaseUrl: "/api/models",
    revision: "rev",
  });
  await Promise.race([
    synthEntered.promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error(`synthEntered timeout; posted=${JSON.stringify(posted)}`)), 2000).unref()),
  ]);

  // Now the aborted french IndexedDB read resolves.
  gate.resolve();
  await new Promise((r) => setTimeout(r, 25));
  const releasedDuringSynth = ortMock.stats().released;
  synthRelease.resolve();
  await new Promise((r) => setTimeout(r, 25));

  port.close();
  assert.equal(releasedDuringSynth, 0, "aborted preload released live sessions during active synthesis");
  assert.equal(posted.some((m) => m.type === "error" && m.runId === 1), false);
});

// ---------------------------------------------------------------------------
// CE-6: ModelLoading.AbortedLoadNeverDestroysLiveBundle
// ---------------------------------------------------------------------------
test("CE-6 (AbortedLoadNeverDestroysLiveBundle): aborted preload must not release already-loaded english bundle", async (t) => {
  const { selfShim } = makeWorkerSelf(t);
  const entries = makeModelEntries();
  const gate = deferred();
  let holdFrBundle = false;
  makeFakeIndexedDb(t, {
    entries,
    onGet(key, deliver) {
      if (holdFrBundle && key === "rev/french/bundle.json") {
        void gate.promise.then(deliver);
      } else {
        queueMicrotask(deliver);
      }
    },
  });
  const ortMock = makeOrtMock(t);
  await import(`../tts-worker.mjs?ce=6&t=${Date.now()}`);
  const port = wireMimiPort(selfShim);

  // Warm english bundle.
  selfShim.dispatch("message", { type: "preload", bundle: "english", voice: "jane", modelBaseUrl: "/api/models", revision: "rev" });
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(ortMock.stats().live, 3);

  // Start french preload (delayed cache hit), then supersede it with english preload.
  holdFrBundle = true;
  selfShim.dispatch("message", { type: "preload", bundle: "french", voice: "estelle", modelBaseUrl: "/api/models", revision: "rev" });
  await new Promise((r) => setTimeout(r, 15));
  selfShim.dispatch("message", { type: "preload", bundle: "english", voice: "jane", modelBaseUrl: "/api/models", revision: "rev" });
  await new Promise((r) => setTimeout(r, 15));

  gate.resolve();
  await new Promise((r) => setTimeout(r, 30));

  port.close();
  assert.equal(ortMock.stats().live, 3, "expected loaded english bundle (3 sessions) to remain intact");
  assert.equal(ortMock.stats().released, 0);
});

// ---------------------------------------------------------------------------
// CE-7: ModelLoading.NoConcurrentCompile
// ---------------------------------------------------------------------------
test("CE-7 (NoConcurrentCompile): overlapping preloads must serialize ONNX session creation", async (t) => {
  const { selfShim } = makeWorkerSelf(t);
  makeFakeIndexedDb(t, { entries: makeModelEntries() });
  const firstCreate = deferred();
  const ortMock = makeOrtMock(t, {
    async onCreate(id) {
      if (id === 1) await firstCreate.promise;
    },
  });
  await import(`../tts-worker.mjs?ce=7&t=${Date.now()}`);
  const port = wireMimiPort(selfShim);

  selfShim.dispatch("message", { type: "preload", bundle: "english", voice: "jane", modelBaseUrl: "/api/models", revision: "rev" });
  await new Promise((r) => setTimeout(r, 20));
  // Start a second preload while load 1 is still inside InferenceSession.create().
  selfShim.dispatch("message", { type: "preload", bundle: "french", voice: "estelle", modelBaseUrl: "/api/models", revision: "rev" });
  await new Promise((r) => setTimeout(r, 25));

  firstCreate.resolve();
  await new Promise((r) => setTimeout(r, 40));

  port.close();
  assert.equal(ortMock.stats().maxConcurrentCreates, 1, "expected serialized ONNX session compilation");
});

// ---------------------------------------------------------------------------
// CE-8: ModelLoading.AbortedPreloadNeverClobbersReady
// ---------------------------------------------------------------------------
test("CE-8 (AbortedPreloadNeverClobbersReady): aborted preload must not emit preload-error after superseding load succeeds", async (t) => {
  const { selfShim, posted } = makeWorkerSelf(t);
  const entries = makeModelEntries();
  const gate = deferred();
  let holdFrBundle = false;
  makeFakeIndexedDb(t, {
    entries,
    onGet(key, deliver) {
      if (holdFrBundle && key === "rev/french/bundle.json") {
        void gate.promise.then(deliver);
      } else {
        queueMicrotask(deliver);
      }
    },
  });
  makeOrtMock(t);
  await import(`../tts-worker.mjs?ce=8&t=${Date.now()}`);
  const port = wireMimiPort(selfShim);

  // Cold worker: nothing is loaded yet, so the english preload must cancel the french one.
  holdFrBundle = true;
  selfShim.dispatch("message", { type: "preload", bundle: "french", voice: "estelle", modelBaseUrl: "/api/models", revision: "rev" });
  await new Promise((r) => setTimeout(r, 15));
  selfShim.dispatch("message", { type: "preload", bundle: "english", voice: "jane", modelBaseUrl: "/api/models", revision: "rev" });
  await new Promise((r) => setTimeout(r, 15));

  gate.resolve();
  await new Promise((r) => setTimeout(r, 120));

  port.close();
  assert.deepEqual(posted.filter((m) => m.type === "preload-error"), []);
});

// ---------------------------------------------------------------------------
// CE-4b & CE-5b: Additional regression coverage for shared engine and active-run preload
// ---------------------------------------------------------------------------
test("CE-4b: disposing a finished player must not stop a newer player's active run on a shared BrowserTtsEngine", async (t) => {
  const { readFileSync } = await import("node:fs");
  const engineSrc = readFileSync(new URL("../tts-engine.mjs", import.meta.url), "utf8")
    .replace('import ttsWorkerUrl from "./tts-worker.mjs?worker&url";', 'const ttsWorkerUrl = "/tts-worker.mjs";')
    .replace('import mimiWorkerUrl from "./mimi-worker.mjs?worker&url";', 'const mimiWorkerUrl = "/mimi-worker.mjs";');
  const { BrowserTtsEngine } = await import(`data:text/javascript;base64,${Buffer.from(engineSrc).toString("base64")}`);
  const sent = [];
  const engine = new BrowserTtsEngine({
    createWorker: () => ({
      addEventListener() {},
      postMessage(msg) { sent.push(msg); },
      terminate() {},
    }),
  });
  engine.configure({
    modelBaseUrl: "/api/models",
    revision: "rev",
    voices: [{ id: "jane", language: "en", bundle: "english" }],
  });
  const { bookmark } = makeBookmark();
  const f1 = playerFixture(t, { bookmark });
  const f2 = playerFixture(t, { bookmark });
  f1.player.engine = engine;
  f2.player.engine = engine;

  await f1.player.start(async () => content);
  const run1 = f1.player.runId;
  assert.equal(run1, 1);
  f1.player.finish();

  await f2.player.start(async () => content);
  const run2 = f2.player.runId;
  assert.equal(run2, 2);

  // Disposing player1 after it finished must not stop run2.
  f1.player.dispose();
  assert.equal(engine.activeRunId, run2);
  assert.equal(sent.some((m) => m.type === "stop" && m.runId === run2), false);

  // Direct stale stop(run1) and sendDemand(..., run1) are also ignored.
  engine.stop(run1);
  engine.sendDemand(99, run1);
  assert.equal(engine.activeRunId, run2);
  assert.equal(sent.some((m) => m.type === "demand" && m.bufferedAheadSeconds === 99), false);
});

test("CE-5b: cross-bundle preload arriving during active synthesis must not release active bundle sessions", async (t) => {
  const { selfShim, posted } = makeWorkerSelf(t);
  makeFakeIndexedDb(t, { entries: makeModelEntries() });
  const synthEntered = deferred();
  const synthRelease = deferred();
  const ortMock = makeOrtMock(t, {
    async onRun(session, feeds) {
      if (feeds.token_ids) {
        synthEntered.resolve();
        await synthRelease.promise;
        return { embeddings: { data: new Float32Array(2), dispose() {} } };
      }
      if (feeds.c) return { flow_dir: { data: new Float32Array(2), dispose() {} } };
      return {
        conditioning: { data: new Float32Array(2), dispose() {} },
        eos_logit: { data: new Float32Array([1]), dispose() {} },
      };
    },
  });
  await import(`../tts-worker.mjs?ce=5b&t=${Date.now()}`);
  const port = wireMimiPort(selfShim);

  selfShim.dispatch("message", { type: "preload", bundle: "english", voice: "jane", modelBaseUrl: "/api/models", revision: "rev" });
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(ortMock.stats().live, 3);

  selfShim.dispatch("message", {
    type: "start",
    runId: 1,
    text: "Hello.",
    language: "en",
    bundle: "english",
    voice: "jane",
    speed: 1,
    modelBaseUrl: "/api/models",
    revision: "rev",
  });
  await Promise.race([
    synthEntered.promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error("synthEntered timeout")), 2000).unref()),
  ]);

  // Cross-bundle preload arrives mid-synthesis -> must be ignored without releasing english sessions.
  selfShim.dispatch("message", { type: "preload", bundle: "french", voice: "estelle", modelBaseUrl: "/api/models", revision: "rev" });
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(ortMock.stats().released, 0);
  assert.equal(ortMock.stats().live, 3);

  synthRelease.resolve();
  await new Promise((r) => setTimeout(r, 40));
  port.close();
  assert.equal(posted.some((m) => m.type === "error" && m.runId === 1), false);
});

test("CE-5c: start() deduplicating onto an in-flight same-bundle preload must not self-abort", async (t) => {
  const { selfShim, posted } = makeWorkerSelf(t);
  const entries = makeModelEntries();
  const gate = deferred();
  let holdEnBundle = true;
  makeFakeIndexedDb(t, {
    entries,
    onGet(key, deliver) {
      if (holdEnBundle && key === "rev/english/bundle.json") {
        void gate.promise.then(deliver);
      } else {
        queueMicrotask(deliver);
      }
    },
  });
  const ortMock = makeOrtMock(t);
  await import(`../tts-worker.mjs?ce=5c&t=${Date.now()}`);
  const port = wireMimiPort(selfShim);

  // Cold preload starts, then start() arrives for the same bundle before preload finishes.
  selfShim.dispatch("message", { type: "preload", bundle: "english", voice: "jane", modelBaseUrl: "/api/models", revision: "rev" });
  await new Promise((r) => setTimeout(r, 15));
  selfShim.dispatch("message", {
    type: "start",
    runId: 1,
    text: "Hello.",
    language: "en",
    bundle: "english",
    voice: "jane",
    speed: 1,
    modelBaseUrl: "/api/models",
    revision: "rev",
  });
  await new Promise((r) => setTimeout(r, 15));
  holdEnBundle = false;
  gate.resolve();
  await new Promise((r) => setTimeout(r, 120));

  assert.deepEqual(posted.filter((m) => m.type === "error"), []);
  assert.equal(ortMock.stats().live, 3);

  // After run 1 finishes naturally, a cross-bundle preload must not stay blocked.
  selfShim.dispatch("message", { type: "preload", bundle: "french", voice: "estelle", modelBaseUrl: "/api/models", revision: "rev" });
  await new Promise((r) => setTimeout(r, 80));

  port.close();
  assert.equal(ortMock.stats().live, 3);
  assert.equal(ortMock.stats().released, 3);
});



// ---------------------------------------------------------------------------
// CE-3c: AudioContextMatchesPlaybackState across an interruption (phone call, Siri)
// ---------------------------------------------------------------------------
test("CE-3c (AudioContextMatchesPlaybackState): interruption pause must leave the context suspended after the interruption ends", async (t) => {
  const { player, engine, ctx } = playerFixture(t);
  await player.start(async () => content);
  engine.handlers.onAudio({ chunkIndex: 0, samples: new Float32Array(24_000), sampleRate: 24_000, durationSeconds: 1 });
  await flushMicrotasks();
  assert.equal(player.phase, "playing");

  ctx.state = "interrupted";
  ctx.onstatechange();
  await flushMicrotasks();
  // WebKit puts an interrupted context back to "running" on its own when the interruption ends.
  ctx.state = "running";
  ctx.onstatechange();
  await flushMicrotasks();

  assert.equal(player.phase, "paused");
  assert.ok(player.scheduled.length > 0);
  assert.equal(ctx.state, "suspended");
});

// ---------------------------------------------------------------------------
// CE-5d: NoUseAfterReleaseDuringSynthesis when stop() lands mid session.run()
// ---------------------------------------------------------------------------
test("CE-5d (NoUseAfterReleaseDuringSynthesis): preload after stop must not release sessions the stopped run is still using", async (t) => {
  const { selfShim } = makeWorkerSelf(t);
  makeFakeIndexedDb(t, { entries: makeModelEntries() });
  const synthEntered = deferred();
  const synthRelease = deferred();
  const ortMock = makeOrtMock(t, {
    async onRun(session, feeds) {
      if (feeds.token_ids) {
        synthEntered.resolve();
        await synthRelease.promise;
        return { embeddings: { data: new Float32Array(2), dispose() {} } };
      }
      if (feeds.c) return { flow_dir: { data: new Float32Array(2), dispose() {} } };
      return {
        conditioning: { data: new Float32Array(2), dispose() {} },
        eos_logit: { data: new Float32Array([1]), dispose() {} },
      };
    },
  });
  await import(`../tts-worker.mjs?ce=5d&t=${Date.now()}`);
  const port = wireMimiPort(selfShim);

  selfShim.dispatch("message", { type: "preload", bundle: "english", voice: "jane", modelBaseUrl: "/api/models", revision: "rev" });
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(ortMock.stats().live, 3);

  selfShim.dispatch("message", {
    type: "start", runId: 1, text: "Hello.", language: "en", bundle: "english", voice: "jane",
    speed: 1, modelBaseUrl: "/api/models", revision: "rev",
  });
  await synthEntered.promise;

  // The user presses Stop, then picks a French voice (main.js preloads on voice change).
  selfShim.dispatch("message", { type: "stop", runId: 1 });
  selfShim.dispatch("message", { type: "preload", bundle: "french", voice: "estelle", modelBaseUrl: "/api/models", revision: "rev" });
  await new Promise((r) => setTimeout(r, 40));
  const releasedWhileRunPending = ortMock.sessions.filter((s) => s.id <= 3 && s.released).length;

  synthRelease.resolve();
  await new Promise((r) => setTimeout(r, 40));
  port.close();
  assert.equal(releasedWhileRunPending, 0, "english sessions released while the stopped run was inside session.run()");
  // Once the stopped run leaves run(), the french preload goes ahead.
  assert.equal(ortMock.sessions.filter((s) => s.id <= 3 && s.released).length, 3);
  assert.equal(ortMock.stats().live, 3);
});

// ---------------------------------------------------------------------------
// CE-9a & CE-9b: NoSessionLeakWhenQuiescent after a real (non-abort) compile failure
// ---------------------------------------------------------------------------
test("CE-9a (NoSessionLeakWhenQuiescent): a real flow compile failure must cancel its Mimi load", async (t) => {
  const { selfShim, posted } = makeWorkerSelf(t);
  makeFakeIndexedDb(t, { entries: makeModelEntries() });
  let failNextCreate = false;
  makeOrtMock(t, {
    async onCreate() {
      if (failNextCreate) {
        failNextCreate = false;
        throw new Error("corrupt text_conditioner.onnx");
      }
    },
  });
  await import(`../tts-worker.mjs?ce=9a&t=${Date.now()}`);
  const portMsgs = [];
  const channel = new MessageChannel();
  selfShim.dispatch("message", { type: "init-port", port: channel.port1 });
  channel.port2.onmessage = (event) => {
    const msg = event.data;
    portMsgs.push({ type: msg.type, loadId: msg.loadId, bundle: msg.bundle });
    if (msg.type === "load-mimi") {
      setTimeout(() => channel.port2.postMessage({ type: "mimi-loaded", loadId: msg.loadId, ortInitialized: true }), 10);
    }
  };
  t.after(() => { channel.port1.close(); channel.port2.close(); });

  selfShim.dispatch("message", { type: "preload", bundle: "english", voice: "jane", modelBaseUrl: "/api/models", revision: "rev" });
  await new Promise((r) => setTimeout(r, 60));
  failNextCreate = true;
  selfShim.dispatch("message", { type: "preload", bundle: "french", voice: "estelle", modelBaseUrl: "/api/models", revision: "rev" });
  await new Promise((r) => setTimeout(r, 80));

  assert.deepEqual(posted.filter((m) => m.type === "preload-error").map((m) => m.error), ["corrupt text_conditioner.onnx"]);
  const frenchLoad = portMsgs.find((m) => m.type === "load-mimi" && m.bundle === "french");
  assert.ok(frenchLoad, "expected a french load-mimi");
  assert.ok(
    portMsgs.some((m) => m.type === "abort-load" && m.loadId === frenchLoad.loadId),
    "expected abort-load for the failed french Mimi load",
  );
});

test("CE-9b (NoSessionLeakWhenQuiescent): abort-load after a Mimi load finished must release that decoder", async (t) => {
  const { selfShim } = makeWorkerSelf(t);
  const ortMock = makeOrtMock(t);
  await import(`../mimi-worker.mjs?ce=9b&t=${Date.now()}`);
  const channel = new MessageChannel();
  selfShim.dispatch("message", { type: "init-port", port: channel.port1 });
  const loaded = deferred();
  channel.port2.onmessage = (ev) => {
    if (ev.data?.type === "mimi-loaded") loaded.resolve();
    if (ev.data?.type === "mimi-load-error") loaded.reject(new Error(ev.data.error));
  };
  t.after(() => { channel.port1.close(); channel.port2.close(); });

  channel.port2.postMessage({
    type: "load-mimi",
    loadId: 1,
    bundle: "french",
    sampleRate: 24_000,
    latentDim: 2,
    mimiInitBuf: makeMimiInitBytes(),
    mimiModelBuf: new ArrayBuffer(1),
  });
  await loaded.promise;
  assert.equal(ortMock.stats().live, 1);

  channel.port2.postMessage({ type: "abort-load", loadId: 1 });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(ortMock.stats().live, 0);
});
