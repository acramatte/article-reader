import test from "node:test";
import assert from "node:assert/strict";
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

class FakeBufferSource {
  constructor(ctx) {
    this.ctx = ctx;
    this.buffer = null;
    this.onended = null;
    this.stopped = false;
    this.startedAt = null;
  }
  connect() {}
  disconnect() {}
  start(at) {
    this.startedAt = at;
    this.ctx.sources.push(this);
  }
  stop() {
    this.stopped = true;
  }
  finish() {
    this.ctx.currentTime = this.startedAt + this.buffer.duration;
    this.onended?.();
  }
}

class FakeAudioContext {
  constructor({ resumeReject = null } = {}) {
    this.state = "running";
    this.sampleRate = 24_000;
    this.currentTime = 0;
    this.destination = {};
    this.sources = [];
    this.resumeReject = resumeReject;
    this.closed = false;
  }
  createBuffer(channels, length, sampleRate) {
    return {
      channels,
      length,
      sampleRate,
      duration: length / sampleRate,
      copyToChannel() {},
    };
  }
  createBufferSource() {
    return new FakeBufferSource(this);
  }
  resume() {
    if (this.resumeReject) return Promise.reject(this.resumeReject);
    this.state = "running";
    return Promise.resolve();
  }
  suspend() {
    this.state = "suspended";
    return Promise.resolve();
  }
  close() {
    this.closed = true;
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
    },
    sendDemand(seconds) { this.demands.push(seconds); },
    stop() { this.stopped++; this.handlers = null; },
  };
}

function fixture(t, { audioCtxOptions } = {}) {
  const storage = new Map();
  const bookmark = new PlaybackBookmark({
    storage: () => ({
      getItem: (k) => storage.get(k) ?? null,
      setItem: (k, v) => storage.set(k, v),
      removeItem: (k) => storage.delete(k),
    }),
  });
  const engine = makeEngine();
  const audio = new FakeAudioElement();
  const ctx = new FakeAudioContext(audioCtxOptions);
  const updates = [];
  const restored = [];
  let clock = 1000;
  const player = new BrowserPlayer({
    engine,
    audio,
    bookmarkReady: Promise.resolve(bookmark),
    createAudioContext: () => ctx,
    onUpdate: (u) => updates.push(u),
    onRestore: (c) => restored.push(c),
    now: () => clock,
    setIntervalImpl: () => 1,
    clearIntervalImpl: () => {},
  });
  t.after(() => player.dispose());
  return { player, engine, audio, ctx, bookmark, updates, restored, advanceClock: (ms) => { clock += ms; } };
}

test("BrowserPlayer schedules chunks gaplessly, reports progress, pauses/resumes, and finishes cleanly", async (t) => {
  const f = fixture(t);
  await f.player.start(async () => content);
  assert.equal(f.updates.at(-1).state, "generating");
  assert.equal(f.engine.started.length, 1);

  f.engine.handlers.onPlan({ sentences: [[0, 15], [16, 32]], totalChunks: 2 });
  f.advanceClock(350);
  f.engine.handlers.onAudio({ chunkIndex: 0, samples: new Float32Array(24_000), sampleRate: 24_000, durationSeconds: 1.0 });
  f.engine.handlers.onAudio({ chunkIndex: 1, samples: new Float32Array(12_000), sampleRate: 24_000, durationSeconds: 0.5 });

  assert.equal(f.updates.at(-1).state, "playing");
  assert.equal(f.updates.at(-1).firstAudioSeconds, 0.35);
  assert.equal(f.audio.src, "/silence.wav");
  assert.equal(f.audio.paused, false);
  // Two buffers scheduled sample-accurately back-to-back.
  assert.equal(f.ctx.sources.length, 2);
  assert.equal(f.ctx.sources[1].startedAt, f.ctx.sources[0].startedAt + 1.0);

  // Pause & resume.
  await f.player.togglePause();
  assert.equal(f.updates.at(-1).paused, true);
  assert.equal(f.ctx.state, "suspended");
  assert.equal(f.audio.paused, true);
  assert.ok(f.bookmark.load() !== null);

  await f.player.togglePause();
  await Promise.resolve();
  assert.equal(f.updates.at(-1).paused, false);
  assert.equal(f.ctx.state, "running");

  // Natural completion clears bookmark once all scheduled buffers finish.
  f.engine.handlers.onChunkDone({ completed: 2, total: 2, from: 0, timings: [[0, 1], [1, 1.5]] });
  f.engine.handlers.onDone();
  f.ctx.sources[0].finish();
  assert.equal(f.updates.at(-1).state, "playing");
  f.ctx.sources[1].finish();
  assert.equal(f.updates.at(-1).state, "finished");
  assert.equal(f.bookmark.load(), null);
});

test("BrowserPlayer applies rebuffer hysteresis after underrun and resumes seamlessly", async (t) => {
  const f = fixture(t);
  await f.player.start(async () => content);
  f.engine.handlers.onAudio({ chunkIndex: 0, samples: new Float32Array(24_000), sampleRate: 24_000, durationSeconds: 1.0 });
  assert.equal(f.updates.at(-1).state, "playing");

  // Drain buffer before generation finishes -> underrun + rebuffer state.
  f.ctx.sources[0].finish();
  assert.equal(f.updates.at(-1).underruns, 1);
  assert.equal(f.updates.at(-1).bufferedSeconds, 0);

  // Small 0.4s chunk stays held until threshold (0.96s) is reached.
  f.engine.handlers.onAudio({ chunkIndex: 1, samples: new Float32Array(9_600), sampleRate: 24_000, durationSeconds: 0.4 });
  assert.equal(f.ctx.sources.length, 1);
  f.engine.handlers.onAudio({ chunkIndex: 1, samples: new Float32Array(14_400), sampleRate: 24_000, durationSeconds: 0.6 });
  assert.equal(f.ctx.sources.length, 3);
  assert.equal(f.ctx.sources[2].startedAt, f.ctx.sources[1].startedAt + 0.4);
});

test("BrowserPlayer surfaces model loading progress, handles autoplay denial, Stop, and reload recovery", async (t) => {
  const denied = fixture(t, { audioCtxOptions: { resumeReject: Object.assign(new Error("gesture"), { name: "NotAllowedError" }) } });
  denied.ctx.state = "suspended";
  await denied.player.start(async () => content);
  denied.engine.handlers.onProgress({ stage: "downloading", percent: 55 });
  assert.equal(denied.updates.at(-1).loadingModel, true);
  assert.equal(denied.updates.at(-1).downloadPercent, 55);
  denied.engine.handlers.onAudio({ chunkIndex: 0, samples: new Float32Array(24_000), sampleRate: 24_000, durationSeconds: 1 });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(denied.updates.at(-1).needsGesture, true);
  await denied.player.shutdown();
  assert.equal(denied.updates.at(-1).state, "stopped");
  assert.equal(denied.updates.at(-1).needsGesture, false);
  assert.equal(denied.engine.stopped, 1);

  // Reload recovery restores content paused and starts from saved chunk on Resume.
  const rec = fixture(t);
  rec.bookmark.save({ ...content, chunkIndex: 3, positionSeconds: 12.5 }, true);
  assert.equal(await rec.player.restore(), true);
  assert.deepEqual(rec.restored, [content]);
  assert.equal(rec.updates.at(-1).paused, true);
  assert.equal(rec.updates.at(-1).recovered, true);
  assert.equal(rec.engine.started.length, 0);
  await rec.player.togglePause();
  assert.equal(rec.engine.started.length, 1);
  assert.equal(rec.engine.started[0].startChunk, 3);
  assert.equal(rec.engine.started[0].startSeconds, 12.5);
});

test("BrowserPlayer keeps reporting true buffered seconds to backpressure when paused after an underrun", async (t) => {
  const f = fixture(t);
  await f.player.start(async () => content);
  f.engine.handlers.onAudio({ chunkIndex: 0, samples: new Float32Array(24_000), sampleRate: 24_000, durationSeconds: 1.0 });
  assert.equal(f.updates.at(-1).state, "playing");

  // Trigger underrun -> rebuffering = true.
  f.ctx.sources[0].finish();
  assert.equal(f.player.rebuffering, true);
  assert.equal(f.updates.at(-1).bufferedSeconds, 0);

  // Pause while rebuffering, then push 40 s of audio.
  await f.player.togglePause();
  assert.equal(f.updates.at(-1).paused, true);
  f.engine.handlers.onAudio({ chunkIndex: 1, samples: new Float32Array(24_000 * 40), sampleRate: 24_000, durationSeconds: 40.0 });
  assert.ok(f.engine.demands.at(-1) >= 30, `expected demand >= 30, got ${f.engine.demands.at(-1)}`);
  assert.ok(f.updates.at(-1).bufferedSeconds >= 30, `expected bufferedSeconds >= 30, got ${f.updates.at(-1).bufferedSeconds}`);

  // Resuming schedules the buffered audio cleanly.
  await f.player.togglePause();
  await Promise.resolve();
  assert.equal(f.updates.at(-1).paused, false);
  assert.equal(f.ctx.sources.length, 2);
  assert.equal(f.player.rebuffering, false);
});

test("BrowserPlayer schedules contiguous buffers gaplessly inside the final 20 ms and only counts true past-time underruns", async (t) => {
  const f = fixture(t);
  await f.player.start(async () => content);
  f.engine.handlers.onAudio({ chunkIndex: 0, samples: new Float32Array(24_000), sampleRate: 24_000, durationSeconds: 1.0 });
  assert.equal(f.ctx.sources[0].startedAt, 0.04);

  // Arrive in the last 10 ms of buffer 0 (1.03 vs end 1.04) -> 0 ms gap, 0 underruns.
  f.ctx.currentTime = 1.03;
  f.engine.handlers.onAudio({ chunkIndex: 1, samples: new Float32Array(24_000), sampleRate: 24_000, durationSeconds: 1.0 });
  assert.equal(f.ctx.sources[1].startedAt, 1.04);
  assert.equal(f.updates.at(-1).underruns, 0);

  // Advance past end of buffer 1 (2.05 vs end 2.04) while scheduled is non-empty -> real underrun.
  f.ctx.currentTime = 2.05;
  f.engine.handlers.onAudio({ chunkIndex: 2, samples: new Float32Array(24_000), sampleRate: 24_000, durationSeconds: 1.0 });
  assert.equal(f.updates.at(-1).underruns, 1);
  assert.ok(Math.abs(f.ctx.sources[2].startedAt - 2.09) < 1e-9);
});

test("BrowserPlayer applies live onTiming updates before onChunkDone", async (t) => {
  const f = fixture(t);
  await f.player.start(async () => content);
  f.engine.handlers.onPlan({ sentences: [[0, 15], [16, 32]], totalChunks: 1 });
  f.engine.handlers.onTiming({ from: 0, timings: [[0, 1.2], [1.2, 2.5]] });
  assert.deepEqual(f.player.timings, [[0, 1.2], [1.2, 2.5]]);
  assert.equal(f.updates.at(-1).completed, 0);

  f.engine.handlers.onChunkDone({ completed: 1, total: 1, from: 0, timings: [[0, 1.0], [1.0, 2.1]] });
  assert.deepEqual(f.player.timings, [[0, 1.0], [1.0, 2.1]]);
  assert.equal(f.updates.at(-1).completed, 1);
});

