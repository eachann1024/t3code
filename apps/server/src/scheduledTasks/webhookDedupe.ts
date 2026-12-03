// @effect-diagnostics-next-line nodeBuiltinImport:off -- Keys need a deterministic digest, not random bytes.
import * as NodeCrypto from "node:crypto";
import {
  PROVIDER_SEND_TURN_MAX_INPUT_CHARS,
  ScheduledTask,
  ScheduledTaskError,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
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

const hasReplayKey = Effect.fn("ScheduledTaskService.hasWebhookReplayKey")(function* (
  taskId: string,
  replayKey: string,
  now: number,
) {
  const sql = yield* SqlClient.SqlClient;
  return (
    replayKey !== "" &&
    (yield* sql`SELECT 1 FROM scheduled_task_webhook_replay_keys k
    WHERE k.task_id = ${taskId} AND k.replay_key = ${replayKey}
      AND (k.expires_at > ${now} OR EXISTS (
        SELECT 1 FROM scheduled_task_webhook_pending p WHERE p.delivery_id = k.delivery_id
      ))`).length > 0
  );
});
const claimReplayKey = Effect.fn("ScheduledTaskService.claimWebhookReplayKey")(function* (
  taskId: string,
  replayKey: string,
  deliveryId: string,
  now: number,
) {
  if (replayKey === "") return;
  const sql = yield* SqlClient.SqlClient;
  yield* sql`DELETE FROM scheduled_task_webhook_replay_keys AS k WHERE expires_at <= ${now}
    AND NOT EXISTS (SELECT 1 FROM scheduled_task_webhook_pending p WHERE p.delivery_id = k.delivery_id)`;
  yield* sql`INSERT INTO scheduled_task_webhook_replay_keys (task_id, replay_key, delivery_id, expires_at)
    VALUES (${taskId}, ${replayKey}, ${deliveryId}, ${now + 7 * 24 * 60 * 60 * 1000})`;
});

export const webhookCoalesceKey = (task: ScheduledTask, request: WebhookRequest) =>
  key(task.schedule.type === "webhook" ? task.schedule.dedupe?.coalesceKey : undefined, request);

export const acceptWebhookDedupe = Effect.fn("ScheduledTaskService.acceptWebhookDedupe")(
  function* (input: {
    readonly task: ScheduledTask;
    readonly request: WebhookRequest;
    readonly deliveryId: string;
    readonly now: number;
    readonly coalesceKey: string;
    readonly cooldownUntil: number | null;
    readonly frameId?: string;
    readonly reserve: Effect.Effect<void, "first_rejected" | "rejected">;
    readonly reserveCoalescedLog: Effect.Effect<boolean>;
    readonly checkCapacity: Effect.Effect<void, "queue_full" | ScheduledTaskError>;
    readonly replaceDeliveryRequest: (ownerId: string) => Effect.Effect<void, ScheduledTaskError>;
  }) {
    const { task, request, deliveryId, now } = input;
    const sql = yield* SqlClient.SqlClient;
    const dedupe = task.schedule.type === "webhook" ? task.schedule.dedupe : undefined;
    const replayKey = key(dedupe?.replayKey, request);
    if (yield* hasReplayKey(task.id, replayKey, now)) return "duplicate" as const;
    const cooldownDueAt =
      input.cooldownUntil !== null && input.cooldownUntil > now ? input.cooldownUntil : null;
    const coalesceKey = cooldownDueAt !== null ? "cooldown" : input.coalesceKey || deliveryId;
    const dueAt =
      cooldownDueAt ??
      now + (input.coalesceKey === "" ? 0 : (dedupe?.coalesceWindowSeconds ?? 120) * 1000);
    const [window] =
      dueAt === now
        ? []
        : yield* sql<{
            delivery_id: string;
            due_at: number;
            request_json: string;
            collected_requests_json: string | null;
          }>`
      SELECT delivery_id, due_at, request_json, collected_requests_json FROM scheduled_task_webhook_pending
      WHERE task_id = ${task.id} AND coalesce_key = ${coalesceKey} AND state = 'pending' AND due_at > ${now}`;
    const isCollectMode =
      window?.collected_requests_json != null ||
      (dueAt > now && dedupe?.coalesceMode === "collect");
    const collected = isCollectMode ? parseCollectedRequests(window?.collected_requests_json) : [];
    if (isCollectMode && window !== undefined && collected.length === 0) {
      collected.push(yield* decodePendingRequest(window.request_json));
    }
    const nextCollection = [...collected, request];
    const needsNewWindow =
      isCollectMode &&
      (nextCollection.length > (dedupe?.coalesceMaxItems ?? 20) ||
        !fitsCollection(task.prompt, request, nextCollection));
    const pending = needsNewWindow ? undefined : window;
    if (pending === undefined) {
      yield* input.checkCapacity;
      yield* input.reserve;
    }
    const [latest] = yield* sql<{ accepted_order: number | null }>`
    SELECT MAX(json_extract(request_json, '$.acceptedOrder')) AS accepted_order
    FROM scheduled_task_webhook_pending WHERE task_id = ${task.id}`;
    const requestPayload: PendingWebhookRequest = {
      method: request.method,
      path: request.path,
      query: request.query,
      headers: request.headers,
      bodyText: request.bodyText,
      acceptedOrder: (latest?.accepted_order ?? 0) + 1,
      acceptedAt: now,
      ...(input.frameId === undefined ? {} : { frameId: input.frameId }),
    };
    const requestJson = yield* encodePendingRequest(requestPayload);
    const collectedJson = isCollectMode
      ? yield* encodeCollectedRequests(
          pending === undefined ? [requestPayload] : [...collected, requestPayload],
        )
      : null;
    yield* claimReplayKey(task.id, replayKey, pending?.delivery_id ?? deliveryId, now);
    if (pending !== undefined) {
      yield* sql`UPDATE scheduled_task_webhook_pending SET request_json = ${requestJson},
      collected_requests_json = ${collectedJson},
      delivery_ids_json = json_insert(delivery_ids_json, '$[#]', ${deliveryId}) WHERE delivery_id = ${pending.delivery_id}`;
      yield* input.replaceDeliveryRequest(pending.delivery_id);
      return (yield* input.reserveCoalescedLog)
        ? ("coalesced" as const)
        : ("coalesced_unlogged" as const);
    }
    // Closed and full windows keep their payload; overflow gets another durable slot.
    yield* sql`UPDATE scheduled_task_webhook_pending SET state = 'dispatching'
    WHERE task_id = ${task.id} AND coalesce_key = ${coalesceKey} AND state = 'pending'`;
    yield* sql`INSERT INTO scheduled_task_webhook_pending (delivery_id, task_id, coalesce_key, due_at, task_json, request_json, delivery_ids_json, collected_requests_json)
    VALUES (${deliveryId}, ${task.id}, ${coalesceKey}, ${window?.due_at ?? dueAt}, ${yield* encodePendingTask(task)}, ${requestJson}, json_array(${deliveryId}), ${collectedJson})`;
    return dueAt === now ? ("ready" as const) : ("pending" as const);
  },
);

export const foldWebhookCooldown = Effect.fn("ScheduledTaskService.foldWebhookCooldown")(function* (
  task: ScheduledTask,
  dueAt: number,
) {
  const sql = yield* SqlClient.SqlClient;
  const dedupe = task.schedule.type === "webhook" ? task.schedule.dedupe : undefined;
  const maxItems = dedupe?.coalesceMaxItems ?? 20;
  const rows = yield* sql<{
    delivery_id: string;
    request_json: string;
    collected_requests_json: string | null;
  }>`SELECT delivery_id, request_json, collected_requests_json FROM scheduled_task_webhook_pending
    WHERE task_id = ${task.id} AND state IN ('pending', 'dispatching') AND due_at <= ${dueAt}
    ORDER BY due_at, rowid`;
  const [owner, ...followers] = rows;
  if (owner === undefined || followers.length === 0) return;
  const isCollect =
    dedupe?.coalesceMode === "collect" || rows.some((row) => row.collected_requests_json !== null);
  const mergedIds: string[] = [];
  const requests: PendingWebhookRequest[] = [];
  let latest: PendingWebhookRequest | undefined;
  for (const row of rows) {
    const decoded = yield* decodePendingRequest(row.request_json).pipe(Effect.option);
    if (Option.isNone(decoded)) break;
    const request = decoded.value;
    const newest =
      latest === undefined || (request.acceptedOrder ?? 0) >= (latest.acceptedOrder ?? 0)
        ? request
        : latest;
    if (isCollect) {
      const batch = parseCollectedRequests(row.collected_requests_json);
      if (batch.length === 0) batch.push(request);
      const collection = [...requests, ...batch];
      if (collection.length > maxItems || !fitsCollection(task.prompt, newest, collection)) break;
      requests.push(...batch);
    }
    latest = newest;
    if (row !== owner) mergedIds.push(row.delivery_id);
  }
  if (latest === undefined || mergedIds.length === 0) return;
  const requestJson = yield* encodePendingRequest(latest);
  const collectedJson = isCollect
    ? yield* encodeCollectedRequests(
        requests.sort((a, b) => (a.acceptedOrder ?? 0) - (b.acceptedOrder ?? 0)),
      )
    : null;
  // Keep the oldest delivery's identity, including all members' claims until it finishes.
  const memberIds = sql.in([owner.delivery_id, ...mergedIds]);
  yield* sql`UPDATE scheduled_task_webhook_pending SET coalesce_key = ${`cooldown:${owner.delivery_id}`},
    request_json = ${requestJson}, collected_requests_json = ${collectedJson},
    delivery_ids_json = (SELECT json_group_array(member.value) FROM scheduled_task_webhook_pending AS p, json_each(p.delivery_ids_json) AS member
      WHERE p.delivery_id IN ${memberIds}) WHERE delivery_id = ${owner.delivery_id}`;
  yield* sql`UPDATE scheduled_task_webhook_replay_keys SET delivery_id = ${owner.delivery_id}
    WHERE delivery_id IN ${sql.in(mergedIds)}`;
  yield* sql`UPDATE scheduled_task_webhook_deliveries SET outcome = 'coalesced'
    WHERE delivery_id IN ${sql.in(mergedIds)} AND outcome = 'accepted'`;
  yield* sql`DELETE FROM scheduled_task_webhook_pending WHERE delivery_id IN ${sql.in(mergedIds)}`;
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
  acceptedOrder: Schema.optionalKey(Schema.Int),
  acceptedAt: Schema.optionalKey(Schema.Int),
  frameId: Schema.optionalKey(Schema.String),
});
type PendingWebhookRequest = typeof PendingRequestSchema.Type;
const PendingRequestJson = Schema.fromJsonString(PendingRequestSchema);
const encodePendingRequest = Schema.encodeEffect(PendingRequestJson);
export const decodePendingRequest = Schema.decodeUnknownEffect(PendingRequestJson);
const CollectedRequestsJson = Schema.fromJsonString(Schema.Array(PendingRequestSchema));
const encodeCollectedRequests = Schema.encodeEffect(CollectedRequestsJson);
const decodeCollectedRequests = Schema.decodeUnknownOption(CollectedRequestsJson);

function parseCollectedRequests(raw: string | null | undefined): PendingWebhookRequest[] {
  return raw == null ? [] : [...Option.getOrElse(decodeCollectedRequests(raw), () => [])];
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
  return withCollectedBodies(latest, parseCollectedRequests(collectedRequestsJson));
}

function fitsCollection(
  prompt: string,
  latest: WebhookRequest,
  requests: ReadonlyArray<WebhookRequest>,
): boolean {
  if (requests.length <= 1) return true;
  return (
    renderWebhookPrompt(prompt, withCollectedBodies(latest, requests), "000000000000").prompt.trim()
      .length <= PROVIDER_SEND_TURN_MAX_INPUT_CHARS
  );
}

function withCollectedBodies(
  latest: WebhookRequest,
  collected: ReadonlyArray<WebhookRequest>,
): WebhookRequest {
  if (collected.length <= 1) return latest;
  return {
    method: latest.method,
    path: latest.path,
    query: latest.query,
    headers: { ...latest.headers, "content-type": "application/json" },
    bodyText: JSON.stringify({
      collectedCount: collected.length,
      events: collected.map((item) => tryParseJsonBody(item.bodyText)),
    }),
  };
}

export const dedupeError = (cause: unknown) =>
  new ScheduledTaskError({ message: "Could not persist webhook dedupe state.", cause });
