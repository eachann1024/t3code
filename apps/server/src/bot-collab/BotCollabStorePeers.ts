import * as Effect from "effect/Effect";
import type { BotCollabStore } from "./BotCollabStore.ts";
import type { StoreCtx } from "./BotCollabStoreCtx.ts";
import { type RawPeerRequestRow, decodePeerRequest } from "./BotCollabStoreShared.ts";

export const makePeersOps = (ctx: StoreCtx) => {
  const { sql, bumpSnapshot, bumpVersion } = ctx;

  const createPeerRequest: BotCollabStore["Service"]["createPeerRequest"] = (req) =>
    sql`
      INSERT INTO bot_collab_peer_requests (
        id, kind, from_bot_id, to_bot_id, from_thread_id, to_thread_id,
        title, body, status, reply, refusal_reason, item_id, created_at, resolved_at
      ) VALUES (
        ${req.id}, ${req.kind}, ${req.fromBotId}, ${req.toBotId},
        ${req.fromThreadId}, ${req.toThreadId}, ${req.title}, ${req.body},
        ${req.status}, ${req.reply}, ${req.refusalReason}, ${req.itemId},
        ${req.createdAt}, ${req.resolvedAt}
      )
    `.pipe(
      Effect.tap(() => bumpSnapshot),
      Effect.as(req),
      Effect.orDie,
    );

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

  const countPeerRequestsSince: BotCollabStore["Service"]["countPeerRequestsSince"] = (input) =>
    sql<{ readonly total: number }>`
      SELECT COUNT(*) AS total FROM bot_collab_peer_requests
      WHERE from_bot_id = ${input.fromBotId} AND to_bot_id = ${input.toBotId}
        AND created_at >= ${input.sinceIso}
    `.pipe(
      Effect.map((rows) => Number(rows[0]?.total ?? 0)),
      Effect.orDie,
    );

  const resolvePeerRequest: BotCollabStore["Service"]["resolvePeerRequest"] = (input) =>
    sql<RawPeerRequestRow>`
      UPDATE bot_collab_peer_requests
      SET status = ${input.status},
          reply = COALESCE(${input.reply ?? null}, reply),
          refusal_reason = COALESCE(${input.refusalReason ?? null}, refusal_reason),
          item_id = COALESCE(${input.itemId ?? null}, item_id),
          resolved_at = ${input.now}
      WHERE id = ${input.requestId}
      RETURNING *
    `.pipe(
      Effect.map((rows) => {
        if (rows[0]) bumpVersion();
        return rows[0] ? decodePeerRequest(rows[0]) : null;
      }),
      Effect.orDie,
    );

  return {
    createPeerRequest,
    getPeerRequest,
    listPendingPeerRequests,
    countPeerRequestsSince,
    resolvePeerRequest,
  };
};
