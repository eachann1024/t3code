import { m } from "../../i18n/messages";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import { useComposerFocus } from "../chat/useComposerFocus";
import { useChatTerminalActions } from "../chat/useChatTerminalActions";
import { recallCheckoutIsRepo, rememberCheckoutIsRepo } from "../ChatView.logic";
import { useStableCallback } from "../../hooks/useStableCallback";
import { useProjectScriptEditing } from "../chat/useProjectScriptEditing";
import { visibleThreadPullRequests } from "@t3tools/shared/threadPullRequests";
import * as Schema from "effect/Schema";
import { AuthOrchestrationOperateScope, AuthPreviewOperateScope } from "@t3tools/contracts";
import { formatModelSelectionEffort } from "@t3tools/client-runtime/state/thread-execution";
import { formatModelSlugName, resolveSelectableModel } from "@t3tools/shared/model";
import { useEffect, useRef } from "react";
import { useStore } from "zustand";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { deriveCanInterruptRunningThread } from "../../session-logic";
import { DEFAULT_INTERACTION_MODE } from "../../types";
import { subscribeSnapShotComposerFocus } from "../../lib/desktopSnapShot";
import { selectThreadPanelOpen, useRightPanelStore } from "../../rightPanelStore";
import { useThreadPreviewCanvasSource } from "../preview/ThreadPreviewMiniPlayer";
import { resolveChatCanvasModel, selectCanvasMeasurements } from "../chat/canvasStore";
import { useDeviceState } from "~/state/device";
import { shortcutLabelForCommand } from "../../keybindings";
import { toastManager } from "../ui/toast";
import { newMessageId } from "~/lib/utils";
import { useEnvironmentScope } from "~/state/session";
import { getTriggerDisplayModelName } from "../chat/providerIconUtils";
import { shouldShowComposerContextStrip } from "../BranchToolbar.logic";
import {
  getProviderStatusDismissalKey,
  shouldShowProviderStatusBanner,
  useProviderStatusBannerDismissed,
} from "../chat/ProviderStatusBanner";
import { type QueuedRunsControlHandle } from "../chat/QueuedRunsControl";
import { useThreadLinkedPullRequest } from "../pullRequest/useThreadLinkedPullRequest";
import { useProactivePanels } from "../../hooks/useProactivePanels";
import { useRightPanelSurfaceClose } from "../../hooks/useRightPanelSurfaceClose";
import { hasAvailableCompactionProvider } from "../chat/compaction.logic";
import { hasDismissedResumeCompaction } from "@t3tools/client-runtime/state/context-window";
import { codexArtifactTemplatePromptToAppend } from "../ChatView.logic";
import { useLocalStorage } from "~/hooks/useLocalStorage";
import { readEnvironmentScope } from "../../state/session";
import { useDraftEnvironmentRouting } from "../chat/useDraftEnvironmentRouting";
import type { CodexArtifactTemplate } from "@t3tools/shared/codexArtifactTemplates";
import { EMPTY_PROVIDER_MODELS, DismissedFallbackWindowSchema } from "./ChatViewShared";
import type { useChatRoute } from "./useChatRoute";
import type { useChatThread } from "./useChatThread";
import type { useChatWorkspace } from "./useChatWorkspace";
import type { useChatTimeline } from "./useChatTimeline";

export function useChatPanels(
  chatRoute: Pick<
    ReturnType<typeof useChatRoute>,
    | "gt"
    | "environmentId"
    | "routeKind"
    | "onDiffPanelOpen"
    | "embedded"
    | "canOperateThread"
    | "draftId"
    | "routeThreadRef"
    | "startThreadTurn"
    | "interruptThreadTurn"
    | "providersByEnvironment"
    | "environmentById"
    | "draftThread"
    | "serverProjection"
    | "composerRef"
    | "reportedModelSelection"
    | "threadDetailLoading"
    | "settings"
    | "clientSettingsHydrated"
    | "composerHasAttachments"
    | "referencedThreadContexts"
    | "terminalUiLaunchContext"
    | "setTerminalUiLaunchContext"
    | "sendInFlightRef"
  >,
  chatThread: Pick<
    ReturnType<typeof useChatThread>,
    | "terminalUiState"
    | "isServerThread"
    | "activeThread"
    | "isProviderSubagent"
    | "activeLatestRun"
    | "activeRuntime"
    | "runtimeMode"
    | "activeThreadId"
    | "runningTerminalIds"
    | "activeServerOrderedTerminalIds"
    | "activeTerminalLabelsById"
    | "activeThreadRef"
    | "activeThreadShell"
    | "timelineThreadError"
  >,
  chatWorkspace: Pick<
    ReturnType<typeof useChatWorkspace>,
    | "shouldUsePlanSidebarSheet"
    | "activeRightPanelSurface"
    | "activePreviewMiniPlayer"
    | "panelTerminalIds"
    | "canReuseTerminal"
    | "rightPanelOpen"
    | "previewMiniPlayerVisible"
    | "canMaximizeRightPanel"
    | "chatCanvasStore"
    | "latestRunSettled"
    | "activeProject"
    | "projectGroupingSettings"
    | "activeProjectKey"
    | "activeProjectIsScratch"
    | "logicalProjectEnvironments"
    | "showComposerEnvironmentIndicator"
    | "serverConfig"
    | "providerEnvironmentId"
    | "gitCwd"
    | "lockedProvider"
    | "pullRequestsCapabilityKnown"
    | "supportsPullRequests"
    | "envLocked"
    | "loadBalancingSettings"
    | "automaticEnvironment"
    | "providerInstanceEntries"
    | "selectedProviderEntry"
    | "selectedProvider"
    | "activeProviderInstanceId"
    | "activeProviderStatus"
    | "setThreadError"
  >,
  chatTimeline: Pick<
    ReturnType<typeof useChatTimeline>,
    "isDraftHeroState" | "turnDiffSummaries" | "gitStatusCwd" | "gitStatusQuery" | "keybindings"
  >,
) {
  const {
    gt,
    environmentId,
    routeKind,
    onDiffPanelOpen,
    embedded,
    canOperateThread,
    draftId,
    routeThreadRef,
    startThreadTurn,
    interruptThreadTurn,
    providersByEnvironment,
    environmentById,
    draftThread,
    serverProjection,
    composerRef,
    reportedModelSelection,
    threadDetailLoading,
    settings,
    clientSettingsHydrated,
    composerHasAttachments,
    referencedThreadContexts,
    terminalUiLaunchContext,
    setTerminalUiLaunchContext,
    sendInFlightRef,
  } = chatRoute;
  const {
    terminalUiState,
    isServerThread,
    activeThread,
    isProviderSubagent,
    activeLatestRun,
    activeRuntime,
    runtimeMode,
    activeThreadId,
    runningTerminalIds,
    activeServerOrderedTerminalIds,
    activeTerminalLabelsById,
    activeThreadRef,
    activeThreadShell,
    timelineThreadError,
  } = chatThread;
  const {
    shouldUsePlanSidebarSheet,
    activeRightPanelSurface,
    activePreviewMiniPlayer,
    panelTerminalIds,
    canReuseTerminal,
    rightPanelOpen,
    previewMiniPlayerVisible,
    canMaximizeRightPanel,
    chatCanvasStore,
    latestRunSettled,
    activeProject,
    projectGroupingSettings,
    activeProjectKey,
    activeProjectIsScratch,
    logicalProjectEnvironments,
    showComposerEnvironmentIndicator,
    serverConfig,
    providerEnvironmentId,
    gitCwd,
    lockedProvider,
    pullRequestsCapabilityKnown,
    supportsPullRequests,
    envLocked,
    loadBalancingSettings,
    automaticEnvironment,
    providerInstanceEntries,
    selectedProviderEntry,
    selectedProvider,
    activeProviderInstanceId,
    activeProviderStatus,
    setThreadError,
  } = chatWorkspace;
  const { isDraftHeroState, turnDiffSummaries, gitStatusCwd, gitStatusQuery, keybindings } =
    chatTimeline;

  const manualCompactionProviderAvailable = hasAvailableCompactionProvider({
    providers: providerInstanceEntries,
    driverKind: selectedProvider,
    instanceId: activeProviderInstanceId,
    lockedInstanceId: lockedProvider
      ? (activeRuntime?.providerInstanceId ?? activeThread?.modelSelection.instanceId ?? null)
      : null,
  });
  const [resumeCompactionPermanentlyDismissed, setResumeCompactionPermanentlyDismissed] =
    useLocalStorage(
      `t3code:resume-compaction-dismissed:${environmentId}:${activeProviderInstanceId ?? "claudeAgent"}`,
      false,
      Schema.Boolean,
    );
  const nativeResumeCompactionDismissed = hasDismissedResumeCompaction(
    (serverProjection?.runtimeRequests ?? [])
      .filter((request) => request.kind === "user_input" && request.status === "resolved")
      .map((request) => ({
        kind: "user-input.resolved",
        payload: { answers: request.answers },
      })),
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- persists the server-reported resume compaction dismissal to localStorage
  useEffect(() => {
    if (nativeResumeCompactionDismissed && !resumeCompactionPermanentlyDismissed) {
      setResumeCompactionPermanentlyDismissed(true);
    }
  }, [
    nativeResumeCompactionDismissed,
    resumeCompactionPermanentlyDismissed,
    setResumeCompactionPermanentlyDismissed,
  ]);
  const [dismissedFallbackWindow, setDismissedFallbackWindow] = useLocalStorage(
    `t3code:fallback-notice-dismissed:${environmentId}`,
    null,
    DismissedFallbackWindowSchema,
  );
  const providerStatusDismissalKey = getProviderStatusDismissalKey(
    providerEnvironmentId,
    activeProviderStatus,
  );
  const providerStatusDismissed = useProviderStatusBannerDismissed(providerStatusDismissalKey);
  const visibleProviderStatus = shouldShowProviderStatusBanner(
    activeProviderStatus,
    providerStatusDismissed,
  )
    ? activeProviderStatus
    : null;
  const hasTimelineTopBanner = Boolean(timelineThreadError) || visibleProviderStatus !== null;
  const activeProjectCwd = activeProject?.workspaceRoot ?? null;
  const activeThreadWorktreePath = activeThread?.worktreePath ?? null;
  const activeWorkspaceRoot = activeThreadWorktreePath ?? activeProjectCwd ?? undefined;
  const activeTerminalLaunchContext =
    terminalUiLaunchContext?.threadId === activeThreadId ? terminalUiLaunchContext : null;
  const liveIsGitRepo = gitStatusQuery.data?.isRepo;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- records live git repo status in the session cache read while the status query is unavailable
  useEffect(() => {
    if (gitStatusCwd !== null && liveIsGitRepo !== undefined) {
      rememberCheckoutIsRepo(environmentId, gitStatusCwd, liveIsGitRepo);
    }
  }, [environmentId, gitStatusCwd, liveIsGitRepo]);
  const knownIsGitRepo = liveIsGitRepo ?? recallCheckoutIsRepo(environmentId, gitStatusCwd);
  const isGitRepo = knownIsGitRepo ?? true;
  // A plain folder holding tracked repositories has turn diffs without being a Git repository.
  const diffAvailable =
    isGitRepo ||
    (activeProject?.trackedFolders?.length ?? 0) > 0 ||
    turnDiffSummaries.some((summary) => summary.repositories !== undefined);
  // Provider-native subagents cannot take messages; approvals and questions go to the top-level parent.
  const showProviderSubagentBar = isProviderSubagent;
  const composerMounted = !showProviderSubagentBar;
  const providerSubagentModels = selectedProviderEntry?.models ?? EMPTY_PROVIDER_MODELS;
  // Providers can report dated model ids or aliases.
  const providerSubagentModelSlug = selectedProviderEntry
    ? resolveSelectableModel(
        selectedProviderEntry.driverKind,
        activeThread?.modelSelection.model,
        providerSubagentModels,
      )
    : null;
  const providerSubagentCatalogModel = providerSubagentModels.find(
    (model) => model.slug === providerSubagentModelSlug,
  );
  const providerSubagentModelLabel = providerSubagentCatalogModel
    ? getTriggerDisplayModelName(providerSubagentCatalogModel, selectedProviderEntry?.driverKind)
    : formatModelSlugName(activeThread?.modelSelection.model ?? "");
  const providerSubagentEffortLabel =
    activeThread === undefined
      ? null
      : formatModelSelectionEffort(
          activeThread.modelSelection,
          providerSubagentModels,
          reportedModelSelection,
        );
  const showComposerContextStrip =
    !embedded &&
    shouldShowComposerContextStrip({
      isDraftHeroState,
      persistInActiveThreads: settings.persistComposerContextStrip,
      hasActiveProject: activeProject !== null && !showProviderSubagentBar,
      isGitRepo,
      showEnvironmentIndicator: showComposerEnvironmentIndicator,
    });
  const terminalShortcutLabelOptions = {
    context: {
      terminalFocus: true,
      terminalOpen: Boolean(terminalUiState.terminalOpen),
    },
  };
  const splitTerminalShortcutLabel = shortcutLabelForCommand(
    keybindings,
    "terminal.split",
    terminalShortcutLabelOptions,
  );
  const splitTerminalVerticalShortcutLabel = shortcutLabelForCommand(
    keybindings,
    "terminal.splitVertical",
    terminalShortcutLabelOptions,
  );
  const newTerminalShortcutLabel = shortcutLabelForCommand(
    keybindings,
    "terminal.new",
    terminalShortcutLabelOptions,
  );
  const closeTerminalShortcutLabel = shortcutLabelForCommand(
    keybindings,
    "terminal.close",
    terminalShortcutLabelOptions,
  );

  const {
    needsLoadBalancing,
    loadBalancing,
    refreshBeforeSend,
    onAutoEnvironmentStable,
    autoEnvironmentLabel,
    isEnvironmentChanging,
    readPendingEnvironmentChange,
    onEnvironmentChangeStable,
  } = useDraftEnvironmentRouting({
    draftId,
    draftThread,
    envLocked,
    automaticEnvironment,
    logicalProjectEnvironments,
    environmentById,
    providersByEnvironment,
    loadBalancingSettings,
    referencedThreadContexts,
    activeProviderInstanceId,
    selectedProvider,
    composerHasAttachments,
    activeProjectKey,
    activeProjectIsScratch,
    projectGroupingSettings,
    sendInFlightRef,
  });

  const { focusComposer: focusComposerStable, scheduleComposerFocus: scheduleComposerFocusStable } =
    useComposerFocus(composerRef);
  const canInterruptRunningThread =
    canOperateThread && deriveCanInterruptRunningThread(activeThread !== undefined, activeRuntime);
  const onInterrupt = async () => {
    if (
      !activeThread ||
      !readEnvironmentScope(activeThread.environmentId, AuthOrchestrationOperateScope)
    )
      return;
    const result = await interruptThreadTurn({
      environmentId,
      input: { threadId: activeThread.id },
    });
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      const error = squashAtomCommandFailure(result);
      setThreadError(
        activeThread.id,
        thrownErrorMessage(error, m) ?? gt("Failed to interrupt the current turn."),
      );
    }
  };
  const onInterruptStable = useStableCallback(onInterrupt);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- window listener for the desktop snapshot event that focuses the composer
  useEffect(
    () => (embedded ? undefined : subscribeSnapShotComposerFocus(focusComposerStable)),
    [embedded, focusComposerStable],
  );
  const insertArtifactTemplate = (template: CodexArtifactTemplate) => {
    const composer = composerRef.current;
    if (!composer) return;

    const currentDraft = composer.getSendContext().prompt;
    const prompt = codexArtifactTemplatePromptToAppend(currentDraft, template);
    if (prompt !== null && !composer.insertTextAtEnd(prompt, { ensureLeadingBoundary: true })) {
      toastManager.add({
        type: "error",
        title: gt("Unable to add to chat"),
        description: gt("The composer is busy; try again once it is ready."),
      });
      return;
    }
    scheduleComposerFocusStable();
  };
  const insertArtifactTemplateStable = useStableCallback(insertArtifactTemplate);
  const sendAppMessage = async (text: string) => {
    if (!isServerThread || activeThreadId === null) {
      throw new Error(gt("Messages from apps need a started thread."));
    }
    const result = await startThreadTurn({
      environmentId,
      input: {
        threadId: activeThreadId,
        message: { messageId: newMessageId(), role: "user", text, attachments: [] },
        runtimeMode,
        interactionMode: DEFAULT_INTERACTION_MODE,
        dispatchMode: "queue",
      },
    });
    if (result._tag === "Failure") {
      const error = squashAtomCommandFailure(result);
      throw error instanceof Error ? error : new Error(gt("Could not send the app's message."));
    }
  };
  const sendAppMessageStable = useStableCallback(sendAppMessage);
  const queuedRunsControlRef = useRef<QueuedRunsControlHandle>(null);
  const steerNextQueuedMessage = (repeat = false) =>
    routeKind !== "draft" && queuedRunsControlRef.current?.steerNext(repeat) === true;
  const steerNextQueuedMessageStable = useStableCallback(steerNextQueuedMessage);

  const {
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
    shortcuts: terminalShortcuts,
  } = useChatTerminalActions({
    environmentId,
    composerRef,
    terminalUiState,
    activeThread,
    activeThreadId,
    activeThreadRef,
    activeProject,
    activeRightPanelSurface,
    runningTerminalIds,
    activeServerOrderedTerminalIds,
    activeTerminalLabelsById,
    panelTerminalIds,
    canReuseTerminal,
    gitCwd,
    setTerminalUiLaunchContext,
    setThreadError,
  });
  const {
    saveProjectScript: saveProjectScriptStable,
    updateProjectScript: updateProjectScriptStable,
    deleteProjectScript: deleteProjectScriptStable,
  } = useProjectScriptEditing({
    environmentId,
    project: activeProject,
    settings,
  });
  const canOperatePreview = useEnvironmentScope(
    activeThreadRef?.environmentId ?? null,
    AuthPreviewOperateScope,
  );
  const shownPreviewMiniPlayer =
    activeThreadRef &&
    activePreviewMiniPlayer &&
    previewMiniPlayerVisible &&
    (activePreviewMiniPlayer.source.kind === "device" || canOperatePreview)
      ? activePreviewMiniPlayer
      : null;
  const canvasPreview = useThreadPreviewCanvasSource(activeThreadRef, shownPreviewMiniPlayer);
  const threadPanelInlineOpen = useRightPanelStore((state) =>
    selectThreadPanelOpen(state.threadPanelVisibilityByThreadKey, activeThreadRef, "inline"),
  );
  // Selects only the mode, so canvas resizes rerender the chat view only when the
  // card switches presentation.
  const threadPanelPresentation = useStore(
    chatCanvasStore,
    (state) =>
      resolveChatCanvasModel({
        measurements: selectCanvasMeasurements(state, rightPanelOpen),
        detailsCardMeasurement: state.detailsCardMeasurement,
        threadRef: activeThreadRef,
        preview: canvasPreview,
        detailsCardInlineOpen: threadPanelInlineOpen,
      }).detailsCardMode,
  );
  const threadPanelOpen = useRightPanelStore((state) =>
    selectThreadPanelOpen(
      state.threadPanelVisibilityByThreadKey,
      activeThreadRef,
      threadPanelPresentation,
    ),
  );
  const supportsThreadPullRequests = serverConfig !== null;
  const visiblePullRequests = visibleThreadPullRequests(
    (activeThreadShell ?? activeThread)?.pullRequests ?? [],
  );
  const visiblePullRequestCount = visiblePullRequests.length;
  const pullRequestsSurfaceAvailable =
    isServerThread && supportsThreadPullRequests && visiblePullRequestCount > 0;
  const linkedItemsSurfaceAvailable =
    pullRequestsSurfaceAvailable ||
    (isServerThread && (activeThreadShell?.issues?.length ?? 0) > 0);
  const { state: deviceState, loaded: deviceStateLoaded } = useDeviceState(
    activeThreadRef?.environmentId ?? null,
  );
  // The thread's own change request, placed against the project it belongs to. Without a
  // project there is nothing to resolve it against, so the caller falls back to the browser.
  const activeProjectRepository = sourceControlClients.repositorySelector(
    activeProject?.repositoryIdentity,
  );
  const {
    linked: linkedThreadPullRequest,
    linkedKey: linkedThreadPullRequestKey,
    hasDetail: hasLinkedPullRequestDetail,
  } = useThreadLinkedPullRequest({
    serverThreadRef: isServerThread ? activeThreadRef : null,
    environmentId: activeThreadRef?.environmentId ?? null,
    persisted: isServerThread
      ? (activeThreadShell?.linkedPullRequest ?? activeThread?.linkedPullRequest ?? null)
      : (activeThread?.linkedPullRequest ?? null),
    projectId: activeProject?.id ?? null,
    projectRepository: activeProjectRepository,
    threadBranch: activeThread?.branch ?? null,
    gitStatus: gitStatusQuery.data ?? null,
  });
  const proactivePullRequestsKey = pullRequestsSurfaceAvailable
    ? JSON.stringify(
        visiblePullRequests.map((link) => [link.host, link.repository, link.number]).sort(),
      )
    : linkedThreadPullRequestKey;
  const activeRunningTurnId = activeRuntime?.activeRunId ?? null;
  useProactivePanels({
    threadRef: isServerThread && !embedded ? activeThreadRef : null,
    enabled: settings.proactivePanelsEnabled && !shouldUsePlanSidebarSheet && !embedded,
    settingsHydrated: clientSettingsHydrated,
    threadDetailLoading,
    runningTurnId: activeRunningTurnId,
    latestRun: activeLatestRun,
    latestRunSettled,
    turnDiffSummaries,
    isGitRepo: gitStatusQuery.data?.isRepo,
    linkedPullRequest: linkedThreadPullRequest,
    hasLinkedPullRequestDetail,
    pullRequestsKey: proactivePullRequestsKey,
    pullRequestsCapabilityKnown,
    supportsPullRequests,
    pullRequestsSurfaceAvailable,
    visiblePullRequestCount,
    onDiffPanelOpen,
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- consumes a pending maximize request from the right panel store once the panel can maximize
  useEffect(() => {
    if (!canMaximizeRightPanel) return;
    if (useRightPanelStore.getState().consumeMaximizeRequest(routeThreadRef)) {
      useRightPanelStore.getState().setMaximized(routeThreadRef, true);
    }
  }, [canMaximizeRightPanel, routeThreadRef]);
  const {
    closeSurface: closeRightPanelSurface,
    closeSelectedSurfaces: closeSelectedRightPanelSurfaces,
    closeOtherSurfaces: closeOtherRightPanelSurfacesStable,
    closeSurfacesToRight: closeRightPanelSurfacesToRightStable,
    closeAllSurfaces: closeAllRightPanelSurfacesStable,
  } = useRightPanelSurfaceClose({
    threadRef: activeThreadRef,
    terminalLabelsById: activeTerminalLabelsById,
  });
  const closeRightPanelSurfaceStable = closeRightPanelSurface;

  return {
    manualCompactionProviderAvailable,
    resumeCompactionPermanentlyDismissed,
    nativeResumeCompactionDismissed,
    dismissedFallbackWindow,
    setDismissedFallbackWindow,
    providerStatusDismissalKey,
    visibleProviderStatus,
    hasTimelineTopBanner,
    activeProjectCwd,
    activeThreadWorktreePath,
    activeWorkspaceRoot,
    activeTerminalLaunchContext,
    knownIsGitRepo,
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
    needsLoadBalancing,
    loadBalancing,
    refreshBeforeSend,
    onAutoEnvironmentStable,
    autoEnvironmentLabel,
    isEnvironmentChanging,
    readPendingEnvironmentChange,
    onEnvironmentChangeStable,
    focusComposerStable,
    scheduleComposerFocusStable,
    canInterruptRunningThread,
    onInterruptStable,
    insertArtifactTemplateStable,
    sendAppMessageStable,
    queuedRunsControlRef,
    steerNextQueuedMessage,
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
    terminalShortcuts,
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
    deviceStateLoaded,
    activeProjectRepository,
    linkedThreadPullRequest,
    activeRunningTurnId,
    closeRightPanelSurface,
    closeSelectedRightPanelSurfaces,
    closeOtherRightPanelSurfacesStable,
    closeRightPanelSurfacesToRightStable,
    closeAllRightPanelSurfacesStable,
    closeRightPanelSurfaceStable,
  };
}
