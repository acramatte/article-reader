# TLA+ specifications and invariants

Two bounded TLA+ models capture the concurrent protocols introduced in PR #39 (`738ccde`):

- [`tla/PlaybackPipeline.tla`](../tla/PlaybackPipeline.tla) — main-thread playback lifecycle, asynchronous Web Audio `suspend()`/`resume()`, FIFO message channels, `tts-worker.mjs` run queue and demand ticks, and `mimi-worker.mjs` cancellation (`stoppedUpTo` / `activeRunId`).
- [`tla/ModelLoading.tla`](../tla/ModelLoading.tla) — `ensureLoaded`, `compileFlowBundle`, `model-cache.mjs` IndexedDB cache hits, concurrent `preload` vs active synthesis, `preload-error` reporting, and `mimi-worker.mjs` `load-mimi` ordering.

Each specification accepts a `Fixed` boolean constant: `Fixed = FALSE` (`*.pre-fix.cfg`) models commit `738ccde`, while `Fixed = TRUE` (`*.cfg`) models the fixed implementation.

## Plain-English invariants

### Playback pipeline (`PlaybackPipeline.tla`)

- **No stale stop kills a newer run (`NoStaleStopKillsNewerRun`):** A delayed `stop` message for an older narration run never clears `activeRunId` or `currentChunk` for a newer run that has already started in `mimi-worker.mjs`.
- **No stuck playing state after completion (`NoStuckPlayingAfterDone`):** Once synthesis finishes and both pending PCM and scheduled Web Audio buffers are empty (with no pending `suspend()` or `resume()`), the player never remains stuck in `"playing"` when resumed.
- **AudioContext matches playback state (`AudioContextMatchesPlaybackState`):** Once pending `suspend()`/`resume()` operations settle, a `"playing"` player with scheduled audio has `ctx.state === "running"`, and a `"paused"` player with scheduled audio has `ctx.state === "suspended"`.
- **Disposed shutdown does not clobber a new player (`DisposedShutdownDoesNotClobberNewPlayer`):** A previous player's `shutdown()` resuming after `await this.ready` (once replaced/disposed by a newer player) never clears the newer player's bookmark or Media Session ownership.
- **No stale demand clobber (`NoStaleDemandClobber`):** A `demand` message from an older run never overwrites `bufferedAheadSeconds` for a newer active run in `tts-worker.mjs`. *(Held even pre-fix under FIFO `qMainToTts` ordering: `631,206` generated / `148,730` distinct states; `runId` guards were still added defensively in `tts-engine.mjs` and `tts-worker.mjs`.)*
- **Active run settles (`ActiveRunSettles`, liveness under system fairness):** Every started run eventually finishes, stops, pauses, or is disposed (never stalls indefinitely in `"generating"` or `"playing"`).

### Model loading (`ModelLoading.tla`)

- **No use-after-release during synthesis (`NoUseAfterReleaseDuringSynthesis`):** An active narration's ONNX sessions (flow or Mimi) are never released or swapped out while synthesis is running.
- **Aborted load never destroys the live bundle (`AbortedLoadNeverDestroysLiveBundle`):** A load that has already been superseded by a newer load never calls `releaseBundleSessions()` on a currently loaded bundle.
- **No concurrent ONNX compilation (`NoConcurrentCompile`):** At most one `ensureLoaded` invocation enters session compilation (`compile1`–`compile3`, `awaitMimi`, `releaseBeforeCommit`) at a time.
- **Aborted preload never clobbers ready state (`AbortedPreloadNeverClobbersReady`):** An aborted or superseded background preload never emits `preload-error` to overwrite the engine's `ready` state.
- **Flow/Mimi bundle coherence when quiescent (`BundleMimiCoherentWhenQuiescent`):** When no load is in flight and the Mimi load queue is empty, any loaded flow bundle matches the loaded Mimi decoder bundle. *(Held on `738ccde` once `ReleaseBeforeCommit` and `Commit` were tightened to match the synchronous transition in `tts-worker.mjs`: `38,866` generated / `16,668` distinct states; `abort-load` was also added so canceled Mimi loads are skipped immediately.)*
- **No session leak when quiescent (`NoSessionLeakWhenQuiescent`):** When no load is in flight, live flow sessions equal `3` (or `0` when unloaded) and live Mimi sessions equal `1` (or `0` when unloaded). *(Held on `738ccde` thanks to `compileFlowBundle` cleanup from PR #39: `38,866` generated / `16,668` distinct states.)*

## Counterexamples reproduced before fixing

Every violated invariant produced a minimal TLC trace with `Fixed = FALSE`, was reproduced as a failing test against unmodified `738ccde` in `tests/tla-counterexamples.test.mjs`, and only then fixed:

| ID | Violated invariant | Minimal pre-fix TLC trace | Fix |
| --- | --- | --- | --- |
| CE-1 | `NoStaleStopKillsNewerRun` | `DisposeAndRestart` queues `stop(1)` then `start(2)`; `mimi-worker` receives `run-begin(2)` then delayed `stop(1)` and unconditionally zeroes `activeRunId`. | Only clear `activeRunId` / `currentChunk` in `mimi-worker.mjs` when `activeRunId <= stoppedUpTo`. |
| CE-2 | `NoStuckPlayingAfterDone` | `playing` → `UserPause` (deferred `suspend()`) → last buffer drains → `done` while paused → `UserResume` while `ctx.state === "running"` → `suspend()` resolves leaving `playing` with empty queues (`CE-2b` also reproduces via underrun → pause → `done` → resume). | Check `generationDone && scheduled.length === 0 && pendingPcm.length === 0` in `ensureContextPlaying()` (top, running path, and `resume().then`) and call `finish()`. |
| CE-3 | `AudioContextMatchesPlaybackState` | `CE-3a`: `playing` → `UserPause` (deferred `suspend()`) → `play()` skips `resume()` because `ctx.state === "running"` → `suspend()` finishes leaving `suspended` while `playing`. `CE-3b`: stale `resume()` settles after pause leaving `running` while `paused`. | Track `suspendPromise` in `browser-player.mjs`, await it before resuming/fast-pathing, and re-suspend if a stale `resume()` settles while paused. |
| CE-4 | `DisposedShutdownDoesNotClobberNewPlayer` | `UserStartShutdown` awaits `this.ready` → `DisposeAndRestart` creates player 2 and saves bookmark → `ShutdownCompletes` clears player 2's bookmark (`CE-4b` also checks disposing a finished player on a shared `BrowserTtsEngine`). | Return early in `shutdown()` if `this.phase !== "stopping"` after `await this.ready`, and scope `stop(runId)` / `sendDemand(..., runId)` to the player's `runId`. |
| CE-5 | `NoUseAfterReleaseDuringSynthesis` | Warm `en` → `StartLoad("fr", "preload")` → `StartSynthOnLoaded` → `FetchMeta(1)` (cache hit ignores abort) → `ReleaseBeforeFetch(1)` releases live `en` sessions during synthesis (`CE-5b` covers cross-bundle preload arriving mid-run; `CE-5c` guards same-bundle preload deduplicated by `start()` via `activeRunBundle`). | Race IndexedDB reads against `AbortSignal` (`model-cache.mjs`), track `activeRunBundle`, check `isPreload && activeRunId !== 0 && activeRunBundle !== bundle` before releasing, and ignore cross-bundle preloads while `activeRunId !== 0`. |
| CE-6 | `AbortedLoadNeverDestroysLiveBundle` | Warm `en` → `StartLoad("fr", "preload")` → `StartLoad("en", "preload")` aborts load 1 → `FetchMeta(1)` cache hit ignores abort → `ReleaseBeforeFetch(1)` releases live `en` bundle. | Check `signal.throwIfAborted()` in `model-cache.mjs` and before every `releaseBundleSessions()` call in `tts-worker.mjs`. |
| CE-7 | `NoConcurrentCompile` | Two overlapping `preload` requests pass `FetchAssets` and invoke `ort.InferenceSession.create` concurrently (`maxConcurrentCreates === 2`). | Serialize `ensureLoaded` invocations on `loadQueue` in `tts-worker.mjs` and check abort after awaiting the previous task. |
| CE-8 | `AbortedPreloadNeverClobbersReady` | Superseded `preload` hits `AbortError` and posts `preload-error`, overwriting `ready` with `error`. | Guard `postProgress` on `!signal.aborted`, suppress `preload-error` when `error.name === "AbortError"` or `loadKey !== targetKey`, and send `abort-load` to `mimi-worker.mjs`. |

## Reproducing TLC checks

With Java and `tla2tools.jar` installed outside the repository:

```sh
# Pre-fix (expected invariant violations)
java -XX:+UseParallelGC -cp /path/to/tla2tools.jar tlc2.TLC -workers auto -cleanup -metadir /tmp/tlc-meta -config tla/PlaybackPipeline.pre-fix.cfg tla/PlaybackPipeline.tla
java -XX:+UseParallelGC -cp /path/to/tla2tools.jar tlc2.TLC -workers auto -cleanup -metadir /tmp/tlc-meta -config tla/ModelLoading.pre-fix.cfg tla/ModelLoading.tla

# Post-fix (verified results below)
java -XX:+UseParallelGC -cp /path/to/tla2tools.jar tlc2.TLC -workers auto -cleanup -metadir /tmp/tlc-meta -config tla/PlaybackPipeline.cfg tla/PlaybackPipeline.tla
java -XX:+UseParallelGC -cp /path/to/tla2tools.jar tlc2.TLC -workers auto -cleanup -metadir /tmp/tlc-meta -config tla/ModelLoading.cfg tla/ModelLoading.tla
```

### Verified post-fix TLC results (`Fixed = TRUE`)

- `PlaybackPipeline.cfg`: **0 errors** — `129,084` states generated, `32,120` distinct states found, search depth `33` (`ActiveRunSettles` and all 6 safety invariants passed in `6s`).
- `ModelLoading.cfg`: **0 errors** — `3,990` states generated, `2,396` distinct states found, search depth `25` (all 7 safety invariants passed in `1s`).
