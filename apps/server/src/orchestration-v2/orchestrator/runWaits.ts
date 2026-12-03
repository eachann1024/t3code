import { runRanAfter } from "@t3tools/shared/orchestrationV2ThreadError";
import {
  type OrchestrationV2Run,
  type OrchestrationV2ThreadProjection,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import type * as WorktreeSetupTracker from "../../project/WorktreeSetupTracker.ts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { isActiveRun } from "../CommandPolicy.ts";
import type * as EffectOutbox from "../EffectOutbox.ts";
import { type ProjectionStoreV2 } from "../ProjectionStore.ts";
import { type ProviderSessionManagerV2 } from "../ProviderSessionManager.ts";
import { latestStartedRun } from "./runState.ts";

export function makeRunWaits({
  effectOutbox,
  projectionStore,
  providerSessions,
  worktreeSetupTracker,
}: {
  readonly effectOutbox: EffectOutbox.EffectOutboxV2["Service"];
  readonly projectionStore: ProjectionStoreV2["Service"];
  readonly providerSessions: ProviderSessionManagerV2["Service"];
  readonly worktreeSetupTracker: WorktreeSetupTracker.WorktreeSetupTracker["Service"];
}) {
  // Detaching kills background work running inside the provider process.
  // Probe even with an empty roster: Claude's native subagents never reach
  // pendingBackgroundTasks. Sessions shared across threads probe per thread.
  const sessionHasBackgroundWork = Effect.fn("Orchestrator.sessionHasBackgroundWork")(function* (
    detaching: OrchestrationV2ThreadProjection["providerSessions"][number],
    providerThreads: OrchestrationV2ThreadProjection["providerThreads"],
  ) {
    const session = yield* providerSessions
      .get(detaching.id)
      .pipe(Effect.orElseSucceed(() => Option.none()));
    if (Option.isNone(session)) return false;
    const runtime = session.value;
    const probes =
      !detaching.capabilities.sessions.supportsMultipleProviderThreadsPerSession &&
      runtime.hasPendingBackgroundWork !== undefined
        ? [runtime.hasPendingBackgroundWork]
        : providerThreads.flatMap((providerThread) =>
            providerThread.providerSessionId === detaching.id &&
            runtime.hasPendingBackgroundWorkForThread !== undefined
              ? [runtime.hasPendingBackgroundWorkForThread(providerThread)]
              : [],
          );
    for (const probe of probes) {
      // A failed probe cannot confirm that the work ended.
      if (yield* probe.pipe(Effect.catchCause(() => Effect.succeed(true)))) return true;
    }
    return false;
  });

  // A steer still pending after its run ended was never read: the provider marks one it read
  // completed, and one Stop dropped cancelled. It runs next, in its place among waiting messages.
  // A run completes before its turn-end checkpoint capture. Steers and queued turns advance when
  // the capture commits and repeats the update, after the deliveries ahead of it on the lane.
  const awaitsCheckpointCapture = (run: OrchestrationV2Run) =>
    run.status !== "completed" || run.checkpointId !== null
      ? Effect.succeed(false)
      : effectOutbox.get(`effect:checkpoint.capture:${run.id}`).pipe(
          Effect.map(
            Option.exists((effect) => effect.status === "pending" || effect.status === "running"),
          ),
          Effect.orElseSucceed(() => false),
        );

  const awaitLatestRunCapture = Effect.fn("Orchestrator.awaitLatestRunCapture")(
    function* (threadId: ThreadId) {
      const { runs } = yield* projectionStore.getThreadRecords(threadId, ["runs"]);
      const latest = latestStartedRun(runs);
      if (latest === undefined || !(yield* awaitsCheckpointCapture(latest))) return;
      yield* effectOutbox.awaitSettled(`effect:checkpoint.capture:${latest.id}`);
    },
    (effect) => Effect.ignore(effect),
  );

  // A launch without a message prepares its worktree with no run to queue behind. A message
  // waits for it, outside the thread lock the bind needs, rather than start in the checkout.
  const awaitLaunchWorktree = Effect.fn("Orchestrator.awaitLaunchWorktree")(
    function* (threadId: ThreadId) {
      if (!(yield* worktreeSetupTracker.workspaceIsHeld(threadId))) return;
      const { thread, runs } = yield* projectionStore.getThreadRecords(threadId, ["runs"]);
      if (thread.worktreePath !== null || runs.some(isActiveRun)) return;
      yield* worktreeSetupTracker.awaitWorkspaceRelease(threadId);
    },
    (effect) => Effect.ignore(effect),
  );

  const awaitsRestartContinuation = (run: OrchestrationV2Run) =>
    effectOutbox
      .get(`effect:restart-continuation:${run.id}`)
      .pipe(
        Effect.map(
          Option.exists((effect) => effect.status === "pending" || effect.status === "running"),
        ),
      );

  const childAwaitsRestartContinuation = (
    runs: ReadonlyArray<OrchestrationV2Run>,
    resultRun: OrchestrationV2Run,
    settledContinuationOf?: RunId,
  ) =>
    Effect.forEach(
      runs.filter(
        (run) =>
          run.id !== settledContinuationOf &&
          (run.id === resultRun.id || runRanAfter(run, resultRun)),
      ),
      awaitsRestartContinuation,
    ).pipe(Effect.map((pending) => pending.includes(true)));

  return {
    awaitLatestRunCapture,
    awaitLaunchWorktree,
    awaitsCheckpointCapture,
    awaitsRestartContinuation,
    childAwaitsRestartContinuation,
    sessionHasBackgroundWork,
  };
}
