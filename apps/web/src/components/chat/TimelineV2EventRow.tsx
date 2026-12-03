import { delegatedTaskGroupId, type OrchestrationV2TurnItem } from "@t3tools/contracts";
import { WorkLogBlock } from "./WorkLog";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { useAtomValue } from "@effect/atom-react";
import { environmentThreadDetails, environmentThreadShells } from "../../state/threads";
import {
  subagentGroupSummary,
  summarizeSubagentStatuses,
} from "@t3tools/client-runtime/state/subagent-display";
import { useGT, useMessages } from "gt-react";
import { memo, use, useState } from "react";
import { ChevronDownIcon } from "lucide-react";
import { cn } from "~/lib/utils";
import { Collapsible, CollapsibleTrigger, CollapsiblePanel } from "../ui/collapsible";
import { EnvironmentSubagentAvatar, SubagentElapsed, V2LifecycleRow } from "./V2LifecycleRow";
import { FeedbackRequestCard } from "./FeedbackRequestCard";
import { LinkRequestCard } from "./LinkRequestCard";
import { SecretRequestCard } from "./SecretRequestCard";
import { TimelineRowCtx, type TimelineRow } from "./timelineRowContext";
import { Button } from "../ui/button";
import { orchestrationEnvironment } from "../../state/orchestration";
import { useAtomCommand } from "../../state/use-atom-command";
import { subagentGroupTiming } from "./TimelineV2EventRow.logic";

export function V2EventTimelineRow({ row }: { row: Extract<TimelineRow, { kind: "event" }> }) {
  const ctx = use(TimelineRowCtx);
  const { item, visibility } = row.projectedItem;
  if (item.type === "subagent" && (row.subagents?.length ?? 1) > 1) {
    return <V2SubagentGroup key={row.id} row={row} />;
  }
  if (item.type === "secret_request") {
    return (
      <SecretRequestCard
        environmentId={ctx.activeThreadEnvironmentId}
        item={item}
        visibility={visibility}
      />
    );
  }
  if (item.type === "feedback_request") {
    return (
      <FeedbackRequestCard
        environmentId={ctx.activeThreadEnvironmentId}
        item={item}
        visibility={visibility}
      />
    );
  }
  if (item.type === "link_request") {
    return (
      <LinkRequestCard
        environmentId={ctx.activeThreadEnvironmentId}
        item={item}
        visibility={visibility}
      />
    );
  }
  return (
    <V2LifecycleRow
      environmentId={ctx.activeThreadEnvironmentId}
      item={item}
      resourceSummary={row.resourceSummary}
      runs={ctx.runs}
      onOpenThread={ctx.onOpenThread}
    />
  );
}

const V2SubagentGroup = memo(function V2SubagentGroup({
  row,
}: {
  row: Extract<TimelineRow, { kind: "event" }>;
}) {
  const ctx = use(TimelineRowCtx);
  const gt = useGT();
  const m = useMessages();
  const item = row.projectedItem.item;
  const delegatedGroupId = item.type === "subagent" ? delegatedTaskGroupId(item) : undefined;
  const isDelegatedGroup = delegatedGroupId !== undefined;
  const groupId = isDelegatedGroup
    ? `subagent-group-collapsed:${row.id}`
    : `subagent-group:${row.id}`;
  const [expanded, setExpanded] = useState(
    () => ctx.workGroupViewState.expandedEntries.has(groupId) !== isDelegatedGroup,
  );
  const members = (row.subagents ?? [row.projectedItem]).flatMap(({ item }) =>
    item.type === "subagent" ? [item] : [],
  );
  const liveAgents = useAtomValue(
    environmentThreadDetails.threadAtom(
      scopeThreadRef(ctx.activeThreadEnvironmentId, row.projectedItem.item.threadId),
    ),
    (thread) => thread?.projection.subagents,
  );
  const agents = members.map((item) => {
    const live = liveAgents?.find((agent) => agent.id === item.subagentId);
    return {
      item,
      status: live?.status ?? item.status,
      startedAt: live?.startedAt ?? item.startedAt,
      completedAt: live?.completedAt ?? item.completedAt,
      merge: live?.groupMerge,
    };
  });
  const summary = subagentGroupSummary(agents, m);
  const label =
    delegatedGroupId === undefined
      ? gt("{count, plural, one {{count} subagent} other {{count} subagents}}", {
          count: members.length,
        })
      : item.type === "subagent" && item.group?.name != null
        ? item.group.name
        : gt("Parallel tasks");
  const hasWorktrees = members.some((member) => member.group?.worktree);
  const done = agents.every(({ status }) =>
    ["completed", "failed", "interrupted", "cancelled"].includes(status),
  );
  const mergeStatus = agents.find(
    ({ merge }) =>
      merge?.status === "conflict" ||
      merge?.status === "blocked" ||
      merge?.status === "cleanup_pending",
  )?.merge;
  const merged =
    hasWorktrees &&
    agents.every(
      ({ item, merge }) =>
        !item.group?.worktree || merge?.status === "merged" || merge?.status === "skipped",
    );
  const hasMergedWorktree = agents.some(({ merge }) => merge?.status === "merged");
  const anotherMergeInProgress = agents.some(({ merge }) => merge?.status === "merging");
  const inherited = row.projectedItem.visibility === "inherited";
  const statusSummary = summarizeSubagentStatuses(
    agents.map(({ status }) => status),
    m,
  );
  const toggleExpanded = (open: boolean) => {
    ctx.onToggleWorkEntry(row.id, expanded);
    if (open !== isDelegatedGroup) ctx.workGroupViewState.expandedEntries.add(groupId);
    else ctx.workGroupViewState.expandedEntries.delete(groupId);
    setExpanded(open);
  };
  return (
    <WorkLogBlock continues={row.continuesWorkLog}>
      <Collapsible open={expanded} onOpenChange={toggleExpanded} data-subagent-group>
        {/* pr-3.25 matches the panel border, padding, and row inset so the times line up. */}
        <CollapsibleTrigger
          aria-label={label}
          aria-description={statusSummary}
          className={cn(
            "flex w-full min-w-0 items-center gap-2.5 py-2 pr-3.25 text-left transition-opacity hover:opacity-100",
            expanded || summary.active
              ? "text-foreground opacity-100"
              : "text-muted-foreground opacity-55",
          )}
        >
          <span className="flex shrink-0 items-center -space-x-1.5" aria-hidden>
            {agents.slice(0, 3).map(({ item, status }) => (
              <EnvironmentSubagentAvatar
                key={item.id}
                environmentId={ctx.activeThreadEnvironmentId}
                providerInstanceId={item.providerInstanceId}
                driver={item.driver}
                remote={item.remoteChild}
                status={agents.length === 1 ? status : undefined}
              />
            ))}
            {agents.length > 3 ? (
              <span className="relative inline-flex size-6 items-center justify-center rounded-full bg-muted text-3xs font-medium text-muted-foreground ring-2 ring-background">
                +{agents.length - 3}
              </span>
            ) : null}
          </span>
          <span className="min-w-0 flex-1">
            <span className="block text-xs font-semibold">{label}</span>
            <span
              className={cn(
                "block truncate text-3xs text-muted-foreground",
                summary.active ? "text-info" : summary.failed && "text-destructive",
              )}
            >
              {statusSummary}
            </span>
          </span>
          <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
            <SubagentElapsed agent={subagentGroupTiming(agents)} />
          </span>
          <ChevronDownIcon
            aria-hidden
            className={cn(
              "size-3.5 shrink-0 text-muted-foreground transition-transform",
              expanded && "rotate-180",
            )}
          />
        </CollapsibleTrigger>
        {/* Virtualized rows must settle before disclosure scroll anchoring resumes. */}
        <CollapsiblePanel animate={false}>
          {expanded ? (
            <div className="mt-1 mb-1 rounded-lg border border-border/60 bg-card/30 p-1">
              {members.map((item) =>
                delegatedGroupId === undefined ? (
                  <V2LifecycleRow
                    environmentId={ctx.activeThreadEnvironmentId}
                    key={item.id}
                    item={item}
                    runs={ctx.runs}
                    onOpenThread={ctx.onOpenThread}
                  />
                ) : (
                  <GroupedSubagentRow key={item.id} item={item} />
                ),
              )}
            </div>
          ) : null}
        </CollapsiblePanel>
        {delegatedGroupId !== undefined && hasWorktrees && done && !inherited ? (
          <DelegatedGroupMerge
            groupId={delegatedGroupId}
            threadId={item.threadId}
            merged={merged}
            hasMergedWorktree={hasMergedWorktree}
            mergeStatus={mergeStatus}
            anotherMergeInProgress={anotherMergeInProgress}
          />
        ) : null}
      </Collapsible>
    </WorkLogBlock>
  );
});

function GroupedSubagentRow({
  item,
}: {
  readonly item: Extract<OrchestrationV2TurnItem, { type: "subagent" }>;
}) {
  const ctx = use(TimelineRowCtx);
  const worktreeBranch = useAtomValue(
    environmentThreadShells.threadShellAtom(
      scopeThreadRef(ctx.activeThreadEnvironmentId, item.childThreadId ?? item.threadId),
    ),
    (thread) =>
      item.childThreadId === null || !item.group?.worktree ? null : (thread?.branch ?? null),
  );
  return (
    <V2LifecycleRow
      environmentId={ctx.activeThreadEnvironmentId}
      item={item}
      runs={ctx.runs}
      onOpenThread={ctx.onOpenThread}
      worktreeBranch={worktreeBranch}
    />
  );
}

function DelegatedGroupMerge({
  groupId,
  threadId,
  merged,
  hasMergedWorktree,
  mergeStatus,
  anotherMergeInProgress,
}: {
  readonly groupId: string;
  readonly threadId: OrchestrationV2TurnItem["threadId"];
  readonly merged: boolean;
  readonly hasMergedWorktree: boolean;
  readonly mergeStatus:
    | import("@t3tools/contracts").OrchestrationV2DelegatedGroupMergeState
    | undefined;
  readonly anotherMergeInProgress: boolean;
}) {
  const { activeThreadEnvironmentId: environmentId } = use(TimelineRowCtx);
  const gt = useGT();
  const mergeGroup = useAtomCommand(orchestrationEnvironment.mergeDelegatedGroup);
  const canMerge = useAtomValue(
    orchestrationEnvironment.mergeDelegatedGroup.permissionAtom(environmentId),
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const merge = async () => {
    setBusy(true);
    setError(null);
    const result = await mergeGroup({ environmentId, input: { threadId, groupId } });
    setBusy(false);
    if (result._tag === "Failure") setError(gt("Could not merge worktrees"));
    else if (result._tag === "Success" && result.value.detail !== undefined)
      setError(result.value.detail);
  };
  const outcome = merged
    ? hasMergedWorktree
      ? gt("Worktrees merged")
      : gt("No worktrees merged")
    : busy || anotherMergeInProgress
      ? gt("Merging worktrees")
      : mergeStatus?.status === "conflict"
        ? gt("Merge conflict")
        : mergeStatus?.status === "cleanup_pending"
          ? gt("Worktree cleanup pending")
          : mergeStatus?.status === "blocked"
            ? gt("Merge paused")
            : null;
  const detail = error ?? mergeStatus?.detail;
  return (
    <div className="flex min-w-0 flex-col gap-1 pb-2 pl-2.5">
      <div className="flex items-center gap-2">
        {outcome === null ? null : (
          <span className="text-xs text-muted-foreground" role="status">
            {outcome}
          </span>
        )}
        {!merged && canMerge ? (
          <Button variant="outline" size="xs" disabled={busy} onClick={() => void merge()}>
            {mergeStatus || anotherMergeInProgress ? gt("Retry merge") : gt("Merge worktrees")}
          </Button>
        ) : null}
      </div>
      {mergeStatus?.files.length ? (
        <ul className="space-y-1 text-xs text-destructive">
          {mergeStatus.files.map((file) => (
            <li className="break-all font-mono" key={file}>
              {file}
            </li>
          ))}
        </ul>
      ) : detail ? (
        <p className="wrap-anywhere whitespace-pre-wrap text-xs text-muted-foreground">{detail}</p>
      ) : null}
    </div>
  );
}
