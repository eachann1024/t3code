import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as BotCollabStore from "../bot-collab/BotCollabStore.ts";
import * as RemoteDelegation from "../peer/RemoteDelegation.ts";
import { type OrchestratorMcpServiceShape } from "./orchestrator/OrchestratorMcpServiceShape.ts";
import { makeOrchestratorMcpContext } from "./orchestrator/OrchestratorMcpContext.ts";
import { makeModelTools } from "./orchestrator/OrchestratorMcpModels.ts";
import { makeTaskTools } from "./orchestrator/OrchestratorMcpTasks.ts";
import { makeThreadTools } from "./orchestrator/OrchestratorMcpThreads.ts";
import { makeScheduledTaskTools } from "./orchestrator/OrchestratorMcpSchedules.ts";
import { makeSecretRequest } from "./orchestrator/OrchestratorMcpSecrets.ts";

export {
  isThreadManagementError,
  threadManagementFailure,
} from "./orchestrator/OrchestratorMcpShared.ts";
export { type OrchestratorMcpServiceShape } from "./orchestrator/OrchestratorMcpServiceShape.ts";
export {
  withWorkspaceModels,
  requireAdvertisedModel,
  validateModelOptions,
} from "./orchestrator/OrchestratorMcpModels.ts";

export class OrchestratorMcpService extends Context.Service<
  OrchestratorMcpService,
  OrchestratorMcpServiceShape
>()("t3/mcp/OrchestratorMcpService") {}

const make = Effect.gen(function* () {
  const random = yield* SecureRandom.SecureRandom;
  const threadManagement = yield* ThreadManagementService.ThreadManagementService;
  const providerRegistry = yield* ProviderRegistry.ProviderRegistry;
  const providerAdapters = yield* ProviderAdapterRegistry.ProviderAdapterRegistryV2;
  const scheduledTasks = yield* ScheduledTaskService.ScheduledTaskService;
  const botStore = yield* Effect.serviceOption(BotCollabStore.BotCollabStore);
  const projects = yield* ProjectService.ProjectService;
  const threadLaunch = yield* ThreadLaunchService.ThreadLaunchService;
  const gitDriver = yield* GitVcsDriver.GitVcsDriver;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const remoteDelegation = yield* RemoteDelegation.RemoteDelegation;
  const secretRequests = yield* SecretRequests.SecretRequests;

  const {
    requireProject,
    requireCapability,
    loadThreadRecords,
    loadCallerRecords,
    loadTasks,
    loadCaller,
    loadThreadCaller,
    resolveProjectTarget,
    loadScopedThread,
    assertLiveCallerForOtherThread,
    assertLiveCallerForOtherProject,
    assertLiveCaller,
    requestKey,
  } = makeOrchestratorMcpContext({ random, threadManagement, projects });
  const {
    loadProviders,
    parentWorkspaceCwd,
    assertTargetEnabledForProject,
    resolveTargetRechecking,
    capabilities,
  } = makeModelTools({
    threadManagement,
    providerRegistry,
    providerAdapters,
    projects,
    serverSettings,
    loadCaller,
  });
  const { readTask, delegateTask, mergeTaskGroup, taskStatus, cancelTask } = makeTaskTools({
    threadManagement,
    threadLaunch,
    gitDriver,
    remoteDelegation,
    requireProject,
    requireCapability,
    loadThreadRecords,
    loadCallerRecords,
    loadTasks,
    loadThreadCaller,
    loadProviders,
    parentWorkspaceCwd,
    resolveTargetRechecking,
    requestKey,
  });
  const { createThreads, listThreads, readThread, sendToThread, waitForThread, interruptThread } =
    makeThreadTools({
      threadManagement,
      requireProject,
      loadThreadRecords,
      loadTasks,
      loadCaller,
      loadThreadCaller,
      resolveProjectTarget,
      loadScopedThread,
      assertLiveCallerForOtherThread,
      loadProviders,
      parentWorkspaceCwd,
      assertTargetEnabledForProject,
      resolveTargetRechecking,
      requestKey,
      readTask,
    });
  const { scheduleTask, listScheduledTasks, updateScheduledTask, deleteScheduledTask } =
    makeScheduledTaskTools({
      threadManagement,
      scheduledTasks,
      botStore,
      gitDriver,
      serverSettings,
      requireProject,
      loadCaller,
      resolveProjectTarget,
      assertLiveCallerForOtherProject,
      assertLiveCaller,
    });
  const { requestSecret } = makeSecretRequest({
    threadManagement,
    secretRequests,
    loadThreadCaller,
    requestKey,
  });

  return OrchestratorMcpService.of({
    scheduleTask,
    listScheduledTasks,
    updateScheduledTask,
    deleteScheduledTask,
    requestSecret,
    capabilities,
    delegateTask,
    mergeTaskGroup,
    taskStatus,
    cancelTask,
    createThreads,
    listThreads,
    readThread,
    sendToThread,
    waitForThread,
    interruptThread,
  });
});

export const layer: Layer.Layer<
  OrchestratorMcpService,
  never,
  | SecureRandom.SecureRandom
  | ThreadManagementService.ThreadManagementService
  | ThreadLaunchService.ThreadLaunchService
  | GitVcsDriver.GitVcsDriver
  | ProviderRegistry.ProviderRegistry
  | ProviderAdapterRegistry.ProviderAdapterRegistryV2
  | ScheduledTaskService.ScheduledTaskService
  | ProjectService.ProjectService
  | SecretRequests.SecretRequests
  | ServerSettings.ServerSettingsService
  | RemoteDelegation.RemoteDelegation
> = Layer.effect(OrchestratorMcpService, make);
