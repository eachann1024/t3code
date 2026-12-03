import { AgentToolsListError } from "@t3tools/contracts";
import { listAgentTools } from "../mcp/resolveAgentTools.ts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import {
  AcpRegistryOperationError,
  type AuthSessionId,
  ProviderUploadFeedbackError,
  ProviderSetupError,
  WS_METHODS,
} from "@t3tools/contracts";
import type * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import type * as McpAppRequests from "../mcpApps/McpAppRequests.ts";
import type * as McpSignIn from "../mcpApps/McpSignIn.ts";
import type * as ProviderSessionManager from "../orchestration-v2/ProviderSessionManager.ts";
import type * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import type * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import type * as ProviderMaintenanceRunner from "../provider/providerMaintenanceRunner.ts";
import type * as ProviderAuthService from "../provider/ProviderAuthService.ts";
import type * as ProviderInstallation from "../provider/providerInstallation.ts";
import type * as ServerSettings from "../serverSettings.ts";
import type * as ProjectService from "../project/ProjectService.ts";
import type * as UsageLimitSources from "../usage/UsageLimitSources.ts";
import type { WsRpcHandlers } from "./rpcHandlers.ts";

const isProviderUploadFeedbackError = Schema.is(ProviderUploadFeedbackError);

export const makeProviderHandlers = ({
  currentSessionId,
  threadManagement,
  projectService,
  providerSessionsV2,
  mcpAppRequests,
  mcpSignIn,
  usageLimitSources,
  providerRegistry,
  providerInstances,
  providerMaintenanceRunner,
  providerAuth,
  providerInstallation,
  serverSettings,
}: {
  readonly currentSessionId: AuthSessionId;
  readonly threadManagement: ThreadManagementService.ThreadManagementService["Service"];
  readonly projectService: ProjectService.ProjectService["Service"];
  readonly providerSessionsV2: ProviderSessionManager.ProviderSessionManagerV2["Service"];
  readonly mcpAppRequests: McpAppRequests.McpAppRequests["Service"];
  readonly mcpSignIn: McpSignIn.McpSignIn["Service"];
  readonly usageLimitSources: UsageLimitSources.UsageLimitSources["Service"];
  readonly providerRegistry: ProviderRegistry.ProviderRegistry["Service"];
  readonly providerInstances: ProviderInstanceRegistry.ProviderInstanceRegistry["Service"];
  readonly providerMaintenanceRunner: ProviderMaintenanceRunner.ProviderMaintenanceRunner["Service"];
  readonly providerAuth: ProviderAuthService.ProviderAuthService["Service"];
  readonly providerInstallation: ProviderInstallation.ProviderInstallation["Service"];
  readonly serverSettings: ServerSettings.ServerSettingsService["Service"];
}) => {
  const acpRegistryRemovedError = (reason: AcpRegistryOperationError["reason"]) =>
    Effect.fail(
      new AcpRegistryOperationError({
        reason,
        message: "ACP registry provider is not enabled in this build.",
      }),
    );

  return {
    [WS_METHODS.serverSearchAcpRegistry]: (_input) =>
      acpRegistryRemovedError("agent_not_configured"),
    [WS_METHODS.serverPrepareAcpRegistryAgent]: (_input) =>
      acpRegistryRemovedError("install_failed"),
    [WS_METHODS.serverUninstallAcpRegistryManagedBinary]: (_input) =>
      acpRegistryRemovedError("agent_not_configured"),
    [WS_METHODS.serverAcceptAcpRegistryUrlAuth]: (_input) => Effect.succeed({ accepted: false }),
    [WS_METHODS.serverListAcpRegistrySessions]: (_input) =>
      acpRegistryRemovedError("session_list_unsupported"),
    [WS_METHODS.serverImportAcpRegistrySession]: (_input) =>
      acpRegistryRemovedError("session_import_failed"),
    [WS_METHODS.serverDeleteAcpRegistrySession]: (_input) =>
      acpRegistryRemovedError("session_delete_unsupported"),
    [WS_METHODS.serverListAcpRegistryProviders]: (_input) =>
      acpRegistryRemovedError("providers_unsupported"),
    [WS_METHODS.serverSetAcpRegistryProvider]: (_input) =>
      acpRegistryRemovedError("provider_configuration_failed"),
    [WS_METHODS.serverDisableAcpRegistryProvider]: (_input) =>
      acpRegistryRemovedError("provider_configuration_failed"),
    [WS_METHODS.serverLogoutAcpRegistry]: (_input) => acpRegistryRemovedError("logout_unsupported"),

    [WS_METHODS.mcpAppsCallTool]: (input) => mcpAppRequests.callTool(input),
    [WS_METHODS.mcpAppsToolInfo]: (input) => mcpAppRequests.toolInfo(input),
    [WS_METHODS.mcpAppsUpdateModelContext]: (input) => mcpAppRequests.updateModelContext(input),
    [WS_METHODS.mcpAppsReadResource]: (input) => mcpAppRequests.readResource(input),
    [WS_METHODS.providerMcpSignInStart]: (input) => mcpSignIn.start(input),
    [WS_METHODS.providerMcpSignInComplete]: (input) => mcpSignIn.complete(input),
    [WS_METHODS.providerUploadFeedback]:
      /* Request instrumentation already owns the span; keep this helper in that context. */
      Effect.fnUntraced(
        function* (input) {
          const projection = yield* threadManagement.getThreadRecords(input.threadId, [
            "providerThreads",
          ]);
          const providerThread =
            projection.providerThreads.find(
              (candidate) => candidate.id === projection.thread.activeProviderThreadId,
            ) ?? projection.providerThreads.at(-1);
          const providerSessionId = providerThread?.providerSessionId ?? null;
          if (providerThread === undefined || providerSessionId === null) {
            return yield* new ProviderUploadFeedbackError({
              threadId: input.threadId,
              cause: "No provider session has run in this thread yet.",
            });
          }
          const runtime = Option.getOrNull(yield* providerSessionsV2.get(providerSessionId));
          if (runtime === null) {
            return yield* new ProviderUploadFeedbackError({
              threadId: input.threadId,
              cause: "The provider session is no longer running. Send a message first.",
            });
          }
          if (runtime.uploadFeedback === undefined) {
            return yield* new ProviderUploadFeedbackError({
              threadId: input.threadId,
              cause: `Provider '${runtime.driver}' does not support feedback uploads.`,
            });
          }
          return yield* runtime.uploadFeedback({
            providerThread,
            ...(input.reason === undefined ? {} : { reason: input.reason }),
          });
        },
        (effect, input) =>
          effect.pipe(
            Effect.mapError((cause) =>
              isProviderUploadFeedbackError(cause)
                ? cause
                : new ProviderUploadFeedbackError({
                    threadId: input.threadId,
                    cause,
                  }),
            ),
          ),
      ),
    [WS_METHODS.serverUpdateProvider]: (input) => providerMaintenanceRunner.updateProvider(input),
    [WS_METHODS.providerConsumeResetCredit]:
      /* Request instrumentation already owns the span; keep this helper in that context. */
      Effect.fnUntraced(function* (input) {
        if ("sourceId" in input) return yield* usageLimitSources.consumeResetCredit(input);
        const instance = yield* providerInstances.getInstance(input.instanceId);
        if (instance === undefined || !instance.enabled) {
          return yield* new ProviderSetupError({
            instanceId: input.instanceId,
            operation: "consume-reset-credit",
            detail: instance ? "This provider is disabled." : "Provider instance not found.",
          });
        }
        if (instance.consumeResetCredit === undefined) {
          return yield* new ProviderSetupError({
            instanceId: input.instanceId,
            operation: "consume-reset-credit",
            detail: "This provider does not bank reset credits.",
          });
        }
        const outcome = yield* instance.consumeResetCredit(input.creditId).pipe(
          Effect.mapError(
            (error) =>
              new ProviderSetupError({
                instanceId: input.instanceId,
                operation: "consume-reset-credit",
                detail: error.detail,
                cause: error,
              }),
          ),
        );
        return { outcome };
      }),
    [WS_METHODS.providerAuthStart]: (input) => providerAuth.start(input, currentSessionId),
    [WS_METHODS.providerAuthRespond]: (input) =>
      Effect.annotateCurrentSpan({ instanceId: input.instanceId }).pipe(
        Effect.andThen(providerAuth.respond(input, currentSessionId)),
      ),
    [WS_METHODS.providerAuthComplete]: (input) => providerAuth.complete(input, currentSessionId),
    [WS_METHODS.chatGptReconnectProfile]: (input) => providerAuth.reconnectProfile(input),
    [WS_METHODS.chatGptImportProfile]: (input) => providerAuth.importProfile(input),
    [WS_METHODS.chatGptHandoffSubscribe]: (_input) => Stream.empty,
    [WS_METHODS.providerAuthCancel]: (input) => providerAuth.cancel(input, currentSessionId),
    [WS_METHODS.providerAuthRemoveMethod]: (input) => providerAuth.removeMethod(input),
    [WS_METHODS.providerAuthLogout]: (input) => providerAuth.logout(input),
    [WS_METHODS.providerAuthSubscribe]: (input) => providerAuth.subscribe(input, currentSessionId),
    [WS_METHODS.providerInstallStart]: (input) => providerInstallation.start(input),
    [WS_METHODS.providerInstallCancel]: (input) => providerInstallation.cancel(input),
    [WS_METHODS.providerInstallSubscribe]: (input) => providerInstallation.subscribe(input),
    [WS_METHODS.providerInstallRemove]: (input) => providerInstallation.remove(input),

    [WS_METHODS.toolsList]: Effect.fnUntraced(function* (input) {
      const thread =
        input.threadId === undefined
          ? undefined
          : (yield* threadManagement.getThreadRecords(input.threadId, []).pipe(
              Effect.mapError(
                (cause) =>
                  new AgentToolsListError({
                    message: `Couldn't read thread ${input.threadId}.`,
                    cause,
                  }),
              ),
            )).thread;
      const projectId = thread?.projectId ?? input.projectId ?? null;
      // Some providers (Claude) scan skills per folder: the thread's worktree or project root.
      const cwd =
        thread?.worktreePath ??
        (projectId === null
          ? undefined
          : Option.getOrUndefined(
              Option.map(
                yield* projectService
                  .getById(projectId)
                  .pipe(Effect.orElseSucceed(() => Option.none())),
                (project) => project.workspaceRoot,
              ),
            ));
      if (cwd !== undefined) {
        const scanCwd = yield* projectService.workspaceScanDirectory(cwd);
        yield* Effect.forEach(
          (yield* providerRegistry.getProviders).filter((provider) => provider.enabled),
          (provider) =>
            providerRegistry.refreshWorkspaceSnapshot({
              instanceId: provider.instanceId,
              cwd,
              scanCwd,
            }),
          { concurrency: "unbounded", discard: true },
        );
      }
      return listAgentTools({
        settings: yield* serverSettings.getSettings,
        projectId,
        overrides: thread?.toolOverrides,
        providers: yield* providerRegistry.getProviders,
        cwd,
      });
    }),
  } satisfies Partial<WsRpcHandlers>;
};
