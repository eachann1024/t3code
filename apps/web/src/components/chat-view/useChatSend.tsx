import { type BotSettingsTab } from "../../bot-collab/BotDialogs";
import { isBotNoticeText } from "../../bot-collab/botNotice";
import { requestBotQuickAskFocus, submitBotQuickAsk } from "../../bot-collab/BotQuickAskPane";
import { triggerBotWrapUp } from "../../bot-collab/botCollabClient";
import type { BotSlashCommand } from "@t3tools/shared/composerTrigger";
import { undoBotMemoryBatch } from "../../bot-collab/botCollabClient";
import { queuedRunEditBlockedReason } from "@t3tools/client-runtime/queued-run-edit";
import { useComposerSend } from "../chat/useComposerSend";
import { useComposerResume } from "../chat/useComposerResume";
import { useStableCallback } from "../../hooks/useStableCallback";
import { type PreviewAnnotationPayload, ThreadId } from "@t3tools/contracts";
import { getUserQueuedThreadRuns } from "@t3tools/client-runtime/state/thread-workflows";
import { HandoffRow } from "../chat/V2LifecycleRow";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { useEffect, useRef, useState } from "react";
import { buildThreadRouteParams } from "../../threadRoutes";
import { useRightPanelStore } from "../../rightPanelStore";
import { GuestPendingMessages } from "../chat/GuestShareControls";
import { shortcutLabelForCommand } from "../../keybindings";
import { toastManager } from "../ui/toast";
import {
  isSameSidebarThreadRef,
  useSidebarPendingFileDropStore,
} from "../../sidebarPendingFileDropStore";
import { type ComposerImageAttachment } from "../../composerDraftStore";
import { type ChatComposerHandle } from "../chat/ChatComposer";
import { openExpandedImagePreview } from "../chat/ExpandedImageDialog";
import type { ExpandedImagePreview } from "../chat/ExpandedImagePreview";
import { QueuedRunsControl } from "../chat/QueuedRunsControl";
import { ThreadNow } from "../chat/ThreadNow";
import type { useChatRoute } from "./useChatRoute";
import type { useChatThread } from "./useChatThread";
import type { useChatWorkspace } from "./useChatWorkspace";
import type { useChatTimeline } from "./useChatTimeline";
import type { useChatPanels } from "./useChatPanels";
import type { useChatComposerLayout } from "./useChatComposerLayout";
import type { useChatComposer } from "./useChatComposer";

export function useChatSend(
  chatRoute: Pick<
    ReturnType<typeof useChatRoute>,
    | "gt"
    | "messages"
    | "environmentId"
    | "threadId"
    | "activeBot"
    | "draftId"
    | "routeThreadRef"
    | "routeThreadKey"
    | "currentRouteThreadKeyRef"
    | "draftThread"
    | "serverProjection"
    | "promptRef"
    | "composerRef"
    | "queuedRunEdit"
    | "composerDraftTarget"
    | "threadDetailLoading"
    | "delayedThreadSyncPhase"
    | "clientSettingsHydrated"
    | "timestampFormat"
    | "navigate"
    | "setDraftThreadContext"
    | "composerImagesRef"
    | "composerFilesRef"
    | "composerTerminalContextsRef"
    | "optimisticBlobPreviews"
    | "optimisticUserMessages"
    | "setOptimisticUserMessages"
    | "workLocallyResendDraftId"
    | "setWorkLocallyResendDraftId"
    | "setFeedbackSubmissionsByThreadKey"
    | "feedbackUploading"
    | "isRevertingCheckpoint"
    | "sendInFlightRef"
    | "feedbackUploadsInFlightRef"
  >,
  chatThread: Pick<
    ReturnType<typeof useChatThread>,
    | "isServerThread"
    | "activeThread"
    | "hasHeldQueuedRuns"
    | "resumableRunId"
    | "canResume"
    | "runtimeMode"
    | "isLocalDraftThread"
    | "activeMessageCount"
    | "activeThreadKey"
  >,
  chatWorkspace: Pick<
    ReturnType<typeof useChatWorkspace>,
    | "panelAnimationsActive"
    | "panelAnimationDurationMs"
    | "activeProject"
    | "activeProjectDefaultModelSelection"
    | "handleNewThreadInActiveProject"
    | "activeEnvironmentUnavailable"
    | "activeProjectIsScratch"
    | "logicalProjectEnvironments"
    | "linkCheckoutPullRequest"
    | "providerStatuses"
    | "providerInstanceEntries"
    | "phase"
    | "setThreadError"
  >,
  chatTimeline: Pick<
    ReturnType<typeof useChatTimeline>,
    | "onRespondToApprovalStable"
    | "onAdvanceActivePendingUserInput"
    | "pendingApprovals"
    | "pendingUserInputs"
    | "activePendingUserInput"
    | "respondingRequestIds"
    | "usageLimitsKey"
    | "openUsageLimits"
    | "clearUsageLimitsFor"
    | "usageLimitsOffered"
    | "beginLocalDispatch"
    | "resetLocalDispatch"
    | "isSendBusy"
    | "sendQueuesBehindSetup"
    | "setSetupQueueSendThreadKey"
    | "openFileAttachmentStable"
    | "worktreeSetup"
    | "beginWorktreeSetup"
    | "cancelWorktreeSetup"
    | "setDockedDraftHeroThreadKey"
    | "isDraftHeroState"
    | "captureDraftHeroComposerRect"
    | "keybindings"
  >,
  chatPanels: Pick<
    ReturnType<typeof useChatPanels>,
    | "knownIsGitRepo"
    | "isGitRepo"
    | "needsLoadBalancing"
    | "loadBalancing"
    | "refreshBeforeSend"
    | "readPendingEnvironmentChange"
    | "queuedRunsControlRef"
  >,
  chatComposerLayout: Pick<
    ReturnType<typeof useChatComposerLayout>,
    | "persistThreadSettingsForNextTurn"
    | "timelineLiveFollowEnabled"
    | "scrollToEnd"
    | "anchorNewTurn"
    | "activeThreadBranch"
    | "startFromOrigin"
    | "sendEnvMode"
    | "worktreeRepositories"
    | "localCheckoutBranchMismatch"
    | "onOpenToolDiffStable"
  >,
  chatComposer: Pick<
    ReturnType<typeof useChatComposer>,
    | "acknowledgeActiveThreadWoke"
    | "workNow"
    | "goalNow"
    | "onOpenRelatedThreadStable"
    | "threadStatusLine"
    | "childInputNow"
    | "attentionNow"
    | "pendingHandoff"
    | "resumeCompactionTokens"
    | "keepFullHistory"
    | "setKeepFullHistory"
    | "freshSessionCommandAvailable"
    | "sideChat"
    | "runSideChatShellCommandStable"
    | "sideChatDisabledReason"
    | "sendSideChatStable"
    | "onCompactContext"
  >,
) {
  const {
    gt,
    messages,
    environmentId,
    threadId,
    activeBot,
    draftId,
    routeThreadRef,
    routeThreadKey,
    currentRouteThreadKeyRef,
    draftThread,
    serverProjection,
    promptRef,
    composerRef,
    queuedRunEdit,
    composerDraftTarget,
    threadDetailLoading,
    delayedThreadSyncPhase,
    clientSettingsHydrated,
    timestampFormat,
    navigate,
    setDraftThreadContext,
    composerImagesRef,
    composerFilesRef,
    composerTerminalContextsRef,
    optimisticBlobPreviews,
    optimisticUserMessages,
    setOptimisticUserMessages,
    workLocallyResendDraftId,
    setWorkLocallyResendDraftId,
    setFeedbackSubmissionsByThreadKey,
    feedbackUploading,
    isRevertingCheckpoint,
    sendInFlightRef,
    feedbackUploadsInFlightRef,
  } = chatRoute;
  const {
    isServerThread,
    activeThread,
    hasHeldQueuedRuns,
    resumableRunId,
    canResume,
    runtimeMode,
    isLocalDraftThread,
    activeMessageCount,
    activeThreadKey,
  } = chatThread;
  const {
    panelAnimationsActive,
    panelAnimationDurationMs,
    activeProject,
    activeProjectDefaultModelSelection,
    handleNewThreadInActiveProject,
    activeEnvironmentUnavailable,
    activeProjectIsScratch,
    logicalProjectEnvironments,
    linkCheckoutPullRequest,
    providerStatuses,
    providerInstanceEntries,
    phase,
    setThreadError,
  } = chatWorkspace;
  const {
    onRespondToApprovalStable,
    onAdvanceActivePendingUserInput,
    pendingApprovals,
    pendingUserInputs,
    activePendingUserInput,
    respondingRequestIds,
    usageLimitsKey,
    openUsageLimits,
    clearUsageLimitsFor,
    usageLimitsOffered,
    beginLocalDispatch,
    resetLocalDispatch,
    isSendBusy,
    sendQueuesBehindSetup,
    setSetupQueueSendThreadKey,
    openFileAttachmentStable,
    worktreeSetup,
    beginWorktreeSetup,
    cancelWorktreeSetup,
    setDockedDraftHeroThreadKey,
    isDraftHeroState,
    captureDraftHeroComposerRect,
    keybindings,
  } = chatTimeline;
  const {
    knownIsGitRepo,
    isGitRepo,
    needsLoadBalancing,
    loadBalancing,
    refreshBeforeSend,
    readPendingEnvironmentChange,
    queuedRunsControlRef,
  } = chatPanels;
  const {
    persistThreadSettingsForNextTurn,
    timelineLiveFollowEnabled,
    scrollToEnd,
    anchorNewTurn,
    activeThreadBranch,
    startFromOrigin,
    sendEnvMode,
    worktreeRepositories,
    localCheckoutBranchMismatch,
    onOpenToolDiffStable,
  } = chatComposerLayout;
  const {
    acknowledgeActiveThreadWoke,
    workNow,
    goalNow,
    onOpenRelatedThreadStable,
    threadStatusLine,
    childInputNow,
    attentionNow,
    pendingHandoff,
    resumeCompactionTokens,
    keepFullHistory,
    setKeepFullHistory,
    freshSessionCommandAvailable,
    sideChat,
    runSideChatShellCommandStable,
    sideChatDisabledReason,
    sendSideChatStable,
    onCompactContext,
  } = chatComposer;

  const { onResume, isResuming } = useComposerResume({
    environmentId,
    routeThreadKey,
    currentRouteThreadKeyRef,
    activeThread,
    resumableRunId,
    hasHeldQueuedRuns,
    canResume,
    isSendBusy,
    isRevertingCheckpoint,
    threadDetailLoading,
    activeEnvironmentUnavailable,
    runtimeMode,
    localCheckoutBranchMismatch,
    composerRef,
    persistThreadSettingsForNextTurn,
    clearUsageLimitsFor,
    scrollToEnd,
    setThreadError,
  });
  const handleBotQuickAsk = (question: string) => {
    if (!activeBot) return;
    void submitBotQuickAsk(environmentId, activeBot.id, question);
    scrollToEnd();
  };
  const handleBotQuickAskStable = useStableCallback(handleBotQuickAsk);

  const handleBotSlashCommand = (command: BotSlashCommand) => {
    if (!activeBot || !routeThreadRef) return;
    if (command.kind === "status" || command.kind === "items" || command.kind === "workers") {
      useRightPanelStore.getState().openBotQuickAsk(routeThreadRef, activeBot.id, command.kind);
      return;
    }
    if (command.kind === "ask") {
      if (command.prompt.length > 0) {
        void submitBotQuickAsk(environmentId, activeBot.id, command.prompt);
        scrollToEnd();
      } else {
        useRightPanelStore.getState().openBotQuickAsk(routeThreadRef, activeBot.id, "ask");
        requestBotQuickAskFocus(environmentId, activeBot.id);
      }
      return;
    }
    if (command.kind === "help") {
      toastManager.add({
        type: "info",
        title: gt("Bot local commands"),
        description: gt(
          "/status · /items · /workers · /wrapup · /ask [question] · /help (handled locally without interrupting the main chat)",
        ),
      });
      return;
    }
    if (command.kind === "wrapup") {
      void triggerBotWrapUp(environmentId, { botId: activeBot.id })
        .then((result) => {
          toastManager.add({
            type: result.status === "triggered" ? "success" : "info",
            title:
              result.status === "triggered"
                ? gt("Wrap-up started")
                : result.status === "busy"
                  ? gt("Bot is busy")
                  : result.status === "already_ready"
                    ? gt("Wrap-up already ready")
                    : gt("Nothing to wrap up"),
            description: result.detail,
          });
        })
        .catch((error) => {
          toastManager.add({
            type: "error",
            title: gt("Wrap-up failed"),
            description: error instanceof Error ? error.message : String(error),
          });
        });
    }
  };
  const handleBotSlashCommandStable = useStableCallback(handleBotSlashCommand);

  const { onSend, captureDetachedSend } = useComposerSend({
    environmentId,
    routeThreadKey,
    currentRouteThreadKeyRef,
    draftId,
    draftThread,
    activeThread,
    activeThreadKey,
    activeThreadBranch,
    activeProject,
    activeProjectIsScratch,
    activeProjectDefaultModelSelection,
    activeMessageCount,
    isServerThread,
    isLocalDraftThread,
    isGitRepo,
    knownIsGitRepo,
    phase,
    runtimeMode,
    sendEnvMode,
    worktreeRepositories,
    startFromOrigin,
    localCheckoutBranchMismatch,
    logicalProjectEnvironments,
    providerInstanceEntries,
    composerRef,
    composerDraftTarget,
    promptRef,
    composerImagesRef,
    composerFilesRef,
    composerTerminalContextsRef,
    feedbackUploadsInFlightRef,
    queuedRunEdit,
    isRevertingCheckpoint,
    threadDetailLoading,
    activeEnvironmentUnavailable,
    isSendBusy,
    sendQueuesBehindSetup,
    isDraftHeroState,
    panelAnimationsActive,
    panelAnimationDurationMs,
    keepFullHistory,
    freshSessionAvailable: freshSessionCommandAvailable,
    resumeCompactionTokens,
    usageLimitsKey,
    usageLimitsOffered,
    openUsageLimits,
    clearUsageLimitsFor,
    needsLoadBalancing,
    loadBalancing,
    refreshBeforeSend,
    readPendingEnvironmentChange,
    pendingApprovals,
    respondingRequestIds,
    activePendingUserInput,
    onAdvanceActivePendingUserInput,
    onRespondToApproval: onRespondToApprovalStable,
    beginLocalDispatch,
    resetLocalDispatch,
    beginWorktreeSetup,
    captureDraftHeroComposerRect,
    setDockedDraftHeroThreadKey,
    setSetupQueueSendThreadKey,
    setOptimisticUserMessages,
    optimisticBlobPreviews: {
      track: (message) => optimisticBlobPreviews.track(threadId, message),
      release: (message) => optimisticBlobPreviews.release(threadId, message),
    },
    setFeedbackSubmissionsByThreadKey,
    setThreadError,
    setKeepFullHistory,
    anchorNewTurn,
    acknowledgeActiveThreadWoke,
    onSideChat: sideChat.available ? sendSideChatStable : undefined,
    onBotSlashCommand: activeBot !== null ? handleBotSlashCommandStable : undefined,
    onBotBusyQuickReply: activeBot !== null ? handleBotQuickAskStable : undefined,
    sideChatDisabledReason,
    handleNewThreadInActiveProject,
    persistThreadSettingsForNextTurn,
    linkCheckoutPullRequest,
  });

  const onWorktreeSetupWorkLocally = () => {
    if (!worktreeSetup || worktreeSetup.phase !== "running" || !draftId) {
      return;
    }
    void cancelWorktreeSetup().then((cancelled) => {
      if (cancelled) setWorkLocallyResendDraftId(draftId);
    });
  };
  const onWorktreeSetupWorkLocallyStable = useStableCallback(onWorktreeSetupWorkLocally);
  const onComposerSendStable = useStableCallback(onSend);
  const sendPreviewAnnotation = (
    annotation: PreviewAnnotationPayload,
    image: ComposerImageAttachment | null,
  ) => {
    void onSend(undefined, "auto", "foreground", { annotation, image });
  };
  const sendPreviewAnnotationStable = useStableCallback(sendPreviewAnnotation);
  const onComposerResumeStable = useStableCallback(onResume);
  const onComposerCompactContextStable = useStableCallback(onCompactContext);
  // Read from the projection the footer renders, so the scroll below sees the new message.
  const pendingGuestMessageIds =
    serverProjection?.thread.guestShare?.messages.flatMap((message) =>
      message.status === "pending" ? [message.id] : [],
    ) ?? [];
  const pendingGuestMessageCount = pendingGuestMessageIds.length;
  const pendingGuestMessageKey = pendingGuestMessageIds.join(",");
  const previousPendingGuestMessagesRef = useRef({
    threadKey: routeThreadKey,
    key: pendingGuestMessageKey,
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- scrolls the timeline list to the end when a new pending guest message joins its footer
  useEffect(() => {
    const previous = previousPendingGuestMessagesRef.current;
    previousPendingGuestMessagesRef.current = {
      threadKey: routeThreadKey,
      key: pendingGuestMessageKey,
    };
    // Opening another thread is not a new message; its own scroll position wins.
    if (previous.threadKey !== routeThreadKey) return;
    // Pending guest messages sit in the list footer, which the list does not follow on its own.
    // The follow flag reflects the owner's position before the footer grew; a live measure may not.
    // Any new id counts, even when another one was resolved in the same update.
    const previousIds = new Set(previous.key.split(","));
    const hasNewMessage = pendingGuestMessageKey
      .split(",")
      .some((id) => id !== "" && !previousIds.has(id));
    if (hasNewMessage && timelineLiveFollowEnabled) scrollToEnd(true);
  }, [routeThreadKey, pendingGuestMessageKey, timelineLiveFollowEnabled, scrollToEnd]);
  const onExpandTimelineImage = (preview: ExpandedImagePreview) => {
    openExpandedImagePreview(routeThreadKey, preview);
  };
  const onExpandTimelineImageStable = useStableCallback(onExpandTimelineImage);
  const queuedRunsControl =
    isServerThread && activeThread ? (
      <>
        <QueuedRunsControl
          ref={queuedRunsControlRef}
          steerShortcutLabel={shortcutLabelForCommand(keybindings, "thread.steerQueuedMessage", {
            context: { terminalFocus: false },
          })}
          editShortcutLabel={shortcutLabelForCommand(keybindings, "thread.editQueuedMessage", {
            context: { composerFocus: true },
          })}
          environmentId={activeThread.environmentId}
          threadId={activeThread.id}
          optimisticMessages={optimisticUserMessages}
          editingRunId={queuedRunEdit.editingRunId}
          editBlockedReason={queuedRunEditBlockedReason(
            { openQuestionCount: pendingUserInputs.length },
            messages,
          )}
          onEditQueuedRun={queuedRunEdit.beginEdit}
          onCancelEdit={queuedRunEdit.cancelEdit}
          timestampFormat={timestampFormat}
          hideBotNotices={activeBot !== null}
          onOpenThread={onOpenRelatedThreadStable}
          onImageExpand={onExpandTimelineImageStable}
        />
      </>
    ) : null;
  const resendAfterWorkLocally = () => {
    setWorkLocallyResendDraftId(null);
    void onComposerSendStable();
  };
  const resendAfterWorkLocallyStable = useStableCallback(resendAfterWorkLocally);
  const workLocallyResendReady =
    workLocallyResendDraftId !== null &&
    workLocallyResendDraftId === draftId &&
    isLocalDraftThread &&
    !isSendBusy &&
    !isRevertingCheckpoint &&
    !threadDetailLoading &&
    clientSettingsHydrated &&
    !needsLoadBalancing &&
    !activeEnvironmentUnavailable &&
    !activePendingUserInput &&
    !feedbackUploading;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- switches the draft to local mode, then resends the waiting message once sending is idle
  useEffect(() => {
    if (
      !workLocallyResendReady ||
      sendInFlightRef.current ||
      feedbackUploadsInFlightRef.current.has(routeThreadKey)
    ) {
      return;
    }
    if (sendEnvMode !== "local") {
      setDraftThreadContext(composerDraftTarget, { envMode: "local", startFromOrigin: false });
      return;
    }
    resendAfterWorkLocallyStable();
  }, [
    composerDraftTarget,
    feedbackUploadsInFlightRef,
    resendAfterWorkLocallyStable,
    sendInFlightRef,
    routeThreadKey,
    sendEnvMode,
    setDraftThreadContext,
    workLocallyResendReady,
  ]);

  const shownThreadSyncPhase = activeEnvironmentUnavailable ? null : delayedThreadSyncPhase;
  const hasThreadNow =
    attentionNow !== null || workNow !== null || goalNow !== null || shownThreadSyncPhase !== null;
  const queuedRunCount = serverProjection
    ? getUserQueuedThreadRuns(serverProjection).filter((run) => {
        if (activeBot === null) return true;
        const message = serverProjection.messages.find(
          (candidate) => candidate.id === run.userMessageId,
        );
        return message === undefined || !isBotNoticeText(message.text);
      }).length
    : 0;
  // The queue control is mounted for every server thread but joins the footer only while it shows
  // something, by its own rule: an optimistic message stops counting once the server has it.
  const hasQueuedTurns =
    queuedRunCount > 0 ||
    optimisticUserMessages.some(
      (message) =>
        message.inputIntent === "queued_turn" &&
        !serverProjection?.messages.some((committed) => committed.id === message.id),
    );
  const scrollToEndSummary =
    [
      childInputNow?.waitingLabel ?? null,
      queuedRunCount === 0
        ? null
        : gt("{count, plural, one {{count} queued} other {{count} queued}}", {
            count: queuedRunCount,
          }),
    ]
      .filter((part) => part !== null)
      .join(" · ") || null;
  // The end of the timeline holds the thread's present and next turns: what it is doing now,
  // its lifecycle status, guest messages awaiting you, then your queued messages.
  const timelineFooter =
    pendingHandoff === null &&
    !hasThreadNow &&
    threadStatusLine === null &&
    pendingGuestMessageCount === 0 &&
    !hasQueuedTurns ? null : (
      <>
        {pendingHandoff === null ? null : (
          <div className="chat-content-lane">
            <HandoffRow
              environmentId={environmentId}
              endpoints={pendingHandoff}
              providers={providerStatuses}
              pending
            />
          </div>
        )}
        <ThreadNow
          key={routeThreadKey}
          attention={attentionNow}
          work={workNow}
          syncPhase={shownThreadSyncPhase}
          goal={goalNow}
        />
        {threadStatusLine}
        {pendingGuestMessageCount > 0 && isServerThread && activeThread ? (
          <GuestPendingMessages
            threadRef={scopeThreadRef(activeThread.environmentId, activeThread.id)}
            onImageExpand={onExpandTimelineImageStable}
            onFileOpen={openFileAttachmentStable}
          />
        ) : null}
        {hasQueuedTurns ? queuedRunsControl : null}
      </>
    );

  const pendingSidebarFileDrops = useSidebarPendingFileDropStore((state) => state.pending);
  const consumePendingFileDrop = useSidebarPendingFileDropStore(
    (state) => state.consumePendingFileDrop,
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- hands pending sidebar file drops to the composer's imperative API once it mounts
  useEffect(() => {
    if (pendingSidebarFileDrops.length === 0) return;
    if (
      typeof composerDraftTarget === "string" ||
      !pendingSidebarFileDrops.some((drop) =>
        isSameSidebarThreadRef(composerDraftTarget, drop.threadRef),
      )
    ) {
      return;
    }
    if (!activeThread) return;
    if (!composerRef.current) {
      const raf = window.requestAnimationFrame(() => {
        if (!composerRef.current || typeof composerDraftTarget === "string") return;
        const files = consumePendingFileDrop(composerDraftTarget);
        if (files !== null) composerRef.current?.addDroppedFiles(files);
      });
      return () => window.cancelAnimationFrame(raf);
    }
    const files = consumePendingFileDrop(composerDraftTarget);
    if (files !== null) composerRef.current.addDroppedFiles(files);
  }, [
    activeThread,
    composerDraftTarget,
    composerRef,
    consumePendingFileDrop,
    pendingSidebarFileDrops,
  ]);

  const addDroppedFilesToComposer = useStableCallback(
    (files: Parameters<ChatComposerHandle["addDroppedFiles"]>[0]) =>
      composerRef.current?.addDroppedFiles(files),
  );
  const addDroppedFoldersToComposer = useStableCallback(
    (folders: Parameters<ChatComposerHandle["addDroppedFolders"]>[0]) =>
      composerRef.current?.addDroppedFolders(folders),
  );
  // Above the early return, where React Compiler can cache it for the side chat pane.
  const sideChatParentPanel = {
    hostRef: scopeThreadRef(environmentId, threadId),
    openToolDiff: onOpenToolDiffStable,
    runShellCommand: runSideChatShellCommandStable,
  };
  const [botSettingsTab, setBotSettingsTab] = useState<BotSettingsTab | null>(null);
  const [botClosedItemsOpen, setBotClosedItemsOpen] = useState(false);
  const [undoingBotMemoryBatchId, setUndoingBotMemoryBatchId] = useState<string | null>(null);
  const openBotSettingsStable = useStableCallback(() => setBotSettingsTab("basic"));
  const openBotMemoryStable = useStableCallback(() => setBotSettingsTab("memory"));
  const openBotClosedItemsStable = useStableCallback(() => setBotClosedItemsOpen(true));
  const handleUndoBotMemoryBatchStable = useStableCallback((batchId: string) => {
    if (undoingBotMemoryBatchId !== null || !activeBot) return;
    setUndoingBotMemoryBatchId(batchId);
    void undoBotMemoryBatch(environmentId, { botId: activeBot.id, batchId }).then(
      () => {
        setUndoingBotMemoryBatchId(null);
        toastManager.add({
          type: "success",
          title: gt("Memory changes undone"),
        });
      },
      (error: unknown) => {
        setUndoingBotMemoryBatchId(null);
        toastManager.add({
          type: "error",
          title: gt("Could not undo memory change"),
          description: error instanceof Error ? error.message : String(error),
        });
      },
    );
  });
  const handleOpenBotPeerThreadStable = useStableCallback((targetThreadId: string) => {
    void navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(scopeThreadRef(environmentId, ThreadId.make(targetThreadId))),
    });
  });

  return {
    isResuming,
    captureDetachedSend,
    onWorktreeSetupWorkLocallyStable,
    onComposerSendStable,
    sendPreviewAnnotationStable,
    onComposerResumeStable,
    onComposerCompactContextStable,
    onExpandTimelineImageStable,
    scrollToEndSummary,
    timelineFooter,
    addDroppedFilesToComposer,
    addDroppedFoldersToComposer,
    sideChatParentPanel,
    botSettingsTab,
    setBotSettingsTab,
    botClosedItemsOpen,
    setBotClosedItemsOpen,
    undoingBotMemoryBatchId,
    openBotSettingsStable,
    openBotMemoryStable,
    openBotClosedItemsStable,
    handleUndoBotMemoryBatchStable,
    handleOpenBotPeerThreadStable,
  };
}
