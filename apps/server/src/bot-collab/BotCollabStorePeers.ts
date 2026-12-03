import * as Effect from "effect/Effect";
import type { BotCollabStore } from "./BotCollabStore.ts";
import type { StoreCtx } from "./BotCollabStoreCtx.ts";
import { type RawPeerRequestRow, decodePeerRequest } from "./BotCollabStoreShared.ts";

export const makePeersOps = (
  ctx: StoreCtx,
  openItem: BotCollabStore["Service"]["openItem"],
  insertTimelineRecord: BotCollabStore["Service"]["insertTimelineRecord"],
) => {
  const { sql, bumpSnapshotIf, insertOutboxRow } = ctx;

  const createPeerRequest: BotCollabStore["Service"]["createPeerRequest"] = (input) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          const { request, rateLimit } = input;
          const [recent] = yield* sql<{ readonly total: number }>`
        SELECT count(*) AS total FROM bot_collab_peer_requests
        WHERE from_bot_id = ${request.fromBotId} AND to_bot_id = ${request.toBotId}
          AND created_at >= ${rateLimit.sinceIso}
      `;
          if ((recent?.total ?? 0) >= rateLimit.max) return null;
          const item =
            input.handoverItem === undefined ? null : yield* openItem(input.handoverItem);
          if (input.handoverItem !== undefined && item === null) return null;
          const req = { ...request, itemId: item?.id ?? null };
          yield* sql`
        INSERT INTO bot_collab_peer_requests (
          id, kind, from_bot_id, to_bot_id, from_thread_id, to_thread_id,
          title, body, status, reply, refusal_reason, item_id, created_at, resolved_at
        ) VALUES (
          ${req.id}, ${req.kind}, ${req.fromBotId}, ${req.toBotId},
          ${req.fromThreadId}, ${req.toThreadId}, ${req.title}, ${req.body},
          ${req.status}, ${req.reply}, ${req.refusalReason}, ${req.itemId},
          ${req.createdAt}, ${req.resolvedAt}
        )
      `;
          if (input.makeOutbox) yield* insertOutboxRow(input.makeOutbox(item));
          for (const record of input.makeTimeline(item)) yield* insertTimelineRecord(record);
          return { request: req, item };
        }),
      )
      .pipe(Effect.tap(bumpSnapshotIf), Effect.orDie);

  const getPeerRequest: BotCollabStore["Service"]["getPeerRequest"] = (requestId) =>
    sql<RawPeerRequestRow>`
      SELECT * FROM bot_collab_peer_requests WHERE id = ${requestId} LIMIT 1
    `.pipe(
      Effect.map((rows) => (rows[0] ? decodePeerRequest(rows[0]) : null)),
      Effect.orDie,
    );

  const listPendingPeerRequests: BotCollabStore["Service"]["listPendingPeerRequests"] = () =>
    sql<RawPeerRequestRow>`
      SELECT * FROM bot_collab_peer_requests WHERE status = 'pending' ORDER BY created_at ASC
    `.pipe(
      Effect.map((rows) => rows.map(decodePeerRequest)),
      Effect.orDie,
    );

  const resolvePeerRequest: BotCollabStore["Service"]["resolvePeerRequest"] = (input) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          const [row] = yield* sql<RawPeerRequestRow>`
        UPDATE bot_collab_peer_requests
        SET status = ${input.status}, reply = ${input.reply ?? null},
            refusal_reason = ${input.refusalReason ?? null}, resolved_at = ${input.now}
        WHERE id = ${input.requestId} AND status = 'pending'
        RETURNING *
      `;
          if (!row) return null;
          if (input.outbox) yield* insertOutboxRow(input.outbox);
          yield* sql`
        UPDATE bot_collab_timeline
        SET secondary_detail = ${input.reply ?? input.refusalReason ?? null},
            status = ${input.status}, no_action_needed = 1, updated_at = ${input.now}
        WHERE related_peer_request_id = ${input.requestId}
      `;
          return decodePeerRequest(row);
        }),
      )
      .pipe(Effect.tap(bumpSnapshotIf), Effect.orDie);

  return {
    createPeerRequest,
    getPeerRequest,
    listPendingPeerRequests,
    resolvePeerRequest,
  };
};
