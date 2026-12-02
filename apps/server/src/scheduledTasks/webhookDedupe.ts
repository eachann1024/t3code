// @effect-diagnostics-next-line nodeBuiltinImport:off -- Keys need a deterministic digest, not random bytes.
import * as NodeCrypto from "node:crypto";
import { ScheduledTask, ScheduledTaskError } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { renderWebhookPrompt, type WebhookRequest } from "./webhookTemplate.ts";

function key(template: string | undefined, request: WebhookRequest): string {
  if (template === undefined) return "";
  const rendered = renderWebhookPrompt(template, request, "", true);
  return rendered.missing.length > 0 || rendered.prompt === ""
    ? ""
    : NodeCrypto.createHash("sha256").update(rendered.prompt).digest("hex");
}

export const releaseWebhookReplay = Effect.fn("ScheduledTaskService.releaseWebhookReplay")(
  function* (deliveryId: string) {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`DELETE FROM scheduled_task_webhook_replay_keys WHERE delivery_id = ${deliveryId}`;
  },
);

const hasReplayKey = Effect.fn(function* (taskId: string, replayKey: string, now: number) {
  const sql = yield* SqlClient.SqlClient;
  return (
    replayKey !== "" &&
    (yield* sql`SELECT 1 FROM scheduled_task_webhook_replay_keys
    WHERE task_id = ${taskId} AND replay_key = ${replayKey} AND expires_at > ${now}`).length > 0
  );
});
const claimReplayKey = Effect.fn(function* (
  taskId: string,
  replayKey: string,
  deliveryId: string,
  now: number,
) {
  if (replayKey === "") return;
  const sql = yield* SqlClient.SqlClient;
  yield* sql`DELETE FROM scheduled_task_webhook_replay_keys WHERE expires_at <= ${now}`;
  yield* sql`INSERT INTO scheduled_task_webhook_replay_keys (task_id, replay_key, delivery_id, expires_at)
    VALUES (${taskId}, ${replayKey}, ${deliveryId}, ${now + 7 * 24 * 60 * 60 * 1000})`;
});

export const acceptWebhookDedupe = Effect.fn("ScheduledTaskService.acceptWebhookDedupe")(function* (
  task: ScheduledTask,
  request: WebhookRequest,
  deliveryId: string,
  now: number,
  reserve: Effect.Effect<void, "first_rejected" | "rejected">,
  reserveCoalescedLog: Effect.Effect<boolean>,
  checkCapacity: Effect.Effect<void, "queue_full" | ScheduledTaskError>,
  replaceDeliveryRequest: (ownerId: string) => Effect.Effect<void, ScheduledTaskError>,
) {
  const sql = yield* SqlClient.SqlClient;
  const dedupe = task.schedule.type === "webhook" ? task.schedule.dedupe : undefined;
  if (dedupe === undefined) return "run" as const;
  const replayKey = key(dedupe.replayKey, request);
  if (yield* hasReplayKey(task.id, replayKey, now)) return "duplicate" as const;
  const coalesceKey = key(dedupe.coalesceKey, request);
  if (coalesceKey === "") return "run" as const;
  const pending = yield* sql<{
    delivery_id: string;
    collected_requests_json: string | null;
  }>`SELECT delivery_id, collected_requests_json FROM scheduled_task_webhook_pending
    WHERE task_id = ${task.id} AND coalesce_key = ${coalesceKey} AND state = 'pending' AND due_at > ${now}`;
  const logCoalesced = pending.length > 0 ? yield* reserveCoalescedLog : true;
  if (pending.length === 0) {
    yield* checkCapacity;
    yield* reserve;
  }
  // Coalesced requests retain their validation slot, bounding writes without dropping accepted payloads.
  yield* claimReplayKey(task.id, replayKey, pending[0]?.delivery_id ?? deliveryId, now);
  const requestPayload: PendingWebhookRequest = {
    method: request.method,
    path: request.path,
    query: request.query,
    headers: request.headers,
    bodyText: request.bodyText,
  };
  const requestJson = yield* encodePendingRequest(requestPayload);
  const isCollectMode = dedupe.coalesceMode === "collect";
  const maxItems = dedupe.coalesceMaxItems ?? 20;
  if (pending.length > 0) {
    const existingRow = pending[0]!;
    if (isCollectMode) {
      const collected = parseCollectedRequests(existingRow.collected_requests_json);
      if (collected.length < maxItems) {
        collected.push(requestPayload);
      }
      const nextCollectedJson = encodeCollectedRequests(collected);
      yield* sql`UPDATE scheduled_task_webhook_pending SET request_json = ${requestJson},
        collected_requests_json = ${nextCollectedJson},
        delivery_ids_json = json_insert(delivery_ids_json, '$[#]', ${deliveryId}) WHERE delivery_id = ${existingRow.delivery_id}`;
    } else {
      yield* sql`UPDATE scheduled_task_webhook_pending SET request_json = ${requestJson},
        delivery_ids_json = json_insert(delivery_ids_json, '$[#]', ${deliveryId}) WHERE delivery_id = ${existingRow.delivery_id}`;
    }
    yield* replaceDeliveryRequest(existingRow.delivery_id);
    return logCoalesced ? ("coalesced" as const) : ("coalesced_unlogged" as const);
  }
  // Expired windows are immutable, even if the scheduler has not dispatched them yet.
  yield* sql`UPDATE scheduled_task_webhook_pending SET state = 'dispatching'
    WHERE task_id = ${task.id} AND coalesce_key = ${coalesceKey} AND state = 'pending' AND due_at <= ${now}`;
  const initialCollectedJson = isCollectMode ? encodeCollectedRequests([requestPayload]) : null;
  yield* sql`INSERT INTO scheduled_task_webhook_pending (delivery_id, task_id, coalesce_key, due_at, task_json, request_json, delivery_ids_json, collected_requests_json)
    VALUES (${deliveryId}, ${task.id}, ${coalesceKey}, ${now + (dedupe.coalesceWindowSeconds ?? 120) * 1000}, ${yield* encodePendingTask(task)}, ${requestJson}, json_array(${deliveryId}), ${initialCollectedJson})`;
  return "pending" as const;
});

export const acceptImmediateWebhookDedupe = Effect.fn(
  "ScheduledTaskService.acceptImmediateWebhookDedupe",
)(function* (
  task: ScheduledTask,
  request: WebhookRequest,
  deliveryId: string,
  now: number,
  reserve: Effect.Effect<void, "first_rejected" | "rejected" | "queue_full" | ScheduledTaskError>,
) {
  const replayKey = key(
    task.schedule.type === "webhook" ? task.schedule.dedupe?.replayKey : undefined,
    request,
  );
  if (yield* hasReplayKey(task.id, replayKey, now)) return "duplicate" as const;
  yield* reserve;
  yield* claimReplayKey(task.id, replayKey, deliveryId, now);
  return "run" as const;
});

const PendingTaskJson = Schema.fromJsonString(ScheduledTask);
export const encodePendingTask = Schema.encodeEffect(PendingTaskJson);
export const decodePendingTask = Schema.decodeUnknownEffect(PendingTaskJson);
const PendingRequestSchema = Schema.Struct({
  method: Schema.String,
  path: Schema.String,
  query: Schema.String,
  headers: Schema.Record(Schema.String, Schema.String),
  bodyText: Schema.String,
});
type PendingWebhookRequest = typeof PendingRequestSchema.Type;
const PendingRequestJson = Schema.fromJsonString(PendingRequestSchema);
const encodePendingRequest = Schema.encodeEffect(PendingRequestJson);
export const decodePendingRequest = Schema.decodeUnknownEffect(PendingRequestJson);

function encodeCollectedRequests(requests: ReadonlyArray<PendingWebhookRequest>): string {
  return JSON.stringify(requests);
}

function parseCollectedRequests(raw: string | null | undefined): PendingWebhookRequest[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    const results: PendingWebhookRequest[] = [];
    for (const item of parsed) {
      if (
        item !== null &&
        typeof item === "object" &&
        typeof (item as Record<string, unknown>).method === "string" &&
        typeof (item as Record<string, unknown>).path === "string" &&
        typeof (item as Record<string, unknown>).query === "string" &&
        typeof (item as Record<string, unknown>).bodyText === "string" &&
        typeof (item as Record<string, unknown>).headers === "object" &&
        (item as Record<string, unknown>).headers !== null
      ) {
        results.push(item as PendingWebhookRequest);
      }
    }
    return results;
  } catch {
    return [];
  }
}

function tryParseJsonBody(bodyText: string): unknown {
  try {
    return JSON.parse(bodyText) as unknown;
  } catch {
    return bodyText;
  }
}

/**
 * When `coalesceMode === "collect"` gathered multiple events in a window,
 * synthesize a single request whose JSON body is `{ collectedCount, events }`
 * while preserving the latest request's headers and query.
 */
export function materializePendingWebhookRequest(
  latest: WebhookRequest,
  collectedRequestsJson: string | null | undefined,
): WebhookRequest {
  const collected = parseCollectedRequests(collectedRequestsJson);
  if (collected.length <= 1) return latest;
  const last = collected[collected.length - 1]!;
  return {
    method: last.method,
    path: last.path,
    query: last.query,
    headers: { ...last.headers, "content-type": "application/json" },
    bodyText: JSON.stringify({
      collectedCount: collected.length,
      events: collected.map((item) => tryParseJsonBody(item.bodyText)),
    }),
  };
}

export const dedupeError = (cause: unknown) =>
  new ScheduledTaskError({ message: "Could not persist webhook dedupe state.", cause });
