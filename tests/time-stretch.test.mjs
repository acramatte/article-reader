import { test } from "node:test";
import assert from "node:assert/strict";
import { StreamingTimeStretch } from "../time-stretch.mjs";

function sineWave(freqHz, seconds, sampleRate = 24_000) {
  const count = Math.round(seconds * sampleRate);
  const samples = new Float32Array(count);
  for (let i = 0; i < count; i++) {
    samples[i] = 0.5 * Math.sin((2 * Math.PI * freqHz * i) / sampleRate);
  }
  return samples;
}

function estimateFrequency(samples, sampleRate = 24_000) {
  // Zero-crossing estimate on the steady middle section.
  const start = Math.floor(samples.length * 0.2);
  const end = Math.floor(samples.length * 0.8);
  let crossings = 0;
  for (let i = start + 1; i < end; i++) {
    if (samples[i - 1] <= 0 && samples[i] > 0) crossings++;
  }
  return (crossings * sampleRate) / (end - start);
}

test("StreamingTimeStretch is zero-copy passthrough at 1x speed", () => {
  const stretch = new StreamingTimeStretch({ sampleRate: 24_000, speed: 1 });
  const input = sineWave(440, 0.5);
  assert.equal(stretch.process(input), input);
  assert.equal(stretch.flush().length, 0);
});

test("StreamingTimeStretch scales duration by ~1/speed while preserving pitch and chunk continuity", () => {
  const rate = 24_000;
  const input = sineWave(440, 2.0, rate);
  for (const speed of [0.8, 1.2, 1.5, 2.0]) {
    const stretch = new StreamingTimeStretch({ sampleRate: rate, speed });
    const pieces = [];
    // Feed in small irregular chunks to exercise stateful continuity across boundaries.
    for (let i = 0; i < input.length; i += 1920) {
      const out = stretch.process(input.subarray(i, Math.min(i + 1920, input.length)));
      if (out.length) pieces.push(out);
    }
    const tail = stretch.flush();
    if (tail.length) pieces.push(tail);
    const total = pieces.reduce((sum, p) => sum + p.length, 0);
    const merged = new Float32Array(total);
    let off = 0;
    for (const p of pieces) { merged.set(p, off); off += p.length; }

    assert.ok(merged.every((v) => Number.isFinite(v)), `non-finite samples at ${speed}x`);
    const ratio = total / input.length;
    assert.ok(Math.abs(ratio - 1 / speed) < 0.08, `speed ${speed}x duration ratio ${ratio} expected ~${1 / speed}`);
    const freq = estimateFrequency(merged, rate);
    assert.ok(Math.abs(freq - 440) < 15, `speed ${speed}x shifted pitch to ${freq} Hz`);
  }
});

test("StreamingTimeStretch validates speed range", () => {
  assert.throws(() => new StreamingTimeStretch({ speed: 0.4 }), /Speed/);
  assert.throws(() => new StreamingTimeStretch({ speed: 2.5 }), /Speed/);
  assert.throws(() => new StreamingTimeStretch({ speed: NaN }), /Speed/);
});
