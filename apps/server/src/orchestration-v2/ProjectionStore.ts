import type { ProjectionStoreV2Shape } from "./projection/ProjectionApi.ts";
import { makeThreadFind } from "./ThreadFind.ts";
import { makeProjectionSql } from "./projection/ProjectionSql.ts";
import { makeProjectionRecovery } from "./projection/ProjectionRecovery.ts";
import { makeProjectionAttachments } from "./projection/ProjectionAttachments.ts";
import { makeProjectionShell } from "./projection/ProjectionShell.ts";
import { makeProjectionThreadReads } from "./projection/ProjectionThreadReads.ts";
import { makeProjectionRecords } from "./projection/ProjectionRecords.ts";
import { makeProjectionTimeline } from "./projection/ProjectionTimeline.ts";
import { makeProjectionCheckpoints } from "./projection/ProjectionCheckpoints.ts";
import { makeProjectionDelegation } from "./projection/ProjectionDelegation.ts";
import { makeProjectionEvents } from "./projection/ProjectionEvents.ts";
import * as Context from "effect/Context";
import * as SqlClient from "effect/sql/SqlClient";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Layer from "effect/Layer";

export {
  ProjectionStoreApplyEventError,
  ProjectionStoreSetupError,
  ProjectionStoreThreadNotFoundError,
  ProjectionStoreReadError,
  ProjectionStoreV2Error,
  type ProjectionRecoveryKind,
  type ProjectionLimitRecoveryCandidate,
  type ProjectionThreadPullRequests,
  type ProjectionSettlementCandidate,
  type ProjectionCheckpointContext,
  type ProjectionCheckpointCaptureContext,
  type ProjectionCheckpointRollbackContext,
  type ProjectionProviderControlContext,
  type ProjectionProviderControlTarget,
  type ProjectionRuntimeRecoveryState,
  type ProjectionPendingUserInputs,
  type ProjectionThreadProviderContext,
  type ProjectionRuntimeResponseContext,
  type ProjectionRecordFilter,
  type ProjectionRecordField,
  type ProjectionRecords,
  type ProjectionTimelinePageOptions,
  type ProjectionTimelinePage,
  type ShellSnapshotOptions,
  type ActiveShellIndexEntry,
  type ActiveThreadListEntry,
  type OlderSettledThreadsQuery,
  type OlderSettledThreadsListing,
  type ProjectionStoreV2Shape,
  ORCHESTRATION_V2_PROJECTION_SCHEMA_VERSION,
  type AgentAwarenessThread,
} from "./projection/ProjectionApi.ts";
export {
  type ProviderBatchProjection,
  ProviderBatchProjectionState,
  writeThreadTouches,
  emptyProjection,
  applyToProjection,
} from "./projection/ProjectionEvents.ts";
export {
  encodeSubagentPayload,
  encodeProviderThreadPayload,
  encodeTurnItemPayload,
} from "./projection/ProjectionCodecs.ts";
export { threadShellFromProjection } from "./projection/ProjectionShellModel.ts";
export { forkInheritedRunOrdinals } from "./projection/ProjectionVisibility.ts";

export class ProjectionStoreV2 extends Context.Service<ProjectionStoreV2, ProjectionStoreV2Shape>()(
  "t3/orchestration-v2/ProjectionStore/ProjectionStoreV2",
) {}

type ProjectionStoreServices = SqlClient.SqlClient | Digest.Digest;

export const layer: Layer.Layer<ProjectionStoreV2, never, ProjectionStoreServices> = Layer.effect(
  ProjectionStoreV2,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const digests = yield* Digest.Digest;

    const {
      CONVERSATION_INDEX_EXCLUDED_TYPES,
      LIVE_NODES_INDEX,
      nodesOwningProviderThreads,
      isIdleCompactionMessage,
      isSilentShellRun,
      presentedShellRunId,
    } = makeProjectionSql({ sql });

    const {
      getLimitRecoveryCandidates,
      getLimitRecoveryWakeAt,
      getRecoveryThreadIds,
      getUnreadableThreadIds,
      getRuntimeRecoveryProjection,
    } = makeProjectionRecovery({ sql, LIVE_NODES_INDEX });

    const { getThreadAttachmentIds } = makeProjectionAttachments({ sql });

    const {
      getSettlementCandidates,
      getThreadsWithPullRequests,
      getThreadWorktreePaths,
      readShellSnapshot,
      getPullRequestSnapshot,
      getAgentAwarenessSnapshot,
      getShellSnapshot,
      listActiveSubagentThreadIds,
      countThreads,
      listActiveShellIndex,
      listActiveThreads,
      getThreadLinkMetadata,
      getThreadTitles,
      findGuestShareThreadId,
      listOlderSettledThreads,
      getThreadShell,
    } = makeProjectionShell({
      sql,
      digests,
      isSilentShellRun,
      isIdleCompactionMessage,
      presentedShellRunId,
    });

    const {
      getTurnStartContext,
      getTurnStartHistory,
      getThread,
      findThread,
      hasProviderThread,
      controlReadError,
      getPendingNativeUserInputs,
      getPlan,
      hasUnpairedRunInterruptRequest,
      hasRunInterruptRequest,
      getRuntimeRequest,
      getProviderControlContext,
      getRunningTurnContext,
      getThreadProviderContext,
      getRuntimeResponseContext,
      getRunMessage,
      getRun,
      canStartQueuedRun,
      getHeldQueuedRuns,
      getMessageCount,
      getTranscriptByteFloor,
      getRunCount,
      getSubagentCount,
      getNextTurnItemOrdinal,
      getTurnItem,
      getMessagesById,
    } = makeProjectionThreadReads({ sql, nodesOwningProviderThreads });

    const {
      getThreadProjection,
      getForkSourceRunIds,
      getThreadRecords,
      getRunProviderRecords,
      getRunCardRecords,
      getThreadSnapshot,
      getThreadSnapshotWindow,
    } = makeProjectionRecords({
      sql,
      CONVERSATION_INDEX_EXCLUDED_TYPES,
      LIVE_NODES_INDEX,
      presentedShellRunId,
      nodesOwningProviderThreads,
      controlReadError,
    });

    const { timelineIndexes, readTimelineIndex, getThreadHistoryPage, getTimelinePage } =
      makeProjectionTimeline({
        getThreadRecords,
        getForkSourceRunIds,
        sql,
        CONVERSATION_INDEX_EXCLUDED_TYPES,
        controlReadError,
      });

    const { getCheckpointContext, getCheckpointCaptureContext, getCheckpointRollbackContext } =
      makeProjectionCheckpoints({ sql, nodesOwningProviderThreads, controlReadError, getThread });

    const {
      getDelegatedChildControls,
      listAppOwnedChildThreadIds,
      hasPendingDelegatedCompletion,
      getOpenRemoteDelegatedTasks,
    } = makeProjectionDelegation({ sql, getThreadRecords, controlReadError });

    const { apply, isNodeStored } = makeProjectionEvents({
      sql,
      timelineIndexes,
      getThread,
      controlReadError,
    });

    const { searchThread, searchThreadStream } = yield* makeThreadFind((threadId) =>
      readTimelineIndex(threadId, new Set()).pipe(Effect.map((index) => index.visible)),
    );

    const readOnReader =
      <Args extends ReadonlyArray<unknown>, A, E, R>(
        method: (...args: Args) => Effect.Effect<A, E, R>,
      ) =>
      (...args: Args): Effect.Effect<A, E, R> =>
        method(...args).pipe(NodeSqliteClient.readOnly);

    return {
      apply,
      getAgentAwarenessSnapshot: readOnReader(getAgentAwarenessSnapshot),
      getShellSnapshot: readOnReader(getShellSnapshot),
      getPullRequestSnapshot: readOnReader(getPullRequestSnapshot),
      listActiveSubagentThreadIds: readOnReader(listActiveSubagentThreadIds),
      countThreads: readOnReader(countThreads),
      listActiveShellIndex: readOnReader(listActiveShellIndex),
      listActiveThreads: readOnReader(listActiveThreads),
      readShellSnapshot: readOnReader(readShellSnapshot),
      listOlderSettledThreads: readOnReader(listOlderSettledThreads),
      getThreadShell: readOnReader(getThreadShell),
      hasProviderThread: readOnReader(hasProviderThread),
      findGuestShareThreadId: readOnReader(findGuestShareThreadId),
      getThread: readOnReader(getThread),
      findThread: readOnReader(findThread),
      getSettlementCandidates: readOnReader(getSettlementCandidates),
      getThreadsWithPullRequests: readOnReader(getThreadsWithPullRequests),
      getThreadTitles: readOnReader(getThreadTitles),
      getThreadLinkMetadata: readOnReader(getThreadLinkMetadata),
      getThreadWorktreePaths: readOnReader(getThreadWorktreePaths),
      getOpenRemoteDelegatedTasks: getOpenRemoteDelegatedTasks.pipe(NodeSqliteClient.readOnly),
      getThreadProjection: readOnReader(getThreadProjection),
      getTurnStartContext: readOnReader(getTurnStartContext),
      getTurnStartHistory: readOnReader(getTurnStartHistory),
      getRuntimeRecoveryProjection: readOnReader(getRuntimeRecoveryProjection),
      getRunningTurnContext: readOnReader(getRunningTurnContext),
      getThreadProviderContext: readOnReader(getThreadProviderContext),
      getRuntimeResponseContext: readOnReader(getRuntimeResponseContext),
      getCheckpointContext: readOnReader(getCheckpointContext),
      getCheckpointCaptureContext: readOnReader(getCheckpointCaptureContext),
      getCheckpointRollbackContext: readOnReader(getCheckpointRollbackContext),
      getRunMessage: readOnReader(getRunMessage),
      getDelegatedChildControls: readOnReader(getDelegatedChildControls),
      getRun: readOnReader(getRun),
      canStartQueuedRun: readOnReader(canStartQueuedRun),
      getHeldQueuedRuns: readOnReader(getHeldQueuedRuns),
      getPendingNativeUserInputs: readOnReader(getPendingNativeUserInputs),
      hasUnpairedRunInterruptRequest: readOnReader(hasUnpairedRunInterruptRequest),
      hasRunInterruptRequest: readOnReader(hasRunInterruptRequest),
      getRunProviderRecords: readOnReader(getRunProviderRecords),
      getRunCardRecords: readOnReader(getRunCardRecords),
      isNodeStored: readOnReader(isNodeStored),
      getMessageCount: readOnReader(getMessageCount),
      getTranscriptByteFloor: readOnReader(getTranscriptByteFloor),
      getSubagentCount: readOnReader(getSubagentCount),
      getRunCount: readOnReader(getRunCount),
      listAppOwnedChildThreadIds: readOnReader(listAppOwnedChildThreadIds),
      hasPendingDelegatedCompletion: readOnReader(hasPendingDelegatedCompletion),
      getNextTurnItemOrdinal: readOnReader(getNextTurnItemOrdinal),
      getTurnItem: readOnReader(getTurnItem),
      getMessagesById: readOnReader(getMessagesById),
      getForkSourceRunIds: readOnReader(getForkSourceRunIds),
      getThreadRecords: (threadId, fields, filter) =>
        getThreadRecords(threadId, fields, filter).pipe(NodeSqliteClient.readOnly),
      getRuntimeRequest: readOnReader(getRuntimeRequest),
      getPlan: readOnReader(getPlan),
      getProviderControlContext: readOnReader(getProviderControlContext),
      getLimitRecoveryCandidates: readOnReader(getLimitRecoveryCandidates),
      getLimitRecoveryWakeAt: readOnReader(getLimitRecoveryWakeAt),
      getRecoveryThreadIds: readOnReader(getRecoveryThreadIds),
      getUnreadableThreadIds: readOnReader(getUnreadableThreadIds),
      getThreadSnapshot: readOnReader(getThreadSnapshot),
      getThreadSnapshotWindow: readOnReader(getThreadSnapshotWindow),
      getTimelinePage: readOnReader(getTimelinePage),
      getThreadHistoryPage: readOnReader(getThreadHistoryPage),
      searchThread: readOnReader(searchThread),
      searchThreadStream,
      getThreadAttachmentIds: readOnReader(getThreadAttachmentIds),
    } satisfies ProjectionStoreV2Shape;
  }),
);
