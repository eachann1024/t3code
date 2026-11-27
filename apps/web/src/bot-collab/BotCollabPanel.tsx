import type { EnvironmentId } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { msg, T, useGT, useMessages, Var } from "gt-react";
import {
  BotIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  ExternalLinkIcon,
  GitBranchIcon,
  MessageSquareMoreIcon,
  PlusIcon,
  RefreshCwIcon,
  ShieldAlertIcon,
  Trash2Icon,
  XIcon,
} from "lucide-react";
import { useState } from "react";

import { Badge } from "../components/ui/badge";
import { Button } from "../components/ui/button";
import {
  Dialog,
  DialogDescription,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../components/ui/dialog";
import { Input } from "../components/ui/input";
import { SharedTooltipTrigger } from "../components/ui/shared-tooltip";
import { SidebarMenuButton, SidebarMenuItem, useSidebar } from "../components/ui/sidebar";
import { toastManager } from "../components/ui/toast";
import { useThreadShells } from "../state/entities";
import { useEnvironments, usePrimaryEnvironmentId } from "../state/environments";
import {
  cancelBotTask,
  cleanupBotTask,
  dispatchBotTask,
  refreshBotSnapshot,
  replyBotQuestion,
  resolveBotGate,
  useBotCollabState,
} from "./botCollabClient";
import type {
  BotGateRecord,
  BotQuestionRecord,
  BotRunRecord,
  BotTaskRecord,
  BotTaskStatus,
} from "./types";

const STATUS_META = {
  queued: { label: msg("排队"), variant: "secondary" },
  running: { label: msg("干活"), variant: "info" },
  waiting_reply: { label: msg("等回复"), variant: "warning" },
  waiting_gate: { label: msg("等关卡"), variant: "warning" },
  stuck: { label: msg("卡住"), variant: "destructive" },
  completed: { label: msg("完成"), variant: "success" },
  failed: { label: msg("失败"), variant: "error" },
} as const;

function shortThreadId(id: string | null): string {
  if (!id) return "";
  return id.length > 12 ? `${id.slice(0, 8)}...` : id;
}

function TaskCard({
  task,
  pendingQuestions,
  gate,
  environmentId,
  onOpenThread,
}: {
  readonly task: BotTaskRecord;
  readonly pendingQuestions: ReadonlyArray<BotQuestionRecord>;
  readonly gate: BotGateRecord | undefined;
  readonly environmentId: EnvironmentId | null;
  readonly onOpenThread: (threadId: string) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const [replyDrafts, setReplyDrafts] = useState<Record<string, string>>({});
  const [busyId, setBusyId] = useState<string | null>(null);
  const statusMeta = STATUS_META[task.status];

  const handleReply = async (questionId: string) => {
    const answer = (replyDrafts[questionId] ?? "").trim();
    if (!answer) return;
    setBusyId(questionId);
    try {
      await replyBotQuestion(environmentId, questionId, answer);
      setReplyDrafts((prev) => ({ ...prev, [questionId]: "" }));
    } catch (error) {
      toastManager.add({
        type: "error",
        title: gt("回复提问失败"),
        description: error instanceof Error ? error.message : String(error),
      });
    } finally {
      setBusyId(null);
    }
  };

  const handleCancel = async () => {
    setBusyId(task.id);
    try {
      await cancelBotTask(environmentId, task.id);
    } catch (error) {
      toastManager.add({
        type: "error",
        title: gt("取消任务失败"),
        description: error instanceof Error ? error.message : String(error),
      });
    } finally {
      setBusyId(null);
    }
  };

  const handleCleanupWorktree = async () => {
    setBusyId(`cleanup:${task.id}`);
    try {
      const res = await cleanupBotTask(environmentId, task.id);
      if (res.cleaned) {
        toastManager.add({
          type: "success",
          title: gt("已回收 Worktree"),
          description: res.reason ?? task.worktreePath ?? undefined,
        });
      } else {
        toastManager.add({
          type: "warning",
          title: gt("Worktree 已保留"),
          description: res.reason ?? gt("存在未提交改动，已安全保留。"),
        });
      }
    } catch (error) {
      toastManager.add({
        type: "error",
        title: gt("回收 Worktree 失败"),
        description: error instanceof Error ? error.message : String(error),
      });
    } finally {
      setBusyId(null);
    }
  };

  const isTerminalWithWorktree =
    (task.status === "completed" || task.status === "failed") &&
    task.worktreePath !== null &&
    task.worktreeCleanedAt === null;

  return (
    <div className="rounded-lg border border-border bg-card/70 p-3 text-xs space-y-2">
      <div className="flex flex-wrap items-center gap-2">
        <Badge variant={statusMeta.variant} size="sm">
          {m(statusMeta.label)}
        </Badge>
        <span className="font-medium text-sm text-foreground">{task.title}</span>
        <span className="text-muted-foreground font-mono text-2xs">{task.id}</span>
        <div className="ms-auto flex items-center gap-1.5">
          {task.workerThreadId && environmentId ? (
            <Button size="xs" variant="ghost" onClick={() => onOpenThread(task.workerThreadId!)}>
              <ExternalLinkIcon className="size-3" />
              <T>打开线程</T>
            </Button>
          ) : null}
          {isTerminalWithWorktree ? (
            <Button
              size="xs"
              variant="ghost"
              disabled={busyId === `cleanup:${task.id}`}
              onClick={() => void handleCleanupWorktree()}
            >
              <Trash2Icon className="size-3" />
              <T>回收 Worktree</T>
            </Button>
          ) : task.worktreeCleanedAt ? (
            <Badge variant="outline" size="sm">
              <T>Worktree 已回收</T>
            </Badge>
          ) : null}
          {task.status === "queued" ||
          task.status === "running" ||
          task.status === "waiting_reply" ||
          task.status === "waiting_gate" ||
          task.status === "stuck" ? (
            <Button
              size="xs"
              variant="ghost"
              disabled={busyId === task.id}
              onClick={() => void handleCancel()}
            >
              <T>取消</T>
            </Button>
          ) : null}
        </div>
      </div>

      <p className="text-muted-foreground whitespace-pre-wrap break-words line-clamp-3">
        {task.spec}
      </p>

      <div className="flex flex-wrap items-center gap-2 text-2xs text-muted-foreground">
        {task.providerInstanceId || task.model ? (
          <Badge variant="outline" size="sm">
            {[task.providerInstanceId, task.model].filter(Boolean).join(" / ")}
          </Badge>
        ) : null}
        {task.branch ? (
          <span className="inline-flex items-center gap-1 font-mono">
            <GitBranchIcon className="size-3" />
            {task.branch}
          </span>
        ) : null}
        {task.worktreePath ? (
          <span className="truncate max-w-64 font-mono">{task.worktreePath}</span>
        ) : null}
        {task.dependsOn.length > 0 ? (
          <span>
            {gt("依赖")}: {task.dependsOn.join(", ")}
          </span>
        ) : null}
        {gate ? (
          <span>
            {gt("关卡")}: {gate.title} (
            {gate.status === "pending"
              ? gt("待审批")
              : gate.status === "approved"
                ? gt("已批准")
                : gt("已驳回")}
            )
          </span>
        ) : null}
      </div>

      {pendingQuestions.map((q) => (
        <div
          key={q.id}
          className="rounded-md border border-warning/40 bg-warning/8 p-2.5 space-y-2"
        >
          <div className="flex items-center gap-1.5 font-medium text-foreground">
            <MessageSquareMoreIcon className="size-3.5 text-warning-foreground" />
            <span>
              <T>工人提问</T>
            </span>
            <span className="font-mono text-2xs text-muted-foreground">{q.id}</span>
          </div>
          <p className="text-foreground whitespace-pre-wrap">{q.question}</p>
          {q.options.length > 0 ? (
            <div className="flex flex-wrap gap-1.5">
              {q.options.map((opt) => (
                <Button
                  key={opt}
                  size="xs"
                  variant="outline"
                  onClick={() => setReplyDrafts((prev) => ({ ...prev, [q.id]: opt }))}
                >
                  {opt}
                </Button>
              ))}
            </div>
          ) : null}
          <div className="flex items-center gap-2">
            <Input
              size="compact"
              placeholder={gt("输入回复内容，工人将自动唤醒继续...")}
              value={replyDrafts[q.id] ?? ""}
              onChange={(event) =>
                setReplyDrafts((prev) => ({ ...prev, [q.id]: event.target.value }))
              }
              onKeyDown={(event) => {
                if (event.key === "Enter" && !event.shiftKey) {
                  event.preventDefault();
                  void handleReply(q.id);
                }
              }}
            />
            <Button
              size="xs"
              disabled={busyId === q.id || !(replyDrafts[q.id] ?? "").trim()}
              onClick={() => void handleReply(q.id)}
            >
              {busyId === q.id ? gt("发送中...") : gt("回复提问")}
            </Button>
          </div>
        </div>
      ))}

      {task.summary ? (
        <div className="rounded-md bg-muted/50 p-2 space-y-1">
          <div className="font-medium text-foreground">
            <T>汇报摘要</T>
          </div>
          <p className="text-muted-foreground whitespace-pre-wrap">{task.summary}</p>
          {task.result ? (
            <p className="text-foreground/90 whitespace-pre-wrap border-t border-border/50 pt-1 mt-1">
              {task.result}
            </p>
          ) : null}
          {task.changedFiles.length > 0 ? (
            <div className="text-2xs text-muted-foreground pt-1">
              {gt("改动文件")}: {task.changedFiles.join(", ")}
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

function GateCard({
  gate,
  environmentId,
}: {
  readonly gate: BotGateRecord;
  readonly environmentId: EnvironmentId | null;
}) {
  const gt = useGT();
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState<"approved" | "rejected" | null>(null);

  const handleResolve = async (decision: "approved" | "rejected") => {
    setBusy(decision);
    try {
      await resolveBotGate(environmentId, gate.id, decision, note);
      setNote("");
    } catch (error) {
      toastManager.add({
        type: "error",
        title: gt("关卡操作失败"),
        description: error instanceof Error ? error.message : String(error),
      });
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="rounded-lg border border-warning/45 bg-warning/8 p-3 text-xs space-y-2">
      <div className="flex flex-wrap items-center gap-2">
        <ShieldAlertIcon className="size-4 text-warning-foreground" />
        <span className="font-medium text-sm text-foreground">{gate.title}</span>
        <Badge
          size="sm"
          variant={
            gate.status === "pending" ? "warning" : gate.status === "approved" ? "success" : "error"
          }
        >
          {gate.status === "pending"
            ? gt("待关卡审批")
            : gate.status === "approved"
              ? gt("已批准")
              : gt("已驳回")}
        </Badge>
        <span className="font-mono text-2xs text-muted-foreground ms-auto">{gate.id}</span>
      </div>
      <p className="text-foreground whitespace-pre-wrap">{gate.question}</p>
      {gate.blockedTaskIds.length > 0 ? (
        <div className="text-2xs text-muted-foreground">
          {gt("拦截下游任务")}: {gate.blockedTaskIds.join(", ")}
        </div>
      ) : null}
      {gate.status === "pending" ? (
        <div className="flex flex-wrap items-center gap-2 pt-1">
          <Input
            size="compact"
            className="flex-1 min-w-44"
            placeholder={gt("审批说明（可选）")}
            value={note}
            onChange={(event) => setNote(event.target.value)}
          />
          <Button size="xs" disabled={busy !== null} onClick={() => void handleResolve("approved")}>
            <CheckIcon className="size-3.5" />
            {busy === "approved" ? gt("处理中...") : gt("批准关卡")}
          </Button>
          <Button
            size="xs"
            variant="destructive"
            disabled={busy !== null}
            onClick={() => void handleResolve("rejected")}
          >
            <XIcon className="size-3.5" />
            {busy === "rejected" ? gt("处理中...") : gt("驳回关卡")}
          </Button>
        </div>
      ) : gate.resolutionNote ? (
        <div className="text-muted-foreground">
          {gt("决议备注")}: {gate.resolutionNote}
        </div>
      ) : null}
    </div>
  );
}

export function BotCollabLauncher() {
  const gt = useGT();
  const m = useMessages();
  const [open, setOpen] = useState(false);
  const [selectedEnvironmentId, setSelectedEnvironmentId] = useState<EnvironmentId | null>(null);
  const [selectedRunId, setSelectedRunId] = useState<string | null>(null);
  const [composerOpen, setComposerOpen] = useState(false);
  const [coordThreadId, setCoordThreadId] = useState("");
  const [taskTitle, setTaskTitle] = useState("");
  const [taskSpec, setTaskSpec] = useState("");
  const [taskDriver, setTaskDriver] = useState("");
  const [taskModel, setTaskModel] = useState("");
  const [requiresGate, setRequiresGate] = useState(false);
  const [dispatching, setDispatching] = useState(false);

  const navigate = useNavigate();
  const { isMobile, setOpenMobile } = useSidebar();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const { environments } = useEnvironments();
  const targetEnvironmentId =
    selectedEnvironmentId ?? primaryEnvironmentId ?? environments[0]?.environmentId ?? null;
  const threads = useThreadShells();
  const envThreads = targetEnvironmentId
    ? threads.filter(
        (t) =>
          t.environmentId === targetEnvironmentId && t.deletedAt === null && t.archivedAt === null,
      )
    : [];
  const { snapshot, connected, loading, error } = useBotCollabState(targetEnvironmentId);

  const pendingQuestionsCount = snapshot.questions.filter((q) => q.status === "pending").length;
  const pendingGatesCount = snapshot.gates.filter((g) => g.status === "pending").length;
  const stuckCount = snapshot.tasks.filter((t) => t.status === "stuck").length;
  const attentionCount = pendingQuestionsCount + pendingGatesCount + stuckCount;

  const activeRun: BotRunRecord | null =
    snapshot.runs.find((run) => run.id === selectedRunId) ??
    snapshot.runs.find((run) => run.status === "active") ??
    snapshot.runs[0] ??
    null;

  const runTasks = activeRun
    ? snapshot.tasks.filter((task) => task.runId === activeRun.id)
    : snapshot.tasks;
  const runGates = activeRun
    ? snapshot.gates.filter((gate) => gate.runId === activeRun.id)
    : snapshot.gates;
  const runQuestions = activeRun
    ? snapshot.questions.filter((q) => q.runId === activeRun.id && q.status === "pending")
    : snapshot.questions.filter((q) => q.status === "pending");

  const statusCounts: Record<BotTaskStatus, number> = {
    queued: 0,
    running: 0,
    waiting_reply: 0,
    waiting_gate: 0,
    stuck: 0,
    completed: 0,
    failed: 0,
  };
  for (const task of runTasks) {
    statusCounts[task.status] += 1;
  }

  const openThread = (threadId: string) => {
    if (!targetEnvironmentId) return;
    setOpen(false);
    if (isMobile) setOpenMobile(false);
    void navigate({
      to: "/$environmentId/$threadId",
      params: { environmentId: targetEnvironmentId, threadId },
    });
  };

  const defaultCoordinatorId =
    (coordThreadId && envThreads.some((t) => t.id === coordThreadId) ? coordThreadId : "") ||
    (activeRun && envThreads.some((t) => t.id === activeRun.coordinatorThreadId)
      ? activeRun.coordinatorThreadId
      : "") ||
    envThreads[0]?.id ||
    "";

  const handleDispatchSubmit = async () => {
    if (!targetEnvironmentId || !defaultCoordinatorId || !taskTitle.trim() || !taskSpec.trim())
      return;
    setDispatching(true);
    try {
      await dispatchBotTask(targetEnvironmentId, {
        coordinatorThreadId: defaultCoordinatorId,
        ...(activeRun ? { runId: activeRun.id } : {}),
        title: taskTitle.trim(),
        spec: taskSpec.trim(),
        ...(requiresGate ? { requiresGate: true } : {}),
        ...(taskDriver.trim() ? { driverKind: taskDriver.trim() } : {}),
        ...(taskModel.trim() ? { model: taskModel.trim() } : {}),
      });
      setTaskTitle("");
      setTaskSpec("");
      setComposerOpen(false);
    } catch (err) {
      toastManager.add({
        type: "error",
        title: gt("派单失败"),
        description: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setDispatching(false);
    }
  };

  return (
    <>
      <SidebarMenuItem className="shrink-0">
        <SharedTooltipTrigger
          render={
            <SidebarMenuButton
              aria-label={gt("Bot collaboration")}
              onClick={() => {
                if (isMobile) setOpenMobile(false);
                setOpen(true);
                void refreshBotSnapshot(targetEnvironmentId);
              }}
              size="icon"
              className="relative"
            >
              <BotIcon />
              {attentionCount > 0 ? (
                <span className="absolute -top-0.5 -right-0.5 inline-flex min-w-3.5 h-3.5 items-center justify-center rounded-full bg-warning px-1 text-3xs font-semibold text-warning-foreground">
                  {attentionCount}
                </span>
              ) : null}
            </SidebarMenuButton>
          }
          label={
            attentionCount > 0
              ? gt("Bot 协作 ({count} 项待处理)", { count: attentionCount })
              : gt("Bot 协作面板")
          }
        />
      </SidebarMenuItem>

      <Dialog open={open} onOpenChange={setOpen}>
        <DialogPopup className="max-w-4xl">
          <DialogHeader>
            <div className="flex flex-wrap items-center gap-2 pr-8">
              <BotIcon className="size-4 text-foreground" />
              <DialogTitle>
                <T>Bot 协作面板</T>
              </DialogTitle>
              <Badge size="sm" variant={connected ? "success" : "secondary"}>
                {connected ? gt("实时已连接") : gt("离线/重连中")}
              </Badge>
              {environments.length > 1 ? (
                <select
                  aria-label={gt("选择环境")}
                  className="h-6 rounded-md border border-input bg-background px-2 text-xs text-foreground"
                  value={targetEnvironmentId ?? ""}
                  onChange={(event) => {
                    const nextEnv = (event.target.value || null) as EnvironmentId | null;
                    setSelectedEnvironmentId(nextEnv);
                    setSelectedRunId(null);
                    setCoordThreadId("");
                  }}
                >
                  {environments.map((env) => (
                    <option key={env.environmentId} value={env.environmentId}>
                      {env.label}
                    </option>
                  ))}
                </select>
              ) : null}
              <div className="ms-auto flex items-center gap-1.5">
                <Button
                  size="xs"
                  variant="outline"
                  onClick={() => setComposerOpen((prev) => !prev)}
                >
                  {composerOpen ? (
                    <ChevronDownIcon className="size-3.5" />
                  ) : (
                    <PlusIcon className="size-3.5" />
                  )}
                  <T>手动派单</T>
                </Button>
                <Button
                  size="xs"
                  variant="ghost"
                  disabled={loading}
                  onClick={() => void refreshBotSnapshot(targetEnvironmentId)}
                >
                  <RefreshCwIcon className="size-3.5" />
                  <T>刷新</T>
                </Button>
              </div>
            </div>
            <DialogDescription>
              <T>查看队长派出的工人任务（独立 worktree / 跨模型）、提问回复与决策关卡审批。</T>
            </DialogDescription>
          </DialogHeader>

          <DialogPanel>
            <div className="space-y-4">
              {error ? (
                <div className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive-foreground">
                  {error}
                </div>
              ) : null}

              {composerOpen ? (
                <div className="rounded-lg border border-border bg-muted/30 p-3 space-y-2 text-xs">
                  <div className="font-medium text-foreground">
                    <T>快速派单（自动创建独立 Git Worktree）</T>
                  </div>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                    <select
                      className="h-7 rounded-md border border-input bg-background px-2 text-xs text-foreground"
                      value={defaultCoordinatorId}
                      onChange={(event) => setCoordThreadId(event.target.value)}
                    >
                      <option value="">{gt("选择队长线程...")}</option>
                      {envThreads.slice(0, 30).map((thread) => (
                        <option key={thread.id} value={thread.id}>
                          {thread.title} ({shortThreadId(thread.id)})
                        </option>
                      ))}
                    </select>
                    <Input
                      size="compact"
                      placeholder={gt("任务标题")}
                      value={taskTitle}
                      onChange={(event) => setTaskTitle(event.target.value)}
                    />
                    <Input
                      size="compact"
                      placeholder={gt(
                        "Provider 驱动（可选，如 codex / claudeAgent / antigravity）",
                      )}
                      value={taskDriver}
                      onChange={(event) => setTaskDriver(event.target.value)}
                    />
                    <Input
                      size="compact"
                      placeholder={gt("模型 ID（可选）")}
                      value={taskModel}
                      onChange={(event) => setTaskModel(event.target.value)}
                    />
                  </div>
                  <textarea
                    className="w-full min-h-20 rounded-md border border-input bg-background p-2 text-xs text-foreground outline-none"
                    placeholder={gt("任务描述（Spec）...")}
                    value={taskSpec}
                    onChange={(event) => setTaskSpec(event.target.value)}
                  />
                  <div className="flex items-center justify-between gap-2">
                    <label className="inline-flex items-center gap-1.5 text-muted-foreground cursor-pointer">
                      <input
                        type="checkbox"
                        checked={requiresGate}
                        onChange={(event) => setRequiresGate(event.target.checked)}
                      />
                      <T>派发前创建决策关卡（审批通过后才执行）</T>
                    </label>
                    <Button
                      size="xs"
                      disabled={
                        dispatching ||
                        !defaultCoordinatorId ||
                        !taskTitle.trim() ||
                        !taskSpec.trim()
                      }
                      onClick={() => void handleDispatchSubmit()}
                    >
                      {dispatching ? gt("派单中...") : gt("派发工人")}
                    </Button>
                  </div>
                </div>
              ) : null}

              {snapshot.runs.length > 0 ? (
                <div className="flex flex-wrap items-center gap-2 text-xs">
                  <span className="text-muted-foreground">
                    <T>协作批次:</T>
                  </span>
                  <div className="flex flex-wrap gap-1.5">
                    {snapshot.runs.slice(0, 8).map((run) => {
                      const selected = activeRun?.id === run.id;
                      return (
                        <Button
                          key={run.id}
                          size="xs"
                          variant={selected ? "default" : "outline"}
                          onClick={() => setSelectedRunId(run.id)}
                        >
                          {run.objective.slice(0, 28)}
                          <span className="opacity-70">({run.status})</span>
                        </Button>
                      );
                    })}
                  </div>
                  {activeRun && targetEnvironmentId ? (
                    <Button
                      size="xs"
                      variant="ghost"
                      className="ms-auto"
                      onClick={() => openThread(activeRun.coordinatorThreadId)}
                    >
                      <ChevronRightIcon className="size-3.5" />
                      <T>队长线程</T>
                    </Button>
                  ) : null}
                </div>
              ) : null}

              <div className="flex flex-wrap items-center gap-1.5">
                {(Object.keys(STATUS_META) as BotTaskStatus[]).map((statusKey) => (
                  <Badge key={statusKey} variant={STATUS_META[statusKey].variant} size="sm">
                    {m(STATUS_META[statusKey].label)}: {statusCounts[statusKey]}
                  </Badge>
                ))}
              </div>

              {runGates.length > 0 ? (
                <div className="space-y-2">
                  <div className="text-xs font-medium text-muted-foreground">
                    <T>决策关卡</T>
                  </div>
                  {runGates.map((gate) => (
                    <GateCard key={gate.id} gate={gate} environmentId={targetEnvironmentId} />
                  ))}
                </div>
              ) : null}

              <div className="space-y-2">
                <div className="text-xs font-medium text-muted-foreground">
                  <T>
                    工人任务列表 (<Var>{runTasks.length}</Var>)
                  </T>
                </div>
                {runTasks.length === 0 ? (
                  <div className="rounded-lg border border-dashed border-border p-6 text-center text-xs text-muted-foreground">
                    <T>
                      暂无 Bot 协作任务。队长线程可通过 MCP 工具 bot_dispatch
                      派单，或点击上方「手动派单」。
                    </T>
                  </div>
                ) : (
                  runTasks.map((task) => (
                    <TaskCard
                      key={task.id}
                      task={task}
                      pendingQuestions={runQuestions.filter((q) => q.taskId === task.id)}
                      gate={task.gateId ? runGates.find((g) => g.id === task.gateId) : undefined}
                      environmentId={targetEnvironmentId}
                      onOpenThread={openThread}
                    />
                  ))
                )}
              </div>
            </div>
          </DialogPanel>
        </DialogPopup>
      </Dialog>
    </>
  );
}
