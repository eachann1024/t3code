import {
  CommandId,
  DEFAULT_BOT_PATROL,
  DEFAULT_BOT_STALE_AFTER_DAYS,
  DEFAULT_BOT_STALE_ITEMS,
  DEFAULT_BOT_TIDY,
  MessageId,
  ProjectId,
  ThreadId,
  isProviderAvailable,
  type ModelSelection,
  type RuntimeMode,
  type ServerProvider,
} from "@t3tools/contracts";
import { LEADING_ORDER_TIER, pinOrderKeyBetween } from "@t3tools/shared/pinOrderKey";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Semaphore from "effect/Semaphore";
import { excludedBotModel, excludedBotProvider } from "./BotCollabServiceWorkerModels.ts";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as BotAvatarImage from "./BotAvatarImage.ts";
import { planBotSettingsWrite } from "./BotGlobalDefaults.ts";
import * as BotHome from "./BotHome.ts";
import { BOT_DESCRIPTION_MAX_LENGTH, BOT_NAME_MAX_LENGTH } from "./types.ts";
import type { BotAvatarSpec, BotRecord } from "./types.ts";
import {
  BotCollabError,
  type BotCreateInput,
  type BotModelCandidates,
} from "./BotCollabServiceTypes.ts";
import {
  decodeTrimmedNonEmptyString,
  BOT_RUNTIME_MODE,
  makeBotCollabError,
  fileFailure,
  type makeBotCollabContext,
} from "./BotCollabServiceShared.ts";
import { type BotCollabService } from "./BotCollabServiceTag.ts";
import { tidyTaskId, patrolTaskId, type makeBotRoutines } from "./BotCollabServiceRoutines.ts";
import { type makeBotMemory } from "./BotCollabServiceMemory.ts";
import { type makeBotWorkerModels } from "./BotCollabServiceWorkerModels.ts";
import { type makeBotSnapshots } from "./BotCollabServiceSnapshots.ts";
import { type makeBotActivity } from "./BotCollabServiceActivity.ts";
import { type makeBotPeers } from "./BotCollabServicePeers.ts";
import { type makeBotPostMerge } from "./BotCollabServicePostMerge.ts";
import { type makeBotWorkerLifecycle } from "./BotCollabServiceWorkerLifecycle.ts";

function nextBotPinOrderKey(ceilingKey: string | null): string {
  const candidate = pinOrderKeyBetween(null, ceilingKey);
  if (candidate !== null) return candidate;
  if (ceilingKey === null) return `${LEADING_ORDER_TIER}n`;
  let prefix = LEADING_ORDER_TIER;
  while (`${prefix}n` >= ceilingKey) {
    prefix += LEADING_ORDER_TIER;
  }
  return `${prefix}n`;
}

export const makeBotProfiles = (
  deps: {
    readonly deletedBotIds: Set<string>;
    readonly threadManagement: ThreadManagementService.ThreadManagementService["Service"];
    readonly random: SecureRandom.SecureRandom["Service"];
    readonly projects: ProjectService.ProjectService["Service"];
    readonly managedFoldersOption: Option.Option<
      ManagedProjectFolders.ManagedProjectFolders["Service"]
    >;
    readonly providersRegistry: ProviderRegistry.ProviderRegistry["Service"];
    readonly providerAdapters: ProviderAdapterRegistry.ProviderAdapterRegistryV2["Service"];
    readonly threadLaunch: ThreadLaunchService.ThreadLaunchService["Service"];
    readonly botPaths: ReturnType<typeof BotHome.botPaths>;
    readonly fs: FileSystem.FileSystem;
    readonly scheduledTasks: ScheduledTaskService.ScheduledTaskService["Service"];
    readonly downloadAvatarImage: (
      rawUrl: string,
      options: BotAvatarImage.DownloadAvatarOptions,
    ) => Promise<string>;
  } & Pick<
    ReturnType<typeof makeBotCollabContext>,
    "store" | "ensureHome" | "newId" | "nowIso" | "hasUnfinishedWork"
  > &
    Pick<ReturnType<typeof makeBotMemory>, "ensureMemorySeeded" | "ensureDefaultRules"> &
    Pick<
      ReturnType<typeof makeBotRoutines>,
      "syncTidyTask" | "syncPatrolTask" | "stopPatrolInFlight" | "pendingUpkeepByThreadId"
    > &
    Pick<ReturnType<typeof makeBotWorkerModels>, "adapterSupportsBotCoordinator"> &
    Pick<ReturnType<typeof makeBotSnapshots>, "publishSnapshot"> &
    Pick<ReturnType<typeof makeBotActivity>, "recordQuiet"> &
    Pick<ReturnType<typeof makeBotPeers>, "closePeerRequestsWhere"> &
    Pick<ReturnType<typeof makeBotPostMerge>, "triggerPendingPostMerges"> &
    Pick<ReturnType<typeof makeBotWorkerLifecycle>, "scheduleReadyTasks">,
) => {
  const {
    store,
    deletedBotIds,
    threadManagement,
    random,
    ensureHome,
    ensureMemorySeeded,
    ensureDefaultRules,
    syncTidyTask,
    syncPatrolTask,
    projects,
    managedFoldersOption,
    providersRegistry,
    providerAdapters,
    adapterSupportsBotCoordinator,
    threadLaunch,
    newId,
    nowIso,
    botPaths,
    publishSnapshot,
    fs,
    scheduledTasks,
    recordQuiet,
    stopPatrolInFlight,
    closePeerRequestsWhere,
    triggerPendingPostMerges,
    scheduleReadyTasks,
    downloadAvatarImage,
    hasUnfinishedWork,
    pendingUpkeepByThreadId,
  } = deps;

  const pinSemaphore = Semaphore.makeUnsafe(1);

  const ensureAllBotsPinnedAtTop = pinSemaphore.withPermits(1)(
    Effect.gen(function* () {
      const bots = yield* store.listBots();
      const activeBots = bots.filter((bot) => !deletedBotIds.has(bot.id));
      if (activeBots.length === 0) return;

      for (const bot of activeBots) {
        const threadId = ThreadId.make(bot.homeThreadId);
        const shell = yield* threadManagement
          .getThreadShell(threadId)
          .pipe(Effect.orElseSucceed(() => null));
        if (!shell || shell.deletedAt !== null) continue;
        if (shell.archivedAt !== null) {
          yield* threadManagement
            .dispatch({
              type: "thread.unarchive",
              commandId: CommandId.make(`bot:unarchive:${bot.id}:${yield* random.uuidV4()}`),
              threadId,
            })
            .pipe(Effect.ignoreCause({ log: true }));
        }
        if (shell.autoSettleDisabledAt == null) {
          yield* threadManagement
            .dispatch({
              type: "thread.auto-settle.set",
              commandId: CommandId.make(`bot:no-auto-settle:${bot.id}:${yield* random.uuidV4()}`),
              threadId,
              enabled: false,
            })
            .pipe(Effect.ignoreCause({ log: true }));
        }
      }

      const botHomeIds = new Set(activeBots.map((bot) => bot.homeThreadId));
      const index = yield* threadManagement
        .listActiveShellIndex()
        .pipe(Effect.orElseSucceed(() => null));
      if (index === null) return;

      const indexById = new Map(index.map((entry) => [entry.id as string, entry]));
      let minNonBotKey: string | null = null;
      for (const entry of index) {
        if (botHomeIds.has(entry.id) || entry.pinnedAt == null || entry.pinOrderKey == null) {
          continue;
        }
        if (minNonBotKey === null || entry.pinOrderKey < minNonBotKey) {
          minNonBotKey = entry.pinOrderKey;
        }
      }

      // Walk bots in reverse creation order so earlier bots keep smaller order keys and sort first.
      let ceilingKey: string | null = minNonBotKey;
      for (const bot of [...activeBots].reverse()) {
        const entry = indexById.get(bot.homeThreadId);
        if (!entry) continue;
        const alreadyAhead =
          entry.pinOrderKey != null && (ceilingKey === null || entry.pinOrderKey < ceilingKey);
        const desiredKeyStr = alreadyAhead ? entry.pinOrderKey! : nextBotPinOrderKey(ceilingKey);
        const orderKey = yield* decodeTrimmedNonEmptyString(desiredKeyStr).pipe(
          Effect.orElseSucceed(() => undefined),
        );
        const needsPin =
          entry.pinnedAt == null ||
          entry.settledOverride === "settled" ||
          entry.snoozedUntil != null;
        const threadId = ThreadId.make(bot.homeThreadId);
        if (needsPin) {
          yield* threadManagement
            .dispatch({
              type: "thread.pin",
              commandId: CommandId.make(`bot:pin:${bot.id}:${yield* random.uuidV4()}`),
              threadId,
              ...(orderKey !== undefined ? { orderKey } : {}),
            })
            .pipe(Effect.ignoreCause({ log: true }));
          // `thread.pin` leaves `pinOrderKey` unchanged when `pinnedAt` is already set (e.g. snoozed).
          if (entry.pinnedAt != null && !alreadyAhead && orderKey !== undefined) {
            yield* threadManagement
              .dispatch({
                type: "thread.pin.reorder",
                commandId: CommandId.make(`bot:pin-reorder:${bot.id}:${yield* random.uuidV4()}`),
                threadId,
                orderKey,
              })
              .pipe(Effect.ignoreCause({ log: true }));
          }
        } else if (!alreadyAhead && orderKey !== undefined) {
          yield* threadManagement
            .dispatch({
              type: "thread.pin.reorder",
              commandId: CommandId.make(`bot:pin-reorder:${bot.id}:${yield* random.uuidV4()}`),
              threadId,
              orderKey,
            })
            .pipe(Effect.ignoreCause({ log: true }));
        }
        ceilingKey = desiredKeyStr;
      }
    }).pipe(Effect.ignoreCause({ log: true })),
  );

  // Bots made before this version get a home folder, seeded memory lines, full access, and patrol + upkeep tasks.
  const adoptExistingBots = Effect.gen(function* () {
    for (const listed of yield* store.listBots()) {
      const bot = yield* ensureHome(listed).pipe(Effect.orElseSucceed(() => listed));
      yield* ensureMemorySeeded(bot).pipe(
        Effect.andThen(ensureDefaultRules(bot)),
        Effect.ignoreCause({ log: true }),
      );
      const threadId = ThreadId.make(bot.homeThreadId);
      const shell = yield* threadManagement
        .getThreadShell(threadId)
        .pipe(Effect.orElseSucceed(() => null));
      if (shell && shell.runtimeMode !== BOT_RUNTIME_MODE) {
        yield* threadManagement
          .dispatch({
            type: "thread.runtime-mode.set",
            commandId: CommandId.make(`bot:full-access:${bot.id}:${yield* random.uuidV4()}`),
            threadId,
            runtimeMode: BOT_RUNTIME_MODE,
          })
          .pipe(Effect.ignoreCause({ log: true }));
      }
      yield* syncTidyTask(bot).pipe(Effect.ignoreCause({ log: true }));
      yield* syncPatrolTask(bot).pipe(Effect.ignoreCause({ log: true }));
      if (!bot.paused && shell?.activeRunId === null && shell.lastErrorClass === "provider_error") {
        yield* threadManagement.recoverBotStartup(threadId).pipe(Effect.ignoreCause({ log: true }));
      }
    }
    yield* ensureAllBotsPinnedAtTop;
  }).pipe(Effect.ignoreCause({ log: true }));

  const resolveBotProjectId = Effect.fn("BotCollabService.resolveBotProjectId")(function* (
    requestedProjectId?: string,
  ): Effect.fn.Return<ProjectId, BotCollabError> {
    if (requestedProjectId) {
      const candidate = ProjectId.make(requestedProjectId);
      const existing = yield* projects
        .getShell(candidate)
        .pipe(Effect.orElseSucceed(() => Option.none()));
      if (Option.isSome(existing)) {
        return existing.value.id;
      }
      return yield* makeBotCollabError(
        "project_not_found",
        `Project ${requestedProjectId} was not found.`,
      );
    }

    const activeShells = yield* projects.listShells().pipe(Effect.orElseSucceed(() => []));
    if (activeShells.length > 0) {
      if (Option.isSome(managedFoldersOption)) {
        for (const shell of activeShells) {
          const isScratch = yield* managedFoldersOption.value
            .isScratchProject(shell.id)
            .pipe(Effect.orElseSucceed(() => false));
          if (!isScratch) return shell.id;
        }
      }
      return activeShells[0]!.id;
    }

    if (Option.isSome(managedFoldersOption)) {
      const scratch = yield* managedFoldersOption.value.ensureScratchProject.pipe(
        Effect.mapError((error) =>
          makeBotCollabError(
            "project_unavailable",
            `Failed to initialize scratch project: ${error instanceof Error ? error.message : String(error)}`,
          ),
        ),
      );
      return scratch.projectId;
    }

    return yield* makeBotCollabError(
      "project_not_found",
      "No active project is available to create a Bot.",
    );
  });

  const listBotModelCandidates = Effect.fn("BotCollabService.listBotModelCandidates")(function* (
    projectId: ProjectId,
  ): Effect.fn.Return<BotModelCandidates> {
    const providers = yield* providersRegistry.getProviders;
    const capableIds = yield* providerAdapters.list().pipe(Effect.map((ids) => new Set(ids)));
    const available: Array<ServerProvider> = [];
    for (const entry of providers) {
      if (
        !excludedBotProvider(entry) &&
        entry.enabled &&
        entry.installed &&
        entry.auth.status !== "unauthenticated" &&
        isProviderAvailable(entry) &&
        capableIds.has(entry.instanceId) &&
        entry.models.some((model) => !excludedBotModel(model.slug, model.subProvider)) &&
        (yield* adapterSupportsBotCoordinator(entry.instanceId))
      ) {
        available.push(entry);
      }
    }

    let preferred: ServerProvider | undefined;
    for (const candidate of available) {
      const enabledForProject = yield* threadManagement
        .isProviderInstanceEnabledForProject({
          projectId,
          instanceId: candidate.instanceId,
        })
        .pipe(Effect.orElseSucceed(() => false));
      if (enabledForProject) {
        preferred = candidate;
        break;
      }
    }
    const first = preferred?.models.find(
      (model) => !excludedBotModel(model.slug, model.subProvider),
    );
    return {
      instanceIds: available.map((entry) => entry.instanceId),
      defaultSelection:
        preferred && first ? { instanceId: preferred.instanceId, model: first.slug } : null,
    };
  });

  const resolveBotModelSelection = Effect.fn("BotCollabService.resolveBotModelSelection")(
    function* (
      projectId: ProjectId,
      requested?: BotCreateInput["modelSelection"],
    ): Effect.fn.Return<ModelSelection, BotCollabError> {
      if (requested) {
        const providers = yield* providersRegistry.getProviders;
        const capableIds = yield* providerAdapters.list().pipe(Effect.map((ids) => new Set(ids)));
        const provider = providers.find((entry) => entry.instanceId === requested.instanceId);
        const coordinatorCapable = provider
          ? yield* adapterSupportsBotCoordinator(provider.instanceId)
          : false;
        if (
          !provider ||
          excludedBotProvider(provider) ||
          excludedBotModel(
            requested.model,
            provider.models.find((model) => model.slug === requested.model)?.subProvider,
          ) ||
          !provider.enabled ||
          !provider.installed ||
          provider.auth.status === "unauthenticated" ||
          !isProviderAvailable(provider) ||
          !capableIds.has(provider.instanceId) ||
          !coordinatorCapable
        ) {
          return yield* makeBotCollabError(
            "provider_unavailable",
            `Provider ${requested.instanceId} is not available.`,
          );
        }
        const parsedModel = yield* decodeTrimmedNonEmptyString(requested.model).pipe(
          Effect.mapError(() =>
            makeBotCollabError("invalid_request", "Model identifier cannot be empty."),
          ),
        );
        return {
          instanceId: provider.instanceId,
          model: parsedModel,
          ...(requested.options && requested.options.length > 0
            ? { options: requested.options }
            : {}),
        };
      }

      const { defaultSelection } = yield* listBotModelCandidates(projectId);
      if (defaultSelection) return defaultSelection;
      return yield* makeBotCollabError(
        "provider_unavailable",
        "No authenticated and enabled AI provider with models is available.",
      );
    },
  );

  const launchBotHomeThread = Effect.fn("BotCollabService.launchBotHomeThread")(function* (input: {
    readonly botId: string;
    readonly suffix: string;
    readonly name: string;
    readonly projectId: ProjectId;
    readonly modelSelection: ModelSelection;
    readonly runtimeMode: RuntimeMode;
  }): Effect.fn.Return<ThreadId, BotCollabError> {
    const title = yield* decodeTrimmedNonEmptyString(input.name.trim() || "Bot").pipe(
      Effect.mapError(() => makeBotCollabError("invalid_request", "Bot name cannot be empty.")),
    );
    const result = yield* threadLaunch
      .launch({
        commandId: CommandId.make(`bot:home:${input.botId}:${input.suffix}`),
        projectId: input.projectId,
        title,
        titleRenamed: true,
        modelSelection: input.modelSelection,
        runtimeMode: input.runtimeMode,
        interactionMode: "default",
        workspaceStrategy: { type: "root" },
        createdBy: "user",
        creationSource: "web",
      })
      .pipe(
        Effect.mapError((error) =>
          makeBotCollabError(
            "launch_failed",
            `Failed to create the Bot's conversation: ${error.message}`,
          ),
        ),
      );
    return result.threadId;
  });

  const listBotModelOptions: BotCollabService["Service"]["listBotModelOptions"] = Effect.fn(
    "BotCollabService.listBotModelOptions",
  )(function* (input) {
    const projectId = yield* resolveBotProjectId(input.projectId);
    return yield* listBotModelCandidates(projectId);
  });

  const createBot: BotCollabService["Service"]["createBot"] = Effect.fn(
    "BotCollabService.createBot",
  )(function* (input) {
    const name = input.name.trim();
    if (name.length === 0) {
      return yield* makeBotCollabError("invalid_request", "Bot name cannot be empty.");
    }
    if (name.length > BOT_NAME_MAX_LENGTH) {
      return yield* makeBotCollabError(
        "invalid_request",
        `Bot name cannot exceed ${BOT_NAME_MAX_LENGTH} characters.`,
      );
    }
    const description = input.description?.trim() ?? "";
    if (description.length > BOT_DESCRIPTION_MAX_LENGTH) {
      return yield* makeBotCollabError(
        "invalid_request",
        `Bot description cannot exceed ${BOT_DESCRIPTION_MAX_LENGTH} characters.`,
      );
    }
    const projectId = yield* resolveBotProjectId(input.projectId);
    const modelSelection = yield* resolveBotModelSelection(projectId, input.modelSelection);
    const botId = yield* newId("bot");
    const uuid = yield* random.uuidV4();
    const now = yield* nowIso;
    const homeThreadId = yield* launchBotHomeThread({
      botId,
      suffix: uuid.replaceAll("-", "").slice(0, 10),
      name,
      projectId,
      modelSelection,
      runtimeMode: BOT_RUNTIME_MODE,
    });
    const record: BotRecord = {
      id: botId,
      name,
      avatar: input.avatar ?? { color: "indigo" },
      description,
      instructions: input.instructions?.trim() ?? "",
      projectId,
      homeThreadId,
      homeDir: BotHome.botHomeDir(botPaths, botId),
      tidy: DEFAULT_BOT_TIDY,
      patrol: DEFAULT_BOT_PATROL,
      workerModelSelection: input.workerModelSelection ?? null,
      staleAfterDays: DEFAULT_BOT_STALE_AFTER_DAYS,
      staleItems: DEFAULT_BOT_STALE_ITEMS,
      overrides: input.workerModelSelection ? ["workerModelSelection"] : [],
      nextItemNumber: 1,
      // A Bot the lead made costs nothing until the owner switches it on.
      paused: input.createdByBotId !== undefined,
      role: "member",
      createdByBotId: input.createdByBotId ?? null,
      createdAt: now,
      updatedAt: now,
      deletedAt: null,
    };
    yield* Effect.tryPromise({
      try: () => BotHome.ensureBotHome(record.homeDir, { ...record, locale: input.locale }),
      catch: fileFailure("create"),
    });
    const created = yield* store.insertBot(record);
    yield* ensureDefaultRules(record, input.locale ?? "en").pipe(Effect.ignoreCause({ log: true }));
    yield* ensureAllBotsPinnedAtTop;
    const withTidy = yield* syncTidyTask(created).pipe(Effect.orElseSucceed(() => created));
    const withPatrol = yield* syncPatrolTask(withTidy).pipe(Effect.orElseSucceed(() => withTidy));
    yield* publishSnapshot;
    if (input.createdByBotId !== undefined) return withPatrol;
    // Mark greeting `creationSource: "server"` so Upkeep ignores synthetic prompts.
    yield* threadManagement
      .sendToThread({
        projectId,
        commandId: CommandId.make(`bot:hello:${botId}`),
        threadId: homeThreadId,
        messageId: MessageId.make(`bot-msg:hello:${uuid}`),
        text: BotHome.greetingPrompt(input.locale),
        attachments: [],
        mode: "queue",
        createdBy: "user",
        creationSource: "server",
      })
      .pipe(Effect.ignoreCause({ log: true }));
    return withPatrol;
  });

  const updateBot: BotCollabService["Service"]["updateBot"] = Effect.fn(
    "BotCollabService.updateBot",
  )(function* (input) {
    const existing = yield* store.getBot(input.botId);
    if (!existing) {
      return yield* makeBotCollabError("bot_not_found", `Bot ${input.botId} was not found.`);
    }
    if (
      input.expectedHomeThreadId !== undefined &&
      existing.homeThreadId !== input.expectedHomeThreadId
    ) {
      return yield* makeBotCollabError(
        "unauthorized",
        "The Bot conversation changed before the profile update could be applied.",
      );
    }
    const nextName = input.name !== undefined ? input.name.trim() : undefined;
    if (nextName !== undefined && nextName.length === 0) {
      return yield* makeBotCollabError("invalid_request", "Bot name cannot be empty.");
    }
    if (nextName !== undefined && nextName.length > BOT_NAME_MAX_LENGTH) {
      return yield* makeBotCollabError(
        "invalid_request",
        `Bot name cannot exceed ${BOT_NAME_MAX_LENGTH} characters.`,
      );
    }
    const nextDescription = input.description !== undefined ? input.description.trim() : undefined;
    if (nextDescription !== undefined && nextDescription.length > BOT_DESCRIPTION_MAX_LENGTH) {
      return yield* makeBotCollabError(
        "invalid_request",
        `Bot description cannot exceed ${BOT_DESCRIPTION_MAX_LENGTH} characters.`,
      );
    }
    const nextAvatar: BotAvatarSpec | undefined =
      input.avatarPatch !== undefined
        ? {
            color: input.avatarPatch.color ?? existing.avatar.color,
            ...(input.avatarPatch.image === null
              ? {}
              : input.avatarPatch.image !== undefined
                ? { image: input.avatarPatch.image }
                : existing.avatar.image !== undefined
                  ? { image: existing.avatar.image }
                  : {}),
          }
        : input.avatar;
    let nextProjectId: ProjectId | undefined;
    if (input.projectId !== undefined && input.projectId !== existing.projectId) {
      const target = yield* resolveBotProjectId(input.projectId);
      const targetProject = yield* projects
        .getById(target)
        .pipe(Effect.orElseSucceed(() => Option.none()));
      const root = Option.isSome(targetProject) ? targetProject.value.workspaceRoot : null;
      if (root === null || !(yield* fs.exists(root).pipe(Effect.orElseSucceed(() => false)))) {
        return yield* makeBotCollabError(
          "invalid_request",
          `The folder ${root ?? input.projectId} does not exist.`,
        );
      }
      yield* threadManagement
        .dispatch({
          type: "thread.project.adopt-folder",
          commandId: CommandId.make(`bot:move:${existing.id}:${yield* random.uuidV4()}`),
          threadId: ThreadId.make(existing.homeThreadId),
          projectId: target,
          relocate: true,
        })
        .pipe(
          Effect.mapError((error) =>
            makeBotCollabError(
              "invalid_request",
              `Could not move the Bot's conversation: ${error.message}`,
            ),
          ),
        );
      yield* scheduledTasks
        .moveThreadTasks({ threadIds: [ThreadId.make(existing.homeThreadId)], projectId: target })
        .pipe(Effect.ignoreCause({ log: true }));
      nextProjectId = target;
    }
    const now = yield* nowIso;
    const settings = planBotSettingsWrite(existing, input);
    // Editing the schedule or switching the Bot back on starts patrols again.
    const resumesPatrol =
      existing.patrol.parked && (input.patrol !== undefined || input.paused === false);
    const stored = yield* store.updateBot({
      botId: input.botId,
      name: nextName,
      avatar: nextAvatar,
      description: nextDescription,
      instructions: input.instructions?.trim(),
      projectId: nextProjectId,
      paused: input.paused,
      role: input.role,
      ...settings,
      patrolPatch: { ...settings.patrolPatch, ...(resumesPatrol ? { parked: false } : {}) },
      updatedAt: now,
    });
    if (!stored) {
      return yield* makeBotCollabError("bot_not_found", `Bot ${input.botId} was not found.`);
    }
    let updated = stored;
    const tidySync = yield* Effect.result(syncTidyTask(updated));
    if (Result.isSuccess(tidySync)) {
      updated = tidySync.success;
    }
    const patrolSync = yield* Effect.result(syncPatrolTask(updated));
    if (Result.isSuccess(patrolSync)) {
      updated = patrolSync.success;
    }
    if (nextName && nextName !== existing.name) {
      // A quiet line: the owner sees the status row and the Bot reads it next turn, with no wake.
      yield* recordQuiet({
        threadId: updated.homeThreadId,
        dedupeKey: `renamed:${updated.id}:${now}`,
        line: `Your name was changed from "${existing.name}" to "${nextName}" at ${now}. Use the new name from now on.`,
        notice: {
          kind: "renamed",
          title: "Renamed",
          detail: existing.name,
          secondaryDetail: nextName,
          status: "info",
        },
      }).pipe(Effect.ignoreCause({ log: true }));
      const cmdUuid = yield* random.uuidV4();
      const title = yield* decodeTrimmedNonEmptyString(nextName).pipe(
        Effect.mapError(() => makeBotCollabError("invalid_request", "Bot name cannot be empty.")),
      );
      yield* threadManagement
        .dispatch({
          type: "thread.metadata.update",
          commandId: CommandId.make(`bot:rename:${updated.id}:${cmdUuid}`),
          threadId: ThreadId.make(updated.homeThreadId),
          title,
        })
        .pipe(Effect.ignoreCause({ log: true }));
    }
    if (!existing.paused && input.paused === true) {
      yield* stopPatrolInFlight(updated, "The Bot was switched off.");
      yield* closePeerRequestsWhere(
        (request) => request.toBotId === updated.id,
        `${updated.name} was switched off.`,
      );
      yield* triggerPendingPostMerges().pipe(Effect.ignoreCause({ log: true }));
    }
    if (existing.paused && input.paused === false) {
      const run = yield* store.getActiveRunByCoordinator(updated.homeThreadId);
      if (run) yield* scheduleReadyTasks(run.id).pipe(Effect.ignoreCause({ log: true }));
    }
    yield* store.bumpSnapshot;
    yield* publishSnapshot;
    if (Result.isFailure(tidySync)) {
      return yield* tidySync.failure;
    }
    if (Result.isFailure(patrolSync)) {
      return yield* patrolSync.failure;
    }
    return updated;
  });

  const reorderBots: BotCollabService["Service"]["reorderBots"] = Effect.fn(
    "BotCollabService.reorderBots",
  )(function* (input) {
    if (input.botIds.length > 500) {
      return yield* makeBotCollabError("invalid_request", "Too many bots to reorder.");
    }
    const botIds = yield* store.reorderBots(input.botIds);
    yield* publishSnapshot;
    return { botIds };
  });

  const updateSelfProfile: BotCollabService["Service"]["updateSelfProfile"] = Effect.fn(
    "BotCollabService.updateSelfProfile",
  )(function* (input) {
    // Only a Bot's own home thread may edit its own profile; workers, subagents, and peers cannot.
    const callerBot = yield* store.getBotByHomeThread(input.callerThreadId);
    if (!callerBot || callerBot.deletedAt !== null) {
      return yield* makeBotCollabError(
        "unauthorized",
        "Only a Bot conversation may update its own profile.",
      );
    }
    if (input.avatarUrl !== undefined && input.clearAvatarImage === true) {
      return yield* makeBotCollabError(
        "invalid_request",
        "Cannot provide both `avatarUrl` and `clearAvatarImage: true`.",
      );
    }
    const hasUpdate =
      input.name !== undefined ||
      input.description !== undefined ||
      input.avatarColor !== undefined ||
      input.avatarUrl !== undefined ||
      input.clearAvatarImage === true;
    if (!hasUpdate) {
      return yield* makeBotCollabError(
        "invalid_request",
        "Provide at least one profile field to update (`name`, `description`, `avatarColor`, `avatarUrl`, or `clearAvatarImage`).",
      );
    }
    if (input.name !== undefined) {
      const trimmedName = input.name.trim();
      if (trimmedName.length === 0) {
        return yield* makeBotCollabError("invalid_request", "Bot name cannot be empty.");
      }
      if (trimmedName.length > BOT_NAME_MAX_LENGTH) {
        return yield* makeBotCollabError(
          "invalid_request",
          `Bot name cannot exceed ${BOT_NAME_MAX_LENGTH} characters.`,
        );
      }
    }
    if (
      input.description !== undefined &&
      input.description.trim().length > BOT_DESCRIPTION_MAX_LENGTH
    ) {
      return yield* makeBotCollabError(
        "invalid_request",
        `Bot description cannot exceed ${BOT_DESCRIPTION_MAX_LENGTH} characters.`,
      );
    }
    let downloadedImage: string | undefined;
    if (input.avatarUrl !== undefined) {
      const trimmedUrl = input.avatarUrl.trim();
      if (trimmedUrl.length === 0) {
        return yield* makeBotCollabError("invalid_request", "`avatarUrl` cannot be empty.");
      }
      const platform = yield* HostProcess.Platform;
      downloadedImage = yield* Effect.tryPromise({
        try: () => downloadAvatarImage(trimmedUrl, { platform }),
        catch: (error) =>
          BotAvatarImage.isAvatarImageError(error)
            ? makeBotCollabError(error.code, error.message)
            : makeBotCollabError(
                "orchestration_error",
                `Failed to update avatar from URL: ${error instanceof Error ? error.message : String(error)}`,
              ),
      });
    }
    // Re-verify the caller still owns the Bot's current home thread after async image download,
    // and patch only the changed fields onto the latest stored record.
    const latestBot = yield* store.getBotByHomeThread(input.callerThreadId);
    if (!latestBot || latestBot.id !== callerBot.id || latestBot.deletedAt !== null) {
      return yield* makeBotCollabError(
        "unauthorized",
        "The Bot conversation changed before the profile update could be applied.",
      );
    }
    const avatarPatch =
      input.avatarColor !== undefined ||
      downloadedImage !== undefined ||
      input.clearAvatarImage === true
        ? {
            ...(input.avatarColor !== undefined ? { color: input.avatarColor } : {}),
            ...(input.clearAvatarImage === true
              ? { image: null }
              : downloadedImage !== undefined
                ? { image: downloadedImage }
                : {}),
          }
        : undefined;
    const updated = yield* updateBot({
      botId: latestBot.id,
      expectedHomeThreadId: input.callerThreadId,
      ...(input.name !== undefined ? { name: input.name } : {}),
      ...(input.description !== undefined ? { description: input.description } : {}),
      ...(avatarPatch !== undefined ? { avatarPatch } : {}),
    });
    return {
      botId: updated.id,
      name: updated.name,
      description: updated.description,
      avatarColor: updated.avatar.color,
      hasCustomAvatarImage: Boolean(updated.avatar.image),
    };
  });

  const deleteBot: BotCollabService["Service"]["deleteBot"] = Effect.fn(
    "BotCollabService.deleteBot",
  )(function* (input) {
    const existing = yield* store.getBot(input.botId);
    if (!existing) {
      return yield* makeBotCollabError("bot_not_found", `Bot ${input.botId} was not found.`);
    }
    if (yield* hasUnfinishedWork(existing.homeThreadId)) {
      return yield* makeBotCollabError(
        "bot_busy",
        "This Bot still has unfinished worker tasks. Wait for them or cancel them first.",
      );
    }
    const now = yield* nowIso;
    deletedBotIds.add(existing.id);
    // A kept conversation must not go on patrolling for a Bot that no longer exists.
    yield* stopPatrolInFlight(existing, "The Bot was deleted.");
    yield* closePeerRequestsWhere(
      (request) => request.toBotId === existing.id || request.fromBotId === existing.id,
      `${existing.name} was deleted.`,
    );
    const deleted = yield* store.softDeleteBot(existing.id, now);
    if (deleted) {
      // Stop any in-flight upkeep thread before deleting its scheduled task.
      for (const [threadId, pending] of pendingUpkeepByThreadId.entries()) {
        if (pending.botId === existing.id) {
          pendingUpkeepByThreadId.delete(threadId);
          yield* threadManagement
            .dispatch({
              type: "thread.stop",
              commandId: CommandId.make(
                `bot:delete-stop-upkeep:${existing.id}:${yield* random.uuidV4()}`,
              ),
              threadId: ThreadId.make(threadId),
              reason: "Bot deleted while memory upkeep was running.",
            })
            .pipe(Effect.ignoreCause({ log: true }));
        }
      }
      const listed = yield* scheduledTasks.list().pipe(Effect.orElseSucceed(() => ({ tasks: [] })));
      for (const st of listed.tasks) {
        if (
          st.id === tidyTaskId(existing.id) ||
          st.id === existing.tidy.taskId ||
          st.id === patrolTaskId(existing.id) ||
          st.id === existing.patrol.taskId
        ) {
          if (st.threadId && st.threadId !== existing.homeThreadId) {
            yield* threadManagement
              .dispatch({
                type: "thread.stop",
                commandId: CommandId.make(
                  `bot:delete-stop-task:${existing.id}:${yield* random.uuidV4()}`,
                ),
                threadId: st.threadId,
                reason: "Bot deleted.",
              })
              .pipe(Effect.ignoreCause({ log: true }));
          }
          yield* scheduledTasks
            .delete({ id: st.id }, { allowBotOwned: true })
            .pipe(Effect.ignoreCause({ log: true }));
        }
      }
    }
    if (deleted && input.deleteHomeThread !== false) {
      const cmdUuid = yield* random.uuidV4();
      yield* threadManagement
        .dispatch({
          type: "thread.delete",
          commandId: CommandId.make(`bot:delete:${existing.id}:${cmdUuid}`),
          threadId: ThreadId.make(existing.homeThreadId),
        })
        .pipe(Effect.ignoreCause({ log: true }));
    }
    yield* publishSnapshot;
    return { deleted };
  });

  return {
    ensureAllBotsPinnedAtTop,
    adoptExistingBots,
    listBotModelOptions,
    createBot,
    updateBot,
    reorderBots,
    updateSelfProfile,
    deleteBot,
  };
};
