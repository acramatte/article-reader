import test from "node:test";
import assert from "node:assert/strict";
import { compileFlowBundle } from "../tts-worker.mjs";

function makeAssetBuffers() {
  return new Map([
    ["text_conditioner.onnx", new ArrayBuffer(1)],
    ["flow_lm_main.onnx", new ArrayBuffer(1)],
    ["flow_lm_flow.onnx", new ArrayBuffer(1)],
  ]);
}

test("compileFlowBundle releases every already-created session when aborted mid-compile", async () => {
  let created = 0;
  let released = 0;
  const assetBuffers = makeAssetBuffers();

  // Abort after session 1 finishes.
  const c1 = new AbortController();
  await assert.rejects(() => compileFlowBundle({
    createSession: async () => {
      const id = ++created;
      if (id === 1) c1.abort(new Error("aborted after 1"));
      return { release: async () => { released++; } };
    },
    assetBuffers,
    mimiLoad: Promise.resolve(),
    signal: c1.signal,
  }));
  assert.equal(created - released, 0);

  // Abort while session 2 resolves (after session 1 and session 2 are created).
  const c2 = new AbortController();
  await assert.rejects(() => compileFlowBundle({
    createSession: async () => {
      const id = ++created;
      if (id === 3) c2.abort(new Error("aborted after 2"));
      return { release: async () => { released++; } };
    },
    assetBuffers,
    mimiLoad: Promise.resolve(),
    signal: c2.signal,
  }));
  assert.equal(created - released, 0);

  // Mimi load fails after all 3 flow sessions are created -> all 3 flow sessions released.
  const c3 = new AbortController();
  await assert.rejects(() => compileFlowBundle({
    createSession: async () => {
      created++;
      return { release: async () => { released++; } };
    },
    assetBuffers,
    mimiLoad: Promise.reject(new Error("mimi failed")),
    signal: c3.signal,
  }), /mimi failed/);
  assert.equal(created - released, 0);

  // Successful load leaves exactly 3 live sessions.
  const c4 = new AbortController();
  const sessions = await compileFlowBundle({
    createSession: async () => {
      created++;
      return { release: async () => { released++; } };
    },
    assetBuffers,
    mimiLoad: Promise.resolve(),
    signal: c4.signal,
  });
  assert.equal(Object.keys(sessions).length, 3);
  assert.equal(created - released, 3);
});
