import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  BotGlobalDefaultsPatch,
  BotPatrolUpdatePatch,
  BotQuickAskEscalateInput,
  BotQuickAskInput,
  BotStaleAfterDays,
  BotStaleItemsUpdatePatch,
  BotTidyUpdatePatch,
  BotWrapUpTriggerInput,
  BotWrapUpUpdatePatch,
  EnvironmentAuthInvalidError,
  EnvironmentInternalError,
  EnvironmentScopeRequiredError,
  ModelSelection,
  OrchestratorMcpTargetOptions,
  ProviderInteractionMode,
  RuntimeMode,
  ThreadId,
  TrimmedNonEmptyString,
  BOT_OVERRIDE_KEYS,
  BOT_SNAPSHOT_DELTA_ACCEPT,
  type BotSnapshotDelta,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import {
  HttpRouter,
  HttpServerRequest,
  HttpServerRespondable,
  HttpServerResponse,
} from "effect/http";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as SessionStore from "../auth/SessionStore.ts";
import {
  failEnvironmentAuthInvalid,
  failEnvironmentInternal,
  failEnvironmentScopeRequired,
} from "../auth/http.ts";
import { eventStreamResponse } from "../eventStreamResponse.ts";
import { diffBotSnapshots } from "./BotCollabSnapshotDelta.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as RuntimeLayer from "../orchestration-v2/runtimeLayer.ts";
import { BotCollabService } from "./BotCollabService.ts";
import { BotCollabError } from "./BotCollabServiceTypes.ts";
import * as BotCollabServiceModule from "./BotCollabService.ts";
import * as BotVault from "./BotVault.ts";
import {
  BOT_DESCRIPTION_MAX_LENGTH,
  BOT_NAME_MAX_LENGTH,
  BotAvatarColor,
  type BotCollabSnapshot,
} from "./types.ts";

const ReplyBody = Schema.Struct({
  questionId: TrimmedNonEmptyString,
  answer: TrimmedNonEmptyString,
});
const GateResolveBody = Schema.Struct({
  gateId: TrimmedNonEmptyString,
  decision: Schema.Literals(["approved", "rejected"]),
  note: Schema.optional(Schema.String),
});
const TaskIdBody = Schema.Struct({
  taskId: TrimmedNonEmptyString,
});
const TakeoverBody = Schema.Struct({
  taskId: TrimmedNonEmptyString,
  coordinatorThreadId: TrimmedNonEmptyString,
  note: Schema.optional(Schema.String),
});
const DispatchBody = Schema.Struct({
  coordinatorThreadId: TrimmedNonEmptyString,
  runId: Schema.optional(TrimmedNonEmptyString),
  objective: Schema.optional(TrimmedNonEmptyString),
  title: TrimmedNonEmptyString,
  spec: TrimmedNonEmptyString,
  dependsOn: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
  requiresGate: Schema.optional(Schema.Boolean),
  gateTitle: Schema.optional(TrimmedNonEmptyString),
  gateQuestion: Schema.optional(TrimmedNonEmptyString),
  providerInstanceId: Schema.optional(TrimmedNonEmptyString),
  driverKind: Schema.optional(TrimmedNonEmptyString),
  model: Schema.optional(TrimmedNonEmptyString),
  options: Schema.optional(OrchestratorMcpTargetOptions),
  runtimeMode: Schema.optional(RuntimeMode),
  interactionMode: Schema.optional(ProviderInteractionMode),
  repo: Schema.optional(TrimmedNonEmptyString),
});

const BotAvatarBody = Schema.Struct({
  color: BotAvatarColor,
  image: Schema.optional(
    Schema.String.check(
      Schema.isPattern(/^data:image\/(png|jpeg|webp|gif);base64,[A-Za-z0-9+/=]+$/),
      Schema.isMaxLength(96_000),
    ),
  ),
});
const CreateBotBody = Schema.Struct({
  name: TrimmedNonEmptyString.check(Schema.isMaxLength(BOT_NAME_MAX_LENGTH)),
  avatar: Schema.optional(BotAvatarBody),
  description: Schema.optional(Schema.String.check(Schema.isMaxLength(BOT_DESCRIPTION_MAX_LENGTH))),
  instructions: Schema.optional(Schema.String),
  projectId: Schema.optional(TrimmedNonEmptyString),
  modelSelection: Schema.optional(ModelSelection),
  workerModelSelection: Schema.optional(Schema.NullOr(ModelSelection)),
  locale: Schema.optional(Schema.String),
});
const BotModelOptionsBody = Schema.Struct({
  projectId: Schema.optional(TrimmedNonEmptyString),
});
const ReorderBotsBody = Schema.Struct({
  botIds: Schema.Array(TrimmedNonEmptyString),
});
const UpdateBotBody = Schema.Struct({
  botId: TrimmedNonEmptyString,
  name: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(BOT_NAME_MAX_LENGTH))),
  avatar: Schema.optional(BotAvatarBody),
  description: Schema.optional(Schema.String.check(Schema.isMaxLength(BOT_DESCRIPTION_MAX_LENGTH))),
  instructions: Schema.optional(Schema.String),
  projectId: Schema.optional(TrimmedNonEmptyString),
  paused: Schema.optional(Schema.Boolean),
  role: Schema.optional(Schema.Literals(["member", "lead"])),
  tidy: Schema.optional(BotTidyUpdatePatch),
  patrol: Schema.optional(BotPatrolUpdatePatch),
  workerModelSelection: Schema.optional(Schema.NullOr(ModelSelection)),
  staleAfterDays: Schema.optional(BotStaleAfterDays),
  staleItems: Schema.optional(BotStaleItemsUpdatePatch),
  wrapUp: Schema.optional(BotWrapUpUpdatePatch),
  workLimitMinutes: Schema.optional(Schema.Int),
  overrideFields: Schema.optional(Schema.Array(Schema.Literals(BOT_OVERRIDE_KEYS))),
});
const WriteBotFilesBody = Schema.Struct({
  botId: TrimmedNonEmptyString,
  soul: Schema.optional(Schema.String),
  memory: Schema.optional(Schema.String),
  soulChangedAt: Schema.optional(Schema.Number),
  memoryChangedAt: Schema.optional(Schema.Number),
});
const TeamChangeIdBody = Schema.Struct({ changeId: TrimmedNonEmptyString });
const BotIdBody = Schema.Struct({
  botId: TrimmedNonEmptyString,
  deleteHomeThread: Schema.optional(Schema.Boolean),
});
const ItemActionBody = Schema.Struct({
  itemId: TrimmedNonEmptyString,
  note: Schema.optional(Schema.String),
});
const MemoryAddBody = Schema.Struct({
  botId: TrimmedNonEmptyString,
  text: TrimmedNonEmptyString,
  topic: Schema.optional(Schema.NullOr(Schema.String)),
  topicTitle: Schema.optional(Schema.NullOr(Schema.String)),
  kind: Schema.optional(Schema.Literals(["rule", "note"])),
});
const MemoryEditBody = Schema.Struct({
  botId: TrimmedNonEmptyString,
  lineId: TrimmedNonEmptyString,
  text: TrimmedNonEmptyString,
  expectedUpdatedAt: Schema.optional(Schema.String),
  topic: Schema.optional(Schema.NullOr(Schema.String)),
  topicTitle: Schema.optional(Schema.NullOr(Schema.String)),
});
const MemoryLineIdBody = Schema.Struct({
  botId: TrimmedNonEmptyString,
  lineId: TrimmedNonEmptyString,
});
const MemoryBatchIdBody = Schema.Struct({
  botId: TrimmedNonEmptyString,
  batchId: TrimmedNonEmptyString,
});
const RepoSettingsBody = Schema.Struct({
  repoPath: TrimmedNonEmptyString,
  checkCommand: Schema.String,
  installCommand: Schema.String,
  prebuildCommand: Schema.String,
});

const GlobalDefaultsBody = Schema.Struct({
  patch: BotGlobalDefaultsPatch,
});
const ResetOverridesBody = Schema.Struct({
  botId: Schema.optional(TrimmedNonEmptyString),
  all: Schema.optional(Schema.Literal(true)),
  fields: Schema.optional(Schema.Array(Schema.Literals(BOT_OVERRIDE_KEYS))),
});
const ResetRepoSettingsBody = Schema.Struct({ repoPath: TrimmedNonEmptyString });

// These change many Bots at once, so a misspelt field is refused instead of silently dropped.
const decodeGlobalDefaultsBody = Schema.decodeUnknownEffect(GlobalDefaultsBody, {
  onExcessProperty: "error",
});
const decodeResetOverridesBody = Schema.decodeUnknownEffect(ResetOverridesBody, {
  onExcessProperty: "error",
});
const decodeResetRepoSettingsBody = Schema.decodeUnknownEffect(ResetRepoSettingsBody);
const decodeReplyBody = Schema.decodeUnknownEffect(ReplyBody);
const decodeGateResolveBody = Schema.decodeUnknownEffect(GateResolveBody);
const decodeTaskIdBody = Schema.decodeUnknownEffect(TaskIdBody);
const decodeTakeoverBody = Schema.decodeUnknownEffect(TakeoverBody);
const decodeDispatchBody = Schema.decodeUnknownEffect(DispatchBody);
const decodeCreateBotBody = Schema.decodeUnknownEffect(CreateBotBody);
const decodeBotModelOptionsBody = Schema.decodeUnknownEffect(BotModelOptionsBody);
const decodeUpdateBotBody = Schema.decodeUnknownEffect(UpdateBotBody);
const decodeReorderBotsBody = Schema.decodeUnknownEffect(ReorderBotsBody);
const decodeBotIdBody = Schema.decodeUnknownEffect(BotIdBody);
const decodeTeamChangeIdBody = Schema.decodeUnknownEffect(TeamChangeIdBody);
const decodeWriteBotFilesBody = Schema.decodeUnknownEffect(WriteBotFilesBody);
const decodeItemActionBody = Schema.decodeUnknownEffect(ItemActionBody);
const decodeMemoryAddBody = Schema.decodeUnknownEffect(MemoryAddBody);
const decodeMemoryEditBody = Schema.decodeUnknownEffect(MemoryEditBody);
const decodeMemoryLineIdBody = Schema.decodeUnknownEffect(MemoryLineIdBody);
const decodeMemoryBatchIdBody = Schema.decodeUnknownEffect(MemoryBatchIdBody);
const decodeUnknownBody = Schema.decodeUnknownEffect(Schema.Unknown);
const encodeSnapshotJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

type BotCollabRouteError =
  | BotCollabError
  | Schema.SchemaError
  | EnvironmentAuthInvalidError
  | EnvironmentInternalError
  | EnvironmentScopeRequiredError;

const readJsonBody = Effect.fn("BotCollabServer.readJsonBody")(function* <A>(
  decode: (value: unknown) => Effect.Effect<A, Schema.SchemaError>,
) {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const body = yield* request.json.pipe(
    Effect.mapError(
      () =>
        new BotCollabError({
          code: "invalid_json",
          detail: "The request body must be valid JSON.",
        }),
    ),
  );
  return yield* decode(body);
});

const authenticate = Effect.fn("BotCollabServer.authenticate")(function* (
  scope: typeof AuthOrchestrationReadScope | typeof AuthOrchestrationOperateScope,
) {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
  const session = yield* serverAuth.authenticateHttpRequest(request).pipe(
    Effect.catchIf(EnvironmentAuth.isServerAuthCredentialError, (error) =>
      failEnvironmentAuthInvalid(
        EnvironmentAuth.serverAuthCredentialReason(error),
        EnvironmentAuth.serverAuthDpopFailureReason(error),
      ),
    ),
    Effect.catchIf(EnvironmentAuth.isServerAuthInternalError, (error) =>
      failEnvironmentInternal("internal_error", error),
    ),
  );
  if (!session.scopes.includes(scope)) {
    return yield* failEnvironmentScopeRequired(scope);
  }
  return session;
});

const mapRouteError = <R>(
  effect: Effect.Effect<HttpServerResponse.HttpServerResponse, BotCollabRouteError, R>,
): Effect.Effect<HttpServerResponse.HttpServerResponse, never, R> =>
  effect.pipe(
    Effect.catchTags({
      BotCollabError: Effect.fn("BotCollabServer.routeError")(function* (error) {
        const redact = yield* Effect.promise(() => BotVault.secretRedactor());
        return HttpServerResponse.jsonUnsafe(
          { error: error.code, message: redact(error.detail) },
          {
            status:
              error.code === "unauthorized" ? 403 : error.code.endsWith("_not_found") ? 404 : 400,
          },
        );
      }),
      EnvironmentAuthInvalidError: HttpServerRespondable.toResponse,
      EnvironmentInternalError: HttpServerRespondable.toResponse,
      EnvironmentScopeRequiredError: HttpServerRespondable.toResponse,
    }),
    Effect.orElseSucceed(() =>
      HttpServerResponse.jsonUnsafe(
        { error: "bad_request", message: "The request body has invalid or missing fields." },
        { status: 400 },
      ),
    ),
  );

const layerStateRoute = HttpRouter.add(
  "GET",
  "/api/bot/state",
  mapRouteError(
    Effect.gen(function* () {
      yield* authenticate(AuthOrchestrationReadScope);
      const service = yield* BotCollabService;
      const snapshot = yield* service.getSnapshot();
      return HttpServerResponse.jsonUnsafe(snapshot);
    }),
  ),
);

const layerEventsRoute = HttpRouter.add(
  "GET",
  "/api/bot/events",
  mapRouteError(
    Effect.gen(function* () {
      const session = yield* authenticate(AuthOrchestrationReadScope);
      const sessions = yield* Effect.serviceOption(SessionStore.SessionStore);
      const service = yield* BotCollabService;
      const eventsStream: Stream.Stream<BotCollabSnapshot> = Option.isSome(sessions)
        ? service.subscribeWithSnapshot.pipe(
            Stream.interruptWhen(
              sessions.value
                .awaitInvalidation(session.sessionId, session.proofKeyThumbprint)
                .pipe(Effect.ignore),
            ),
          )
        : service.subscribeWithSnapshot;
      const request = yield* HttpServerRequest.HttpServerRequest;
      if (request.headers.accept !== BOT_SNAPSHOT_DELTA_ACCEPT) {
        return eventStreamResponse(eventsStream, encodeSnapshotJson);
      }
      return eventStreamResponse(
        eventsStream.pipe(
          Stream.mapAccum(
            (): BotCollabSnapshot | null => null,
            (
              previous,
              snapshot,
            ): readonly [
              BotCollabSnapshot,
              ReadonlyArray<BotCollabSnapshot | BotSnapshotDelta>,
            ] => [snapshot, [previous === null ? snapshot : diffBotSnapshots(previous, snapshot)]],
          ),
        ),
        encodeSnapshotJson,
      );
    }),
  ),
);

const layerReplyRoute = HttpRouter.add(
  "POST",
  "/api/bot/reply",
  mapRouteError(
    Effect.gen(function* () {
      yield* authenticate(AuthOrchestrationOperateScope);
      const body = yield* readJsonBody(decodeReplyBody);
      const service = yield* BotCollabService;
      const result = yield* service.reply({
        questionId: body.questionId,
        answer: body.answer,
        answeredBy: "user",
      });
      return HttpServerResponse.jsonUnsafe(result);
    }),
  ),
);

const layerGateResolveRoute = HttpRouter.add(
  "POST",
  "/api/bot/gate/resolve",
  mapRouteError(
    Effect.gen(function* () {
      yield* authenticate(AuthOrchestrationOperateScope);
      const body = yield* readJsonBody(decodeGateResolveBody);
      const service = yield* BotCollabService;
      const gate = yield* service.gateResolve({
        gateId: body.gateId,
        decision: body.decision,
        note: body.note,
        resolvedBy: "user",
      });
      return HttpServerResponse.jsonUnsafe({ gate });
    }),
  ),
);

const layerDispatchRoute = HttpRouter.add(
  "POST",
  "/api/bot/dispatch",
  mapRouteError(
    Effect.gen(function* () {
      yield* authenticate(AuthOrchestrationOperateScope);
      const body = yield* readJsonBody(decodeDispatchBody);
      const service = yield* BotCollabService;
      const target =
        body.providerInstanceId ||
        body.driverKind ||
        body.model ||
        body.options ||
        body.runtimeMode ||
        body.interactionMode
          ? {
              ...(body.providerInstanceId ? { providerInstanceId: body.providerInstanceId } : {}),
              ...(body.driverKind ? { driverKind: body.driverKind } : {}),
              ...(body.model ? { model: body.model } : {}),
              ...(body.options
                ? {
                    options: body.options.map((opt) => ({
                      id: opt.id,
                      value: opt.value,
                    })),
                  }
                : {}),
              ...(body.runtimeMode ? { runtimeMode: body.runtimeMode } : {}),
              ...(body.interactionMode ? { interactionMode: body.interactionMode } : {}),
            }
          : undefined;
      const result = yield* service.dispatch({
        coordinatorThreadId: ThreadId.make(body.coordinatorThreadId),
        runId: body.runId,
        objective: body.objective,
        tasks: [
          {
            title: body.title,
            spec: body.spec,
            dependsOn: body.dependsOn,
            requiresGate: body.requiresGate,
            gateTitle: body.gateTitle,
            gateQuestion: body.gateQuestion,
            ...(body.repo ? { repo: body.repo } : {}),
            target,
          },
        ],
      });
      return HttpServerResponse.jsonUnsafe(result);
    }),
  ),
);

const layerTakeoverRoute = HttpRouter.add(
  "POST",
  "/api/bot/task/takeover",
  mapRouteError(
    Effect.gen(function* () {
      yield* authenticate(AuthOrchestrationOperateScope);
      const body = yield* readJsonBody(decodeTakeoverBody);
      const service = yield* BotCollabService;
      const result = yield* service.taskAction({
        callerThreadId: ThreadId.make(body.coordinatorThreadId),
        action: "takeover",
        taskId: body.taskId,
        ...(body.note === undefined ? {} : { note: body.note }),
      });
      return HttpServerResponse.jsonUnsafe(result);
    }),
  ),
);

const layerCancelTaskRoute = HttpRouter.add(
  "POST",
  "/api/bot/task/cancel",
  mapRouteError(
    Effect.gen(function* () {
      yield* authenticate(AuthOrchestrationOperateScope);
      const body = yield* readJsonBody(decodeTaskIdBody);
      const service = yield* BotCollabService;
      const task = yield* service.cancelTask({ taskId: body.taskId });
      return HttpServerResponse.jsonUnsafe({ task });
    }),
  ),
);

const layerRetryTaskRoute = HttpRouter.add(
  "POST",
  "/api/bot/task/retry",
  mapRouteError(
    Effect.gen(function* () {
      yield* authenticate(AuthOrchestrationOperateScope);
      const body = yield* readJsonBody(decodeTaskIdBody);
      const service = yield* BotCollabService;
      const task = yield* service.retryTask({ taskId: body.taskId });
      return HttpServerResponse.jsonUnsafe({ task });
    }),
  ),
);

const layerDismissTaskRoute = HttpRouter.add(
  "POST",
  "/api/bot/task/dismiss",
  mapRouteError(
    Effect.gen(function* () {
      yield* authenticate(AuthOrchestrationOperateScope);
      const body = yield* readJsonBody(decodeTaskIdBody);
      const service = yield* BotCollabService;
      const task = yield* service.dismissTask({ taskId: body.taskId });
      return HttpServerResponse.jsonUnsafe({ task });
    }),
  ),
);

const layerResolveConflictRoute = HttpRouter.add(
  "POST",
  "/api/bot/task/resolve-conflict",
  mapRouteError(
    Effect.gen(function* () {
      yield* authenticate(AuthOrchestrationOperateScope);
      const body = yield* readJsonBody(decodeTaskIdBody);
      const service = yield* BotCollabService;
      const task = yield* service.resolveConflictWithWorker({ taskId: body.taskId });
      return HttpServerResponse.jsonUnsafe({ task });
    }),
  ),
);

const layerCreateBotRoute = HttpRouter.add(
  "POST",
  "/api/bot/bots/create",
  mapRouteError(
    Effect.gen(function* () {
      yield* authenticate(AuthOrchestrationOperateScope);
      const body = yield* readJsonBody(decodeCreateBotBody);
      const service = yield* BotCollabService;
      const bot = yield* service.createBot(body);
      return HttpServerResponse.jsonUnsafe({ bot });
    }),
  ),
);

const layerBotModelOptionsRoute = HttpRouter.add(
  "POST",
  "/api/bot/bots/model-options",
  mapRouteError(
    Effect.gen(function* () {
      yield* authenticate(AuthOrchestrationReadScope);
      const body = yield* readJsonBody(decodeBotModelOptionsBody);
      const service = yield* BotCollabService;
      return HttpServerResponse.jsonUnsafe(yield* service.listBotModelOptions(body));
    }),
  ),
);

const layerUpdateBotRoute = HttpRouter.add(
  "POST",
  "/api/bot/bots/update",
  mapRouteError(
    Effect.gen(function* () {
      yield* authenticate(AuthOrchestrationOperateScope);
      const body = yield* readJsonBody(decodeUpdateBotBody);
      const service = yield* BotCollabService;
      const bot = yield* service.updateBot(body);
      return HttpServerResponse.jsonUnsafe({ bot });
    }),
  ),
);

const layerUndoTeamChangeRoute = HttpRouter.add(
  "POST",
  "/api/bot/team/undo",
  mapRouteError(
    Effect.gen(function* () {
      yield* authenticate(AuthOrchestrationOperateScope);
      const body = yield* readJsonBody(decodeTeamChangeIdBody);
      const service = yield* BotCollabService;
      const change = yield* service.undoTeamChange(body);
      return HttpServerResponse.jsonUnsafe({ change });
    }),
  ),
);

const layerReorderBotsRoute = HttpRouter.add(
  "POST",
  "/api/bot/bots/reorder",
  mapRouteError(
    Effect.gen(function* () {
      yield* authenticate(AuthOrchestrationOperateScope);
      const body = yield* readJsonBody(decodeReorderBotsBody);
      const service = yield* BotCollabService;
      return HttpServerResponse.jsonUnsafe(yield* service.reorderBots(body));
    }),
  ),
);

const layerDeleteBotRoute = HttpRouter.add(
  "POST",
  "/api/bot/bots/delete",
  mapRouteError(
    Effect.gen(function* () {
      yield* authenticate(AuthOrchestrationOperateScope);
      const body = yield* readJsonBody(decodeBotIdBody);
      const service = yield* BotCollabService;
      const result = yield* service.deleteBot({
        botId: body.botId,
        deleteHomeThread: body.deleteHomeThread,
      });
      return HttpServerResponse.jsonUnsafe(result);
    }),
  ),
);

const layerReadBotFilesRoute = HttpRouter.add(
  "POST",
  "/api/bot/bots/files/read",
  mapRouteError(
    Effect.gen(function* () {
      yield* authenticate(AuthOrchestrationReadScope);
      const body = yield* readJsonBody(decodeBotIdBody);
      const service = yield* BotCollabService;
      return HttpServerResponse.jsonUnsafe(yield* service.readBotFiles(body.botId));
    }),
  ),
);

const layerWriteBotFilesRoute = HttpRouter.add(
  "POST",
  "/api/bot/bots/files/write",
  mapRouteError(
    Effect.gen(function* () {
      yield* authenticate(AuthOrchestrationOperateScope);
      const body = yield* readJsonBody(decodeWriteBotFilesBody);
      const service = yield* BotCollabService;
      return HttpServerResponse.jsonUnsafe(yield* service.writeBotFiles(body));
    }),
  ),
);

const layerTidyBotRoute = HttpRouter.add(
  "POST",
  "/api/bot/bots/tidy",
  mapRouteError(
    Effect.gen(function* () {
      yield* authenticate(AuthOrchestrationOperateScope);
      const body = yield* readJsonBody(decodeBotIdBody);
      const service = yield* BotCollabService;
      const bot = yield* service.tidyNow(body.botId);
      return HttpServerResponse.jsonUnsafe({ bot });
    }),
  ),
);

const layerPatrolBotRoute = HttpRouter.add(
  "POST",
  "/api/bot/bots/patrol",
  mapRouteError(
    Effect.gen(function* () {
      yield* authenticate(AuthOrchestrationOperateScope);
      const body = yield* readJsonBody(decodeBotIdBody);
      const service = yield* BotCollabService;
      const bot = yield* service.patrolNow(body.botId);
      return HttpServerResponse.jsonUnsafe({ bot });
    }),
  ),
);

const layerContinueItemRoute = HttpRouter.add(
  "POST",
  "/api/bot/items/continue",
  mapRouteError(
    Effect.gen(function* () {
      yield* authenticate(AuthOrchestrationOperateScope);
      const body = yield* readJsonBody(decodeItemActionBody);
      const service = yield* BotCollabService;
      const item = yield* service.continueStaleItem({ itemId: body.itemId, note: body.note });
      return HttpServerResponse.jsonUnsafe({ item });
    }),
  ),
);

const layerDropItemRoute = HttpRouter.add(
  "POST",
  "/api/bot/items/drop",
  mapRouteError(
    Effect.gen(function* () {
      yield* authenticate(AuthOrchestrationOperateScope);
      const body = yield* readJsonBody(decodeItemActionBody);
      const service = yield* BotCollabService;
      const item = yield* service.dropItem({ itemId: body.itemId, note: body.note });
      return HttpServerResponse.jsonUnsafe({ item });
    }),
  ),
);

const layerSeenItemRoute = HttpRouter.add(
  "POST",
  "/api/bot/items/seen",
  mapRouteError(
    Effect.gen(function* () {
      yield* authenticate(AuthOrchestrationOperateScope);
      const body = yield* readJsonBody(decodeItemActionBody);
      const service = yield* BotCollabService;
      yield* service.markItemSeen({ itemId: body.itemId });
      return HttpServerResponse.jsonUnsafe({ ok: true });
    }),
  ),
);

const layerMemoryAddRoute = HttpRouter.add(
  "POST",
  "/api/bot/memory/add",
  mapRouteError(
    Effect.gen(function* () {
      yield* authenticate(AuthOrchestrationOperateScope);
      const body = yield* readJsonBody(decodeMemoryAddBody);
      const service = yield* BotCollabService;
      return HttpServerResponse.jsonUnsafe(yield* service.addMemoryLine(body));
    }),
  ),
);

const layerMemoryEditRoute = HttpRouter.add(
  "POST",
  "/api/bot/memory/edit",
  mapRouteError(
    Effect.gen(function* () {
      yield* authenticate(AuthOrchestrationOperateScope);
      const body = yield* readJsonBody(decodeMemoryEditBody);
      const service = yield* BotCollabService;
      return HttpServerResponse.jsonUnsafe(yield* service.editMemoryLine(body));
    }),
  ),
);

const layerMemoryForgetRoute = HttpRouter.add(
  "POST",
  "/api/bot/memory/forget",
  mapRouteError(
    Effect.gen(function* () {
      yield* authenticate(AuthOrchestrationOperateScope);
      const body = yield* readJsonBody(decodeMemoryLineIdBody);
      const service = yield* BotCollabService;
      return HttpServerResponse.jsonUnsafe(yield* service.forgetMemoryLine(body));
    }),
  ),
);

const layerMemoryRestoreRoute = HttpRouter.add(
  "POST",
  "/api/bot/memory/restore",
  mapRouteError(
    Effect.gen(function* () {
      yield* authenticate(AuthOrchestrationOperateScope);
      const body = yield* readJsonBody(decodeMemoryLineIdBody);
      const service = yield* BotCollabService;
      return HttpServerResponse.jsonUnsafe(yield* service.restoreMemoryLine(body));
    }),
  ),
);

const decodeRepoSettingsBody = Schema.decodeUnknownEffect(RepoSettingsBody);

const layerMemoryUndoRoute = HttpRouter.add(
  "POST",
  "/api/bot/memory/undo",
  mapRouteError(
    Effect.gen(function* () {
      yield* authenticate(AuthOrchestrationOperateScope);
      const body = yield* readJsonBody(decodeMemoryBatchIdBody);
      const service = yield* BotCollabService;
      return HttpServerResponse.jsonUnsafe(yield* service.undoMemoryBatch(body));
    }),
  ),
);

const layerListRepoSettingsRoute = HttpRouter.add(
  "GET",
  "/api/bot/repo-settings",
  mapRouteError(
    Effect.gen(function* () {
      yield* authenticate(AuthOrchestrationReadScope);
      const service = yield* BotCollabService;
      return HttpServerResponse.jsonUnsafe(yield* service.listRepoSettings());
    }),
  ),
);

const layerSetRepoSettingsRoute = HttpRouter.add(
  "POST",
  "/api/bot/repo-settings",
  mapRouteError(
    Effect.gen(function* () {
      yield* authenticate(AuthOrchestrationOperateScope);
      const body = yield* readJsonBody(decodeRepoSettingsBody);
      const service = yield* BotCollabService;
      return HttpServerResponse.jsonUnsafe(yield* service.setRepoSettings(body));
    }),
  ),
);

const layerGetGlobalDefaultsRoute = HttpRouter.add(
  "GET",
  "/api/bot/global-defaults",
  mapRouteError(
    Effect.gen(function* () {
      yield* authenticate(AuthOrchestrationReadScope);
      const service = yield* BotCollabService;
      return HttpServerResponse.jsonUnsafe(yield* service.getGlobalDefaults());
    }),
  ),
);

const layerUpdateGlobalDefaultsRoute = HttpRouter.add(
  "POST",
  "/api/bot/global-defaults",
  mapRouteError(
    Effect.gen(function* () {
      yield* authenticate(AuthOrchestrationOperateScope);
      const body = yield* readJsonBody(decodeGlobalDefaultsBody);
      const service = yield* BotCollabService;
      return HttpServerResponse.jsonUnsafe(yield* service.updateGlobalDefaults(body));
    }),
  ),
);

const layerResetGlobalDefaultsRoute = HttpRouter.add(
  "POST",
  "/api/bot/global-defaults/reset",
  mapRouteError(
    Effect.gen(function* () {
      yield* authenticate(AuthOrchestrationOperateScope);
      const service = yield* BotCollabService;
      return HttpServerResponse.jsonUnsafe(yield* service.resetGlobalDefaults());
    }),
  ),
);

const layerResetBotOverridesRoute = HttpRouter.add(
  "POST",
  "/api/bot/bots/reset-overrides",
  mapRouteError(
    Effect.gen(function* () {
      yield* authenticate(AuthOrchestrationOperateScope);
      const body = yield* readJsonBody(decodeResetOverridesBody);
      const service = yield* BotCollabService;
      return HttpServerResponse.jsonUnsafe(yield* service.resetBotOverrides(body));
    }),
  ),
);

const layerResetRepoSettingsRoute = HttpRouter.add(
  "POST",
  "/api/bot/repo-settings/reset",
  mapRouteError(
    Effect.gen(function* () {
      yield* authenticate(AuthOrchestrationOperateScope);
      const body = yield* readJsonBody(decodeResetRepoSettingsBody);
      const service = yield* BotCollabService;
      return HttpServerResponse.jsonUnsafe(yield* service.resetRepoSettings(body));
    }),
  ),
);

const layerGetModelRoutingRoute = HttpRouter.add(
  "GET",
  "/api/bot/model-routing",
  mapRouteError(
    Effect.gen(function* () {
      yield* authenticate(AuthOrchestrationReadScope);
      const service = yield* BotCollabService;
      return HttpServerResponse.jsonUnsafe(yield* service.getModelRouting());
    }),
  ),
);

const layerUpdateModelRoutingRoute = HttpRouter.add(
  "POST",
  "/api/bot/model-routing",
  mapRouteError(
    Effect.gen(function* () {
      yield* authenticate(AuthOrchestrationOperateScope);
      const body = yield* readJsonBody(decodeUnknownBody);
      const service = yield* BotCollabService;
      return HttpServerResponse.jsonUnsafe(yield* service.updateModelRouting(body));
    }),
  ),
);

const layerResetModelRoutingRoute = HttpRouter.add(
  "POST",
  "/api/bot/model-routing/reset",
  mapRouteError(
    Effect.gen(function* () {
      yield* authenticate(AuthOrchestrationOperateScope);
      const service = yield* BotCollabService;
      return HttpServerResponse.jsonUnsafe(yield* service.resetModelRouting());
    }),
  ),
);

const decodeQuickAskBody = Schema.decodeUnknownEffect(BotQuickAskInput);
const decodeQuickAskEscalateBody = Schema.decodeUnknownEffect(BotQuickAskEscalateInput);
const decodeWrapUpTriggerBody = Schema.decodeUnknownEffect(BotWrapUpTriggerInput);

const layerQuickAskRoute = HttpRouter.add(
  "POST",
  "/api/bot/bots/quick-ask",
  mapRouteError(
    Effect.gen(function* () {
      yield* authenticate(AuthOrchestrationOperateScope);
      const body = yield* readJsonBody(decodeQuickAskBody);
      const service = yield* BotCollabService;
      return HttpServerResponse.jsonUnsafe(yield* service.quickAsk(body));
    }),
  ),
);

const layerQuickAskEscalateRoute = HttpRouter.add(
  "POST",
  "/api/bot/bots/quick-ask/escalate",
  mapRouteError(
    Effect.gen(function* () {
      yield* authenticate(AuthOrchestrationOperateScope);
      const body = yield* readJsonBody(decodeQuickAskEscalateBody);
      const service = yield* BotCollabService;
      return HttpServerResponse.jsonUnsafe(yield* service.escalateQuickAsk(body));
    }),
  ),
);

const layerWrapUpTriggerRoute = HttpRouter.add(
  "POST",
  "/api/bot/bots/wrap-up",
  mapRouteError(
    Effect.gen(function* () {
      yield* authenticate(AuthOrchestrationOperateScope);
      const body = yield* readJsonBody(decodeWrapUpTriggerBody);
      const service = yield* BotCollabService;
      return HttpServerResponse.jsonUnsafe(yield* service.triggerDeterministicWrapUp(body));
    }),
  ),
);

export const httpRoutesLayer = Layer.mergeAll(
  layerStateRoute,
  layerEventsRoute,
  layerReplyRoute,
  layerGateResolveRoute,
  layerDispatchRoute,
  layerTakeoverRoute,
  layerCancelTaskRoute,
  layerRetryTaskRoute,
  layerDismissTaskRoute,
  layerResolveConflictRoute,
  layerCreateBotRoute,
  layerBotModelOptionsRoute,
  layerUpdateBotRoute,
  layerUndoTeamChangeRoute,
  layerReorderBotsRoute,
  layerDeleteBotRoute,
  layerReadBotFilesRoute,
  layerWriteBotFilesRoute,
  layerTidyBotRoute,
  layerPatrolBotRoute,
  layerContinueItemRoute,
  layerDropItemRoute,
  layerSeenItemRoute,
  layerMemoryAddRoute,
  layerMemoryEditRoute,
  layerMemoryForgetRoute,
  layerMemoryRestoreRoute,
  layerMemoryUndoRoute,
  layerListRepoSettingsRoute,
  layerSetRepoSettingsRoute,
  layerResetRepoSettingsRoute,
  layerGetGlobalDefaultsRoute,
  layerUpdateGlobalDefaultsRoute,
  layerResetGlobalDefaultsRoute,
  layerResetBotOverridesRoute,
  layerGetModelRoutingRoute,
  layerUpdateModelRoutingRoute,
  layerResetModelRoutingRoute,
  layerQuickAskRoute,
  layerQuickAskEscalateRoute,
  layerWrapUpTriggerRoute,
);

export const layer = BotCollabServiceModule.layer.pipe(
  Layer.provide(ProviderAdapterRegistry.layerFromProviderInstanceRegistry),
  Layer.provide(RuntimeLayer.layerEventSink),
);
