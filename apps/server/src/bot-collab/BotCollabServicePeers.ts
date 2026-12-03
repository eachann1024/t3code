import { ThreadId } from "@t3tools/contracts";
import * as BotVault from "./BotVault.ts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import type { BotPeerRequestRecord } from "./types.ts";
import { type BotCollabService } from "./BotCollabServiceTag.ts";
import { makeBotCollabError, type makeBotCollabContext } from "./BotCollabServiceShared.ts";
import { type makeBotWrapUp } from "./BotCollabServiceWrapUp.ts";
import { type makeBotSnapshots } from "./BotCollabServiceSnapshots.ts";
import { type makeBotRoutines } from "./BotCollabServiceRoutines.ts";
import { type makeBotOutbox } from "./BotCollabServiceOutbox.ts";

const PEER_REQUEST_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_PEER_REQUESTS_PER_HOUR = 6;
/** The lead hands out work for a living, so its limit per Bot is higher; it is still a limit. */
const MAX_LEAD_PEER_REQUESTS_PER_HOUR = 20;

export const makeBotPeers = (
  deps: {
    readonly threadManagement: ThreadManagementService.ThreadManagementService["Service"];
  } & Pick<ReturnType<typeof makeBotCollabContext>, "nowIso" | "store" | "newId"> &
    Pick<ReturnType<typeof makeBotOutbox>, "makeOutboxInput" | "flushOutbox"> &
    Pick<ReturnType<typeof makeBotWrapUp>, "maybeRunPendingWrapUp"> &
    Pick<ReturnType<typeof makeBotSnapshots>, "publishSnapshot"> &
    Pick<ReturnType<typeof makeBotRoutines>, "wakePatrol">,
) => {
  const {
    nowIso,
    store,
    threadManagement,
    maybeRunPendingWrapUp,
    publishSnapshot,
    makeOutboxInput,
    flushOutbox,
    newId,
    wakePatrol,
  } = deps;

  /** Closes a request nobody will answer, on both conversations, and tells the asker to carry on. */
  const settlePeerRequest = Effect.fn("BotCollabService.settlePeerRequest")(function* (input: {
    readonly requestId: string;
    readonly reason: string;
    readonly tellAsker: boolean;
  }) {
    const now = yield* nowIso;
    const existing = yield* store.getPeerRequest(input.requestId);
    if (existing?.status !== "pending") return;
    const asker = input.tellAsker ? yield* store.getBot(existing.fromBotId) : null;
    const outbox =
      asker && asker.deletedAt === null
        ? yield* makeOutboxInput({
            dedupeKey: `peer-closed:${existing.id}`,
            kind: "coordinator_wake",
            runId: "",
            projectId: asker.projectId,
            targetThreadId: asker.homeThreadId,
            text: `[Peer Bot Request Closed]\nRequest ID: ${existing.id}\nTopic: ${existing.title}\nReason: ${input.reason}\nNo reply is coming. Decide this yourself and carry on.`,
            mode: "queue",
            createdAt: now,
          })
        : undefined;
    yield* store.resolvePeerRequest({
      requestId: input.requestId,
      status: "refused",
      refusalReason: input.reason,
      outbox,
      now,
    });
  });

  const closePeerRequestsWhere = Effect.fn("BotCollabService.closePeerRequestsWhere")(function* (
    matches: (request: BotPeerRequestRecord) => boolean,
    reason: string,
  ) {
    const pending = (yield* store.listPendingPeerRequests()).filter(matches);
    for (const request of pending) {
      yield* settlePeerRequest({ requestId: request.id, reason, tellAsker: true });
      yield* maybeRunPendingWrapUp(request.fromBotId);
      yield* maybeRunPendingWrapUp(request.toBotId);
    }
    if (pending.length > 0) yield* publishSnapshot;
  });

  const closeExpiredPeerRequests = Effect.gen(function* () {
    const cutoff = Date.parse(yield* nowIso) - PEER_REQUEST_TTL_MS;
    yield* closePeerRequestsWhere(
      (request) => Date.parse(request.createdAt) < cutoff,
      "No reply came within a day.",
    );
  });

  const peerAction: BotCollabService["Service"]["peerAction"] = Effect.fn(
    "BotCollabService.peerAction",
  )(function* (input) {
    const callerBot = yield* store.getBotByHomeThread(input.callerThreadId);
    if (!callerBot || callerBot.deletedAt !== null) {
      return yield* makeBotCollabError("unauthorized", "Only a Bot may contact another Bot.");
    }
    const now = yield* nowIso;
    const redact = yield* Effect.promise(() => BotVault.secretRedactor());
    yield* closeExpiredPeerRequests.pipe(Effect.ignoreCause({ log: true }));

    if (input.action === "reply") {
      if (!input.requestId || !input.reply?.trim()) {
        return yield* makeBotCollabError(
          "invalid_request",
          '`requestId` and `reply` are required for `action: "reply"`.',
        );
      }
      const existing = yield* store.getPeerRequest(input.requestId);
      if (!existing) {
        return yield* makeBotCollabError(
          "request_not_found",
          `Peer request ${input.requestId} was not found.`,
        );
      }
      if (existing.toBotId !== callerBot.id) {
        return yield* makeBotCollabError(
          "unauthorized",
          `Only ${existing.toBotId} may reply to this peer request.`,
        );
      }
      if (existing.status !== "pending") {
        return yield* makeBotCollabError(
          "already_answered",
          `Peer request ${existing.id} was already settled (${existing.status}).`,
        );
      }
      const replyText = redact(input.reply.trim());
      const askerBot = yield* store.getBot(existing.fromBotId);
      const outbox =
        askerBot && askerBot.deletedAt === null
          ? yield* makeOutboxInput({
              dedupeKey: `peer-reply:${existing.id}`,
              kind: "coordinator_wake",
              runId: "",
              projectId: askerBot.projectId,
              targetThreadId: askerBot.homeThreadId,
              senderThreadId: callerBot.homeThreadId,
              text: redact(
                `[Peer Bot Reply from ${callerBot.name}]\nRequest ID: ${existing.id}\nTopic: ${existing.title}\nReply: ${replyText}`,
              ),
              mode: "queue",
              createdAt: now,
            })
          : undefined;
      const settled = yield* store.resolvePeerRequest({
        requestId: existing.id,
        status: "answered",
        reply: replyText,
        outbox,
        now,
      });
      if (!settled) {
        return yield* makeBotCollabError(
          "already_answered",
          "This peer request was already settled.",
        );
      }
      yield* flushOutbox;
      yield* publishSnapshot;
      yield* maybeRunPendingWrapUp(callerBot.id);
      if (askerBot) yield* maybeRunPendingWrapUp(askerBot.id);
      return {
        requestId: existing.id,
        status: "answered",
        itemId: existing.itemId,
        refusalReason: null,
      };
    }

    // `ask` or `handover`
    if (!input.targetBotId || !input.title?.trim() || !input.body?.trim()) {
      return yield* makeBotCollabError(
        "invalid_request",
        "`targetBotId`, `title`, and `body` are required.",
      );
    }
    if (input.targetBotId === callerBot.id) {
      return yield* makeBotCollabError("invalid_request", "A Bot cannot message itself.");
    }
    const targetBot = yield* store.getBot(input.targetBotId);
    if (!targetBot || targetBot.deletedAt !== null) {
      return yield* makeBotCollabError(
        "bot_not_found",
        `Peer Bot ${input.targetBotId} was not found.`,
      );
    }

    const requestId = yield* newId("botpeer");
    const title = redact(input.title.trim());
    const body = redact(input.body.trim());
    const rateLimit = {
      sinceIso: DateTime.formatIso(DateTime.makeUnsafe(Date.parse(now) - 60 * 60 * 1000)),
      max: callerBot.role === "lead" ? MAX_LEAD_PEER_REQUESTS_PER_HOUR : MAX_PEER_REQUESTS_PER_HOUR,
    };
    const rateLimited = () =>
      makeBotCollabError(
        "rate_limited",
        "You have reached the hourly limit for contacting this Bot.",
      );
    const request = {
      id: requestId,
      kind: input.action,
      fromBotId: callerBot.id,
      toBotId: targetBot.id,
      fromThreadId: callerBot.homeThreadId,
      toThreadId: targetBot.homeThreadId,
      title,
      body,
      reply: null,
      itemId: null,
      createdAt: now,
    };
    const callerShell = yield* threadManagement
      .getThreadShell(ThreadId.make(callerBot.homeThreadId))
      .pipe(Effect.orElseSucceed(() => null));

    if (targetBot.paused) {
      const refusalReason = `${targetBot.name} is switched off and cannot accept ${input.action === "handover" ? "handovers" : "requests"} right now.`;
      const recorded = yield* store.createPeerRequest({
        request: { ...request, status: "refused", refusalReason, resolvedAt: now },
        rateLimit,
      });
      if (!recorded) return yield* rateLimited();
      yield* store.insertTimelineRecord({
        id: yield* newId("bottl"),
        botId: callerBot.id,
        threadId: callerBot.homeThreadId,
        kind: "peer_request",
        anchorRunId: callerShell?.activeRunId ?? null,
        anchorMessageId: null,
        title: `${targetBot.name} refused ${input.action === "handover" ? "handover" : "request"}`,
        detail: title,
        secondaryDetail: refusalReason,
        status: "refused",
        noActionNeeded: true,
        relatedTaskId: null,
        relatedPeerBotId: targetBot.id,
        relatedPeerRequestId: requestId,
        relatedBatchId: null,
        lookedAt: null,
        found: null,
        createdAt: now,
        updatedAt: now,
      });
      yield* publishSnapshot;
      return {
        requestId,
        status: "refused",
        itemId: null,
        refusalReason,
      };
    }

    const handover = input.action === "handover";
    const status = handover ? "accepted" : "pending";
    const outbox = yield* makeOutboxInput({
      dedupeKey: `peer-wake:${requestId}`,
      kind: "coordinator_wake",
      runId: "",
      projectId: targetBot.projectId,
      targetThreadId: targetBot.homeThreadId,
      senderThreadId: callerBot.homeThreadId,
      text: "",
      mode: "queue",
      createdAt: now,
    });
    const created = yield* store.createPeerRequest({
      request: { ...request, status, refusalReason: null, resolvedAt: handover ? now : null },
      rateLimit,
      ...(handover
        ? {
            handoverItem: {
              id: yield* newId("botitem"),
              botId: targetBot.id,
              title,
              origin: "handover",
              originDetail: redact(callerBot.name),
              sourceBotId: callerBot.id,
              assigneeType: "bot",
              assigneeLabel: null,
              workerTaskId: null,
              state: "in_progress",
              waitingReason: null,
              now,
            },
          }
        : {}),
      makeOutbox: (item) => ({
        ...outbox,
        text: redact(
          item
            ? `[Peer Bot Handover from ${callerBot.name}]\nTitle: ${title}\nItem on your plate: #${item.number} [${item.id}]\nDetails:\n${body}\n\nWork this Item and update it with bot_item.`
            : `[Peer Bot Ask from ${callerBot.name}]\nRequest ID: ${requestId}\nTitle: ${title}\nQuestion / Details:\n${body}\n\nInvestigate and reply with bot_peer using this requestId.`,
        ),
      }),
    });
    if (!created) return yield* rateLimited();
    const handedItemId = created.item?.id ?? null;
    const handedItemNumber = created.item?.number ?? null;
    yield* wakePatrol(targetBot.id).pipe(Effect.ignoreCause({ log: true }));

    const targetShell = yield* threadManagement
      .getThreadShell(ThreadId.make(targetBot.homeThreadId))
      .pipe(Effect.orElseSucceed(() => null));

    yield* store.insertTimelineRecord({
      id: yield* newId("bottl"),
      botId: callerBot.id,
      threadId: callerBot.homeThreadId,
      kind: "peer_request",
      anchorRunId: callerShell?.activeRunId ?? null,
      anchorMessageId: null,
      title:
        input.action === "handover"
          ? `Handed over to ${targetBot.name}`
          : `Asked ${targetBot.name}`,
      detail: title,
      secondaryDetail: null,
      status,
      noActionNeeded: true,
      relatedTaskId: null,
      relatedPeerBotId: targetBot.id,
      relatedPeerRequestId: requestId,
      relatedBatchId: null,
      lookedAt: null,
      found: null,
      createdAt: now,
      updatedAt: now,
    });

    yield* store.insertTimelineRecord({
      id: yield* newId("bottl"),
      botId: targetBot.id,
      threadId: targetBot.homeThreadId,
      kind: "peer_request",
      anchorRunId: targetShell?.activeRunId ?? null,
      anchorMessageId: null,
      title:
        input.action === "handover"
          ? `Handover from ${callerBot.name}${handedItemNumber ? ` (#${handedItemNumber})` : ""}`
          : `Request from ${callerBot.name}`,
      detail: title,
      secondaryDetail: null,
      status,
      noActionNeeded: true,
      relatedTaskId: null,
      relatedPeerBotId: callerBot.id,
      relatedPeerRequestId: requestId,
      relatedBatchId: null,
      lookedAt: null,
      found: null,
      createdAt: now,
      updatedAt: now,
    });

    yield* flushOutbox;
    yield* publishSnapshot;
    const current = yield* store.getPeerRequest(requestId);
    return {
      requestId,
      status: current?.status ?? status,
      itemId: current?.status === "refused" ? null : handedItemId,
      refusalReason: current?.refusalReason ?? null,
    };
  });

  return { closePeerRequestsWhere, closeExpiredPeerRequests, peerAction };
};
