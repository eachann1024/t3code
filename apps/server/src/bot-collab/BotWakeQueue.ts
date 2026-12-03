import type { MessageId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import type { BotTurnPolicy } from "../orchestration-v2/BotTurnPolicy.ts";
import type { ThreadManagementService } from "../orchestration-v2/ThreadManagementService.ts";
import type { BotCollabStore } from "./BotCollabStore.ts";

export const prepareBotWakes = (
  store: BotCollabStore["Service"],
  threads: ThreadManagementService["Service"],
): BotTurnPolicy["prepareWakes"] =>
  Effect.fn("BotWakeQueue.prepare")(function* (messages) {
    const sources = yield* store.getQueuedWakeSources(messages.map((message) => message.id));
    const byMessageId = new Map(sources.map((source) => [source.messageId, source]));
    const live = new Map<MessageId, string>();
    const newest = new Set<string>();
    const chronological = [...messages].sort((left, right) =>
      (byMessageId.get(left.id)?.createdAt ?? "").localeCompare(
        byMessageId.get(right.id)?.createdAt ?? "",
      ),
    );
    for (const message of chronological.reverse()) {
      const source = byMessageId.get(message.id);
      // Older outbox rows could mix several alerts and questions under a single key.
      if (source === undefined || source.combined) {
        const nativePrefix = "bot-msg:native-ask:";
        if (message.senderThreadId && message.id.startsWith(nativePrefix)) {
          const records = yield* threads
            .getThreadRecords(message.senderThreadId, ["runtimeRequests"], {
              runtimeRequestStatuses: ["pending"],
            })
            .pipe(Effect.orElseSucceed(() => null));
          if (
            records !== null &&
            (records.thread.deletedAt !== null ||
              !records.runtimeRequests.some(
                (request) => request.id === message.id.slice(nativePrefix.length),
              ))
          )
            continue;
        }
        const peerWake = /^bot-msg:peer-wake:([^:]+):/u.exec(message.id);
        if (peerWake?.[1] !== undefined) {
          const peer = yield* store.getPeerRequest(peerWake[1]);
          if (!peer || peer.status === "answered" || peer.status === "refused") continue;
          if (peer.itemId !== null) {
            const item = yield* store.getItem(peer.itemId);
            if (item === null || item.state === "done" || item.state === "dropped") continue;
          }
        }
        live.set(message.id, message.text);
        continue;
      }
      const [kind, subject, dispatchId] = source.dedupeKey.split(":");
      let stateKey: string | undefined;
      if (kind === "gate-wake" && subject !== undefined) {
        const gate = yield* store.getGate(subject);
        if (gate?.status !== "pending") continue;
        stateKey = `gate:${subject}`;
      } else if (kind === "ask" && subject !== undefined) {
        const question = yield* store.getQuestion(subject);
        if (question?.status !== "pending") continue;
        const task = yield* store.getTask(question.taskId);
        if (
          task?.dispatchId !== question.dispatchId ||
          task.workerThreadId !== question.workerThreadId ||
          task.status === "completed" ||
          task.status === "failed" ||
          task.status === "cancelled"
        )
          continue;
      } else if (
        source.taskId !== null &&
        (kind === "stuck" ||
          kind === "stuck-rewake" ||
          kind === "work-limit" ||
          kind === "done" ||
          kind === "fail" ||
          kind === "escalate")
      ) {
        const task = yield* store.getTask(source.taskId);
        if (
          task === null ||
          (source.senderThreadId !== null && source.senderThreadId !== task.workerThreadId) ||
          ((kind === "stuck" || kind === "stuck-rewake" || kind === "done" || kind === "fail") &&
            dispatchId !== undefined &&
            task.dispatchId !== null &&
            dispatchId !== task.dispatchId)
        )
          continue;
        if (kind === "done" && task.resultStatus !== "completed" && task.resultStatus !== "failed")
          continue;
        if (kind === "fail" && task.status !== "failed") continue;
        if (kind === "stuck" || kind === "stuck-rewake") {
          if (task.status !== "stuck") continue;
          stateKey = `stuck:${task.id}`;
        } else if (kind === "work-limit" || kind === "escalate") {
          if (
            task.status === "completed" ||
            task.status === "failed" ||
            task.status === "cancelled"
          )
            continue;
          stateKey = `${kind}:${task.id}`;
        }
      }
      if (stateKey !== undefined) {
        if (newest.has(stateKey)) continue;
        newest.add(stateKey);
      }
      live.set(message.id, message.text);
    }
    return live;
  });
