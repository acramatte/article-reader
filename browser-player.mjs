const TRANSITIONS = {
  loading: ["generating", "paused", "stopping", "error"],
  generating: ["playing", "paused", "finished", "stopping", "error"],
  playing: ["paused", "finished", "stopping", "error"],
  paused: ["generating", "playing", "finished", "stopping", "error"],
  stopping: ["stopped", "error"],
  stopped: [],
  finished: [],
  error: [],
  disposed: [],
};

const ACTIVE = ["loading", "generating", "playing", "paused"];
const PLAYABLE = ["generating", "playing"];
const INITIAL_PREBUFFER_SECONDS = 0.6;
const REBUFFER_TARGET_SECONDS = 0.96;
const SCHEDULE_LEAD_SECONDS = 0.04;
const TICK_MS = 200;

export class BrowserPlayer {
  constructor({
    engine,
    audio,
    bookmarkReady,
    onUpdate,
    onRestore = () => {},
    onTimeline = () => {},
    createAudioContext = () => {
      const Ctor = globalThis.AudioContext || globalThis.webkitAudioContext;
      if (!Ctor) throw new Error("This browser does not support Web Audio playback.");
      return new Ctor();
    },
    now = () => performance.now(),
    setIntervalImpl = (fn, ms) => setInterval(fn, ms),
    clearIntervalImpl = (id) => clearInterval(id),
  }) {
    Object.assign(this, { engine, audio, onUpdate, onRestore, onTimeline, createAudioContext, now, setIntervalImpl, clearIntervalImpl });
    this.controller = new AbortController();
    this.ready = bookmarkReady.then((bookmark) => { this.bookmark = bookmark; });
    this.phase = "loading";
    this.resumeTo = null;
    this.needsGesture = false;
    this.recovered = false;
    this.startedFromRecovery = false;
    this.recoveredChunkIndex = 0;
    this.content = null;
    this.sentences = [];
    this.timings = [];
    this.completed = 0;
    this.total = 0;
    this.firstAudioSeconds = null;
    this.underruns = 0;
    this.loadingModel = false;
    this.downloadPercent = null;
    this.error = undefined;
    this.warning = null;
    this.generationDone = false;
    this.rebuffering = false;
    this.pendingPcm = [];
    this.pendingDuration = 0;
    this.scheduled = [];
    this.nextStartTime = 0;
    this.scheduledEndRecTime = 0;
    this.lastPosition = 0;
    this.currentChunkIndex = 0;
    this.startedAt = now();
    this.audioCtx = null;
    this.ownsAudioCtx = false;
    this.suspendPromise = null;
    this.runId = null;
    this.startedRun = false;
    this.tickTimer = null;
  }

  get active() { return ACTIVE.includes(this.phase); }
  get paused() { return this.phase === "paused"; }
  get state() { return this.phase === "paused" ? this.resumeTo : this.phase; }

  enter(next, { needsGesture = false } = {}) {
    const from = this.phase;
    if (next !== "disposed" && !TRANSITIONS[from].includes(next)) return false;
    this.phase = next;
    this.resumeTo = next === "paused" ? (PLAYABLE.includes(from) ? from : "generating") : null;
    this.needsGesture = next === "paused" && needsGesture;
    if (ACTIVE.includes(from) && !this.active) {
      this.controller.abort();
      this.loadingModel = false;
      this.downloadPercent = null;
      this.warning = null;
      this.stopTick();
    }
    return true;
  }

  ensureAudioContext() {
    if (this.audioCtx) return this.audioCtx;
    this.audioCtx = this.createAudioContext();
    this.ownsAudioCtx = true;
    this.audioCtx.onstatechange = () => {
      if (!this.active) return;
      if (this.audioCtx.state === "interrupted" && PLAYABLE.includes(this.phase)) {
        this.lastPosition = this.position();
        this.enter("paused");
        this.stopTick();
        this.suspendAudioContext();
        this.audio?.pause?.();
        this.savePosition(true);
        this.updateMediaSession();
        this.emit();
      } else if (this.audioCtx.state === "running" && this.paused && !this.suspendPromise) {
        // WebKit resumes an interrupted context on its own when the interruption ends.
        this.suspendAudioContext();
      }
    };
    return this.audioCtx;
  }

  // Must run synchronously inside a user click/submit gesture before any await for iOS Safari / Android Brave.
  unlockAudio() {
    const ctx = this.ensureAudioContext();
    if (ctx.state === "suspended") {
      void ctx.resume().catch(() => {});
    }
    try {
      const silent = ctx.createBuffer(1, 1, ctx.sampleRate || 24_000);
      const source = ctx.createBufferSource();
      source.buffer = silent;
      source.connect(ctx.destination);
      source.start(0);
    } catch {
      /* Ignore unlock errors in restricted/mock environments. */
    }
    if (this.audio) {
      if (this.audio.getAttribute("src") !== "/silence.wav") {
        this.audio.src = "/silence.wav";
      }
      this.audio.loop = true;
    }
  }

  startKeepAlive() {
    if (!this.audio) return;
    if (this.audio.getAttribute("src") !== "/silence.wav") {
      this.audio.src = "/silence.wav";
    }
    this.audio.loop = true;
    void this.audio.play?.()?.catch?.(() => {});
  }

  queuedSeconds() {
    const ctxAhead = this.audioCtx && this.scheduled.length > 0
      ? Math.max(0, this.nextStartTime - this.audioCtx.currentTime)
      : 0;
    return ctxAhead + this.pendingDuration;
  }

  bufferedSeconds() {
    if (this.rebuffering && !this.paused) return 0;
    return this.queuedSeconds();
  }

  position() {
    if (!this.audioCtx || this.scheduled.length === 0) return this.lastPosition;
    const now = this.audioCtx.currentTime;
    for (const seg of this.scheduled) {
      if (now < seg.startCtxTime) return this.lastPosition;
      if (now < seg.endCtxTime) {
        return seg.startRecTime + Math.min(seg.endRecTime - seg.startRecTime, now - seg.startCtxTime);
      }
    }
    return this.scheduled.at(-1).endRecTime;
  }

  activeChunkIndex() {
    if (!this.audioCtx || this.scheduled.length === 0) return this.currentChunkIndex;
    const now = this.audioCtx.currentTime;
    for (const seg of this.scheduled) {
      if (now < seg.endCtxTime) return seg.chunkIndex;
    }
    return this.scheduled.at(-1).chunkIndex;
  }

  emit() {
    if (this.phase === "disposed") return;
    this.onUpdate({
      state: this.state,
      paused: this.paused,
      bufferedSeconds: this.bufferedSeconds(),
      completed: this.completed,
      total: this.total,
      firstAudioSeconds: this.firstAudioSeconds,
      underruns: this.underruns,
      loadingModel: Boolean(this.loadingModel && this.firstAudioSeconds === null && this.active && !this.paused),
      downloadPercent: this.downloadPercent,
      warming: false,
      error: this.error,
      warning: this.warning || this.bookmark?.warning,
      recovering: false,
      recovered: this.recovered,
      positionSeconds: this.position(),
      retryAvailable: false,
      needsGesture: this.needsGesture,
    });
  }

  suspendAudioContext() {
    const promise = this.audioCtx?.suspend?.();
    if (!promise) return;
    const tracked = Promise.resolve(promise)
      .catch(() => {})
      .finally(() => {
        if (this.suspendPromise === tracked) this.suspendPromise = null;
        if (PLAYABLE.includes(this.phase)) this.ensureContextPlaying();
      });
    this.suspendPromise = tracked;
  }

  startTick() {
    if (this.tickTimer !== null) return;
    this.tickTimer = this.setIntervalImpl(() => {
      if (!this.active || this.paused) return;
      this.engine.sendDemand(this.queuedSeconds(), this.runId);
      this.savePosition();
      this.updateMediaSession();
      this.emit();
    }, TICK_MS);
  }

  stopTick() {
    if (this.tickTimer !== null) {
      this.clearIntervalImpl(this.tickTimer);
      this.tickTimer = null;
    }
  }

  async start(prepare) {
    try {
      await this.ready;
      if (!this.active) return;
      this.bookmark.clear();
      const content = await prepare(this.controller.signal);
      if (!this.active) return;
      if (!this.enter("generating")) return;
      this.content = content;
      this.title = content.title || "Pasted text";
      this.lastPosition = 0;
      this.scheduledEndRecTime = 0;
      this.currentChunkIndex = 0;
      this.startedAt = this.now();
      this.bindMediaSession();
      this.emit();
      this.startSynthesis(0, 0);
    } catch (error) {
      if (this.active) this.fail(error.message);
    }
  }

  startSynthesis(startChunk, startSeconds) {
    this.generationDone = false;
    this.scheduledEndRecTime = startSeconds;
    this.lastPosition = startSeconds;
    this.currentChunkIndex = startChunk;
    this.completed = startChunk;
    this.startTick();
    this.startedRun = true;
    this.runId = this.engine.start(
      {
        text: this.content.text,
        voice: this.content.voice,
        speed: this.content.speed,
        startChunk,
        startSeconds,
      },
      {
        onProgress: (state) => {
          if (!this.active) return;
          if (state.stage === "downloading" || state.stage === "compiling") {
            this.loadingModel = true;
            this.downloadPercent = state.stage === "downloading" ? state.percent : null;
          } else {
            this.loadingModel = false;
            this.downloadPercent = null;
          }
          this.emit();
        },
        onPlan: ({ sentences, totalChunks }) => {
          if (!this.active) return;
          this.sentences = sentences;
          this.total = totalChunks;
          this.onTimeline();
          this.savePosition(true);
          this.emit();
        },
        onTiming: ({ from, timings }) => {
          if (!this.active || !Array.isArray(timings)) return;
          timings.forEach((timing, i) => { this.timings[from + i] = timing; });
          this.onTimeline();
        },
        onAudio: ({ chunkIndex, samples, sampleRate, durationSeconds }) => {
          if (!this.active) return;
          this.loadingModel = false;
          this.downloadPercent = null;
          const pcm = samples instanceof Float32Array ? samples : new Float32Array(samples);
          this.pendingPcm.push({ chunkIndex, samples: pcm, sampleRate, durationSeconds });
          this.pendingDuration += durationSeconds;
          if (this.phase === "generating") {
            this.ensureContextPlaying();
          } else if (this.phase === "playing") {
            this.pumpSchedule();
          }
          this.engine.sendDemand(this.queuedSeconds(), this.runId);
          this.emit();
        },
        onChunkDone: ({ completed, total, from, timings }) => {
          if (!this.active) return;
          this.completed = completed;
          this.total = total;
          if (Array.isArray(timings)) {
            timings.forEach((timing, i) => { this.timings[from + i] = timing; });
          }
          this.onTimeline();
          this.emit();
        },
        onDone: () => {
          if (!this.active) return;
          this.generationDone = true;
          if (this.phase === "generating") {
            this.ensureContextPlaying();
            if (this.scheduled.length === 0 && this.pendingPcm.length === 0 && this.phase === "generating") {
              this.finish();
              return;
            }
          } else if (this.phase === "playing") {
            this.pumpSchedule();
            if (this.scheduled.length === 0 && this.pendingPcm.length === 0) {
              this.finish();
              return;
            }
          }
          this.emit();
        },
        onError: (message) => {
          if (this.active) this.fail(message);
        },
      },
    ) ?? null;
  }

  ensureContextPlaying() {
    if (!PLAYABLE.includes(this.phase)) return;
    if (this.generationDone && this.scheduled.length === 0 && this.pendingPcm.length === 0) {
      this.finish();
      return;
    }
    if (this.suspendPromise) {
      void this.suspendPromise.then(() => {
        if (PLAYABLE.includes(this.phase)) this.ensureContextPlaying();
      });
      return;
    }
    let ctx;
    try {
      ctx = this.ensureAudioContext();
    } catch (error) {
      this.fail(error.message);
      return;
    }
    if (ctx.state === "running") {
      this.startKeepAlive();
      this.pumpSchedule();
      if (this.generationDone && this.scheduled.length === 0 && this.pendingPcm.length === 0 && PLAYABLE.includes(this.phase)) {
        this.finish();
        return;
      }
      if (this.scheduled.length > 0 && !this.rebuffering && this.phase === "generating") {
        this.enter("playing");
        this.firstAudioSeconds ??= (this.now() - this.startedAt) / 1000;
        this.updateMediaSession();
      }
      return;
    }
    ctx.resume().then(() => {
      if (!PLAYABLE.includes(this.phase)) {
        if (this.paused && ctx.state === "running") this.suspendAudioContext();
        return;
      }
      this.startKeepAlive();
      this.pumpSchedule();
      if (this.generationDone && this.scheduled.length === 0 && this.pendingPcm.length === 0 && PLAYABLE.includes(this.phase)) {
        this.finish();
        return;
      }
      if (this.scheduled.length > 0 && !this.rebuffering && this.phase === "generating") {
        this.enter("playing");
        this.firstAudioSeconds ??= (this.now() - this.startedAt) / 1000;
      }
      this.updateMediaSession();
      this.emit();
    }).catch((error) => {
      if (!PLAYABLE.includes(this.phase)) return;
      if (error?.name === "NotAllowedError") {
        this.enter("paused", { needsGesture: true });
        this.emit();
      } else {
        this.fail(error?.message || "Could not start audio playback.");
      }
    });
  }

  pumpSchedule() {
    if (!this.active || this.paused || this.needsGesture || !this.audioCtx) return;
    const ctx = this.audioCtx;
    if (ctx.state !== "running") return;

    if (this.firstAudioSeconds === null && !this.generationDone && this.pendingDuration < INITIAL_PREBUFFER_SECONDS) {
      return;
    }

    const ctxAhead = this.scheduled.length > 0 ? Math.max(0, this.nextStartTime - ctx.currentTime) : 0;
    if (this.rebuffering) {
      if (this.pendingDuration < REBUFFER_TARGET_SECONDS && !this.generationDone) return;
      this.rebuffering = false;
      this.nextStartTime = ctx.currentTime + SCHEDULE_LEAD_SECONDS;
    } else if (this.firstAudioSeconds !== null && ctxAhead < 0.02 && this.scheduled.length === 0 && !this.generationDone) {
      if (this.pendingDuration < REBUFFER_TARGET_SECONDS) {
        this.rebuffering = true;
        return;
      }
    }

    while (this.pendingPcm.length > 0) {
      const item = this.pendingPcm.shift();
      this.pendingDuration = Math.max(0, this.pendingDuration - item.durationSeconds);
      const buffer = ctx.createBuffer(1, item.samples.length, item.sampleRate);
      buffer.copyToChannel(item.samples, 0);
      const node = ctx.createBufferSource();
      node.buffer = buffer;
      node.connect(ctx.destination);
      if (this.scheduled.length === 0) {
        this.nextStartTime = ctx.currentTime + SCHEDULE_LEAD_SECONDS;
      } else if (this.nextStartTime <= ctx.currentTime) {
        if (this.firstAudioSeconds !== null) this.underruns++;
        this.nextStartTime = ctx.currentTime + SCHEDULE_LEAD_SECONDS;
      }
      const startCtxTime = this.nextStartTime;
      const endCtxTime = startCtxTime + buffer.duration;
      const startRecTime = this.scheduledEndRecTime;
      const endRecTime = startRecTime + buffer.duration;
      this.nextStartTime = endCtxTime;
      this.scheduledEndRecTime = endRecTime;
      const entry = { node, chunkIndex: item.chunkIndex, startCtxTime, endCtxTime, startRecTime, endRecTime };
      this.scheduled.push(entry);
      node.onended = () => this.onNodeEnded(entry);
      node.start(startCtxTime);
    }
  }

  onNodeEnded(entry) {
    const idx = this.scheduled.indexOf(entry);
    if (idx >= 0) this.scheduled.splice(idx, 1);
    try { entry.node.disconnect(); } catch { /* Ignore */ }
    if (!this.active) return;
    this.lastPosition = Math.max(this.lastPosition, entry.endRecTime);
    this.currentChunkIndex = entry.chunkIndex;
    if (this.scheduled.length === 0 && this.pendingPcm.length === 0) {
      if (this.generationDone) {
        this.finish();
        return;
      }
      if (this.phase === "playing") {
        this.underruns++;
        this.rebuffering = true;
        this.engine.sendDemand(0, this.runId);
        this.emit();
        return;
      }
    }
    this.pumpSchedule();
    this.engine.sendDemand(this.queuedSeconds(), this.runId);
  }

  async restore() {
    await this.ready;
    if (this.phase !== "loading") return false;
    const record = this.bookmark.load();
    if (!record) return false;
    this.content = {
      text: record.text,
      title: record.title,
      byline: record.byline,
      sourceUrl: record.sourceUrl,
      voice: record.voice,
      speed: record.speed,
    };
    this.title = record.title || "Pasted text";
    this.recovered = true;
    this.startedFromRecovery = false;
    this.recoveredChunkIndex = record.chunkIndex;
    this.currentChunkIndex = record.chunkIndex;
    this.lastPosition = record.positionSeconds;
    this.onRestore(this.content);
    this.enter("paused");
    this.bindMediaSession();
    this.emit();
    return true;
  }

  savePosition(force = false) {
    if (!this.bookmark || !this.content || !this.active) return;
    this.bookmark.save(
      {
        title: (this.content.title || "Pasted text").slice(0, 200),
        byline: (this.content.byline || "").slice(0, 500),
        sourceUrl: this.content.sourceUrl || "",
        text: this.content.text,
        voice: this.content.voice,
        speed: this.content.speed,
        chunkIndex: this.activeChunkIndex(),
        positionSeconds: this.position(),
      },
      force,
    );
  }

  async play() {
    if (this.phase === "paused") this.enter(this.resumeTo);
    else if (!PLAYABLE.includes(this.phase)) return;
    if (this.recovered && !this.startedFromRecovery) {
      this.startedFromRecovery = true;
      this.startedAt = this.now();
      this.unlockAudio();
      this.startSynthesis(this.recoveredChunkIndex, this.lastPosition);
      this.emit();
      return;
    }
    this.startTick();
    this.ensureContextPlaying();
    this.updateMediaSession();
    this.emit();
  }

  async togglePause() {
    if (this.phase === "paused") return this.play();
    if (!PLAYABLE.includes(this.phase)) return;
    this.lastPosition = this.position();
    this.enter("paused");
    this.stopTick();
    this.suspendAudioContext();
    this.audio?.pause?.();
    this.savePosition(true);
    this.updateMediaSession();
    this.emit();
  }

  finish() {
    if (!this.enter("finished")) return;
    this.startedRun = false;
    this.runId = null;
    this.stopAudioNodes();
    this.bookmark?.clear();
    this.updateMediaSession();
    this.emit();
  }

  fail(message) {
    if (!this.active) return;
    this.error = message;
    if (this.startedRun) this.engine.stop(this.runId);
    this.startedRun = false;
    this.runId = null;
    this.stopAudioNodes();
    this.enter("error");
    this.bookmark?.clear();
    this.updateMediaSession();
    this.emit();
  }

  stopAudioNodes() {
    this.stopTick();
    for (const entry of this.scheduled) {
      entry.node.onended = null;
      try { entry.node.stop(); } catch { /* Ignore */ }
      try { entry.node.disconnect(); } catch { /* Ignore */ }
    }
    this.scheduled = [];
    this.pendingPcm = [];
    this.pendingDuration = 0;
    this.rebuffering = false;
    if (this.audio) {
      this.audio.pause?.();
      try { this.audio.currentTime = 0; } catch { /* Ignore */ }
    }
  }

  async shutdown() {
    if (!this.enter("stopping")) return;
    if (this.startedRun) this.engine.stop(this.runId);
    this.startedRun = false;
    this.runId = null;
    this.stopAudioNodes();
    this.emit();
    await this.ready;
    if (this.phase !== "stopping") return;
    this.bookmark?.clear();
    this.enter("stopped");
    this.updateMediaSession();
    this.emit();
  }

  bindMediaSession() {
    if (!("mediaSession" in navigator)) return;
    if (typeof MediaMetadata !== "undefined") {
      navigator.mediaSession.metadata = new MediaMetadata({ title: this.title, artist: "Article Reader" });
    }
    for (const [action, handler] of [
      ["play", () => void this.play()],
      ["pause", () => { if (!this.paused) void this.togglePause(); }],
    ]) {
      try { navigator.mediaSession.setActionHandler(action, handler); } catch { /* Browser-dependent. */ }
    }
    this.updateMediaSession();
  }

  updateMediaSession() {
    if (!("mediaSession" in navigator)) return;
    navigator.mediaSession.playbackState = !this.active ? "none" : this.paused ? "paused" : "playing";
  }

  dispose() {
    if (this.phase === "disposed") return;
    this.savePosition(true);
    this.enter("disposed");
    if (this.startedRun) this.engine.stop(this.runId);
    this.startedRun = false;
    this.runId = null;
    this.stopAudioNodes();
    if (this.ownsAudioCtx && this.audioCtx) {
      void this.audioCtx.close?.().catch?.(() => {});
      this.audioCtx = null;
    }
    if ("mediaSession" in navigator) {
      navigator.mediaSession.metadata = null;
      navigator.mediaSession.playbackState = "none";
      for (const action of ["play", "pause"]) {
        try { navigator.mediaSession.setActionHandler(action, null); } catch { /* Browser-dependent. */ }
      }
    }
  }
}
