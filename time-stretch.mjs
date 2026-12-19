// Stateful Hann-windowed WSOLA time-stretcher for pitch-preserving playback speed (0.5x–2.0x).
// Zero-copy passthrough at 1x speed.
export class StreamingTimeStretch {
  constructor({ sampleRate = 24_000, speed = 1 } = {}) {
    if (!Number.isFinite(speed) || speed < 0.5 || speed > 2) {
      throw new Error("Speed must be a finite number between 0.5 and 2.");
    }
    this.sampleRate = sampleRate;
    this.speed = speed;
    this.winLen = Math.round(sampleRate * 0.04) & ~1; // 960 samples (40 ms @ 24 kHz), even.
    this.synHop = this.winLen >> 1; // 480 samples (20 ms), 50% overlap.
    this.maxSearch = Math.round(sampleRate * 0.0075); // ±180 samples (±7.5 ms).
    this.window = new Float32Array(this.winLen);
    for (let i = 0; i < this.winLen; i++) {
      this.window[i] = 0.5 * (1 - Math.cos((2 * Math.PI * i) / this.winLen));
    }
    this.reset();
  }

  reset() {
    this.input = new Float32Array(0);
    this.inputPos = 0;
    this.prevTail = new Float32Array(this.synHop);
    this.naturalRef = null;
    this.started = false;
  }

  appendInput(chunk) {
    if (!chunk?.length) return;
    if (!this.input.length) {
      this.input = chunk.slice();
      return;
    }
    const merged = new Float32Array(this.input.length + chunk.length);
    merged.set(this.input, 0);
    merged.set(chunk, this.input.length);
    this.input = merged;
  }

  findBestOffset(nominal, allowMax) {
    if (!this.naturalRef || this.maxSearch === 0) {
      return Math.max(0, Math.min(nominal, allowMax));
    }
    const ref = this.naturalRef;
    const len = this.synHop;
    const start = Math.max(0, nominal - this.maxSearch);
    const end = Math.min(allowMax, nominal + this.maxSearch);
    let refEnergy = 0;
    for (let i = 0; i < len; i++) refEnergy += ref[i] * ref[i];
    if (refEnergy < 1e-8) return Math.max(0, Math.min(nominal, allowMax));

    let bestPos = Math.max(0, Math.min(nominal, allowMax));
    let bestScore = -Infinity;
    for (let pos = start; pos <= end; pos++) {
      let dot = 0;
      let candEnergy = 0;
      for (let i = 0; i < len; i++) {
        const s = this.input[pos + i];
        dot += ref[i] * s;
        candEnergy += s * s;
      }
      const denom = Math.sqrt(refEnergy * candEnergy);
      const score = denom > 1e-8 ? dot / denom : 0;
      if (score > bestScore) {
        bestScore = score;
        bestPos = pos;
      }
    }
    return bestPos;
  }

  compact() {
    const keepFrom = Math.max(0, Math.floor(this.inputPos) - this.maxSearch);
    if (keepFrom <= 0) return;
    if (keepFrom >= this.input.length) {
      this.input = new Float32Array(0);
      this.inputPos -= keepFrom;
      return;
    }
    this.input = this.input.slice(keepFrom);
    this.inputPos -= keepFrom;
  }

  emitFrame(pos) {
    const out = new Float32Array(this.synHop);
    const win = this.window;
    const inp = this.input;
    const hop = this.synHop;
    if (!this.started) {
      for (let i = 0; i < hop; i++) out[i] = inp[pos + i];
      this.started = true;
    } else {
      for (let i = 0; i < hop; i++) {
        out[i] = this.prevTail[i] + inp[pos + i] * win[i];
      }
    }
    for (let i = 0; i < hop; i++) {
      this.prevTail[i] = inp[pos + hop + i] * win[hop + i];
    }
    const refStart = pos + hop;
    if (refStart + hop <= inp.length) {
      this.naturalRef = inp.slice(refStart, refStart + hop);
    } else {
      this.naturalRef = null;
    }
    return out;
  }

  process(chunk) {
    if (this.speed === 1) return chunk;
    this.appendInput(chunk);
    const frames = [];
    const analysisStep = this.synHop * this.speed;
    while (Math.floor(this.inputPos) + this.winLen + this.maxSearch <= this.input.length) {
      const nominal = Math.floor(this.inputPos);
      const allowMax = this.input.length - this.winLen;
      const bestPos = this.findBestOffset(nominal, allowMax);
      frames.push(this.emitFrame(bestPos));
      this.inputPos += analysisStep;
    }
    this.compact();
    if (!frames.length) return new Float32Array(0);
    const output = new Float32Array(frames.length * this.synHop);
    for (let i = 0; i < frames.length; i++) output.set(frames[i], i * this.synHop);
    return output;
  }

  flush() {
    if (this.speed === 1) return new Float32Array(0);
    const frames = [];
    const analysisStep = this.synHop * this.speed;
    while (Math.floor(this.inputPos) + this.winLen <= this.input.length) {
      const nominal = Math.floor(this.inputPos);
      const allowMax = this.input.length - this.winLen;
      const bestPos = this.findBestOffset(nominal, allowMax);
      frames.push(this.emitFrame(bestPos));
      this.inputPos += analysisStep;
    }
    if (this.started) {
      frames.push(this.prevTail.slice());
    }
    this.reset();
    if (!frames.length) return new Float32Array(0);
    const output = new Float32Array(frames.length * this.synHop);
    for (let i = 0; i < frames.length; i++) output.set(frames[i], i * this.synHop);
    return output;
  }
}
