import { CommandId, MessageId, ProjectId, ThreadId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import type { BotPeerRequestRecord } from "./types.ts";
import { type BotCollabService } from "./BotCollabServiceTag.ts";
import { makeBotCollabError, type makeBotCollabContext } from "./BotCollabServiceShared.ts";
import { type makeBotWrapUp } from "./BotCollabServiceWrapUp.ts";
import { type makeBotSnapshots } from "./BotCollabServiceSnapshots.ts";
import { type makeBotRoutines } from "./BotCollabServiceRoutines.ts";

const PEER_REQUEST_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_PEER_REQUESTS_PER_HOUR = 6;
/** The lead hands out work for a living, so its limit per Bot is higher; it is still a limit. */
const MAX_LEAD_PEER_REQUESTS_PER_HOUR = 20;

export const makeBotPeers = (
  deps: {
    readonly threadManagement: ThreadManagementService.ThreadManagementService["Service"];
    readonly random: SecureRandom.SecureRandom["Service"];
  } & Pick<ReturnType<typeof makeBotCollabContext>, "nowIso" | "store" | "newId"> &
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
    random,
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
    const settled = yield* store.resolvePeerRequest({
      requestId: input.requestId,
      status: "refused",
      refusalReason: input.reason,
      now,
    });
    if (!settled) return;
    for (const line of yield* store.findTimelineByPeerRequest(settled.id)) {
      yield* store.updateTimelineRecord({
        id: line.id,
        secondaryDetail: input.reason,
        status: "refused",
        noActionNeeded: true,
        now,
      });
    }
    if (!input.tellAsker) return;
    const asker = yield* store.getBot(settled.fromBotId);
    if (!asker || asker.deletedAt !== null) return;
    yield* threadManagement
      .sendToThread({
        projectId: ProjectId.make(asker.projectId),
        commandId: CommandId.make(`bot:peer-closed:${settled.id}`),
        threadId: ThreadId.make(asker.homeThreadId),
        messageId: MessageId.make(`bot-msg:peer-closed:${settled.id}`),
        text: `[Peer Bot Request Closed]\nRequest ID: ${settled.id}\nTopic: ${settled.title}\nReason: ${input.reason}\nNo reply is coming. Decide this yourself and carry on.`,
        attachments: [],
        mode: "queue",
        createdBy: "agent",
        creationSource: "mcp",
      })
      .pipe(Effect.retry({ times: 2 }), Effect.ignoreCause({ log: true }));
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
      const replyText = input.reply.trim();
      const askerBot = yield* store.getBot(existing.fromBotId);
      // The reply reaches the asker before the request counts as answered, so a failed send can be retried.
      if (askerBot && askerBot.deletedAt === null) {
        const uuid = yield* random.uuidV4();
        yield* threadManagement
          .sendToThread({
            projectId: ProjectId.make(askerBot.projectId),
            commandId: CommandId.make(`bot:peer-reply:${existing.id}:${uuid}`),
            threadId: ThreadId.make(askerBot.homeThreadId),
            senderThreadId: ThreadId.make(callerBot.homeThreadId),
            messageId: MessageId.make(`bot-msg:peer-reply:${existing.id}:${uuid}`),
            text: `[Peer Bot Reply from ${callerBot.name}]\nRequest ID: ${existing.id}\nTopic: ${existing.title}\nReply: ${replyText}`,
            attachments: [],
            mode: "queue",
            createdBy: "agent",
            creationSource: "mcp",
          })
          .pipe(
            Effect.retry({ times: 2 }),
            Effect.mapError(() =>
              makeBotCollabError(
                "orchestration_error",
                `The reply did not reach ${askerBot.name}. Send it again.`,
              ),
            ),
          );
      }
      yield* store.resolvePeerRequest({
        requestId: existing.id,
        status: "answered",
        reply: replyText,
        now,
      });
      for (const tl of yield* store.findTimelineByPeerRequest(existing.id)) {
        yield* store.updateTimelineRecord({
          id: tl.id,
          secondaryDetail: replyText,
          status: "answered",
          noActionNeeded: true,
          now,
        });
      }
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

    // Two Bots that keep waking each other stop here instead of looping all night.
    const recent = yield* store.countPeerRequestsSince({
      fromBotId: callerBot.id,
      toBotId: targetBot.id,
      sinceIso: DateTime.formatIso(DateTime.makeUnsafe(Date.parse(now) - 60 * 60 * 1000)),
    });
    const hourlyLimit =
      callerBot.role === "lead" ? MAX_LEAD_PEER_REQUESTS_PER_HOUR : MAX_PEER_REQUESTS_PER_HOUR;
    if (recent >= hourlyLimit) {
      return yield* makeBotCollabError(
        "rate_limited",
        `You already contacted ${targetBot.name} ${recent} times in the last hour. Decide this one yourself.`,
      );
    }

    const requestId = yield* newId("botpeer");
    const title = input.title.trim();
    const body = input.body.trim();
    const callerShell = yield* threadManagement
      .getThreadShell(ThreadId.make(callerBot.homeThreadId))
      .pipe(Effect.orElseSucceed(() => null));

    if (targetBot.paused) {
      const refusalReason = `${targetBot.name} is switched off and cannot accept ${input.action === "handover" ? "handovers" : "requests"} right now.`;
      yield* store.createPeerRequest({
        id: requestId,
        kind: input.action,
        fromBotId: callerBot.id,
        toBotId: targetBot.id,
        fromThreadId: callerBot.homeThreadId,
        toThreadId: targetBot.homeThreadId,
        title,
        body,
        status: "refused",
        reply: null,
        refusalReason,
        itemId: null,
        createdAt: now,
        resolvedAt: now,
      });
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

    let handedItemId: string | null = null;
    let handedItemNumber: number | null = null;
    if (input.action === "handover") {
      const openedItem = yield* store.openItem({
        id: yield* newId("botitem"),
        botId: targetBot.id,
        title,
        origin: "handover",
        originDetail: callerBot.name,
        sourceBotId: callerBot.id,
        assigneeType: "bot",
        assigneeLabel: null,
        workerTaskId: null,
        state: "in_progress",
        waitingReason: null,
        now,
      });
      handedItemId = openedItem?.id ?? null;
      handedItemNumber = openedItem?.number ?? null;
    }

    const status = input.action === "handover" ? "accepted" : "pending";
    yield* store.createPeerRequest({
      id: requestId,
      kind: input.action,
      fromBotId: callerBot.id,
      toBotId: targetBot.id,
      fromThreadId: callerBot.homeThreadId,
      toThreadId: targetBot.homeThreadId,
      title,
      body,
      status,
      reply: null,
      refusalReason: null,
      itemId: handedItemId,
      createdAt: now,
      resolvedAt: input.action === "handover" ? now : null,
    });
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

    const uuid = yield* random.uuidV4();
    const wakeText =
      input.action === "handover"
        ? `[Peer Bot Handover from ${callerBot.name}]\nTitle: ${title}${handedItemNumber ? `\nItem on your plate: #${handedItemNumber} [${handedItemId}]` : ""}\nDetails:\n${body}\n\nThis job is now on your plate. Work it autonomously and update Item #${handedItemNumber ?? ""} with \`bot_item\` as you progress or close it.`
        : `[Peer Bot Ask from ${callerBot.name}]\nRequest ID: ${requestId}\nTitle: ${title}\nQuestion / Details:\n${body}\n\nPlease investigate and reply back using \`bot_peer\` (\`action: "reply"\`, \`requestId: "${requestId}"\`, \`reply: "..."\`). Do NOT ask the owner.`;

    const delivered = yield* threadManagement
      .sendToThread({
        projectId: ProjectId.make(targetBot.projectId),
        commandId: CommandId.make(`bot:peer-wake:${requestId}:${uuid}`),
        threadId: ThreadId.make(targetBot.homeThreadId),
        senderThreadId: ThreadId.make(callerBot.homeThreadId),
        messageId: MessageId.make(`bot-msg:peer-wake:${requestId}:${uuid}`),
        text: wakeText,
        attachments: [],
        mode: "queue",
        createdBy: "agent",
        creationSource: "mcp",
      })
      .pipe(
        Effect.retry({ times: 2 }),
        Effect.as(true),
        Effect.orElseSucceed(() => false),
      );
    // The other Bot never heard of it: say so now, and take the job back off its plate.
    if (!delivered) {
      const refusalReason = `The message did not reach ${targetBot.name}.`;
      yield* settlePeerRequest({ requestId, reason: refusalReason, tellAsker: false });
      if (handedItemId !== null) {
        yield* store.updateItem({
          itemId: handedItemId,
          state: "dropped",
          closeNote: refusalReason,
          bumpMovedAt: true,
          now,
        });
      }
      yield* publishSnapshot;
      return { requestId, status: "refused", itemId: null, refusalReason };
    }

    yield* publishSnapshot;
    return {
      requestId,
      status,
      itemId: handedItemId,
      refusalReason: null,
    };
  });

  return { closePeerRequestsWhere, closeExpiredPeerRequests, peerAction };
};
