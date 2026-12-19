const DTYPE_INFO = [
  { name: "float32", size: 4 },
  { name: "int64", size: 8 },
  { name: "bool", size: 1 },
  { name: "float16", size: 2 },
];

function ascii(view, offset, length) {
  let text = "";
  for (let i = 0; i < length; i++) text += String.fromCharCode(view.getUint8(offset + i));
  return text;
}

function makeTypedData(dtype, bytes) {
  const aligned = bytes.slice().buffer;
  if (dtype === "float32") return new Float32Array(aligned);
  if (dtype === "int64") return new BigInt64Array(aligned);
  if (dtype === "bool") return new Uint8Array(aligned);
  if (dtype === "float16") return new Uint16Array(aligned);
  throw new Error(`Unsupported tensor dtype: ${dtype}`);
}

export function parseMimiInit(arrayBuffer) {
  const bytes = arrayBuffer instanceof Uint8Array ? arrayBuffer : new Uint8Array(arrayBuffer);
  if (bytes.byteLength < 8) throw new Error("Invalid mimi_init.bin: file too short.");
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (ascii(view, 0, 4) !== "PTS1") throw new Error("Invalid mimi_init.bin: bad magic header.");
  const count = view.getUint32(4, true);
  let offset = 8;
  const states = [];
  for (let i = 0; i < count; i++) {
    if (offset + 2 > bytes.byteLength) throw new Error("Truncated mimi_init.bin header.");
    const dtypeCode = view.getUint8(offset);
    const rank = view.getUint8(offset + 1);
    offset += 2;
    const info = DTYPE_INFO[dtypeCode];
    if (!info) throw new Error(`Invalid mimi_init.bin dtype code: ${dtypeCode}`);
    if (offset + rank * 4 + 4 > bytes.byteLength) throw new Error("Truncated mimi_init.bin dimensions.");
    const dims = [];
    let elements = 1;
    for (let d = 0; d < rank; d++) {
      const dim = view.getUint32(offset, true);
      dims.push(dim);
      elements *= dim;
      offset += 4;
    }
    const byteLen = view.getUint32(offset, true);
    offset += 4;
    if (byteLen !== elements * info.size) {
      throw new Error(`mimi_init.bin state ${i} byte length mismatch: expected ${elements * info.size}, got ${byteLen}.`);
    }
    if (offset + byteLen > bytes.byteLength) throw new Error(`Truncated mimi_init.bin state ${i} payload.`);
    states.push({
      dtype: info.name,
      dims,
      data: makeTypedData(info.name, bytes.subarray(offset, offset + byteLen)),
    });
    offset += byteLen;
  }
  if (offset !== bytes.byteLength) {
    throw new Error(`Unexpected trailing bytes in mimi_init.bin: ${bytes.byteLength - offset}.`);
  }
  return states;
}

export function parseVoiceKv(arrayBuffer) {
  const bytes = arrayBuffer instanceof Uint8Array ? arrayBuffer : new Uint8Array(arrayBuffer);
  if (bytes.byteLength < 20) throw new Error("Invalid voice file: too short.");
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (ascii(view, 0, 4) !== "PKV1") throw new Error("Invalid voice file: bad magic header.");
  const layers = view.getUint32(4, true);
  const voicePos = view.getUint32(8, true);
  const heads = view.getUint32(12, true);
  const headDim = view.getUint32(16, true);
  const tensorElements = heads * voicePos * headDim;
  const tensorBytes = tensorElements * 2;
  const expectedBytes = 20 + layers * 2 * tensorBytes;
  if (bytes.byteLength !== expectedBytes) {
    throw new Error(`Invalid voice file size: expected ${expectedBytes}, got ${bytes.byteLength}.`);
  }
  const entries = [];
  let offset = 20;
  for (let layer = 0; layer < layers; layer++) {
    const k = new Uint16Array(bytes.subarray(offset, offset + tensorBytes).slice().buffer);
    offset += tensorBytes;
    const v = new Uint16Array(bytes.subarray(offset, offset + tensorBytes).slice().buffer);
    offset += tensorBytes;
    entries.push({ k, v });
  }
  return { layers, voicePos, heads, headDim, entries };
}

export function initLayerKvFromVoice(voice, layer, capacity) {
  const entry = voice.entries[layer];
  if (!entry) throw new Error(`Voice has no KV cache for layer ${layer}.`);
  const { voicePos, heads, headDim } = voice;
  if (voicePos > capacity) {
    throw new Error(`Voice prompt (${voicePos} rows) exceeds KV cache capacity (${capacity}).`);
  }
  const kBuf = new ArrayBuffer(heads * capacity * headDim * 2);
  const vBuf = new ArrayBuffer(heads * capacity * headDim * 2);
  const kU16 = new Uint16Array(kBuf);
  const vU16 = new Uint16Array(vBuf);
  const srcStride = voicePos * headDim;
  const dstStride = capacity * headDim;
  for (let h = 0; h < heads; h++) {
    const srcStart = h * srcStride;
    const dstStart = h * dstStride;
    kU16.set(entry.k.subarray(srcStart, srcStart + srcStride), dstStart);
    vU16.set(entry.v.subarray(srcStart, srcStart + srcStride), dstStart);
  }
  return { kBuf, vBuf, kU16, vU16 };
}

export function applyKvDelta(kU16, vU16, outKU16, outVU16, { heads, capacity, headDim, prevOffset, newLen }) {
  if (!Number.isInteger(prevOffset) || prevOffset < 0 || !Number.isInteger(newLen) || newLen < 0) {
    throw new Error("KV cache offset and delta length must be non-negative integers.");
  }
  if (prevOffset + newLen > capacity) {
    throw new Error(`KV cache overflow: ${prevOffset} + ${newLen} > ${capacity}.`);
  }
  const expectedCacheLen = heads * capacity * headDim;
  const expectedDeltaLen = heads * newLen * headDim;
  if (kU16.length !== expectedCacheLen || vU16.length !== expectedCacheLen) {
    throw new Error("KV cache buffer size mismatch.");
  }
  if (outKU16.length !== expectedDeltaLen || outVU16.length !== expectedDeltaLen) {
    throw new Error("KV delta buffer size mismatch.");
  }
  if (newLen === 0) return;
  const srcStride = newLen * headDim;
  const dstStride = capacity * headDim;
  const dstRowOffset = prevOffset * headDim;
  for (let h = 0; h < heads; h++) {
    const srcStart = h * srcStride;
    const dstStart = h * dstStride + dstRowOffset;
    kU16.set(outKU16.subarray(srcStart, srcStart + srcStride), dstStart);
    vU16.set(outVU16.subarray(srcStart, srcStart + srcStride), dstStart);
  }
}
