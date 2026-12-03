import { ChildThreadApprovals } from "./chat/ChildThreadApprovals";
import { BotChatHeaderContent } from "../bot-collab/BotChatHeaderContent";
import { BotSettingsDialog } from "../bot-collab/BotDialogs";
import { BotClosedItemsDialog } from "../bot-collab/BotDetailsSections";
import { BotStatusBar } from "../bot-collab/BotStatusBar";
import { openBotDemand } from "../bot-collab/BotDemandCard";
import { BotThreadApprovals } from "../bot-collab/BotThreadApprovals";
import { BotComposerTakeoverNotice, BotTakeoverRailCard } from "../bot-collab/BotTakeoverSurface";
import {
  draftRuntimeModeLimitsInstance,
  draftSupportedRuntimeModes,
} from "./chat/runtimeModeConfig";
import { workspaceAreaProps } from "../lib/workspaceFocus";
import { ScrollToEndButton, WorkspaceFileDropOverlay } from "./chat/TimelineOverlays";
import {
  announcedRun,
  isDetailBehindShell,
} from "@t3tools/client-runtime/state/thread-activity-announcement";
import { ThreadFind, ThreadFindCanvas } from "./chat/ThreadFindProvider";
import { THREAD_FIND_BAR_RESERVED_HEIGHT } from "./chat/ThreadFindBar";
import { RightPanelSurfaceContent } from "./chat/RightPanelSurfaceContent";
import { ChatBannerLane } from "./chat/ChatBannerLane";
import { type ServerProvider } from "@t3tools/contracts";
import { type CSSProperties } from "react";
import { WorkspaceMutationIdContext } from "./chat/ChatMarkdownMedia";
import { isElectron } from "../env";
import { findLatestTaskList } from "../session-logic";
import { FileMetadataThreadProvider } from "../hooks/FileMetadataThreadProvider";
import { useRightPanelStore } from "../rightPanelStore";
import { ThreadPreviewMiniPlayer } from "./preview/ThreadPreviewMiniPlayer";
import { previewMiniPlayerSourceKey } from "../previewMiniPlayerStore";
import { LinkPullRequestDialogHost } from "./pullRequest/LinkPullRequestDialog";
import { BranchToolbar } from "./BranchToolbar";
import { ComposerContextPermissions } from "./ComposerContextPermissions";
import { makeWorkspaceFileDropHandlers } from "./chat/workspaceFileDrop";
import { shortcutLabelForCommand } from "../keybindings";
import { cn } from "~/lib/utils";
import { COLLAPSED_SIDEBAR_TITLEBAR_INSET_CLASS } from "~/workspaceTitlebar";
import { shouldShowInstanceBadge } from "../providerInstances";
import { ChatComposer } from "./chat/ChatComposer";
import { DraftHeroHeadline } from "./chat/DraftHeroHeadline";
import { ExpandedImageDialogHost } from "./chat/ExpandedImageDialog";
import {
  BranchRestoreConfirmHost,
  DeviceSetupDialogHost,
  PullRequestThreadDialogHost,
  RevertConfirmHost,
} from "./chat/ChatOverlayHosts";
import { ThreadTimeline } from "./chat/ThreadTimeline";
import { NativeChildWorkDialog } from "./chat/NativeChildWorkDialog";
import { ProviderSubagentBar } from "./chat/ProviderSubagentBar";
import { ChatHeader } from "./chat/ChatHeader";
import {
  PanelLayoutControls,
  type PanelLayoutControlsProps,
  RightPanelMaximizeControl,
  ThreadPanelHeaderControl,
  WorkspaceTitlebarControls,
} from "./chat/PanelLayoutControls";
import { ThreadDetailsPanel } from "./chat/ThreadDetailsPanel";
import { NoActiveThreadState } from "./NoActiveThreadState";
import { ComposerBannerStack } from "./chat/ComposerBannerStack";
import { ComposerSurface } from "./chat/ComposerSurface";
import {
  MOBILE_COMPOSER_VIEW_TRANSITION_NAME,
  MOBILE_DRAFT_HEADLINE_VIEW_TRANSITION_NAME,
} from "./chat/draftHeroTransition";
import { ThreadVisitWatermark } from "./chat/ThreadVisitWatermark";
import { ChatTerminalDrawers } from "./chat/ChatTerminalDrawers";
import { ChatRightPanel } from "./chat/ChatRightPanel";
import {
  EMPTY_USAGE_LIMIT_SOURCES,
  EMPTY_RUNS,
  EMPTY_COMPOSER_BANNER_ITEMS,
  type ChatViewProps,
  preventMiddleClickPasteOutsideEditable,
  PreviewSessionSync,
} from "./chat-view/ChatViewShared";
import { useChatRoute } from "./chat-view/useChatRoute";
import { useChatThread } from "./chat-view/useChatThread";
import { useChatWorkspace } from "./chat-view/useChatWorkspace";
import { useChatTimeline } from "./chat-view/useChatTimeline";
import { useChatPanels } from "./chat-view/useChatPanels";
import { useChatComposerLayout } from "./chat-view/useChatComposerLayout";
import { useChatComposer } from "./chat-view/useChatComposer";
import { useChatSend } from "./chat-view/useChatSend";

export default function ChatView(props: ChatViewProps) {
  const chatRoute = useChatRoute(props);
  const chatThread = useChatThread(chatRoute);
  const chatWorkspace = useChatWorkspace(chatRoute, chatThread);
  const chatTimeline = useChatTimeline(chatRoute, chatThread, chatWorkspace);
  const chatPanels = useChatPanels(chatRoute, chatThread, chatWorkspace, chatTimeline);
  const chatComposerLayout = useChatComposerLayout(
    chatRoute,
    chatThread,
    chatWorkspace,
    chatTimeline,
    chatPanels,
  );
  const chatComposer = useChatComposer(
    chatRoute,
    chatThread,
    chatWorkspace,
    chatTimeline,
    chatPanels,
    chatComposerLayout,
  );
  const chatSend = useChatSend(
    chatRoute,
    chatThread,
    chatWorkspace,
    chatTimeline,
    chatPanels,
    chatComposerLayout,
    chatComposer,
  );
  const {
    gt,
    messages,
    environmentId,
    threadId,
    routeKind,
    reserveTitleBarControlInset,
    forceExpandedMobileComposer,
    parentPanel,
    embedded,
    botCollab,
    activeBot,
    botDemands,
    botHomeThreadKey,
    isBotOwnedThread,
    canOperateThread,
    canOperateTerminal,
    draftId,
    routeThreadRef,
    routeThreadKey,
    canWriteSourceControl,
    routeThreadDetailRef,
    serverProjection,
    promptRef,
    composerRef,
    queuedRunEdit,
    composerDraftTarget,
    reportedModelSelection,
    threadSyncPhase,
    threadDetailLoading,
    threadHistoryControls,
    settings,
    timestampFormat,
    citationRequest,
    citationHistory,
    resolvedTheme,
    composerHasNonPromptContent,
    composerImagesRef,
    composerFilesRef,
    composerTerminalContextsRef,
    branchToolbarRef,
    citeAssistantTextStable,
    replyToResponseStable,
    isWorkspaceFileDragActive,
    setIsWorkspaceFileDragActive,
    feedbackUploading,
    isRevertingCheckpoint,
    workspaceLayoutElement,
    setWorkspaceLayoutElement,
    threadPanelPopoverAnchorRef,
    legendListRef,
    conversationArea,
    composerOverlayElement,
    setComposerOverlayElement,
    composerTimelineInset,
    composerReservedHeight,
    scrollToEndClearance,
    multipleModelSelections,
    setMultipleModelSelectionsStable,
  } = chatRoute;
  const {
    terminalUiState,
    isServerThread,
    activeThread,
    serverRuntime,
    runlessWorkStartedAt,
    providerSubagentStatus,
    isProviderSubagent,
    activeLatestRun,
    activeActivityRun,
    canResume,
    workflowOpening,
    parentThreadLink,
    headerParentThreadLink,
    threadErrorBannerKey,
    setThreadErrorBannerDismissTick,
    threadErrorIsServerRuntimeError,
    defaultRuntimeMode,
    runtimeMode,
    isLocalDraftThread,
    canCheckoutPullRequestIntoThread,
    activeThreadId,
    activeTerminalLabelsById,
    activeThreadRef,
    activeThreadKey,
    activeEnvironmentServerBrowser,
    browserAvailable,
    activeThreadShell,
    usageLimitRunId,
    timelineThreadError,
    timelineAnchorMessageId,
  } = chatThread;
  const {
    rightPanelState,
    shouldUsePlanSidebarSheet,
    activeRightPanelSurface,
    activePreviewState,
    resolvePreviewRuntimeTabId,
    rightPanelOpen,
    panelAnimationsActive,
    panelAnimationDurationMs,
    rightPanelPresent,
    rightPanelControlsInPanel,
    rightPanelControlsAtRoot,
    renderedRightPanelSurface,
    renderedRightPanelSurfaces,
    rightPanelMaximized,
    inlineRightPanelOwnsTitleBar,
    threadPanelPopoverHandle,
    chatCanvasStore,
    activeProjectRef,
    activeProject,
    activeProjectScripts,
    projectCloneSendBlockReason,
    activeProjectDefaultModelSelection,
    handleNewThreadInActiveProjectStable,
    activeDraftLogicalProjectKey,
    handleOpenDraftProjectSettingsStable,
    pendingFileSurfaceIds,
    handleFilePendingChangeStable,
    configuredPreviewUrls,
    activeEnvironmentUnavailableState,
    logicalProjectEnvironments,
    canAutoBalanceEnvironments,
    handlePreparedPullRequestThreadStable,
    openPullRequestDialogStable,
    serverConfig,
    gitCwd,
    providerStatuses,
    modelPickerLockedProvider,
    pullRequestsCapabilityKnown,
    supportsPullRequests,
    attachmentUploadsCapabilityKnown,
    supportsQuestionAttachments,
    supportsAttachmentUploads,
    maxFileAttachmentBytes,
    envLocked,
    canChangeEnvironment,
    loadBalancingSettings,
    providerInstanceEntries,
    selectedProviderEntry,
    activeProviderInstanceId,
    activeProviderStatus,
    activeUsageModel,
    supportsConversationRollback,
    phase,
    setThreadError,
  } = chatWorkspace;
  const {
    activePendingIsResponding,
    onRespondToApprovalStable,
    onDismissUserInputStable,
    onSelectActivePendingUserInputOptionStable,
    onChangeActivePendingUserInputCustomAnswer,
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
    openUsageLimits,
    usageLimitsOffered,
    isSendBusy,
    isCompacting,
    canSteer,
    isWorking,
    botWrapUpReadyNotice,
    activeContextWindow,
    activeWorkStartedAt,
    providerStartingRun,
    sendQueuesBehindSetup,
    setupQueueSendThreadKey,
    downloadFileAttachmentStable,
    openFileAttachmentStable,
    timelineEntriesInput,
    draftTimelineEntries,
    timelineEntries,
    displayedTimelineKey,
    displayedThreadRef,
    worktreeSetup,
    isPreparingWorktree,
    worktreeSetupBlocksSend,
    retryableWorkspacePreparationRunIds,
    onRetryWorkspacePreparationStable,
    onOpenWorktreeSetupTerminal,
    onCancelWorktreeSetupStable,
    isDraftHeroState,
    draftHeroTransitionGroupRef,
    draftHeroComposerAnchorRef,
    turnDiffSummaries,
    availableRevertTurnCounts,
    threadStartCheckpointAvailable,
    workspaceMutationId,
    workspaceRevision,
    keybindings,
    availableEditors,
    showOpenInPicker,
  } = chatTimeline;
  const {
    manualCompactionProviderAvailable,
    providerStatusDismissalKey,
    visibleProviderStatus,
    hasTimelineTopBanner,
    activeThreadWorktreePath,
    activeWorkspaceRoot,
    activeTerminalLaunchContext,
    isGitRepo,
    diffAvailable,
    showProviderSubagentBar,
    composerMounted,
    providerSubagentModelLabel,
    providerSubagentEffortLabel,
    showComposerContextStrip,
    splitTerminalShortcutLabel,
    splitTerminalVerticalShortcutLabel,
    newTerminalShortcutLabel,
    closeTerminalShortcutLabel,
    onAutoEnvironmentStable,
    autoEnvironmentLabel,
    isEnvironmentChanging,
    onEnvironmentChangeStable,
    focusComposerStable,
    scheduleComposerFocusStable,
    canInterruptRunningThread,
    onInterruptStable,
    insertArtifactTemplateStable,
    sendAppMessageStable,
    steerNextQueuedMessageStable,
    activatePanelTerminalStable,
    addTerminalContextToDraftStable,
    addTerminalSurfaceStable,
    closePanelTerminalStable,
    lastInvokedScriptByProjectId,
    runProjectScriptStable,
    runShellCommandStable,
    splitPanelTerminalStable,
    splitPanelTerminalVerticalStable,
    toggleTerminalVisibilityStable,
    saveProjectScriptStable,
    updateProjectScriptStable,
    deleteProjectScriptStable,
    canOperatePreview,
    shownPreviewMiniPlayer,
    canvasPreview,
    threadPanelPresentation,
    threadPanelOpen,
    visiblePullRequests,
    visiblePullRequestCount,
    pullRequestsSurfaceAvailable,
    linkedItemsSurfaceAvailable,
    deviceState,
    activeProjectRepository,
    linkedThreadPullRequest,
    activeRunningTurnId,
    closeRightPanelSurface,
    closeSelectedRightPanelSurfaces,
    closeOtherRightPanelSurfacesStable,
    closeRightPanelSurfacesToRightStable,
    closeAllRightPanelSurfacesStable,
    closeRightPanelSurfaceStable,
  } = chatPanels;
  const {
    showScrollToBottom,
    timelineLiveFollowEnabled,
    onComposerPageScrollKeyDownStable,
    onComposerPageScrollKeyUpStable,
    onComposerPageScrollReleaseStable,
    scrollToEnd,
    onTimelineAnchorReadyStable,
    onTimelineAnchorSizeChangedStable,
    onTimelineFooterGrowStable,
    onIsAtEndChangeStable,
    attachTimelineViewport,
    attachFollowComposerOverlay,
    canOverrideServerThreadEnvMode,
    setPendingServerThreadBranch,
    envMode,
    activeThreadBranch,
    startFromOrigin,
    workspaceModesOffered,
    localCheckoutBranchMismatch,
    publishComposerOverlayHeightStable,
    activateRightPanelSurfaceStable,
    addDeviceSurfaceStable,
    addDiffSurfaceStable,
    addFilesSurfaceStable,
    addPullRequestSurfaceStable,
    addPullRequestsSurfaceStable,
    closePreviewPanelStable,
    copyRightPanelFilePathStable,
    createBrowserSurface,
    createBrowserSurfaceStable,
    duplicateBrowserSurfaceStable,
    moveRightPanelSurfacesStable,
    onOpenToolDiffStable,
    openChangesFromThreadPanelStable,
    openFileSurfaceStable,
    toggleRightPanelMaximizedStable,
    toggleRightPanelStable,
    toggleThreadPanelStable,
    pullRequestSurfaceAvailable,
  } = chatComposerLayout;
  const {
    handleSwitchCheckoutToThreadStable,
    onOpenRelatedThreadStable,
    compactThreadUnavailable,
    compactDisabled,
    resumeCompactionTokens,
    keepFullHistory,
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
    sideChatDisabledReason,
    openSideChatStable,
    openSurfaceInMainView,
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
  } = chatComposer;
  const {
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
  } = chatSend;
  if (!activeThread) {
    return embedded ? null : <NoActiveThreadState />;
  }

  const rightPanelContent = activeThreadRef ? (
    <RightPanelSurfaceContent
      surface={renderedRightPanelSurface}
      activeSurfaceId={activeRightPanelSurface?.id ?? null}
      threadRef={activeThreadRef}
      environmentId={activeThread.environmentId}
      visible={rightPanelOpen}
      composerDraftTarget={composerDraftTarget}
      keybindings={keybindings}
      configuredPreviewUrls={configuredPreviewUrls}
      workspaceMutationId={workspaceMutationId}
      workspaceRevision={workspaceRevision.revision}
      getShortcutContext={getShortcutContextStable}
      onSendAnnotation={sendPreviewAnnotationStable}
      onCloseSurface={closeRightPanelSurface}
      sideChatParentPanel={sideChatParentPanel}
      terminal={{
        launchContext: activeTerminalLaunchContext ?? null,
        keybindings,
        onAddTerminalContext: addTerminalContextToDraftStable,
        onSplitTerminal: splitPanelTerminalStable,
        onSplitTerminalVertical: splitPanelTerminalVerticalStable,
        onNewTerminal: addTerminalSurfaceStable,
        onActiveTerminalChange: activatePanelTerminalStable,
        onCloseTerminal: closePanelTerminalStable,
        splitShortcutLabel: splitTerminalShortcutLabel ?? undefined,
        splitVerticalShortcutLabel: splitTerminalVerticalShortcutLabel ?? undefined,
        newShortcutLabel: newTerminalShortcutLabel ?? undefined,
        closeShortcutLabel: closeTerminalShortcutLabel ?? undefined,
      }}
      pullRequest={{
        capabilityKnown: pullRequestsCapabilityKnown,
        supported: supportsPullRequests,
        projectId: activeThread.projectId,
        pullRequests: visiblePullRequests,
        linkedPullRequest: linkedThreadPullRequest,
        branchPullRequest: activeThreadShell?.branchPullRequest ?? activeThread.branchPullRequest,
        onBack:
          pullRequestsSurfaceAvailable && visiblePullRequestCount > 1
            ? addPullRequestsSurfaceStable
            : undefined,
      }}
      issuesSupported={serverConfig?.environment.capabilities.issues === true}
      files={{
        projectId: activeProject?.id,
        projectName: activeProject?.title ?? null,
        workspaceRoot: activeWorkspaceRoot,
        availableEditors,
        pendingSurfaceIds: pendingFileSurfaceIds,
        onOpenFile: openFileSurfaceStable,
        onPendingChange: handleFilePendingChangeStable,
      }}
    />
  ) : null;
  const panelToggleControlProps = {
    terminalAvailable: activeProject !== null,
    terminalOpen: terminalUiState.terminalOpen,
    terminalShortcutLabel: shortcutLabelForCommand(keybindings, "terminal.toggle"),
    threadPanelOpen,
    threadPanelPresentation,
    threadPanelPopoverHandle,
    threadPanelShortcutLabel: shortcutLabelForCommand(keybindings, "threadPanel.toggle"),
    rightPanelAvailable: activeProject !== null,
    rightPanelOpen,
    rightPanelShortcutLabel: shortcutLabelForCommand(keybindings, "rightPanel.toggle"),
    onToggleTerminal: toggleTerminalVisibilityStable,
    onToggleThreadPanel: toggleThreadPanelStable,
    onToggleRightPanel: toggleRightPanelStable,
  } satisfies PanelLayoutControlsProps;
  const rightPanelMaximizeShortcutLabel = shortcutLabelForCommand(
    keybindings,
    "rightPanel.toggleMaximized",
  );
  const panelToggleControls = (
    <PanelLayoutControls
      {...panelToggleControlProps}
      showThreadPanelControl={!inlineRightPanelOwnsTitleBar}
    />
  );
  const threadPanelHeaderControl = <ThreadPanelHeaderControl {...panelToggleControlProps} />;
  const panelLayoutControls = (
    <WorkspaceTitlebarControls
      showMaximizeControl={!shouldUsePlanSidebarSheet}
      rightPanelOpen={rightPanelOpen}
      animationsActive={panelAnimationsActive}
      maximized={rightPanelMaximized}
      onToggleMaximized={toggleRightPanelMaximizedStable}
      maximizeShortcutLabel={rightPanelMaximizeShortcutLabel}
    >
      {panelToggleControls}
    </WorkspaceTitlebarControls>
  );

  const workspaceFileDropHandlers = makeWorkspaceFileDropHandlers({
    setDragActive: setIsWorkspaceFileDragActive,
    addFiles: addDroppedFilesToComposer,
    addFolders: addDroppedFoldersToComposer,
  });

  const content = (
    <div
      ref={setWorkspaceLayoutElement}
      data-bot-accent={activeBot?.avatar.color}
      className="relative flex min-h-0 min-w-0 flex-1 overflow-hidden bg-background"
    >
      {embedded ? null : (
        <DeviceSetupDialogHost
          threadKey={activeThreadKey}
          threadRef={activeThreadRef}
          state={deviceState}
        />
      )}
      {rightPanelControlsAtRoot && !embedded ? panelLayoutControls : null}
      <div
        className={cn(
          "flex min-h-0 min-w-0 flex-col overflow-x-hidden",
          rightPanelMaximized ? "w-0 flex-none" : "flex-1",
        )}
        data-chat-column-maximized-away={rightPanelMaximized ? "true" : "false"}
        data-chat-column
        style={
          {
            "--chat-header-height": embedded ? "0px" : "var(--workspace-topbar-height)",
          } as CSSProperties
        }
        inert={rightPanelMaximized}
        onMouseUp={preventMiddleClickPasteOutsideEditable}
      >
        {embedded ? null : (
          <header
            ref={threadPanelPopoverAnchorRef}
            data-chat-header
            className={cn(
              "relative bg-background [[data-panel-animations=true]_&]:motion-safe:transition-[padding-left] [[data-panel-animations=true]_&]:motion-safe:duration-(--panel-animation-duration) [[data-panel-animations=true]_&]:motion-safe:ease-out",
              isElectron
                ? cn(
                    "drag-region flex h-[var(--workspace-topbar-height)] min-h-[var(--workspace-topbar-height)] shrink-0 items-center px-3 sm:px-5",
                    reserveTitleBarControlInset &&
                      !inlineRightPanelOwnsTitleBar &&
                      "wco:pr-(--workspace-native-controls-inset)",
                  )
                : "flex h-[var(--workspace-topbar-height)] min-h-[var(--workspace-topbar-height)] shrink-0 items-center pl-(--workspace-gutter-start) pr-(--workspace-gutter-end)",
              COLLAPSED_SIDEBAR_TITLEBAR_INSET_CLASS,
            )}
          >
            {isElectron && rightPanelControlsAtRoot ? (
              <span
                aria-hidden
                className="pointer-events-none fixed top-[var(--workspace-controls-top)] right-[var(--workspace-controls-right)] h-[var(--workspace-topbar-height)] w-28 [-webkit-app-region:no-drag]"
              />
            ) : null}
            {!rightPanelControlsAtRoot && !rightPanelControlsInPanel ? panelLayoutControls : null}
            {inlineRightPanelOwnsTitleBar ? threadPanelHeaderControl : null}
            <ChatHeader
              activeThreadEnvironmentId={activeThread.environmentId}
              activeThreadId={activeThread.id}
              isServerThread={isServerThread}
              activeThreadTitle={activeThread.title}
              activeThreadLinkOrigin={activeThreadShell?.linkOrigin?.label ?? null}
              activeProject={activeProject ?? null}
              parentThreadLink={headerParentThreadLink}
              onOpenThread={onOpenRelatedThreadStable}
              rightPanelOpen={inlineRightPanelOwnsTitleBar}
              onNewThreadInProject={handleNewThreadInActiveProjectStable}
              {...(activeDraftLogicalProjectKey
                ? { onOpenProjectSettings: handleOpenDraftProjectSettingsStable }
                : {})}
              {...(threadFindEnabled ? { onFindInThread: openThreadFindStable } : {})}
              {...(activeBot
                ? {
                    botHeader: <BotChatHeaderContent bot={activeBot} isWorking={isWorking} />,
                  }
                : {})}
            />
          </header>
        )}

        <div className="relative flex min-h-0 min-w-0 flex-1">
          <ThreadFindCanvas
            findOptions={{
              skills: timelineSkills,
              progressive: serverConfig?.threadFindProgressive === true,
              thread: activeThreadRef,
              enabled: threadFindEnabled,
            }}
            store={chatCanvasStore}
            rightPanelOpen={rightPanelOpen}
            threadRef={activeThreadRef}
            preview={canvasPreview}
            detailsCardTopInset={isThreadFindActive ? THREAD_FIND_BAR_RESERVED_HEIGHT : 0}
            composerOverlayElement={isDraftHeroState ? null : composerOverlayElement}
            data-chat-workspace-drop-target="true"
            onDragEnter={workspaceFileDropHandlers.onDragEnter}
            onDragOver={workspaceFileDropHandlers.onDragOver}
            onDragLeave={workspaceFileDropHandlers.onDragLeave}
            onDrop={workspaceFileDropHandlers.onDrop}
          >
            <ThreadFind onClose={focusComposerStable} />
            {isWorkspaceFileDragActive ? <WorkspaceFileDropOverlay /> : null}
            <ChatBannerLane
              environmentId={activeThread.environmentId}
              providerStatus={visibleProviderStatus}
              providerStatusDismissalKey={providerStatusDismissalKey}
              onOpenProviderSetup={openProviderSetupStable}
              threadId={activeThread.id}
              threadError={timelineThreadError}
              threadErrorClass={
                threadErrorIsServerRuntimeError ? (serverRuntime?.lastErrorClass ?? null) : null
              }
              threadErrorCode={
                threadErrorIsServerRuntimeError ? (serverRuntime?.lastErrorCode ?? null) : null
              }
              threadErrorBannerKey={threadErrorBannerKey}
              setThreadError={setThreadError}
              setThreadErrorBannerDismissTick={setThreadErrorBannerDismissTick}
            />
            {activeBot && botHomeThreadKey ? (
              <BotStatusBar
                demands={botDemands.all}
                accentColor={activeBot.avatar.color}
                onOpenDemand={(demand) => openBotDemand(environmentId, botHomeThreadKey, demand)}
              />
            ) : null}
            <div
              {...conversationArea}
              className="relative flex min-h-0 flex-1 flex-col bg-background"
            >
              <WorkspaceMutationIdContext value={workspaceMutationId}>
                <ThreadTimeline
                  pendingApprovals={pendingApprovals}
                  heldApprovalRequestIds={heldApprovalRequestIds}
                  respondingRequestIds={respondingRequestIds}
                  onRespondToApproval={onRespondToApprovalStable}
                  canOperateThread={canOperateThread}
                  threadDetailRef={routeThreadDetailRef}
                  entriesInput={timelineEntriesInput}
                  draftEntries={isServerThread ? null : draftTimelineEntries}
                  activeThreadKey={activeThreadKey}
                  syncing={threadSyncPhase !== null}
                  detailLoading={threadDetailLoading}
                  citationRequest={citationRequest}
                  citationHistory={citationHistory}
                  onCiteAssistantText={citeAssistantTextStable}
                  onReplyToResponse={replyToResponseStable}
                  {...(activeProject && !runsOutsideHostCheckout
                    ? { onRunShellCommand: parentPanel?.runShellCommand ?? runShellCommandStable }
                    : {})}
                  isWorking={isWorking}
                  runlessWorkActive={runlessWorkStartedAt !== null}
                  isCompacting={isCompacting}
                  awaitingUser={
                    activePendingApproval !== null
                      ? "approval"
                      : activePendingUserInput !== null ||
                          // A secret request has no runtime request; the shell carries it.
                          (!isBotOwnedThread && activeThreadShell?.hasPendingUserInput === true)
                        ? "input"
                        : null
                  }
                  awaitingRequestId={
                    activePendingApproval?.requestId ?? activePendingUserInput?.requestId ?? null
                  }
                  activeTurnStartedAt={activeWorkStartedAt}
                  providerStartingLabel={
                    providerStartingRun?.providerStartingLabelMsg
                      ? messages(providerStartingRun.providerStartingLabelMsg)
                      : null
                  }
                  providerStarting={
                    providerStartingRun?.providerStartingLabelMsg
                      ? (providerStartingRun.providerStarting ?? null)
                      : null
                  }
                  worktreeSetup={worktreeSetup}
                  onCancelWorktreeSetup={onCancelWorktreeSetupStable}
                  retryableWorkspacePreparationRunIds={retryableWorkspacePreparationRunIds}
                  onRetryWorkspacePreparation={onRetryWorkspacePreparationStable}
                  {...(draftId
                    ? { onWorktreeSetupWorkLocally: onWorktreeSetupWorkLocallyStable }
                    : {})}
                  {...(onOpenWorktreeSetupTerminal ? { onOpenWorktreeSetupTerminal } : {})}
                  isPreparingWorktree={isPreparingWorktree}
                  footer={timelineFooter}
                  listRef={legendListRef}
                  runs={serverProjection?.runs ?? []}
                  latestRun={activeActivityRun}
                  usageLimitRunId={usageLimitRunId}
                  announcedRun={announcedRun(activeActivityRun, serverProjection?.runs ?? [])}
                  detailBehindShell={isDetailBehindShell(
                    activeLatestRun,
                    activeThreadShell?.latestRun ?? null,
                  )}
                  runningRunId={activeRunningTurnId}
                  turnDiffSummaries={turnDiffSummaries}
                  activeThreadEnvironmentId={
                    displayedThreadRef?.environmentId ?? activeThread.environmentId
                  }
                  routeThreadKey={displayedTimelineKey}
                  displayThreadKey={displayedTimelineKey}
                  announceTurnStatus={!isProviderSubagent}
                  onOpenToolDiff={parentPanel?.openToolDiff ?? onOpenToolDiffStable}
                  // A fork would promote the side chat.
                  {...(embedded ? {} : { onForkFromRun: onForkFromRunStable })}
                  onOpenThread={onOpenRelatedThreadStable}
                  parentThreadLink={parentThreadLink}
                  workflowOpening={workflowOpening}
                  supportsConversationRollback={supportsConversationRollback}
                  threadStartCheckpointAvailable={threadStartCheckpointAvailable}
                  availableRevertTurnCounts={availableRevertTurnCounts}
                  onRevertToTurnCount={onRevertTimelineTurnStable}
                  onUseArtifactTemplate={insertArtifactTemplateStable}
                  onSendAppMessage={sendAppMessageStable}
                  isRevertingCheckpoint={isRevertingCheckpoint}
                  onImageExpand={onExpandTimelineImageStable}
                  onFileOpen={openFileAttachmentStable}
                  onFileDownload={downloadFileAttachmentStable}
                  markdownCwd={gitCwd ?? undefined}
                  resolvedTheme={resolvedTheme}
                  timestampFormat={timestampFormat}
                  workspaceRoot={activeWorkspaceRoot}
                  skills={timelineSkills}
                  anchorMessageId={timelineAnchorMessageId}
                  onAnchorReady={onTimelineAnchorReadyStable}
                  onAnchorSizeChanged={onTimelineAnchorSizeChangedStable}
                  contentInsetEndAdjustment={composerTimelineInset}
                  liveFollowEnabled={timelineLiveFollowEnabled}
                  onIsAtEndChange={onIsAtEndChangeStable}
                  onViewportAttach={attachTimelineViewport}
                  onFooterGrow={onTimelineFooterGrowStable}
                  hideEmptyPlaceholder={isDraftHeroState || threadDetailLoading}
                  emptyPlaceholderInset={composerReservedHeight}
                  topFadeEnabled={!hasTimelineTopBanner}
                  {...(threadHistoryControls === undefined
                    ? {}
                    : { historyControls: threadHistoryControls })}
                  {...(activeBot
                    ? {
                        botId: activeBot.id,
                        botName: activeBot.name,
                        botTimelineRecords: botCollab.snapshot.timelineRecords,
                        botMemoryBatches: botCollab.snapshot.memoryBatches,
                        botPeerRequests: botCollab.snapshot.peerRequests,
                        botTasks: botCollab.snapshot.tasks,
                        botItemRunLinks: botCollab.snapshot.itemRunLinks,
                        botDemands: botDemands.all.filter(
                          (demand) => demand.inChat || demand.decision !== null,
                        ),
                        ...(botHomeThreadKey ? { botHomeThreadKey } : {}),
                        botMemoryLines: botCollab.snapshot.memoryLines,
                        bots: botCollab.snapshot.bots,
                        undoingBotMemoryBatchId,
                        onUndoBotMemoryBatch: handleUndoBotMemoryBatchStable,
                        onOpenBotPeerThread: handleOpenBotPeerThreadStable,
                        // Embedded views mount neither dialog, so their entries stay hidden.
                        ...(embedded
                          ? {}
                          : {
                              onOpenBotMemory: openBotMemoryStable,
                              onOpenBotClosedItems: openBotClosedItemsStable,
                            }),
                      }
                    : {})}
                />
              </WorkspaceMutationIdContext>

              {showScrollToBottom && !isThreadFindActive && (
                <ScrollToEndButton
                  bottom={scrollToEndClearance + 4}
                  summary={scrollToEndSummary}
                  onScrollToEnd={() => scrollToEnd(true)}
                />
              )}
            </div>

            <div
              {...workspaceAreaProps(
                "composer",
                2,
                showProviderSubagentBar ? "Subagent" : undefined,
              )}
              ref={(overlay: HTMLDivElement | null) => {
                setComposerOverlayElement(overlay);
                attachFollowComposerOverlay(overlay);
              }}
              inert={isRevertingCheckpoint}
              data-chat-composer-overlay="true"
              className={
                isDraftHeroState
                  ? "pointer-events-none absolute inset-0 z-20 flex flex-col before:basis-[max(0px,calc(50%-5rem))] *:shrink-0 [@media(max-height:34rem)]:before:basis-[max(0px,calc(100%-12rem))]"
                  : "pointer-events-none absolute inset-x-0 bottom-0 z-20 pt-1.5 sm:pt-2"
              }
            >
              <div ref={draftHeroTransitionGroupRef} className="chat-composer-lane w-full">
                <div
                  data-chat-composer-stack="true"
                  className="group/composer-stack pointer-events-auto relative z-10 mx-auto w-full max-w-(--chat-content-max-width)"
                >
                  {isDraftHeroState ? (
                    <div className="absolute inset-x-0 bottom-full">
                      <div
                        className="pb-4 group-has-data-[composer-shoulder-tab]/composer-stack:pb-0"
                        style={
                          forceExpandedMobileComposer
                            ? { viewTransitionName: MOBILE_DRAFT_HEADLINE_VIEW_TRANSITION_NAME }
                            : undefined
                        }
                      >
                        <DraftHeroHeadline
                          draftId={draftId}
                          activeProjectRef={activeProjectRef}
                          activeProjectTitle={activeProject?.title ?? null}
                        />
                      </div>
                    </div>
                  ) : null}
                  <div
                    ref={draftHeroComposerAnchorRef}
                    className="relative z-10"
                    style={
                      forceExpandedMobileComposer
                        ? { viewTransitionName: MOBILE_COMPOSER_VIEW_TRANSITION_NAME }
                        : undefined
                    }
                  >
                    {isBotOwnedThread ? null : (
                      <>
                        <ChildThreadApprovals threadRef={activeThreadRef} />
                        <BotThreadApprovals threadRef={activeThreadRef} />
                      </>
                    )}
                    {activeBot && botHomeThreadKey ? (
                      <BotComposerTakeoverNotice
                        environmentId={activeThread.environmentId}
                        demands={botDemands.listed}
                        homeThreadKey={botHomeThreadKey}
                      />
                    ) : null}
                    <div className="relative">
                      <ComposerSurface.Shell contextRow={showComposerContextStrip}>
                        <ComposerSurface.Host
                          inert={queuedRunEdit.isSaving}
                          aria-busy={queuedRunEdit.isSaving}
                        >
                          <div className="relative z-10">
                            {showProviderSubagentBar ? (
                              <ProviderSubagentBar
                                provider={selectedProviderEntry ?? null}
                                showInstanceBadge={
                                  selectedProviderEntry !== undefined &&
                                  shouldShowInstanceBadge(
                                    selectedProviderEntry,
                                    providerInstanceEntries,
                                  )
                                }
                                modelLabel={providerSubagentModelLabel}
                                effortLabel={providerSubagentEffortLabel}
                                status={providerSubagentStatus}
                                onOpenParent={parentThreadLink?.open ?? null}
                                actions={
                                  selectedProviderEntry?.driverKind === "antigravity" ? (
                                    <NativeChildWorkDialog
                                      environmentId={environmentId}
                                      threadId={threadId}
                                    />
                                  ) : null
                                }
                              />
                            ) : null}
                            {!composerMounted ? null : (
                              <ChatComposer
                                canOperateThread={canOperateThread}
                                reportedModelSelection={reportedModelSelection}
                                multipleModelSelections={multipleModelSelections}
                                supportsMultipleModels={
                                  serverConfig?.environment.capabilities
                                    .requiredWorktreeBootstrap === true
                                }
                                onMultipleModelSelectionsChange={setMultipleModelSelectionsStable}
                                composerRef={composerRef}
                                composerDraftTarget={composerDraftTarget}
                                environmentId={environmentId}
                                attachmentUploadsCapabilityKnown={attachmentUploadsCapabilityKnown}
                                supportsAttachmentUploads={supportsAttachmentUploads}
                                supportsQuestionAttachments={supportsQuestionAttachments}
                                maxFileAttachmentBytes={maxFileAttachmentBytes}
                                routeKind={routeKind}
                                routeThreadRef={routeThreadRef}
                                draftId={draftId}
                                activeThreadId={activeThreadId}
                                activeThread={activeThread}
                                activeThreadRuns={serverProjection?.runs ?? EMPTY_RUNS}
                                promptHistoryEntries={timelineEntries}
                                forceExpandedOnMobile={
                                  forceExpandedMobileComposer && isDraftHeroState
                                }
                                projectSelectionRequired={
                                  isLocalDraftThread && activeProject === null
                                }
                                phase={phase}
                                canSteer={canSteer}
                                canInterrupt={canInterruptRunningThread}
                                isSendBusy={
                                  (isSendBusy && !sendQueuesBehindSetup) ||
                                  (setupQueueSendThreadKey !== null &&
                                    setupQueueSendThreadKey === activeThreadKey) ||
                                  queuedRunEdit.isSaving ||
                                  isResuming
                                }
                                canResume={canResume}
                                isRevertingCheckpoint={isRevertingCheckpoint}
                                sendDisabledReason={
                                  !canOperateThread
                                    ? gt("This connection cannot change threads.")
                                    : isEnvironmentChanging
                                      ? gt("Preparing machine")
                                      : isRevertingCheckpoint
                                        ? gt("Rewinding conversation")
                                        : feedbackUploading
                                          ? gt("Sending feedback")
                                          : threadDetailLoading
                                            ? gt("Messages loading")
                                            : worktreeSetupBlocksSend
                                              ? gt("Preparing worktree")
                                              : projectCloneSendBlockReason
                                }
                                isPreparingWorktree={isPreparingWorktree && !sendQueuesBehindSetup}
                                bannerItems={
                                  isDraftHeroState || composerBannerItems.length === 0
                                    ? EMPTY_COMPOSER_BANNER_ITEMS
                                    : composerBannerItems
                                }
                                resumeCompactionTokens={resumeCompactionTokens}
                                keepFullHistory={keepFullHistory}
                                onToggleKeepFullHistory={toggleKeepFullHistoryStable}
                                sideChatAvailable={sideChat.available}
                                sideChatDisabledReason={sideChatDisabledReason}
                                isBotThread={activeBot !== null}
                                onFreshSession={
                                  freshSessionCommandAvailable ? armFreshSessionStable : undefined
                                }
                                onUsageLimitsCommand={
                                  usageLimitsOffered &&
                                  usageLimitsKey !== null &&
                                  !composerHasNonPromptContent
                                    ? openUsageLimits
                                    : undefined
                                }
                                environmentUnavailable={activeEnvironmentUnavailableState}
                                activePendingApproval={activePendingApproval}
                                pendingApprovals={pendingApprovals}
                                onHeldRequestIdsChange={onHeldRequestIdsChange}
                                pendingUserInputs={pendingUserInputs}
                                activePendingIsResponding={activePendingIsResponding}
                                respondingRequestIds={respondingRequestIds}
                                runtimeMode={runtimeMode}
                                defaultRuntimeMode={defaultRuntimeMode}
                                lockedProvider={modelPickerLockedProvider}
                                providerStatuses={providerStatuses as ServerProvider[]}
                                providerCatalogKnown={serverConfig !== null}
                                activeProjectDefaultModelSelection={
                                  activeProjectDefaultModelSelection
                                }
                                activeThreadModelSelection={activeThread?.modelSelection}
                                activeProjectId={activeProject?.id ?? null}
                                projectName={activeProject?.title}
                                compactThreadUnavailable={compactThreadUnavailable}
                                compactDisabled={compactDisabled}
                                resolvedTheme={resolvedTheme}
                                settings={settings}
                                keybindings={keybindings}
                                getShortcutContext={getShortcutContextStable}
                                terminalOpen={Boolean(terminalUiState.terminalOpen)}
                                gitCwd={gitCwd}
                                pullRequestProjectId={
                                  supportsPullRequests ? (activeProject?.id ?? null) : null
                                }
                                pullRequestRepository={
                                  supportsPullRequests ? activeProjectRepository : null
                                }
                                threadPullRequests={
                                  (activeThreadShell ?? activeThread)?.pullRequests
                                }
                                onComposerOverlayHeightChange={publishComposerOverlayHeightStable}
                                permissionsShownInStrip={
                                  showComposerContextStrip && !isServerThread && !isBotOwnedThread
                                }
                                hidePermissions={isBotOwnedThread}
                                {...(activeBot
                                  ? {
                                      placeholderOverride: gt(
                                        "Assign a task or ask about its work…",
                                      ),
                                    }
                                  : {})}
                                promptRef={promptRef}
                                composerImagesRef={composerImagesRef}
                                composerFilesRef={composerFilesRef}
                                composerTerminalContextsRef={composerTerminalContextsRef}
                                onPageScrollKeyDown={onComposerPageScrollKeyDownStable}
                                onPageScrollKeyUp={onComposerPageScrollKeyUpStable}
                                onPageScrollRelease={onComposerPageScrollReleaseStable}
                                onCompactContext={onComposerCompactContextStable}
                                onSend={onComposerSendStable}
                                onSteerNextQueuedMessage={steerNextQueuedMessageStable}
                                captureDetachedSend={captureDetachedSend}
                                onResume={onComposerResumeStable}
                                onInterrupt={onInterruptStable}
                                onSelectActivePendingUserInputOption={
                                  onSelectActivePendingUserInputOptionStable
                                }
                                onAdvanceActivePendingUserInput={
                                  onAdvanceActivePendingUserInputStable
                                }
                                onDismissActivePendingUserInput={onDismissUserInputStable}
                                onPreviousActivePendingUserInputQuestion={
                                  onPreviousActivePendingUserInputQuestionStable
                                }
                                onChangeActivePendingUserInputCustomAnswer={
                                  onChangeActivePendingUserInputCustomAnswer
                                }
                                onProviderModelSelect={onProviderModelSelectStable}
                                onOpenProviderSetup={openProviderSetupStable}
                                getModelDisabledReason={getModelDisabledReason}
                                handleRuntimeModeChange={handleRuntimeModeChangeStable}
                                focusComposer={focusComposerStable}
                                scheduleComposerFocus={scheduleComposerFocusStable}
                                setThreadError={setThreadError}
                                onExpandImage={onExpandTimelineImageStable}
                                onFileOpen={openFileAttachmentStable}
                                editingQueuedAttachments={queuedRunEdit.editingAttachments}
                                removedEditingQueuedAttachments={
                                  queuedRunEdit.removedEditingAttachments
                                }
                                onRemoveEditingQueuedAttachment={
                                  queuedRunEdit.removeEditingAttachment
                                }
                                onRestoreEditingQueuedAttachment={
                                  queuedRunEdit.restoreEditingAttachment
                                }
                                canMoveEditingQueuedMessageToStash={
                                  queuedRunEdit.canMoveEditToStash
                                }
                                onMoveEditingQueuedMessageToStash={queuedRunEdit.removeEditedRun}
                              />
                            )}
                          </div>
                        </ComposerSurface.Host>
                        <div className="min-h-0">
                          <div
                            data-terminal-open={terminalUiState.terminalOpen ? "true" : undefined}
                            className="relative z-0"
                          >
                            {showComposerContextStrip && (
                              <div className="pointer-events-auto">
                                <BranchToolbar
                                  forceNewWorktree={multipleModelSelections !== null}
                                  ref={branchToolbarRef}
                                  environmentId={activeThread.environmentId}
                                  threadId={activeThread.id}
                                  projectId={activeThread.projectId}
                                  worktreePath={activeThread.worktreePath}
                                  isServerThread={isServerThread}
                                  showGitControls={workspaceModesOffered}
                                  showBranchControls={isGitRepo}
                                  {...(routeKind === "draft" && draftId ? { draftId } : {})}
                                  onEnvModeChange={onEnvModeChangeStable}
                                  startFromOrigin={startFromOrigin}
                                  onStartFromOriginChange={onStartFromOriginChange}
                                  envMode={envMode}
                                  {...(canOverrideServerThreadEnvMode
                                    ? {
                                        activeThreadBranchOverride: activeThreadBranch,
                                        onActiveThreadBranchOverrideChange:
                                          setPendingServerThreadBranch,
                                      }
                                    : {})}
                                  envLocked={envLocked}
                                  onComposerFocusRequest={scheduleComposerFocusStable}
                                  {...(canCheckoutPullRequestIntoThread
                                    ? { onCheckoutPullRequestRequest: openPullRequestDialogStable }
                                    : {})}
                                  {...(canChangeEnvironment
                                    ? { onEnvironmentChange: onEnvironmentChangeStable }
                                    : {})}
                                  autoEnvironmentLabel={autoEnvironmentLabel}
                                  onAutoEnvironment={
                                    draftId &&
                                    !envLocked &&
                                    canAutoBalanceEnvironments &&
                                    loadBalancingSettings.loadBalancingEnabled
                                      ? onAutoEnvironmentStable
                                      : undefined
                                  }
                                  availableEnvironments={logicalProjectEnvironments}
                                  {...(isServerThread
                                    ? {}
                                    : {
                                        trailing: (
                                          <ComposerContextPermissions
                                            environmentId={environmentId}
                                            runtimeMode={runtimeMode}
                                            supportedRuntimeModes={draftSupportedRuntimeModes(
                                              activeProviderStatus?.supportedRuntimeModes,
                                              multipleModelSelections,
                                              providerStatuses,
                                            )}
                                            instanceId={draftRuntimeModeLimitsInstance(
                                              activeProviderStatus?.instanceId,
                                              multipleModelSelections,
                                            )}
                                            cwd={gitCwd}
                                            onRuntimeModeChange={handleRuntimeModeChangeStable}
                                          />
                                        ),
                                      })}
                                />
                              </div>
                            )}
                          </div>
                        </div>
                      </ComposerSurface.Shell>
                      {isDraftHeroState && composerBannerItems.length > 0 ? (
                        // Out of flow, like the headline, so a notice never moves the centered composer.
                        // Short windows keep the notice in flow so it can use the space above.
                        <div className="absolute inset-x-0 top-full flex flex-col gap-1 pt-4 [@media(max-height:34rem)]:static">
                          <ComposerBannerStack items={composerBannerItems} detached />
                        </div>
                      ) : null}
                    </div>
                    <div
                      aria-hidden
                      className="h-[calc(env(safe-area-inset-bottom)+1rem)] sm:h-[calc(env(safe-area-inset-bottom)+1.25rem)]"
                    />
                  </div>
                </div>
              </div>
            </div>

            {canOperatePreview && activeThreadRef && activeEnvironmentServerBrowser && !embedded ? (
              <PreviewSessionSync threadRef={activeThreadRef} />
            ) : null}
            {activeThreadRef && shownPreviewMiniPlayer && !embedded ? (
              <ThreadPreviewMiniPlayer
                key={`${activeThreadKey}:${previewMiniPlayerSourceKey(shownPreviewMiniPlayer.source)}`}
                threadRef={activeThreadRef}
                miniPlayer={shownPreviewMiniPlayer}
              />
            ) : null}

            {embedded ? null : (
              <>
                <BranchRestoreConfirmHost
                  threadKey={activeThreadKey}
                  threadBranch={localCheckoutBranchMismatch?.threadBranch ?? ""}
                  canWriteSourceControl={canWriteSourceControl}
                  onConfirm={handleSwitchCheckoutToThreadStable}
                />

                <ThreadDetailsPanel
                  anchor={threadPanelPopoverAnchorRef}
                  handle={threadPanelPopoverHandle}
                  forceNewWorktree={multipleModelSelections !== null}
                  environmentId={activeThread.environmentId}
                  threadId={activeThread.id}
                  projectId={activeThread.projectId}
                  worktreePath={activeThread.worktreePath}
                  isServerThread={isServerThread}
                  {...(draftId ? { draftId } : {})}
                  composerDraftTarget={composerDraftTarget}
                  activeProjectName={activeProject?.title}
                  activeProjectScripts={activeProject ? activeProjectScripts : undefined}
                  preferredScriptId={
                    activeProject ? (lastInvokedScriptByProjectId[activeProject.id] ?? null) : null
                  }
                  keybindings={keybindings}
                  availableEditors={availableEditors}
                  showOpenInPicker={showOpenInPicker}
                  openInShortcutEnabled={
                    !(
                      rightPanelOpen &&
                      renderedRightPanelSurface?.kind === "file" &&
                      renderedRightPanelSurface.attachment === undefined
                    )
                  }
                  gitCwd={gitCwd}
                  workspaceMutationId={workspaceRevision.revision}
                  isGitRepo={isGitRepo}
                  offersWorkspaceModes={workspaceModesOffered}
                  envLocked={envLocked}
                  availableEnvironments={logicalProjectEnvironments}
                  autoEnvironmentLabel={autoEnvironmentLabel}
                  onAutoEnvironment={
                    draftId &&
                    !envLocked &&
                    canAutoBalanceEnvironments &&
                    loadBalancingSettings.loadBalancingEnabled
                      ? onAutoEnvironmentStable
                      : undefined
                  }
                  {...(canChangeEnvironment
                    ? { onEnvironmentChange: onEnvironmentChangeStable }
                    : {})}
                  onEnvModeChange={onEnvModeChangeStable}
                  envMode={envMode}
                  {...(canOverrideServerThreadEnvMode
                    ? {
                        activeThreadBranchOverride: activeThreadBranch,
                        onActiveThreadBranchOverrideChange: setPendingServerThreadBranch,
                      }
                    : {})}
                  startFromOrigin={startFromOrigin}
                  onStartFromOriginChange={onStartFromOriginChange}
                  {...(canCheckoutPullRequestIntoThread
                    ? { onCheckoutPullRequestRequest: openPullRequestDialogStable }
                    : {})}
                  onComposerFocusRequest={scheduleComposerFocusStable}
                  {...(isGitRepo ? { onOpenChanges: openChangesFromThreadPanelStable } : {})}
                  onRunProjectScript={runProjectScriptStable}
                  onAddProjectScript={saveProjectScriptStable}
                  onUpdateProjectScript={updateProjectScriptStable}
                  onDeleteProjectScript={deleteProjectScriptStable}
                  usage={{
                    providerInstanceId: activeProviderInstanceId,
                    model: activeUsageModel,
                    providers: providerStatuses,
                    sources: serverConfig?.usageLimitSources ?? EMPTY_USAGE_LIMIT_SOURCES,
                    contextWindow: activeContextWindow,
                  }}
                  onCompactContext={
                    !activeBot && manualCompactionProviderAvailable && !compactDisabled
                      ? onCompactContext
                      : undefined
                  }
                  taskList={findLatestTaskList(serverProjection)}
                  {...(activeBot
                    ? {
                        bot: {
                          record: activeBot,
                          demands: botDemands.listed,
                          homeThreadKey: botHomeThreadKey ?? "",
                          patrolNextRunAt:
                            botCollab.snapshot.patrolNextRunByBotId?.[activeBot.id] ?? null,
                          wrapUpReady: botWrapUpReadyNotice,
                          isWorking,
                          onOpenSettings: openBotSettingsStable,
                        },
                      }
                    : {})}
                />
                {activeBot && botHomeThreadKey ? (
                  <BotTakeoverRailCard
                    environmentId={activeThread.environmentId}
                    bot={activeBot}
                    demands={botDemands.listed}
                    homeThreadKey={botHomeThreadKey}
                  />
                ) : null}

                <PullRequestThreadDialogHost
                  threadKey={activeThreadKey}
                  environmentId={activeThread.environmentId}
                  threadId={activeThread.id}
                  cwd={activeProject?.workspaceRoot ?? null}
                  onPrepared={handlePreparedPullRequestThreadStable}
                />
              </>
            )}
          </ThreadFindCanvas>
        </div>

        {embedded ? null : (
          <ChatTerminalDrawers
            activeThreadKey={activeThreadKey}
            activeTerminalOpen={Boolean(terminalUiState.terminalOpen)}
            composerHeight={composerReservedHeight}
            launchContext={activeTerminalLaunchContext ?? null}
            splitShortcutLabel={splitTerminalShortcutLabel ?? undefined}
            splitVerticalShortcutLabel={splitTerminalVerticalShortcutLabel ?? undefined}
            newShortcutLabel={newTerminalShortcutLabel ?? undefined}
            closeShortcutLabel={closeTerminalShortcutLabel ?? undefined}
            keybindings={keybindings}
            onAddTerminalContext={addTerminalContextToDraftStable}
          />
        )}
      </div>

      {rightPanelPresent && activeThreadRef && !embedded ? (
        <ChatRightPanel
          ref={rightPanelTabsRef}
          sheet={shouldUsePlanSidebarSheet}
          workspaceLayoutElement={workspaceLayoutElement}
          widthStorageKey={`t3code:preview-panel-width:${activeThreadKey}`}
          sheetAnimationDurationMs={panelAnimationsActive ? panelAnimationDurationMs : 0}
          onCloseSheet={closePreviewPanelStable}
          open={rightPanelOpen}
          keybindings={keybindings}
          getShortcutContext={getShortcutContextStable}
          maximized={rightPanelMaximized}
          layoutControls={
            rightPanelOpen ? (
              <div className="mr-px flex items-center gap-1">
                <RightPanelMaximizeControl
                  maximized={rightPanelMaximized}
                  onToggle={toggleRightPanelMaximizedStable}
                  shortcutLabel={rightPanelMaximizeShortcutLabel}
                />
                {panelToggleControls}
              </div>
            ) : null
          }
          surfaces={renderedRightPanelSurfaces}
          selectionScope={activeThreadKey}
          environmentId={activeThreadRef.environmentId}
          activeSurfaceId={renderedRightPanelSurface?.id ?? null}
          pendingSurfaceIds={pendingFileSurfaceIds}
          previewSessions={activePreviewState.sessions}
          desktopByTabId={activePreviewState.desktopByTabId}
          previewRuntimeTabId={resolvePreviewRuntimeTabId}
          terminalLabelsById={activeTerminalLabelsById}
          transientSurfaceIds={rightPanelState.transientSurfaceIds}
          onKeepSurface={(surfaceId) =>
            useRightPanelStore.getState().keepSurface(activeThreadRef, surfaceId)
          }
          onActivate={activateRightPanelSurfaceStable}
          onCloseSurface={closeRightPanelSurfaceStable}
          onCloseSelectedSurfaces={closeSelectedRightPanelSurfaces}
          onOpenInMainView={openSurfaceInMainView}
          onRenameDevice={(surfaceId, title) => {
            if (activeThreadRef)
              useRightPanelStore.getState().renameDevice(activeThreadRef, surfaceId, title);
          }}
          onCloseOtherSurfaces={closeOtherRightPanelSurfacesStable}
          onCloseSurfacesToRight={closeRightPanelSurfacesToRightStable}
          onCloseAllSurfaces={closeAllRightPanelSurfacesStable}
          onMoveSurfaces={moveRightPanelSurfacesStable}
          onCopyFilePath={copyRightPanelFilePathStable}
          onAddBrowser={() => createBrowserSurface()}
          onAddBrowserInProfile={createBrowserSurfaceStable}
          onDuplicateBrowser={duplicateBrowserSurfaceStable}
          onAddTerminal={addTerminalSurfaceStable}
          onAddDiff={addDiffSurfaceStable}
          onAddFiles={addFilesSurfaceStable}
          onAddPullRequest={addPullRequestSurfaceStable}
          onAddPullRequests={addPullRequestsSurfaceStable}
          onAddDevice={addDeviceSurfaceStable}
          onAddSideChat={sideChatsOffered ? openSideChatStable : undefined}
          browserAvailable={canOperatePreview && browserAvailable}
          terminalAvailable={activeProject !== null && canOperateTerminal}
          diffAvailable={diffAvailable}
          filesAvailable={activeProject !== null}
          pullRequestAvailable={pullRequestSurfaceAvailable}
          pullRequestsAvailable={linkedItemsSurfaceAvailable}
          deviceAvailable={activeThreadRef !== null}
          sideChatAvailable={sideChat.available}
          sideChatDisabledReason={sideChatDisabledReason}
        >
          {rightPanelContent}
        </ChatRightPanel>
      ) : null}

      <RevertConfirmHost
        threadKey={routeThreadKey}
        environmentId={environmentId}
        taskFolderPath={activeThreadWorktreePath}
        projection={serverProjection}
        worktreePath={activeThread?.worktreePath ?? null}
        onConfirm={onConfirmRevertStable}
      />
      {embedded ? null : <LinkPullRequestDialogHost />}
      <ThreadVisitWatermark threadRef={routeThreadRef} />
      <ExpandedImageDialogHost threadKey={routeThreadKey} />
      {embedded ? null : (
        <BotSettingsDialog
          bot={botSettingsTab ? activeBot : null}
          botModelSelection={activeThread?.modelSelection ?? null}
          environmentId={environmentId}
          initialTab={botSettingsTab ?? undefined}
          onOpenChange={(open) => {
            if (!open) setBotSettingsTab(null);
          }}
        />
      )}
      {embedded || !activeBot ? null : (
        <BotClosedItemsDialog
          open={botClosedItemsOpen}
          onOpenChange={setBotClosedItemsOpen}
          environmentId={environmentId}
          bot={activeBot}
        />
      )}
    </div>
  );
  return (
    <FileMetadataThreadProvider
      threadRef={activeThreadRef}
      cwd={activeWorkspaceRoot}
      checkpoints={serverProjection?.checkpoints}
      checkpointScopes={serverProjection?.checkpointScopes}
    >
      {content}
    </FileMetadataThreadProvider>
  );
}
