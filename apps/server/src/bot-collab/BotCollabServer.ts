import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  EnvironmentAuthInvalidError,
  EnvironmentInternalError,
  EnvironmentScopeRequiredError,
  OrchestratorMcpTargetOptions,
  ProviderInteractionMode,
  RuntimeMode,
  ThreadId,
  TrimmedNonEmptyString,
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
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as RuntimeLayer from "../orchestration-v2/runtimeLayer.ts";
import { BotCollabError, BotCollabService } from "./BotCollabService.ts";
import * as BotCollabServiceModule from "./BotCollabService.ts";
import type { BotCollabSnapshot } from "./types.ts";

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
});

const decodeReplyBody = Schema.decodeUnknownEffect(ReplyBody);
const decodeGateResolveBody = Schema.decodeUnknownEffect(GateResolveBody);
const decodeTaskIdBody = Schema.decodeUnknownEffect(TaskIdBody);
const decodeDispatchBody = Schema.decodeUnknownEffect(DispatchBody);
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
      (error) =>
        new BotCollabError({
          code: "invalid_json",
          detail: error instanceof Error ? error.message : String(error),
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
      BotCollabError: (error) =>
        Effect.succeed(
          HttpServerResponse.jsonUnsafe(
            { error: error.code, message: error.detail },
            {
              status:
                error.code === "unauthorized" ? 403 : error.code.endsWith("_not_found") ? 404 : 400,
            },
          ),
        ),
      EnvironmentAuthInvalidError: HttpServerRespondable.toResponse,
      EnvironmentInternalError: HttpServerRespondable.toResponse,
      EnvironmentScopeRequiredError: HttpServerRespondable.toResponse,
    }),
    Effect.catch((error) =>
      Effect.succeed(
        HttpServerResponse.jsonUnsafe(
          { error: "bad_request", message: error instanceof Error ? error.message : String(error) },
          { status: 400 },
        ),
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
      return eventStreamResponse(eventsStream, encodeSnapshotJson);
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
            target,
          },
        ],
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

const layerCleanupTaskRoute = HttpRouter.add(
  "POST",
  "/api/bot/task/cleanup",
  mapRouteError(
    Effect.gen(function* () {
      yield* authenticate(AuthOrchestrationOperateScope);
      const body = yield* readJsonBody(decodeTaskIdBody);
      const service = yield* BotCollabService;
      const result = yield* service.cleanupWorktree({ taskId: body.taskId });
      return HttpServerResponse.jsonUnsafe(result);
    }),
  ),
);

export const httpRoutesLayer = Layer.mergeAll(
  layerStateRoute,
  layerEventsRoute,
  layerReplyRoute,
  layerGateResolveRoute,
  layerDispatchRoute,
  layerCancelTaskRoute,
  layerCleanupTaskRoute,
);

export const layer = BotCollabServiceModule.layer.pipe(
  Layer.provide(ProviderAdapterRegistry.layerFromProviderInstanceRegistry),
  Layer.provide(RuntimeLayer.layerEventSink),
);
