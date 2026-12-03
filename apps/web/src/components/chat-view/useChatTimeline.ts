import { m } from "../../i18n/messages";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { parseBotWrapUpDetail } from "../../bot-collab/botWrapUp";
import {
  deriveAvailableRevertTurnCounts,
  deriveThreadPendingBackgroundTasks,
} from "../ChatView.logic";
import { useAttachmentPreviewHandoff } from "../chat/useAttachmentPreviewHandoff";
import { resolveDraftHeroState } from "../ChatView.logic";
import { useStableCallback } from "../../hooks/useStableCallback";
import { usePendingThreadRequests } from "../chat/usePendingThreadRequests";
import { useUsageLimitsPanel } from "../chat/useUsageLimitsPanel";
import { useWorktreeSetup } from "../chat/useWorktreeSetup";
import { type ChatFileAttachment } from "@t3tools/contracts";
import {
  presentProviderStarting,
  pendingProviderStartup,
} from "@t3tools/client-runtime/state/thread-execution";
import { threadCanSteer } from "@t3tools/client-runtime/state/thread-workflows";
import {
  codexFeedbackMessage,
  deriveWorkspaceMutationId,
  isCompleteTurnItemRow,
} from "@t3tools/client-runtime/state/threads";
import { parseScopedThreadKey } from "@t3tools/client-runtime/environment";
import { useAtomValue } from "@effect/atom-react";
import { use, useState } from "react";
import { BackgroundThreadContext } from "../chat/backgroundThread";
import { shallow } from "zustand/vanilla/shallow";
import {
  deriveActiveWorkStartedAt,
  findRevertCheckpoint,
  isLatestRunSettled,
} from "../../session-logic";
import { useWorkspaceRevision } from "../../hooks/useWorkspaceRevision";
import { useRightPanelStore } from "../../rightPanelStore";
import { DEFAULT_RESOLVED_KEYBINDINGS } from "@t3tools/shared/keybindings";
import { toastManager } from "../ui/toast";
import { useEnvironmentQueryRefresh } from "../../state/query";
import { revisionedQuery } from "../../state/revisionedQuery";
import { primaryServerKeybindingsAtom, serverEnvironment } from "../../state/server";
import { hostEnvironmentIdAtom } from "../../state/primaryEnvironment";
import { chatGitStatusAtom, NO_CHAT_GIT_STATUS_ATOM, vcsEnvironment } from "../../state/vcs";
import { useThreadCheckpointSummaries } from "../../state/entities";
import { useRemoteOpenState } from "~/remoteOpen";
import { shouldShowOpenInPicker } from "../chat/OpenInPicker.logic";
import { useOpenFavoriteEditorShortcut } from "../chat/OpenInPickerShortcut";
import { useIncrementalTimelineEntries } from "../../hooks/useIncrementalTimelineEntries";
import { deriveLatestContextWindowSnapshot } from "@t3tools/client-runtime/state/context-window";
import { deriveTimelineWorking, resolveFileAttachmentUrl } from "../ChatView.logic";
import { readPreparedConnection } from "../../state/session";
import { threadRuntimeIsActive } from "@t3tools/client-runtime/state/shell";
import { useDraftHeroLayoutTransition } from "../chat/useDraftHeroLayoutTransition";
import { useLocalDispatchState } from "../chat/useLocalDispatchState";
import { isCompactCommandMessage } from "../ChatView.logic";
import {
  ACTIVE_RUN_STATUSES,
  EMPTY_USAGE_LIMIT_SOURCES,
  EMPTY_PENDING_APPROVALS,
  EMPTY_PENDING_USER_INPUTS,
  EMPTY_RESPONDING_REQUEST_IDS,
} from "./ChatViewShared";
import type { useChatRoute } from "./useChatRoute";
import type { useChatThread } from "./useChatThread";
import type { useChatWorkspace } from "./useChatWorkspace";

export function useChatTimeline(
  chatRoute: Pick<
    ReturnType<typeof useChatRoute>,
    | "gt"
    | "messages"
    | "environmentId"
    | "threadId"
    | "botCollab"
    | "botDemands"
    | "activeBot"
    | "isBotOwnedThread"
    | "draftId"
    | "routeThreadRef"
    | "routeThreadKey"
    | "createAttachmentAssetUrl"
    | "primaryEnvironment"
    | "serverThreadShell"
    | "routeThreadDetailRef"
    | "serverProjection"
    | "promptRef"
    | "composerRef"
    | "queuedRunEdit"
    | "composerDraftTarget"
    | "threadStatus"
    | "activeProviderThread"
    | "activeThreadLiveTokenUsage"
    | "serverVisibleTurnItems"
    | "serverThreadHistory"
    | "setComposerDraftPrompt"
    | "optimisticBlobPreviews"
    | "setHeldOptimisticUserMessages"
    | "optimisticState"
    | "optimisticUserMessages"
    | "feedbackSubmissions"
  >,
  chatThread: Pick<
    ReturnType<typeof useChatThread>,
    | "isServerThread"
    | "activeThread"
    | "runlessWorkStartedAt"
    | "activeLatestRun"
    | "activeActivityRun"
    | "activeRuntime"
    | "threadError"
    | "isLocalDraftThread"
    | "activeThreadId"
    | "activeThreadRef"
    | "activeThreadKey"
  >,
  chatWorkspace: Pick<
    ReturnType<typeof useChatWorkspace>,
    | "panelAnimationsActive"
    | "panelAnimationDurationMs"
    | "activeProject"
    | "serverConfig"
    | "gitCwd"
    | "providerStatuses"
    | "supportsQuestionAttachments"
    | "providerInstanceEntries"
    | "selectedProviderEntry"
    | "activeProviderInstanceId"
    | "activeProviderStatus"
    | "activeUsageModel"
    | "phase"
    | "setThreadError"
  >,
) {
  const {
    gt,
    messages,
    environmentId,
    threadId,
    botCollab,
    botDemands,
    activeBot,
    isBotOwnedThread,
    draftId,
    routeThreadRef,
    routeThreadKey,
    createAttachmentAssetUrl,
    primaryEnvironment,
    serverThreadShell,
    routeThreadDetailRef,
    serverProjection,
    promptRef,
    composerRef,
    queuedRunEdit,
    composerDraftTarget,
    threadStatus,
    activeProviderThread,
    activeThreadLiveTokenUsage,
    serverVisibleTurnItems,
    serverThreadHistory,
    setComposerDraftPrompt,
    optimisticBlobPreviews,
    setHeldOptimisticUserMessages,
    optimisticState,
    optimisticUserMessages,
    feedbackSubmissions,
  } = chatRoute;
  const {
    isServerThread,
    activeThread,
    runlessWorkStartedAt,
    activeLatestRun,
    activeActivityRun,
    activeRuntime,
    threadError,
    isLocalDraftThread,
    activeThreadId,
    activeThreadRef,
    activeThreadKey,
  } = chatThread;
  const {
    panelAnimationsActive,
    panelAnimationDurationMs,
    activeProject,
    serverConfig,
    gitCwd,
    providerStatuses,
    supportsQuestionAttachments,
    providerInstanceEntries,
    selectedProviderEntry,
    activeProviderInstanceId,
    activeProviderStatus,
    activeUsageModel,
    phase,
    setThreadError,
  } = chatWorkspace;

  const {
    pendingApprovals: rawPendingApprovals,
    pendingUserInputs: rawPendingUserInputs,
    activePendingApproval: rawActivePendingApproval,
    activePendingUserInput: rawActivePendingUserInput,
    activePendingIsResponding,
    respondingRequestIds: rawRespondingRequestIds,
    onRespondToApproval: onRespondToApprovalStable,
    onDismissUserInput: onDismissUserInputStable,
    onSelectActivePendingUserInputOption: onSelectActivePendingUserInputOptionStable,
    onChangeActivePendingUserInputCustomAnswer,
    onAdvanceActivePendingUserInput,
    onAdvanceActivePendingUserInputStable,
    onPreviousActivePendingUserInputQuestion: onPreviousActivePendingUserInputQuestionStable,
  } = usePendingThreadRequests({
    environmentId,
    activeThreadId,
    serverProjection,
    supportsQuestionAttachments,
    composerDraftTarget,
    setComposerDraftPrompt,
    promptRef,
    composerRef,
    setThreadError,
  });
  const pendingApprovals = isBotOwnedThread ? EMPTY_PENDING_APPROVALS : rawPendingApprovals;
  const pendingUserInputs = isBotOwnedThread ? EMPTY_PENDING_USER_INPUTS : rawPendingUserInputs;
  const activePendingApproval = isBotOwnedThread ? null : rawActivePendingApproval;
  const activePendingUserInput = isBotOwnedThread ? null : rawActivePendingUserInput;
  const respondingRequestIds = isBotOwnedThread
    ? EMPTY_RESPONDING_REQUEST_IDS
    : rawRespondingRequestIds;
  const [heldApprovalRequestIds, setHeldApprovalRequestIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const onHeldRequestIdsChange = useStableCallback((requestIds: ReadonlySet<string>) => {
    setHeldApprovalRequestIds((current) => (shallow(current, requestIds) ? current : requestIds));
  });
  // Answering an approval or question on any client resumes quota spending, so include it in the key.
  const usageLimitsKey =
    activeProviderInstanceId === null || (isServerThread && activeThread === undefined)
      ? null
      : [
          routeThreadKey,
          activeProviderInstanceId,
          activeThread?.latestRun?.runId ?? "",
          activePendingApproval?.requestId ?? activePendingUserInput?.requestId ?? "",
        ].join(":");
  const {
    banner: usageLimitsBanner,
    offered: providerOffersUsageLimits,
    open: openUsageLimits,
    clearFor: clearUsageLimitsFor,
  } = useUsageLimitsPanel({
    environmentId,
    threadKey: routeThreadKey,
    panelKey: usageLimitsKey,
    providerInstanceId: activeProviderInstanceId,
    model: activeUsageModel,
    providerDriver: activeProviderStatus?.driver ?? null,
    providers: providerStatuses,
    sources: serverConfig?.usageLimitSources ?? EMPTY_USAGE_LIMIT_SOURCES,
  });
  // Updating a queued message saves `/usage-limits` as its text.
  const usageLimitsOffered = providerOffersUsageLimits && !queuedRunEdit.isEditing;
  const {
    beginLocalDispatch,
    resetLocalDispatch,
    localDispatchStartedAt,
    isPreparingWorktree: isLocallyPreparingWorktree,
    isSendBusy,
    localDispatchProviderInstanceId,
    backgroundSubmissionPending,
  } = useLocalDispatchState({
    environmentId,
    activeThread,
    activeLatestRun,
    latestUserMessageId:
      serverProjection?.messages.findLast((message) => message.role === "user")?.id ?? null,
    phase,
    activePendingApproval: activePendingApproval?.requestId ?? null,
    activePendingUserInput: activePendingUserInput?.requestId ?? null,
    threadError,
  });
  const optimisticCompactionMessage = optimisticUserMessages.at(-1);
  const latestServerUserItem = serverVisibleTurnItems.findLast(
    (row) => row.item.type === "user_message",
  )?.item;
  const compactRequestIsActive =
    (isSendBusy &&
      optimisticCompactionMessage !== undefined &&
      isCompactCommandMessage(optimisticCompactionMessage)) ||
    (latestServerUserItem?.type === "user_message" &&
      latestServerUserItem.text.trim().toLowerCase() === "/compact" &&
      latestServerUserItem.attachments.length === 0 &&
      latestServerUserItem.runId === activeActivityRun?.runId &&
      !isLatestRunSettled(activeActivityRun, activeRuntime));
  const compactionSettled = serverVisibleTurnItems.some(
    ({ item }) =>
      item.type === "compaction" &&
      item.runId === activeActivityRun?.runId &&
      (item.status === "completed" ||
        item.status === "failed" ||
        item.status === "interrupted" ||
        item.status === "cancelled"),
  );
  const compactionRunning = serverVisibleTurnItems.some(
    ({ item }) =>
      item.type === "compaction" &&
      item.runId !== null &&
      item.runId === activeRuntime?.activeRunId &&
      item.status === "running",
  );
  const compactCommandIsActive = compactRequestIsActive && !compactionSettled;
  const isCompacting =
    (isSendBusy || phase === "connecting" || phase === "running") &&
    (compactionRunning || compactCommandIsActive);
  const canSteer = threadCanSteer(serverProjection, {
    compactCommandIsActive,
    compactionRunning,
    activeRunId: activeRuntime?.activeRunId,
  });
  const isWorking = deriveTimelineWorking({
    phase,
    isSendBusy,
    isCompacting,
    runlessWorkStartedAt:
      activeBot !== null && phase !== "running" && phase !== "connecting"
        ? null
        : runlessWorkStartedAt,
  });
  const latestBotWrapUpRecord =
    activeBot !== undefined && activeBot !== null
      ? botCollab.snapshot.timelineRecords?.findLast(
          (record) => record.kind === "wrap_up" && record.botId === activeBot.id,
        )
      : undefined;
  const botWrapUpReady = latestBotWrapUpRecord?.status === "ready";
  const botWrapUpReadyNotice = botWrapUpReady
    ? {
        estimatedAfterTokens: parseBotWrapUpDetail(latestBotWrapUpRecord.detail)
          .estimatedAfterTokens,
      }
    : null;
  const activeContextWindow = deriveLatestContextWindowSnapshot(
    serverVisibleTurnItems ?? [],
    activeThreadLiveTokenUsage,
    activeProviderThread,
  );
  const pendingBackgroundTasks = deriveThreadPendingBackgroundTasks(serverProjection);
  const activeWorkStartedAt =
    deriveActiveWorkStartedAt(activeActivityRun, activeRuntime, localDispatchStartedAt) ??
    runlessWorkStartedAt;
  // Until the server has the run, a send shows the provider it is starting, not the thinking brain.
  const dispatchedProviderEntry =
    providerInstanceEntries.find((entry) => entry.instanceId === localDispatchProviderInstanceId) ??
    selectedProviderEntry;
  const dispatchedProviderStartup =
    dispatchedProviderEntry === undefined
      ? null
      : pendingProviderStartup(serverProjection, dispatchedProviderEntry.instanceId);
  const providerStartingRun =
    activeActivityRun?.providerStartingLabelMsg !== undefined
      ? activeActivityRun
      : isSendBusy &&
          dispatchedProviderEntry !== undefined &&
          dispatchedProviderStartup !== null &&
          (activeActivityRun === null || !ACTIVE_RUN_STATUSES.has(activeActivityRun.status))
        ? presentProviderStarting({
            instanceId: dispatchedProviderEntry.instanceId,
            driver: dispatchedProviderEntry.driverKind,
            phase: dispatchedProviderStartup.phase,
          })
        : null;
  const activeRunPreparing = activeActivityRun?.status === "preparing";
  const sendQueuesBehindSetup =
    isServerThread && (activeRunPreparing || activeActivityRun?.status === "starting");
  const [setupQueueSendThreadKey, setSetupQueueSendThreadKey] = useState<string | null>(null);
  const downloadFileAttachment = async (attachment: ChatFileAttachment) => {
    const connection = readPreparedConnection(environmentId);
    if (!connection) {
      toastManager.add({ type: "error", title: gt("The environment is not connected.") });
      return;
    }

    try {
      const url = await resolveFileAttachmentUrl({
        attachment,
        environmentId,
        httpBaseUrl: connection.httpBaseUrl,
        createAssetUrl: createAttachmentAssetUrl,
      });
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = attachment.name;
      anchor.click();
    } catch (error) {
      toastManager.add({
        type: "error",
        title: gt("Could not download {name}", { name: attachment.name }),
        description: thrownErrorMessage(error, m) ?? gt("The attachment is unavailable."),
      });
    }
  };
  const downloadFileAttachmentStable = useStableCallback(downloadFileAttachment);
  const openFileAttachment = (attachment: ChatFileAttachment) => {
    if (activeThreadRef) {
      useRightPanelStore.getState().openAttachment(activeThreadRef, attachment);
      return;
    }
  };
  const openFileAttachmentStable = useStableCallback(openFileAttachment);
  const { timelineAttachmentUrlById } = useAttachmentPreviewHandoff({
    environmentId,
    threadId,
    serverVisibleTurnItems,
    handoff: optimisticState.handoff,
    blobPreviews: optimisticBlobPreviews,
    setOptimisticUserMessages: setHeldOptimisticUserMessages,
  });
  const anchoredTimelineMessages = feedbackSubmissions.flatMap((submission) =>
    submission.status === "interrupted"
      ? []
      : [
          { ...codexFeedbackMessage(submission, "user", messages), runId: null },
          { ...codexFeedbackMessage(submission, "assistant", messages), runId: null },
        ],
  );
  const timelineEntriesInput = {
    optimisticMessages: optimisticUserMessages,
    anchoredMessages: anchoredTimelineMessages,
    attachmentUrlById: timelineAttachmentUrlById,
    ...(serverProjection === null
      ? {}
      : {
          attempts: serverProjection.attempts,
          nodes: serverProjection.nodes,
          plans: serverProjection.plans,
        }),
  };
  // The structure has no assistant or reasoning text, so those rows stay out of
  // ChatView's own entries (anchoring, rewind, prompt history); ThreadTimeline
  // renders every row from the live turn items.
  const serverTimelineRows = serverVisibleTurnItems.filter(isCompleteTurnItemRow);
  const hasStreamedTimelineRows =
    isServerThread && serverTimelineRows.length !== serverVisibleTurnItems.length;
  const serverTimelineEntries = useIncrementalTimelineEntries(activeThreadKey, {
    ...timelineEntriesInput,
    visibleTurnItems: serverTimelineRows,
  });
  const draftTimelineEntries = optimisticUserMessages.map(
    (message) =>
      ({
        id: message.id,
        kind: "message",
        createdAt: message.createdAt,
        message,
      }) as const,
  );
  const timelineEntries = isServerThread ? serverTimelineEntries : draftTimelineEntries;
  const timelineMessages = timelineEntries.flatMap((entry) =>
    entry.kind === "message" ? [entry.message] : [],
  );
  const botChatDemands = (() => {
    if (!activeBot) return undefined;
    const visibleRunIds = new Set<string>();
    for (const message of timelineMessages) {
      if (message.runId) visibleRunIds.add(message.runId);
    }
    if (activeRuntime?.activeRunId) visibleRunIds.add(activeRuntime.activeRunId);
    const linkedItems = new Set<string>();
    for (const link of botCollab.snapshot.itemRunLinks ?? []) {
      if (link.botId === activeBot.id && visibleRunIds.has(link.runId))
        linkedItems.add(link.itemId);
    }
    return botDemands.all.filter(
      (demand) => demand.inChat || demand.decision !== null || linkedItems.has(demand.key),
    );
  })();
  const timelineEmpty = timelineEntries.length === 0 && !hasStreamedTimelineRows;
  const displayedTimelineKey = activeThreadKey ?? routeThreadKey;
  const displayedThreadRef = parseScopedThreadKey(displayedTimelineKey);
  const {
    worktreeSetup,
    isPreparingWorktree,
    blocksSend: worktreeSetupBlocksSend,
    retryableRunIds: retryableWorkspacePreparationRunIds,
    begin: beginWorktreeSetup,
    cancel: cancelWorktreeSetup,
    retryPreparation: onRetryWorkspacePreparationStable,
    openSetupTerminal: onOpenWorktreeSetupTerminal,
  } = useWorktreeSetup({
    routeThreadRef,
    ownerKey: draftId ?? routeThreadKey,
    activeThread,
    threadRef: activeThreadRef,
    serverProjection,
    activityRun: activeActivityRun,
    localPreparing: isLocallyPreparingWorktree,
    sendQueuesBehindSetup,
    // Include optimistic sends to retire the row before the server echo.
    followUpSent: timelineMessages.filter((message) => message.role === "user").length > 1,
  });
  const onCancelWorktreeSetupStable = useStableCallback(() => void cancelWorktreeSetup());
  const [dockedDraftHeroThreadKey, setDockedDraftHeroThreadKey] = useState<string | null>(null);
  const draftHeroDockRequested =
    activeThreadKey !== null && dockedDraftHeroThreadKey === activeThreadKey;
  const isDraftHeroState = resolveDraftHeroState({
    isLocalDraftThread,
    hasTimelineEntries: !timelineEmpty,
    isWorking,
    draftHeroDockRequested,
    backgroundSubmissionPending,
    hasWorktreeSetupCard: worktreeSetup !== null,
  });
  const {
    transitionGroupRef: draftHeroTransitionGroupRef,
    composerAnchorRef: draftHeroComposerAnchorRef,
    captureComposerRect: captureDraftHeroComposerRect,
  } = useDraftHeroLayoutTransition(
    isDraftHeroState,
    panelAnimationsActive,
    panelAnimationDurationMs,
  );
  const turnDiffSummaries = useThreadCheckpointSummaries(routeThreadDetailRef);
  const availableRevertTurnCounts = deriveAvailableRevertTurnCounts(serverProjection);
  // A paged history window cannot identify the first loaded run as the thread start.
  const threadStartCheckpointAvailable =
    !serverThreadHistory.hasMoreHistory && findRevertCheckpoint(serverProjection, 0) !== undefined;

  const workspaceMutationId = deriveWorkspaceMutationId(
    serverVisibleTurnItems,
    turnDiffSummaries.at(-1)?.completedAt ?? null,
  );

  const gitStatusCwd = activeThread?.worktreePath ?? gitCwd;
  const gitStatusAtom =
    gitStatusCwd === null
      ? null
      : vcsEnvironment.status({
          environmentId,
          input: { cwd: gitStatusCwd },
        });
  const workspaceRevision = useWorkspaceRevision({
    threadKey: activeThreadKey,
    // A running thread can change the workspace after this visit's reads began.
    unloaded:
      routeThreadDetailRef !== null &&
      threadStatus !== "live" &&
      threadStatus !== "deleted" &&
      !threadRuntimeIsActive(serverThreadShell?.runtime),
    mutationId: workspaceMutationId,
  });
  // Per thread: opening a thread with workspace changes reads a cached status again.
  const gitStatusRevision =
    workspaceRevision.revision === null
      ? undefined
      : `${activeThreadKey ?? ""}\u0000${workspaceRevision.revision}`;
  const gitStatusQuery = {
    data: useAtomValue(
      gitStatusAtom
        ? chatGitStatusAtom(
            workspaceRevision.pending
              ? revisionedQuery(gitStatusAtom, undefined, { startedUnder: gitStatusRevision })
              : revisionedQuery(
                  gitStatusAtom,
                  workspaceMutationId === null ? undefined : gitStatusRevision,
                ),
          )
        : NO_CHAT_GIT_STATUS_ATOM,
    ),
    refresh: useEnvironmentQueryRefresh(gitStatusAtom).refresh,
  };
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const backgroundThread = use(BackgroundThreadContext);
  const scriptKeybindings =
    useAtomValue(serverEnvironment.configValueAtom(environmentId))?.keybindings ??
    DEFAULT_RESOLVED_KEYBINDINGS;
  const openInEnvironmentId = activeThread?.environmentId ?? environmentId;
  const availableEditors =
    useAtomValue(serverEnvironment.configValueAtom(openInEnvironmentId))?.availableEditors ?? [];
  const hostEnvironmentId = useAtomValue(hostEnvironmentIdAtom);
  const remoteOpenState = useRemoteOpenState(openInEnvironmentId);
  const showOpenInPicker = shouldShowOpenInPicker({
    activeProjectName: activeProject?.title,
    activeThreadEnvironmentId: openInEnvironmentId,
    primaryEnvironmentId: primaryEnvironment?.environmentId ?? null,
    hostEnvironmentId,
    remoteOpenMode: remoteOpenState.mode,
  });
  useOpenFavoriteEditorShortcut({
    enabled: showOpenInPicker && !backgroundThread,
    environmentId: openInEnvironmentId,
    keybindings,
    availableEditors,
    openInCwd: gitCwd,
  });

  return {
    activePendingIsResponding,
    onRespondToApprovalStable,
    onDismissUserInputStable,
    onSelectActivePendingUserInputOptionStable,
    onChangeActivePendingUserInputCustomAnswer,
    onAdvanceActivePendingUserInput,
    onAdvanceActivePendingUserInputStable,
    onPreviousActivePendingUserInputQuestionStable,
    pendingApprovals,
    pendingUserInputs,
    activePendingApproval,
    activePendingUserInput,
    respondingRequestIds,
    heldApprovalRequestIds,
    onHeldRequestIdsChange,
    usageLimitsKey,
    usageLimitsBanner,
    openUsageLimits,
    clearUsageLimitsFor,
    usageLimitsOffered,
    beginLocalDispatch,
    resetLocalDispatch,
    isSendBusy,
    isCompacting,
    canSteer,
    isWorking,
    botWrapUpReady,
    botWrapUpReadyNotice,
    activeContextWindow,
    pendingBackgroundTasks,
    activeWorkStartedAt,
    providerStartingRun,
    sendQueuesBehindSetup,
    setupQueueSendThreadKey,
    setSetupQueueSendThreadKey,
    downloadFileAttachmentStable,
    openFileAttachmentStable,
    timelineEntriesInput,
    draftTimelineEntries,
    timelineEntries,
    timelineMessages,
    botChatDemands,
    displayedTimelineKey,
    displayedThreadRef,
    worktreeSetup,
    isPreparingWorktree,
    worktreeSetupBlocksSend,
    retryableWorkspacePreparationRunIds,
    beginWorktreeSetup,
    cancelWorktreeSetup,
    onRetryWorkspacePreparationStable,
    onOpenWorktreeSetupTerminal,
    onCancelWorktreeSetupStable,
    setDockedDraftHeroThreadKey,
    isDraftHeroState,
    draftHeroTransitionGroupRef,
    draftHeroComposerAnchorRef,
    captureDraftHeroComposerRect,
    turnDiffSummaries,
    availableRevertTurnCounts,
    threadStartCheckpointAvailable,
    workspaceMutationId,
    gitStatusCwd,
    workspaceRevision,
    gitStatusQuery,
    keybindings,
    backgroundThread,
    scriptKeybindings,
    availableEditors,
    showOpenInPicker,
  };
}
