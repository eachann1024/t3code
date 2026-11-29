import type { EnvironmentId } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { AlertCircleIcon, CheckIcon, RefreshCwIcon } from "lucide-react";
import { useEffect, useState } from "react";

import { Button } from "../components/ui/button";
import { isCancelledTask } from "./botAttention";
import {
  readBotInstallStatus,
  resolveBotConflictWithWorker,
  restartBotToApply,
  retryBotTask,
  useBotCollabState,
  type BotInstallStatus,
} from "./botCollabClient";
import type { BotNotice } from "./botNotice";
import { botStatusWordLabel } from "./botStatusWords";
import { useBotAction } from "./useBotAction";

/** Whether a build is waiting, re-read when the Bot's workers change so the count stays true. */
function useBotInstallStatus(environmentId: EnvironmentId, enabled: boolean) {
  const { snapshot } = useBotCollabState(environmentId);
  const version = snapshot.version ?? 0;
  const [status, setStatus] = useState<BotInstallStatus | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reads the installer's state from the server
  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    readBotInstallStatus(environmentId, version).then(
      (next) => {
        if (!cancelled) setStatus(next);
      },
      () => {},
    );
    return () => {
      cancelled = true;
    };
  }, [environmentId, enabled, version]);
  return status;
}

/**
 * A system record in the Bot's chat as one line and, when there is something to do about it, one
 * button. The buttons call the server directly and never wake the Bot.
 */
export function BotNoticeRow(props: {
  readonly environmentId: EnvironmentId;
  readonly notice: BotNotice;
  /** Only the newest "installed" line offers the restart. */
  readonly latestInstall: boolean;
  readonly onOpenWorker?: ((threadId: string) => void) | undefined;
}) {
  const gt = useGT();
  const { environmentId, notice } = props;
  const { snapshot } = useBotCollabState(environmentId);
  const { busy, run } = useBotAction();
  const task =
    notice.kind === "installed" || notice.taskId === null
      ? null
      : (snapshot.tasks.find((candidate) => candidate.id === notice.taskId) ?? null);
  const title = task?.title ?? (notice.kind === "installed" ? "" : notice.title);
  const isInstall = notice.kind === "installed" || (notice.kind === "recorded" && notice.installed);
  const installStatus = useBotInstallStatus(environmentId, isInstall && props.latestInstall);

  const line = (() => {
    switch (notice.kind) {
      case "recorded":
        return { problem: notice.failed, text: notice.title };
      case "done":
        return { problem: false, text: `${botStatusWordLabel(gt, "done")}: ${title}` };
      case "problem":
        return { problem: true, text: `${botStatusWordLabel(gt, "problem")}: ${title}` };
      case "conflict":
        return { problem: true, text: gt("Merge conflict: {title}", { title }) };
      case "installed":
        return notice.checksFailed
          ? { problem: true, text: gt("Hit a problem: the checks did not pass") }
          : notice.installFailed
            ? { problem: true, text: gt("Hit a problem: the new version did not install") }
            : { problem: false, text: gt("The new version is installed") };
    }
  })();

  const open = task?.workerThreadId ?? null;
  const openButton = (label: string) =>
    open && props.onOpenWorker ? (
      <Button type="button" size="xs" variant="outline" onClick={() => props.onOpenWorker?.(open)}>
        {label}
      </Button>
    ) : null;
  const retryButton =
    task && task.status === "failed" && !isCancelledTask(task) ? (
      <Button
        type="button"
        size="xs"
        variant="outline"
        disabled={busy}
        onClick={() => void run(() => retryBotTask(environmentId, task.id))}
      >
        {gt("Retry")}
      </Button>
    ) : null;
  const restartButton = (() => {
    if (!props.latestInstall || !installStatus?.staged) return null;
    const stillWorking = installStatus.activeWorkers;
    return (
      <>
        {stillWorking > 0 ? (
          <span className="shrink-0 text-muted-foreground">
            {gt("{count} still working", { count: stillWorking })}
          </span>
        ) : null}
        <Button
          type="button"
          size="xs"
          variant="outline"
          disabled={busy || stillWorking > 0}
          onClick={() => void run(() => restartBotToApply(environmentId))}
        >
          {gt("Restart to apply")}
        </Button>
      </>
    );
  })();

  const action = (() => {
    switch (notice.kind) {
      case "done":
        return openButton(gt("See result"));
      case "problem":
        return retryButton;
      case "conflict":
        return task?.status === "stuck" && task.mergeState === "conflict" ? (
          <Button
            type="button"
            size="xs"
            variant="outline"
            disabled={busy}
            onClick={() => void run(() => resolveBotConflictWithWorker(environmentId, task.id))}
          >
            {gt("Let the helper fix it")}
          </Button>
        ) : null;
      case "installed":
        return notice.checksFailed || notice.installFailed ? null : restartButton;
      case "recorded":
        if (notice.installed) return restartButton;
        return notice.failed ? (retryButton ?? openButton(gt("See progress"))) : null;
    }
  })();

  const Icon = line.problem ? AlertCircleIcon : isInstall ? RefreshCwIcon : CheckIcon;
  return (
    <div
      role="status"
      className="flex min-h-8 max-w-full items-center gap-2 rounded-xl bg-muted/50 px-3 py-1 text-xs"
    >
      <Icon
        aria-hidden="true"
        className={
          line.problem ? "size-3.5 shrink-0 text-destructive" : "size-3.5 shrink-0 text-success"
        }
      />
      <span className="min-w-0 flex-1 truncate text-foreground" title={line.text}>
        {line.text}
      </span>
      {action}
    </div>
  );
}
