-------------------------- MODULE PlaybackPipeline --------------------------
EXTENDS Naturals, Sequences, TLC

\* Models the concurrent playback and cancellation protocol across:
\*   - browser-player.mjs  (main thread player + async AudioContext)
\*   - tts-engine.mjs      (runId routing, stop, demand)
\*   - tts-worker.mjs      (flow worker, runQueue, demand/backpressure)
\*   - mimi-worker.mjs     (decoder worker, stoppedUpTo, activeRunId)
\*
\* Fixed = FALSE matches commit 738ccde (PR #39).
\* Fixed = TRUE  models the fixed protocol verified by TLC.

CONSTANTS
  Fixed,
  MaxRuns,
  MaxChunks,
  MaxBuf,
  HighWater,
  LowWater,
  MaxPauses,
  MaxInterrupts

ASSUME Fixed \in BOOLEAN
ASSUME MaxRuns >= 2 /\ MaxChunks >= 1 /\ MaxBuf >= HighWater /\ HighWater > LowWater /\ LowWater >= 1
ASSUME MaxInterrupts \in Nat

VARIABLES
  \* Player (main thread)
  pPhase,
  pResumeTo,
  pRunId,
  pGenDone,
  pRebuffering,
  pPending,
  pScheduled,
  pFirstAudio,
  ctxState,
  ctxSuspendPending,
  ctxResumePending,
  pOldShutdownPending,
  pOldShutdownRunId,
  bookmarkOwner,
  mediaSessionOwner,
  pauseCount,
  demandSent,
  \* Audio-session interruptions begun so far (phone call, Siri); bounds the environment.
  interruptCount,

  \* Engine (main thread)
  eRunSeq,
  eActiveRunId,

  \* FIFO message channels
  qMainToTts,
  qMainToMimi,
  qTtsToMimi,
  qMimiToMain,

  \* TTS worker
  tActiveRunId,
  tRunQueue,
  tRunningRunId,
  tChunksLeft,
  tBufAhead,
  tDemandWait,

  \* Mimi worker
  mActiveRunId,
  mStoppedUpTo,
  mCurrentChunk,

  \* Safety violation flags (set only on bad transitions)
  mKilledNewerRun,
  clobberedNewPlayer,
  staleDemandApplied

vars == <<
  pPhase, pResumeTo, pRunId, pGenDone, pRebuffering, pPending, pScheduled, pFirstAudio,
  ctxState, ctxSuspendPending, ctxResumePending, pOldShutdownPending, pOldShutdownRunId,
  bookmarkOwner, mediaSessionOwner, pauseCount, demandSent, interruptCount,
  eRunSeq, eActiveRunId,
  qMainToTts, qMainToMimi, qTtsToMimi, qMimiToMain,
  tActiveRunId, tRunQueue, tRunningRunId, tChunksLeft, tBufAhead, tDemandWait,
  mActiveRunId, mStoppedUpTo, mCurrentChunk,
  mKilledNewerRun, clobberedNewPlayer, staleDemandApplied
>>

\* Parts of the onstatechange fix, each on exactly when Fixed is. The counterexample checks switch
\* one off at a time.
\*   On "interrupted" while playable: stopTick() and suspendAudioContext() besides pausing.
SuspendOnInterruption == Fixed
\*   On "running" while paused with no suspend() pending: suspendAudioContext().
ResuspendWhenRunningWhilePaused == Fixed

Max(a, b) == IF a >= b THEN a ELSE b
Min(a, b) == IF a <= b THEN a ELSE b
Playable == {"generating", "playing"}

Init ==
  /\ pPhase = "generating"
  /\ pResumeTo = "none"
  /\ pRunId = 1
  /\ pGenDone = FALSE
  /\ pRebuffering = FALSE
  /\ pPending = 0
  /\ pScheduled = 0
  /\ pFirstAudio = FALSE
  /\ ctxState = "suspended"
  /\ ctxSuspendPending = FALSE
  /\ ctxResumePending = FALSE
  /\ pOldShutdownPending = FALSE
  /\ pOldShutdownRunId = 0
  /\ bookmarkOwner = 1
  /\ mediaSessionOwner = 1
  /\ pauseCount = 0
  /\ demandSent = FALSE
  /\ interruptCount = 0
  /\ eRunSeq = 1
  /\ eActiveRunId = 1
  /\ qMainToTts = << [type |-> "start", runId |-> 1, buf |-> 0] >>
  /\ qMainToMimi = <<>>
  /\ qTtsToMimi = <<>>
  /\ qMimiToMain = <<>>
  /\ tActiveRunId = 0
  /\ tRunQueue = <<>>
  /\ tRunningRunId = 0
  /\ tChunksLeft = 0
  /\ tBufAhead = 0
  /\ tDemandWait = FALSE
  /\ mActiveRunId = 0
  /\ mStoppedUpTo = 0
  /\ mCurrentChunk = FALSE
  /\ mKilledNewerRun = FALSE
  /\ clobberedNewPlayer = FALSE
  /\ staleDemandApplied = FALSE

TypeOK ==
  /\ pPhase \in {"generating", "playing", "paused", "stopping", "stopped", "finished", "disposed"}
  /\ pResumeTo \in {"none", "generating", "playing"}
  /\ pRunId \in 0..MaxRuns
  /\ pGenDone \in BOOLEAN
  /\ pRebuffering \in BOOLEAN
  /\ pPending \in 0..MaxBuf
  /\ pScheduled \in 0..MaxBuf
  /\ pFirstAudio \in BOOLEAN
  /\ ctxState \in {"suspended", "running", "interrupted"}
  /\ ctxSuspendPending \in BOOLEAN
  /\ ctxResumePending \in BOOLEAN
  /\ pOldShutdownPending \in BOOLEAN
  /\ pOldShutdownRunId \in 0..MaxRuns
  /\ bookmarkOwner \in 0..MaxRuns
  /\ mediaSessionOwner \in 0..MaxRuns
  /\ pauseCount \in 0..MaxPauses
  /\ demandSent \in BOOLEAN
  /\ interruptCount \in 0..MaxInterrupts
  /\ eRunSeq \in 0..MaxRuns
  /\ eActiveRunId \in 0..MaxRuns
  /\ tActiveRunId \in 0..MaxRuns
  /\ tRunningRunId \in 0..MaxRuns
  /\ tChunksLeft \in 0..MaxChunks
  /\ tBufAhead \in 0..MaxBuf
  /\ tDemandWait \in BOOLEAN
  /\ mActiveRunId \in 0..MaxRuns
  /\ mStoppedUpTo \in 0..MaxRuns
  /\ mCurrentChunk \in BOOLEAN
  /\ mKilledNewerRun \in BOOLEAN
  /\ clobberedNewPlayer \in BOOLEAN
  /\ staleDemandApplied \in BOOLEAN

\* ---------------------------------------------------------------------------
\* Main thread helpers matching browser-player.mjs
\* ---------------------------------------------------------------------------

FinishPlayer ==
  /\ pPhase' = "finished"
  /\ pResumeTo' = "none"
  /\ pScheduled' = 0
  /\ pPending' = 0
  /\ pRebuffering' = FALSE
  /\ bookmarkOwner' = IF bookmarkOwner = pRunId THEN 0 ELSE bookmarkOwner
  /\ mediaSessionOwner' = IF mediaSessionOwner = pRunId THEN 0 ELSE mediaSessionOwner
  /\ eActiveRunId' = IF eActiveRunId = pRunId THEN 0 ELSE eActiveRunId

\* Models pumpSchedule() for our abstract buffer counts (1 audio batch satisfies prebuffer/rebuffer).
PumpAndAdvance ==
  IF pPhase \in Playable /\ ~ctxSuspendPending /\ ~ctxResumePending /\ ctxState = "running" /\ pPending > 0
  THEN
    /\ pScheduled' = Min(MaxBuf, pScheduled + pPending)
    /\ pPending' = 0
    /\ pRebuffering' = FALSE
    /\ pFirstAudio' = TRUE
    /\ pPhase' = "playing"
  ELSE
    /\ UNCHANGED <<pScheduled, pPending, pRebuffering, pFirstAudio, pPhase>>

\* ---------------------------------------------------------------------------
\* User / Main thread actions
\* ---------------------------------------------------------------------------

UserPause ==
  /\ pPhase \in Playable
  /\ pauseCount < MaxPauses
  /\ pauseCount' = pauseCount + 1
  /\ pResumeTo' = pPhase
  /\ pPhase' = "paused"
  /\ ctxSuspendPending' = (ctxState \in {"running", "interrupted"} \/ ctxResumePending \/ ctxSuspendPending)
  /\ UNCHANGED <<
       pRunId, pGenDone, pRebuffering, pPending, pScheduled, pFirstAudio,
       ctxState, ctxResumePending, pOldShutdownPending, pOldShutdownRunId,
       bookmarkOwner, mediaSessionOwner, demandSent, interruptCount,
       eRunSeq, eActiveRunId,
       qMainToTts, qMainToMimi, qTtsToMimi, qMimiToMain,
       tActiveRunId, tRunQueue, tRunningRunId, tChunksLeft, tBufAhead, tDemandWait,
       mActiveRunId, mStoppedUpTo, mCurrentChunk,
       mKilledNewerRun, clobberedNewPlayer, staleDemandApplied
     >>

UserResume ==
  /\ pPhase = "paused"
  /\ IF Fixed /\ pGenDone /\ pPending = 0 /\ pScheduled = 0
     THEN
       /\ FinishPlayer
       /\ UNCHANGED <<
            pRunId, pGenDone, pFirstAudio,
            ctxState, ctxSuspendPending, ctxResumePending,
            pOldShutdownPending, pOldShutdownRunId, pauseCount, interruptCount, demandSent,
            eRunSeq,
            qMainToTts, qMainToMimi, qTtsToMimi, qMimiToMain,
            tActiveRunId, tRunQueue, tRunningRunId, tChunksLeft, tBufAhead, tDemandWait,
            mActiveRunId, mStoppedUpTo, mCurrentChunk,
            mKilledNewerRun, clobberedNewPlayer, staleDemandApplied
          >>
     ELSE
       /\ pPhase' = pResumeTo
       /\ pResumeTo' = "none"
       /\ IF Fixed
          THEN
            IF ctxSuspendPending
            THEN UNCHANGED <<ctxResumePending, pScheduled, pPending, pRebuffering, pFirstAudio>>
            ELSE IF ctxState # "running"
            THEN
              /\ ctxResumePending' = TRUE
              /\ UNCHANGED <<pScheduled, pPending, pRebuffering, pFirstAudio>>
            ELSE
              /\ ctxResumePending' = ctxResumePending
              /\ IF pPending > 0
                 THEN
                   /\ pScheduled' = Min(MaxBuf, pScheduled + pPending)
                   /\ pPending' = 0
                   /\ pRebuffering' = FALSE
                   /\ pFirstAudio' = TRUE
                 ELSE UNCHANGED <<pScheduled, pPending, pRebuffering, pFirstAudio>>
          ELSE
            \* Pre-fix browser-player.mjs:337 skips resume() if ctxState = "running" even with pending suspend().
            IF ctxState = "running"
            THEN
              /\ ctxResumePending' = ctxResumePending
              /\ IF pPending > 0
                 THEN
                   /\ pScheduled' = Min(MaxBuf, pScheduled + pPending)
                   /\ pPending' = 0
                   /\ pRebuffering' = FALSE
                   /\ pFirstAudio' = TRUE
                 ELSE UNCHANGED <<pScheduled, pPending, pRebuffering, pFirstAudio>>
            ELSE
              /\ ctxResumePending' = TRUE
              /\ UNCHANGED <<pScheduled, pPending, pRebuffering, pFirstAudio>>
       /\ UNCHANGED <<
            pRunId, pGenDone, ctxState, ctxSuspendPending,
            pOldShutdownPending, pOldShutdownRunId,
            bookmarkOwner, mediaSessionOwner, pauseCount, interruptCount, demandSent,
            eRunSeq, eActiveRunId,
            qMainToTts, qMainToMimi, qTtsToMimi, qMimiToMain,
            tActiveRunId, tRunQueue, tRunningRunId, tChunksLeft, tBufAhead, tDemandWait,
            mActiveRunId, mStoppedUpTo, mCurrentChunk,
            mKilledNewerRun, clobberedNewPlayer, staleDemandApplied
          >>

UserStartShutdown ==
  /\ pPhase \in {"generating", "playing", "paused"}
  /\ ~pOldShutdownPending
  /\ pPhase' = "stopping"
  /\ pResumeTo' = "none"
  /\ pPending' = 0
  /\ pScheduled' = 0
  /\ pRebuffering' = FALSE
  /\ pOldShutdownPending' = TRUE
  /\ pOldShutdownRunId' = pRunId
  /\ qMainToTts' = IF eActiveRunId > 0
                   THEN Append(qMainToTts, [type |-> "stop", runId |-> eActiveRunId, buf |-> 0])
                   ELSE qMainToTts
  /\ qMainToMimi' = IF eActiveRunId > 0
                    THEN Append(qMainToMimi, [type |-> "stop", runId |-> eActiveRunId])
                    ELSE qMainToMimi
  /\ eActiveRunId' = 0
  /\ UNCHANGED <<
       pRunId, pGenDone, pFirstAudio,
       ctxState, ctxSuspendPending, ctxResumePending,
       bookmarkOwner, mediaSessionOwner, pauseCount, interruptCount, demandSent,
       eRunSeq,
       qTtsToMimi, qMimiToMain,
       tActiveRunId, tRunQueue, tRunningRunId, tChunksLeft, tBufAhead, tDemandWait,
       mActiveRunId, mStoppedUpTo, mCurrentChunk,
       mKilledNewerRun, clobberedNewPlayer, staleDemandApplied
     >>

ShutdownCompletes ==
  /\ pOldShutdownPending
  /\ pOldShutdownPending' = FALSE
  /\ pOldShutdownRunId' = 0
  /\ IF Fixed
     THEN
       IF pPhase = "stopping" /\ pRunId = pOldShutdownRunId
       THEN
         /\ pPhase' = "stopped"
         /\ bookmarkOwner' = 0
         /\ mediaSessionOwner' = 0
       ELSE
         UNCHANGED <<pPhase, bookmarkOwner, mediaSessionOwner>>
     ELSE
       \* Pre-fix browser-player.mjs:554-558 clears bookmark & mediaSession even after dispose()/restart.
       /\ IF pRunId # pOldShutdownRunId /\ (bookmarkOwner = pRunId \/ mediaSessionOwner = pRunId)
          THEN clobberedNewPlayer' = TRUE
          ELSE UNCHANGED clobberedNewPlayer
       /\ bookmarkOwner' = 0
       /\ mediaSessionOwner' = 0
       /\ pPhase' = IF pPhase = "stopping" THEN "stopped" ELSE pPhase
  /\ IF Fixed THEN UNCHANGED clobberedNewPlayer ELSE TRUE
  /\ UNCHANGED <<
       pResumeTo, pRunId, pGenDone, pRebuffering, pPending, pScheduled, pFirstAudio,
       ctxState, ctxSuspendPending, ctxResumePending, pauseCount, interruptCount, demandSent,
       eRunSeq, eActiveRunId,
       qMainToTts, qMainToMimi, qTtsToMimi, qMimiToMain,
       tActiveRunId, tRunQueue, tRunningRunId, tChunksLeft, tBufAhead, tDemandWait,
       mActiveRunId, mStoppedUpTo, mCurrentChunk,
       mKilledNewerRun, staleDemandApplied
     >>

\* Models main.js calling narrator.dispose() and starting a new BrowserPlayer run.
DisposeAndRestart ==
  /\ eRunSeq < MaxRuns
  /\ pPhase \in {"stopping", "stopped", "finished", "generating", "playing", "paused"}
  /\ LET nextId == eRunSeq + 1
         oldId == eActiveRunId
         sendStop == oldId > 0
     IN
       /\ eRunSeq' = nextId
       /\ eActiveRunId' = nextId
       /\ pPhase' = "generating"
       /\ pResumeTo' = "none"
       /\ pRunId' = nextId
       /\ pGenDone' = FALSE
       /\ pRebuffering' = FALSE
       /\ pPending' = 0
       /\ pScheduled' = 0
       /\ pFirstAudio' = FALSE
       /\ ctxState' = "suspended"
       /\ ctxSuspendPending' = FALSE
       /\ ctxResumePending' = FALSE
       /\ bookmarkOwner' = nextId
       /\ mediaSessionOwner' = nextId
       /\ demandSent' = FALSE
       /\ qMainToTts' =
            IF sendStop
            THEN Append(Append(qMainToTts, [type |-> "stop", runId |-> oldId, buf |-> 0]),
                        [type |-> "start", runId |-> nextId, buf |-> 0])
            ELSE Append(qMainToTts, [type |-> "start", runId |-> nextId, buf |-> 0])
       /\ qMainToMimi' =
            IF sendStop
            THEN Append(qMainToMimi, [type |-> "stop", runId |-> oldId])
            ELSE qMainToMimi
  /\ UNCHANGED <<
       pOldShutdownPending, pOldShutdownRunId, pauseCount, interruptCount,
       qTtsToMimi, qMimiToMain,
       tActiveRunId, tRunQueue, tRunningRunId, tChunksLeft, tBufAhead, tDemandWait,
       mActiveRunId, mStoppedUpTo, mCurrentChunk,
       mKilledNewerRun, clobberedNewPlayer, staleDemandApplied
     >>

\* Models a 200ms backpressure tick sending the actual queued buffer level for the active run.
MainSendDemand ==
  /\ pPhase \in Playable
  /\ eActiveRunId > 0
  /\ (tDemandWait /\ (pScheduled + pPending) < LowWater) \/ (~demandSent /\ (pScheduled + pPending) > 0)
  /\ ~(\E i \in 1..Len(qMainToTts) : qMainToTts[i].type = "demand" /\ qMainToTts[i].runId = eActiveRunId)
  /\ demandSent' = TRUE
  /\ qMainToTts' = Append(qMainToTts, [type |-> "demand", runId |-> eActiveRunId, buf |-> Min(MaxBuf, pScheduled + pPending)])
  /\ UNCHANGED <<
       pPhase, pResumeTo, pRunId, pGenDone, pRebuffering, pPending, pScheduled, pFirstAudio,
       ctxState, ctxSuspendPending, ctxResumePending, pOldShutdownPending, pOldShutdownRunId,
       bookmarkOwner, mediaSessionOwner, pauseCount, interruptCount,
       eRunSeq, eActiveRunId,
       qMainToMimi, qTtsToMimi, qMimiToMain,
       tActiveRunId, tRunQueue, tRunningRunId, tChunksLeft, tBufAhead, tDemandWait,
       mActiveRunId, mStoppedUpTo, mCurrentChunk,
       mKilledNewerRun, clobberedNewPlayer, staleDemandApplied
     >>

\* ---------------------------------------------------------------------------
\* Async Web AudioContext transitions
\* ---------------------------------------------------------------------------

\* suspend() settling during an interruption leaves the context "interrupted": WebKit may still put
\* it back to "running" when the interruption ends (the adversarial choice).
CtxSuspendCompletes ==
  /\ ctxSuspendPending
  /\ ctxState' = IF ctxState = "interrupted" THEN "interrupted" ELSE "suspended"
  /\ ctxSuspendPending' = FALSE
  /\ IF Fixed /\ pPhase \in Playable
     THEN
       IF pGenDone /\ pPending = 0 /\ pScheduled = 0
       THEN
         /\ FinishPlayer
         /\ UNCHANGED <<ctxResumePending, pFirstAudio>>
       ELSE
         /\ ctxResumePending' = TRUE
         /\ UNCHANGED <<pPhase, pResumeTo, pPending, pScheduled, pRebuffering, pFirstAudio,
                        bookmarkOwner, mediaSessionOwner, eActiveRunId>>
     ELSE
       /\ UNCHANGED <<pPhase, pResumeTo, pPending, pScheduled, pRebuffering, pFirstAudio,
                      ctxResumePending, bookmarkOwner, mediaSessionOwner, eActiveRunId>>
  /\ UNCHANGED <<
       pRunId, pGenDone, pOldShutdownPending, pOldShutdownRunId, pauseCount, interruptCount, demandSent,
       eRunSeq,
       qMainToTts, qMainToMimi, qTtsToMimi, qMimiToMain,
       tActiveRunId, tRunQueue, tRunningRunId, tChunksLeft, tBufAhead, tDemandWait,
       mActiveRunId, mStoppedUpTo, mCurrentChunk,
       mKilledNewerRun, clobberedNewPlayer, staleDemandApplied
     >>

\* resume() on an interrupted context settles only once the interruption ends.
CtxResumeCompletes ==
  /\ ctxResumePending
  /\ ctxState # "interrupted"
  /\ ctxState' = "running"
  /\ ctxResumePending' = FALSE
  /\ IF Fixed /\ pPhase = "paused"
     THEN
       \* Re-suspend immediately when a stale resume() settles after pause.
       /\ ctxSuspendPending' = TRUE
       /\ UNCHANGED <<pPhase, pResumeTo, pPending, pScheduled, pRebuffering, pFirstAudio,
                      bookmarkOwner, mediaSessionOwner, eActiveRunId>>
     ELSE IF Fixed /\ pPhase \in Playable /\ pGenDone /\ pPending = 0 /\ pScheduled = 0
     THEN
       /\ FinishPlayer
       /\ UNCHANGED <<ctxSuspendPending, pFirstAudio>>
     ELSE IF pPhase \in Playable /\ pPending > 0
     THEN
       /\ pScheduled' = Min(MaxBuf, pScheduled + pPending)
       /\ pPending' = 0
       /\ pRebuffering' = FALSE
       /\ pFirstAudio' = TRUE
       /\ pPhase' = "playing"
       /\ UNCHANGED <<pResumeTo, ctxSuspendPending, bookmarkOwner, mediaSessionOwner, eActiveRunId>>
     ELSE
       /\ UNCHANGED <<pPhase, pResumeTo, pPending, pScheduled, pRebuffering, pFirstAudio,
                      ctxSuspendPending, bookmarkOwner, mediaSessionOwner, eActiveRunId>>
  /\ UNCHANGED <<
       pRunId, pGenDone, pOldShutdownPending, pOldShutdownRunId, pauseCount, interruptCount, demandSent,
       eRunSeq,
       qMainToTts, qMainToMimi, qTtsToMimi, qMimiToMain,
       tActiveRunId, tRunQueue, tRunningRunId, tChunksLeft, tBufAhead, tDemandWait,
       mActiveRunId, mStoppedUpTo, mCurrentChunk,
       mKilledNewerRun, clobberedNewPlayer, staleDemandApplied
     >>

\* WebKit audio-session interruption (phone call, Siri) of a running context. onstatechange sees
\* "interrupted" while playable and pauses; the fix also stops the tick and calls suspend().
CtxInterruptBegin ==
  /\ interruptCount < MaxInterrupts
  /\ ctxState = "running"
  /\ interruptCount' = interruptCount + 1
  /\ ctxState' = "interrupted"
  /\ IF pPhase \in Playable
     THEN
       /\ pPhase' = "paused"
       /\ pResumeTo' = pPhase
       /\ ctxSuspendPending' = (SuspendOnInterruption \/ ctxSuspendPending)
     ELSE
       UNCHANGED <<pPhase, pResumeTo, ctxSuspendPending>>
  /\ UNCHANGED <<
       pRunId, pGenDone, pRebuffering, pPending, pScheduled, pFirstAudio,
       ctxResumePending, pOldShutdownPending, pOldShutdownRunId,
       bookmarkOwner, mediaSessionOwner, pauseCount, demandSent,
       eRunSeq, eActiveRunId,
       qMainToTts, qMainToMimi, qTtsToMimi, qMimiToMain,
       tActiveRunId, tRunQueue, tRunningRunId, tChunksLeft, tBufAhead, tDemandWait,
       mActiveRunId, mStoppedUpTo, mCurrentChunk,
       mKilledNewerRun, clobberedNewPlayer, staleDemandApplied
     >>

\* The interruption ends and WebKit puts the context back to "running" on its own, even if suspend()
\* settled meanwhile. The fixed onstatechange re-suspends a paused player with no suspend() pending.
CtxInterruptEnd ==
  /\ ctxState = "interrupted"
  /\ ctxState' = "running"
  /\ IF ResuspendWhenRunningWhilePaused /\ pPhase = "paused" /\ ~ctxSuspendPending
     THEN ctxSuspendPending' = TRUE
     ELSE UNCHANGED ctxSuspendPending
  /\ UNCHANGED <<
       pPhase, pResumeTo, pRunId, pGenDone, pRebuffering, pPending, pScheduled, pFirstAudio,
       ctxResumePending, pOldShutdownPending, pOldShutdownRunId,
       bookmarkOwner, mediaSessionOwner, pauseCount, demandSent, interruptCount,
       eRunSeq, eActiveRunId,
       qMainToTts, qMainToMimi, qTtsToMimi, qMimiToMain,
       tActiveRunId, tRunQueue, tRunningRunId, tChunksLeft, tBufAhead, tDemandWait,
       mActiveRunId, mStoppedUpTo, mCurrentChunk,
       mKilledNewerRun, clobberedNewPlayer, staleDemandApplied
     >>

AudioNodeEnds ==
  /\ pScheduled > 0
  /\ ctxState = "running"
  /\ pPhase \in {"generating", "playing", "paused"}
  /\ IF pScheduled - 1 = 0 /\ pPending = 0
     THEN
       /\ pScheduled' = 0
       /\ IF pGenDone
          THEN
            /\ pPhase' = "finished"
            /\ pResumeTo' = "none"
            /\ pRebuffering' = FALSE
            /\ bookmarkOwner' = IF bookmarkOwner = pRunId THEN 0 ELSE bookmarkOwner
            /\ mediaSessionOwner' = IF mediaSessionOwner = pRunId THEN 0 ELSE mediaSessionOwner
            /\ eActiveRunId' = IF eActiveRunId = pRunId THEN 0 ELSE eActiveRunId
            /\ UNCHANGED <<pFirstAudio, pPending>>
          ELSE IF pPhase = "playing"
          THEN
            /\ pRebuffering' = TRUE
            /\ UNCHANGED <<pPhase, pResumeTo, pFirstAudio, pPending, bookmarkOwner, mediaSessionOwner, eActiveRunId>>
          ELSE
            /\ UNCHANGED <<pPhase, pResumeTo, pFirstAudio, pPending, pRebuffering, bookmarkOwner, mediaSessionOwner, eActiveRunId>>
     ELSE IF pPhase \in Playable /\ pPending > 0 /\ ~ctxSuspendPending /\ ~ctxResumePending
     THEN
       /\ pScheduled' = Min(MaxBuf, (pScheduled - 1) + pPending)
       /\ pPending' = 0
       /\ pRebuffering' = FALSE
       /\ pFirstAudio' = TRUE
       /\ pPhase' = "playing"
       /\ UNCHANGED <<pResumeTo, bookmarkOwner, mediaSessionOwner, eActiveRunId>>
     ELSE
       /\ pScheduled' = pScheduled - 1
       /\ UNCHANGED <<pPhase, pResumeTo, pFirstAudio, pPending, pRebuffering, bookmarkOwner, mediaSessionOwner, eActiveRunId>>
  /\ UNCHANGED <<
       pRunId, pGenDone, ctxState, ctxSuspendPending, ctxResumePending,
       pOldShutdownPending, pOldShutdownRunId, pauseCount, interruptCount, demandSent,
       eRunSeq,
       qMainToTts, qMainToMimi, qTtsToMimi, qMimiToMain,
       tActiveRunId, tRunQueue, tRunningRunId, tChunksLeft, tBufAhead, tDemandWait,
       mActiveRunId, mStoppedUpTo, mCurrentChunk,
       mKilledNewerRun, clobberedNewPlayer, staleDemandApplied
     >>

\* ---------------------------------------------------------------------------
\* TTS worker actions
\* ---------------------------------------------------------------------------

TtsRecvMain ==
  /\ qMainToTts # <<>>
  /\ LET msg == Head(qMainToTts)
     IN
       /\ qMainToTts' = Tail(qMainToTts)
       /\ IF msg.type = "start"
          THEN
            /\ tActiveRunId' = msg.runId
            /\ tBufAhead' = 0
            /\ tDemandWait' = FALSE
            /\ tRunQueue' = Append(tRunQueue, msg.runId)
            /\ UNCHANGED staleDemandApplied
          ELSE IF msg.type = "stop"
          THEN
            /\ IF tActiveRunId = msg.runId
               THEN
                 /\ tActiveRunId' = 0
                 /\ tBufAhead' = 0
                 /\ tDemandWait' = FALSE
               ELSE UNCHANGED <<tActiveRunId, tBufAhead, tDemandWait>>
            /\ UNCHANGED <<tRunQueue, staleDemandApplied>>
          ELSE \* demand
            /\ IF Fixed
               THEN
                 /\ IF msg.runId = tActiveRunId
                    THEN
                      /\ tBufAhead' = msg.buf
                      /\ tDemandWait' = IF msg.buf < LowWater THEN FALSE ELSE tDemandWait
                    ELSE UNCHANGED <<tBufAhead, tDemandWait>>
                 /\ UNCHANGED staleDemandApplied
               ELSE
                 \* Pre-fix tts-worker.mjs:648-652 ignores msg.runId on demand messages.
                 /\ tBufAhead' = msg.buf
                 /\ tDemandWait' = IF msg.buf < LowWater THEN FALSE ELSE tDemandWait
                 /\ staleDemandApplied' = (staleDemandApplied \/ (tActiveRunId > 0 /\ msg.runId # tActiveRunId))
            /\ UNCHANGED <<tActiveRunId, tRunQueue>>
  /\ UNCHANGED <<
       pPhase, pResumeTo, pRunId, pGenDone, pRebuffering, pPending, pScheduled, pFirstAudio,
       ctxState, ctxSuspendPending, ctxResumePending, pOldShutdownPending, pOldShutdownRunId,
       bookmarkOwner, mediaSessionOwner, pauseCount, interruptCount, demandSent,
       eRunSeq, eActiveRunId,
       qMainToMimi, qTtsToMimi, qMimiToMain,
       tRunningRunId, tChunksLeft,
       mActiveRunId, mStoppedUpTo, mCurrentChunk,
       mKilledNewerRun, clobberedNewPlayer
     >>

TtsStartQueuedRun ==
  /\ tRunningRunId = 0
  /\ tRunQueue # <<>>
  /\ LET rid == Head(tRunQueue)
     IN
       /\ tRunQueue' = Tail(tRunQueue)
       /\ IF rid = tActiveRunId
          THEN
            /\ tRunningRunId' = rid
            /\ tChunksLeft' = MaxChunks
            /\ qTtsToMimi' = Append(qTtsToMimi, [type |-> "run-begin", runId |-> rid])
          ELSE
            /\ UNCHANGED <<tRunningRunId, tChunksLeft, qTtsToMimi>>
  /\ UNCHANGED <<
       pPhase, pResumeTo, pRunId, pGenDone, pRebuffering, pPending, pScheduled, pFirstAudio,
       ctxState, ctxSuspendPending, ctxResumePending, pOldShutdownPending, pOldShutdownRunId,
       bookmarkOwner, mediaSessionOwner, pauseCount, interruptCount, demandSent,
       eRunSeq, eActiveRunId,
       qMainToTts, qMainToMimi, qMimiToMain,
       tActiveRunId, tBufAhead, tDemandWait,
       mActiveRunId, mStoppedUpTo, mCurrentChunk,
       mKilledNewerRun, clobberedNewPlayer, staleDemandApplied
     >>

TtsStepRun ==
  /\ tRunningRunId > 0
  /\ IF tRunningRunId # tActiveRunId
     THEN
       /\ tRunningRunId' = 0
       /\ tChunksLeft' = 0
       /\ tDemandWait' = FALSE
       /\ UNCHANGED <<tBufAhead, qTtsToMimi>>
     ELSE IF tChunksLeft > 0
     THEN
       IF tBufAhead >= HighWater
       THEN
         /\ tDemandWait' = TRUE
         /\ UNCHANGED <<tRunningRunId, tChunksLeft, tBufAhead, qTtsToMimi>>
       ELSE
         /\ tDemandWait' = FALSE
         /\ tChunksLeft' = tChunksLeft - 1
         /\ tBufAhead' = Min(MaxBuf, tBufAhead + 1)
         /\ qTtsToMimi' = Append(qTtsToMimi, [type |-> "audio-batch", runId |-> tRunningRunId])
         /\ UNCHANGED tRunningRunId
     ELSE
       /\ qTtsToMimi' = Append(qTtsToMimi, [type |-> "run-end", runId |-> tRunningRunId])
       /\ tRunningRunId' = 0
       /\ tDemandWait' = FALSE
       /\ UNCHANGED <<tChunksLeft, tBufAhead>>
  /\ UNCHANGED <<
       pPhase, pResumeTo, pRunId, pGenDone, pRebuffering, pPending, pScheduled, pFirstAudio,
       ctxState, ctxSuspendPending, ctxResumePending, pOldShutdownPending, pOldShutdownRunId,
       bookmarkOwner, mediaSessionOwner, pauseCount, interruptCount, demandSent,
       eRunSeq, eActiveRunId,
       qMainToTts, qMainToMimi, qMimiToMain,
       tActiveRunId, tRunQueue,
       mActiveRunId, mStoppedUpTo, mCurrentChunk,
       mKilledNewerRun, clobberedNewPlayer, staleDemandApplied
     >>

\* ---------------------------------------------------------------------------
\* Mimi worker actions
\* ---------------------------------------------------------------------------

MimiRecvStop ==
  /\ qMainToMimi # <<>>
  /\ LET msg == Head(qMainToMimi)
         newStop == Max(mStoppedUpTo, msg.runId)
     IN
       /\ qMainToMimi' = Tail(qMainToMimi)
       /\ mStoppedUpTo' = newStop
       /\ IF Fixed
          THEN
            /\ IF mActiveRunId <= newStop
               THEN
                 /\ mActiveRunId' = 0
                 /\ mCurrentChunk' = FALSE
               ELSE
                 UNCHANGED <<mActiveRunId, mCurrentChunk>>
            /\ UNCHANGED mKilledNewerRun
          ELSE
            \* Pre-fix mimi-worker.mjs:319-323 unconditionally zeroes activeRunId even for stale stop(r).
            /\ mKilledNewerRun' = (mKilledNewerRun \/ (mActiveRunId > newStop))
            /\ mActiveRunId' = 0
            /\ mCurrentChunk' = FALSE
  /\ UNCHANGED <<
       pPhase, pResumeTo, pRunId, pGenDone, pRebuffering, pPending, pScheduled, pFirstAudio,
       ctxState, ctxSuspendPending, ctxResumePending, pOldShutdownPending, pOldShutdownRunId,
       bookmarkOwner, mediaSessionOwner, pauseCount, interruptCount, demandSent,
       eRunSeq, eActiveRunId,
       qMainToTts, qTtsToMimi, qMimiToMain,
       tActiveRunId, tRunQueue, tRunningRunId, tChunksLeft, tBufAhead, tDemandWait,
       clobberedNewPlayer, staleDemandApplied
     >>

MimiRecvPort ==
  /\ qTtsToMimi # <<>>
  /\ LET msg == Head(qTtsToMimi)
     IN
       /\ qTtsToMimi' = Tail(qTtsToMimi)
       /\ IF msg.type = "run-begin"
          THEN
            IF msg.runId <= mStoppedUpTo
            THEN UNCHANGED <<mActiveRunId, mCurrentChunk, qMimiToMain>>
            ELSE
              /\ mActiveRunId' = msg.runId
              /\ mCurrentChunk' = TRUE
              /\ UNCHANGED qMimiToMain
          ELSE IF msg.runId <= mStoppedUpTo \/ msg.runId # mActiveRunId
          THEN UNCHANGED <<mActiveRunId, mCurrentChunk, qMimiToMain>>
          ELSE IF msg.type = "audio-batch"
          THEN
            /\ qMimiToMain' = Append(qMimiToMain, [type |-> "audio", runId |-> msg.runId])
            /\ UNCHANGED <<mActiveRunId, mCurrentChunk>>
          ELSE \* run-end
            /\ mActiveRunId' = 0
            /\ mCurrentChunk' = FALSE
            /\ qMimiToMain' = Append(qMimiToMain, [type |-> "done", runId |-> msg.runId])
  /\ UNCHANGED <<
       pPhase, pResumeTo, pRunId, pGenDone, pRebuffering, pPending, pScheduled, pFirstAudio,
       ctxState, ctxSuspendPending, ctxResumePending, pOldShutdownPending, pOldShutdownRunId,
       bookmarkOwner, mediaSessionOwner, pauseCount, interruptCount, demandSent,
       eRunSeq, eActiveRunId,
       qMainToTts, qMainToMimi,
       tActiveRunId, tRunQueue, tRunningRunId, tChunksLeft, tBufAhead, tDemandWait,
       mStoppedUpTo, mKilledNewerRun, clobberedNewPlayer, staleDemandApplied
     >>

\* ---------------------------------------------------------------------------
\* Main thread receiving messages from Mimi worker
\* ---------------------------------------------------------------------------

MainRecvMimi ==
  /\ qMimiToMain # <<>>
  /\ LET msg == Head(qMimiToMain)
     IN
       /\ qMimiToMain' = Tail(qMimiToMain)
       /\ IF msg.runId # eActiveRunId \/ pPhase \notin {"generating", "playing", "paused"}
          THEN
            UNCHANGED <<
              pPhase, pResumeTo, pGenDone, pRebuffering, pPending, pScheduled, pFirstAudio,
              ctxResumePending, bookmarkOwner, mediaSessionOwner, eActiveRunId
            >>
          ELSE IF msg.type = "audio"
          THEN
            LET newPending == Min(MaxBuf, pPending + 1)
            IN
              /\ IF pPhase = "generating"
                 THEN
                   IF Fixed /\ ctxSuspendPending
                   THEN
                     /\ pPending' = newPending
                     /\ UNCHANGED <<pPhase, pScheduled, pRebuffering, pFirstAudio, ctxResumePending>>
                   ELSE IF ctxState = "running"
                   THEN
                     /\ pScheduled' = Min(MaxBuf, pScheduled + newPending)
                     /\ pPending' = 0
                     /\ pRebuffering' = FALSE
                     /\ pFirstAudio' = TRUE
                     /\ pPhase' = "playing"
                     /\ UNCHANGED ctxResumePending
                   ELSE
                     /\ pPending' = newPending
                     /\ ctxResumePending' = TRUE
                     /\ UNCHANGED <<pPhase, pScheduled, pRebuffering, pFirstAudio>>
                 ELSE IF pPhase = "playing" /\ ~ctxSuspendPending /\ ~ctxResumePending /\ ctxState = "running"
                 THEN
                   /\ pScheduled' = Min(MaxBuf, pScheduled + newPending)
                   /\ pPending' = 0
                   /\ pRebuffering' = FALSE
                   /\ pFirstAudio' = TRUE
                   /\ UNCHANGED <<pPhase, ctxResumePending>>
                 ELSE
                   /\ pPending' = newPending
                   /\ UNCHANGED <<pPhase, pScheduled, pRebuffering, pFirstAudio, ctxResumePending>>
              /\ UNCHANGED <<pResumeTo, pGenDone, bookmarkOwner, mediaSessionOwner, eActiveRunId>>
          ELSE \* done
            /\ pGenDone' = TRUE
            /\ IF pPhase \in Playable /\ pPending = 0 /\ pScheduled = 0
               THEN
                 /\ pPhase' = "finished"
                 /\ pResumeTo' = "none"
                 /\ pRebuffering' = FALSE
                 /\ bookmarkOwner' = IF bookmarkOwner = pRunId THEN 0 ELSE bookmarkOwner
                 /\ mediaSessionOwner' = IF mediaSessionOwner = pRunId THEN 0 ELSE mediaSessionOwner
                 /\ eActiveRunId' = IF eActiveRunId = pRunId THEN 0 ELSE eActiveRunId
                 /\ UNCHANGED <<pPending, pScheduled, pFirstAudio, ctxResumePending>>
               ELSE IF pPhase \in Playable /\ pPending > 0 /\ ~ctxSuspendPending /\ ~ctxResumePending /\ ctxState = "running"
               THEN
                 /\ pScheduled' = Min(MaxBuf, pScheduled + pPending)
                 /\ pPending' = 0
                 /\ pRebuffering' = FALSE
                 /\ pFirstAudio' = TRUE
                 /\ pPhase' = "playing"
                 /\ UNCHANGED <<pResumeTo, ctxResumePending, bookmarkOwner, mediaSessionOwner, eActiveRunId>>
               ELSE
                 UNCHANGED <<pPhase, pResumeTo, pRebuffering, pPending, pScheduled, pFirstAudio,
                              ctxResumePending, bookmarkOwner, mediaSessionOwner, eActiveRunId>>
  /\ UNCHANGED <<
       pRunId, ctxState, ctxSuspendPending, pOldShutdownPending, pOldShutdownRunId,
       pauseCount, interruptCount, demandSent, eRunSeq,
       qMainToTts, qMainToMimi, qTtsToMimi,
       tActiveRunId, tRunQueue, tRunningRunId, tChunksLeft, tBufAhead, tDemandWait,
       mActiveRunId, mStoppedUpTo, mCurrentChunk,
       mKilledNewerRun, clobberedNewPlayer, staleDemandApplied
     >>

Next ==
  \/ UserPause
  \/ UserResume
  \/ UserStartShutdown
  \/ ShutdownCompletes
  \/ DisposeAndRestart
  \/ MainSendDemand
  \/ CtxSuspendCompletes
  \/ CtxResumeCompletes
  \/ CtxInterruptBegin
  \/ CtxInterruptEnd
  \/ AudioNodeEnds
  \/ TtsRecvMain
  \/ TtsStartQueuedRun
  \/ TtsStepRun
  \/ MimiRecvStop
  \/ MimiRecvPort
  \/ MainRecvMimi

\* System fairness (user actions are NOT forced). Interruptions are not forced to begin, but each
\* one ends: a resume() issued during an interruption cannot settle before the interruption ends.
Fairness ==
  /\ WF_vars(ShutdownCompletes)
  /\ WF_vars(CtxSuspendCompletes)
  /\ WF_vars(CtxResumeCompletes)
  /\ WF_vars(CtxInterruptEnd)
  /\ WF_vars(AudioNodeEnds)
  /\ WF_vars(TtsRecvMain)
  /\ WF_vars(TtsStartQueuedRun)
  /\ WF_vars(TtsStepRun)
  /\ WF_vars(MimiRecvStop)
  /\ WF_vars(MimiRecvPort)
  /\ WF_vars(MainRecvMimi)
  /\ WF_vars(MainSendDemand)

Spec == Init /\ [][Next]_vars /\ Fairness

\* ---------------------------------------------------------------------------
\* Safety invariants (stated in plain English in docs/tla-invariants.md)
\* ---------------------------------------------------------------------------

NoStaleStopKillsNewerRun == ~mKilledNewerRun

NoStuckPlayingAfterDone ==
  ~(pPhase = "playing" /\ pGenDone /\ pPending = 0 /\ pScheduled = 0 /\ ~ctxResumePending /\ ~ctxSuspendPending)

\* A paused player may sit on an "interrupted" context while the interruption lasts; once it ends and
\* pending suspend()/resume() calls settle, the context must be suspended.
AudioContextMatchesPlaybackState ==
  /\ ((pPhase = "playing" /\ pScheduled > 0 /\ ~ctxResumePending /\ ~ctxSuspendPending) => ctxState = "running")
  /\ ((pPhase = "paused"  /\ pScheduled > 0 /\ ~ctxSuspendPending /\ ~ctxResumePending) => ctxState \in {"suspended", "interrupted"})

DisposedShutdownDoesNotClobberNewPlayer == ~clobberedNewPlayer

NoStaleDemandClobber == ~staleDemandApplied

\* ---------------------------------------------------------------------------
\* Temporal liveness property (checked on Fixed = TRUE)
\* ---------------------------------------------------------------------------

ActiveRunSettles ==
  [](eActiveRunId > 0 => <>(pPhase \in {"finished", "stopped", "paused", "disposed"}))

=============================================================================
