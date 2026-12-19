import { test } from "node:test";
import assert from "node:assert/strict";
import { parseMimiInit, parseVoiceKv, initLayerKvFromVoice, applyKvDelta } from "../pocket-tts-binary.mjs";

function makeMimiInit() {
  // 2 tensors: bool [1] = [1], float32 [1, 2] = [1.5, -2.5]
  const buf = new ArrayBuffer(8 + (2 + 4 + 4 + 1) + (2 + 8 + 4 + 8));
  const view = new DataView(buf);
  const bytes = new Uint8Array(buf);
  bytes.set(Buffer.from("PTS1"), 0);
  view.setUint32(4, 2, true);
  let off = 8;
  view.setUint8(off++, 2); // bool
  view.setUint8(off++, 1); // rank 1
  view.setUint32(off, 1, true); off += 4;
  view.setUint32(off, 1, true); off += 4;
  view.setUint8(off++, 1);
  view.setUint8(off++, 0); // float32
  view.setUint8(off++, 2); // rank 2
  view.setUint32(off, 1, true); off += 4;
  view.setUint32(off, 2, true); off += 4;
  view.setUint32(off, 8, true); off += 4;
  view.setFloat32(off, 1.5, true); off += 4;
  view.setFloat32(off, -2.5, true);
  return buf;
}

function makeVoiceKv({ layers = 2, voicePos = 3, heads = 2, headDim = 2 } = {}) {
  const elems = heads * voicePos * headDim;
  const buf = new ArrayBuffer(20 + layers * 2 * elems * 2);
  const view = new DataView(buf);
  new Uint8Array(buf).set(Buffer.from("PKV1"), 0);
  view.setUint32(4, layers, true);
  view.setUint32(8, voicePos, true);
  view.setUint32(12, heads, true);
  view.setUint32(16, headDim, true);
  let off = 20;
  for (let l = 0; l < layers; l++) {
    for (let i = 0; i < elems; i++) { view.setUint16(off, 100 * l + i + 1, true); off += 2; }
    for (let i = 0; i < elems; i++) { view.setUint16(off, 1000 + 100 * l + i + 1, true); off += 2; }
  }
  return buf;
}

test("parseMimiInit decodes valid PTS1 tensors and rejects bad magic or trailing bytes", () => {
  const buf = makeMimiInit();
  const states = parseMimiInit(buf);
  assert.equal(states.length, 2);
  assert.equal(states[0].dtype, "bool");
  assert.deepEqual(states[0].dims, [1]);
  assert.deepEqual([...states[0].data], [1]);
  assert.equal(states[1].dtype, "float32");
  assert.deepEqual(states[1].dims, [1, 2]);
  assert.deepEqual([...states[1].data], [1.5, -2.5]);

  const badMagic = buf.slice(0);
  new Uint8Array(badMagic)[0] = 0x58;
  assert.throws(() => parseMimiInit(badMagic), /bad magic/);
  assert.throws(() => parseMimiInit(buf.slice(0, -1)), /Truncated|mismatch/);
  const trailing = new Uint8Array(buf.byteLength + 1);
  trailing.set(new Uint8Array(buf));
  assert.throws(() => parseMimiInit(trailing), /trailing/);
});

test("parseVoiceKv, initLayerKvFromVoice, and applyKvDelta scatter HPD rows and enforce capacity", () => {
  const voiceBuf = makeVoiceKv({ layers: 2, voicePos: 3, heads: 2, headDim: 2 });
  const voice = parseVoiceKv(voiceBuf);
  assert.equal(voice.layers, 2);
  assert.equal(voice.voicePos, 3);

  const { kU16, vU16 } = initLayerKvFromVoice(voice, 1, 5);
  // Layer 1, head 0: [101, 102, 103, 104, 105, 106, 0, 0, 0, 0]
  // Layer 1, head 1: [107, 108, 109, 110, 111, 112, 0, 0, 0, 0]
  assert.deepEqual([...kU16], [
    101, 102, 103, 104, 105, 106, 0, 0, 0, 0,
    107, 108, 109, 110, 111, 112, 0, 0, 0, 0,
  ]);
  assert.deepEqual([...vU16.subarray(0, 6)], [1101, 1102, 1103, 1104, 1105, 1106]);

  const outK = new Uint16Array([501, 502, 503, 504, 601, 602, 603, 604]);
  const outV = new Uint16Array([701, 702, 703, 704, 801, 802, 803, 804]);
  applyKvDelta(kU16, vU16, outK, outV, { heads: 2, capacity: 5, headDim: 2, prevOffset: 3, newLen: 2 });
  assert.deepEqual([...kU16], [
    101, 102, 103, 104, 105, 106, 501, 502, 503, 504,
    107, 108, 109, 110, 111, 112, 601, 602, 603, 604,
  ]);
  assert.deepEqual([...vU16.subarray(6, 10)], [701, 702, 703, 704]);
  assert.deepEqual([...vU16.subarray(16, 20)], [801, 802, 803, 804]);

  assert.throws(() => applyKvDelta(kU16, vU16, outK, outV, { heads: 2, capacity: 5, headDim: 2, prevOffset: 4, newLen: 2 }), /overflow/);
  assert.throws(() => parseVoiceKv(voiceBuf.slice(0, -2)), /size/);
});
