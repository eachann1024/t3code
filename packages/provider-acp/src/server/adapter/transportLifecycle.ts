import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Semaphore from "effect/Semaphore";
import * as EffectAcpErrors from "effect-acp/errors";
import { type AcpRuntimeTeardownState } from "./sessionState.ts";

export function makeTransportLifecycle(deps: {
  readonly runtimeTeardownState: Ref.Ref<AcpRuntimeTeardownState>;
  readonly runtimeCallbackGeneration: Ref.Ref<number>;
  readonly advanceRuntimeCallbackGeneration: Effect.Effect<number>;
  readonly runtimeCallbackPermit: Semaphore.Semaphore;
  readonly nativeResponseAcknowledgements: Ref.Ref<
    Map<
      string,
      {
        readonly acknowledgement: Deferred.Deferred<void, EffectAcpErrors.AcpError>;
        readonly generation: number;
      }
    >
  >;
  readonly emitNativeResponseLifecycle: (event: {
    readonly generation?: number;
    readonly requestId?: string;
    readonly type:
      | "admission_rejected"
      | "failed"
      | "late_noop"
      | "registered"
      | "removed"
      | "timer_exited"
      | "timer_started"
      | "watcher_exited"
      | "watcher_started";
  }) => Effect.Effect<void>;
}) {
  const {
    runtimeTeardownState,
    runtimeCallbackGeneration,
    advanceRuntimeCallbackGeneration,
    runtimeCallbackPermit,
    nativeResponseAcknowledgements,
    emitNativeResponseLifecycle,
  } = deps;

  const awaitRuntimeTeardown = Effect.fnUntraced(function* () {
    const state = yield* Ref.get(runtimeTeardownState);
    if (state._tag === "InProgress") {
      yield* Deferred.await(state.completed);
    } else if (state._tag === "Failed") {
      return yield* state.error;
    }
  });
  const runRuntimeCallbackAtGeneration = <A, E, R>(
    generation: number,
    effect: Effect.Effect<A, E, R>,
  ) =>
    runtimeCallbackPermit.withPermit(
      Effect.gen(function* () {
        if ((yield* Ref.get(runtimeTeardownState))._tag !== "Idle") {
          return Option.none<A>();
        }
        if ((yield* Ref.get(runtimeCallbackGeneration)) !== generation) {
          return Option.none<A>();
        }
        return Option.some(yield* effect);
      }),
    );
  const registerNativeResponseAcknowledgement =
    /* Provider events include streaming deltas; avoid a span for each update. */
    Effect.fnUntraced(function* (
      generation: number,
      transportRequestId: string,
      acknowledgement: Deferred.Deferred<void, EffectAcpErrors.AcpError>,
    ) {
      yield* Ref.update(nativeResponseAcknowledgements, (current) => {
        const updated = new Map(current);
        updated.set(transportRequestId, { acknowledgement, generation });
        return updated;
      });
      yield* emitNativeResponseLifecycle({
        type: "registered",
        generation,
        requestId: transportRequestId,
      });
      if (!(yield* Deferred.isDone(acknowledgement))) return;
      yield* Ref.update(nativeResponseAcknowledgements, (current) => {
        if (current.get(transportRequestId)?.acknowledgement !== acknowledgement) {
          return current;
        }
        const updated = new Map(current);
        updated.delete(transportRequestId);
        return updated;
      });
    });
  const acknowledgeNativeResponse = (generation: number, transportRequestId: string) =>
    runRuntimeCallbackAtGeneration(generation, Effect.void).pipe(
      Effect.flatMap((registered) =>
        Option.isSome(registered)
          ? Effect.void
          : emitNativeResponseLifecycle({
              type: "admission_rejected",
              generation,
              requestId: transportRequestId,
            }).pipe(
              Effect.andThen(
                new EffectAcpErrors.AcpTransportError({
                  detail: "The ACP runtime closed before its response could be admitted",
                  cause: "Native response registration rejected during teardown",
                }),
              ),
            ),
      ),
    );
  const awaitNativeResponseAcknowledgements = Effect.fnUntraced(function* (
    acknowledgements: ReadonlyArray<
      readonly [string | undefined, Deferred.Deferred<void, EffectAcpErrors.AcpError>]
    >,
  ) {
    if (acknowledgements.length === 0) return true;
    const completed = yield* Deferred.make<"settled" | "timeout">();
    yield* emitNativeResponseLifecycle({ type: "watcher_started" });
    const acknowledgementFiber = yield* Effect.forEach(
      acknowledgements,
      ([, acknowledgement]) => Deferred.await(acknowledgement).pipe(Effect.exit),
      { concurrency: "unbounded", discard: true },
    ).pipe(
      Effect.andThen(Deferred.succeed(completed, "settled")),
      Effect.interruptible,
      Effect.ensuring(emitNativeResponseLifecycle({ type: "watcher_exited" })),
      Effect.forkDetach,
    );
    yield* emitNativeResponseLifecycle({ type: "timer_started" });
    const timerFiber = yield* Effect.sleep("2 seconds").pipe(
      Effect.andThen(Deferred.succeed(completed, "timeout")),
      Effect.interruptible,
      Effect.ensuring(emitNativeResponseLifecycle({ type: "timer_exited" })),
      Effect.forkDetach,
    );
    const outcome = yield* Deferred.await(completed);
    yield* Fiber.interrupt(acknowledgementFiber);
    yield* Fiber.interrupt(timerFiber);
    if (outcome === "settled") return true;

    yield* Ref.update(nativeResponseAcknowledgements, (current) => {
      const updated = new Map(current);
      for (const [requestId, acknowledgement] of acknowledgements) {
        if (
          requestId !== undefined &&
          updated.get(requestId)?.acknowledgement === acknowledgement
        ) {
          updated.delete(requestId);
        }
      }
      return updated;
    });
    yield* Effect.forEach(
      acknowledgements,
      ([requestId]) =>
        emitNativeResponseLifecycle({
          type: "removed",
          ...(requestId === undefined ? {} : { requestId }),
        }),
      { concurrency: "unbounded", discard: true },
    );
    const timeoutError = new EffectAcpErrors.AcpTransportError({
      detail: "Timed out waiting for an admitted ACP response to reach the transport queue",
      cause: "Native response acknowledgement timed out",
    });
    yield* Effect.forEach(
      acknowledgements,
      ([requestId, acknowledgement]) =>
        Deferred.fail(acknowledgement, timeoutError).pipe(
          Effect.andThen(
            emitNativeResponseLifecycle({
              type: "failed",
              ...(requestId === undefined ? {} : { requestId }),
            }),
          ),
        ),
      { concurrency: "unbounded", discard: true },
    );
    return false;
  });
  const awaitAdmittedNativeResponses = Ref.get(nativeResponseAcknowledgements).pipe(
    Effect.flatMap((current) =>
      awaitNativeResponseAcknowledgements(
        [...current.entries()].map(
          ([requestId, entry]) => [requestId, entry.acknowledgement] as const,
        ),
      ),
    ),
  );
  const quarantineNativeTransportAtGeneration = Effect.fnUntraced(function* (generation: number) {
    const quarantined = yield* Ref.modify(nativeResponseAcknowledgements, (current) => {
      const updated = new Map(current);
      const acknowledgements: Array<Deferred.Deferred<void, EffectAcpErrors.AcpError>> = [];
      for (const [requestId, entry] of updated) {
        if (entry.generation !== generation) continue;
        updated.delete(requestId);
        acknowledgements.push(entry.acknowledgement);
      }
      return [acknowledgements, updated] as const;
    });
    const error = new EffectAcpErrors.AcpTransportError({
      detail: "The ACP runtime was replaced before its response reached the transport queue",
      cause: "ACP runtime transport was quarantined during teardown",
    });
    yield* Effect.forEach(quarantined, (acknowledgement) => Deferred.fail(acknowledgement, error), {
      concurrency: "unbounded",
      discard: true,
    });
  });
  const closeNativeTransport = runtimeCallbackPermit.withPermit(
    Effect.gen(function* () {
      yield* advanceRuntimeCallbackGeneration;
      const acknowledgements = yield* Ref.getAndSet(nativeResponseAcknowledgements, new Map());
      const error = new EffectAcpErrors.AcpTransportError({
        detail: "The ACP session closed before its admitted response reached the transport",
        cause: "ACP session transport closed",
      });
      yield* Effect.forEach(
        acknowledgements,
        ([requestId, entry]) =>
          Deferred.fail(entry.acknowledgement, error).pipe(
            Effect.andThen(
              emitNativeResponseLifecycle({
                type: "removed",
                generation: entry.generation,
                requestId,
              }),
            ),
            Effect.andThen(
              emitNativeResponseLifecycle({
                type: "failed",
                generation: entry.generation,
                requestId,
              }),
            ),
          ),
        { concurrency: "unbounded", discard: true },
      );
      return acknowledgements.size > 0;
    }),
  );

  return {
    awaitRuntimeTeardown,
    runRuntimeCallbackAtGeneration,
    registerNativeResponseAcknowledgement,
    acknowledgeNativeResponse,
    awaitNativeResponseAcknowledgements,
    awaitAdmittedNativeResponses,
    quarantineNativeTransportAtGeneration,
    closeNativeTransport,
  };
}
