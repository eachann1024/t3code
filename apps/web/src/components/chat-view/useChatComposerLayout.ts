import { useFocusComposerOnThreadOpen } from "../chat/useFocusComposerOnThreadOpen";
import { configuredHostedAppUrl } from "../../hostedPairing";
import { useRightPanelActions } from "../chat/useRightPanelActions";
import { useStableCallback } from "../../hooks/useStableCallback";
import { resolveWorktreeRepositorySelection } from "@t3tools/client-runtime/state/thread-repositories";
import { ThreadId, ProviderInteractionMode, RuntimeMode } from "@t3tools/contracts";
import { resolveThreadReferenceCopyTarget } from "@t3tools/client-runtime/thread-reference";
import { useEffect, useLayoutEffect, useState } from "react";
import {
  mapAtomCommandResult,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import { AsyncResult } from "effect/reactivity";
import { copyThreadReference } from "../../lib/copyThreadReference";
import { threadPullRequestPanelTarget } from "../pullRequest/pullRequestDetail.logic";
import { isInSideChatPane } from "~/lib/sideChatPane";
import { useWorktreeRepositoryChoices } from "../../hooks/useWorktreeRepositoryChoices";
import { useRememberedWorktreeRepositories } from "../../worktreeRepositoryChoiceStore";
import { useOpenPanelPullRequestUrl } from "../../hooks/useOpenPanelPullRequestUrl";
import { type DraftThreadEnvMode } from "../../composerDraftStore";
import { resolveScrollToEndClearance } from "../composerFooterLayout";
import {
  offersWorkspaceModes,
  resolveEffectiveEnvMode,
  resolveLocalCheckoutBranchMismatch,
} from "../BranchToolbar.logic";
import {
  resolveThreadMetadataUpdateForNextTurn,
  resolveSendEnvMode,
  shouldRefocusComposerOnWindowFocus,
} from "../ChatView.logic";
import { observeResize } from "~/lib/observeResize";
import { useTimelineFollow } from "../chat/useTimelineFollow";
import { ignoreComposerFocus } from "./ChatViewShared";
import type { useChatRoute } from "./useChatRoute";
import type { useChatThread } from "./useChatThread";
import type { useChatWorkspace } from "./useChatWorkspace";
import type { useChatTimeline } from "./useChatTimeline";
import type { useChatPanels } from "./useChatPanels";

export function useChatComposerLayout(
  chatRoute: Pick<
    ReturnType<typeof useChatRoute>,
    | "messages"
    | "environmentId"
    | "threadId"
    | "onDiffPanelOpen"
    | "embedded"
    | "isBotOwnedThread"
    | "routeThreadKey"
    | "updateThreadMetadata"
    | "setThreadRuntimeMode"
    | "setThreadInteractionMode"
    | "draftThread"
    | "serverProjection"
    | "serverThread"
    | "threadStatus"
    | "isMobileViewport"
    | "isCoarsePointer"
    | "workspaceLayoutElement"
    | "pendingServerThreadEnvModeEntry"
    | "setPendingServerThreadEnvModeEntry"
    | "pendingServerThreadBranchEntry"
    | "setPendingServerThreadBranchEntry"
    | "pendingServerThreadStartFromOriginByThreadId"
    | "legendListRef"
    | "composerOverlayElement"
    | "composerTimelineInset"
    | "setComposerTimelineInset"
    | "composerTimelineInsetRef"
    | "setComposerReservedHeight"
    | "composerReservedHeightRef"
    | "composerExpandedHeightRef"
    | "setScrollToEndClearance"
  >,
  chatThread: Pick<
    ReturnType<typeof useChatThread>,
    | "terminalUiState"
    | "isServerThread"
    | "activeThread"
    | "activeActivityRun"
    | "isLocalDraftThread"
    | "activeMessageCount"
    | "activeThreadRef"
    | "activeThreadKey"
    | "browserAvailable"
    | "activeThreadShell"
    | "setTimelineAnchor"
    | "timelineAnchorMessageId"
  >,
  chatWorkspace: Pick<
    ReturnType<typeof useChatWorkspace>,
    | "diffOpen"
    | "activeRightPanelSurface"
    | "activePreviewState"
    | "previewPanelOpen"
    | "rightPanelOpen"
    | "canMaximizeRightPanel"
    | "rightPanelMaximized"
    | "activeProject"
    | "activeProjectSettings"
    | "activeProjectIsScratch"
    | "gitCwd"
    | "supportsPullRequests"
    | "envLocked"
  >,
  chatTimeline: Pick<
    ReturnType<typeof useChatTimeline>,
    | "resetLocalDispatch"
    | "timelineEntries"
    | "isPreparingWorktree"
    | "isDraftHeroState"
    | "gitStatusQuery"
  >,
  chatPanels: Pick<
    ReturnType<typeof useChatPanels>,
    | "activeProjectCwd"
    | "isGitRepo"
    | "diffAvailable"
    | "composerMounted"
    | "focusComposerStable"
    | "canOperatePreview"
    | "threadPanelPresentation"
    | "visiblePullRequests"
    | "linkedItemsSurfaceAvailable"
    | "deviceState"
    | "deviceStateLoaded"
    | "linkedThreadPullRequest"
    | "activeRunningTurnId"
  >,
) {
  const {
    messages,
    environmentId,
    threadId,
    onDiffPanelOpen,
    embedded,
    isBotOwnedThread,
    routeThreadKey,
    updateThreadMetadata,
    setThreadRuntimeMode,
    setThreadInteractionMode,
    draftThread,
    serverProjection,
    serverThread,
    threadStatus,
    isMobileViewport,
    isCoarsePointer,
    workspaceLayoutElement,
    pendingServerThreadEnvModeEntry,
    setPendingServerThreadEnvModeEntry,
    pendingServerThreadBranchEntry,
    setPendingServerThreadBranchEntry,
    pendingServerThreadStartFromOriginByThreadId,
    legendListRef,
    composerOverlayElement,
    composerTimelineInset,
    setComposerTimelineInset,
    composerTimelineInsetRef,
    setComposerReservedHeight,
    composerReservedHeightRef,
    composerExpandedHeightRef,
    setScrollToEndClearance,
  } = chatRoute;
  const {
    terminalUiState,
    isServerThread,
    activeThread,
    activeActivityRun,
    isLocalDraftThread,
    activeMessageCount,
    activeThreadRef,
    activeThreadKey,
    browserAvailable,
    activeThreadShell,
    setTimelineAnchor,
    timelineAnchorMessageId,
  } = chatThread;
  const {
    diffOpen,
    activeRightPanelSurface,
    activePreviewState,
    previewPanelOpen,
    rightPanelOpen,
    canMaximizeRightPanel,
    rightPanelMaximized,
    activeProject,
    activeProjectSettings,
    activeProjectIsScratch,
    gitCwd,
    supportsPullRequests,
    envLocked,
  } = chatWorkspace;
  const {
    resetLocalDispatch,
    timelineEntries,
    isPreparingWorktree,
    isDraftHeroState,
    gitStatusQuery,
  } = chatTimeline;
  const {
    activeProjectCwd,
    isGitRepo,
    diffAvailable,
    composerMounted,
    focusComposerStable,
    canOperatePreview,
    threadPanelPresentation,
    visiblePullRequests,
    linkedItemsSurfaceAvailable,
    deviceState,
    deviceStateLoaded,
    linkedThreadPullRequest,
    activeRunningTurnId,
  } = chatPanels;

  const persistThreadSettingsForNextTurn = async (input: {
    threadId: ThreadId;
    createdAt: string;
    branch?: string;
    runtimeMode: RuntimeMode;
    interactionMode: ProviderInteractionMode;
  }): Promise<AtomCommandResult<void, unknown>> => {
    if (!serverThread) {
      return AsyncResult.success(undefined);
    }

    let result: AtomCommandResult<void, unknown> = AsyncResult.success(undefined);
    const metadataUpdate = resolveThreadMetadataUpdateForNextTurn({
      currentModelSelection: serverThread.modelSelection,
      currentBranch: serverThread.branch,
      ...(input.branch ? { nextBranch: input.branch } : {}),
    });
    if (metadataUpdate) {
      result = mapAtomCommandResult(
        await updateThreadMetadata({
          environmentId,
          input: {
            threadId: input.threadId,
            ...metadataUpdate,
          },
        }),
        () => undefined,
      );
      if (result._tag === "Failure") {
        return result;
      }
    }

    const effectiveRuntimeMode = isBotOwnedThread ? "full-access" : input.runtimeMode;
    if (effectiveRuntimeMode !== serverThread.runtimeMode) {
      result = mapAtomCommandResult(
        await setThreadRuntimeMode({
          environmentId,
          input: {
            threadId: input.threadId,
            runtimeMode: effectiveRuntimeMode,
            createdAt: input.createdAt,
          },
        }),
        () => undefined,
      );
      if (result._tag === "Failure") {
        return result;
      }
    }

    if (input.interactionMode !== serverThread.interactionMode) {
      result = mapAtomCommandResult(
        await setThreadInteractionMode({
          environmentId,
          input: {
            threadId: input.threadId,
            interactionMode: input.interactionMode,
            createdAt: input.createdAt,
          },
        }),
        () => undefined,
      );
    }
    return result;
  };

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
    anchorNewTurn,
    attachTimelineViewport,
    attachComposerOverlay: attachFollowComposerOverlay,
  } = useTimelineFollow({
    legendListRef,
    composerTimelineInset,
    routeThreadKey,
    activeThreadKey,
    isServerThread,
    serverProjection,
    threadStatus,
    activeActivityRun,
    activeRunningTurnId,
    timelineEntries,
    timelineAnchorMessageId,
    setTimelineAnchor,
  });

  useFocusComposerOnThreadOpen(
    activeThreadRef,
    workspaceLayoutElement,
    !embedded,
    terminalUiState.terminalOpen,
    isCoarsePointer ? ignoreComposerFocus : focusComposerStable,
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- window focus listener that refocuses the composer after the window regains focus on a fine pointer
  useEffect(() => {
    if (
      embedded ||
      !activeThread?.id ||
      terminalUiState.terminalOpen ||
      isMobileViewport ||
      isCoarsePointer
    ) {
      return;
    }
    let frame: number | null = null;
    const onWindowFocus = () => {
      if (frame !== null) window.cancelAnimationFrame(frame);
      // Wait an extra frame after window focus so the composer treats focus as an expansion request.
      frame = window.requestAnimationFrame(() => {
        frame = window.requestAnimationFrame(() => {
          frame = null;
          if (document.querySelector("[data-mcp-app-fullscreen]") !== null) return;
          if (
            !isInSideChatPane(document.activeElement) &&
            shouldRefocusComposerOnWindowFocus(document.activeElement, document.getSelection())
          ) {
            focusComposerStable();
          }
        });
      });
    };
    window.addEventListener("focus", onWindowFocus);
    return () => {
      window.removeEventListener("focus", onWindowFocus);
      if (frame !== null) window.cancelAnimationFrame(frame);
    };
  }, [
    activeThread?.id,
    embedded,
    focusComposerStable,
    isCoarsePointer,
    isMobileViewport,
    terminalUiState.terminalOpen,
  ]);

  // Promotion drops draftId while a send may still be dispatching, so key by thread.
  const [localDispatchThreadId, setLocalDispatchThreadId] = useState(threadId);
  if (localDispatchThreadId !== threadId) {
    setLocalDispatchThreadId(threadId);
    resetLocalDispatch();
  }

  const activeWorktreePath = activeThread?.worktreePath ?? null;
  const derivedEnvMode: DraftThreadEnvMode = resolveEffectiveEnvMode({
    activeWorktreePath,
    hasServerThread: isServerThread,
    draftThreadEnvMode: isLocalDraftThread ? draftThread?.envMode : undefined,
    preparingWorktree: isPreparingWorktree,
  });
  const canOverrideServerThreadEnvMode = Boolean(
    isServerThread &&
    activeThread &&
    activeMessageCount === 0 &&
    activeThread.worktreePath === null &&
    !envLocked,
  );
  if (
    !canOverrideServerThreadEnvMode &&
    (pendingServerThreadEnvModeEntry !== null || pendingServerThreadBranchEntry !== null)
  ) {
    setPendingServerThreadEnvModeEntry(null);
    setPendingServerThreadBranchEntry(null);
  }
  const pendingServerThreadEnvMode =
    pendingServerThreadEnvModeEntry !== null &&
    pendingServerThreadEnvModeEntry.threadId === activeThread?.id
      ? pendingServerThreadEnvModeEntry.mode
      : null;
  const pendingServerThreadBranchEntryForThread =
    pendingServerThreadBranchEntry?.threadId === activeThread?.id
      ? pendingServerThreadBranchEntry
      : null;
  const setPendingServerThreadBranch = (branch: string | null) => {
    if (activeThread) setPendingServerThreadBranchEntry({ threadId: activeThread.id, branch });
  };
  const envMode: DraftThreadEnvMode = canOverrideServerThreadEnvMode
    ? (pendingServerThreadEnvMode ?? draftThread?.envMode ?? derivedEnvMode)
    : derivedEnvMode;
  const activeThreadBranch =
    canOverrideServerThreadEnvMode && pendingServerThreadBranchEntryForThread !== null
      ? pendingServerThreadBranchEntryForThread.branch
      : (activeThread?.branch ?? null);
  const startFromOrigin = isLocalDraftThread
    ? (draftThread?.startFromOrigin ?? false)
    : canOverrideServerThreadEnvMode
      ? (pendingServerThreadStartFromOriginByThreadId[activeThread?.id ?? ""] ??
        activeProjectSettings.settings.newWorktreesStartFromOrigin)
      : false;
  const worktreeRepositoryChoices = useWorktreeRepositoryChoices(activeProject);
  const workspaceModesOffered = offersWorkspaceModes({
    isScratchProject: activeProjectIsScratch,
    isGitRepo,
    tracksGitRepositories: worktreeRepositoryChoices.tracksGitRepositories,
  });
  const rememberedWorktreeRepositories = useRememberedWorktreeRepositories(activeProject ?? null);
  const sendEnvMode = resolveSendEnvMode({
    requestedEnvMode: envMode,
    isGitRepo,
    tracksGitRepositories: worktreeRepositoryChoices.tracksGitRepositories,
  });
  // Only a new thread's draft holds a choice; anything else leaves it to the server's default.
  const worktreeRepositories = resolveWorktreeRepositorySelection({
    choices: worktreeRepositoryChoices.choices,
    chosen: isLocalDraftThread
      ? (draftThread?.worktreeRepositories ?? rememberedWorktreeRepositories)
      : undefined,
  }).strategyRepositories;
  const localCheckoutBranchMismatch = isServerThread
    ? resolveLocalCheckoutBranchMismatch({
        effectiveEnvMode: envMode,
        activeWorktreePath,
        activeThreadBranch,
        currentGitBranch: gitStatusQuery.data?.refName ?? null,
      })
    : null;
  const publishComposerOverlayHeight = (height: number) => {
    const nextHeight = Math.ceil(height);
    if (nextHeight <= 0) return;
    if (composerTimelineInsetRef.current !== nextHeight) {
      composerTimelineInsetRef.current = nextHeight;
      setComposerTimelineInset(nextHeight);
    }
    // Reserve the expanded composer height for the terminal drawer and empty placeholder.
    // Keep it while the mobile strip collapses, but allow growth from approvals or tasks.
    // A hero overlay fills the pane, so reserve only its stack.
    const stack = composerOverlayElement?.querySelector<HTMLElement>(
      '[data-chat-composer-stack="true"]',
    );
    const expandedComposerHeight =
      isDraftHeroState && stack ? Math.ceil(stack.getBoundingClientRect().height) : nextHeight;
    const mobileCollapsed = Boolean(
      stack?.querySelector('[data-chat-composer-mobile-collapsed="true"]'),
    );
    if (!mobileCollapsed) composerExpandedHeightRef.current = expandedComposerHeight;
    const reservedHeight = Math.max(composerExpandedHeightRef.current, expandedComposerHeight);
    if (composerReservedHeightRef.current !== reservedHeight) {
      composerReservedHeightRef.current = reservedHeight;
      setComposerReservedHeight(reservedHeight);
    }
    const mainSurface = composerOverlayElement?.querySelector<HTMLElement>(
      '[data-chat-composer-main-surface="true"]',
    );
    const button =
      composerOverlayElement?.parentElement?.querySelector<HTMLElement>("[data-scroll-to-end]");
    const clearance =
      composerOverlayElement && mainSurface && button
        ? resolveScrollToEndClearance({
            overlayHeight: nextHeight,
            mainSurfaceTop: mainSurface.getBoundingClientRect().top,
            button: button.getBoundingClientRect(),
            attachments: Array.from(
              composerOverlayElement.querySelectorAll<HTMLElement>(
                '[data-composer-banner-surface="attached"]',
              ),
              (element) => element.getBoundingClientRect(),
            ),
          })
        : nextHeight;
    setScrollToEndClearance(clearance);
  };
  const publishComposerOverlayHeightStable = useStableCallback(publishComposerOverlayHeight);
  /* oxlint-disable react/exhaustive-effect-dependencies -- The refs are stable; thread switches and composer mounts trigger remeasurement. */
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- measures the composer overlay element before paint for a new thread or composer mount
  useLayoutEffect(() => {
    if (!composerOverlayElement) return;
    composerTimelineInsetRef.current = 0;
    composerReservedHeightRef.current = 0;
    composerExpandedHeightRef.current = 0;
    publishComposerOverlayHeightStable(composerOverlayElement.getBoundingClientRect().height);
  }, [
    activeThreadKey,
    composerMounted,
    composerOverlayElement,
    publishComposerOverlayHeightStable,
  ]);
  /* oxlint-enable react/exhaustive-effect-dependencies */

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- observes the composer overlay element's size before paint and publishes its height
  useLayoutEffect(() => {
    if (!composerOverlayElement) return;

    const updateHeight = () => {
      publishComposerOverlayHeightStable(composerOverlayElement.getBoundingClientRect().height);
    };

    updateHeight();
    // The hero overlay fills the pane, so the composer's own growth only shows on its stack.
    const stack = isDraftHeroState
      ? composerOverlayElement.querySelector<HTMLElement>('[data-chat-composer-stack="true"]')
      : null;
    return observeResize(
      stack ? [composerOverlayElement, stack] : composerOverlayElement,
      updateHeight,
    );
  }, [
    composerOverlayElement,
    isDraftHeroState,
    publishComposerOverlayHeightStable,
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- The scroll-to-bottom button changes the overlay's height without resizing the observed node first.
    showScrollToBottom,
  ]);
  const openPanelPullRequestUrl = useOpenPanelPullRequestUrl(activeThreadRef);
  const activeThreadReferenceCopyTarget =
    activeThreadRef === null || !isServerThread
      ? null
      : resolveThreadReferenceCopyTarget(
          {
            threadRef: activeThreadRef,
            title: activeThread?.title ?? "",
            openPanelPullRequestUrl,
            pullRequests: activeThread?.pullRequests,
            linkedPullRequestUrl: linkedThreadPullRequest?.url ?? null,
            hostedAppUrl: configuredHostedAppUrl(),
          },
          messages,
        );
  const copyActiveThreadReference = () => {
    if (activeThreadReferenceCopyTarget === null) return;
    void copyThreadReference(activeThreadReferenceCopyTarget);
  };
  const pullRequestPanelTarget = activeThread
    ? threadPullRequestPanelTarget({
        projectId: activeThread.projectId,
        pullRequests: visiblePullRequests,
        linkedPullRequest: linkedThreadPullRequest,
        branchPullRequest: activeThreadShell?.branchPullRequest ?? activeThread.branchPullRequest,
      })
    : null;
  const {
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
    shortcuts: rightPanelShortcuts,
  } = useRightPanelActions({
    activeThreadRef,
    activeProject,
    activeRightPanelSurface,
    activePreviewState,
    deviceState,
    deviceStateLoaded,
    pullRequestPanelTarget,
    threadPanelPresentation,
    isServerThread,
    embedded,
    diffAvailable,
    browserAvailable,
    canOperatePreview,
    diffOpen,
    previewPanelOpen,
    rightPanelOpen,
    canMaximizeRightPanel,
    rightPanelMaximized,
    supportsPullRequests,
    pullRequestsSurfaceAvailable: linkedItemsSurfaceAvailable,
    gitCwd,
    activeProjectCwd,
    onDiffPanelOpen,
  });
  const pullRequestSurfaceAvailable = supportsPullRequests && pullRequestPanelTarget !== null;

  return {
    persistThreadSettingsForNextTurn,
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
    anchorNewTurn,
    attachTimelineViewport,
    attachFollowComposerOverlay,
    canOverrideServerThreadEnvMode,
    setPendingServerThreadBranch,
    envMode,
    activeThreadBranch,
    startFromOrigin,
    workspaceModesOffered,
    sendEnvMode,
    worktreeRepositories,
    localCheckoutBranchMismatch,
    publishComposerOverlayHeightStable,
    copyActiveThreadReference,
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
    rightPanelShortcuts,
    pullRequestSurfaceAvailable,
  };
}
