import type { EnvironmentId } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { useState } from "react";

import { Button } from "../components/ui/button";
import { Input } from "../components/ui/input";
import type { BotAttentionItem } from "./botAttention";
import {
  dismissBotTask,
  replyBotQuestion,
  resolveBotConflictWithWorker,
  resolveBotGate,
  retryBotTask,
} from "./botCollabClient";
import { botStatusWordLabel } from "./botStatusWords";
import { readableWorkerReport } from "./botWorkerReport";
import { useBotAction } from "./useBotAction";

function NeedsYouItem(props: {
  readonly environmentId: EnvironmentId;
  readonly item: BotAttentionItem;
  readonly onOpen?: ((threadId: string) => void) | undefined;
}) {
  const gt = useGT();
  const { environmentId, item } = props;
  const { busy, run } = useBotAction();
  const [draft, setDraft] = useState("");
  const task = item.task;
  const title = task?.title ?? (item.kind === "gate" ? item.gate.title : "");
  const open =
    task?.workerThreadId && props.onOpen ? (
      <Button
        type="button"
        size="xs"
        variant="ghost-muted"
        onClick={() => props.onOpen?.(task.workerThreadId!)}
      >
        {gt("Take a look")}
      </Button>
    ) : null;

  const failedReason =
    item.kind === "failed"
      ? (readableWorkerReport(item.task.errorMessage, item.task.summary)?.[0] ?? null)
      : null;
  const heading = (() => {
    switch (item.kind) {
      case "question":
      case "gate":
        return title;
      case "failed":
        return gt("{title} hit a problem", { title });
      case "conflict":
        return gt("{title} ran into a conflict", { title });
    }
  })();
  const body = (() => {
    switch (item.kind) {
      case "question":
        return item.question.question;
      case "gate":
        return item.gate.question;
      case "failed":
        return failedReason;
      case "conflict":
        return gt("Its changes collided with something that was just changed.");
    }
  })();

  const submitDraft = () => {
    const answer = draft.trim();
    if (item.kind !== "question" || answer === "") return;
    void run(async () => {
      await replyBotQuestion(environmentId, item.question.id, answer);
      setDraft("");
    });
  };

  return (
    <section
      aria-label={botStatusWordLabel(gt, "needs_you")}
      className="flex flex-col gap-2 rounded-2xl border border-warning/35 bg-background p-3"
    >
      <div className="flex min-w-0 flex-col gap-0.5">
        <p className="m-0 truncate text-xs font-medium text-muted-foreground">{heading}</p>
        {body ? (
          <p className="m-0 text-sm leading-relaxed text-pretty break-words whitespace-pre-wrap text-foreground">
            {body}
          </p>
        ) : null}
      </div>
      <div className="flex flex-wrap items-center gap-1.5">
        {item.kind === "question" && item.question.options.length > 0
          ? item.question.options.map((option) => (
              <Button
                key={option}
                type="button"
                size="xs"
                variant="outline"
                disabled={busy}
                onClick={() =>
                  void run(() => replyBotQuestion(environmentId, item.question.id, option))
                }
              >
                {option}
              </Button>
            ))
          : null}
        {item.kind === "question" && item.question.options.length === 0 ? (
          <form
            className="flex min-w-0 flex-1 items-center gap-1.5"
            onSubmit={(event) => {
              event.preventDefault();
              submitDraft();
            }}
          >
            <Input
              size="compact"
              value={draft}
              disabled={busy}
              placeholder={gt("Reply…")}
              aria-label={gt("Reply…")}
              onChange={(event) => setDraft(event.target.value)}
            />
            <Button type="submit" size="xs" disabled={busy || draft.trim() === ""}>
              {gt("Send reply")}
            </Button>
          </form>
        ) : null}
        {item.kind === "gate" ? (
          <>
            <Button
              type="button"
              size="xs"
              disabled={busy}
              onClick={() =>
                void run(() => resolveBotGate(environmentId, item.gate.id, "approved"))
              }
            >
              {gt("Approve")}
            </Button>
            <Button
              type="button"
              size="xs"
              variant="outline"
              disabled={busy}
              onClick={() =>
                void run(() => resolveBotGate(environmentId, item.gate.id, "rejected"))
              }
            >
              {gt("Reject")}
            </Button>
          </>
        ) : null}
        {item.kind === "failed" ? (
          <>
            <Button
              type="button"
              size="xs"
              disabled={busy}
              onClick={() => void run(() => retryBotTask(environmentId, item.task.id))}
            >
              {gt("Retry")}
            </Button>
            <Button
              type="button"
              size="xs"
              variant="outline"
              disabled={busy}
              onClick={() => void run(() => dismissBotTask(environmentId, item.task.id))}
            >
              {gt("Give up")}
            </Button>
          </>
        ) : null}
        {item.kind === "conflict" ? (
          <Button
            type="button"
            size="xs"
            disabled={busy}
            onClick={() =>
              void run(() => resolveBotConflictWithWorker(environmentId, item.task.id))
            }
          >
            {gt("Let the helper fix it")}
          </Button>
        ) : null}
        {open}
      </div>
    </section>
  );
}

/** What only the owner can settle, pinned above the composer. Each card leaves once it is settled. */
export function BotNeedsYouCard(props: {
  readonly environmentId: EnvironmentId;
  readonly items: ReadonlyArray<BotAttentionItem>;
  readonly onOpenWorker?: ((threadId: string) => void) | undefined;
}) {
  const gt = useGT();
  const [expanded, setExpanded] = useState(false);
  if (props.items.length === 0) return null;
  const shown = expanded ? props.items : props.items.slice(0, 1);
  const hidden = props.items.length - shown.length;
  return (
    <div className="mb-2 flex flex-col gap-2">
      {shown.map((item) => (
        <NeedsYouItem
          key={item.id}
          environmentId={props.environmentId}
          item={item}
          onOpen={props.onOpenWorker}
        />
      ))}
      {hidden > 0 ? (
        <Button
          type="button"
          size="xs"
          variant="ghost-muted"
          className="self-center"
          onClick={() => setExpanded(true)}
        >
          {gt("{count} more waiting for you", { count: hidden })}
        </Button>
      ) : null}
    </div>
  );
}
