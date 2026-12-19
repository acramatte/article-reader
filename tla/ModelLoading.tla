---------------------------- MODULE ModelLoading ----------------------------
EXTENDS Naturals, Sequences, FiniteSets, TLC

\* Models model loading, caching, preload vs synthesis, and Mimi decoder loading across:
\*   - tts-worker.mjs  (ensureLoaded, compileFlowBundle, releaseBundleSessions, preload,
\*                      runNarration / stop, synthesisInFlight)
\*   - model-cache.mjs (fetchCachedAsset cache hit vs signal abort)
\*   - mimi-worker.mjs (load-mimi, abort-load, latestLoadId, abortedLoadIds, loadedMimi)
\*
\* Fixed = FALSE matches commit 738ccde (PR #39).
\* Fixed = TRUE  models the fixed protocol verified by TLC.

CONSTANTS
  Fixed,
  Bundles,
  MaxLoads

ASSUME Fixed \in BOOLEAN
ASSUME MaxLoads >= 2

VARIABLES
  loadSeq,
  latestLoadId,
  loadQueueBusy,
  loads,
  loadedBundle,
  loadedMimi,
  liveFlowSessions,
  liveMimiSessions,
  \* A narration run is active (tts-worker activeRunId / activeRunBundle are set). A `stop` clears
  \* this at once; it is the guard the preload handler and ensureLoaded check.
  synthActive,
  synthBundle,
  \* runNarration holds the loaded sessions and may still be inside session.run() (synthesisInFlight).
  \* Stays TRUE after `stop` until the stopped run reaches its next activeRunId check and exits.
  synthExecuting,
  modelState,
  qLoadMimi,
  mimiLatestLoadId,
  mimiPc,
  mimiActiveReq,
  mimiResults,
  \* Load whose load-mimi produced loadedMimi (0 = the warm-start decoder).
  mimiOwner,
  \* mimi-worker abortedLoadIds: abort-load ids noted on receipt, before their queue turn.
  mimiAborted,
  \* A real (non-abort) compileFlowBundle failure has happened; bounds failures to one per behavior.
  compileFailed,

  \* Safety violation flags
  useAfterRelease,
  mimiSwappedDuringSynth,
  abortedClobberedLiveBundle,
  stalePreloadError

vars == <<
  loadSeq, latestLoadId, loadQueueBusy, loads,
  loadedBundle, loadedMimi, liveFlowSessions, liveMimiSessions,
  synthActive, synthBundle, synthExecuting, modelState,
  qLoadMimi, mimiLatestLoadId, mimiPc, mimiActiveReq, mimiResults, mimiOwner, mimiAborted,
  compileFailed,
  useAfterRelease, mimiSwappedDuringSynth, abortedClobberedLiveBundle, stalePreloadError
>>

\* Parts of the fix, each on exactly when Fixed is. The counterexample checks switch one off at a time.
\*   ensureLoaded awaits waitForSynthesisIdle() before each releaseBundleSessions().
WaitForSynthesisIdle == Fixed
\*   ensureLoaded's compileFlowBundle catch sends abort-load even when the signal is not aborted.
AbortMimiOnCompileFailure == Fixed

IdleLoad == [
  pc |-> "idle",
  bundle |-> "none",
  kind |-> "none",
  createdFlow |-> 0,
  needBundle |-> FALSE,
  committed |-> FALSE
]

IdleMimiReq == [type |-> "none", loadId |-> 0, bundle |-> "none"]

Max(a, b) == IF a >= b THEN a ELSE b

\* Start either cold or warm with "en" already loaded in both workers.
Init ==
  /\ loadSeq = 0
  /\ latestLoadId = 0
  /\ loadQueueBusy = FALSE
  /\ loads = [i \in 1..MaxLoads |-> IdleLoad]
  /\ \/ /\ loadedBundle = "none"
        /\ loadedMimi = "none"
        /\ liveFlowSessions = 0
        /\ liveMimiSessions = 0
        /\ modelState = "idle"
     \/ /\ loadedBundle = "en"
        /\ loadedMimi = "en"
        /\ liveFlowSessions = 3
        /\ liveMimiSessions = 1
        /\ modelState = "ready"
  /\ synthActive = FALSE
  /\ synthBundle = "none"
  /\ synthExecuting = FALSE
  /\ qLoadMimi = <<>>
  /\ mimiLatestLoadId = 0
  /\ mimiPc = "idle"
  /\ mimiActiveReq = IdleMimiReq
  /\ mimiResults = [i \in 1..MaxLoads |-> "pending"]
  /\ mimiOwner = 0
  /\ mimiAborted = {}
  /\ compileFailed = FALSE
  /\ useAfterRelease = FALSE
  /\ mimiSwappedDuringSynth = FALSE
  /\ abortedClobberedLiveBundle = FALSE
  /\ stalePreloadError = FALSE

TypeOK ==
  /\ loadSeq \in 0..MaxLoads
  /\ latestLoadId \in 0..MaxLoads
  /\ loadQueueBusy \in BOOLEAN
  /\ loadedBundle \in {"none"} \cup Bundles
  /\ loadedMimi \in {"none"} \cup Bundles
  /\ liveFlowSessions \in 0..12
  /\ liveMimiSessions \in 0..4
  /\ synthActive \in BOOLEAN
  /\ synthBundle \in {"none"} \cup Bundles
  /\ synthExecuting \in BOOLEAN
  /\ synthActive => synthExecuting
  /\ modelState \in {"idle", "ready", "error"}
  /\ mimiLatestLoadId \in 0..MaxLoads
  /\ mimiPc \in {"idle", "compiling"}
  /\ mimiOwner \in 0..MaxLoads
  /\ mimiAborted \subseteq 1..MaxLoads
  /\ compileFailed \in BOOLEAN
  /\ useAfterRelease \in BOOLEAN
  /\ mimiSwappedDuringSynth \in BOOLEAN
  /\ abortedClobberedLiveBundle \in BOOLEAN
  /\ stalePreloadError \in BOOLEAN

\* sendAbortMimi(loadId): mimi-worker adds it to abortedLoadIds on receipt, then handles it in queue order.
SendAbortMimi(id) ==
  /\ qLoadMimi' = Append(qLoadMimi, [type |-> "abort-load", loadId |-> id, bundle |-> "none"])
  /\ mimiAborted' = mimiAborted \cup {id}

\* releaseBundleSessions() on whatever flow bundle is loaded.
ReleaseLoadedFlow(aborted) ==
  IF loadedBundle # "none"
  THEN
    /\ useAfterRelease' = (useAfterRelease \/ synthExecuting)
    /\ abortedClobberedLiveBundle' = (abortedClobberedLiveBundle \/ aborted)
    /\ liveFlowSessions' = liveFlowSessions - 3
    /\ loadedBundle' = "none"
  ELSE
    UNCHANGED <<loadedBundle, liveFlowSessions, useAfterRelease, abortedClobberedLiveBundle>>

StartLoad(b, kind) ==
  /\ loadSeq < MaxLoads
  \* A run's ensureLoaded only starts once the previous runNarration has exited (runQueue).
  /\ \/ kind = "preload"
     \/ (kind = "synth" /\ ~synthActive /\ ~synthExecuting
           /\ (~Fixed \/ \A id \in 1..MaxLoads : loads[id].kind # "synth" \/ loads[id].pc \in {"idle", "done"}))
  \* Fixed ignores preload for a different bundle while a run is active (activeRunBundle).
  /\ ~(Fixed /\ kind = "preload" /\ synthActive /\ b # synthBundle)
  /\ LET id == loadSeq + 1
     IN
       /\ loadSeq' = id
       /\ latestLoadId' = id
       /\ loads' = [loads EXCEPT ![id] = [
            pc |-> IF Fixed /\ loadQueueBusy THEN "waitQueue" ELSE "fetchMeta",
            bundle |-> b,
            kind |-> kind,
            createdFlow |-> 0,
            needBundle |-> FALSE,
            committed |-> FALSE
          ]]
       /\ IF Fixed /\ ~loadQueueBusy
          THEN loadQueueBusy' = TRUE
          ELSE UNCHANGED loadQueueBusy
  /\ UNCHANGED <<
       loadedBundle, loadedMimi, liveFlowSessions, liveMimiSessions,
       synthActive, synthBundle, synthExecuting, modelState,
       qLoadMimi, mimiLatestLoadId, mimiPc, mimiActiveReq, mimiResults, mimiOwner, mimiAborted,
       compileFailed,
       useAfterRelease, mimiSwappedDuringSynth, abortedClobberedLiveBundle, stalePreloadError
     >>

\* Models starting narration immediately using an already-loaded bundle (e.g. while an older preload is aborted).
StartSynthOnLoaded ==
  /\ ~synthActive
  /\ ~synthExecuting
  /\ loadedBundle # "none"
  /\ loadedMimi = loadedBundle
  /\ (~Fixed \/ (~loadQueueBusy /\ \A id \in 1..MaxLoads : loads[id].pc # "waitQueue"))
  /\ synthActive' = TRUE
  /\ synthBundle' = loadedBundle
  /\ synthExecuting' = TRUE
  /\ UNCHANGED <<
       loadSeq, latestLoadId, loadQueueBusy, loads,
       loadedBundle, loadedMimi, liveFlowSessions, liveMimiSessions, modelState,
       qLoadMimi, mimiLatestLoadId, mimiPc, mimiActiveReq, mimiResults, mimiOwner, mimiAborted,
       compileFailed,
       useAfterRelease, mimiSwappedDuringSynth, abortedClobberedLiveBundle, stalePreloadError
     >>

\* `stop` clears activeRunId / activeRunBundle at once. The stopped run keeps executing.
StopSynth ==
  /\ synthActive
  /\ synthActive' = FALSE
  /\ synthBundle' = "none"
  /\ UNCHANGED <<
       loadSeq, latestLoadId, loadQueueBusy, loads,
       loadedBundle, loadedMimi, liveFlowSessions, liveMimiSessions, synthExecuting, modelState,
       qLoadMimi, mimiLatestLoadId, mimiPc, mimiActiveReq, mimiResults, mimiOwner, mimiAborted,
       compileFailed,
       useAfterRelease, mimiSwappedDuringSynth, abortedClobberedLiveBundle, stalePreloadError
     >>

\* The stopped run finishes its current session.run(), sees activeRunId changed, and exits
\* (finally clears synthesisInFlight). A run that completes on its own is StopSynth then SynthExit.
SynthExit ==
  /\ synthExecuting
  /\ ~synthActive
  /\ synthExecuting' = FALSE
  /\ UNCHANGED <<
       loadSeq, latestLoadId, loadQueueBusy, loads,
       loadedBundle, loadedMimi, liveFlowSessions, liveMimiSessions,
       synthActive, synthBundle, modelState,
       qLoadMimi, mimiLatestLoadId, mimiPc, mimiActiveReq, mimiResults, mimiOwner, mimiAborted,
       compileFailed,
       useAfterRelease, mimiSwappedDuringSynth, abortedClobberedLiveBundle, stalePreloadError
     >>

AcquireQueue(id) ==
  /\ Fixed
  /\ loads[id].pc = "waitQueue"
  /\ ~loadQueueBusy
  /\ IF id < latestLoadId
     THEN
       /\ loads' = [loads EXCEPT ![id].pc = "done"]
       /\ loadQueueBusy' = FALSE
     ELSE
       /\ loads' = [loads EXCEPT ![id].pc = "fetchMeta"]
       /\ loadQueueBusy' = TRUE
  /\ UNCHANGED <<
       loadSeq, latestLoadId,
       loadedBundle, loadedMimi, liveFlowSessions, liveMimiSessions,
       synthActive, synthBundle, synthExecuting, modelState,
       qLoadMimi, mimiLatestLoadId, mimiPc, mimiActiveReq, mimiResults, mimiOwner, mimiAborted,
       compileFailed,
       useAfterRelease, mimiSwappedDuringSynth, abortedClobberedLiveBundle, stalePreloadError
     >>

FetchMeta(id) ==
  /\ loads[id].pc = "fetchMeta"
  /\ LET aborted == (id < latestLoadId)
         need == (loadedBundle # loads[id].bundle)
     IN
       IF Fixed /\ aborted
       THEN
         \* model-cache.mjs checks signal.throwIfAborted() on cache hit as well.
         /\ loads' = [loads EXCEPT ![id].pc = "done"]
         /\ loadQueueBusy' = FALSE
         /\ UNCHANGED <<loadedBundle, synthActive, synthBundle, synthExecuting, modelState, stalePreloadError>>
       ELSE IF ~need
       THEN
         /\ loads' = [loads EXCEPT ![id].pc = "done"]
         /\ loadQueueBusy' = (IF Fixed THEN FALSE ELSE loadQueueBusy)
         /\ IF loads[id].kind = "synth"
            THEN
              /\ synthActive' = TRUE
              /\ synthBundle' = loadedBundle
              /\ synthExecuting' = TRUE
            ELSE UNCHANGED <<synthActive, synthBundle, synthExecuting>>
         /\ modelState' = IF ~aborted THEN "ready" ELSE modelState
         /\ UNCHANGED <<loadedBundle, stalePreloadError>>
       ELSE
         /\ loads' = [loads EXCEPT ![id].pc = "releaseBeforeFetch", ![id].needBundle = TRUE]
         /\ UNCHANGED <<loadQueueBusy, loadedBundle, synthActive, synthBundle, synthExecuting, modelState, stalePreloadError>>
  /\ UNCHANGED <<
       loadSeq, latestLoadId,
       loadedMimi, liveFlowSessions, liveMimiSessions,
       qLoadMimi, mimiLatestLoadId, mimiPc, mimiActiveReq, mimiResults, mimiOwner, mimiAborted,
       compileFailed,
       useAfterRelease, mimiSwappedDuringSynth, abortedClobberedLiveBundle
     >>

\* Fixed: signal.throwIfAborted() and the cross-bundle preload guard run first, then the load waits
\* for synthesis to go idle (ReleaseAfterSynthIdle). Pre-fix releases at once.
ReleaseBeforeFetch(id) ==
  /\ loads[id].pc = "releaseBeforeFetch"
  /\ LET aborted == (id < latestLoadId)
     IN
       IF Fixed
       THEN
         /\ IF aborted \/ (loads[id].kind = "preload" /\ synthActive /\ synthBundle # loads[id].bundle)
            THEN
              /\ loads' = [loads EXCEPT ![id].pc = "done"]
              /\ loadQueueBusy' = FALSE
            ELSE
              /\ loads' = [loads EXCEPT ![id].pc = "waitSynthIdle"]
              /\ UNCHANGED loadQueueBusy
         /\ UNCHANGED <<loadedBundle, liveFlowSessions, useAfterRelease, abortedClobberedLiveBundle>>
       ELSE
         /\ ReleaseLoadedFlow(aborted)
         /\ loads' = [loads EXCEPT ![id].pc = "fetchAssets"]
         /\ UNCHANGED loadQueueBusy
  /\ UNCHANGED <<
       loadSeq, latestLoadId,
       loadedMimi, liveMimiSessions,
       synthActive, synthBundle, synthExecuting, modelState,
       qLoadMimi, mimiLatestLoadId, mimiPc, mimiActiveReq, mimiResults, mimiOwner, mimiAborted,
       compileFailed,
       mimiSwappedDuringSynth, stalePreloadError
     >>

\* await waitForSynthesisIdle(); signal.throwIfAborted(); await releaseBundleSessions().
\* (The throwIfAborted() after the release is FetchAssets' abort check.)
ReleaseAfterSynthIdle(id) ==
  /\ loads[id].pc = "waitSynthIdle"
  /\ (~WaitForSynthesisIdle \/ ~synthExecuting)
  /\ LET aborted == (id < latestLoadId)
     IN
       IF aborted
       THEN
         /\ loads' = [loads EXCEPT ![id].pc = "done"]
         /\ loadQueueBusy' = FALSE
         /\ UNCHANGED <<loadedBundle, liveFlowSessions, useAfterRelease, abortedClobberedLiveBundle>>
       ELSE
         /\ ReleaseLoadedFlow(FALSE)
         /\ loads' = [loads EXCEPT ![id].pc = "fetchAssets"]
         /\ UNCHANGED loadQueueBusy
  /\ UNCHANGED <<
       loadSeq, latestLoadId,
       loadedMimi, liveMimiSessions,
       synthActive, synthBundle, synthExecuting, modelState,
       qLoadMimi, mimiLatestLoadId, mimiPc, mimiActiveReq, mimiResults, mimiOwner, mimiAborted,
       compileFailed,
       mimiSwappedDuringSynth, stalePreloadError
     >>

FetchAssets(id) ==
  /\ loads[id].pc = "fetchAssets"
  /\ LET aborted == (id < latestLoadId)
     IN
       IF aborted
       THEN
         /\ loads' = [loads EXCEPT ![id].pc = "done"]
         /\ loadQueueBusy' = (IF Fixed THEN FALSE ELSE loadQueueBusy)
         /\ IF ~Fixed /\ loads[id].kind = "preload"
            THEN
              /\ modelState' = "error"
              /\ stalePreloadError' = TRUE
            ELSE
              UNCHANGED <<modelState, stalePreloadError>>
         /\ UNCHANGED <<qLoadMimi, mimiLatestLoadId>>
       ELSE
         /\ loads' = [loads EXCEPT ![id].pc = "compile1"]
         /\ qLoadMimi' = Append(qLoadMimi, [type |-> "load-mimi", loadId |-> id, bundle |-> loads[id].bundle])
         /\ mimiLatestLoadId' = Max(mimiLatestLoadId, id)
         /\ UNCHANGED <<loadQueueBusy, modelState, stalePreloadError>>
  /\ UNCHANGED <<
       loadSeq, latestLoadId,
       loadedBundle, loadedMimi, liveFlowSessions, liveMimiSessions,
       synthActive, synthBundle, synthExecuting,
       mimiPc, mimiActiveReq, mimiResults, mimiOwner, mimiAborted,
       compileFailed,
       useAfterRelease, mimiSwappedDuringSynth, abortedClobberedLiveBundle
     >>

CompileStep(id, curPc, nextPc, nextCreated) ==
  /\ loads[id].pc = curPc
  /\ IF id < latestLoadId
     THEN
       /\ liveFlowSessions' = liveFlowSessions - loads[id].createdFlow
       /\ loads' = [loads EXCEPT ![id].pc = "done", ![id].createdFlow = 0]
       /\ IF Fixed
          THEN
            /\ SendAbortMimi(id)
            /\ loadQueueBusy' = FALSE
          ELSE
            /\ UNCHANGED <<qLoadMimi, mimiAborted, loadQueueBusy>>
       /\ IF ~Fixed /\ loads[id].kind = "preload"
          THEN
            /\ modelState' = "error"
            /\ stalePreloadError' = TRUE
          ELSE
            UNCHANGED <<modelState, stalePreloadError>>
     ELSE
       /\ liveFlowSessions' = liveFlowSessions + 1
       /\ loads' = [loads EXCEPT ![id].pc = nextPc, ![id].createdFlow = nextCreated]
       /\ UNCHANGED <<qLoadMimi, mimiAborted, loadQueueBusy, modelState, stalePreloadError>>
  /\ UNCHANGED <<
       loadSeq, latestLoadId,
       loadedBundle, loadedMimi, liveMimiSessions,
       synthActive, synthBundle, synthExecuting,
       mimiLatestLoadId, mimiPc, mimiActiveReq, mimiResults, mimiOwner,
       compileFailed,
       useAfterRelease, mimiSwappedDuringSynth, abortedClobberedLiveBundle
     >>

\* A real (non-abort) failure inside compileFlowBundle, e.g. InferenceSession.create throwing on the
\* next flow session: it releases the sessions it created and rethrows. Bounded to one per behavior.
CompileFail(id) ==
  /\ loads[id].pc \in {"compile1", "compile2", "compile3"}
  /\ ~compileFailed
  \* Not aborted: an aborted load throws AbortError instead (CompileStep).
  /\ id = latestLoadId
  /\ compileFailed' = TRUE
  /\ liveFlowSessions' = liveFlowSessions - loads[id].createdFlow
  /\ loads' = [loads EXCEPT ![id].pc = "done", ![id].createdFlow = 0]
  /\ loadQueueBusy' = (IF Fixed THEN FALSE ELSE loadQueueBusy)
  /\ modelState' = "error"
  /\ IF AbortMimiOnCompileFailure
     THEN SendAbortMimi(id)
     ELSE UNCHANGED <<qLoadMimi, mimiAborted>>
  /\ UNCHANGED <<
       loadSeq, latestLoadId,
       loadedBundle, loadedMimi, liveMimiSessions,
       synthActive, synthBundle, synthExecuting,
       mimiLatestLoadId, mimiPc, mimiActiveReq, mimiResults, mimiOwner,
       useAfterRelease, mimiSwappedDuringSynth, abortedClobberedLiveBundle, stalePreloadError
     >>

AwaitMimi(id) ==
  /\ loads[id].pc = "awaitMimi"
  /\ IF id < latestLoadId
     THEN
       /\ liveFlowSessions' = liveFlowSessions - loads[id].createdFlow
       /\ loads' = [loads EXCEPT ![id].pc = "done", ![id].createdFlow = 0]
       /\ IF Fixed
          THEN
            /\ SendAbortMimi(id)
            /\ loadQueueBusy' = FALSE
          ELSE
            /\ UNCHANGED <<qLoadMimi, mimiAborted, loadQueueBusy>>
       /\ IF ~Fixed /\ loads[id].kind = "preload"
          THEN
            /\ modelState' = "error"
            /\ stalePreloadError' = TRUE
          ELSE
            UNCHANGED <<modelState, stalePreloadError>>
     ELSE IF mimiResults[id] = "ok"
     THEN
       /\ loads' = [loads EXCEPT ![id].pc = "releaseBeforeCommit"]
       /\ UNCHANGED <<liveFlowSessions, qLoadMimi, mimiAborted, loadQueueBusy, modelState, stalePreloadError>>
     ELSE IF mimiResults[id] = "err"
     THEN
       \* mimiLoad rejected inside compileFlowBundle: the same catch as CompileFail.
       /\ liveFlowSessions' = liveFlowSessions - loads[id].createdFlow
       /\ loads' = [loads EXCEPT ![id].pc = "done", ![id].createdFlow = 0]
       /\ loadQueueBusy' = (IF Fixed THEN FALSE ELSE loadQueueBusy)
       /\ IF AbortMimiOnCompileFailure
          THEN SendAbortMimi(id)
          ELSE UNCHANGED <<qLoadMimi, mimiAborted>>
       /\ UNCHANGED <<modelState, stalePreloadError>>
     ELSE
       FALSE
  /\ UNCHANGED <<
       loadSeq, latestLoadId,
       loadedBundle, loadedMimi, liveMimiSessions,
       synthActive, synthBundle, synthExecuting,
       mimiLatestLoadId, mimiPc, mimiActiveReq, mimiResults, mimiOwner,
       compileFailed,
       useAfterRelease, mimiSwappedDuringSynth, abortedClobberedLiveBundle
     >>

ReleaseBeforeCommit(id) ==
  /\ loads[id].pc = "releaseBeforeCommit"
  /\ LET aborted == (id < latestLoadId)
     IN
       IF Fixed /\ aborted
       THEN
         /\ liveFlowSessions' = liveFlowSessions - loads[id].createdFlow
         /\ loads' = [loads EXCEPT ![id].pc = "done", ![id].createdFlow = 0]
         /\ loadQueueBusy' = FALSE
         /\ SendAbortMimi(id)
         /\ UNCHANGED <<loadedBundle, useAfterRelease, abortedClobberedLiveBundle, modelState, stalePreloadError,
                        synthActive, synthBundle, synthExecuting>>
       ELSE
         \* Fixed awaits waitForSynthesisIdle() before this second releaseBundleSessions().
         /\ ((Fixed /\ WaitForSynthesisIdle) => ~synthExecuting)
         /\ UNCHANGED <<qLoadMimi, mimiAborted>>
         /\ IF loadedBundle # "none"
            THEN
              /\ useAfterRelease' = (useAfterRelease \/ synthExecuting)
              /\ abortedClobberedLiveBundle' = (abortedClobberedLiveBundle \/ aborted)
              /\ loadedBundle' = IF aborted THEN "none" ELSE loads[id].bundle
            ELSE
              /\ IF aborted
                 THEN UNCHANGED loadedBundle
                 ELSE loadedBundle' = loads[id].bundle
              /\ UNCHANGED <<useAfterRelease, abortedClobberedLiveBundle>>
         /\ IF aborted
            THEN
              /\ loads' = [loads EXCEPT ![id].pc = "done", ![id].createdFlow = 0]
              /\ liveFlowSessions' = (IF loadedBundle # "none" THEN liveFlowSessions - 3 ELSE liveFlowSessions) - loads[id].createdFlow
              /\ loadQueueBusy' = (IF Fixed THEN FALSE ELSE loadQueueBusy)
              /\ IF ~Fixed /\ loads[id].kind = "preload"
                 THEN
                   /\ modelState' = "error"
                   /\ stalePreloadError' = TRUE
                 ELSE UNCHANGED <<modelState, stalePreloadError>>
              /\ UNCHANGED <<synthActive, synthBundle, synthExecuting>>
            ELSE
              /\ loads' = [loads EXCEPT ![id].pc = "done", ![id].createdFlow = 0, ![id].committed = TRUE]
              /\ liveFlowSessions' = IF loadedBundle # "none" THEN liveFlowSessions - 3 ELSE liveFlowSessions
              /\ modelState' = "ready"
              /\ loadQueueBusy' = (IF Fixed THEN FALSE ELSE loadQueueBusy)
              /\ IF loads[id].kind = "synth"
                 THEN
                   /\ synthActive' = TRUE
                   /\ synthBundle' = loads[id].bundle
                   /\ synthExecuting' = TRUE
                 ELSE UNCHANGED <<synthActive, synthBundle, synthExecuting>>
              /\ UNCHANGED stalePreloadError
  /\ UNCHANGED <<
       loadSeq, latestLoadId,
       loadedMimi, liveMimiSessions,
       mimiLatestLoadId, mimiPc, mimiActiveReq, mimiResults, mimiOwner,
       compileFailed,
       mimiSwappedDuringSynth
     >>

\* ---------------------------------------------------------------------------
\* Mimi worker load queue actions
\* ---------------------------------------------------------------------------

MimiStartLoad ==
  /\ mimiPc = "idle"
  /\ qLoadMimi # <<>>
  /\ LET req == Head(qLoadMimi)
     IN
       /\ qLoadMimi' = Tail(qLoadMimi)
       /\ IF req.type = "abort-load"
          THEN
            \* Queued behind its load-mimi: release the decoder if that load went live anyway.
            /\ mimiAborted' = mimiAborted \ {req.loadId}
            /\ IF loadedMimi # "none" /\ mimiOwner = req.loadId
               THEN
                 /\ mimiSwappedDuringSynth' = (mimiSwappedDuringSynth \/ synthExecuting)
                 /\ liveMimiSessions' = liveMimiSessions - 1
                 /\ loadedMimi' = "none"
                 /\ mimiOwner' = 0
               ELSE
                 UNCHANGED <<loadedMimi, liveMimiSessions, mimiSwappedDuringSynth, mimiOwner>>
            /\ UNCHANGED <<mimiPc, mimiActiveReq, mimiResults>>
          ELSE IF req.loadId < mimiLatestLoadId \/ req.loadId \in mimiAborted
          THEN
            /\ mimiResults' = [mimiResults EXCEPT ![req.loadId] = "err"]
            /\ mimiAborted' = mimiAborted \ {req.loadId}
            /\ UNCHANGED <<
                 mimiPc, mimiActiveReq,
                 loadedMimi, liveMimiSessions, mimiSwappedDuringSynth, mimiOwner
               >>
          ELSE
            /\ IF loadedMimi # "none"
               THEN
                 /\ mimiSwappedDuringSynth' = (mimiSwappedDuringSynth \/ synthExecuting)
                 /\ liveMimiSessions' = liveMimiSessions - 1
                 /\ loadedMimi' = "none"
                 /\ mimiOwner' = 0
               ELSE
                 UNCHANGED <<loadedMimi, liveMimiSessions, mimiSwappedDuringSynth, mimiOwner>>
            /\ mimiPc' = "compiling"
            /\ mimiActiveReq' = req
            /\ UNCHANGED <<mimiResults, mimiAborted>>
  /\ UNCHANGED <<
       loadSeq, latestLoadId, loadQueueBusy, loads,
       loadedBundle, liveFlowSessions,
       synthActive, synthBundle, synthExecuting, modelState,
       mimiLatestLoadId,
       compileFailed,
       useAfterRelease, abortedClobberedLiveBundle, stalePreloadError
     >>

MimiFinishLoad ==
  /\ mimiPc = "compiling"
  /\ LET req == mimiActiveReq
     IN
       /\ mimiPc' = "idle"
       /\ mimiActiveReq' = IdleMimiReq
       /\ IF req.loadId < mimiLatestLoadId \/ req.loadId \in mimiAborted
          THEN
            /\ mimiResults' = [mimiResults EXCEPT ![req.loadId] = "err"]
            /\ mimiAborted' = mimiAborted \ {req.loadId}
            /\ UNCHANGED <<loadedMimi, liveMimiSessions, mimiOwner>>
          ELSE
            /\ loadedMimi' = req.bundle
            /\ liveMimiSessions' = liveMimiSessions + 1
            /\ mimiOwner' = req.loadId
            /\ mimiResults' = [mimiResults EXCEPT ![req.loadId] = "ok"]
            /\ UNCHANGED mimiAborted
  /\ UNCHANGED <<
       loadSeq, latestLoadId, loadQueueBusy, loads,
       loadedBundle, liveFlowSessions,
       synthActive, synthBundle, synthExecuting, modelState,
       qLoadMimi, mimiLatestLoadId,
       compileFailed,
       useAfterRelease, mimiSwappedDuringSynth, abortedClobberedLiveBundle, stalePreloadError
     >>

LoadStep(id) ==
  \/ AcquireQueue(id)
  \/ FetchMeta(id)
  \/ ReleaseBeforeFetch(id)
  \/ ReleaseAfterSynthIdle(id)
  \/ FetchAssets(id)
  \/ CompileStep(id, "compile1", "compile2", 1)
  \/ CompileStep(id, "compile2", "compile3", 2)
  \/ CompileStep(id, "compile3", "awaitMimi", 3)
  \/ AwaitMimi(id)
  \/ ReleaseBeforeCommit(id)

Next ==
  \/ (\E b \in Bundles, k \in {"preload", "synth"} : StartLoad(b, k))
  \/ StartSynthOnLoaded
  \/ StopSynth
  \/ SynthExit
  \/ (\E id \in 1..MaxLoads : LoadStep(id) \/ CompileFail(id))
  \/ MimiStartLoad
  \/ MimiFinishLoad

\* System fairness: a stopped run reaches its next activeRunId check, and enabled load and
\* mimi-worker steps run. Users (StartLoad, StartSynthOnLoaded, StopSynth) and failures are not forced.
Fairness ==
  /\ WF_vars(SynthExit)
  /\ WF_vars(MimiStartLoad)
  /\ WF_vars(MimiFinishLoad)
  /\ \A id \in 1..MaxLoads : WF_vars(LoadStep(id))

Spec == Init /\ [][Next]_vars /\ Fairness

\* ---------------------------------------------------------------------------
\* Safety invariants (stated in plain English in docs/tla-invariants.md)
\* ---------------------------------------------------------------------------

Quiescent ==
  /\ (\A id \in 1..MaxLoads : loads[id].pc \in {"idle", "done"})
  /\ qLoadMimi = <<>>
  /\ mimiPc = "idle"

\* Sessions in use by an executing synthesis (including a stopped run that has not exited yet)
\* are never released or swapped out.
NoUseAfterReleaseDuringSynthesis ==
  ~useAfterRelease /\ ~mimiSwappedDuringSynth

AbortedLoadNeverDestroysLiveBundle ==
  ~abortedClobberedLiveBundle

NoConcurrentCompile ==
  Cardinality({id \in 1..MaxLoads :
    loads[id].pc \in {"compile1", "compile2", "compile3", "awaitMimi", "releaseBeforeCommit"}}) <= 1

AbortedPreloadNeverClobbersReady ==
  ~stalePreloadError

BundleMimiCoherentWhenQuiescent ==
  Quiescent => (loadedBundle # "none" => loadedMimi = loadedBundle)

\* Session counts match what is loaded, and the live Mimi decoder belongs to a load that committed
\* its flow bundle (no orphan decoder left by an aborted or failed load).
NoSessionLeakWhenQuiescent ==
  Quiescent =>
    /\ liveFlowSessions = (IF loadedBundle = "none" THEN 0 ELSE 3)
    /\ liveMimiSessions = (IF loadedMimi = "none" THEN 0 ELSE 1)
    /\ (loadedMimi # "none" => (mimiOwner = 0 \/ loads[mimiOwner].committed))

\* ---------------------------------------------------------------------------
\* Liveness (checked on Fixed = TRUE)
\* ---------------------------------------------------------------------------

\* Every started load ends; in particular a load waiting in waitForSynthesisIdle() proceeds once the
\* stopped run exits.
LoadsSettle ==
  \A id \in 1..MaxLoads : (loads[id].pc \notin {"idle", "done"}) ~> (loads[id].pc = "done")

=============================================================================
