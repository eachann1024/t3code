import type { EnvironmentId } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { ChevronRightIcon } from "lucide-react";
import { useState } from "react";

import { cn } from "~/lib/utils";
import { useEnvironmentSettings } from "../hooks/useSettings";
import { isCancelledTask } from "./botAttention";
import { BotRunCard, botRunInfoForTasks } from "./BotRunCard";
import { readableWorkerReport } from "./botWorkerReport";
import type { BotCollabSnapshot, BotTaskRecord } from "./types";

/**
 * The first screen of a helper's side view: what it concluded and what it changed, in plain words.
 * Files, the commit, the model and the usage sit one click down.
 */
export function BotWorkerSummary(props: {
  readonly environmentId: EnvironmentId;
  readonly task: BotTaskRecord;
  readonly snapshot: BotCollabSnapshot;
}) {
  const gt = useGT();
  const { task } = props;
  const { timestampFormat } = useEnvironmentSettings(props.environmentId);
  const [open, setOpen] = useState(false);

  const settled = task.status === "completed" || task.status === "failed";
  const conclusion = isCancelledTask(task)
    ? [gt("This was cancelled.")]
    : task.status === "completed"
      ? (readableWorkerReport(task.summary, task.result)?.slice(0, 1) ?? [gt("All done.")])
      : task.status === "failed"
        ? (readableWorkerReport(task.errorMessage, task.summary)?.slice(0, 1) ?? [
            gt("This one didn't go through."),
          ])
        : [gt("Working on it.")];
  const changes =
    task.status === "completed"
      ? (readableWorkerReport(task.result)?.filter((line) => line !== conclusion[0]) ?? [])
      : [];
  const fileCount = task.changedFiles.length;
  const info = botRunInfoForTasks([task.id], props.snapshot, {
    startedAt: task.createdAt,
    endedAt: settled ? (task.workerDoneSubmittedAt ?? task.updatedAt) : null,
  });

  return (
    <div className="flex shrink-0 flex-col gap-2 border-b border-border px-3 py-3 text-sm">
      <p className="m-0 leading-relaxed text-pretty break-words text-foreground">{conclusion[0]}</p>
      {changes.length > 0 ? (
        <ul className="m-0 flex list-disc flex-col gap-1 ps-4 text-muted-foreground">
          {changes.map((line) => (
            <li key={line} className="leading-relaxed text-pretty break-words">
              {line}
            </li>
          ))}
        </ul>
      ) : fileCount > 0 && task.status === "completed" ? (
        <p className="m-0 text-muted-foreground">
          {gt("{count, plural, one {{count} file changed} other {{count} files changed}}", {
            count: fileCount,
          })}
        </p>
      ) : null}
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
        className="flex w-fit cursor-pointer items-center gap-1 rounded-md text-xs text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
      >
        <ChevronRightIcon
          aria-hidden="true"
          className={cn("size-3 transition-transform", open && "rotate-90")}
        />
        {gt("Details")}
      </button>
      {open ? (
        <div className="flex flex-col gap-2 text-xs">
          {fileCount > 0 ? (
            <div>
              <p className="m-0 mb-1 text-muted-foreground">{gt("Files")}</p>
              <ul className="m-0 flex list-none flex-col gap-0.5 p-0 font-mono break-all text-foreground/90">
                {task.changedFiles.map((file) => (
                  <li key={file}>{file}</li>
                ))}
              </ul>
            </div>
          ) : null}
          {task.mergedCommitSha ? (
            <div className="flex gap-3">
              <span className="text-muted-foreground">{gt("Commit")}</span>
              <span className="font-mono text-foreground/90">
                {task.mergedCommitSha.slice(0, 10)}
              </span>
            </div>
          ) : null}
          <BotRunCard info={info} timestampFormat={timestampFormat} />
        </div>
      ) : null}
    </div>
  );
}
