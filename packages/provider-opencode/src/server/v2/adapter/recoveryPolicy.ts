import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as P from "effect/Predicate";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as OpenCode2Server from "../OpenCode2Server.ts";
export const RECONNECT_ATTEMPTS = 5;
export const RECONNECT_DELAY = "2 seconds";
export const RECONCILE_TIMEOUT = "15 seconds";
export const RECONNECT_WAIT = "30 seconds";
const OWNED_RECONNECT_SCHEDULE = Schedule.exponential(RECONNECT_DELAY).pipe(
  Schedule.modifyDelay(({ duration }) =>
    Effect.succeed(Duration.min(duration, Duration.seconds(30))),
  ),
);
const TRANSIENT_HTTP_STATUSES: ReadonlySet<number> = new Set([408, 425, 429]);
// A live owned server is retried until it answers; these failures repeat however long it waits.
export const isPermanentRecoveryError = (error: unknown) => {
  if (Schema.isSchemaError(error)) return true;
  if (
    P.isTagged(error, "UnauthorizedError") ||
    P.isTagged(error, "InvalidRequestError") ||
    P.isTagged(error, "InvalidCursorError")
  ) {
    return true;
  }
  const http = OpenCode2Server.httpFailureOf(error);
  if (http !== undefined) {
    const status = http.response?.status;
    return (
      status !== undefined && status >= 400 && status < 500 && !TRANSIENT_HTTP_STATUSES.has(status)
    );
  }
  // ClientError also wraps an SSE retry request, which clears.
  return (
    P.isTagged(error, "ClientError") &&
    P.hasProperty(error, "cause") &&
    Schema.isSchemaError(error.cause)
  );
};
const OWNED_RECOVERY_RETRY = {
  schedule: OWNED_RECONNECT_SCHEDULE,
  while: (error: unknown) => !isPermanentRecoveryError(error),
};
// Retries an owned server's request until it answers or the process exits.
export const whileAlive = <A, E, R>(
  processExit: Effect.Effect<unknown> | undefined,
  effect: Effect.Effect<A, E, R>,
) =>
  processExit === undefined
    ? effect
    : effect.pipe(
        Effect.retry(OWNED_RECOVERY_RETRY),
        Effect.raceFirst(
          processExit.pipe(Effect.andThen(Effect.fail(new OpenCode2ServerExitedError()))),
        ),
      );
class OpenCode2ServerExitedError extends Schema.TaggedError<OpenCode2ServerExitedError>()(
  "OpenCode2ServerExitedError",
  {},
) {}
export const LOST_BACKGROUND =
  "T3 Code lost its connection to OpenCode while this subagent ran, so its result is not shown.";
