import { getBotChildThreadOwner } from "../../bot-collab/botSelectors";
import { usePullRequestDraftThread } from "../chat/usePullRequestDraftThread";
import { usePullRequestLinking } from "../../hooks/usePullRequestLinking";
import { useProjectCloneBanner } from "../chat/useProjectCloneBanner";
import { isThreadEnvironmentLocked } from "../ChatView.logic";
import { useLogicalProjectEnvironments } from "../../hooks/useLogicalProjectEnvironments";
import { useStableCallback } from "../../hooks/useStableCallback";
import { isScratchProject } from "@t3tools/client-runtime/state/projects";
import { type ScopedThreadRef, ThreadId } from "@t3tools/contracts";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { projectScriptCwd, resolveProjectScripts } from "@t3tools/shared/projectScripts";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { useEffect, useRef, useState } from "react";
import { useLocation } from "@tanstack/react-router";
import { derivePhase, isLatestRunSettled } from "../../session-logic";
import { buildThreadRouteParams } from "../../threadRoutes";
import { PopoverCreateHandle } from "../ui/popover";
import {
  selectActiveRightPanel,
  selectActiveRightPanelSurface,
  selectThreadRightPanelState,
  useRightPanelStore,
} from "../../rightPanelStore";
import { useThreadPreviewState } from "../../previewStateStore";
import { previewRuntimeTabId } from "../../browser/previewRuntimeTabId";
import { createChatCanvasStore } from "../chat/canvasStore";
import { getConfiguredPreviewUrls } from "../preview/previewEmptyStateLogic";
import {
  selectThreadPreviewMiniPlayer,
  usePreviewMiniPlayerStore,
} from "../../previewMiniPlayerStore";
import { providerInstanceEntriesFor } from "../../providerInstances";
import { useClientSettings } from "../../hooks/useSettings";
import { usePanelAnimationSettings, usePanelPresence } from "../../panelAnimations";
import { draftModelSelectionApplies, threadHasStarted } from "../../lib/chatThreadActions";
import {
  deriveLogicalProjectKeyFromSettings,
  selectProjectGroupingSettings,
} from "@t3tools/client-runtime/state/project-grouping";
import { resolveProvidersForCwd } from "@t3tools/client-runtime/providerSkills";
import { useProject } from "../../state/entities";
import { useEnvironmentShellHasSnapshot } from "../../state/shell";
import { shouldShowEnvironmentIndicator } from "../BranchToolbar.logic";
import {
  shouldRenderPreviewMiniPlayer,
  deriveLockedProvider,
  resolveComposerProviderSelection,
  startNewThreadForProject,
} from "../ChatView.logic";
import { clampFileAttachmentUploadBytes } from "@t3tools/client-runtime/state/attachments";
import {
  type EnvironmentUnavailableState,
  useSystemComposerBanners,
} from "../chat/useSystemComposerBanners";
import { makeThreadErrorSetter } from "../ChatView.logic";
import {
  EMPTY_PROVIDERS,
  EMPTY_AUTO_UPDATE_ENVIRONMENTS,
  EMPTY_PENDING_FILE_SURFACE_IDS,
} from "./ChatViewShared";
import type { useChatRoute } from "./useChatRoute";
import type { useChatThread } from "./useChatThread";

export function useChatWorkspace(
  chatRoute: Pick<
    ReturnType<typeof useChatRoute>,
    | "environmentId"
    | "routeKind"
    | "embedded"
    | "botCollab"
    | "activeBot"
    | "canOperateThread"
    | "draftId"
    | "handleNewThread"
    | "routeThreadRef"
    | "routeThreadKey"
    | "environments"
    | "providersByEnvironment"
    | "primaryEnvironment"
    | "environmentById"
    | "draftThread"
    | "serverThread"
    | "settings"
    | "clientSettingsHydrated"
    | "navigate"
    | "composerActiveProvider"
    | "composerModelSelectionExplicit"
    | "composerSelectedModelSelection"
    | "composerHasAttachments"
    | "setLocalDraftErrorsByDraftId"
    | "setLocalServerErrorsByThreadKey"
    | "prefersPlanSidebarSheet"
  >,
  chatThread: Pick<
    ReturnType<typeof useChatThread>,
    | "draftFallback"
    | "isServerThread"
    | "activeThread"
    | "supportsProviderSwitchingViaHandoff"
    | "activeLatestRun"
    | "activeRuntime"
    | "canCheckoutPullRequestIntoThread"
    | "activeMessageCount"
    | "activeThreadKnownSessionsRaw"
    | "activeThreadRef"
    | "activeThreadKey"
    | "browserAvailable"
  >,
) {
  const {
    environmentId,
    routeKind,
    embedded,
    botCollab,
    activeBot,
    canOperateThread,
    draftId,
    handleNewThread,
    routeThreadRef,
    routeThreadKey,
    environments,
    providersByEnvironment,
    primaryEnvironment,
    environmentById,
    draftThread,
    serverThread,
    settings,
    clientSettingsHydrated,
    navigate,
    composerActiveProvider,
    composerModelSelectionExplicit,
    composerSelectedModelSelection,
    composerHasAttachments,
    setLocalDraftErrorsByDraftId,
    setLocalServerErrorsByThreadKey,
    prefersPlanSidebarSheet,
  } = chatRoute;
  const {
    draftFallback,
    isServerThread,
    activeThread,
    supportsProviderSwitchingViaHandoff,
    activeLatestRun,
    activeRuntime,
    canCheckoutPullRequestIntoThread,
    activeMessageCount,
    activeThreadKnownSessionsRaw,
    activeThreadRef,
    activeThreadKey,
    browserAvailable,
  } = chatThread;

  const activeRightPanelKind = useRightPanelStore((state) =>
    selectActiveRightPanel(state.byThreadKey, activeThreadRef),
  );
  const diffOpen = activeRightPanelKind === "diff";
  const rightPanelState = useRightPanelStore((state) =>
    selectThreadRightPanelState(state.byThreadKey, activeThreadRef),
  );
  const shouldUsePlanSidebarSheet = prefersPlanSidebarSheet && rightPanelState.maximized !== true;
  const activeRightPanelSurface = useRightPanelStore((state) =>
    selectActiveRightPanelSurface(state.byThreadKey, activeThreadRef),
  );
  // The side pane's open child thread lives in `?child=`, so a link opens the pane on it.
  const childThreadParam = useLocation({
    select: (location) => {
      const value = (location.search as Record<string, unknown>)["child"];
      return typeof value === "string" && value.length > 0 ? value : null;
    },
  });
  const botCollabSettled =
    botCollab.connected || (botCollab.snapshot.version ?? 0) > 0 || botCollab.error !== null;
  const allowedChildThreadParam =
    childThreadParam !== null &&
    activeBot !== null &&
    getBotChildThreadOwner(botCollab.snapshot, childThreadParam)?.bot.id === activeBot.id
      ? childThreadParam
      : null;
  const sidePaneThreadId =
    rightPanelState.isOpen && activeRightPanelSurface?.kind === "thread"
      ? String(activeRightPanelSurface.threadId)
      : null;
  const sidePaneBotChildThreadId =
    sidePaneThreadId !== null &&
    activeBot !== null &&
    getBotChildThreadOwner(botCollab.snapshot, sidePaneThreadId)?.bot.id === activeBot.id
      ? sidePaneThreadId
      : null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- opens a verified Bot child thread named by `?child=` and clears invalid params
  useEffect(() => {
    if (embedded || activeThreadRef === null || childThreadParam === null) return;
    if (allowedChildThreadParam !== null) {
      useRightPanelStore
        .getState()
        .openThread(activeThreadRef, ThreadId.make(allowedChildThreadParam), true);
      return;
    }
    if (!botCollabSettled) return;
    void navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(activeThreadRef),
      search: (prev: Record<string, unknown>) => {
        const { child: _child, ...rest } = prev;
        return rest;
      },
      replace: true,
    } as never);
    // Closing the pane clears `?child=` below, so this never reopens a pane the owner closed.
  }, [
    embedded,
    activeThreadRef,
    childThreadParam,
    allowedChildThreadParam,
    botCollabSettled,
    navigate,
  ]);
  const lastSyncedSidePaneRef = useRef<{
    readonly threadKey: string;
    readonly childThreadId: string | null;
  } | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- writes the active parent's Bot child pane back to the router URL
  useEffect(() => {
    if (embedded || activeThreadRef === null || activeThreadKey === null) {
      lastSyncedSidePaneRef.current = null;
      return;
    }
    const previous = lastSyncedSidePaneRef.current;
    lastSyncedSidePaneRef.current = {
      threadKey: activeThreadKey,
      childThreadId: sidePaneBotChildThreadId,
    };
    if (previous === null || previous.threadKey !== activeThreadKey) return;
    if (
      previous.childThreadId === sidePaneBotChildThreadId ||
      childThreadParam === sidePaneBotChildThreadId
    ) {
      return;
    }
    void navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(activeThreadRef),
      search: (prev: Record<string, unknown>) => {
        const { child: _child, ...rest } = prev;
        return sidePaneBotChildThreadId === null
          ? rest
          : { ...rest, child: sidePaneBotChildThreadId };
      },
      replace: true,
    } as never);
  }, [
    embedded,
    activeThreadRef,
    activeThreadKey,
    childThreadParam,
    navigate,
    sidePaneBotChildThreadId,
  ]);
  const activePreviewState = useThreadPreviewState(activeThreadRef);
  const activePreviewServerEpoch = activePreviewState.serverEpoch;
  const resolvePreviewRuntimeTabId = activeThreadRef
    ? (tabId: string) => previewRuntimeTabId(activeThreadRef, activePreviewServerEpoch, tabId)
    : undefined;
  const activePreviewMiniPlayer = usePreviewMiniPlayerStore((state) =>
    selectThreadPreviewMiniPlayer(state.byThreadKey, activeThreadRef),
  );
  const panelTerminalIds = new Set(
    rightPanelState.surfaces.flatMap((surface) =>
      surface.kind === "terminal" ? surface.terminalIds : [],
    ),
  );
  const canReuseTerminal = activeThreadKnownSessionsRaw !== null;
  const previewPanelOpen = activeRightPanelKind === "preview" && browserAvailable;
  const rightPanelOpen = rightPanelState.isOpen;
  const { active: panelAnimationsActive, durationMs: panelAnimationDurationMs } =
    usePanelAnimationSettings();
  const rightPanelPresenceValue = {
    activeSurface: activeRightPanelSurface,
    surfaces: rightPanelState.surfaces,
  };
  const rightPanelPresence = usePanelPresence(
    rightPanelOpen && activeThreadRef !== null,
    rightPanelPresenceValue,
    panelAnimationsActive,
    activeThreadKey,
    panelAnimationDurationMs,
  );
  const rightPanelPresent = rightPanelPresence.present;
  const rightPanelControlsInPanel =
    shouldUsePlanSidebarSheet && rightPanelPresent && rightPanelOpen;
  const rightPanelControlsAtRoot = rightPanelPresent && !shouldUsePlanSidebarSheet;
  const renderedRightPanelSurface = rightPanelPresence.value?.activeSurface ?? null;
  const renderedRightPanelSurfaces = rightPanelPresence.value?.surfaces ?? [];
  const previewMiniPlayerVisible = shouldRenderPreviewMiniPlayer(
    activePreviewMiniPlayer?.source ?? null,
    renderedRightPanelSurface,
  );
  const canMaximizeRightPanel = rightPanelOpen;
  // An embedded side chat has no panel; a stale maximized flag would hide its own column.
  const rightPanelMaximized =
    !embedded && canMaximizeRightPanel && rightPanelState.maximized === true;
  const inlineRightPanelOwnsTitleBar = rightPanelOpen && !shouldUsePlanSidebarSheet;
  const [threadPanelPopoverHandle] = useState(PopoverCreateHandle);
  const [chatCanvasStore] = useState(createChatCanvasStore);

  const latestRunSettled = isLatestRunSettled(activeLatestRun, activeRuntime);
  const activeThreadEnvironmentId = activeThread?.environmentId;
  const activeThreadProjectId = activeThread?.projectId;
  const activeProjectRef =
    activeThreadEnvironmentId !== undefined && activeThreadProjectId !== undefined
      ? scopeProjectRef(activeThreadEnvironmentId, activeThreadProjectId)
      : null;
  const activeProject = useProject(activeProjectRef);
  const activeProjectSettings = resolveProjectSettings(
    settings,
    activeProject?.id ?? null,
    activeProject ?? undefined,
  );
  const activeProjectScripts = activeProject ? resolveProjectScripts(settings, activeProject) : [];
  const { projectCloneBannerItem, projectCloneSendBlockReason } =
    useProjectCloneBanner(activeProjectRef);
  const activeProjectDefaultModelSelection =
    !isServerThread && draftFallback
      ? draftFallback.selection
      : activeProjectSettings.settings.defaultModelSelection;
  const handleNewThreadInActiveProject = () => {
    startNewThreadForProject(activeProjectRef, handleNewThread);
  };
  const handleNewThreadInActiveProjectStable = useStableCallback(handleNewThreadInActiveProject);
  const projectGroupingSettings = selectProjectGroupingSettings(settings);
  const activeDraftLogicalProjectKey =
    !isServerThread && activeProject
      ? deriveLogicalProjectKeyFromSettings(activeProject, projectGroupingSettings)
      : undefined;
  const handleOpenDraftProjectSettings = () => {
    if (!activeDraftLogicalProjectKey) return;
    void navigate({
      to: "/projects/$projectKey",
      params: { projectKey: activeDraftLogicalProjectKey },
    });
  };
  const handleOpenDraftProjectSettingsStable = useStableCallback(handleOpenDraftProjectSettings);
  const activeEnvironmentBootstrapComplete = useEnvironmentShellHasSnapshot(
    activeThread?.environmentId ?? null,
  );
  const activeProjectKey = activeProject
    ? `${activeProject.environmentId}:${activeProject.workspaceRoot}`
    : null;
  const [pendingFileSurfaceIdsByProject, setPendingFileSurfaceIdsByProject] = useState<
    ReadonlyMap<string, ReadonlySet<string>>
  >(() => new Map());
  const pendingFileSurfaceIds = activeProjectKey
    ? (pendingFileSurfaceIdsByProject.get(activeProjectKey) ?? EMPTY_PENDING_FILE_SURFACE_IDS)
    : EMPTY_PENDING_FILE_SURFACE_IDS;
  const handleFilePendingChange = (relativePath: string, pending: boolean) => {
    if (!activeProjectKey) return;
    setPendingFileSurfaceIdsByProject((currentByProject) => {
      const current = currentByProject.get(activeProjectKey) ?? EMPTY_PENDING_FILE_SURFACE_IDS;
      const surfaceId = `file:${relativePath}`;
      if (current.has(surfaceId) === pending) return currentByProject;
      const next = new Set(current);
      if (pending) next.add(surfaceId);
      else next.delete(surfaceId);
      const nextByProject = new Map(currentByProject);
      if (next.size === 0) nextByProject.delete(activeProjectKey);
      else nextByProject.set(activeProjectKey, next);
      return nextByProject;
    });
  };
  const handleFilePendingChangeStable = useStableCallback(handleFilePendingChange);
  const configuredPreviewUrls = getConfiguredPreviewUrls(activeProjectScripts);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- drops file surfaces from the right panel store once bootstrap shows the thread has no workspace
  useEffect(() => {
    if (!activeThreadRef || !activeEnvironmentBootstrapComplete) return;
    useRightPanelStore.getState().reconcileFileSurfaces(activeThreadRef, activeProject !== null);
  }, [activeEnvironmentBootstrapComplete, activeProject, activeThreadRef]);

  const activeEnvironment =
    activeThread == null ? null : (environmentById.get(activeThread.environmentId) ?? null);
  const activeEnvironmentUnavailable =
    activeEnvironment !== null && activeEnvironment.connection.phase !== "connected";
  const activeEnvironmentUnavailableLabel = activeEnvironment?.label ?? null;
  const activeEnvironmentUnavailableState = (() => {
    if (!activeEnvironmentUnavailable || !activeEnvironmentUnavailableLabel || !activeEnvironment) {
      return null;
    }

    return {
      environmentId: activeEnvironment.environmentId,
      label: activeEnvironmentUnavailableLabel,
      connection: activeEnvironment.connection,
    };
  })() as EnvironmentUnavailableState | null;
  const activeProjectIsScratch =
    activeProject !== null &&
    isScratchProject(
      activeProject,
      environmentById.get(activeProject.environmentId)?.serverConfig?.scratchWorkspaceRoot ?? null,
    );
  const logicalProjectEnvironments = useLogicalProjectEnvironments(
    activeProject,
    activeProjectIsScratch && draftId !== null,
  );
  const hasMultipleEnvironments = logicalProjectEnvironments.length > 1;
  const canAutoBalanceEnvironments = hasMultipleEnvironments && !activeProjectIsScratch;
  const activeEnvironmentOption =
    logicalProjectEnvironments.find(
      (environment) => environment.environmentId === activeThread?.environmentId,
    ) ?? null;
  const showComposerEnvironmentIndicator = shouldShowEnvironmentIndicator({
    activeEnvironment: activeEnvironmentOption,
    canPickEnvironment: hasMultipleEnvironments,
  });

  const pullRequestLinking = usePullRequestLinking(environmentId);
  // Best effort: the thread already exists, so a failed link is only logged.
  const linkCheckoutPullRequest = useStableCallback((threadRef: ScopedThreadRef, url: string) => {
    pullRequestLinking.changeLink(threadRef, url, true).catch((error: unknown) => {
      console.warn("Failed to link the checked-out pull request to its thread.", error);
    });
  });
  const { handlePreparedPullRequestThreadStable, openPullRequestDialogStable } =
    usePullRequestDraftThread({
      routeKind,
      draftId,
      settings,
      projectGroupingSettings,
      activeProject,
      activeThreadKey,
      isServerThread,
      canCheckoutPullRequestIntoThread,
    });
  const serverConfig = activeThread
    ? (activeEnvironment?.serverConfig ?? null)
    : (primaryEnvironment?.serverConfig ?? null);
  const providerEnvironmentId = (activeThread ? activeEnvironment : primaryEnvironment)
    ?.environmentId;
  const gitCwd = activeProject
    ? projectScriptCwd({
        project: { cwd: activeProject.workspaceRoot },
        worktreePath: activeThread?.worktreePath ?? null,
      })
    : null;
  const providerStatuses = resolveProvidersForCwd(
    (providerEnvironmentId === undefined
      ? undefined
      : providersByEnvironment.get(providerEnvironmentId)) ?? EMPTY_PROVIDERS,
    gitCwd,
  );
  const composerModelSelectionApplies = draftModelSelectionApplies(
    { modelSelectionExplicit: composerModelSelectionExplicit },
    threadHasStarted(activeThread),
  );
  const selectedProviderByThreadId = composerModelSelectionApplies ? composerActiveProvider : null;
  const threadProvider =
    activeThread?.modelSelection.instanceId ??
    activeProjectDefaultModelSelection?.instanceId ??
    null;
  const lockedProvider = deriveLockedProvider({
    thread: activeThread,
    selectedProvider: selectedProviderByThreadId,
    threadProvider,
    providers: providerStatuses,
  });
  const modelPickerLockedProvider = supportsProviderSwitchingViaHandoff ? null : lockedProvider;
  const pullRequestsCapabilityKnown = serverConfig !== null;
  const supportsPullRequests = serverConfig !== null;
  const attachmentEnvironmentConfig = environmentById.get(environmentId)?.serverConfig ?? null;
  const attachmentUploadsCapabilityKnown = attachmentEnvironmentConfig !== null;
  const supportsQuestionAttachments = attachmentEnvironmentConfig !== null;
  const supportsAttachmentUploads = attachmentEnvironmentConfig !== null;
  const advertisedFileAttachmentBytes =
    attachmentEnvironmentConfig?.environment.capabilities.fileAttachments?.maxUploadBytes ?? null;
  const maxFileAttachmentBytes =
    advertisedFileAttachmentBytes === null
      ? null
      : clampFileAttachmentUploadBytes(advertisedFileAttachmentBytes);
  const envLocked =
    Boolean(activeThread) &&
    isThreadEnvironmentLocked({
      messageCount: activeMessageCount,
      hasRuntime: activeRuntime !== null,
      activeProviderThreadId: serverThread?.activeProviderThreadId ?? null,
    });
  // onEnvironmentChange only retargets an unsent draft. envLocked alone does not
  // rule out a started thread: one whose machine is offline never loads its
  // messages, so it would otherwise be offered a machine picker that does nothing.
  const canChangeEnvironment =
    hasMultipleEnvironments && !envLocked && draftId !== null && !draftThread?.promotedTo;

  const loadBalancingSettings = useClientSettings((settings) => ({
    loadBalancingEnabled: settings.loadBalancingEnabled,
    loadBalancingWeights: settings.loadBalancingWeights,
  }));
  const automaticEnvironment = Boolean(
    clientSettingsHydrated &&
    draftId &&
    !envLocked &&
    canAutoBalanceEnvironments &&
    loadBalancingSettings.loadBalancingEnabled &&
    draftThread?.environmentSelection !== "manual" &&
    (!composerHasAttachments || Boolean(draftThread?.loadBalancedEnvironmentId)) &&
    (!draftThread?.branch || draftThread.environmentSelection === "auto") &&
    !draftThread?.worktreePath,
  );
  const autoUpdateEnvironments = automaticEnvironment
    ? logicalProjectEnvironments.flatMap(({ environmentId }) => {
        const environment = environmentById.get(environmentId);
        return environment ? [environment] : [];
      })
    : EMPTY_AUTO_UPDATE_ENVIRONMENTS;
  const systemComposerBannerItems = useSystemComposerBanners({
    activeEnvironment,
    activeEnvironmentUnavailable,
    activeEnvironmentUnavailableState,
    activeThreadEnvironmentId: activeThread?.environmentId ?? null,
    serverConfig,
    hasMultipleRegisteredEnvironments: environments.length > 1,
    automaticEnvironment,
    autoUpdateEnvironments,
  });
  const providerInstanceEntries = providerInstanceEntriesFor(
    providerStatuses,
    settings,
    activeProject?.id ?? null,
  );
  const activeThreadModelInstanceId = activeThread?.modelSelection.instanceId;
  const { selectedProviderEntry, requestedDriverKind } = resolveComposerProviderSelection({
    entries: providerInstanceEntries,
    candidateInstanceIds: [
      selectedProviderByThreadId,
      activeRuntime?.providerInstanceId,
      activeThreadModelInstanceId,
      activeProjectDefaultModelSelection?.instanceId,
    ],
    lockedProvider,
    lockedInstanceId: activeRuntime?.providerInstanceId ?? activeThreadModelInstanceId,
  });
  const selectedProvider = selectedProviderEntry?.driverKind ?? requestedDriverKind;
  const activeProviderInstanceId = selectedProviderEntry?.instanceId ?? null;
  const activeProviderStatus = selectedProviderEntry?.snapshot ?? null;
  const activeUsageModel =
    [
      composerModelSelectionApplies ? composerSelectedModelSelection : null,
      activeThread?.modelSelection,
    ].find((selection) => selection?.instanceId === activeProviderInstanceId)?.model ?? null;
  const conversationProviderStatus =
    providerStatuses.find((status) => status.instanceId === activeRuntime?.providerInstanceId) ??
    activeProviderStatus;
  const supportsConversationRollback =
    canOperateThread &&
    conversationProviderStatus !== null &&
    conversationProviderStatus.supportsConversationRollback !== false;
  const phase = derivePhase(activeRuntime);
  const serverThreadId = serverThread?.id;
  const serverThreadEnvironmentId = serverThread?.environmentId;
  const setThreadError = makeThreadErrorSetter({
    routeThreadRef,
    routeThreadKey,
    draftId,
    serverThreadRef:
      serverThreadId !== undefined && serverThreadEnvironmentId !== undefined
        ? { threadId: serverThreadId, environmentId: serverThreadEnvironmentId }
        : null,
    setLocalServerErrorsByThreadKey,
    setLocalDraftErrorsByDraftId,
  });

  return {
    diffOpen,
    rightPanelState,
    shouldUsePlanSidebarSheet,
    activeRightPanelSurface,
    activePreviewState,
    resolvePreviewRuntimeTabId,
    activePreviewMiniPlayer,
    panelTerminalIds,
    canReuseTerminal,
    previewPanelOpen,
    rightPanelOpen,
    panelAnimationsActive,
    panelAnimationDurationMs,
    rightPanelPresent,
    rightPanelControlsInPanel,
    rightPanelControlsAtRoot,
    renderedRightPanelSurface,
    renderedRightPanelSurfaces,
    previewMiniPlayerVisible,
    canMaximizeRightPanel,
    rightPanelMaximized,
    inlineRightPanelOwnsTitleBar,
    threadPanelPopoverHandle,
    chatCanvasStore,
    latestRunSettled,
    activeProjectRef,
    activeProject,
    activeProjectSettings,
    activeProjectScripts,
    projectCloneBannerItem,
    projectCloneSendBlockReason,
    activeProjectDefaultModelSelection,
    handleNewThreadInActiveProject,
    handleNewThreadInActiveProjectStable,
    projectGroupingSettings,
    activeDraftLogicalProjectKey,
    handleOpenDraftProjectSettingsStable,
    activeProjectKey,
    pendingFileSurfaceIds,
    handleFilePendingChangeStable,
    configuredPreviewUrls,
    activeEnvironmentUnavailable,
    activeEnvironmentUnavailableLabel,
    activeEnvironmentUnavailableState,
    activeProjectIsScratch,
    logicalProjectEnvironments,
    canAutoBalanceEnvironments,
    showComposerEnvironmentIndicator,
    linkCheckoutPullRequest,
    handlePreparedPullRequestThreadStable,
    openPullRequestDialogStable,
    serverConfig,
    providerEnvironmentId,
    gitCwd,
    providerStatuses,
    composerModelSelectionApplies,
    lockedProvider,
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
    automaticEnvironment,
    systemComposerBannerItems,
    providerInstanceEntries,
    selectedProviderEntry,
    selectedProvider,
    activeProviderInstanceId,
    activeProviderStatus,
    activeUsageModel,
    supportsConversationRollback,
    phase,
    setThreadError,
  };
}
