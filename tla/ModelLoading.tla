---------------------------- MODULE ModelLoading ----------------------------
EXTENDS Naturals, Sequences, FiniteSets, TLC

\* Models model loading, caching, preload vs synthesis, and Mimi decoder loading across:
\*   - tts-worker.mjs  (ensureLoaded, compileFlowBundle, releaseBundleSessions, preload)
\*   - model-cache.mjs (fetchCachedAsset cache hit vs signal abort)
\*   - mimi-worker.mjs (load-mimi, latestLoadId, loadedMimi)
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
  synthActive,
  synthBundle,
  modelState,
  qLoadMimi,
  mimiLatestLoadId,
  mimiPc,
  mimiActiveReq,
  mimiResults,

  \* Safety violation flags
  useAfterRelease,
  mimiSwappedDuringSynth,
  abortedClobberedLiveBundle,
  stalePreloadError

vars == <<
  loadSeq, latestLoadId, loadQueueBusy, loads,
  loadedBundle, loadedMimi, liveFlowSessions, liveMimiSessions,
  synthActive, synthBundle, modelState,
  qLoadMimi, mimiLatestLoadId, mimiPc, mimiActiveReq, mimiResults,
  useAfterRelease, mimiSwappedDuringSynth, abortedClobberedLiveBundle, stalePreloadError
>>

IdleLoad == [
  pc |-> "idle",
  bundle |-> "none",
  kind |-> "none",
  createdFlow |-> 0,
  needBundle |-> FALSE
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
  /\ qLoadMimi = <<>>
  /\ mimiLatestLoadId = 0
  /\ mimiPc = "idle"
  /\ mimiActiveReq = IdleMimiReq
  /\ mimiResults = [i \in 1..MaxLoads |-> "pending"]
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
  /\ modelState \in {"idle", "ready", "error"}
  /\ mimiLatestLoadId \in 0..MaxLoads
  /\ mimiPc \in {"idle", "compiling"}
  /\ useAfterRelease \in BOOLEAN
  /\ mimiSwappedDuringSynth \in BOOLEAN
  /\ abortedClobberedLiveBundle \in BOOLEAN
  /\ stalePreloadError \in BOOLEAN

StartLoad(b, kind) ==
  /\ loadSeq < MaxLoads
  /\ \/ kind = "preload"
     \/ (kind = "synth" /\ ~synthActive /\ (~Fixed \/ \A id \in 1..MaxLoads : loads[id].kind # "synth" \/ loads[id].pc \in {"idle", "done"}))
  \* Fixed ignores preload for a different bundle while synthesis is active.
  /\ ~(Fixed /\ kind = "preload" /\ synthActive /\ b # loadedBundle)
  /\ LET id == loadSeq + 1
     IN
       /\ loadSeq' = id
       /\ latestLoadId' = id
       /\ loads' = [loads EXCEPT ![id] = [
            pc |-> IF Fixed /\ loadQueueBusy THEN "waitQueue" ELSE "fetchMeta",
            bundle |-> b,
            kind |-> kind,
            createdFlow |-> 0,
            needBundle |-> FALSE
          ]]
       /\ IF Fixed /\ ~loadQueueBusy
          THEN loadQueueBusy' = TRUE
          ELSE UNCHANGED loadQueueBusy
  /\ UNCHANGED <<
       loadedBundle, loadedMimi, liveFlowSessions, liveMimiSessions,
       synthActive, synthBundle, modelState,
       qLoadMimi, mimiLatestLoadId, mimiPc, mimiActiveReq, mimiResults,
       useAfterRelease, mimiSwappedDuringSynth, abortedClobberedLiveBundle, stalePreloadError
     >>

\* Models starting narration immediately using an already-loaded bundle (e.g. while an older preload is aborted).
StartSynthOnLoaded ==
  /\ ~synthActive
  /\ loadedBundle # "none"
  /\ loadedMimi = loadedBundle
  /\ (~Fixed \/ (~loadQueueBusy /\ \A id \in 1..MaxLoads : loads[id].pc # "waitQueue"))
  /\ synthActive' = TRUE
  /\ synthBundle' = loadedBundle
  /\ UNCHANGED <<
       loadSeq, latestLoadId, loadQueueBusy, loads,
       loadedBundle, loadedMimi, liveFlowSessions, liveMimiSessions, modelState,
       qLoadMimi, mimiLatestLoadId, mimiPc, mimiActiveReq, mimiResults,
       useAfterRelease, mimiSwappedDuringSynth, abortedClobberedLiveBundle, stalePreloadError
     >>

StopSynth ==
  /\ synthActive
  /\ synthActive' = FALSE
  /\ synthBundle' = "none"
  /\ UNCHANGED <<
       loadSeq, latestLoadId, loadQueueBusy, loads,
       loadedBundle, loadedMimi, liveFlowSessions, liveMimiSessions, modelState,
       qLoadMimi, mimiLatestLoadId, mimiPc, mimiActiveReq, mimiResults,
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
       synthActive, synthBundle, modelState,
       qLoadMimi, mimiLatestLoadId, mimiPc, mimiActiveReq, mimiResults,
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
         /\ UNCHANGED <<loadedBundle, synthActive, synthBundle, modelState, stalePreloadError>>
       ELSE IF ~need
       THEN
         /\ loads' = [loads EXCEPT ![id].pc = "done"]
         /\ loadQueueBusy' = (IF Fixed THEN FALSE ELSE loadQueueBusy)
         /\ IF loads[id].kind = "synth"
            THEN
              /\ synthActive' = TRUE
              /\ synthBundle' = loadedBundle
            ELSE UNCHANGED <<synthActive, synthBundle>>
         /\ modelState' = IF ~aborted THEN "ready" ELSE modelState
         /\ UNCHANGED <<loadedBundle, stalePreloadError>>
       ELSE
         /\ loads' = [loads EXCEPT ![id].pc = "releaseBeforeFetch", ![id].needBundle = TRUE]
         /\ UNCHANGED <<loadQueueBusy, loadedBundle, synthActive, synthBundle, modelState, stalePreloadError>>
  /\ UNCHANGED <<
       loadSeq, latestLoadId,
       loadedMimi, liveFlowSessions, liveMimiSessions,
       qLoadMimi, mimiLatestLoadId, mimiPc, mimiActiveReq, mimiResults,
       useAfterRelease, mimiSwappedDuringSynth, abortedClobberedLiveBundle
     >>

ReleaseBeforeFetch(id) ==
  /\ loads[id].pc = "releaseBeforeFetch"
  /\ LET aborted == (id < latestLoadId)
     IN
       IF Fixed /\ (aborted \/ (loads[id].kind = "preload" /\ synthActive))
       THEN
         /\ loads' = [loads EXCEPT ![id].pc = "done"]
         /\ loadQueueBusy' = FALSE
         /\ UNCHANGED <<
              loadedBundle, liveFlowSessions,
              useAfterRelease, abortedClobberedLiveBundle
            >>
       ELSE
         /\ IF loadedBundle # "none"
            THEN
              /\ useAfterRelease' = (useAfterRelease \/ synthActive)
              /\ abortedClobberedLiveBundle' = (abortedClobberedLiveBundle \/ aborted)
              /\ liveFlowSessions' = liveFlowSessions - 3
              /\ loadedBundle' = "none"
            ELSE
              UNCHANGED <<loadedBundle, liveFlowSessions, useAfterRelease, abortedClobberedLiveBundle>>
         /\ loads' = [loads EXCEPT ![id].pc = "fetchAssets"]
         /\ UNCHANGED loadQueueBusy
  /\ UNCHANGED <<
       loadSeq, latestLoadId,
       loadedMimi, liveMimiSessions,
       synthActive, synthBundle, modelState,
       qLoadMimi, mimiLatestLoadId, mimiPc, mimiActiveReq, mimiResults,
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
       synthActive, synthBundle,
       mimiPc, mimiActiveReq, mimiResults,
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
            /\ qLoadMimi' = Append(qLoadMimi, [type |-> "abort-load", loadId |-> id, bundle |-> "none"])
            /\ mimiLatestLoadId' = Max(mimiLatestLoadId, id)
            /\ loadQueueBusy' = FALSE
          ELSE
            /\ UNCHANGED <<qLoadMimi, mimiLatestLoadId, loadQueueBusy>>
       /\ IF ~Fixed /\ loads[id].kind = "preload"
          THEN
            /\ modelState' = "error"
            /\ stalePreloadError' = TRUE
          ELSE
            UNCHANGED <<modelState, stalePreloadError>>
     ELSE
       /\ liveFlowSessions' = liveFlowSessions + 1
       /\ loads' = [loads EXCEPT ![id].pc = nextPc, ![id].createdFlow = nextCreated]
       /\ UNCHANGED <<qLoadMimi, mimiLatestLoadId, loadQueueBusy, modelState, stalePreloadError>>
  /\ UNCHANGED <<
       loadSeq, latestLoadId,
       loadedBundle, loadedMimi, liveMimiSessions,
       synthActive, synthBundle,
       mimiPc, mimiActiveReq, mimiResults,
       useAfterRelease, mimiSwappedDuringSynth, abortedClobberedLiveBundle
     >>

AwaitMimi(id) ==
  /\ loads[id].pc = "awaitMimi"
  /\ IF id < latestLoadId
     THEN
       /\ liveFlowSessions' = liveFlowSessions - loads[id].createdFlow
       /\ loads' = [loads EXCEPT ![id].pc = "done", ![id].createdFlow = 0]
       /\ IF Fixed
          THEN
            /\ qLoadMimi' = Append(qLoadMimi, [type |-> "abort-load", loadId |-> id, bundle |-> "none"])
            /\ mimiLatestLoadId' = Max(mimiLatestLoadId, id)
            /\ loadQueueBusy' = FALSE
          ELSE
            /\ UNCHANGED <<qLoadMimi, mimiLatestLoadId, loadQueueBusy>>
       /\ IF ~Fixed /\ loads[id].kind = "preload"
          THEN
            /\ modelState' = "error"
            /\ stalePreloadError' = TRUE
          ELSE
            UNCHANGED <<modelState, stalePreloadError>>
     ELSE IF mimiResults[id] = "ok"
     THEN
       /\ loads' = [loads EXCEPT ![id].pc = "releaseBeforeCommit"]
       /\ UNCHANGED <<liveFlowSessions, qLoadMimi, mimiLatestLoadId, loadQueueBusy, modelState, stalePreloadError>>
     ELSE IF mimiResults[id] = "err"
     THEN
       /\ liveFlowSessions' = liveFlowSessions - loads[id].createdFlow
       /\ loads' = [loads EXCEPT ![id].pc = "done", ![id].createdFlow = 0]
       /\ loadQueueBusy' = (IF Fixed THEN FALSE ELSE loadQueueBusy)
       /\ UNCHANGED <<qLoadMimi, mimiLatestLoadId, modelState, stalePreloadError>>
     ELSE
       FALSE
  /\ UNCHANGED <<
       loadSeq, latestLoadId,
       loadedBundle, loadedMimi, liveMimiSessions,
       synthActive, synthBundle,
       mimiPc, mimiActiveReq, mimiResults,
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
         /\ UNCHANGED <<loadedBundle, useAfterRelease, abortedClobberedLiveBundle, modelState, stalePreloadError, synthActive, synthBundle>>
       ELSE
         /\ IF loadedBundle # "none"
            THEN
              /\ useAfterRelease' = (useAfterRelease \/ synthActive)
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
              /\ UNCHANGED <<synthActive, synthBundle>>
            ELSE
              /\ loads' = [loads EXCEPT ![id].pc = "done", ![id].createdFlow = 0]
              /\ liveFlowSessions' = IF loadedBundle # "none" THEN liveFlowSessions - 3 ELSE liveFlowSessions
              /\ modelState' = "ready"
              /\ loadQueueBusy' = (IF Fixed THEN FALSE ELSE loadQueueBusy)
              /\ IF loads[id].kind = "synth"
                 THEN
                   /\ synthActive' = TRUE
                   /\ synthBundle' = loads[id].bundle
                 ELSE UNCHANGED <<synthActive, synthBundle>>
              /\ UNCHANGED stalePreloadError
  /\ UNCHANGED <<
       loadSeq, latestLoadId,
       loadedMimi, liveMimiSessions,
       qLoadMimi, mimiLatestLoadId, mimiPc, mimiActiveReq, mimiResults,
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
            UNCHANGED <<
              mimiPc, mimiActiveReq, mimiResults,
              loadedMimi, liveMimiSessions, mimiSwappedDuringSynth
            >>
          ELSE IF req.loadId < mimiLatestLoadId
          THEN
            /\ mimiResults' = [mimiResults EXCEPT ![req.loadId] = "err"]
            /\ UNCHANGED <<
                 mimiPc, mimiActiveReq,
                 loadedMimi, liveMimiSessions, mimiSwappedDuringSynth
               >>
          ELSE
            /\ IF loadedMimi # "none"
               THEN
                 /\ mimiSwappedDuringSynth' = (mimiSwappedDuringSynth \/ synthActive)
                 /\ liveMimiSessions' = liveMimiSessions - 1
                 /\ loadedMimi' = "none"
               ELSE
                 UNCHANGED <<loadedMimi, liveMimiSessions, mimiSwappedDuringSynth>>
            /\ mimiPc' = "compiling"
            /\ mimiActiveReq' = req
            /\ UNCHANGED mimiResults
  /\ UNCHANGED <<
       loadSeq, latestLoadId, loadQueueBusy, loads,
       loadedBundle, liveFlowSessions,
       synthActive, synthBundle, modelState,
       mimiLatestLoadId,
       useAfterRelease, abortedClobberedLiveBundle, stalePreloadError
     >>

MimiFinishLoad ==
  /\ mimiPc = "compiling"
  /\ LET req == mimiActiveReq
     IN
       /\ mimiPc' = "idle"
       /\ mimiActiveReq' = IdleMimiReq
       /\ IF req.loadId < mimiLatestLoadId
          THEN
            /\ mimiResults' = [mimiResults EXCEPT ![req.loadId] = "err"]
            /\ UNCHANGED <<loadedMimi, liveMimiSessions>>
          ELSE
            /\ loadedMimi' = req.bundle
            /\ liveMimiSessions' = liveMimiSessions + 1
            /\ mimiResults' = [mimiResults EXCEPT ![req.loadId] = "ok"]
  /\ UNCHANGED <<
       loadSeq, latestLoadId, loadQueueBusy, loads,
       loadedBundle, liveFlowSessions,
       synthActive, synthBundle, modelState,
       qLoadMimi, mimiLatestLoadId,
       useAfterRelease, mimiSwappedDuringSynth, abortedClobberedLiveBundle, stalePreloadError
     >>

Next ==
  \/ (\E b \in Bundles, k \in {"preload", "synth"} : StartLoad(b, k))
  \/ StartSynthOnLoaded
  \/ StopSynth
  \/ (\E id \in 1..MaxLoads :
        \/ AcquireQueue(id)
        \/ FetchMeta(id)
        \/ ReleaseBeforeFetch(id)
        \/ FetchAssets(id)
        \/ CompileStep(id, "compile1", "compile2", 1)
        \/ CompileStep(id, "compile2", "compile3", 2)
        \/ CompileStep(id, "compile3", "awaitMimi", 3)
        \/ AwaitMimi(id)
        \/ ReleaseBeforeCommit(id))
  \/ MimiStartLoad
  \/ MimiFinishLoad

Spec == Init /\ [][Next]_vars

\* ---------------------------------------------------------------------------
\* Safety invariants (stated in plain English in docs/tla-invariants.md)
\* ---------------------------------------------------------------------------

Quiescent ==
  /\ (\A id \in 1..MaxLoads : loads[id].pc \in {"idle", "done"})
  /\ qLoadMimi = <<>>
  /\ mimiPc = "idle"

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

NoSessionLeakWhenQuiescent ==
  Quiescent =>
    /\ liveFlowSessions = (IF loadedBundle = "none" THEN 0 ELSE 3)
    /\ liveMimiSessions = (IF loadedMimi = "none" THEN 0 ELSE 1)

=============================================================================
