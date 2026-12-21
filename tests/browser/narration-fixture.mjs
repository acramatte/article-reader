import { expect } from "@playwright/test";
import { contentSecurityPolicy } from "../../csp.mjs";

export const BOOKMARK_KEY = "reader.browser.resume.v1";
export const deferred = () => {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
};

// SYNTHETIC/UI-only worker served under the production CSP: real BrowserPlayer, real AudioContext,
// real NarrationHighlight, never real Pocket TTS inference.
const syntheticWorkerSource = `
let activeRunId = 0;
let pollAbort = null;

self.addEventListener("message", (event) => {
  const msg = event.data;
  if (!msg || typeof msg !== "object") return;
  if (msg.type === "preload") {
    void fetch("/__mock_tts/preload", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(msg),
    }).then(() => {
      self.postMessage({ type: "progress", bundle: msg.bundle, voice: msg.voice, stage: "ready", percent: 100 });
    }).catch(() => {});
    return;
  }
  if (msg.type === "stop") {
    const stopped = activeRunId;
    activeRunId = 0;
    pollAbort?.abort();
    pollAbort = null;
    void fetch("/__mock_tts/stop", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ runId: stopped }),
    }).catch(() => {});
    return;
  }
  if (msg.type !== "start") return;
  const runId = msg.runId;
  activeRunId = runId;
  pollAbort?.abort();
  const controller = new AbortController();
  pollAbort = controller;
  void (async () => {
    try {
      const startRes = await fetch("/__mock_tts/start", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(msg),
        signal: controller.signal,
      });
      if (!startRes.ok) return;
      while (activeRunId === runId && !controller.signal.aborted) {
        const res = await fetch(\`/__mock_tts/next?runId=\${encodeURIComponent(runId)}\`, { signal: controller.signal });
        if (!res.ok) break;
        const cmd = await res.json();
        if (activeRunId !== runId || controller.signal.aborted) break;
        if (!cmd || cmd.type === "noop") continue;
        if (cmd.type === "end-loop") break;
        if (cmd.type === "audio") {
          const sampleRate = cmd.sampleRate || 24000;
          const count = Math.max(1, Math.round(sampleRate * (cmd.durationSeconds || 1)));
          const samples = new Float32Array(count);
          for (let i = 0; i < count; i++) {
            samples[i] = 0.04 * Math.sin((2 * Math.PI * 220 * i) / sampleRate);
          }
          self.postMessage(
            { type: "audio", runId, chunkIndex: cmd.chunkIndex ?? 0, samples: samples.buffer, sampleRate, durationSeconds: count / sampleRate },
            [samples.buffer],
          );
          continue;
        }
        self.postMessage({ ...cmd, runId });
        if (cmd.type === "done" || cmd.type === "error") break;
      }
    } catch {
      /* Aborted on stop or page teardown. */
    }
  })();
});
`;

export async function mockNarration(page, {
  seconds = 12,
  state = "ready",
  generated = 1,
  total = 1,
  mediaGate,
  startGate,
  sentences,
  timings,
  error = null,
  progressSteps = [],
  manual = false,
} = {}) {
  const queues = new Map();
  const waiters = new Map();
  const stoppedRuns = new Set();

  const fixture = {
    requests: [],
    preloads: [],
    stops: [],
    runId: null,
    seconds,
    state,
    generated,
    total,
    sentences,
    timings,
    mediaGate,
    startGate,
    error,
    progressSteps,
    manual,
  };

  const ensureQueue = (runId) => {
    if (!queues.has(runId)) queues.set(runId, []);
    return queues.get(runId);
  };

  const push = (cmd, runId = fixture.runId) => {
    if (runId == null) return;
    const waiting = waiters.get(runId);
    if (waiting && waiting.length > 0) {
      const resolve = waiting.shift();
      resolve(cmd);
      return;
    }
    ensureQueue(runId).push(cmd);
  };

  const pull = (runId) => {
    const queue = ensureQueue(runId);
    if (queue.length > 0) return Promise.resolve(queue.shift());
    if (stoppedRuns.has(runId)) return Promise.resolve({ type: "end-loop" });
    return new Promise((resolve) => {
      if (!waiters.has(runId)) waiters.set(runId, []);
      waiters.get(runId).push(resolve);
    });
  };

  const cancelRun = (runId) => {
    stoppedRuns.add(runId);
    const waiting = waiters.get(runId);
    if (waiting) {
      waiters.delete(runId);
      for (const resolve of waiting) resolve({ type: "end-loop" });
    }
  };

  fixture.push = push;
  fixture.pushProgress = (stage, percent = null, runId = fixture.runId) =>
    push({ type: "progress", bundle: "english", voice: "jane", stage, percent }, runId);
  fixture.pushPlan = (planSentences, totalChunks = fixture.total, runId = fixture.runId) =>
    push({ type: "plan", sentences: planSentences, totalChunks }, runId);
  fixture.pushAudio = (durationSeconds = 1.5, chunkIndex = 0, runId = fixture.runId) =>
    push({ type: "audio", chunkIndex, durationSeconds, sampleRate: 24000 }, runId);
  fixture.pushChunkDone = ({ completed, total: totalChunks = fixture.total, from = 0, timings: chunkTimings = [] }, runId = fixture.runId) =>
    push({ type: "chunk-done", chunkIndex: Math.max(0, completed - 1), completed, total: totalChunks, from, timings: chunkTimings }, runId);
  fixture.finish = (runId = fixture.runId) => push({ type: "done" }, runId);
  fixture.fail = (message, runId = fixture.runId) => push({ type: "error", error: message }, runId);

  page.on("close", () => {
    for (const runId of waiters.keys()) cancelRun(runId);
  });

  await page.route(
    (url) => !url.searchParams.has("url") && /\/tts-worker\.mjs$|\/assets\/tts-worker-[^/]+\.js$/.test(url.pathname),
    (route) => route.fulfill({
      status: 200,
      headers: {
        "Content-Type": "text/javascript",
        "Content-Security-Policy": contentSecurityPolicy,
        "Cross-Origin-Resource-Policy": "same-origin",
        "X-Content-Type-Options": "nosniff",
      },
      body: syntheticWorkerSource,
    }),
  );

  await page.route(
    (url) => !url.searchParams.has("url") && /\/mimi-worker\.mjs$|\/assets\/mimi-worker-[^/]+\.js$/.test(url.pathname),
    (route) => route.fulfill({
      status: 200,
      headers: {
        "Content-Type": "text/javascript",
        "Content-Security-Policy": contentSecurityPolicy,
        "Cross-Origin-Resource-Policy": "same-origin",
        "X-Content-Type-Options": "nosniff",
      },
      body: "self.addEventListener('message', () => {});",
    }),
  );

  await page.route("**/__mock_tts/**", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const action = url.pathname.slice("/__mock_tts/".length);

    if (action === "preload") {
      fixture.preloads.push(request.postDataJSON());
      return route.fulfill({ json: { ok: true } });
    }

    if (action === "stop") {
      const payload = request.postDataJSON();
      fixture.stops.push(payload.runId);
      cancelRun(payload.runId);
      return route.fulfill({ json: { ok: true } });
    }

    if (action === "start") {
      const payload = request.postDataJSON();
      const runId = payload.runId;
      fixture.runId = runId;
      fixture.requests.push(payload);
      if (fixture.startGate) await fixture.startGate.promise;
      if (stoppedRuns.has(runId)) return route.fulfill({ json: { ok: false } });

      if (!fixture.manual) {
        for (const step of fixture.progressSteps) {
          push({ type: "progress", bundle: payload.bundle || "english", voice: payload.voice || "jane", stage: step.stage, percent: step.percent ?? null }, runId);
        }
        if (fixture.error) {
          push({ type: "error", error: fixture.error }, runId);
        } else {
          const planSentences = fixture.sentences || [[0, payload.text.length]];
          push({ type: "plan", sentences: planSentences, totalChunks: fixture.total }, runId);
          void (async () => {
            if (fixture.mediaGate) await fixture.mediaGate.promise;
            if (stoppedRuns.has(runId)) return;
            if (fixture.error) {
              push({ type: "error", error: fixture.error }, runId);
              return;
            }
            const audioSeconds = typeof fixture.seconds === "function" ? fixture.seconds(fixture.requests.length, payload) : fixture.seconds;
            if (audioSeconds > 0) {
              push({ type: "audio", chunkIndex: payload.startChunk || 0, durationSeconds: audioSeconds, sampleRate: 24000 }, runId);
            }
            const chunkTimings = fixture.timings || [[0, audioSeconds]];
            push({
              type: "chunk-done",
              chunkIndex: Math.max(0, fixture.generated - 1),
              completed: fixture.generated,
              total: fixture.total,
              from: 0,
              timings: chunkTimings,
            }, runId);
            if (fixture.state === "ready") {
              push({ type: "done" }, runId);
            }
          })();
        }
      }
      return route.fulfill({ json: { ok: true } });
    }

    if (action === "next") {
      const runId = Number(url.searchParams.get("runId"));
      const cmd = await pull(runId);
      return route.fulfill({ json: cmd }).catch(() => {});
    }

    return route.fulfill({ status: 404, json: { error: "Unknown mock TTS route" } });
  });

  return fixture;
}

export async function startPasted(page, text = "SYNTHETIC/UI-only narration fixture.") {
  await page.goto("/");
  await page.locator("#paste-fallback").click();
  await page.locator("#text").fill(text);
  await page.locator("#read-start").click();
}

export const storedJson = (page, key) => page.evaluate((name) => JSON.parse(localStorage.getItem(name)), key);
export const bookmark = (page) => storedJson(page, BOOKMARK_KEY);
export const parseSeconds = (text) => Number.parseFloat(String(text).replace(/[^0-9.]/g, ""));
export async function finishSynthetic(page, fixture, runId) {
  fixture.finish(runId);
  await expect(page.locator("#status")).toHaveText("Finished");
}
