import {
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  isProviderAvailable,
  isProviderTextGenerationCapable,
  textGeneratorForSelection,
  type ModelSelection,
  type ProviderInteractionMode,
  type ProviderOptionDescriptor,
  type ProviderOptionSelection,
  type RuntimeMode,
  type ServerProvider,
} from "@t3tools/contracts";
import { withLegacyUltracodeEffort } from "@t3tools/shared/model";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import {
  providerOptionDescriptors,
  refuseAgentModePick,
  resolveInteractionMode,
  resolveRuntimeMode,
  runtimeModeRank,
  interactionModeRank,
} from "../mcp/delegatedTaskModes.ts";
import { type BotTurnPolicy } from "../orchestration-v2/BotTurnPolicy.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerConfig from "../config.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import * as BotCollabStore from "./BotCollabStore.ts";
import {
  classifyBotTask,
  fallbackModelQueue,
  loadBotModelRouting,
  pickReadyFromCooldowns,
  routedModelsFor,
  workerModelIdentity,
} from "./BotModelRouting.ts";
import type { BotModelCooldownRecord, BotRecord, BotTaskRecord, BotTaskTarget } from "./types.ts";
import { BotCollabError } from "./BotCollabServiceTypes.ts";
import {
  makeBotCollabError,
  isPatrolWorkerTask,
  type makeBotCollabContext,
} from "./BotCollabServiceShared.ts";

const WORKER_MODEL_COOLDOWN_MS = 60_000;

export const excludedBotModel = (...identifiers: ReadonlyArray<string | undefined>) =>
  identifiers.some(
    (value) =>
      value !== undefined && /(?:^|[^a-z0-9])(?:antigravity|agy-cli)(?:$|[^a-z0-9])/i.test(value),
  );

export const excludedBotProvider = (provider: ServerProvider) =>
  excludedBotModel(provider.driver, provider.instanceId, provider.displayName);

export function workerModelKey(selection: {
  readonly instanceId: string;
  readonly model: string;
}): string {
  return workerModelIdentity(selection);
}

export function formatWorkerModelLabel(selection: {
  readonly instanceId: string;
  readonly model: string;
}): string {
  return `${selection.instanceId} / ${selection.model}`;
}

interface RetryableModelError {
  readonly category: "quota" | "auth" | "model_not_found" | "server" | "timeout";
  readonly detail: string;
}

export function extractErrorMessageChain(error: unknown, maxLength = 600): string {
  const parts: Array<string> = [];
  const seenObjects = new Set<unknown>();
  const pushText = (raw: string) => {
    const normalized = raw.replace(/\s+/g, " ").trim();
    if (!normalized) return;
    if (parts.some((existing) => existing === normalized || existing.includes(normalized))) {
      return;
    }
    parts.push(normalized);
  };
  let current: unknown = error;
  for (let depth = 0; depth < 8 && current !== undefined && current !== null; depth += 1) {
    if (typeof current === "string") {
      pushText(current);
      break;
    }
    if (typeof current !== "object") {
      pushText(String(current));
      break;
    }
    if (seenObjects.has(current)) break;
    seenObjects.add(current);
    const record = current as { message?: unknown; detail?: unknown; cause?: unknown };
    if (typeof record.message === "string") {
      pushText(record.message);
    }
    if (typeof record.detail === "string") {
      pushText(record.detail);
    }
    if (record.cause === undefined) {
      if (parts.length === 0) {
        pushText(String(current));
      }
      break;
    }
    current = record.cause;
  }
  return parts.join(" | ").slice(0, maxLength);
}

export function classifyRetryableModelError(rawError: string): RetryableModelError | null {
  const detail = rawError.replace(/\s+/g, " ").trim().slice(0, 300);
  if (!detail) return null;
  if (/\b(?:cancelled by user|task cancelled|interrupted by user)\b|^Cancelled\.?$/i.test(detail)) {
    return null;
  }
  if (
    /quota|insufficient[\s_-]?quota|resource[\s_-]?exhausted|rate[\s_-]?limit|\b429\b|usage[\s_-]?limit|billing|credit|capacity|exhausted|too many requests|limit reached|limit exceeded|overloaded|throttl/i.test(
      detail,
    )
  ) {
    return { category: "quota", detail };
  }
  if (
    /unauthenticated|not[\s_-]?signed[\s_-]?in|sign[\s_-]?in|login|expired[\s_-]?token|invalid[\s_-]?api[\s_-]?key|api[\s_-]?key.*invalid|unauthorized|\b401\b|\b403\b|auth[\s_-]?failed|authentication|credential|verification[\s_-]?required|re-?auth/i.test(
      detail,
    )
  ) {
    return { category: "auth", detail };
  }
  if (
    /model_unavailable|model[\s_-]?not[\s_-]?found|not[\s_-]?advertised|no longer offers|unknown[\s_-]?model|unsupported[\s_-]?model|invalid[\s_-]?model|model.*does not exist|model.*unavailable|retired|deprecated|decommissioned|no longer supported|provider_unavailable|provider.*(?:unavailable|not enabled|not found|turned off|not installed|signed out)|no available provider/i.test(
      detail,
    )
  ) {
    return { category: "model_not_found", detail };
  }
  if (
    /time[\s_-]?out|timed[\s_-]?out|etimedout|esockettimedout|deadline[\s_-]?exceeded|inactivity[\s_-]?timeout|request[\s_-]?timeout|\b408\b|\b524\b|TimeoutError|TimeoutException/i.test(
      detail,
    )
  ) {
    return { category: "timeout", detail };
  }
  if (
    /\b(?:500|502|503|504|529)\b|internal[\s_-]?server[\s_-]?error|server[\s_-]?error|bad gateway|service[\s_-]?unavailable|gateway[\s_-]?time-?out|transport_error|econnreset|econnrefused|enotfound|eai_again|econnaborted|socket hang up|network[\s_-]?error|connection[\s_-]?(?:reset|refused|closed|aborted|lost|failed)|fetch failed|stream (?:closed|disconnected)|unexpected eof/i.test(
      detail,
    )
  ) {
    return { category: "server", detail };
  }
  return null;
}

/** Fallback context window sizes when a provider (e.g. Antigravity) omits token capacity. */
export function knownModelContextWindowTokens(
  model: string,
  options?: ReadonlyArray<ProviderOptionSelection>,
): number | null {
  const ctxRaw = options?.find((opt) => opt.id === "contextWindow")?.value;
  const ctxOpt = typeof ctxRaw === "string" ? ctxRaw.toLowerCase() : null;
  if (ctxOpt === "1m" || ctxOpt === "expanded") return 1_000_000;
  if (ctxOpt === "200k" || ctxOpt === "standard") return 200_000;
  const slug = model.toLowerCase();
  if (slug.includes("gemini")) return 1_000_000;
  if (slug.includes("claude")) return 200_000;
  if (slug.includes("gpt-5") || slug.includes("codex")) return 272_000;
  if (slug.includes("gpt-4.1")) return 1_000_000;
  if (slug.includes("gpt-4") || slug.includes("o3") || slug.includes("o4")) return 200_000;
  if (slug.includes("grok")) return 256_000;
  if (slug.includes("deepseek") || slug.includes("qwen") || slug.includes("kimi")) return 128_000;
  return 200_000;
}

export function minRuntimeMode(a: RuntimeMode, b: RuntimeMode | undefined): RuntimeMode {
  if (b === undefined) return a;
  return runtimeModeRank(b) < runtimeModeRank(a) ? b : a;
}

export function minInteractionMode(
  a: ProviderInteractionMode,
  b: ProviderInteractionMode | undefined,
): ProviderInteractionMode {
  if (b === undefined) return a;
  return interactionModeRank(b) < interactionModeRank(a) ? b : a;
}

function invalidOptionSelections(
  selections: ReadonlyArray<ProviderOptionSelection>,
  descriptors: ReadonlyArray<ProviderOptionDescriptor> | undefined,
): ReadonlyArray<string> {
  const problems: Array<string> = [];
  const seen = new Set<string>();
  for (const selection of selections) {
    if (seen.has(selection.id)) {
      problems.push(`Option ${selection.id} was specified more than once.`);
      continue;
    }
    seen.add(selection.id);
    if (descriptors === undefined) continue;
    const descriptor = descriptors.find((candidate) => candidate.id === selection.id);
    if (descriptor === undefined) {
      const known = descriptors.map((candidate) => candidate.id).join(", ");
      problems.push(`Unknown option ${selection.id}; supported options: ${known || "none"}.`);
      continue;
    }
    if (descriptor.type === "boolean" && typeof selection.value !== "boolean") {
      problems.push(`Option ${selection.id} expects a boolean value.`);
      continue;
    }
    if (
      descriptor.type === "select" &&
      !descriptor.options.some((choice) => choice.id === selection.value)
    ) {
      const choices = descriptor.options.map((choice) => choice.id).join(", ");
      problems.push(`Option ${selection.id} must be one of: ${choices}.`);
    }
  }
  return problems;
}

function knownOptions(
  options: ReadonlyArray<ProviderOptionSelection> | undefined,
  descriptors: ReadonlyArray<ProviderOptionDescriptor> | undefined,
): ReadonlyArray<ProviderOptionSelection> | undefined {
  if (options === undefined || descriptors === undefined) return options;
  return options.filter((option) => descriptors.some((descriptor) => descriptor.id === option.id));
}

export type WorkerCandidate =
  | {
      readonly kind: "target";
      readonly key: string;
      readonly selection: ModelSelection | null;
      readonly base: ModelSelection;
      readonly target: BotTaskTarget;
    }
  | {
      readonly kind: "queue";
      readonly key: string;
      readonly selection: ModelSelection;
    };

export const makeBotWorkerModels = (
  deps: {
    readonly providerAdapters: ProviderAdapterRegistry.ProviderAdapterRegistryV2["Service"];
    readonly providersRegistry: ProviderRegistry.ProviderRegistry["Service"];
    readonly threadManagement: ThreadManagementService.ThreadManagementService["Service"];
    readonly rawStore: BotCollabStore.BotCollabStore["Service"];
    readonly fs: FileSystem.FileSystem;
    readonly pathService: Path.Path;
    readonly serverConfig: ServerConfig.ServerConfig["Service"];
    readonly serverSettingsOption: Option.Option<ServerSettingsService["Service"]>;
  } & Pick<ReturnType<typeof makeBotCollabContext>, "store" | "readGlobalDefaults">,
) => {
  const {
    store,
    providerAdapters,
    providersRegistry,
    threadManagement,
    readGlobalDefaults,
    rawStore,
    fs,
    pathService,
    serverConfig,
    serverSettingsOption,
  } = deps;

  const recordWorkerModelCooldown = Effect.fn("BotCollabService.recordWorkerModelCooldown")(
    function* (input: {
      readonly instanceId: string;
      readonly model: string;
      readonly reason: string;
    }) {
      const nowMs = yield* Clock.currentTimeMillis;
      yield* store.recordModelCooldown({
        providerInstanceId: input.instanceId,
        model: input.model,
        cooldownUntilMs: nowMs + WORKER_MODEL_COOLDOWN_MS,
        reason: input.reason,
        now: DateTime.formatIso(DateTime.makeUnsafe(nowMs)),
      });
    },
  );

  const activeCooldownMap = Effect.gen(function* () {
    const nowMs = yield* Clock.currentTimeMillis;
    const rows = yield* store.listActiveModelCooldowns(nowMs);
    return new Map(
      rows.map((row) => [
        workerModelKey({ instanceId: row.providerInstanceId, model: row.model }),
        row,
      ]),
    );
  });

  const adapterSupportsBotCoordinator = Effect.fn("BotCollabService.adapterSupportsBotCoordinator")(
    function* (instanceId: ProviderInstanceId): Effect.fn.Return<boolean> {
      if (providerAdapters.getMetadata) {
        const meta = yield* providerAdapters
          .getMetadata(instanceId)
          .pipe(Effect.orElseSucceed(() => null));
        if (meta !== null) {
          return meta.capabilities.context.supportsBotCoordinator !== false;
        }
      }
      const adapter = yield* providerAdapters
        .get(instanceId)
        .pipe(Effect.orElseSucceed(() => null));
      if (adapter === null) return false;
      const caps = yield* adapter.getCapabilities().pipe(Effect.orElseSucceed(() => null));
      return caps === null ? true : caps.context.supportsBotCoordinator !== false;
    },
  );

  const resolveTargetConfiguration = Effect.fn("BotCollabService.resolveTargetConfiguration")(
    function* (input: {
      readonly projectId: ProjectId;
      readonly coordinatorSelection: ModelSelection;
      readonly parentRuntimeMode: RuntimeMode;
      readonly parentInteractionMode: ProviderInteractionMode;
      readonly target: BotTaskTarget | null;
    }): Effect.fn.Return<
      {
        readonly modelSelection: ModelSelection;
        readonly runtimeMode: RuntimeMode;
        readonly interactionMode: ProviderInteractionMode;
        readonly supportedRuntimeModes: ReadonlyArray<RuntimeMode> | undefined;
      },
      BotCollabError
    > {
      const providers = yield* providersRegistry.getProviders;
      const capableIds = yield* providerAdapters.list().pipe(Effect.map((ids) => new Set(ids)));

      let provider: ServerProvider | undefined;
      if (input.target?.providerInstanceId) {
        provider = providers.find((entry) => entry.instanceId === input.target?.providerInstanceId);
        if (!provider) {
          return yield* makeBotCollabError(
            "provider_unavailable",
            `Provider instance ${input.target.providerInstanceId} was not found.`,
          );
        }
      } else if (input.target?.driverKind) {
        const driver = ProviderDriverKind.make(input.target.driverKind);
        const candidates = providers.filter(
          (entry) =>
            entry.driver === driver &&
            !excludedBotProvider(entry) &&
            entry.enabled &&
            entry.installed &&
            entry.auth.status !== "unauthenticated" &&
            isProviderAvailable(entry) &&
            capableIds.has(entry.instanceId),
        );
        for (const candidate of candidates) {
          const enabledForProject = yield* threadManagement
            .isProviderInstanceEnabledForProject({
              projectId: input.projectId,
              instanceId: candidate.instanceId,
            })
            .pipe(Effect.orElseSucceed(() => false));
          if (enabledForProject) {
            provider = candidate;
            break;
          }
        }
        if (!provider) {
          return yield* makeBotCollabError(
            "provider_unavailable",
            `No available provider instance for driver ${input.target.driverKind}.`,
          );
        }
      } else {
        provider = providers.find(
          (entry) => entry.instanceId === input.coordinatorSelection.instanceId,
        );
      }

      if (
        !provider ||
        excludedBotProvider(provider) ||
        !provider.enabled ||
        !provider.installed ||
        provider.auth.status === "unauthenticated" ||
        !isProviderAvailable(provider) ||
        !capableIds.has(provider.instanceId)
      ) {
        return yield* makeBotCollabError(
          "provider_unavailable",
          `Target provider ${provider?.instanceId ?? input.coordinatorSelection.instanceId} is unavailable.`,
        );
      }

      const enabledForProject = yield* threadManagement
        .isProviderInstanceEnabledForProject({
          projectId: input.projectId,
          instanceId: provider.instanceId,
        })
        .pipe(Effect.orElseSucceed(() => false));
      if (!enabledForProject) {
        return yield* makeBotCollabError(
          "provider_unavailable",
          `Provider instance ${provider.instanceId} is not enabled for this project.`,
        );
      }

      const model =
        input.target?.model ??
        (provider.instanceId === input.coordinatorSelection.instanceId
          ? input.coordinatorSelection.model
          : provider.models.find(
              (candidate) => !excludedBotModel(candidate.slug, candidate.subProvider),
            )?.slug);
      if (!model) {
        return yield* makeBotCollabError(
          "model_unavailable",
          `Provider ${provider.instanceId} has no model available.`,
        );
      }
      if (
        input.target?.model !== undefined &&
        provider.models.length > 0 &&
        !provider.models.some((m) => m.slug === model)
      ) {
        return yield* makeBotCollabError(
          "model_unavailable",
          `Model ${model} is not advertised by provider ${provider.instanceId}.`,
        );
      }

      const advertised = provider.models.find((m) => m.slug === model);
      if (excludedBotModel(model, advertised?.subProvider)) {
        return yield* makeBotCollabError(
          "model_unavailable",
          `Model ${model} is unavailable for Bots.`,
        );
      }
      const descriptors = advertised?.capabilities?.optionDescriptors;
      const requestedOptions = withLegacyUltracodeEffort(descriptors, input.target?.options);
      if (requestedOptions !== undefined) {
        const problems = invalidOptionSelections(requestedOptions, descriptors);
        if (problems.length > 0) {
          return yield* makeBotCollabError(
            "invalid_request",
            `Model ${model} on provider ${provider.instanceId} rejected options: ${problems.join(" ")}`,
          );
        }
        yield* refuseAgentModePick({
          callerRuntimeMode: input.parentRuntimeMode,
          picked: requestedOptions,
          descriptors: descriptors ?? [],
          held:
            provider.instanceId === input.coordinatorSelection.instanceId
              ? input.coordinatorSelection.options
              : undefined,
        }).pipe(Effect.mapError((err) => makeBotCollabError(err.code, err.message)));
      }

      const sameModelAsParent =
        provider.instanceId === input.coordinatorSelection.instanceId &&
        model === input.coordinatorSelection.model;
      let options = sameModelAsParent
        ? knownOptions(
            withLegacyUltracodeEffort(descriptors, input.coordinatorSelection.options),
            descriptors,
          )
        : undefined;
      if (requestedOptions !== undefined) {
        const merged = new Map(
          (requestedOptions.length === 0 ? [] : (options ?? [])).map((selection) => [
            selection.id,
            selection,
          ]),
        );
        for (const selection of requestedOptions) {
          merged.set(selection.id, selection);
        }
        options = [...merged.values()];
      }

      const modelSelection: ModelSelection = {
        instanceId: provider.instanceId,
        model,
        ...(options !== undefined && options.length > 0 ? { options } : {}),
      };

      const runtimeMode = yield* resolveRuntimeMode(
        input.parentRuntimeMode,
        input.target?.runtimeMode,
        {
          modelSelection,
          supportedRuntimeModes: provider.supportedRuntimeModes,
        },
      ).pipe(Effect.mapError((err) => makeBotCollabError(err.code, err.message)));

      const interactionMode = yield* resolveInteractionMode(
        input.parentInteractionMode,
        input.target?.interactionMode,
      ).pipe(Effect.mapError((err) => makeBotCollabError(err.code, err.message)));

      const allProviderDescriptors = providerOptionDescriptors(provider);
      if (requestedOptions !== undefined && allProviderDescriptors.length > 0 && !descriptors) {
        yield* refuseAgentModePick({
          callerRuntimeMode: runtimeMode,
          picked: requestedOptions,
          descriptors: allProviderDescriptors,
          held:
            provider.instanceId === input.coordinatorSelection.instanceId
              ? input.coordinatorSelection.options
              : undefined,
        }).pipe(Effect.mapError((err) => makeBotCollabError(err.code, err.message)));
      }

      return {
        modelSelection,
        runtimeMode,
        interactionMode,
        supportedRuntimeModes: provider.supportedRuntimeModes,
      };
    },
  );

  const modelUnavailableReason = Effect.fn("BotCollabService.modelUnavailableReason")(function* (
    projectId: ProjectId,
    selection: ModelSelection,
    requireTextGeneration = false,
  ) {
    const provider = (yield* providersRegistry.getProviders).find(
      (entry) => entry.instanceId === selection.instanceId,
    );
    if (provider === undefined) return "its provider was removed";
    const model = provider.models.find((entry) => entry.slug === selection.model);
    if (excludedBotProvider(provider) || excludedBotModel(selection.model, model?.subProvider)) {
      return "this provider or model is unavailable for Bots";
    }
    if (
      !provider.enabled ||
      !provider.installed ||
      !(yield* providerAdapters.list()).includes(provider.instanceId)
    ) {
      return "its provider is turned off or not installed";
    }
    if (provider.auth.status === "unauthenticated") return "its provider is signed out";
    if (!isProviderAvailable(provider)) return "its provider is unavailable right now";
    const enabledForProject = yield* threadManagement
      .isProviderInstanceEnabledForProject({ projectId, instanceId: provider.instanceId })
      .pipe(Effect.orElseSucceed(() => false));
    if (!enabledForProject) return "its provider is not enabled for this project";
    if (provider.models.length > 0 && model === undefined) {
      return "the provider no longer offers this model";
    }
    if (
      requireTextGeneration &&
      (!isProviderTextGenerationCapable(provider) || model?.supportsTextGeneration === false)
    ) {
      return "this model does not support text generation";
    }
    return null;
  });

  const selectBotFallback = Effect.fn("BotCollabService.selectBotFallback")(function* (input: {
    readonly bot: BotRecord;
    readonly projectId: ProjectId;
    readonly selection: ModelSelection;
    readonly startupFailed?: boolean;
    readonly preferred?: ModelSelection;
    readonly excluded?: ReadonlyArray<string>;
    readonly requireTextGeneration?: boolean;
    readonly requireCoordinator?: boolean;
  }) {
    const { bot, projectId, selection, startupFailed, requireTextGeneration, requireCoordinator } =
      input;
    if (
      !startupFailed &&
      (yield* modelUnavailableReason(projectId, selection, requireTextGeneration)) === null
    ) {
      return null;
    }
    const defaults = yield* readGlobalDefaults;
    const providers = yield* providersRegistry.getProviders;
    const sameProvider = providers.find((provider) => provider.instanceId === selection.instanceId);
    const candidates = [
      input.preferred ?? null,
      bot.workerModelSelection,
      defaults.workerModelSelection,
      ...(sameProvider?.models.map((model) => ({
        instanceId: selection.instanceId,
        model: model.slug,
      })) ?? []),
    ];
    const seen = new Set([workerModelKey(selection), ...(input.excluded ?? [])]);
    const cooldowns = yield* activeCooldownMap;
    for (const candidate of candidates) {
      if (candidate === null) continue;
      const key = workerModelKey(candidate);
      if (seen.has(key) || (candidate !== input.preferred && cooldowns.has(key))) continue;
      seen.add(key);
      if ((yield* modelUnavailableReason(projectId, candidate, requireTextGeneration)) !== null)
        continue;
      if (requireCoordinator && !(yield* adapterSupportsBotCoordinator(candidate.instanceId)))
        continue;
      return candidate;
    }
    return null;
  });

  const selectHomeTurnFallback: BotTurnPolicy["selectFallback"] = Effect.fn(
    "BotCollabService.selectHomeTurnFallback",
  )(function* (input) {
    const bot = yield* rawStore.getBotByHomeThread(input.threadId);
    if (bot === null || bot.deletedAt !== null) return null;
    if (
      input.startupFailed !== true &&
      (yield* modelUnavailableReason(input.projectId, input.selection)) === null
    )
      return null;
    return (
      (yield* selectBotFallback({
        ...input,
        bot,
        startupFailed: true,
        requireCoordinator: true,
      })) ?? "unavailable"
    );
  });

  const pickWorkerDefault = Effect.fn("BotCollabService.pickWorkerDefault")(function* (input: {
    readonly projectId: ProjectId;
    readonly saved: ModelSelection | null;
    readonly session: ModelSelection;
  }) {
    const { saved, session } = input;
    if (saved === null) return { selection: session, fallback: null };
    const reason = yield* modelUnavailableReason(input.projectId, saved);
    if (reason === null) return { selection: saved, fallback: null };
    return { selection: session, fallback: { from: saved, reason } };
  });

  const buildWorkerModelQueue = Effect.fn("BotCollabService.buildWorkerModelQueue")(
    function* (input: {
      readonly projectId: ProjectId;
      readonly saved: ModelSelection | null;
      readonly session: ModelSelection;
      readonly routed: ReadonlyArray<ModelSelection>;
    }) {
      const workerDefault = yield* pickWorkerDefault(input);
      const unavailableKey = workerDefault.fallback && workerModelKey(workerDefault.fallback.from);
      const routed = yield* Effect.filter(input.routed, (selection) =>
        workerModelKey(selection) === unavailableKey
          ? Effect.succeed(false)
          : modelUnavailableReason(input.projectId, selection).pipe(
              Effect.map((reason) => reason === null),
            ),
      );
      const first = input.saved === null ? null : workerDefault.selection;
      return {
        workerDefault,
        selections: fallbackModelQueue(first, routed, input.session),
      };
    },
  );

  function orderUntriedCandidates(
    candidates: ReadonlyArray<WorkerCandidate>,
    triedKeys: ReadonlyArray<string>,
    preferQueueOrder = false,
  ): ReadonlyArray<WorkerCandidate> {
    const triedSet = new Set(triedKeys);
    const lastTriedKey = preferQueueOrder ? undefined : triedKeys.at(-1);
    const lastIdx =
      lastTriedKey === undefined ? -1 : candidates.findIndex((c) => c.key === lastTriedKey);
    const ordered =
      lastIdx >= 0
        ? [...candidates.slice(lastIdx + 1), ...candidates.slice(0, lastIdx + 1)]
        : candidates;
    return ordered.filter((c) => !triedSet.has(c.key));
  }

  function selectCandidateFromCooldowns(
    orderedUntried: ReadonlyArray<WorkerCandidate>,
    cooldowns: ReadonlyMap<string, BotModelCooldownRecord>,
  ):
    | {
        readonly kind: "ready";
        readonly candidate: WorkerCandidate;
        readonly skipped: ReadonlyArray<{
          readonly candidate: WorkerCandidate;
          readonly cooldown: BotModelCooldownRecord;
        }>;
      }
    | {
        readonly kind: "wait_cooldown";
        readonly candidate: WorkerCandidate;
        readonly wakeAtMs: number;
      }
    | { readonly kind: "exhausted" } {
    const picked = pickReadyFromCooldowns(
      orderedUntried,
      (key) => cooldowns.get(key)?.cooldownUntilMs,
    );
    if (picked.kind === "exhausted") return { kind: "exhausted" };
    if (picked.kind === "wait_cooldown") {
      return { kind: "wait_cooldown", candidate: picked.item, wakeAtMs: picked.wakeAtMs };
    }
    return {
      kind: "ready",
      candidate: picked.item,
      skipped: picked.skipped.flatMap((candidate) => {
        const cooldown = cooldowns.get(candidate.key);
        return cooldown ? [{ candidate, cooldown }] : [];
      }),
    };
  }

  const buildWorkerCandidates = Effect.fn("BotCollabService.buildWorkerCandidates")(
    function* (input: {
      readonly projectId: ProjectId;
      readonly task: BotTaskRecord;
      readonly saved: ModelSelection | null;
      readonly session: ModelSelection;
      readonly isBotOwner: boolean;
      readonly patrolBot?: BotRecord;
      readonly parentRuntimeMode: RuntimeMode;
      readonly parentInteractionMode: ProviderInteractionMode;
    }) {
      const { task } = input;
      if (input.patrolBot && isPatrolWorkerTask(task)) {
        const requested = input.saved ?? input.session;
        const tried = task.modelTried ?? [];
        const failed =
          task.providerInstanceId && task.model
            ? { instanceId: ProviderInstanceId.make(task.providerInstanceId), model: task.model }
            : requested;
        const requestedAvailable =
          !tried.includes(workerModelKey(requested)) &&
          (yield* modelUnavailableReason(input.projectId, requested)) === null;
        const selection = tried.length > 0 ? failed : requested;
        const fallback = yield* selectBotFallback({
          bot: input.patrolBot,
          projectId: input.projectId,
          selection,
          startupFailed: true,
          excluded: tried,
        });
        const choices = [requestedAvailable ? requested : null, fallback].filter(
          (model): model is ModelSelection => model !== null,
        );
        const candidates: Array<WorkerCandidate> = choices.map((selection) => ({
          kind: "queue",
          key: workerModelKey(selection),
          selection,
        }));
        return { candidates, preferQueueOrder: true };
      }
      const table = input.isBotOwner
        ? yield* loadBotModelRouting(fs, pathService, serverConfig.stateDir)
        : null;
      const routed =
        table !== null ? routedModelsFor(table, task.kind ?? classifyBotTask(table, task)) : [];
      const target =
        input.isBotOwner && task.target ? { ...task.target, runtimeMode: undefined } : task.target;
      const hasTarget =
        target !== null &&
        (target.model !== undefined ||
          target.providerInstanceId !== undefined ||
          target.driverKind !== undefined ||
          target.options !== undefined);
      const { workerDefault, selections } = yield* buildWorkerModelQueue({
        projectId: input.projectId,
        saved: input.isBotOwner ? input.saved : null,
        session: input.session,
        routed,
      });

      const candidates: Array<WorkerCandidate> = [];
      let preferQueueOrder = workerDefault.fallback !== null;
      let fallbackSelections = selections;
      if (hasTarget) {
        const base = workerDefault.selection;
        const resolved = yield* resolveTargetConfiguration({
          projectId: input.projectId,
          coordinatorSelection: base,
          parentRuntimeMode: input.parentRuntimeMode,
          parentInteractionMode: input.parentInteractionMode,
          target,
        }).pipe(Effect.result);
        if (Result.isSuccess(resolved)) {
          const selection = resolved.success.modelSelection;
          candidates.push({
            kind: "target",
            key: workerModelKey(selection),
            selection,
            base,
            target,
          });
        } else if (
          !input.isBotOwner ||
          (resolved.failure.code !== "provider_unavailable" &&
            resolved.failure.code !== "model_unavailable")
        ) {
          candidates.push({ kind: "target", key: "__target__", selection: null, base, target });
        } else if (input.saved === null) {
          preferQueueOrder = true;
          fallbackSelections = fallbackModelQueue(input.session, selections, input.session);
        }
      }
      const explicitKey = candidates[0]?.key;
      for (const selection of fallbackSelections) {
        const key = workerModelKey(selection);
        if (key !== explicitKey) candidates.push({ kind: "queue", key, selection });
      }
      return { candidates, preferQueueOrder };
    },
  );

  const resolveGateModelSelection = Effect.fn("BotCollabService.resolveGateModelSelection")(
    function* (botId: string, explicitSelection?: ModelSelection | null) {
      const bot = yield* store.getBot(botId);
      if (bot === null || bot.deletedAt !== null) return null;
      const projectId = ProjectId.make(bot.projectId);
      const cooldowns = yield* activeCooldownMap;
      const settings = Option.isSome(serverSettingsOption)
        ? yield* serverSettingsOption.value.getSettings.pipe(Effect.orElseSucceed(() => null))
        : null;
      const isAvailable = (selection: ModelSelection) => {
        const generator = settings && textGeneratorForSelection(settings, selection.instanceId);
        if (generator) return Effect.succeed(generator.enabled && generator.apiKey !== "");
        return modelUnavailableReason(projectId, selection, true).pipe(
          Effect.map((reason) => reason === null),
        );
      };

      if (explicitSelection && (yield* isAvailable(explicitSelection))) return explicitSelection;

      const shell = yield* threadManagement
        .getThreadShell(ThreadId.make(bot.homeThreadId))
        .pipe(Effect.orElseSucceed(() => null));
      const session = shell?.deletedAt === null ? shell.modelSelection : null;
      const selectedSession = session !== null && (yield* isAvailable(session)) ? session : null;
      if (explicitSelection && selectedSession !== null) return selectedSession;

      const table = yield* loadBotModelRouting(fs, pathService, serverConfig.stateDir).pipe(
        Effect.orElseSucceed(() => null),
      );
      const writerSelection = settings?.sourceControlWriterModelSelection ?? null;
      const candidates = [
        ...(table === null ? [] : routedModelsFor(table, "gate")),
        ...(table === null ? [] : routedModelsFor(table, "chore")),
        ...(writerSelection === null ? [] : [writerSelection]),
        ...(bot.workerModelSelection === null ? [] : [bot.workerModelSelection]),
      ];
      for (const selection of candidates) {
        if (!cooldowns.has(workerModelKey(selection)) && (yield* isAvailable(selection))) {
          return selection;
        }
      }
      return selectedSession;
    },
    Effect.orElseSucceed(() => null),
  );

  return {
    recordWorkerModelCooldown,
    activeCooldownMap,
    adapterSupportsBotCoordinator,
    resolveTargetConfiguration,
    modelUnavailableReason,
    selectBotFallback,
    selectHomeTurnFallback,
    pickWorkerDefault,
    buildWorkerModelQueue,
    orderUntriedCandidates,
    selectCandidateFromCooldowns,
    buildWorkerCandidates,
    resolveGateModelSelection,
  };
};
