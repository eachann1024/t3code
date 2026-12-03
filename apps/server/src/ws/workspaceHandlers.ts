import { OrchestrationDispatchCommandError } from "@t3tools/contracts";
import * as Base64 from "effect/encoding/Base64";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import {
  CommandId,
  type MessageId,
  type ProjectEntriesFailure,
  type ProjectFileFailure,
  type ProjectFileOperation,
  type ProjectMutation,
  ProjectListEntriesError,
  ProjectReadFileError,
  ProjectSearchContentsError,
  ProjectSearchEntriesError,
  ProjectWriteFileError,
  ProjectMutationError,
  type FilesystemBrowseFailure,
  FilesystemBrowseError,
  AssetWorkspaceContextNotFoundError,
  AssetWorkspaceContextResolutionError,
  SOURCE_CONTROL_MEDIA_ASSET,
  ChatAttachmentId,
  PersistChatAttachmentsError,
  type ThreadId,
  WS_METHODS,
} from "@t3tools/contracts";
import * as ServerConfig from "../config.ts";
import type * as ExternalLauncher from "../process/externalLauncher.ts";
import type * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import type * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import type * as ServerRuntimeStartup from "../serverRuntimeStartup.ts";
import { issueAssetUrl } from "../assets/AssetAccess.ts";
import {
  attachmentRelativePath,
  chatAttachmentStableKey,
  createDeterministicAttachmentId,
} from "../attachmentStore.ts";
import { parseBase64DataUrl } from "../imageMime.ts";
import { deletePendingAttachment, issueAttachmentUploadUrl } from "../assets/AttachmentUpload.ts";
import type * as WorkspaceEntries from "../workspace/WorkspaceEntries.ts";
import type * as WorkspaceFolders from "../workspace/WorkspaceFolders.ts";
import type * as TaskFolders from "../workspace/TaskFolders.ts";
import type * as KnownWorkspaces from "../workspace/KnownWorkspaces.ts";
import type * as WorkspaceFileSystem from "../workspace/WorkspaceFileSystem.ts";
import type * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import type * as ProjectEnrichmentService from "../project/ProjectEnrichmentService.ts";
import type * as ProjectService from "../project/ProjectService.ts";
import type * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import type * as ScratchThreadPromotion from "../project/ScratchThreadPromotion.ts";
import { mutateProjectWithClone } from "../project/ProjectMutation.ts";
import type * as ProjectCloneTracker from "../project/ProjectCloneTracker.ts";
import type * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import { isNetworkPath } from "@t3tools/shared/path";
import type * as AgentSessionScanner from "../project/AgentSessionScanner.ts";
import type * as AgentSessionImporter from "../project/AgentSessionImporter.ts";
import type { WsRpcHandlers } from "./rpcHandlers.ts";

function unexpectedCompatibilityError(error: never): never {
  throw new Error(`Unhandled compatibility error: ${String(error)}`);
}

const persistChatAttachments = Effect.fn("ws.assets.persistChatAttachments")(function* (input: {
  readonly threadId: ThreadId;
  readonly messageId: MessageId;
  readonly attachments: ReadonlyArray<{
    readonly type: "image";
    readonly name: string;
    readonly mimeType: string;
    readonly sizeBytes: number;
    readonly dataUrl: string;
  }>;
}) {
  const config = yield* ServerConfig.ServerConfig;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  return yield* Effect.forEach(
    input.attachments.map((attachment, index) => ({ attachment, index })),
    Effect.fn("ws.assets.persistChatAttachment")(function* ({ attachment, index }) {
      const parsed = parseBase64DataUrl(attachment.dataUrl);
      if (parsed === null || parsed.mimeType !== attachment.mimeType.toLowerCase()) {
        return yield* new PersistChatAttachmentsError({
          message: `Attachment ${attachment.name} has an invalid image payload.`,
        });
      }
      const bytes = yield* Effect.fromResult(Base64.decode(parsed.base64)).pipe(
        Effect.mapError(
          (cause) =>
            new PersistChatAttachmentsError({
              message: `Attachment ${attachment.name} is not valid base64.`,
              cause,
            }),
        ),
      );
      if (bytes.byteLength !== attachment.sizeBytes) {
        return yield* new PersistChatAttachmentsError({
          message: `Attachment ${attachment.name} size does not match its payload.`,
        });
      }
      const rawId = createDeterministicAttachmentId(
        input.threadId,
        chatAttachmentStableKey(input.messageId, index, bytes),
      );
      if (rawId === null) {
        return yield* new PersistChatAttachmentsError({
          message: "Could not allocate an attachment identifier.",
        });
      }
      const persisted = {
        type: "image" as const,
        id: ChatAttachmentId.make(rawId),
        name: attachment.name,
        mimeType: attachment.mimeType,
        sizeBytes: attachment.sizeBytes,
      };
      yield* fileSystem
        .writeFile(path.join(config.attachmentsDir, attachmentRelativePath(persisted)!), bytes)
        .pipe(
          Effect.mapError(
            (cause) =>
              new PersistChatAttachmentsError({
                message: `Could not persist attachment ${attachment.name}.`,
                cause,
              }),
          ),
        );
      return persisted;
    }),
    { concurrency: 2 },
  );
});

function projectEntriesFailureContext(error: WorkspaceEntries.WorkspaceEntriesError): {
  readonly failure: ProjectEntriesFailure;
  readonly normalizedCwd?: string;
  readonly timeout?: string;
  readonly detail?: string;
} {
  switch (error._tag) {
    case "WorkspaceRootNotExistsError":
      return {
        failure: "workspace_root_not_found",
        normalizedCwd: error.normalizedWorkspaceRoot,
      };
    case "WorkspaceRootCreateFailedError":
      return {
        failure: "workspace_root_create_failed",
        normalizedCwd: error.normalizedWorkspaceRoot,
      };
    case "WorkspaceRootStatFailedError":
      return {
        failure: "workspace_root_stat_failed",
        normalizedCwd: error.normalizedWorkspaceRoot,
        detail: error.phase,
      };
    case "WorkspaceRootNotDirectoryError":
      return {
        failure: "workspace_root_not_directory",
        normalizedCwd: error.normalizedWorkspaceRoot,
      };
    case "WorkspaceEntriesReadDirectoryError":
      return {
        failure: "directory_list_failed",
        ...(error.cwd !== undefined ? { normalizedCwd: error.cwd } : {}),
        detail: error.message,
      };
    case "WorkspaceSearchIndexCreateFailed":
      return {
        failure: "search_index_create_failed",
        normalizedCwd: error.cwd,
        detail: error.reason,
      };
    case "WorkspaceSearchIndexScanTimedOut":
      return {
        failure: "search_index_scan_timed_out",
        normalizedCwd: error.cwd,
        timeout: error.timeout,
      };
    case "WorkspaceSearchIndexSearchFailed":
      return {
        failure: "search_index_search_failed",
        normalizedCwd: error.cwd,
        detail: error.reason,
      };
    default:
      return unexpectedCompatibilityError(error);
  }
}

function filesystemBrowseFailureContext(error: WorkspaceEntries.WorkspaceEntriesBrowseError): {
  readonly failure: FilesystemBrowseFailure;
  readonly parentPath?: string;
  readonly platform?: string;
  readonly pathMissing?: boolean;
} {
  switch (error._tag) {
    case "WorkspaceEntriesWindowsPathUnsupportedError":
      return { failure: "windows_path_unsupported", platform: error.platform };
    case "WorkspaceEntriesCurrentProjectRequiredError":
      return { failure: "current_project_required" };
    case "WorkspaceEntriesReadDirectoryError":
      return {
        failure: "read_directory_failed",
        parentPath: error.parentPath,
        ...(error.pathMissing ? { pathMissing: true } : {}),
      };
    default:
      return unexpectedCompatibilityError(error);
  }
}

function projectFileFailureContext(
  error:
    | WorkspaceFileSystem.WorkspaceFileSystemError
    | WorkspacePaths.WorkspacePathOutsideRootError
    | KnownWorkspaces.UnknownWorkspaceError,
): {
  readonly failure: ProjectFileFailure;
  readonly resolvedPath?: string;
  readonly resolvedWorkspaceRoot?: string;
  readonly operation?: ProjectFileOperation;
  readonly operationPath?: string;
} {
  switch (error._tag) {
    case "WorkspacePathOutsideRootError":
    case "UnknownWorkspaceError":
      return { failure: "workspace_path_outside_root" };
    case "WorkspaceFileSystemOperationError":
      return {
        failure: "operation_failed",
        resolvedPath: error.resolvedPath,
        operation: error.operation,
        operationPath: error.operationPath,
      };
    case "WorkspaceFilePathEscapeError":
      return {
        failure: "resolved_path_outside_root",
        resolvedPath: error.resolvedPath,
        resolvedWorkspaceRoot: error.resolvedWorkspaceRoot,
      };
    case "WorkspacePathNotFileError":
      return { failure: "path_not_file", resolvedPath: error.resolvedPath };
    case "WorkspaceBinaryFileError":
      return { failure: "binary_file", resolvedPath: error.resolvedPath };
    default:
      return unexpectedCompatibilityError(error);
  }
}

export const makeWorkspaceHandlers = ({
  threadManagement,
  projectStore,
  projectService,
  managedFolders,
  scratchThreadPromotion,
  projectCloneTracker,
  repositoryIdentityResolver,
  projectEnrichment,
  agentSessionScanner,
  agentSessionImporter,
  externalLauncher,
  startup,
  workspaceEntries,
  workspaceFolders,
  taskFolders,
  workspaceFileSystem,
  refreshGitStatus,
}: {
  readonly threadManagement: ThreadManagementService.ThreadManagementService["Service"];
  readonly projectStore: ProjectStore.ProjectStoreV2["Service"];
  readonly projectService: ProjectService.ProjectService["Service"];
  readonly managedFolders: ManagedProjectFolders.ManagedProjectFolders["Service"];
  readonly scratchThreadPromotion: ScratchThreadPromotion.ScratchThreadPromotion["Service"];
  readonly projectCloneTracker: ProjectCloneTracker.ProjectCloneTracker["Service"];
  readonly repositoryIdentityResolver: RepositoryIdentityResolver.RepositoryIdentityResolver["Service"];
  readonly projectEnrichment: ProjectEnrichmentService.ProjectEnrichmentService["Service"];
  readonly agentSessionScanner: AgentSessionScanner.AgentSessionScanner["Service"];
  readonly agentSessionImporter: AgentSessionImporter.AgentSessionImporter["Service"];
  readonly externalLauncher: ExternalLauncher.ExternalLauncher["Service"];
  readonly startup: ServerRuntimeStartup.ServerRuntimeStartup["Service"];
  readonly workspaceEntries: WorkspaceEntries.WorkspaceEntries["Service"];
  readonly workspaceFolders: WorkspaceFolders.WorkspaceFolders["Service"];
  readonly taskFolders: TaskFolders.TaskFolders["Service"];
  readonly workspaceFileSystem: WorkspaceFileSystem.WorkspaceFileSystem["Service"];
  readonly refreshGitStatus: (cwd: string) => Effect.Effect<void>;
}) => {
  const mutateProject = Effect.fn("ws.projects.mutate")(function* (mutation: ProjectMutation) {
    return yield* mutateProjectWithClone(projectService, projectCloneTracker, mutation);
  });

  return {
    [WS_METHODS.projectCloneStart]: (input) =>
      projectCloneTracker.start(input, {
        createProject: (project) =>
          projectService
            .create({
              commandId: CommandId.make(`project-clone-create:${project.projectId}`),
              projectId: project.projectId,
              title: project.title,
              workspaceRoot: project.workspaceRoot,
              createWorkspaceRootIfMissing: true,
            })
            .pipe(
              Effect.asVoid,
              Effect.mapError((cause) =>
                cause._tag === "ProjectConflictError"
                  ? cause
                  : new OrchestrationDispatchCommandError({
                      message: "Failed to create clone project.",
                      cause,
                    }),
              ),
            ),
        onCloned: (project) =>
          repositoryIdentityResolver.resolve(project.workspaceRoot, { refresh: true }).pipe(
            Effect.andThen(
              projectService.update({
                commandId: CommandId.make(`project-clone-done:${project.projectId}`),
                projectId: project.projectId,
              }),
            ),
            Effect.andThen(refreshGitStatus(project.workspaceRoot)),
            // The folder was empty when the project was created, so the cached
            // enrichment says "no repository" and clients cannot group it yet.
            Effect.andThen(projectEnrichment.invalidate([project.workspaceRoot])),
            Effect.andThen(projectEnrichment.request(project.workspaceRoot)),
            Effect.ignoreCause({ log: true }),
          ),
      }),
    [WS_METHODS.projectsEnsureScratch]: () =>
      managedFolders.ensureScratchProject.pipe(
        Effect.mapError(
          (cause) => new OrchestrationDispatchCommandError({ message: cause.message, cause }),
        ),
      ),
    [WS_METHODS.projectsCreateNew]: (input) =>
      managedFolders
        .createNamedProject(input)
        .pipe(
          Effect.mapError(
            (cause) => new OrchestrationDispatchCommandError({ message: cause.message, cause }),
          ),
        ),
    [WS_METHODS.projectsCreateFromThread]: (input) =>
      scratchThreadPromotion
        .promote(input)
        .pipe(
          Effect.mapError(
            (cause) => new OrchestrationDispatchCommandError({ message: cause.message, cause }),
          ),
        ),
    [WS_METHODS.projectCloneCancel]: (input) =>
      projectCloneTracker.cancel(input.projectId).pipe(Effect.map((applied) => ({ applied }))),
    [WS_METHODS.projectCloneRetry]: (input) =>
      projectCloneTracker.retry(input.projectId).pipe(Effect.map((applied) => ({ applied }))),
    [WS_METHODS.subscribeProjectClones]: () => projectCloneTracker.stream,

    [WS_METHODS.projectsSearchEntries]: (input) =>
      workspaceEntries.search(input).pipe(
        Effect.mapError(
          (cause) =>
            new ProjectSearchEntriesError({
              cwd: input.cwd,
              queryLength: input.query.length,
              limit: input.limit,
              ...projectEntriesFailureContext(cause),
              cause,
            }),
        ),
      ),
    [WS_METHODS.projectsSearchContents]: (input) =>
      workspaceEntries.searchContents(input).pipe(
        Effect.mapError(
          (cause) =>
            new ProjectSearchContentsError({
              cwd: input.cwd,
              queryLength: input.query.length,
              limit: input.limit,
              ...projectEntriesFailureContext(cause),
              cause,
            }),
        ),
      ),
    [WS_METHODS.projectsListEntries]: (input) =>
      workspaceEntries.list(input).pipe(
        Effect.mapError(
          (cause) =>
            new ProjectListEntriesError({
              ...input,
              ...projectEntriesFailureContext(cause),
              cause,
            }),
        ),
      ),
    [WS_METHODS.projectsListIgnoredFiles]: (input) =>
      workspaceEntries.listIgnoredFiles(input).pipe(
        Effect.mapError(
          (cause) =>
            new ProjectListEntriesError({
              ...input,
              ...projectEntriesFailureContext(cause),
              cause,
            }),
        ),
      ),
    [WS_METHODS.projectsReadFile]: (input) =>
      workspaceFileSystem.readFile(input).pipe(
        Effect.mapError(
          (cause) =>
            new ProjectReadFileError({
              ...input,
              ...projectFileFailureContext(cause),
              cause,
            }),
        ),
      ),
    [WS_METHODS.projectsWriteFile]: (input) =>
      workspaceFileSystem.writeFile(input).pipe(
        Effect.mapError(
          (cause) =>
            new ProjectWriteFileError({
              cwd: input.cwd,
              relativePath: input.relativePath,
              ...projectFileFailureContext(cause),
              cause,
            }),
        ),
      ),
    [WS_METHODS.projectsMutate]: (mutation) =>
      startup.enqueueCommand(mutateProject(mutation)).pipe(
        Effect.mapError(
          (cause) =>
            new ProjectMutationError({
              commandId: mutation.commandId,
              message:
                cause._tag === "ProjectNotEmptyError" || cause._tag === "ProjectInvalidError"
                  ? cause.message
                  : "Failed to mutate project.",
              cause,
            }),
        ),
      ),
    [WS_METHODS.shellOpenInEditor]: (input) => externalLauncher.launchEditor(input),
    [WS_METHODS.filesystemGetMetadata]: (input) => workspaceFileSystem.getMetadata(input),
    [WS_METHODS.filesystemBrowse]: (input) =>
      workspaceEntries.browse(input).pipe(
        Effect.mapError(
          (cause) =>
            new FilesystemBrowseError({
              ...input,
              ...filesystemBrowseFailureContext(cause),
              cause,
            }),
        ),
      ),
    [WS_METHODS.workspaceListFolders]: (input) => workspaceFolders.list(input),
    [WS_METHODS.workspaceScanFolders]: (input) => workspaceFolders.scan(input),
    [WS_METHODS.workspaceTaskFolder]: (input) =>
      taskFolders.find(input.worktreePath).pipe(Effect.map((taskFolder) => ({ taskFolder }))),
    [WS_METHODS.workspaceAddTaskFolderRepository]: (input) => taskFolders.addRepository(input),
    [WS_METHODS.workspaceLayoutCommands]: (input) => taskFolders.layoutCommands(input.projectId),
    [WS_METHODS.attachmentsCreateUploadUrl]: (input) => issueAttachmentUploadUrl(input),
    [WS_METHODS.attachmentsDelete]: (input) => deletePendingAttachment(input.attachmentId),
    [WS_METHODS.agentSessionsScan]: () => agentSessionScanner.scan,
    [WS_METHODS.agentSessionsImport]: (input) =>
      agentSessionImporter.importRecentAgentThreads(input),
    [WS_METHODS.assetsCreateUrl]:
      /* Request instrumentation already owns the span; keep this helper in that context. */
      Effect.fnUntraced(function* (input) {
        const path = yield* Path.Path;
        if (
          input.resource._tag === "attachment" ||
          input.resource._tag === "native-app-icon" ||
          input.resource._tag === "environment-theme-background" ||
          input.resource._tag === "tool-output-image" ||
          input.resource._tag === SOURCE_CONTROL_MEDIA_ASSET ||
          // A network path is served only from the thread's project, looked up below.
          (input.resource._tag === "media-file" &&
            path.isAbsolute(input.resource.path) &&
            !isNetworkPath(input.resource.path))
        ) {
          return yield* issueAssetUrl({ resource: input.resource });
        }
        if (input.resource._tag === "draft-workspace-file") {
          return yield* issueAssetUrl({
            resource: input.resource,
            workspaceRoot: input.resource.cwd,
          });
        }
        if (input.resource._tag === "project-favicon") {
          const project = yield* projectStore.findActiveByWorkspaceRoot(input.resource.cwd).pipe(
            Effect.mapError(
              (cause) =>
                new AssetWorkspaceContextResolutionError({
                  resource: input.resource,
                  cause,
                }),
            ),
          );
          if (Option.isNone(project)) {
            return yield* new AssetWorkspaceContextNotFoundError({
              resource: input.resource,
            });
          }
          // Clone projects precede their files; clients retry asset URLs after clone completion.
          const clone = yield* projectCloneTracker.get(project.value.projectId);
          return yield* issueAssetUrl({
            resource: input.resource,
            ...(project.value.faviconPath ? { projectFaviconPath: project.value.faviconPath } : {}),
            ...(clone !== null && clone.destinationPath === project.value.workspaceRoot
              ? { projectCheckout: clone.phase === "done" ? "cloned" : "pending" }
              : {}),
          });
        }
        const thread = yield* threadManagement.getThreadRecords(input.resource.threadId, []).pipe(
          Effect.mapError(
            (cause) =>
              new AssetWorkspaceContextResolutionError({
                resource: input.resource,
                cause,
              }),
          ),
        );
        const project = yield* projectService.getById(thread.thread.projectId).pipe(
          Effect.mapError(
            (cause) =>
              new AssetWorkspaceContextResolutionError({
                resource: input.resource,
                cause,
              }),
          ),
        );
        if (Option.isNone(project)) {
          return yield* new AssetWorkspaceContextNotFoundError({
            resource: input.resource,
          });
        }
        return yield* issueAssetUrl({
          resource: input.resource,
          workspaceRoot: thread.thread.worktreePath ?? project.value.workspaceRoot,
        });
      }),
    [WS_METHODS.assetsPersistChatAttachments]: (input) =>
      persistChatAttachments(input).pipe(Effect.map((attachments) => ({ attachments }))),
  } satisfies Partial<WsRpcHandlers>;
};
