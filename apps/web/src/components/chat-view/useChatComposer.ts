import { usePasteToFocusComposer } from "../chat/usePasteToFocusComposer";
import { useComposerSelection } from "../chat/useComposerSelection";
import { useTimelineRewind } from "../chat/useTimelineRewind";
import { useThreadLifecycle } from "../chat/useThreadLifecycle";
import { closeThreadFind, openThreadFind, useThreadFindOpen } from "../chat/threadFindStore";
import { useUsageLimitRecoveryBannerItem } from "../chat/UsageLimitRecoveryBanner";
import { useStableCallback } from "../../hooks/useStableCallback";
import { feedbackBannerItem } from "../chat/ComposerFeedback";
import { freshSessionBannerItem } from "../chat/ComposerFreshSession";
import { heldComposerSendBannerItem } from "../chat/ComposerHeldSendBanner";
import {
  armFreshSession,
  disarmFreshSession,
  useFreshSessionArmed,
} from "../chat/freshSessionArms";
import { cancelHeldComposerSend, useComposerSendHeld } from "../chat/preparingComposerImages";
import { useChatShortcuts } from "../chat/useChatShortcuts";
import {
  ProviderInstanceId,
  type ScopedThreadRef,
  resolveIdleCompaction,
} from "@t3tools/contracts";
import { deriveProviderExtensionStatuses } from "@t3tools/client-runtime/state/thread-execution";
import { resolvePendingHandoff } from "@t3tools/client-runtime/handoff";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { projectScriptCwd } from "@t3tools/shared/projectScripts";
import { orchestrationV2WorktreePending } from "@t3tools/shared/orchestrationV2ThreadError";
import { useEffect, useRef, useState } from "react";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { isElectron } from "../../env";
import { composerRequiresModifier } from "../../composer-logic";
import { useRightPanelStore } from "../../rightPanelStore";
import { isEditableFocused } from "../../lib/editableFocus";
import { projectScriptIdFromCommand } from "~/projectScripts";
import { isInSideChatPane } from "~/lib/sideChatPane";
import { resolveProjectDefaultProviderModelSelection } from "../../providerInstances";
import { isPreviewFocused } from "../../lib/previewFocus";
import { getTerminalFocusOwner } from "../../lib/terminalFocus";
import { composerTargetKey } from "../../composerDraftStore";
import { resolveProviderSkillsForCwd } from "@t3tools/client-runtime/providerSkills";
import { openBranchRestoreConfirm } from "../chat/ChatOverlayHosts";
import { useSideChat } from "../chat/useSideChat";
import { useOpenSurfaceInMainView } from "../../hooks/useOpenSurfaceInMainView";
import { type ComposerBannerStackItem } from "../chat/ComposerBannerStack";
import { modelFallbackBannerItem } from "../chat/ComposerUsageLimits";
import { shouldOfferResumeCompaction } from "@t3tools/client-runtime/state/context-window";
import { dismissBranchMismatchForSession, hasCompactableConversation } from "../ChatView.logic";
import type { RightPanelTabsHandle } from "../RightPanelTabs";
import { branchMismatchBannerItem, extensionStatusBannerItem } from "../chat/ThreadActivityBanners";
import { EMPTY_PROVIDER_SKILLS, EMPTY_TURN_ITEMS } from "./ChatViewShared";
import type { useChatRoute } from "./useChatRoute";
import type { useChatThread } from "./useChatThread";
import type { useChatWorkspace } from "./useChatWorkspace";
import type { useChatTimeline } from "./useChatTimeline";
import type { useChatPanels } from "./useChatPanels";
import type { useChatComposerLayout } from "./useChatComposerLayout";

export function useChatComposer(
  chatRoute: Pick<
    ReturnType<typeof useChatRoute>,
    | "gt"
    | "messages"
    | "environmentId"
    | "routeKind"
    | "embedded"
    | "panelHostShell"
    | "isBotOwnedThread"
    | "canOperateThread"
    | "canOperateTerminal"
    | "routeThreadRef"
    | "routeThreadKey"
    | "currentRouteThreadKeyRef"
    | "updateThreadMetadata"
    | "canWriteSourceControl"
    | "draftThread"
    | "routeThreadDetailRef"
    | "serverProjection"
    | "serverThread"
    | "promptRef"
    | "composerRef"
    | "queuedRunEdit"
    | "composerDraftTarget"
    | "threadDetailLoading"
    | "activeThreadLiveTokenUsage"
    | "serverVisibleTurnItems"
    | "serverThreadHistory"
    | "settings"
    | "clientSettingsHydrated"
    | "timestampFormat"
    | "composerModelSelectionExplicit"
    | "composerSelectedModelSelection"
    | "composerHasNonPromptContent"
    | "branchToolbarRef"
    | "setOptimisticUserMessages"
    | "setFeedbackSubmissionsByThreadKey"
    | "feedbackSubmissions"
    | "feedbackUploading"
    | "isRevertingCheckpoint"
    | "terminalUiLaunchContext"
    | "setTerminalUiLaunchContext"
    | "setPendingServerThreadEnvModeEntry"
    | "setPendingServerThreadStartFromOriginByThreadId"
    | "composerOverlayElement"
    | "sendInFlightRef"
    | "multipleModelSelections"
  >,
  chatThread: Pick<
    ReturnType<typeof useChatThread>,
    | "terminalUiState"
    | "nowMinute"
    | "draftDefaultModelSelection"
    | "draftFallback"
    | "isServerThread"
    | "activeThread"
    | "serverRuntime"
    | "supportsProviderSwitchingViaHandoff"
    | "activeLatestRun"
    | "activeRuntime"
    | "hasHeldQueuedRuns"
    | "delegatedFrom"
    | "runtimeMode"
    | "isLocalDraftThread"
    | "activeThreadId"
    | "activeMessageCount"
    | "activeThreadRef"
    | "activeThreadKey"
    | "activeThreadShell"
    | "limitRecoveryRun"
    | "limitRecoveryHoldsSnooze"
  >,
  chatWorkspace: Pick<
    ReturnType<typeof useChatWorkspace>,
    | "activeRightPanelSurface"
    | "previewPanelOpen"
    | "rightPanelOpen"
    | "activeProject"
    | "activeProjectSettings"
    | "activeProjectScripts"
    | "projectCloneBannerItem"
    | "activeEnvironmentUnavailable"
    | "activeEnvironmentUnavailableLabel"
    | "logicalProjectEnvironments"
    | "serverConfig"
    | "gitCwd"
    | "providerStatuses"
    | "composerModelSelectionApplies"
    | "lockedProvider"
    | "canChangeEnvironment"
    | "systemComposerBannerItems"
    | "providerInstanceEntries"
    | "selectedProvider"
    | "activeProviderInstanceId"
    | "activeProviderStatus"
    | "supportsConversationRollback"
    | "phase"
    | "setThreadError"
  >,
  chatTimeline: Pick<
    ReturnType<typeof useChatTimeline>,
    | "pendingApprovals"
    | "pendingUserInputs"
    | "activePendingApproval"
    | "activePendingUserInput"
    | "usageLimitsBanner"
    | "clearUsageLimitsFor"
    | "beginLocalDispatch"
    | "resetLocalDispatch"
    | "isSendBusy"
    | "isWorking"
    | "botWrapUpReady"
    | "activeContextWindow"
    | "pendingBackgroundTasks"
    | "timelineMessages"
    | "isPreparingWorktree"
    | "gitStatusQuery"
    | "keybindings"
    | "backgroundThread"
    | "scriptKeybindings"
  >,
  chatPanels: Pick<
    ReturnType<typeof useChatPanels>,
    | "manualCompactionProviderAvailable"
    | "resumeCompactionPermanentlyDismissed"
    | "nativeResumeCompactionDismissed"
    | "dismissedFallbackWindow"
    | "setDismissedFallbackWindow"
    | "activeProjectCwd"
    | "activeThreadWorktreePath"
    | "readPendingEnvironmentChange"
    | "onEnvironmentChangeStable"
    | "focusComposerStable"
    | "scheduleComposerFocusStable"
    | "canInterruptRunningThread"
    | "onInterruptStable"
    | "queuedRunsControlRef"
    | "steerNextQueuedMessage"
    | "runProjectScriptStable"
    | "runShellCommandStable"
    | "terminalShortcuts"
    | "closeRightPanelSurface"
  >,
  chatComposerLayout: Pick<
    ReturnType<typeof useChatComposerLayout>,
    | "persistThreadSettingsForNextTurn"
    | "scrollToEnd"
    | "canOverrideServerThreadEnvMode"
    | "localCheckoutBranchMismatch"
    | "copyActiveThreadReference"
    | "toggleRightPanelMaximizedStable"
    | "toggleRightPanelStable"
    | "rightPanelShortcuts"
  >,
) {
  const {
    gt,
    messages,
    environmentId,
    routeKind,
    embedded,
    panelHostShell,
    isBotOwnedThread,
    canOperateThread,
    canOperateTerminal,
    routeThreadRef,
    routeThreadKey,
    currentRouteThreadKeyRef,
    updateThreadMetadata,
    canWriteSourceControl,
    draftThread,
    routeThreadDetailRef,
    serverProjection,
    serverThread,
    promptRef,
    composerRef,
    queuedRunEdit,
    composerDraftTarget,
    threadDetailLoading,
    activeThreadLiveTokenUsage,
    serverVisibleTurnItems,
    serverThreadHistory,
    settings,
    clientSettingsHydrated,
    timestampFormat,
    composerModelSelectionExplicit,
    composerSelectedModelSelection,
    composerHasNonPromptContent,
    branchToolbarRef,
    setOptimisticUserMessages,
    setFeedbackSubmissionsByThreadKey,
    feedbackSubmissions,
    feedbackUploading,
    isRevertingCheckpoint,
    terminalUiLaunchContext,
    setTerminalUiLaunchContext,
    setPendingServerThreadEnvModeEntry,
    setPendingServerThreadStartFromOriginByThreadId,
    composerOverlayElement,
    sendInFlightRef,
    multipleModelSelections,
  } = chatRoute;
  const {
    terminalUiState,
    nowMinute,
    draftDefaultModelSelection,
    draftFallback,
    isServerThread,
    activeThread,
    serverRuntime,
    supportsProviderSwitchingViaHandoff,
    activeLatestRun,
    activeRuntime,
    hasHeldQueuedRuns,
    delegatedFrom,
    runtimeMode,
    isLocalDraftThread,
    activeThreadId,
    activeMessageCount,
    activeThreadRef,
    activeThreadKey,
    activeThreadShell,
    limitRecoveryRun,
    limitRecoveryHoldsSnooze,
  } = chatThread;
  const {
    activeRightPanelSurface,
    previewPanelOpen,
    rightPanelOpen,
    activeProject,
    activeProjectSettings,
    activeProjectScripts,
    projectCloneBannerItem,
    activeEnvironmentUnavailable,
    activeEnvironmentUnavailableLabel,
    logicalProjectEnvironments,
    serverConfig,
    gitCwd,
    providerStatuses,
    composerModelSelectionApplies,
    lockedProvider,
    canChangeEnvironment,
    systemComposerBannerItems,
    providerInstanceEntries,
    selectedProvider,
    activeProviderInstanceId,
    activeProviderStatus,
    supportsConversationRollback,
    phase,
    setThreadError,
  } = chatWorkspace;
  const {
    pendingApprovals,
    pendingUserInputs,
    activePendingApproval,
    activePendingUserInput,
    usageLimitsBanner,
    clearUsageLimitsFor,
    beginLocalDispatch,
    resetLocalDispatch,
    isSendBusy,
    isWorking,
    botWrapUpReady,
    activeContextWindow,
    pendingBackgroundTasks,
    timelineMessages,
    isPreparingWorktree,
    gitStatusQuery,
    keybindings,
    backgroundThread,
    scriptKeybindings,
  } = chatTimeline;
  const {
    manualCompactionProviderAvailable,
    resumeCompactionPermanentlyDismissed,
    nativeResumeCompactionDismissed,
    dismissedFallbackWindow,
    setDismissedFallbackWindow,
    activeProjectCwd,
    activeThreadWorktreePath,
    readPendingEnvironmentChange,
    onEnvironmentChangeStable,
    focusComposerStable,
    scheduleComposerFocusStable,
    canInterruptRunningThread,
    onInterruptStable,
    queuedRunsControlRef,
    steerNextQueuedMessage,
    runProjectScriptStable,
    runShellCommandStable,
    terminalShortcuts,
    closeRightPanelSurface,
  } = chatPanels;
  const {
    persistThreadSettingsForNextTurn,
    scrollToEnd,
    canOverrideServerThreadEnvMode,
    localCheckoutBranchMismatch,
    copyActiveThreadReference,
    toggleRightPanelMaximizedStable,
    toggleRightPanelStable,
    rightPanelShortcuts,
  } = chatComposerLayout;

  const {
    acknowledgeActiveThreadWoke,
    activeBranchMismatchKey,
    attentionNow: rawAttentionNow,
    workNow,
    childInputNow: rawChildInputNow,
    goalNow,
    handleSwitchCheckoutToThread,
    handleSwitchCheckoutToThreadStable,
    isRestoringThreadBranch,
    onOpenRelatedThreadStable,
    sendStandaloneCommand,
    setBranchMismatchDismissTick,
    showBranchMismatchBanner,
    threadStatusLine,
    shortcuts: threadLifecycleShortcuts,
  } = useThreadLifecycle({
    environmentId,
    routeThreadKey,
    currentRouteThreadKeyRef,
    canOperateThread,
    clientSettingsHydrated,
    activeThread,
    activeThreadId,
    activeThreadRef,
    threadDetailRef: routeThreadDetailRef,
    activeThreadKey,
    activeThreadShell,
    activeLatestRun,
    limitRecoveryHoldsSnooze,
    activeProjectCwd,
    serverConfig,
    runtimeMode,
    isWorking,
    // A waiting run is checkpoint drain; Stop there reaches its background work.
    runIsLive: (isWorking && activeRuntime?.status !== "waiting") || phase === "connecting",
    pendingBackgroundTasks,
    turnItems: serverProjection?.turnItems ?? EMPTY_TURN_ITEMS,
    activePendingApproval,
    activePendingUserInput,
    localCheckoutBranchMismatch,
    gitStatusQuery,
    nowMinute,
    composerRef,
    composerDraftTarget,
    sendInFlightRef,
    setOptimisticUserMessages,
    setThreadError,
    clearUsageLimitsFor,
    beginLocalDispatch,
    resetLocalDispatch,
    scrollToEnd,
    persistThreadSettingsForNextTurn,
  });
  const childInputNow = isBotOwnedThread ? null : rawChildInputNow;
  const attentionNow =
    isBotOwnedThread && rawAttentionNow === rawChildInputNow ? null : rawAttentionNow;
  const activeThreadHasCompactableConversation = hasCompactableConversation({
    visibleTurnItems: serverVisibleTurnItems,
    hasMoreHistory: serverThreadHistory.hasMoreHistory,
    latestUserMessageAt: serverThread?.latestUserMessageAt ?? null,
  });
  const pendingHandoffSelection =
    (composerModelSelectionApplies ? composerSelectedModelSelection : null) ??
    activeThread?.modelSelection;
  const pendingHandoffSelectionUsable = providerInstanceEntries.some(
    (entry) =>
      entry.instanceId === pendingHandoffSelection?.instanceId &&
      entry.enabled &&
      entry.isAvailable,
  );
  const pendingHandoff = resolvePendingHandoff(
    serverProjection,
    pendingHandoffSelectionUsable ? pendingHandoffSelection : null,
    providerStatuses,
  );
  const compactThreadUnavailable =
    !canOperateThread ||
    !activeThread ||
    !activeThreadHasCompactableConversation ||
    !activeProject ||
    !isServerThread ||
    !manualCompactionProviderAvailable ||
    isRevertingCheckpoint ||
    threadDetailLoading ||
    isPreparingWorktree ||
    activeEnvironmentUnavailable ||
    feedbackUploading ||
    pendingApprovals.length > 0 ||
    pendingUserInputs.length > 0;
  // A typed /compact queues behind a running turn, so only the immediate compaction waits for idle.
  const compactDisabled = compactThreadUnavailable || isWorking;
  const freshSessionAvailable =
    activeMessageCount > 0 && serverConfig?.environment.capabilities.freshContext === true;
  const freshSessionArmed = useFreshSessionArmed(routeThreadKey);
  const freshSessionPending = freshSessionAvailable && freshSessionArmed;
  // The context window is the current conversation's, so neither a handoff destination nor
  // a ready wrap-up / fresh session armed by /clear needs idle resume compaction.
  const resumeCompactionTokens =
    activeContextWindow &&
    !botWrapUpReady &&
    pendingHandoff === null &&
    !freshSessionPending &&
    resolveIdleCompaction(
      settings,
      activeProviderInstanceId ?? ProviderInstanceId.make("claudeAgent"),
    ) !== "off" &&
    !resumeCompactionPermanentlyDismissed &&
    !nativeResumeCompactionDismissed &&
    !compactDisabled &&
    !hasHeldQueuedRuns &&
    multipleModelSelections === null &&
    shouldOfferResumeCompaction({
      provider: selectedProvider,
      usedTokens: activeContextWindow.usedTokens,
      updatedAt: activeContextWindow.updatedAt,
      promptCacheTtlMs: activeThreadLiveTokenUsage?.promptCacheTtlMs,
      now: `${nowMinute}:00.000Z`,
    })
      ? activeContextWindow.usedTokens
      : null;
  const [fullHistoryThreadKeys, setFullHistoryThreadKeys] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const keepFullHistory = fullHistoryThreadKeys.has(routeThreadKey);
  const setKeepFullHistory = (threadKey: string, keep: boolean) => {
    setFullHistoryThreadKeys((current) => {
      if (current.has(threadKey) === keep) return current;
      const next = new Set(current);
      if (keep) next.add(threadKey);
      else next.delete(threadKey);
      return next;
    });
  };
  // While a question, approval or queued edit owns the composer, its text belongs to that, not the next send.
  const freshSessionCommandAvailable =
    freshSessionAvailable &&
    activePendingApproval === null &&
    pendingUserInputs.length === 0 &&
    !queuedRunEdit.isEditing;
  const composerDraftTargetKey = composerTargetKey(composerDraftTarget);
  const composerSendHeld = useComposerSendHeld(composerDraftTargetKey);
  const cancelHeldSendStable = useStableCallback(() => {
    cancelHeldComposerSend(composerDraftTargetKey);
    focusComposerStable();
  });
  const toggleKeepFullHistory = () => {
    cancelHeldComposerSend(composerDraftTargetKey);
    setKeepFullHistory(routeThreadKey, !keepFullHistory);
  };
  const toggleKeepFullHistoryStable = useStableCallback(toggleKeepFullHistory);
  const armFreshSessionStable = useStableCallback(() => armFreshSession(routeThreadKey));
  const handleRestoreThreadBranch = () => {
    if (!canWriteSourceControl) return;
    if (gitStatusQuery.data?.hasWorkingTreeChanges) {
      if (activeThreadKey !== null) openBranchRestoreConfirm(activeThreadKey);
      return;
    }
    void handleSwitchCheckoutToThread();
  };
  const handleRestoreThreadBranchStable = useStableCallback(handleRestoreThreadBranch);
  const feedbackBannerItems = feedbackSubmissions.flatMap((submission) => {
    const item = feedbackBannerItem(
      submission,
      () => {
        setFeedbackSubmissionsByThreadKey((current) => ({
          ...current,
          [routeThreadKey]: (current[routeThreadKey] ?? []).filter(
            (entry) => entry.id !== submission.id,
          ),
        }));
      },
      messages,
    );
    return item ? [item] : [];
  });
  const limitRecoveryBanner = useUsageLimitRecoveryBannerItem(
    limitRecoveryRun !== null && activeThreadShell !== null
      ? {
          runId: limitRecoveryRun.runId,
          errorCode: serverRuntime?.lastErrorCode ?? null,
          resetAt: serverRuntime?.usageLimitResetAt ?? null,
          stoppedAt: limitRecoveryRun.completedAt ?? activeThreadShell.updatedAt,
          settled: activeThreadShell.settledOverride === "settled",
          requestPending: pendingApprovals.length > 0 || pendingUserInputs.length > 0,
          recovery: activeThreadShell.limitRecovery ?? null,
          snoozedUntil: activeThreadShell.snoozedUntil,
          timestampFormat,
          onChange: async (limitRecovery) => {
            const result = await updateThreadMetadata({
              environmentId,
              input: { threadId: activeThreadShell.id, limitRecovery },
            });
            if (result._tag === "Failure") throw squashAtomCommandFailure(result);
          },
        }
      : null,
    messages,
  );
  const composerBannerItems = (() => {
    const fallbackSelection = draftFallback?.selection;
    const defaultSelection =
      draftDefaultModelSelection ??
      resolveProjectDefaultProviderModelSelection(
        providerStatuses,
        settings,
        draftThread?.projectId ?? null,
      );
    const fallback =
      !isServerThread &&
      multipleModelSelections === null &&
      !composerModelSelectionExplicit &&
      draftFallback?.fallback &&
      (!composerSelectedModelSelection ||
        (composerSelectedModelSelection.instanceId === fallbackSelection?.instanceId &&
          composerSelectedModelSelection.model === fallbackSelection?.model))
        ? draftFallback.fallback
        : null;
    const fallbackWindow = fallback
      ? `${fallback.provider.instanceId}:${fallback.resetsAt ?? ""}`
      : null;
    const fallbackItems: ComposerBannerStackItem[] =
      fallback &&
      fallbackSelection &&
      defaultSelection &&
      fallbackWindow !== dismissedFallbackWindow
        ? [
            modelFallbackBannerItem(
              {
                fallbackModelName:
                  providerStatuses
                    .find((provider) => provider.instanceId === fallbackSelection.instanceId)
                    ?.models.find((model) => model.slug === fallbackSelection.model)?.name ??
                  fallbackSelection.model,
                defaultProviderName: fallback.provider.displayName ?? fallback.provider.driver,
                defaultModelName:
                  fallback.provider.models.find((model) => model.slug === defaultSelection.model)
                    ?.name ?? defaultSelection.model,
                resetsAt: fallback.resetsAt,
                timestampFormat,
                onUseDefault: () =>
                  onProviderModelSelectStable(defaultSelection.instanceId, defaultSelection.model),
                onDismiss: () => setDismissedFallbackWindow(fallbackWindow),
              },
              messages,
            ),
          ]
        : [];
    const limitRecoveryItems = limitRecoveryBanner === null ? [] : [limitRecoveryBanner];
    const extensionStatusBanner = extensionStatusBannerItem(
      deriveProviderExtensionStatuses(serverProjection),
      activeContextWindow,
    );
    const extensionStatusItems = extensionStatusBanner === null ? [] : [extensionStatusBanner];
    const usageLimitsItems = usageLimitsBanner === null ? [] : [usageLimitsBanner];
    const projectCloneItems = projectCloneBannerItem === null ? [] : [projectCloneBannerItem];
    // An approval's feedback goes to that approval; the armed session waits for the next message.
    const freshSessionItems =
      freshSessionPending && activePendingApproval === null
        ? [freshSessionBannerItem(() => disarmFreshSession(routeThreadKey), messages)]
        : [];
    const heldSendItems = composerSendHeld
      ? [
          heldComposerSendBannerItem(
            { draftTarget: composerDraftTarget, onCancel: cancelHeldSendStable },
            messages,
          ),
        ]
      : [];
    if (!localCheckoutBranchMismatch || !showBranchMismatchBanner || !activeBranchMismatchKey) {
      return [
        ...feedbackBannerItems,
        ...fallbackItems,
        ...limitRecoveryItems,
        ...extensionStatusItems,
        ...usageLimitsItems,
        ...projectCloneItems,
        ...freshSessionItems,
        ...heldSendItems,
        ...systemComposerBannerItems,
      ];
    }
    return [
      ...feedbackBannerItems,
      ...fallbackItems,
      ...limitRecoveryItems,
      ...extensionStatusItems,
      ...usageLimitsItems,
      ...projectCloneItems,
      ...freshSessionItems,
      ...heldSendItems,
      ...systemComposerBannerItems,
      branchMismatchBannerItem(
        {
          mismatchKey: activeBranchMismatchKey,
          mismatch: localCheckoutBranchMismatch,
          restoreDisabled: !canWriteSourceControl || isRestoringThreadBranch,
          restoring: isRestoringThreadBranch,
          onRestore: handleRestoreThreadBranchStable,
          onDismiss: () => {
            dismissBranchMismatchForSession(activeBranchMismatchKey);
            setBranchMismatchDismissTick((tick) => tick + 1);
          },
        },
        messages,
      ),
    ];
  })() as ComposerBannerStackItem[];

  if (
    terminalUiLaunchContext !== null &&
    (terminalUiLaunchContext.threadId !== activeThreadId ||
      !terminalUiState.terminalOpen ||
      (activeProjectCwd !== null &&
        projectScriptCwd({
          project: { cwd: activeProjectCwd },
          worktreePath: activeThreadWorktreePath,
        }) === terminalUiLaunchContext.cwd &&
        (activeThreadWorktreePath ?? null) === terminalUiLaunchContext.worktreePath))
  ) {
    setTerminalUiLaunchContext(null);
  }

  const getShortcutContext = (eventTarget: EventTarget | null = document.activeElement) => ({
    terminalFocus: getTerminalFocusOwner() !== null,
    terminalOpen: Boolean(terminalUiState.terminalOpen),
    previewFocus: isPreviewFocused(),
    previewOpen: previewPanelOpen,
    rightPanelOpen,
    editableFocus: isEditableFocused(eventTarget),
    modelPickerOpen: composerRef.current?.isModelPickerOpen() ?? false,
    composerFocus:
      document.activeElement?.getAttribute("data-testid") === "composer-editor" &&
      isInSideChatPane(document.activeElement) === embedded,
    draftThreadRoute: routeKind === "draft",
    turnRunning: phase === "running" || phase === "connecting",
    // A queued-message edit or a question's answer owns the composer even when its text is empty.
    composerEmpty:
      !queuedRunEdit.isEditing &&
      pendingUserInputs.length === 0 &&
      !composerHasNonPromptContent &&
      promptRef.current.trim().length === 0,
    composerRequiresModifier: composerRequiresModifier(settings.sendShortcut, promptRef.current),
    isWeb: !isElectron,
    isDesktop: isElectron,
  });
  const getShortcutContextStable = useStableCallback(getShortcutContext);
  const timelineSkills = activeProviderStatus
    ? resolveProviderSkillsForCwd(activeProviderStatus, gitCwd)
    : EMPTY_PROVIDER_SKILLS;
  const threadFindEnabled = isServerThread && serverConfig?.threadFind === true;
  const isThreadFindActive = useThreadFindOpen(activeThreadRef, threadFindEnabled);
  const openThreadFindStable = useStableCallback((threadRef: ScopedThreadRef) => {
    if (threadFindEnabled && scopedThreadKey(threadRef) === activeThreadKey) {
      openThreadFind(activeThreadKey);
    }
  });

  const rightPanelTabsRef = useRef<RightPanelTabsHandle>(null);
  const closeActiveRightPanelSurfaceStable = useStableCallback(() => {
    if (rightPanelTabsRef.current?.closeSelectedTabs()) return;
    if (activeRightPanelSurface) closeRightPanelSurface(activeRightPanelSurface);
  });

  useChatShortcuts({
    enabled: activeThreadId !== null && !backgroundThread,
    embedded,
    composerElement: composerOverlayElement,
    keybindings,
    scriptKeybindings,
    getShortcutContext,
    threadFindActive: isThreadFindActive,
    composerRef,
    branchToolbarRef,
    closeThreadFind: () => {
      closeThreadFind();
      focusComposerStable();
    },
    commands: {
      ...terminalShortcuts,
      ...rightPanelShortcuts,
      ...threadLifecycleShortcuts,
      "rightPanel.close": ({ event }) => {
        if (!activeRightPanelSurface) return false;
        if (!event.repeat) closeActiveRightPanelSurfaceStable();
      },
      "thread.copyReference": ({ event }) => {
        if (!event.repeat) copyActiveThreadReference();
      },
      "chat.find": () => {
        if (!isServerThread || serverConfig?.threadFind !== true || activeThreadKey === null)
          return false;
        openThreadFind(activeThreadKey);
      },
      "composer.cycleHost": ({ event }) => {
        if (!canChangeEnvironment) return false;
        if (event.repeat) return;
        const currentId = readPendingEnvironmentChange()?.environmentId ?? environmentId;
        const index = logicalProjectEnvironments.findIndex(
          (env) => env.environmentId === currentId,
        );
        const next = logicalProjectEnvironments[(index + 1) % logicalProjectEnvironments.length];
        if (next) onEnvironmentChangeStable(next.environmentId);
      },
      "thread.steerQueuedMessage": ({ event }) => steerNextQueuedMessage(event.repeat),
      "thread.editQueuedMessage": ({ event }) =>
        routeKind !== "draft" &&
        composerRef.current?.isCaretAtStart() === true &&
        queuedRunsControlRef.current?.editLatest(event.repeat) === true,
      "thread.stop": ({ event }) => {
        if (!canInterruptRunningThread) return false;
        if (!event.repeat) void onInterruptStable();
      },
    },
    fallback: (command) => {
      const scriptId = projectScriptIdFromCommand(command);
      if (!scriptId || !activeProject || !canOperateTerminal) return undefined;
      const script = activeProjectScripts.find((entry) => entry.id === scriptId);
      return script ? () => void runProjectScriptStable(script) : undefined;
    },
  });

  // A focused desktop browser page forwards these chords as menu actions.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to desktop bridge menu actions that toggle or close the right panel
  useEffect(() => {
    if (embedded || backgroundThread) return;
    return window.desktopBridge?.onMenuAction((action) => {
      if (action === "rightPanel.toggle") toggleRightPanelStable();
      else if (action === "rightPanel.toggleMaximized") toggleRightPanelMaximizedStable();
      else if (action === "rightPanel.close") closeActiveRightPanelSurfaceStable();
    });
  }, [
    embedded,
    backgroundThread,
    toggleRightPanelStable,
    toggleRightPanelMaximizedStable,
    closeActiveRightPanelSurfaceStable,
  ]);

  usePasteToFocusComposer(embedded ? null : activeThreadId, composerRef);
  // A delegated task is a remote thread's subagent.
  const isSubagentThread =
    activeThread?.lineage.relationshipToParent === "subagent" || delegatedFrom !== null;
  // Side chats do not nest or start from subagents, and older servers would fork a listed thread.
  const sideChatsOffered =
    !embedded &&
    canOperateThread &&
    activeThread?.lineage.sideChat !== true &&
    !isSubagentThread &&
    serverConfig?.environment.capabilities.sideChats === true;
  const sideChat = useSideChat({
    threadRef: sideChatsOffered && isServerThread ? activeThreadRef : null,
    readSettings: () => ({
      runtimeMode,
      modelSelection: composerRef.current?.getSendContext().selectedModelSelection,
    }),
    onError: (message) => {
      if (activeThread) setThreadError(activeThread.id, message);
    },
  });
  // An embedded thread's commands run in its host's terminal, which is the host's checkout.
  const runsOutsideHostCheckout =
    embedded && (activeThread?.worktreePath ?? null) !== (panelHostShell?.worktreePath ?? null);
  // A maximized panel covers the terminal drawer the command runs in.
  const runSideChatShellCommandStable = useStableCallback((command: string) => {
    if (activeThreadRef) useRightPanelStore.getState().setMaximized(activeThreadRef, false);
    runShellCommandStable(command);
  });
  // Main-thread surfaces show this reason; `/side` sent anyway gets it as a toast.
  const sideChatDisabledReason =
    activeThread?.lineage.sideChat === true
      ? gt("Side chats cannot start side chats.")
      : isSubagentThread
        ? gt("Subagent threads cannot start side chats.")
        : serverConfig === null
          ? gt("Side chats are not ready yet. Try again in a moment.")
          : serverConfig.environment.capabilities.sideChats !== true
            ? gt("Update this environment's T3 Code server to use side chats.")
            : sideChatsOffered && !isServerThread
              ? gt("Side chats start after the first message.")
              : sideChat.available &&
                  orchestrationV2WorktreePending(
                    activeThread?.worktreePath ?? null,
                    serverProjection?.runs ?? [],
                  )
                ? gt("Available once the thread's worktree is set up.")
                : null;
  const openSideChatStable = useStableCallback(() => void sideChat.open());
  const openSurfaceInMainView = useOpenSurfaceInMainView(activeThreadRef);
  const sendSideChatStable = useStableCallback(sideChat.open);
  const { onConfirmRevertStable, onForkFromRunStable, onRevertTimelineTurnStable } =
    useTimelineRewind({
      environmentId,
      routeThreadRef,
      routeThreadKey,
      currentRouteThreadKeyRef,
      serverProjection,
      activeThread,
      timelineMessages,
      phase,
      isSendBusy,
      isRevertingCheckpoint,
      supportsConversationRollback,
      activeEnvironmentUnavailable,
      activeEnvironmentUnavailableLabel,
      promptRef,
      composerRef,
      composerDraftTarget,
      setThreadError,
    });
  const onCompactContext = () => {
    if (compactDisabled) return;
    void sendStandaloneCommand("/compact", gt("Failed to compact context."));
  };

  const {
    getModelDisabledReason,
    handleRuntimeModeChangeStable,
    onEnvModeChangeStable,
    onProviderModelSelectStable,
    onStartFromOriginChange,
    openProviderSetupStable,
  } = useComposerSelection({
    environmentId,
    composerDraftTarget,
    draftThread,
    activeThread,
    activeRuntime,
    activeProjectSettings,
    settings,
    providerStatuses,
    lockedProvider,
    supportsProviderSwitchingViaHandoff,
    multipleModelSelections,
    runtimeMode,
    isLocalDraftThread,
    lockRuntimeMode: isBotOwnedThread,
    canOverrideServerThreadEnvMode,
    setPendingServerThreadEnvModeEntry,
    setPendingServerThreadStartFromOriginByThreadId,
    scheduleComposerFocus: scheduleComposerFocusStable,
  });

  return {
    acknowledgeActiveThreadWoke,
    workNow,
    goalNow,
    handleSwitchCheckoutToThreadStable,
    onOpenRelatedThreadStable,
    threadStatusLine,
    childInputNow,
    attentionNow,
    pendingHandoff,
    compactThreadUnavailable,
    compactDisabled,
    resumeCompactionTokens,
    keepFullHistory,
    setKeepFullHistory,
    freshSessionCommandAvailable,
    toggleKeepFullHistoryStable,
    armFreshSessionStable,
    composerBannerItems,
    getShortcutContextStable,
    timelineSkills,
    threadFindEnabled,
    isThreadFindActive,
    openThreadFindStable,
    rightPanelTabsRef,
    sideChatsOffered,
    sideChat,
    runsOutsideHostCheckout,
    runSideChatShellCommandStable,
    sideChatDisabledReason,
    openSideChatStable,
    openSurfaceInMainView,
    sendSideChatStable,
    onConfirmRevertStable,
    onForkFromRunStable,
    onRevertTimelineTurnStable,
    onCompactContext,
    getModelDisabledReason,
    handleRuntimeModeChangeStable,
    onEnvModeChangeStable,
    onProviderModelSelectStable,
    onStartFromOriginChange,
    openProviderSetupStable,
  };
}
