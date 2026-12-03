import {
  type ModelSelection,
  type ProviderInteractionMode,
  type ProviderDriverKind,
  type RuntimeMode,
  type ThreadId,
  isRuntimeModeAbove,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import * as Semaphore from "effect/Semaphore";
import * as EffectAcpErrors from "effect-acp/errors";
import type * as EffectAcpSchema from "effect-acp/compat";
import { findModelConfigOption } from "../runtimeModel.ts";
import {
  ACP_EMPTY_OPTION_VALUE,
  ACP_SESSION_MODE_OPTION_ID,
  flattenSelectChoices,
} from "../sessionConfig.ts";
import * as AcpSessionRuntime from "../AcpSessionRuntime.ts";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { readNegotiatedFlag, isAcpPlanModeId } from "./capabilities.ts";
import { AcpModelSelectionError } from "./sessionErrors.ts";
import { type AcpMcpContext, acpMcpActivation } from "./sessionMcp.ts";
import {
  type AcpNativeBuildConfiguration,
  type ActiveAcpTurn,
  type AcpNativeChildSession,
} from "./sessionState.ts";
import { type AcpAdapterV2Flavor, type AcpAdapterV2Options } from "./types.ts";

export function makeSessionConfigurationPublisher(deps: {
  readonly flavor: AcpAdapterV2Flavor;
  readonly activeSessionSetup: Ref.Ref<AcpSessionRuntime.AcpSessionRuntimeStartResult | null>;
  readonly lastPublishedCatalogKey: Ref.Ref<{
    readonly epoch: number;
    readonly key: string | null;
  }>;
  readonly sessionConfigurationPublishPermit: Semaphore.Semaphore;
}) {
  const { flavor, activeSessionSetup, lastPublishedCatalogKey, sessionConfigurationPublishPermit } =
    deps;

  const resetPublishedCatalogKey = Ref.update(lastPublishedCatalogKey, (current) => ({
    epoch: current.epoch + 1,
    key: null,
  }));
  // Per-update session config publication shares the enclosing session update/config span.
  const publishSessionConfiguration = Effect.fnUntraced(function* (
    targetRuntime: AcpSessionRuntime.AcpSessionRuntime["Service"],
  ) {
    const onSessionConfigurationUpdate = flavor.onSessionConfigurationUpdate;
    if (onSessionConfigurationUpdate === undefined) return;
    yield* sessionConfigurationPublishPermit.withPermit(
      Effect.gen(function* () {
        const { epoch, key } = yield* Ref.get(lastPublishedCatalogKey);
        const configOptions = yield* targetRuntime.getConfigOptions;
        const modeState = yield* targetRuntime.getModeState;
        const modelState = (yield* Ref.get(activeSessionSetup))?.sessionSetupResult.models;
        const nextKey = yield* onSessionConfigurationUpdate(configOptions, modeState, modelState, {
          lastCatalogKey: key,
        });
        if (nextKey === null || typeof nextKey === "string") {
          yield* Ref.update(lastPublishedCatalogKey, (current) =>
            current.epoch === epoch ? { epoch, key: nextKey } : current,
          );
        }
      }),
    );
  });

  return { resetPublishedCatalogKey, publishSessionConfiguration };
}

export function makeSessionSetup(deps: {
  readonly flavor: AcpAdapterV2Flavor;
  readonly continuationRequests: AcpAdapterV2Options["continuationRequests"];
  followsAgentWorkState: boolean;
  postSettleContinuationEnabled: boolean;
  defersFinalizeForBackgroundWork: boolean;
  agentWork: Extract<
    EffectAcpSchema.SessionUpdate,
    { readonly sessionUpdate: "state_update" }
  > | null;
  rootForegroundWork: "idle" | "running" | undefined;
  readonly agentRequests: Set<object>;
  readonly nativeChildren: Map<string, AcpNativeChildSession>;
  readonly activeSessionSetup: Ref.Ref<AcpSessionRuntime.AcpSessionRuntimeStartResult | null>;
  readonly resetPublishedCatalogKey: Effect.Effect<void>;
}) {
  const {
    flavor,
    continuationRequests,
    agentRequests,
    nativeChildren,
    activeSessionSetup,
    resetPublishedCatalogKey,
  } = deps;

  const setActiveSessionSetup = Effect.fnUntraced(function* (
    setup: AcpSessionRuntime.AcpSessionRuntimeStartResult,
  ) {
    deps.followsAgentWorkState =
      flavor.followAgentWorkState === true &&
      continuationRequests !== undefined &&
      setup.initializeResult.protocolVersion === 2;
    deps.postSettleContinuationEnabled =
      continuationRequests !== undefined &&
      readNegotiatedFlag(flavor.enablePostSettleContinuation, setup.initializeResult);
    deps.defersFinalizeForBackgroundWork = readNegotiatedFlag(
      flavor.deferFinalizeForBackgroundWork,
      setup.initializeResult,
    );
    deps.agentWork = null;
    deps.rootForegroundWork = undefined;
    agentRequests.clear();
    nativeChildren.clear();
    yield* Ref.set(activeSessionSetup, setup);
    yield* resetPublishedCatalogKey;
  });

  return { setActiveSessionSetup };
}

export function makeSessionModeReader(deps: {
  readonly runtime: AcpSessionRuntime.AcpSessionRuntime["Service"];
}) {
  const readModes = Effect.gen(function* () {
    const modes = new Map<string, string>();
    for (const option of yield* deps.runtime.getConfigOptions) {
      if (
        option.type === "select" &&
        (option.category === "mode" || option.category === "collaboration_mode")
      ) {
        modes.set(option.id, option.currentValue);
      }
    }
    const modeId = (yield* deps.runtime.getModeState)?.currentModeId;
    if (modeId !== undefined && !modes.has(ACP_SESSION_MODE_OPTION_ID)) {
      modes.set(ACP_SESSION_MODE_OPTION_ID, modeId);
    }
    return modes;
  });

  return { readModes };
}

export function makeCompactionTracking(deps: {
  readonly activeTurn: Ref.Ref<ActiveAcpTurn | null>;
  readonly deliveredAppContext: Ref.Ref<Map<string, ReadonlyMap<string, string>>>;
  readonly compactionMarkers: Ref.Ref<Map<string, symbol>>;
  readonly completedCompactionIds: Ref.Ref<Set<string>>;
}) {
  const { activeTurn, deliveredAppContext, compactionMarkers, completedCompactionIds } = deps;

  // The next prompt in a compacted session resends T3's instructions and runtime notes.
  // Only root sessions get prompts, so a marker on a child session is never read.
  const markSessionCompacted = Effect.fn("AcpAdapterV2.markSessionCompacted")(function* (
    sessionId: string,
    compactionId?: string,
  ) {
    if (compactionId !== undefined) {
      const key = `${sessionId}\u0000${compactionId}`;
      const alreadyMarked = yield* Ref.modify(
        completedCompactionIds,
        (current): [boolean, Set<string>] =>
          current.has(key) ? [true, current] : [false, new Set(current).add(key)],
      );
      if (alreadyMarked) return;
    }
    yield* Ref.update(compactionMarkers, (current) => new Map(current).set(sessionId, Symbol()));
    yield* Ref.update(deliveredAppContext, (current) => {
      if (!current.has(sessionId)) return current;
      const updated = new Map(current);
      updated.delete(sessionId);
      return updated;
    });
    const currentTurn = yield* Ref.get(activeTurn);
    if (currentTurn !== null && currentTurn.nativeThreadId === sessionId) {
      currentTurn.appContextOffered = undefined;
      currentTurn.appContextCommittedSequence.clear();
    }
  });

  return { markSessionCompacted };
}

export function makeLateSessionSetup(deps: {
  readonly nativeBuildConfigurationBySessionId: Map<string, AcpNativeBuildConfiguration>;
  readonly activeSessionSetup: Ref.Ref<AcpSessionRuntime.AcpSessionRuntimeStartResult | null>;
  readonly resetPublishedCatalogKey: Effect.Effect<void>;
  readonly publishSessionConfiguration: (
    targetRuntime: AcpSessionRuntime.AcpSessionRuntime["Service"],
  ) => Effect.Effect<void>;
  readonly activeSelection: Ref.Ref<ModelSelection | null>;
  readonly activeInteractionMode: Ref.Ref<ProviderInteractionMode | null>;
  readonly refreshModelSwitchCapability: Effect.Effect<void>;
}) {
  const {
    nativeBuildConfigurationBySessionId,
    activeSessionSetup,
    resetPublishedCatalogKey,
    publishSessionConfiguration,
    activeSelection,
    activeInteractionMode,
  } = deps;

  // The adopted response never passes through the raw session-update
  // handler, so this is its one catalog publication.
  const adoptLateSessionSetup = Effect.fnUntraced(function* (
    targetRuntime: AcpSessionRuntime.AcpSessionRuntime["Service"],
    result: AcpSessionRuntime.AcpSessionRuntimeStartResult,
    provisionalBuildSnapshot: AcpNativeBuildConfiguration | undefined,
  ) {
    const current = yield* Ref.get(activeSessionSetup);
    if (current === null || current.sessionId !== result.sessionId) {
      return;
    }
    yield* Ref.set(activeSessionSetup, result);
    yield* resetPublishedCatalogKey;
    // The selection was configured against the provisional setup's
    // options, so the next turn re-applies it against the real ones.
    yield* Ref.set(activeSelection, null);
    yield* Ref.set(activeInteractionMode, null);
    // A build snapshot saved before the adoption was seen holds the
    // provisional state; one saved by a deferred openSession
    // configuration already read the adopted options and stays.
    if (
      provisionalBuildSnapshot !== undefined &&
      nativeBuildConfigurationBySessionId.get(result.sessionId) === provisionalBuildSnapshot
    ) {
      nativeBuildConfigurationBySessionId.delete(result.sessionId);
    }
    yield* deps.refreshModelSwitchCapability;
    yield* publishSessionConfiguration(targetRuntime);
  });

  return { adoptLateSessionSetup };
}

export function makeConfigureSession(deps: {
  readonly flavor: AcpAdapterV2Flavor;
  readonly readMcpContext: (threadId: ThreadId | null) => Effect.Effect<AcpMcpContext>;
  readonly driver: ProviderDriverKind;
  readonly prepareTerminalEnvironment: (mcpContext: AcpMcpContext, sessionId?: string) => void;
  readonly rememberTerminalEnvironment: (sessionId: string, mcpContext: AcpMcpContext) => void;
  readonly loadingSessionId: Ref.Ref<string | null>;
  readonly nativeBuildConfigurationBySessionId: Map<string, AcpNativeBuildConfiguration>;
  readonly initialSessionActivationFailure: Ref.Ref<{
    readonly sessionId: string;
    readonly error: EffectAcpErrors.AcpError;
  } | null>;
  readonly activeSessionSetup: Ref.Ref<AcpSessionRuntime.AcpSessionRuntimeStartResult | null>;
  readonly publishSessionConfiguration: (
    targetRuntime: AcpSessionRuntime.AcpSessionRuntime["Service"],
  ) => Effect.Effect<void>;
  readonly activeSelection: Ref.Ref<ModelSelection | null>;
  readonly configuredModes: Ref.Ref<ReadonlyMap<string, string>>;
  readonly readModes: Effect.Effect<Map<string, string>>;
  readonly configuredRuntimeMode: Ref.Ref<RuntimeMode | null>;
  readonly reportStartupPhase: (phase: string | undefined) => Effect.Effect<void>;
  readonly runtime: AcpSessionRuntime.AcpSessionRuntime["Service"];
  readonly canLoadSession: boolean;
  readonly canResumeSession: boolean;
}) {
  const {
    flavor,
    readMcpContext,
    driver,
    prepareTerminalEnvironment,
    rememberTerminalEnvironment,
    loadingSessionId,
    nativeBuildConfigurationBySessionId,
    initialSessionActivationFailure,
    activeSessionSetup,
    publishSessionConfiguration,
    activeSelection,
    configuredModes,
    readModes,
    configuredRuntimeMode,
    canLoadSession,
    canResumeSession,
  } = deps;

  const activateSession = Effect.fnUntraced(function* (
    sessionId: string,
    threadId: ThreadId | null,
  ) {
    const initialFailure = yield* Ref.modify(initialSessionActivationFailure, (failure) =>
      failure?.sessionId === sessionId ? [failure.error, null] : [undefined, failure],
    );
    if (initialFailure !== undefined) {
      return yield* initialFailure;
    }
    const mcpContext = yield* readMcpContext(threadId);
    const activationOptions = acpMcpActivation(mcpContext);
    prepareTerminalEnvironment(mcpContext, sessionId);
    yield* Ref.set(loadingSessionId, sessionId);
    const activated = yield* Effect.gen(function* () {
      if (!canLoadSession && !canResumeSession) {
        return yield* new ProviderAdapter.ProviderAdapterProtocolError({
          driver,
          detail: `ACP driver cannot load or resume session ${sessionId}`,
        });
      }
      yield* deps.reportStartupPhase("resume");
      return canLoadSession
        ? yield* deps.runtime.loadSession(sessionId, activationOptions)
        : yield* deps.runtime.resumeSession(sessionId, activationOptions);
    }).pipe(
      Effect.onError(() => Ref.set(loadingSessionId, null)),
      Effect.ensuring(Effect.suspend(() => deps.reportStartupPhase(undefined))),
    );
    rememberTerminalEnvironment(activated.sessionId, yield* readMcpContext(threadId));
    return activated;
  });

  const validateModelSelection = Effect.fn("AcpAdapterV2.validateModelSelection")(function* (
    modelSelection: ModelSelection,
  ) {
    const model = flavor.resolveModelId?.(modelSelection) ?? modelSelection.model;
    if (
      flavor.applyModelSelection !== undefined ||
      model.length === 0 ||
      model === "default" ||
      model === "auto" ||
      flavor.customModels?.includes(model) === true
    )
      return;
    const option = findModelConfigOption(yield* deps.runtime.getConfigOptions);
    const models = (yield* Ref.get(activeSessionSetup))?.sessionSetupResult.models;
    const available =
      option?.type === "select"
        ? flattenSelectChoices(option.options).some((choice) => choice.value === model)
        : models?.availableModels.some((choice) => choice.modelId === model);
    if (available === false) {
      return yield* new AcpModelSelectionError({
        model: modelSelection.model,
        cause: EffectAcpErrors.AcpRequestError.invalidParams(
          "The requested model is not available in this session.",
        ),
      });
    }
  });

  const configureSession = Effect.fnUntraced(function* (
    startResult: AcpSessionRuntime.AcpSessionRuntimeStartResult,
    modelSelection: ModelSelection,
    runtimePolicy: ProviderAdapter.ProviderAdapterV2RuntimePolicy,
    unsetOptionDefaults: NonNullable<ModelSelection["options"]> = [],
  ) {
    yield* Ref.set(activeSelection, null);
    yield* validateModelSelection(modelSelection);
    const requestedModel = flavor.resolveModelId?.(modelSelection) ?? modelSelection.model;
    // Invalid params is the agent refusing the value, and the runtime
    // raises the same code when the session's model option does not offer
    // it. Other failures, such as sign-in or a lost connection, keep their
    // own error.
    const rejectedModel = (error: EffectAcpErrors.AcpError) =>
      error._tag === "AcpRequestError" && error.code === -32602
        ? new AcpModelSelectionError({ model: modelSelection.model, cause: error })
        : error;
    let appliedModel: string | undefined;
    if (flavor.applyModelSelection !== undefined) {
      appliedModel = yield* flavor
        .applyModelSelection({
          runtime: deps.runtime,
          startResult,
          modelSelection,
        })
        .pipe(Effect.mapError(rejectedModel));
    } else if (requestedModel.length > 0) {
      // Stored catalog choices can expire; explicitly configured custom IDs
      // are validated by the agent instead.
      const isCustomModel = flavor.customModels?.includes(requestedModel) === true;
      const modelOption = findModelConfigOption(yield* deps.runtime.getConfigOptions);
      const modelState = startResult.sessionSetupResult.models;
      if (modelOption?.type === "select") {
        if (
          isCustomModel ||
          flattenSelectChoices(modelOption.options).some(
            (choice) => choice.value === requestedModel,
          )
        ) {
          yield* deps.runtime
            .setConfigOption(modelOption.id, requestedModel, {
              resendCurrentValue: flavor.alwaysSetModel === true,
            })
            .pipe(Effect.mapError(rejectedModel));
          appliedModel = requestedModel;
        }
      } else if (
        modelState != null &&
        (isCustomModel ||
          modelState.availableModels.some((model) => model.modelId === requestedModel))
      ) {
        if (modelState.currentModelId !== requestedModel) {
          yield* deps.runtime.setSessionModel(requestedModel).pipe(Effect.mapError(rejectedModel));
        }
        appliedModel = requestedModel;
      }
    }
    if (appliedModel !== undefined) {
      const applied = appliedModel;
      yield* Ref.update(activeSessionSetup, (setup) => {
        if (setup === null) {
          return setup;
        }
        const models = setup.sessionSetupResult.models;
        if (models == null || models.currentModelId === applied) {
          return setup;
        }
        return {
          ...setup,
          sessionSetupResult: {
            ...setup.sessionSetupResult,
            models: { ...models, currentModelId: applied },
          },
        };
      });
    }
    const configOptions = yield* deps.runtime.getConfigOptions;
    // A picked mode applies only when the flavor places it within the bound; an unknown mode
    // could be the agent's own skip-approval mode. Modes known to be permission levels are
    // also bounded by the thread's runtime mode, so model options cannot widen it.
    const ceiling =
      flavor.runtimeModeForSessionMode === undefined ||
      (runtimePolicy.maxRuntimeMode !== undefined &&
        isRuntimeModeAbove(runtimePolicy.runtimeMode, runtimePolicy.maxRuntimeMode))
        ? runtimePolicy.maxRuntimeMode
        : runtimePolicy.runtimeMode;
    const isModeChoice = (id: string) =>
      id === ACP_SESSION_MODE_OPTION_ID ||
      configOptions.some(
        (option) =>
          option.id === id &&
          (option.category === "mode" || option.category === "collaboration_mode"),
      );
    const withinCeiling = (selection: { readonly id: string; readonly value: unknown }) => {
      if (ceiling === undefined || ceiling === "full-access" || !isModeChoice(selection.id)) {
        return true;
      }
      const granted =
        typeof selection.value === "string"
          ? flavor.runtimeModeForSessionMode?.(selection.value)
          : undefined;
      return granted !== undefined && !isRuntimeModeAbove(granted, ceiling);
    };
    const explicitSelections = modelSelection.options ?? [];
    const implicitSelections = unsetOptionDefaults.filter(
      (implicit) => !explicitSelections.some((selection) => selection.id === implicit.id),
    );
    const optionSelections = [...explicitSelections, ...implicitSelections].flatMap((selection) => {
      if (flavor.ownedModelOptionIds?.includes(selection.id) === true) return [];
      if (!withinCeiling(selection)) return [];
      return [selection.value === ACP_EMPTY_OPTION_VALUE ? { ...selection, value: "" } : selection];
    });
    const availableConfigIds = new Set(configOptions.map((option) => option.id));
    const hasNativeConfigWithSyntheticModeId = availableConfigIds.has(ACP_SESSION_MODE_OPTION_ID);
    const modeSelection = hasNativeConfigWithSyntheticModeId
      ? undefined
      : optionSelections.find((selection) => selection.id === ACP_SESSION_MODE_OPTION_ID);
    const configSelections = hasNativeConfigWithSyntheticModeId
      ? optionSelections
      : optionSelections.filter((selection) => selection.id !== ACP_SESSION_MODE_OPTION_ID);
    // Probe descriptors union models; skip options absent from the live session and use agent defaults.
    const unsupportedConfigIds = configSelections
      .map((selection) => selection.id)
      .filter((id) => !availableConfigIds.has(id));
    if (unsupportedConfigIds.length > 0) {
      yield* Effect.logWarning("ACP session does not expose requested configuration option(s)", {
        driver,
        sessionId: startResult.sessionId,
        optionIds: unsupportedConfigIds,
      });
    }
    for (const selection of configSelections) {
      if (!availableConfigIds.has(selection.id)) continue;
      // Advertised values union models; skip per-model rejections instead of failing session open.
      const option = configOptions.find((candidate) => candidate.id === selection.id);
      if (option !== undefined && option.type === "select" && typeof selection.value === "string") {
        const advertisedValues = option.options.flatMap((entry) =>
          "value" in entry ? [entry.value] : entry.options.map((choice) => choice.value),
        );
        if (!advertisedValues.includes(selection.value)) continue;
      }
      yield* deps.runtime.setConfigOption(selection.id, selection.value).pipe(
        Effect.catchTags({
          AcpRequestError: (error) =>
            error.code === -32602
              ? Effect.logWarning("ACP session rejected a configuration option value", {
                  optionId: selection.id,
                  value: selection.value,
                  detail: error.message,
                })
              : Effect.fail(error),
        }),
      );
    }
    for (const selection of flavor.sessionConfigForPolicy?.(runtimePolicy) ?? []) {
      const option = (yield* deps.runtime.getConfigOptions).find(
        (candidate) => candidate.id === selection.id,
      );
      if (option?.type !== "select" || option.currentValue === selection.value) continue;
      const advertisedValues = option.options.flatMap((entry) =>
        "value" in entry ? [entry.value] : entry.options.map((choice) => choice.value),
      );
      if (!advertisedValues.includes(selection.value)) continue;
      yield* deps.runtime.setConfigOption(selection.id, selection.value);
    }
    const policyMode = flavor.sessionModeForPolicy?.(runtimePolicy);
    const modeLocked = flavor.lockSessionModeToPolicy && policyMode !== undefined;
    if (policyMode !== undefined) {
      yield* deps.runtime.setMode(policyMode);
    }
    const modeState = yield* deps.runtime.getModeState;
    if (
      !modeLocked &&
      modeSelection !== undefined &&
      typeof modeSelection.value === "string" &&
      modeState?.availableModes.some((mode) => mode.id === modeSelection.value) === true &&
      modeState.currentModeId !== modeSelection.value
    ) {
      yield* deps.runtime.setMode(modeSelection.value);
    }
    const effectiveModeState = yield* deps.runtime.getModeState;
    const effectiveConfigOptions = yield* deps.runtime.getConfigOptions;
    const planSensitiveOptions = effectiveConfigOptions.filter(
      (
        option,
      ): option is Extract<EffectAcpSchema.SessionConfigOption, { readonly type: "select" }> =>
        option.type === "select" &&
        (option.category === "mode" || option.category === "collaboration_mode"),
    );
    if (runtimePolicy.interactionMode === "plan") {
      if (!nativeBuildConfigurationBySessionId.has(startResult.sessionId)) {
        nativeBuildConfigurationBySessionId.set(startResult.sessionId, {
          ...(effectiveModeState === undefined ? {} : { modeId: effectiveModeState.currentModeId }),
          configOptions: planSensitiveOptions.map((option) => ({
            id: option.id,
            value: option.currentValue,
          })),
        });
      }
      const planMode = effectiveModeState?.availableModes.find((mode) => isAcpPlanModeId(mode.id));
      if (planMode !== undefined && effectiveModeState?.currentModeId !== planMode.id) {
        yield* deps.runtime.setMode(planMode.id);
      }
      for (const option of planSensitiveOptions) {
        const choices = option.options.flatMap((entry) =>
          "value" in entry ? [entry.value] : entry.options.map((choice) => choice.value),
        );
        const requested = choices.find(isAcpPlanModeId);
        if (requested !== undefined && option.currentValue !== requested) {
          yield* deps.runtime.setConfigOption(option.id, requested);
        }
      }
    } else {
      const nativeBuild = nativeBuildConfigurationBySessionId.get(startResult.sessionId);
      if (nativeBuild !== undefined) {
        if (
          policyMode === undefined &&
          nativeBuild.modeId !== undefined &&
          effectiveModeState?.currentModeId !== nativeBuild.modeId &&
          effectiveModeState?.availableModes.some((mode) => mode.id === nativeBuild.modeId) === true
        ) {
          yield* deps.runtime.setMode(nativeBuild.modeId);
        }
        for (const saved of nativeBuild.configOptions) {
          const option = effectiveConfigOptions.find(
            (candidate) => candidate.type === "select" && candidate.id === saved.id,
          );
          if (
            option === undefined ||
            option.type !== "select" ||
            (policyMode !== undefined && option.category === "mode")
          )
            continue;
          const choices = option.options.flatMap((entry) =>
            "value" in entry ? [entry.value] : entry.options.map((choice) => choice.value),
          );
          if (option.currentValue !== saved.value && choices.includes(saved.value)) {
            yield* deps.runtime.setConfigOption(option.id, saved.value);
          }
        }
        nativeBuildConfigurationBySessionId.delete(startResult.sessionId);
      }
    }
    yield* validateModelSelection(modelSelection);
    yield* Ref.set(configuredModes, yield* readModes);
    yield* Ref.set(configuredRuntimeMode, runtimePolicy.runtimeMode);
    yield* publishSessionConfiguration(deps.runtime);
  });

  return { activateSession, validateModelSelection, configureSession };
}
