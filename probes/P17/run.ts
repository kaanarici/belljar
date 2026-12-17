// P17 unified probe runner.
// Creates one scratch dir (mktemp), runs replay + subscriber suites, evaluates all P17 thresholds,
// prints structured JSON, and removes the scratch dir cleanly before exit.

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { loadavg, tmpdir } from "node:os";
import { join } from "node:path";
import { r2 } from "../../bench/arch-suite/src/metrics.ts";
import { runReplaySuite } from "./replay.ts";
import { runSubscriberSuite } from "./subscriber.ts";

const outArgIdx = process.argv.indexOf("--out");
const outPath = outArgIdx >= 0 ? process.argv[outArgIdx + 1] : undefined;

const scratchDir = mkdtempSync(join(tmpdir(), "p17-probe-"));
const loadBefore = loadavg().map((n) => r2(n));
const tStart = performance.now();

try {
  const replay = await runReplaySuite(scratchDir);
  const subscriber = await runSubscriberSuite(scratchDir);
  const loadAfter = loadavg().map((n) => r2(n));
  const totalWallSec = r2((performance.now() - tStart) / 1000);

  const checkArm = (arm: "cursor-delta" | "snapshot-cursor") => {
    const r = replay.arms[arm];
    const s = subscriber.controlPlaneRestart10k[arm];
    const w = subscriber.webhooks;
    const b = subscriber.benchmarksLocal;

    const zeroModelOnRepeat =
      r.strictReplay.ok &&
      r.strictReplay.modelCalls === 0 &&
      r.strictReplay.effectsObserved === 20 &&
      r.strictReplay.effectsLost === 0 &&
      r.strictReplay.effectsDuplicated === 0 &&
      r.cachedRepeat.ok &&
      r.cachedRepeat.modelCalls === 0 &&
      r.cachedRepeat.cacheHits === 20 &&
      r.cachedRepeat.effectsObserved === 20 &&
      r.cachedRepeat.secretCanaryMatchesInCache === 0 &&
      r.compile.execExitCode === 0 &&
      r.compile.execEffectsObserved === 20 &&
      r.compile.execModelCalls === 0 &&
      r.compile.secretCanaryMatchesInScript === 0 &&
      replay.guards.refusedWithoutFreshAuth &&
      replay.guards.refusedUnresolvedPendingEffect;

    const changedLabelStopsAtFirstStep =
      r.mutatedLabelStop.strictStoppedAtStep === 6 &&
      r.mutatedLabelStop.strictReason === "label_changed" &&
      r.mutatedLabelStop.strictHasCdpUrl &&
      r.mutatedLabelStop.strictEffectsObserved === 5 &&
      r.mutatedLabelStop.strictPostDriftWrites === 0 &&
      r.mutatedLabelStop.cacheMissStep === 6 &&
      r.mutatedLabelStop.cacheMissReason === "label_changed" &&
      r.mutatedLabelStop.cacheEffectsObserved === 5 &&
      r.mutatedLabelStop.compiledExitCode === 1 &&
      r.mutatedLabelStop.compiledDriftStep === 6 &&
      r.mutatedLabelStop.compiledEffectsObserved === 5;

    const zeroMissedCommitted =
      s.deliveredEvents === 10_000 &&
      s.missedEvents === 0 &&
      s.duplicates === 0 &&
      s.gaps === 0 &&
      s.digestMatchesCanonical &&
      s.survivingWorkerPids.length === 0 &&
      subscriber.zeroSecondHistoryRebuild.showMatchesAfterDelete &&
      subscriber.zeroSecondHistoryRebuild.eventsShaMatchesAfterDelete &&
      (arm === "cursor-delta"
        ? subscriber.gapDetection.cursorDeltaStoppedAtSeq === 500 && subscriber.gapDetection.cursorDeltaCode === "journal_gap"
        : subscriber.gapDetection.snapshotCursorStreamStoppedAtSeq === 500 &&
          subscriber.gapDetection.snapshotCursorStreamCode === "journal_gap");

    const hmac2of2 =
      w.nodeVerifierTotal > 0 &&
      w.nodeVerifierPassed === w.nodeVerifierTotal &&
      w.pythonVerifierTotal > 0 &&
      w.pythonVerifierPassed === w.pythonVerifierTotal &&
      w.tamperedBodyRejectedByBoth;

    const retryIdIdentical =
      w.unicodeEventsDelivered === 4 &&
      w.total503Retries >= 8 &&
      w.midRetrySigkillRestarted &&
      w.identicalEventIdAcrossAllRetries &&
      w.identicalRawBodyAcrossAllRetries &&
      w.deadLetterRecorded &&
      w.deadLetterEventIdStable &&
      w.deadLetterReplaySucceeded;

    const showLocalMs = arm === "cursor-delta" ? b.show.cursorDelta.p50Ms : b.show.snapshotClosedTail0.p50Ms;
    const showLocalMaxMs = arm === "cursor-delta" ? b.show.cursorDelta.maxMs : b.show.snapshotActiveTail1000.maxMs;
    const showUnder300Ms = b.show.allViewsByteEqual && showLocalMs <= 300 && showLocalMaxMs <= 300;

    const compile10kMs = arm === "cursor-delta" ? b.compile10k.cursorDelta.p50Ms : b.compile10k.snapshotClosed.p50Ms;
    const compileUnder2s = r.compile.compileMs <= 2000 && compile10kMs <= 2000;

    const exportLocalMs =
      arm === "cursor-delta" ? b.export10MinNonVideo.cursorDelta.p50Ms : b.export10MinNonVideo.snapshotCursor.p50Ms;
    const exportUnder5s = exportLocalMs <= 5000 && b.export10MinNonVideo.offlineVerify.ok;

    const remote40 = subscriber.httpObjectStoreProbe.simulated40msRtt;
    const remoteShowPass =
      arm === "cursor-delta"
        ? remote40.cursorDelta.showMs <= 300
        : remote40.snapshotCursor.showClosedMs <= 300 && remote40.snapshotCursor.showTail250Ms <= 300;
    const remoteExportPass =
      arm === "cursor-delta" ? remote40.cursorDelta.exportMs <= 5000 : remote40.snapshotCursor.exportMs <= 5000;

    const passLocal =
      zeroModelOnRepeat &&
      changedLabelStopsAtFirstStep &&
      zeroMissedCommitted &&
      hmac2of2 &&
      retryIdIdentical &&
      showUnder300Ms &&
      compileUnder2s &&
      exportUnder5s;

    return {
      verdictLocal: passLocal ? "PASS" : "FAIL",
      verdictRemote40msRtt: passLocal && remoteShowPass && remoteExportPass ? "PASS" : "FAIL",
      checks: {
        zeroModelOnRepeat,
        changedLabelStopsAtFirstStep,
        zeroMissedCommitted,
        hmac2of2,
        retryIdIdentical,
        showUnder300Ms,
        compileUnder2s,
        exportUnder5s,
        remoteShowPass,
        remoteExportPass,
      },
    };
  };

  const result = {
    timestampIso: new Date().toISOString(),
    bunVersion: Bun.version,
    totalWallSec,
    loadBefore,
    loadAfter,
    verdicts: {
      "cursor-delta": checkArm("cursor-delta"),
      "snapshot-cursor": checkArm("snapshot-cursor"),
      negativeControls: {
        uncheckedReplayCaughtByOracle: replay.negativeControlUncheckedReplay.oracleDetectedFailure,
        tamperedHmacRejectedBy2of2: subscriber.webhooks.tamperedBodyRejectedByBoth,
        gapStopsBothArms:
          subscriber.gapDetection.cursorDeltaStoppedAtSeq === 500 &&
          subscriber.gapDetection.snapshotCursorStreamStoppedAtSeq === 500,
        snapshotShowSkipsHistoricalGapBehindLaterSnapshot:
          subscriber.gapDetection.snapshotShowSkippedHistoricalGapBehindLaterSnapshot,
      },
    },
    replay,
    subscriber,
  };

  const json = JSON.stringify(result, null, 2);
  if (outPath) writeFileSync(outPath, json, "utf8");
  console.log(json);

  const anyFail =
    result.verdicts["cursor-delta"].verdictLocal !== "PASS" ||
    result.verdicts["snapshot-cursor"].verdictLocal !== "PASS" ||
    replay.survivingChromePids.length > 0;
  if (anyFail) process.exitCode = 1;
} finally {
  rmSync(scratchDir, { recursive: true, force: true });
}
