import {
  CommandId,
  DEFAULT_BOT_PATROL,
  DEFAULT_BOT_STALE_AFTER_DAYS,
  DEFAULT_BOT_STALE_ITEMS,
  DEFAULT_BOT_TIDY,
  EventId,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunAttemptId,
  RunId,
  RuntimeRequestId,
  ScheduledTaskId,
  ScheduledTaskUpsertInput,
  ThreadId,
  TrimmedNonEmptyString,
  TurnItemId,
  type EnvironmentId,
  applyBotPatrolPatch,
  BOT_WRAP_UP_BUSY_PERCENT,
  DEFAULT_BOT_WRAP_UP,
  computePatrolTimesOfDay,
  isLiveSubagentShell,
  isProviderAvailable,
  isProviderTextGenerationCapable,
  normalizeBotTimeOfDay,
  normalizeBotWeekdays,
  redactBotBoard,
  scheduledTaskThreadMode,
  textGeneratorForSelection,
  validateBotBoard,
  type BotQuickAskEscalateInput,
  type BotQuickAskEscalateResult,
  type BotQuickAskInput,
  type BotQuickAskResult,
  type BotWrapUpTriggerInput,
  type BotWrapUpTriggerResult,
  type BotWeekday,
  type ModelSelection,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2TurnItem,
  type ProviderInteractionMode,
  type ProviderOptionDescriptor,
  type ProviderOptionSelection,
  type ProviderUserInputAnswers,
  type RuntimeMode,
  type ScheduledTask,
  type ServerProvider,
  applyBotGlobalDefaultsPatch,
  BOT_OVERRIDE_KEYS,
  type BotGlobalDefaultsPatch,
  DEFAULT_BOT_GLOBAL_DEFAULTS,
  type BotGlobalDefaults,
  type BotOverrideKey,
} from "@t3tools/contracts";
import {
  BOT_STUCK_REWAKE_MAX,
  BOT_STUCK_REWAKE_MS,
  botItemPublicStatus,
} from "@t3tools/shared/botItemStatus";
import { modelSelectionsEqual, withLegacyUltracodeEffort } from "@t3tools/shared/model";
import { latestRootProviderFailure } from "@t3tools/shared/orchestrationV2ThreadError";
import { LEADING_ORDER_TIER, pinOrderKeyBetween } from "@t3tools/shared/pinOrderKey";
import { formatThreadLink } from "@t3tools/shared/threadLinks";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as Struct from "effect/Struct";
import * as SecureRandom from "effect/crypto/SecureRandom";

import {
  providerOptionDescriptors,
  refuseAgentModePick,
  resolveInteractionMode,
  resolveRuntimeMode,
  runtimeModeRank,
  interactionModeRank,
} from "../mcp/delegatedTaskModes.ts";
import {
  isBotStartupFailure,
  isModelUnavailableFailure,
  type BotTurnPolicy,
} from "../orchestration-v2/BotTurnPolicy.ts";
import { contextBoundaryOrdinal } from "../orchestration-v2/contextBoundary.ts";
import { DispatchModeLimit } from "../orchestration-v2/DispatchModeLimit.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadCommandExecutor from "../orchestration-v2/ThreadCommandExecutor.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerConfig from "../config.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { isSameSchedule } from "../scheduledTasks/Schedule.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import { forkParked } from "../serverActivation.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as BotAvatarImage from "./BotAvatarImage.ts";
import * as BotCollabStore from "./BotCollabStore.ts";
import { OUTBOX_QUEUE_NOTICE_PREFIX } from "./BotCollabStoreShared.ts";
import {
  planBotSettingsWrite,
  readBotGlobalDefaults,
  resolveEffectiveBot,
  writeBotGlobalDefaults,
} from "./BotGlobalDefaults.ts";
import * as BotHome from "./BotHome.ts";
import * as BotLegacyMigration from "./BotLegacyMigration.ts";
import { ownerStartedTurn } from "./BotTurnOrigin.ts";
import { prepareBotWakes } from "./BotWakeQueue.ts";
import * as BotVault from "./BotVault.ts";
import * as BotRepoWorkspace from "./BotRepoWorkspace.ts";
import * as BotTaskWorktree from "./BotTaskWorktree.ts";
import * as BotWrapUp from "./BotWrapUp.ts";
import {
  classifyBotTask,
  fallbackModelQueue,
  loadBotModelRouting,
  pickReadyFromCooldowns,
  readBotModelRouting,
  resetBotModelRouting,
  routedModelsFor,
  saveBotModelRouting,
  workerModelIdentity,
  type BotModelRoutingReadResult,
} from "./BotModelRouting.ts";
import {
  BOT_DESCRIPTION_MAX_LENGTH,
  BOT_NAME_MAX_LENGTH,
  workIsWithWorker,
  type BotRepoSettings,
} from "./types.ts";
import type {
  BotAvatarSpec,
  BotCollabSnapshot,
  BotGateRecord,
  BotItemOrigin,
  BotItemRecord,
  BotMemoryBatchRecord,
  BotMemoryKind,
  BotMemoryLineRecord,
  BotModelCooldownRecord,
  BotOutboxRecord,
  BotOwnedThreadRecord,
  BotPatrolSettings,
  BotPatrolUpdatePatch,
  BotPeerRequestRecord,
  BotQuestionRecord,
  BotRecord,
  BotRunRecord,
  BotTaskQueue,
  BotTaskRecord,
  BotTaskStats,
  BotTaskStatus,
  BotTaskTarget,
  BotTeamChangeFields,
  BotTeamChangeRecord,
  BotTimelineRecord,
} from "./types.ts";
import { botTaskStatsFrom, type BotTaskStatsPricing } from "./BotTaskStats.ts";
import * as UsageService from "../usage/UsageService.ts";
import {
  BotCollabError,
  type BotDispatchInput,
  type BotAskInput,
  type BotReplyInput,
  type BotWorkerDoneInput,
  type BotGateCreateInput,
  type BotGateResolveInput,
  type BotCancelTaskInput,
  type BotTaskActionInput,
  type BotTaskActionResult,
  type BotCreateInput,
  type BotModelCandidates,
  type BotUpdateInput,
  type BotSelfProfileUpdateInput,
  type BotSelfProfileResult,
  type BotWriteFilesInput,
  type BotPatrolReportInput,
  type BotItemActionInput,
  type BotWrapUpInput,
  type BotMemoryAddFromBotInput,
  type BotPeerActionInput,
  type BotTeamActionInput,
  type BotTeamActionResult,
  type BotTeamMember,
  type BotDeleteInput,
  type BotRepoStatus,
  type BotDemandStatus,
  type BotStatusExtras,
  type BotEventRouteInput,
  type BotEventRouteResult,
} from "./BotCollabServiceTypes.ts";

const DEFAULT_WATCHDOG_TIMEOUT_MS = 5 * 60_000;
const DEFAULT_PREP_WATCHDOG_TIMEOUT_MS = 10 * 60_000;
/** A command, tool or subagent still running earns this much silence before the worker counts as stuck. */
const RUNNING_TOOL_WATCHDOG_MIN_MS = 45 * 60_000;
const WATCHDOG_CHECK_INTERVAL_MS = 30_000;
const OUTBOX_QUEUE_STALL_MINUTES = 5;
/** A finished worker or upkeep thread stays listed this long, then is archived. */
const FINISHED_THREAD_ARCHIVE_MS = 0;
const DEFAULT_MAX_PARALLEL_TASKS = 16;
// A finished worker's folder that could not be reclaimed is retried after 1, 2, 4, 8 minutes,
// then left to bot_cleanup and wrap-up.
const RECLAIM_MAX_ATTEMPTS = 5;
const RECLAIM_BACKOFF_BASE_MS = 30_000;
const RECLAIM_BACKOFF_MAX_MS = 30 * 60_000;
const EVENT_CHECKPOINT_NAME = "orchestration_event_sink";
const decodeTrimmedNonEmptyString = Schema.decodeEffect(TrimmedNonEmptyString);

// A Bot never waits for its owner, so its conversation and upkeep always run with full access.
const BOT_RUNTIME_MODE: RuntimeMode = "full-access";
/** How long a launch waits after its coordinator thread could not be read. */
const COORDINATOR_READ_RETRY_MS = 5_000;
const decodeScheduledTaskInput = Schema.decodeUnknownEffect(ScheduledTaskUpsertInput);

function tidyTaskId(botId: string): ScheduledTaskId {
  return ScheduledTaskId.make(`bot-tidy:${botId}`);
}

const WRAP_UP_SUMMARY_TIMEOUT_SECONDS = 60;

function isWrapUpMessageId(messageId: string): boolean {
  return (
    messageId.startsWith(BotWrapUp.WRAP_UP_PROMPT_MESSAGE_PREFIX) ||
    messageId.startsWith(BotWrapUp.WRAP_UP_REBUILD_MESSAGE_PREFIX)
  );
}

const WAKE_SUMMARY_CHARS = 300;
const WAKE_FILES_LISTED = 5;

const clipWake = (text: string, max: number) => {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length <= max ? flat : `${flat.slice(0, max - 1)}…`;
};

/** The lines of a worker's wake that cost context: files by count, summary clipped, result by pointer. */
function workerDoneDetailLines(input: {
  readonly taskId: string;
  readonly changedFiles: ReadonlyArray<string>;
  readonly summary: string;
  readonly result: string | null;
}): Array<string> {
  return [
    `Changed Files: ${
      input.changedFiles.length === 0
        ? "(none)"
        : input.changedFiles.length > WAKE_FILES_LISTED
          ? `${input.changedFiles.length} files`
          : input.changedFiles.join(", ")
    }`,
    `Summary: ${clipWake(input.summary, WAKE_SUMMARY_CHARS)}`,
    ...(input.result
      ? [
          `Result: ${input.result.length} characters stored; read with \`bot_status\` { taskId: "${input.taskId}" }.`,
        ]
      : []),
  ];
}

function isPatrolWorkerTask(task: { readonly title: string }): boolean {
  return task.title.startsWith(BotHome.PATROL_WORKER_TITLE_PREFIX);
}

function patrolTaskId(botId: string): ScheduledTaskId {
  return ScheduledTaskId.make(`bot-patrol:${botId}`);
}

function readWatchdogTimeoutMs(): number {
  const raw = process.env["T3_FORK_BOT_WATCHDOG_MS"];
  if (!raw) return DEFAULT_WATCHDOG_TIMEOUT_MS;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 1_000 ? parsed : DEFAULT_WATCHDOG_TIMEOUT_MS;
}

/** How many workers of one run may work at once: the global Bot setting, or `T3_FORK_BOT_MAX_PARALLEL` over it. */
function readMaxParallelTasks(fromSettings: number = DEFAULT_MAX_PARALLEL_TASKS): number {
  const parsed = Number(process.env["T3_FORK_BOT_MAX_PARALLEL"]);
  return Number.isInteger(parsed) && parsed >= 1 ? parsed : fromSettings;
}

function readPrepWatchdogTimeoutMs(execTimeoutMs: number): number {
  return Math.min(Math.max(execTimeoutMs * 2, DEFAULT_PREP_WATCHDOG_TIMEOUT_MS), 30 * 60_000);
}

function readRunningToolWatchdogTimeoutMs(execTimeoutMs: number): number {
  return Math.max(execTimeoutMs, RUNNING_TOOL_WATCHDOG_MIN_MS);
}

/** A pending gate is the Bot's to settle: woken when it is made, then again after 10, 20 and 30 minutes at most. */
const GATE_REWAKE_MS = 10 * 60_000;
const GATE_REWAKE_MAX = 3;

function gateWakeText(gate: {
  readonly id: string;
  readonly title: string;
  readonly question: string;
}): string {
  return `[Bot Worker Gate]\nGate ID: ${gate.id} (${gate.title})\nQuestion: ${gate.question}\nDecide this gate yourself using \`bot_gate\` (\`action: "approve" | "reject"\`, \`gateId: "${gate.id}"\`). Do NOT ask the owner.`;
}

/**
 * Counted working time, and a merge or post-merge phase, before the coordinator is woken. A
 * Bot's own setting decides for its workers (off until set); a chat that is not a Bot keeps 30 minutes.
 */
const CHAT_WORK_LIMIT_MS = 30 * 60_000;

function readWorkLimitOverrideMs(): number | null {
  const raw = process.env["T3_FORK_BOT_WORK_LIMIT_MS"];
  if (!raw) return null;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 1_000 ? parsed : null;
}

const TAKEOVER_CONTINUATION =
  "[Takeover continuation] The previous worker was stopped. Continue in this same folder. Keep every uncommitted change and commit. Do not reset, clean, check out another branch, or delete the folder.";

function takeoverLeftAsIs(taskId: string, task: BotTaskRecord | null | undefined): string {
  if (task?.status === "failed" && task.errorMessage === "Cancelled.") {
    return `Task ${taskId} was cancelled while its worker was stopping. No new worker was started.`;
  }
  if (task?.status === "completed" || task?.status === "failed" || task?.status === "cancelled") {
    return `Task ${taskId} is already ${task.status}. No new worker was started.`;
  }
  return `Task ${taskId} changed before a new worker could start. No new worker was started, and the folder was not reset, cleaned, or deleted.`;
}

function withTakeoverSpec(spec: string, note: string | undefined): string {
  const extra = note?.trim() ? `\n\n${note.trim()}` : "";
  if (spec.includes("[Takeover continuation]")) {
    return extra === "" ? spec : `${spec}${extra}`;
  }
  return `${spec}\n\n${TAKEOVER_CONTINUATION}${extra}`;
}

function formatWorkSpan(ms: number): string {
  const sec = Math.max(0, Math.round(ms / 1000));
  const min = Math.floor(sec / 60);
  return min > 0 ? `${min} min (${sec}s)` : `${sec}s`;
}

function postMergeLimitText(input: {
  readonly repoPath: string;
  readonly targetBranch: string;
  readonly step: string;
  readonly elapsedMs: number;
  readonly bucket: number;
  readonly taskIds: ReadonlyArray<string>;
  readonly attached: boolean;
}): string {
  return [
    `[Bot Post-Merge Still Running]`,
    `Repo: ${input.repoPath} (${input.targetBranch})`,
    `Step: ${input.step}`,
    `Elapsed: ${formatWorkSpan(input.elapsedMs)} (notice ${input.bucket})`,
    `Merged tasks: ${input.taskIds.join(", ") || "(none)"}`,
    input.attached
      ? `The check is stopped after 15 min and the install after 20 min when they exceed that. This notice is because the phase itself has lasted this long. T3 has not killed the current command.`
      : `The command for this step is still running after a restart, so the clock continues from the original start. T3 is not attached to its output and has not killed it.`,
    `Optional: wait for that timeout, or decide what to do if this step is the one that is stuck.`,
  ].join("\n");
}

function postMergeInterruptedText(input: {
  readonly repoPath: string;
  readonly targetBranch: string;
  readonly step: string;
  readonly elapsedMs: number;
  readonly taskIds: ReadonlyArray<string>;
}): string {
  return [
    `[Bot Post-Merge Interrupted]`,
    `Repo: ${input.repoPath} (${input.targetBranch})`,
    `Step: ${input.step}`,
    `This step is not running. A restart found the command gone, so the phase was interrupted. It did not finish, and T3 did not start it again.`,
    `Elapsed before it disappeared: ${formatWorkSpan(input.elapsedMs)}`,
    `Merged tasks: ${input.taskIds.join(", ") || "(none)"}`,
  ].join("\n");
}

function clipText(text: string, max: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length <= max ? flat : `${flat.slice(0, max - 1)}…`;
}

/** Ids are left out on purpose: `bot_ask` and `bot_worker_done` find the task from the worker's thread. */
function buildWorkerPreamble(input: {
  readonly title: string;
  readonly spec: string;
  readonly workspace?:
    | {
        readonly repoPath: string;
        readonly targetBranch: string;
        readonly readOnly: boolean;
        readonly protectedOwnerFiles?: ReadonlyArray<string> | undefined;
        /** The task's own worktree; T3 merges it into `targetBranch` when the worker is done. */
        readonly worktreePath?: string | undefined;
        readonly installStep?: boolean | undefined;
      }
    | undefined;
}): string {
  const ws = input.workspace;
  const protectedFiles = ws?.protectedOwnerFiles ?? [];
  const folderLines = ws
    ? ws.readOnly
      ? [
          `- This is a read-only investigation/review task in ${ws.repoPath} (branch \`${ws.targetBranch}\`). Do NOT edit files, do NOT create branches or worktrees, and do NOT commit.`,
        ]
      : [
          ws.worktreePath !== undefined && ws.worktreePath !== ws.repoPath
            ? `- Work only in your own folder ${ws.worktreePath}: a git worktree of ${ws.repoPath} at the latest \`${ws.targetBranch}\` (detached HEAD). Commit there. Do NOT edit ${ws.repoPath} itself, do NOT create branches or worktrees, NEVER force-push, and NEVER bypass git hooks (\`--no-verify\`, \`-n\`, \`HUSKY=0\`). When you call \`bot_worker_done\`, T3 rebases your commits onto the latest \`${ws.targetBranch}\`, re-runs the pre-commit hook, and merges them; other workers run at the same time in their own folders.`
            : `- Work directly in ${ws.repoPath} on the current branch \`${ws.targetBranch}\`. NEVER create a new branch, NEVER create a git worktree, NEVER switch branches, NEVER force-push, and NEVER bypass git hooks (\`--no-verify\`, \`-n\`, \`HUSKY=0\`).`,
          `- When committing, stage ONLY the files you changed. If you leave your own changes uncommitted when calling \`bot_worker_done\`, T3 will commit only your changed files after verifying hooks.`,
          ...(protectedFiles.length > 0
            ? [
                `- IMPORTANT: The owner has uncommitted changes in these protected files. DO NOT touch, revert, or stage them, and NEVER run \`git add -A\`, \`git add .\`, or \`git commit -a\`: ${protectedFiles.slice(0, 20).join(", ")}${protectedFiles.length > 20 ? ` (+${protectedFiles.length - 20} more)` : ""}`,
              ]
            : []),
          ...(ws.installStep === true
            ? [
                `- Do not run the project's install step yourself; T3 runs check & install after your commit lands.`,
              ]
            : []),
        ]
    : [];
  return [
    `[Bot Worker Assignment] ${input.title.replace(/\s+/g, " ").trim()}`,
    ``,
    ...folderLines,
    `- Do not start subagents unless explicitly asked.`,
    `- To ask the coordinator, call \`bot_ask\` (if MCP tools are deferred, \`tool_search("bot")\` first), then end your turn.`,
    `- When finished, call \`bot_worker_done\` once, whether you succeeded or failed.`,
    ``,
    input.spec,
  ].join("\n");
}

function isRepoWriteTask(task: BotTaskRecord): boolean {
  return task.repoPath !== null && !BotRepoWorkspace.isReadOnlyTaskKind(task.kind);
}

/** A started task holds a parallel slot until it settles. */
function isOccupyingTask(task: BotTaskRecord): boolean {
  return (
    task.dispatchId !== null &&
    (task.status === "running" || task.status === "waiting_reply" || task.status === "stuck")
  );
}

/**
 * Why a ready task must still wait: its run's parallel cap, or an active write task in the same repo
 * whose declared `scope` overlaps its own. Write tasks work in their own worktrees otherwise.
 */
function queueBlockers(
  task: BotTaskRecord,
  occupying: ReadonlyArray<BotTaskRecord>,
  maxParallel: number,
): BotTaskQueue | null {
  const others = occupying.filter((t) => t.id !== task.id);
  const describe = (list: ReadonlyArray<BotTaskRecord>) =>
    list.map((t) => ({ taskId: t.id, title: t.title }));
  const sameRun = others.filter((t) => t.runId === task.runId);
  if (sameRun.length >= maxParallel) return { reason: "limit", waitingOn: describe(sameRun) };
  if (isRepoWriteTask(task)) {
    const taskRepoId = BotRepoWorkspace.repoIdentity(task);
    if (taskRepoId !== null) {
      const overlapping = others.filter(
        (other) =>
          isRepoWriteTask(other) &&
          BotRepoWorkspace.repoIdentity(other) === taskRepoId &&
          BotTaskWorktree.scopesOverlap(task.scope, other.scope),
      );
      if (overlapping.length > 0) {
        return { reason: "scope", waitingOn: describe(overlapping) };
      }
    }
  }
  return null;
}

const WORKER_MODEL_COOLDOWN_MS = 60_000;

function workerModelKey(selection: {
  readonly instanceId: string;
  readonly model: string;
}): string {
  return workerModelIdentity(selection);
}

function formatWorkerModelLabel(selection: {
  readonly instanceId: string;
  readonly model: string;
}): string {
  return `${selection.instanceId} / ${selection.model}`;
}

interface RetryableModelError {
  readonly category: "quota" | "auth" | "model_not_found" | "server" | "timeout";
  readonly detail: string;
}

function extractErrorMessageChain(error: unknown, maxLength = 600): string {
  const parts: Array<string> = [];
  const seenObjects = new Set<unknown>();
  const pushText = (raw: string) => {
    const normalized = raw.replace(/\s+/g, " ").trim();
    if (!normalized) return;
    if (parts.some((existing) => existing === normalized || existing.includes(normalized))) {
      return;
    }
    parts.push(normalized);
  };
  let current: unknown = error;
  for (let depth = 0; depth < 8 && current !== undefined && current !== null; depth += 1) {
    if (typeof current === "string") {
      pushText(current);
      break;
    }
    if (typeof current !== "object") {
      pushText(String(current));
      break;
    }
    if (seenObjects.has(current)) break;
    seenObjects.add(current);
    const record = current as { message?: unknown; detail?: unknown; cause?: unknown };
    if (typeof record.message === "string") {
      pushText(record.message);
    }
    if (typeof record.detail === "string") {
      pushText(record.detail);
    }
    if (record.cause === undefined) {
      if (parts.length === 0) {
        pushText(String(current));
      }
      break;
    }
    current = record.cause;
  }
  return parts.join(" | ").slice(0, maxLength);
}

function classifyRetryableModelError(rawError: string): RetryableModelError | null {
  const detail = rawError.replace(/\s+/g, " ").trim().slice(0, 300);
  if (!detail) return null;
  if (/\b(?:cancelled by user|task cancelled|interrupted by user)\b|^Cancelled\.?$/i.test(detail)) {
    return null;
  }
  if (
    /quota|insufficient[\s_-]?quota|resource[\s_-]?exhausted|rate[\s_-]?limit|\b429\b|usage[\s_-]?limit|billing|credit|capacity|exhausted|too many requests|limit reached|limit exceeded|overloaded|throttl/i.test(
      detail,
    )
  ) {
    return { category: "quota", detail };
  }
  if (
    /unauthenticated|not[\s_-]?signed[\s_-]?in|sign[\s_-]?in|login|expired[\s_-]?token|invalid[\s_-]?api[\s_-]?key|api[\s_-]?key.*invalid|unauthorized|\b401\b|\b403\b|auth[\s_-]?failed|authentication|credential|verification[\s_-]?required|re-?auth/i.test(
      detail,
    )
  ) {
    return { category: "auth", detail };
  }
  if (
    /model_unavailable|model[\s_-]?not[\s_-]?found|not[\s_-]?advertised|no longer offers|unknown[\s_-]?model|unsupported[\s_-]?model|invalid[\s_-]?model|model.*does not exist|model.*unavailable|retired|deprecated|decommissioned|no longer supported|provider_unavailable|provider.*(?:unavailable|not enabled|not found|turned off|not installed|signed out)|no available provider/i.test(
      detail,
    )
  ) {
    return { category: "model_not_found", detail };
  }
  if (
    /time[\s_-]?out|timed[\s_-]?out|etimedout|esockettimedout|deadline[\s_-]?exceeded|inactivity[\s_-]?timeout|request[\s_-]?timeout|\b408\b|\b524\b|TimeoutError|TimeoutException/i.test(
      detail,
    )
  ) {
    return { category: "timeout", detail };
  }
  if (
    /\b(?:500|502|503|504|529)\b|internal[\s_-]?server[\s_-]?error|server[\s_-]?error|bad gateway|service[\s_-]?unavailable|gateway[\s_-]?time-?out|transport_error|econnreset|econnrefused|enotfound|eai_again|econnaborted|socket hang up|network[\s_-]?error|connection[\s_-]?(?:reset|refused|closed|aborted|lost|failed)|fetch failed|stream (?:closed|disconnected)|unexpected eof/i.test(
      detail,
    )
  ) {
    return { category: "server", detail };
  }
  return null;
}

/** Fallback context window sizes when a provider (e.g. Antigravity) omits token capacity. */
function knownModelContextWindowTokens(
  model: string,
  options?: ReadonlyArray<ProviderOptionSelection>,
): number | null {
  const ctxRaw = options?.find((opt) => opt.id === "contextWindow")?.value;
  const ctxOpt = typeof ctxRaw === "string" ? ctxRaw.toLowerCase() : null;
  if (ctxOpt === "1m" || ctxOpt === "expanded") return 1_000_000;
  if (ctxOpt === "200k" || ctxOpt === "standard") return 200_000;
  const slug = model.toLowerCase();
  if (slug.includes("gemini")) return 1_000_000;
  if (slug.includes("claude")) return 200_000;
  if (slug.includes("gpt-5") || slug.includes("codex")) return 272_000;
  if (slug.includes("gpt-4.1")) return 1_000_000;
  if (slug.includes("gpt-4") || slug.includes("o3") || slug.includes("o4")) return 200_000;
  if (slug.includes("grok")) return 256_000;
  if (slug.includes("deepseek") || slug.includes("qwen") || slug.includes("kimi")) return 128_000;
  return 200_000;
}

function makeBotCollabError(code: string, detail: string) {
  return new BotCollabError({ code, detail });
}

function minRuntimeMode(a: RuntimeMode, b: RuntimeMode | undefined): RuntimeMode {
  if (b === undefined) return a;
  return runtimeModeRank(b) < runtimeModeRank(a) ? b : a;
}

function minInteractionMode(
  a: ProviderInteractionMode,
  b: ProviderInteractionMode | undefined,
): ProviderInteractionMode {
  if (b === undefined) return a;
  return interactionModeRank(b) < interactionModeRank(a) ? b : a;
}

function invalidOptionSelections(
  selections: ReadonlyArray<ProviderOptionSelection>,
  descriptors: ReadonlyArray<ProviderOptionDescriptor> | undefined,
): ReadonlyArray<string> {
  const problems: Array<string> = [];
  const seen = new Set<string>();
  for (const selection of selections) {
    if (seen.has(selection.id)) {
      problems.push(`Option ${selection.id} was specified more than once.`);
      continue;
    }
    seen.add(selection.id);
    if (descriptors === undefined) continue;
    const descriptor = descriptors.find((candidate) => candidate.id === selection.id);
    if (descriptor === undefined) {
      const known = descriptors.map((candidate) => candidate.id).join(", ");
      problems.push(`Unknown option ${selection.id}; supported options: ${known || "none"}.`);
      continue;
    }
    if (descriptor.type === "boolean" && typeof selection.value !== "boolean") {
      problems.push(`Option ${selection.id} expects a boolean value.`);
      continue;
    }
    if (
      descriptor.type === "select" &&
      !descriptor.options.some((choice) => choice.id === selection.value)
    ) {
      const choices = descriptor.options.map((choice) => choice.id).join(", ");
      problems.push(`Option ${selection.id} must be one of: ${choices}.`);
    }
  }
  return problems;
}

function knownOptions(
  options: ReadonlyArray<ProviderOptionSelection> | undefined,
  descriptors: ReadonlyArray<ProviderOptionDescriptor> | undefined,
): ReadonlyArray<ProviderOptionSelection> | undefined {
  if (options === undefined || descriptors === undefined) return options;
  return options.filter((option) => descriptors.some((descriptor) => descriptor.id === option.id));
}

function detectCycleInDag(adjacency: ReadonlyMap<string, ReadonlyArray<string>>): string | null {
  const state = new Map<string, number>();
  const stack: Array<string> = [];

  const dfs = (node: string): string | null => {
    state.set(node, 1);
    stack.push(node);
    const deps = adjacency.get(node) ?? [];
    for (const dep of deps) {
      const depState = state.get(dep) ?? 0;
      if (depState === 1) {
        const cycleStart = stack.indexOf(dep);
        return [...stack.slice(cycleStart), dep].join(" -> ");
      }
      if (depState === 0) {
        const nested = dfs(dep);
        if (nested !== null) return nested;
      }
    }
    stack.pop();
    state.set(node, 2);
    return null;
  };

  for (const node of adjacency.keys()) {
    if ((state.get(node) ?? 0) === 0) {
      const cycle = dfs(node);
      if (cycle !== null) return cycle;
    }
  }
  return null;
}

function buildCombinedReplyText(
  answeredBy: "coordinator" | "user",
  batch: ReadonlyArray<BotQuestionRecord>,
): string {
  const blocks = batch.map((q, index) => {
    const header =
      batch.length > 1
        ? `Question ${index + 1} (${q.id}): ${q.question}`
        : `Question ID: ${q.id}\nQuestion: ${q.question}`;
    return `${header}\nAnswer: ${q.answer ?? ""}`;
  });
  return [
    `[Reply from ${answeredBy}]`,
    ...blocks,
    ``,
    `Continue your task and call \`bot_worker_done\` once finished.`,
  ].join("\n");
}

function makeShortId(uuid: string, prefix: string): string {
  return `${prefix}_${uuid.replaceAll("-", "").slice(0, 16)}`;
}

function nextBotPinOrderKey(ceilingKey: string | null): string {
  const candidate = pinOrderKeyBetween(null, ceilingKey);
  if (candidate !== null) return candidate;
  if (ceilingKey === null) return `${LEADING_ORDER_TIER}n`;
  let prefix = LEADING_ORDER_TIER;
  while (`${prefix}n` >= ceilingKey) {
    prefix += LEADING_ORDER_TIER;
  }
  return `${prefix}n`;
}

interface PendingUpkeepRun {
  readonly botId: string;
  /** The home timeline row that stands for this run, when it could be written. */
  readonly timelineId: string | null;
  readonly startedAt: string;
  readonly today: string;
  readonly ownerTexts: ReadonlyArray<string>;
}

const PEER_REQUEST_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_PEER_REQUESTS_PER_HOUR = 6;
/** The lead hands out work for a living, so its limit per Bot is higher; it is still a limit. */
const MAX_LEAD_PEER_REQUESTS_PER_HOUR = 20;
const MAX_TEAM_CHANGES_PER_HOUR = 20;
const MAX_LIVE_BOTS = 12;
/** Bots the lead created that the owner has not switched on yet. */
const MAX_BOTS_AWAITING_OWNER = 3;
const TEAM_SOUL_READ_MAX_CHARS = 20_000;

/** The part of a patrol schedule a lead may change, in the shape that puts it back. */
const patrolScheduleOf = (patrol: BotPatrolSettings): BotPatrolUpdatePatch => ({
  on: patrol.on,
  mode: patrol.mode,
  intervalHours: patrol.intervalHours,
  from: patrol.from,
  to: patrol.to,
  times: patrol.times,
  days: patrol.days,
  focus: patrol.focus,
});

/** The patrol fields `patch` really changes, as they were and as they become; null when none do. */
const patrolFieldChanges = (current: BotPatrolSettings, patch: BotPatrolUpdatePatch) => {
  const was = patrolScheduleOf(current);
  const next = patrolScheduleOf(applyBotPatrolPatch(current, patch));
  const keys = (Object.keys(was) as Array<keyof BotPatrolUpdatePatch>).filter(
    (key) => !Equal.equals(was[key], next[key]),
  );
  return keys.length === 0
    ? null
    : { before: Struct.pick(was, keys), after: Struct.pick(next, keys) };
};

const nativeQuestionTimelineId = (requestId: string) => `bottl:native:${requestId}`;

interface PendingNativeQuestion {
  readonly botId: string;
  readonly homeThreadId: string;
  readonly workerThreadId: string;
  readonly workerLabel: string;
  readonly relatedTaskId: string | null;
  readonly timelineId: string;
  readonly questionIds: ReadonlyArray<string>;
}

export class BotCollabService extends Context.Service<
  BotCollabService,
  {
    readonly getSnapshot: (runId?: string) => Effect.Effect<BotCollabSnapshot>;
    readonly getSnapshotForCaller: (input: {
      readonly callerThreadId: ThreadId;
      readonly runId?: string | undefined;
    }) => Effect.Effect<BotCollabSnapshot, BotCollabError>;
    /** True for a Bot's own conversation, which lists a shorter set of T3 tools up front. */
    readonly isCoordinatorThread: (threadId: ThreadId) => Effect.Effect<boolean>;
    readonly getStatusExtrasForCaller: (input: {
      readonly callerThreadId: ThreadId;
      readonly runId?: string | undefined;
    }) => Effect.Effect<BotStatusExtras, BotCollabError>;
    readonly setRepoSettings: (input: BotRepoSettings) => Effect.Effect<BotRepoSettings>;
    readonly listRepoSettings: () => Effect.Effect<
      ReadonlyArray<BotRepoSettings & { readonly isOverride: boolean }>
    >;
    readonly resetRepoSettings: (input: {
      readonly repoPath: string;
    }) => Effect.Effect<{ readonly ok: true }>;
    readonly getGlobalDefaults: () => Effect.Effect<{
      readonly globalDefaults: BotGlobalDefaults;
      readonly builtInDefaults: BotGlobalDefaults;
    }>;
    readonly updateGlobalDefaults: (input: {
      readonly patch: BotGlobalDefaultsPatch;
    }) => Effect.Effect<{ readonly globalDefaults: BotGlobalDefaults }, BotCollabError>;
    readonly resetGlobalDefaults: () => Effect.Effect<
      { readonly globalDefaults: BotGlobalDefaults },
      BotCollabError
    >;
    readonly resetBotOverrides: (input: {
      readonly botId?: string | undefined;
      /** Required to reset every Bot, so a lost `botId` cannot widen the reset. */
      readonly all?: boolean | undefined;
      readonly fields?: ReadonlyArray<BotOverrideKey> | undefined;
    }) => Effect.Effect<
      { readonly ok: true; readonly count: number; readonly bots: ReadonlyArray<BotRecord> },
      BotCollabError
    >;
    readonly subscribeChanges: Stream.Stream<BotCollabSnapshot>;
    readonly subscribeWithSnapshot: Stream.Stream<BotCollabSnapshot>;
    readonly dispatch: (
      input: BotDispatchInput,
    ) => Effect.Effect<
      { readonly run: BotRunRecord; readonly tasks: ReadonlyArray<BotTaskRecord> },
      BotCollabError
    >;
    readonly ask: (
      input: BotAskInput,
    ) => Effect.Effect<
      { readonly question: BotQuestionRecord; readonly task: BotTaskRecord },
      BotCollabError
    >;
    readonly reply: (
      input: BotReplyInput,
    ) => Effect.Effect<
      { readonly question: BotQuestionRecord; readonly task: BotTaskRecord },
      BotCollabError
    >;
    readonly workerDone: (
      input: BotWorkerDoneInput,
    ) => Effect.Effect<
      { readonly task: BotTaskRecord; readonly runStatus: BotRunRecord["status"] },
      BotCollabError
    >;
    readonly gateCreate: (
      input: BotGateCreateInput,
    ) => Effect.Effect<BotGateRecord, BotCollabError>;
    readonly gateResolve: (
      input: BotGateResolveInput,
    ) => Effect.Effect<BotGateRecord, BotCollabError>;
    readonly cancelTask: (
      input: BotCancelTaskInput,
    ) => Effect.Effect<BotTaskRecord, BotCollabError>;
    /** The owner's retry of a failed task: it starts again from the queue. */
    readonly retryTask: (input: {
      readonly taskId: string;
    }) => Effect.Effect<BotTaskRecord, BotCollabError>;
    /** The owner gave up on a failed task. */
    readonly dismissTask: (input: {
      readonly taskId: string;
    }) => Effect.Effect<BotTaskRecord, BotCollabError>;
    /** The owner hands a task stuck on a merge conflict back to its worker. */
    readonly resolveConflictWithWorker: (input: {
      readonly taskId: string;
    }) => Effect.Effect<BotTaskRecord, BotCollabError>;
    readonly taskAction: (
      input: BotTaskActionInput,
    ) => Effect.Effect<BotTaskActionResult, BotCollabError>;
    readonly createBot: (input: BotCreateInput) => Effect.Effect<BotRecord, BotCollabError>;
    readonly listBotModelOptions: (input: {
      readonly projectId?: string | undefined;
    }) => Effect.Effect<BotModelCandidates, BotCollabError>;
    readonly updateBot: (input: BotUpdateInput) => Effect.Effect<BotRecord, BotCollabError>;
    readonly reorderBots: (input: {
      readonly botIds: ReadonlyArray<string>;
    }) => Effect.Effect<{ readonly botIds: ReadonlyArray<string> }, BotCollabError>;
    readonly updateSelfProfile: (
      input: BotSelfProfileUpdateInput,
    ) => Effect.Effect<BotSelfProfileResult, BotCollabError>;
    readonly deleteBot: (
      input: BotDeleteInput,
    ) => Effect.Effect<{ readonly deleted: boolean }, BotCollabError>;
    readonly readBotFiles: (botId: string) => Effect.Effect<BotHome.BotFiles, BotCollabError>;
    readonly writeBotFiles: (
      input: BotWriteFilesInput,
    ) => Effect.Effect<BotHome.BotFiles, BotCollabError>;
    readonly getModelRouting: () => Effect.Effect<BotModelRoutingReadResult, BotCollabError>;
    readonly updateModelRouting: (
      input: unknown,
    ) => Effect.Effect<BotModelRoutingReadResult, BotCollabError>;
    readonly resetModelRouting: () => Effect.Effect<BotModelRoutingReadResult, BotCollabError>;
    readonly quickAsk: (
      input: BotQuickAskInput,
    ) => Effect.Effect<BotQuickAskResult, BotCollabError>;
    readonly escalateQuickAsk: (
      input: BotQuickAskEscalateInput,
    ) => Effect.Effect<BotQuickAskEscalateResult, BotCollabError>;
    readonly triggerDeterministicWrapUp: (
      input: BotWrapUpTriggerInput,
    ) => Effect.Effect<BotWrapUpTriggerResult, BotCollabError>;
    readonly tidyNow: (botId: string) => Effect.Effect<BotRecord, BotCollabError>;
    readonly patrolNow: (botId: string) => Effect.Effect<BotRecord, BotCollabError>;
    readonly patrolReport: (
      input: BotPatrolReportInput,
    ) => Effect.Effect<
      { readonly ok: boolean; readonly timelineId: string | null },
      BotCollabError
    >;
    readonly itemAction: (
      input: BotItemActionInput,
    ) => Effect.Effect<
      { readonly item?: BotItemRecord; readonly items?: ReadonlyArray<BotItemRecord> },
      BotCollabError
    >;
    readonly continueStaleItem: (input: {
      readonly itemId: string;
      readonly note?: string | undefined;
    }) => Effect.Effect<BotItemRecord, BotCollabError>;
    readonly dropItem: (input: {
      readonly itemId: string;
      readonly note?: string | undefined;
    }) => Effect.Effect<BotItemRecord, BotCollabError>;
    /** The owner looked at a finished Item; the lists drop it a while later. */
    readonly markItemSeen: (input: {
      readonly itemId: string;
    }) => Effect.Effect<void, BotCollabError>;
    readonly memoryAddFromBot: (input: BotMemoryAddFromBotInput) => Effect.Effect<
      {
        readonly lineId: string;
        readonly batchId: string;
        readonly kind: BotMemoryKind | "suggested" | "forgotten";
        readonly note?: string;
      },
      BotCollabError
    >;
    readonly addMemoryLine: (input: {
      readonly botId: string;
      readonly text: string;
      readonly topic?: string | null | undefined;
      readonly topicTitle?: string | null | undefined;
      readonly kind?: "rule" | "note" | undefined;
    }) => Effect.Effect<
      {
        readonly batch: BotMemoryBatchRecord;
        readonly lines: ReadonlyArray<BotMemoryLineRecord>;
      },
      BotCollabError
    >;
    readonly editMemoryLine: (input: {
      readonly botId: string;
      readonly lineId: string;
      readonly text: string;
      /** The line's `updatedAt` the editor started from; a newer line is refused, not overwritten. */
      readonly expectedUpdatedAt?: string | undefined;
      readonly topic?: string | null | undefined;
      readonly topicTitle?: string | null | undefined;
      /** The Bot changed its own line in conversation, so the history says so. */
      readonly fromChat?: boolean | undefined;
    }) => Effect.Effect<
      {
        readonly batch: BotMemoryBatchRecord;
        readonly lines: ReadonlyArray<BotMemoryLineRecord>;
      },
      BotCollabError
    >;
    readonly forgetMemoryLine: (input: {
      readonly botId: string;
      readonly lineId: string;
      readonly fromChat?: boolean | undefined;
    }) => Effect.Effect<
      {
        readonly batch: BotMemoryBatchRecord;
        readonly lines: ReadonlyArray<BotMemoryLineRecord>;
      },
      BotCollabError
    >;
    readonly restoreMemoryLine: (input: {
      readonly botId: string;
      readonly lineId: string;
    }) => Effect.Effect<
      {
        readonly batch: BotMemoryBatchRecord;
        readonly lines: ReadonlyArray<BotMemoryLineRecord>;
      },
      BotCollabError
    >;
    readonly undoMemoryBatch: (input: {
      readonly botId: string;
      readonly batchId: string;
    }) => Effect.Effect<
      {
        readonly undoBatch: BotMemoryBatchRecord;
        readonly lines: ReadonlyArray<BotMemoryLineRecord>;
      },
      BotCollabError
    >;
    readonly wrapUp: (input: BotWrapUpInput) => Effect.Effect<
      {
        readonly ok: boolean;
        readonly steps: ReadonlyArray<{
          readonly step: string;
          readonly ok: boolean;
          readonly detail: string;
        }>;
        readonly willFold: boolean;
        readonly message: string;
      },
      BotCollabError
    >;
    readonly teamAction: (
      input: BotTeamActionInput,
    ) => Effect.Effect<BotTeamActionResult, BotCollabError>;
    readonly undoTeamChange: (input: {
      readonly changeId: string;
    }) => Effect.Effect<BotTeamChangeRecord, BotCollabError>;
    readonly peerAction: (input: BotPeerActionInput) => Effect.Effect<
      {
        readonly requestId: string;
        readonly status: string;
        readonly itemId: string | null;
        readonly refusalReason: string | null;
      },
      BotCollabError
    >;
    readonly routeEventToBot: (input: BotEventRouteInput) => Effect.Effect<BotEventRouteResult>;
  }
>()("t3/bot-collab/BotCollabService") {}

export interface BotCollabServiceTestOptions {
  readonly downloadAvatarImage?: (
    rawUrl: string,
    options: BotAvatarImage.DownloadAvatarOptions,
  ) => Promise<string>;
}

const make = Effect.fn("BotCollabService.make")(function* (
  serviceOptions?: BotCollabServiceTestOptions,
) {
  const downloadAvatarImage =
    serviceOptions?.downloadAvatarImage ?? BotAvatarImage.downloadAndShrinkAvatarImage;
  const rawStore = yield* BotCollabStore.BotCollabStore;
  const projects = yield* ProjectService.ProjectService;
  const managedFoldersOption = yield* Effect.serviceOption(
    ManagedProjectFolders.ManagedProjectFolders,
  );
  const providersRegistry = yield* ProviderRegistry.ProviderRegistry;
  const providerAdapters = yield* ProviderAdapterRegistry.ProviderAdapterRegistryV2;
  const threadManagement = yield* ThreadManagementService.ThreadManagementService;
  const threadLaunch = yield* ThreadLaunchService.ThreadLaunchService;
  const gitDriver = yield* GitVcsDriver.GitVcsDriver;
  const fs = yield* FileSystem.FileSystem;
  const pathService = yield* Path.Path;
  const eventSink = yield* EventSink.EventSinkV2;
  const threadCommands = yield* ThreadCommandExecutor.ThreadCommandExecutor;
  const random = yield* SecureRandom.SecureRandom;
  const serverConfig = yield* ServerConfig.ServerConfig;
  const environmentId = yield* fs.readFileString(serverConfig.environmentIdPath).pipe(
    Effect.map((raw) => {
      const trimmed = raw.trim();
      return trimmed.length > 0 ? (trimmed as EnvironmentId) : null;
    }),
    Effect.orElseSucceed(() => null),
  );
  const scheduledTasks = yield* ScheduledTaskService.ScheduledTaskService;
  const usageServiceOption = yield* Effect.serviceOption(UsageService.UsageService);
  const textGenerationOption = yield* Effect.serviceOption(TextGeneration.TextGeneration);
  const serverSettingsOption = yield* Effect.serviceOption(ServerSettingsService);
  const botPaths = BotHome.botPaths({
    stateDir: serverConfig.stateDir,
    secretsDir: serverConfig.secretsDir,
  });
  const runPromise = Effect.runPromiseWith(yield* Effect.context<never>());

  const readGlobalDefaults = readBotGlobalDefaults(fs, pathService, serverConfig.stateDir);
  const effectiveBots = (bots: ReadonlyArray<BotRecord>) =>
    readGlobalDefaults.pipe(
      Effect.map((defaults) => bots.map((bot) => resolveEffectiveBot(bot, defaults))),
    );
  const effectiveStoredBot = (bot: BotRecord) =>
    readGlobalDefaults.pipe(Effect.map((defaults) => resolveEffectiveBot(bot, defaults)));
  const effectiveBot = (bot: BotRecord | null) =>
    bot === null ? Effect.succeed(null) : effectiveStoredBot(bot);
  // Every Bot read here sees the settings it runs with; `rawStore` holds only the Bot's own.
  // Untraced: the store operation underneath already has the span.
  const store = BotCollabStore.BotCollabStore.of({
    ...rawStore,
    getBot: Effect.fnUntraced(function* (botId: string) {
      return yield* effectiveBot(yield* rawStore.getBot(botId));
    }),
    getBotByHomeThread: Effect.fnUntraced(function* (threadId: string) {
      return yield* effectiveBot(yield* rawStore.getBotByHomeThread(threadId));
    }),
    listBots: Effect.fnUntraced(function* () {
      return yield* effectiveBots(yield* rawStore.listBots());
    }),
    insertBot: Effect.fnUntraced(function* (bot: BotRecord) {
      return yield* effectiveStoredBot(yield* rawStore.insertBot(bot));
    }),
    updateBot: Effect.fnUntraced(function* (
      input: Parameters<BotCollabStore.BotCollabStore["Service"]["updateBot"]>[0],
    ) {
      return yield* effectiveBot(yield* rawStore.updateBot(input));
    }),
    recordTidyRunCompletion: Effect.fnUntraced(function* (
      input: Parameters<BotCollabStore.BotCollabStore["Service"]["recordTidyRunCompletion"]>[0],
    ) {
      return yield* effectiveBot(yield* rawStore.recordTidyRunCompletion(input));
    }),
    recordPatrolRunCompletion: Effect.fnUntraced(function* (
      input: Parameters<BotCollabStore.BotCollabStore["Service"]["recordPatrolRunCompletion"]>[0],
    ) {
      return yield* effectiveBot(yield* rawStore.recordPatrolRunCompletion(input));
    }),
    setRoutineTaskId: Effect.fnUntraced(function* (
      input: Parameters<BotCollabStore.BotCollabStore["Service"]["setRoutineTaskId"]>[0],
    ) {
      return yield* effectiveBot(yield* rawStore.setRoutineTaskId(input));
    }),
    getSnapshot: Effect.fnUntraced(function* (
      filter?: Parameters<BotCollabStore.BotCollabStore["Service"]["getSnapshot"]>[0],
    ) {
      const snapshot = yield* rawStore.getSnapshot(filter);
      return { ...snapshot, bots: yield* effectiveBots(snapshot.bots) };
    }),
  });

  const activePatrolTimelineByBotId = new Map<string, string>();
  /** Bots whose last patrol reported nothing found; cleared by any later activity. */
  const emptyPatrolBotIds = new Set<string>();
  const pendingUpkeepByThreadId = new Map<string, PendingUpkeepRun>();
  const pendingNativeQuestionsByRequestId = new Map<string, PendingNativeQuestion>();
  const handledRuntimeRequestIds = new Set<string>();
  const deletedBotIds = new Set<string>();
  const cooldownRetryTimers = new Map<
    string,
    { readonly wakeAtMs: number; readonly fiber: Fiber.Fiber<void, never> }
  >();

  const recordWorkerModelCooldown = Effect.fn("BotCollabService.recordWorkerModelCooldown")(
    function* (input: {
      readonly instanceId: string;
      readonly model: string;
      readonly reason: string;
    }) {
      const nowMs = yield* Clock.currentTimeMillis;
      yield* store.recordModelCooldown({
        providerInstanceId: input.instanceId,
        model: input.model,
        cooldownUntilMs: nowMs + WORKER_MODEL_COOLDOWN_MS,
        reason: input.reason,
        now: DateTime.formatIso(DateTime.makeUnsafe(nowMs)),
      });
    },
  );

  const activeCooldownMap = Effect.gen(function* () {
    const nowMs = yield* Clock.currentTimeMillis;
    const rows = yield* store.listActiveModelCooldowns(nowMs);
    return new Map(
      rows.map((row) => [
        workerModelKey({ instanceId: row.providerInstanceId, model: row.model }),
        row,
      ]),
    );
  });

  const prepareWakes = prepareBotWakes(store, threadManagement);
  const nowIso = Effect.map(DateTime.now, DateTime.formatIso);

  const workerThreadLink = (threadId: string | null, label: string) =>
    threadId === null
      ? "(no worker thread)"
      : environmentId === null
        ? threadId
        : formatThreadLink({ environmentId, threadId: ThreadId.make(threadId) }, label);
  const todayYmd = Effect.map(DateTime.now, (dt) => DateTime.formatIsoDateUtc(dt));
  const newId = (prefix: string) =>
    random.uuidV4().pipe(Effect.map((uuid) => makeShortId(uuid, prefix)));

  const itemWorkerTaskIds = (item: BotItemRecord): ReadonlyArray<string> =>
    item.workerTaskIds && item.workerTaskIds.length > 0
      ? item.workerTaskIds
      : item.workerTaskId
        ? [item.workerTaskId]
        : [];

  const isRunningTaskStatus = (status: BotTaskStatus): boolean =>
    status === "running" || status === "waiting_reply" || status === "stuck";

  const adapterSupportsBotCoordinator = Effect.fn("BotCollabService.adapterSupportsBotCoordinator")(
    function* (instanceId: ProviderInstanceId): Effect.fn.Return<boolean> {
      if (providerAdapters.getMetadata) {
        const meta = yield* providerAdapters
          .getMetadata(instanceId)
          .pipe(Effect.orElseSucceed(() => null));
        if (meta !== null) {
          return meta.capabilities.context.supportsBotCoordinator !== false;
        }
      }
      const adapter = yield* providerAdapters
        .get(instanceId)
        .pipe(Effect.orElseSucceed(() => null));
      if (adapter === null) return false;
      const caps = yield* adapter.getCapabilities().pipe(Effect.orElseSucceed(() => null));
      return caps === null ? true : caps.context.supportsBotCoordinator !== false;
    },
  );

  const pickPrimaryWorkerTask = (
    taskIds: ReadonlyArray<string>,
    taskById: ReadonlyMap<string, BotTaskRecord>,
  ): BotTaskRecord | null => {
    for (let i = taskIds.length - 1; i >= 0; i -= 1) {
      const task = taskById.get(taskIds[i]!);
      if (task && isRunningTaskStatus(task.status)) return task;
    }
    for (let i = taskIds.length - 1; i >= 0; i -= 1) {
      const task = taskById.get(taskIds[i]!);
      if (task && (task.status === "queued" || task.status === "waiting_gate")) return task;
    }
    for (let i = taskIds.length - 1; i >= 0; i -= 1) {
      const task = taskById.get(taskIds[i]!);
      if (task && task.status !== "cancelled") return task;
    }
    return null;
  };

  /** Remembers which Bot turn worked on an Item, so a wrap-up folds exactly those turns. */
  const linkItemToActiveRun = Effect.fn("BotCollabService.linkItemToActiveRun")(function* (
    botId: string,
    itemId: string,
  ) {
    const bot = yield* store.getBot(botId);
    if (!bot) return;
    const shell = yield* threadManagement
      .getThreadShell(ThreadId.make(bot.homeThreadId))
      .pipe(Effect.orElseSucceed(() => null));
    if (shell?.activeRunId == null) return;
    yield* store.linkItemRun({
      botId: bot.id,
      itemId,
      runId: String(shell.activeRunId),
      now: yield* nowIso,
    });
  });

  const OPEN_ITEM_STATES = new Set<BotItemRecord["state"]>(["in_progress", "waiting", "stale"]);

  const boardRejectCount = new Map<string, number>();

  const resolveOptionalBoard = Effect.fn("BotCollabService.resolveOptionalBoard")(function* (
    key: string,
    rawBoard: unknown,
    redact: (text: string) => string,
  ) {
    if (rawBoard === undefined) {
      return { provided: false as const, board: undefined };
    }
    if (rawBoard === null) {
      boardRejectCount.delete(key);
      return { provided: true as const, board: null };
    }
    const validated = validateBotBoard(rawBoard);
    if (validated.ok) {
      boardRejectCount.delete(key);
      return { provided: true as const, board: redactBotBoard(validated.board, redact) };
    }
    const prior = boardRejectCount.get(key) ?? 0;
    if (prior === 0) {
      boardRejectCount.set(key, 1);
      return yield* makeBotCollabError(
        "invalid_request",
        `Invalid board: ${validated.error}. Fix the board JSON once and resubmit, or omit board.`,
      );
    }
    boardRejectCount.delete(key);
    return { provided: true as const, board: null };
  });

  /** What an Item ends with: the newest worker summary on it, as the worker wrote it. */
  const latestItemConclusion = Effect.fn("BotCollabService.latestItemConclusion")(function* (
    item: BotItemRecord,
  ) {
    const tasks: Array<BotTaskRecord> = [];
    for (const id of itemWorkerTaskIds(item)) {
      const task = yield* store.getTask(id);
      if (task?.status === "completed" && task.summary?.trim()) tasks.push(task);
    }
    const newest = tasks.toSorted((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
    return newest?.summary?.trim().slice(0, 2000) ?? null;
  });

  const latestItemBoard = Effect.fn("BotCollabService.latestItemBoard")(function* (
    item: BotItemRecord,
  ) {
    const tasks: Array<BotTaskRecord> = [];
    for (const id of itemWorkerTaskIds(item)) {
      const task = yield* store.getTask(id);
      if (task?.status === "completed" && task.board) tasks.push(task);
    }
    const newest = tasks.toSorted((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
    return newest?.board ?? null;
  });

  /**
   * The Item the owner's quote points at. The owner quoted one of the Bot's earlier messages in
   * the message that started this turn; that message's turn worked on exactly one Item, or none.
   */
  const resolveQuotedItemId = Effect.fn("BotCollabService.resolveQuotedItemId")(function* (
    bot: BotRecord,
    activeRunId: string | null | undefined,
  ) {
    if (activeRunId == null) return null;
    const threadId = ThreadId.make(bot.homeThreadId);
    const turn = yield* threadManagement
      .getThreadRecords(threadId, ["messages"], {
        messageRunIds: [RunId.make(activeRunId)],
        messageRoles: ["user"],
      })
      .pipe(Effect.orElseSucceed(() => null));
    const quotedMessageIds = (turn?.messages ?? []).flatMap((message) =>
      (message.context?.records ?? []).flatMap((record) =>
        record.kind === "response" && "citation" in record ? [record.citation.messageId] : [],
      ),
    );
    if (quotedMessageIds.length === 0) return null;
    const quoted = yield* threadManagement
      .getMessagesById(threadId, quotedMessageIds)
      .pipe(Effect.orElseSucceed(() => null));
    const quotedRunIds = new Set(
      [...(quoted?.values() ?? [])].flatMap((message) =>
        message.runId === null ? [] : [String(message.runId)],
      ),
    );
    if (quotedRunIds.size === 0) return null;
    const itemIds = new Set(
      (yield* store.listItemRunsByBot(bot.id))
        .filter((link) => quotedRunIds.has(link.runId))
        .map((link) => link.itemId),
    );
    const [itemId] = itemIds;
    if (itemId === undefined || itemIds.size > 1) return null;
    const item = yield* store.getItem(itemId);
    return item && item.state !== "dropped" ? item.id : null;
  });

  /**
   * A task that names no Item still belongs to one when it builds on a task of that Item or the
   * owner quoted that Item: a revision is another iteration of the same demand, not a new one.
   */
  const inferTaskItemIds = Effect.fn("BotCollabService.inferTaskItemIds")(function* (input: {
    readonly bot: BotRecord;
    readonly activeRunId: string | null | undefined;
    readonly tasks: ReadonlyArray<{
      readonly title: string;
      readonly alias?: string | undefined;
      readonly itemId?: string | undefined;
      readonly dependsOn?: ReadonlyArray<string> | undefined;
    }>;
  }) {
    const itemIds: Array<string | undefined> = input.tasks.map((task) => task.itemId);
    const indexByAlias = new Map<string, number>();
    for (const [index, task] of input.tasks.entries()) {
      if (task.alias) indexByAlias.set(task.alias, index);
    }
    let quotedItemId: string | null | undefined;
    for (const [index, task] of input.tasks.entries()) {
      if (itemIds[index] !== undefined || isPatrolWorkerTask(task)) continue;
      let inferred: string | undefined;
      for (const dep of task.dependsOn ?? []) {
        const depIndex = indexByAlias.get(dep);
        if (depIndex !== undefined) {
          inferred = itemIds[depIndex];
        } else {
          const linked = yield* store.getItemByWorkerTask(dep);
          if (linked && linked.botId === input.bot.id && linked.state !== "dropped") {
            inferred = linked.id;
          }
        }
        if (inferred !== undefined) break;
      }
      if (inferred === undefined) {
        quotedItemId ??= yield* resolveQuotedItemId(input.bot, input.activeRunId);
        inferred = quotedItemId ?? undefined;
      }
      itemIds[index] = inferred;
    }
    return itemIds;
  });

  const linkTaskToItem = Effect.fn("BotCollabService.linkTaskToItem")(function* (input: {
    readonly botId: string;
    readonly itemId: string;
    readonly taskId: string;
    readonly taskTitle: string;
    readonly autoClose?: boolean | undefined;
    readonly now: string;
  }) {
    const existing = yield* store.getItem(input.itemId);
    if (!existing || existing.botId !== input.botId) {
      return yield* makeBotCollabError(
        "item_not_found",
        `Item ${input.itemId} was not found for this Bot.`,
      );
    }
    if (!OPEN_ITEM_STATES.has(existing.state)) {
      return yield* makeBotCollabError(
        "invalid_state",
        `Item #${existing.number} is already ${existing.state} and cannot take a new worker.`,
      );
    }
    yield* linkItemToActiveRun(existing.botId, existing.id);
    const nextIds = [...new Set([...itemWorkerTaskIds(existing), input.taskId])];
    const taskById = new Map<string, BotTaskRecord>();
    for (const id of nextIds) {
      const task = yield* store.getTask(id);
      if (task) taskById.set(task.id, task);
    }
    const primary = pickPrimaryWorkerTask(nextIds, taskById);
    return yield* store.updateItem({
      itemId: existing.id,
      assigneeType: "worker",
      assigneeLabel: primary?.title ?? input.taskTitle,
      workerTaskId: primary?.id ?? input.taskId,
      workerTaskIds: nextIds,
      autoClose: input.autoClose === true ? true : existing.autoClose,
      now: input.now,
    });
  });

  /**
   * An Item shows one live worker. When that worker ends, the Item goes to another worker still
   * on it, and back to the Bot only when none is left.
   */
  const releaseItemsFromEndedTask = Effect.fn("BotCollabService.releaseItemsFromEndedTask")(
    function* (task: BotTaskRecord, now: string) {
      const run = yield* store.getRun(task.runId);
      const bot = run ? yield* store.getBotByHomeThread(run.coordinatorThreadId) : null;
      if (!bot) return;
      for (const item of yield* store.listOpenItemsForTask({ botId: bot.id, taskId: task.id })) {
        if (item.workerTaskId !== task.id) continue;
        const alive = new Map<string, BotTaskRecord>();
        for (const id of itemWorkerTaskIds(item)) {
          if (id === task.id) continue;
          const other = yield* store.getTask(id);
          if (
            other &&
            (isRunningTaskStatus(other.status) ||
              other.status === "queued" ||
              other.status === "waiting_gate")
          ) {
            alive.set(id, other);
          }
        }
        const next = pickPrimaryWorkerTask([...alive.keys()], alive);
        yield* store.updateItem({
          itemId: item.id,
          assigneeType: next ? "worker" : "bot",
          assigneeLabel: next ? next.title : null,
          ...(next ? { workerTaskId: next.id } : {}),
          now,
        });
      }
    },
  );

  const syncItemsAfterTaskMutation = Effect.fn("BotCollabService.syncItemsAfterTaskMutation")(
    function* (input: {
      readonly coordinatorThreadId: string;
      readonly affectedTaskId: string;
      readonly addTaskId?: string | undefined;
      readonly now: string;
    }) {
      const bot = yield* store.getBotByHomeThread(input.coordinatorThreadId);
      if (!bot || bot.deletedAt !== null) return;
      const items = yield* store.listItemsByBot(bot.id);
      const matched = items.filter((item) =>
        itemWorkerTaskIds(item).includes(input.affectedTaskId),
      );
      if (matched.length === 0) return;

      const taskById = new Map<string, BotTaskRecord>();
      for (const item of matched) {
        const ids = input.addTaskId
          ? [...new Set([...itemWorkerTaskIds(item), input.addTaskId])]
          : [...itemWorkerTaskIds(item)];
        for (const id of ids) {
          if (!taskById.has(id)) {
            const loaded = yield* store.getTask(id);
            if (loaded) taskById.set(loaded.id, loaded);
          }
        }
        const primary = pickPrimaryWorkerTask(ids, taskById);
        yield* store.updateItem({
          itemId: item.id,
          workerTaskIds: ids,
          workerTaskId: primary?.id ?? null,
          assigneeType: primary
            ? "worker"
            : item.assigneeType === "worker"
              ? "bot"
              : item.assigneeType,
          assigneeLabel: primary
            ? primary.title
            : item.assigneeType === "worker"
              ? null
              : item.assigneeLabel,
          bumpMovedAt: false,
          now: input.now,
        });
      }
    },
  );

  // Cache finished task stats keyed by the worker thread's last projection update so late usage writes invalidate it.
  const finishedTaskStats = new Map<
    string,
    { readonly threadUpdatedAtMs: number; readonly stats: BotTaskStats }
  >();
  const readTaskStats = Effect.fn("BotCollabService.readTaskStats")(function* (
    raw: BotCollabSnapshot,
  ) {
    const linked = new Set(raw.items.flatMap((item) => itemWorkerTaskIds(item)));
    // The sidebar's worker rows also show these cards: live workers and the latest run's.
    const latestRunIds = new Set<string>();
    const seenCoordinators = new Set<string>();
    for (const run of raw.runs) {
      if (seenCoordinators.has(run.coordinatorThreadId)) continue;
      seenCoordinators.add(run.coordinatorThreadId);
      latestRunIds.add(run.id);
    }
    const stats: Record<string, BotTaskStats> = {};
    let pricing: BotTaskStatsPricing | undefined;
    let pricingLoaded = false;
    for (const task of raw.tasks) {
      if (task.workerThreadId === null) continue;
      const live =
        task.status !== "completed" && task.status !== "failed" && task.status !== "cancelled";
      if (!linked.has(task.id) && !live && !latestRunIds.has(task.runId)) continue;
      const workerThreadId = ThreadId.make(task.workerThreadId);
      const cached = finishedTaskStats.get(task.id);
      if (cached) {
        const shell = yield* threadManagement
          .getThreadRecords(workerThreadId, [])
          .pipe(Effect.orElseSucceed(() => null));
        if (shell && DateTime.toEpochMillis(shell.thread.updatedAt) === cached.threadUpdatedAtMs) {
          stats[task.id] = cached.stats;
          continue;
        }
      }
      if (!pricingLoaded) {
        pricingLoaded = true;
        if (Option.isSome(usageServiceOption)) {
          pricing = yield* usageServiceOption.value.readPricingRates;
        }
      }
      const records = yield* threadManagement
        .getThreadRecords(workerThreadId, ["providerTurns"])
        .pipe(
          Effect.orElseSucceed(() => null),
          Effect.catchCauseIf(
            (cause) =>
              Cause.prettyErrors(cause).some((error) => error.name === "UnimplementedError"),
            () => Effect.succeed(null),
          ),
        );
      if (!records) continue;
      const next = botTaskStatsFrom(task, records, pricing);
      if (next.endedAt !== null && (next.costUsd !== null || !pricing || pricing.rates.size > 0)) {
        finishedTaskStats.set(task.id, {
          threadUpdatedAtMs: DateTime.toEpochMillis(records.thread.updatedAt),
          stats: next,
        });
      }
      stats[task.id] = next;
    }
    return stats;
  });

  const hydrateSnapshot = Effect.fn("BotCollabService.hydrateSnapshot")(function* (
    raw: BotCollabSnapshot,
  ) {
    const taskStatsByTaskId = yield* readTaskStats(raw);
    const fallbackTimeZone = DateTime.zoneToString(DateTime.zoneMakeLocal());
    const listed = yield* scheduledTasks.list().pipe(
      Effect.orElseSucceed(() => ({
        tasks: [],
        timeZone: fallbackTimeZone,
      })),
    );
    const patrolNextRunByBotId: Record<string, string | null> = {};
    const tidyNextRunByBotId: Record<string, string | null> = {};
    const taskById = new Map(listed.tasks.map((t) => [t.id as string, t]));
    const ownedThreads: Array<BotOwnedThreadRecord> = [...(raw.ownedThreads ?? [])];
    const ownedThreadIds = new Set(ownedThreads.map((entry) => entry.threadId));
    for (const bot of raw.bots) {
      const pTask =
        taskById.get(bot.patrol.taskId ?? `bot-patrol:${bot.id}`) ??
        taskById.get(`bot-patrol:${bot.id}`);
      const tTask =
        taskById.get(bot.tidy.taskId ?? `bot-tidy:${bot.id}`) ?? taskById.get(`bot-tidy:${bot.id}`);
      patrolNextRunByBotId[bot.id] = pTask?.enabled ? (pTask.nextRunAt ?? null) : null;
      tidyNextRunByBotId[bot.id] = tTask?.enabled ? (tTask.nextRunAt ?? null) : null;
      // Upkeep runs before the run rows existed only left their thread bound to the task.
      if (tTask?.threadId && !ownedThreadIds.has(tTask.threadId)) {
        ownedThreadIds.add(tTask.threadId);
        ownedThreads.push({ threadId: tTask.threadId, botId: bot.id, kind: "upkeep" });
      }
    }
    return {
      ...raw,
      ownedThreads,
      patrolNextRunByBotId,
      tidyNextRunByBotId,
      taskStatsByTaskId,
      timeZone: listed.timeZone ?? fallbackTimeZone,
    } satisfies BotCollabSnapshot;
  });

  const updatesPubSub = yield* Effect.acquireRelease(
    PubSub.sliding<BotCollabSnapshot>(64),
    PubSub.shutdown,
  );
  const outboxSemaphore = Semaphore.makeUnsafe(1);
  /** Takeovers whose worker thread could not be read at startup. The watchdog judges them again. */
  const takeoverUnreadIds = new Set<string>();
  /** Takeovers a coordinator is running now. Only that call settles them. */
  const liveTakeoverIds = new Set<string>();
  /** Tasks whose ended turn could not be judged because a read failed. */
  const turnUnreadIds = new Set<string>();
  const withKeyedLock = <A, E, R>(
    locks: Map<string, Semaphore.Semaphore>,
    key: string,
    effect: Effect.Effect<A, E, R>,
  ) => {
    let sem = locks.get(key);
    if (!sem) {
      sem = Semaphore.makeUnsafe(1);
      locks.set(key, sem);
    }
    return sem.withPermits(1)(effect);
  };
  // Held while a write task finalizes or is cancelled in a repo so commits and cancels stay serialized.
  const repoLandLocks = new Map<string, Semaphore.Semaphore>();
  const taskWorktreePathFor = (taskId: string) =>
    BotTaskWorktree.taskWorktreePath(pathService, serverConfig.worktreesDir, taskId);
  /** Merge conflicts a worker already retried once; the next one goes to the coordinator. */
  const mergeConflictTries = new Map<string, number>();
  const taskBaselines = new Map<string, BotRepoWorkspace.RepoDirtyBaseline>();
  const loadTaskBaseline = Effect.fn("BotCollabService.loadTaskBaseline")(function* (
    taskId: string,
  ) {
    const cached = taskBaselines.get(taskId);
    if (cached !== undefined) return cached;
    const raw = yield* store.getTaskWorkspaceBaseline(taskId);
    const parsed = BotRepoWorkspace.deserializeRepoBaseline(raw);
    if (parsed !== null) {
      taskBaselines.set(taskId, parsed);
    }
    return parsed;
  });
  const clearTaskBaseline = Effect.fn("BotCollabService.clearTaskBaseline")(function* (
    taskId: string,
  ) {
    taskBaselines.delete(taskId);
    yield* store.setTaskWorkspaceBaseline({
      taskId,
      baselineJson: null,
      now: yield* nowIso,
    });
  });
  const rollbackAndMaybeClearBaseline = Effect.fn("BotCollabService.rollbackAndMaybeClearBaseline")(
    function* (task: BotTaskRecord) {
      if (!isRepoWriteTask(task) || task.repoPath === null) return;
      const baseline = yield* loadTaskBaseline(task.id);
      if (baseline === null) return;
      const result = yield* withKeyedLock(
        repoLandLocks,
        repoLockKey(task),
        BotRepoWorkspace.rollbackWorkerChanges(gitDriver, fs, pathService, {
          repoPath: task.repoPath,
          baseline,
        }),
      ).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("BotCollabService.rollbackWorkerChanges failed; keeping baseline", {
            taskId: task.id,
            cause: String(cause),
          }).pipe(Effect.as({ ok: false, reverted: [], skippedOwnerFiles: [], failed: [] })),
        ),
      );
      if (result.ok) {
        yield* clearTaskBaseline(task.id);
      } else {
        yield* Effect.logWarning(
          "BotCollabService.rollbackWorkerChanges did not complete cleanly; preserving baseline",
          {
            taskId: task.id,
            failed: result.failed,
          },
        );
      }
    },
  );
  const repoLockKey = (task: BotTaskRecord) => BotRepoWorkspace.repoIdentity(task) ?? task.id;
  const serviceScope = yield* Scope.Scope;
  const pinSemaphore = Semaphore.makeUnsafe(1);
  const runSemaphores = new Map<string, Semaphore.Semaphore>();
  const withRunLock = <A, E, R>(runId: string, effect: Effect.Effect<A, E, R>) => {
    let sem = runSemaphores.get(runId);
    if (!sem) {
      sem = Semaphore.makeUnsafe(1);
      runSemaphores.set(runId, sem);
    }
    return sem.withPermits(1)(effect);
  };

  // Subscribers drop any snapshot whose version they already have, so a publish that changed
  // nothing is skipped before the stats and schedules are read for it.
  let lastPublishedVersion = 0;
  const publishSnapshot = Effect.gen(function* () {
    const raw = yield* store.getSnapshot();
    if (raw.version <= lastPublishedVersion) return;
    const enriched = yield* hydrateSnapshot(raw);
    yield* PubSub.publish(updatesPubSub, enriched);
    lastPublishedVersion = raw.version;
  }).pipe(Effect.ignoreCause({ log: true }));

  const subscribeWithSnapshot: Stream.Stream<BotCollabSnapshot> = Stream.unwrap(
    Effect.gen(function* () {
      const subscription = yield* PubSub.subscribe(updatesPubSub);
      const initial = yield* hydrateSnapshot(yield* store.getSnapshot());
      let lastVersion = initial.version;
      const live = Stream.fromSubscription(subscription).pipe(
        Stream.filter((snapshot) => {
          if (snapshot.version <= lastVersion) return false;
          lastVersion = snapshot.version;
          return true;
        }),
      );
      return Stream.concat(Stream.make(initial), live);
    }),
  );

  const resolveOwningBotForThread = Effect.fn("BotCollabService.resolveOwningBotForThread")(
    function* (threadId: string) {
      const directBot = yield* store.getBotByHomeThread(threadId);
      if (directBot && directBot.deletedAt === null) {
        return { bot: directBot, workerTask: null as BotTaskRecord | null, isSubagent: false };
      }
      const task = yield* store.getTaskByWorkerThread(threadId);
      if (task) {
        const run = yield* store.getRun(task.runId);
        if (run) {
          const coordBot = yield* store.getBotByHomeThread(run.coordinatorThreadId);
          if (coordBot && coordBot.deletedAt === null) {
            return { bot: coordBot, workerTask: task, isSubagent: false };
          }
        }
      }
      // Walk subagent lineage up to 5 hops to catch delegate_task / spawn subagents owned by Bots.
      // A fork or side chat is the owner's own conversation: it never inherits the Bot's access.
      let cursorThreadId = threadId;
      for (let hop = 0; hop < 5; hop++) {
        const shell = yield* threadManagement
          .getThreadShell(ThreadId.make(cursorThreadId))
          .pipe(Effect.orElseSucceed(() => null));
        if (shell?.lineage?.relationshipToParent !== "subagent") break;
        const parentId = shell.lineage.parentThreadId ?? null;
        if (!parentId) break;
        const parentBot = yield* store.getBotByHomeThread(parentId);
        if (parentBot && parentBot.deletedAt === null) {
          return {
            bot: parentBot,
            workerTask: null as BotTaskRecord | null,
            isSubagent: true,
          };
        }
        const parentTask = yield* store.getTaskByWorkerThread(parentId);
        if (parentTask) {
          const run = yield* store.getRun(parentTask.runId);
          if (run) {
            const coordBot = yield* store.getBotByHomeThread(run.coordinatorThreadId);
            if (coordBot && coordBot.deletedAt === null) {
              return { bot: coordBot, workerTask: parentTask, isSubagent: true };
            }
          }
        }
        cursorThreadId = parentId;
      }
      return null;
    },
  );

  const recordVaultSecretUsage = Effect.fn("BotCollabService.recordVaultSecretUsage")(function* (
    bot: BotRecord,
    secretName: string,
    relatedTask: BotTaskRecord | null,
  ) {
    const safeName = BotVault.looksLikeSecretText(secretName)
      ? "secret"
      : secretName.trim() || "secret";
    const homeShell = yield* threadManagement
      .getThreadShell(ThreadId.make(bot.homeThreadId))
      .pipe(Effect.orElseSucceed(() => null));
    const now = yield* nowIso;
    const id = yield* newId("bottl");
    yield* store.insertTimelineRecord({
      id,
      botId: bot.id,
      threadId: bot.homeThreadId,
      kind: "vault_secret",
      anchorRunId: homeShell?.activeRunId ?? null,
      anchorMessageId: null,
      title: relatedTask ? `${relatedTask.title}` : bot.name,
      detail: `Used saved vault secret "${safeName}"`,
      secondaryDetail: null,
      status: "used",
      noActionNeeded: true,
      relatedTaskId: relatedTask?.id ?? null,
      relatedPeerBotId: null,
      relatedPeerRequestId: null,
      relatedBatchId: null,
      lookedAt: null,
      found: null,
      createdAt: now,
      updatedAt: now,
    });
    yield* publishSnapshot;
  });

  const drainVaultLogPass = Effect.gen(function* () {
    const nowMs = yield* Clock.currentTimeMillis;
    const entries = yield* Effect.promise(() => BotVault.drainUsageLog(nowMs));
    if (entries.length === 0) return;
    const activeTasks = yield* store.listActiveTasks();
    const allBots = yield* store.listBots();
    if (allBots.length === 0) return;
    const projectRootByBotId = new Map<string, string>();
    for (const bot of allBots) {
      const pOpt = yield* projects
        .getById(ProjectId.make(bot.projectId))
        .pipe(Effect.orElseSucceed(() => Option.none()));
      if (Option.isSome(pOpt)) {
        projectRootByBotId.set(bot.id, pOpt.value.workspaceRoot);
      }
    }
    for (const entry of entries) {
      let matchedBot: BotRecord | null = null;
      let matchedTask: BotTaskRecord | null = null;
      if (entry.pwd) {
        for (const task of activeTasks) {
          const matchPath = task.worktreePath ?? task.repoPath;
          if (matchPath && entry.pwd.startsWith(matchPath)) {
            const run = yield* store.getRun(task.runId);
            const coordBot = run ? yield* store.getBotByHomeThread(run.coordinatorThreadId) : null;
            if (coordBot) {
              matchedBot = coordBot;
              matchedTask = task;
              break;
            }
          }
        }
        if (!matchedBot) {
          for (const bot of allBots) {
            if (bot.homeDir && entry.pwd.startsWith(bot.homeDir)) {
              matchedBot = bot;
              break;
            }
            const root = projectRootByBotId.get(bot.id);
            if (root && entry.pwd.startsWith(root)) {
              matchedBot = bot;
              // Prefer an unpaused bot with active work if multiple bots share project.
              const shell = yield* threadManagement
                .getThreadShell(ThreadId.make(bot.homeThreadId))
                .pipe(Effect.orElseSucceed(() => null));
              if (shell?.activeRunId !== null) break;
            }
          }
        }
      }
      if (!matchedBot && allBots.length === 1) {
        matchedBot = allBots[0]!;
      }
      if (matchedBot) {
        yield* recordVaultSecretUsage(matchedBot, entry.secretName, matchedTask);
      }
    }
  }).pipe(Effect.ignoreCause({ log: true }));

  BotVault.configure(
    botPaths,
    (threadId) =>
      runPromise(resolveOwningBotForThread(threadId).pipe(Effect.map((owner) => owner !== null))),
    ({ threadId, secretName }) => {
      void runPromise(
        Effect.gen(function* () {
          const owner = yield* resolveOwningBotForThread(threadId);
          if (!owner) return;
          yield* recordVaultSecretUsage(owner.bot, secretName, owner.workerTask);
        }).pipe(Effect.ignoreCause({ log: true })),
      );
    },
  );

  const fileFailure = (action: string) => (cause: unknown) =>
    makeBotCollabError(
      "bot_files_failed",
      `Could not ${action} the Bot's files: ${cause instanceof Error ? cause.message : String(cause)}`,
    );
  yield* Effect.tryPromise({
    try: () => BotHome.installVaultScripts(botPaths),
    catch: fileFailure("install"),
  }).pipe(Effect.ignoreCause({ log: true }));

  const isBotPausedForThread = Effect.fn("BotCollabService.isBotPausedForThread")(function* (
    threadId: string,
  ) {
    const bot = yield* store.getBotByHomeThread(threadId);
    return bot !== null && bot.deletedAt === null && bot.paused;
  });

  const hasUnfinishedWork = Effect.fn("BotCollabService.hasUnfinishedWork")(function* (
    threadId: string,
  ) {
    const run = yield* store.getActiveRunByCoordinator(threadId);
    if (!run) return false;
    const tasks = yield* store.listTasksByRun(run.id);
    return tasks.some((task) => task.status !== "completed" && task.status !== "failed");
  });

  /**
   * One tidy of lines saved before rules and notes were kept apart: a standing rule loses its date,
   * a repeated line is folded into the one it repeats, and a date stuck in the text moves onto the line.
   */
  const normalizeStoredMemory = Effect.fn("BotCollabService.normalizeStoredMemory")(function* (
    bot: BotRecord,
    lines: ReadonlyArray<BotMemoryLineRecord>,
  ) {
    const active = lines.filter((line) => line.kind !== "archived");
    const changes: Array<import("./types.ts").BotMemoryChangeItem> = [];
    const dropped = new Set<string>();
    for (const line of active) {
      if (dropped.has(line.id)) continue;
      const cleaned = BotHome.stripMemoryDatePrefix(line.text);
      const role = line.protectedRule ? "rule" : "note";
      const same = active.find(
        (other) =>
          other.id !== line.id &&
          !dropped.has(other.id) &&
          other.createdAt <= line.createdAt &&
          memoryTextsOverlap(other.text, cleaned),
      );
      if (same) {
        dropped.add(line.id);
        changes.push({
          op: "archive",
          lineId: line.id,
          text: cleaned,
          previousText: line.text,
          previousKind: line.kind,
          previousTopic: line.topic,
          date: line.date,
          reason: "Folded into an earlier line that says the same thing",
        });
        const merged =
          cleaned.length > BotHome.stripMemoryDatePrefix(same.text).length
            ? cleaned
            : BotHome.stripMemoryDatePrefix(same.text);
        if (merged !== same.text) {
          changes.push({
            op: "merge",
            lineId: same.id,
            text: merged,
            previousText: same.text,
            topic: same.topic,
            previousTopic: same.topic,
            date: same.protectedRule ? null : same.date,
          });
        }
        continue;
      }
      const nextDate = role === "rule" ? null : line.date;
      if (cleaned !== line.text || (role === "rule" && line.date !== null)) {
        changes.push({
          op: "edit",
          lineId: line.id,
          text: cleaned,
          previousText: line.text,
          date: nextDate,
        });
      }
    }
    if (changes.length === 0) return lines;
    const now = yield* nowIso;
    const applied = yield* store.applyMemoryChanges({
      batch: {
        id: yield* newId("botbatch"),
        botId: bot.id,
        source: "upkeep",
        summary: "Tidied memory · split rules from notes and folded repeats",
        threadId: bot.homeThreadId,
        runId: null,
        messageId: null,
        changes,
        revertsBatchId: null,
        createdAt: now,
      },
      now,
    });
    yield* publishMemoryLines(bot);
    return applied.lines;
  });

  /** Seeds DB memory lines from disk Markdown files if empty, keeping DB as single source of truth. */
  const ensureMemorySeeded = Effect.fn("BotCollabService.ensureMemorySeeded")(function* (
    bot: BotRecord,
  ) {
    const existing = yield* store.listMemoryLines(bot.id);
    if (existing.length > 0 || !bot.homeDir) return existing;
    const disk = yield* Effect.tryPromise({
      try: () => BotHome.readDiskMemoryForImport(bot.homeDir),
      catch: () => null,
    }).pipe(Effect.orElseSucceed(() => null));
    if (!disk) return existing;
    const now = yield* nowIso;
    const seeded: Array<BotMemoryLineRecord> = [];
    for (const entry of disk.always) {
      seeded.push({
        id: yield* newId("botmem"),
        botId: bot.id,
        kind: "always",
        topic: null,
        topicTitle: null,
        text: entry.text,
        date: entry.date,
        source: "learned",
        protectedRule: entry.protectedRule,
        sourceQuote: null,
        batchId: null,
        createdAt: now,
        updatedAt: now,
        archivedAt: null,
        archiveReason: null,
        archivedFromText: null,
      });
    }
    for (const topic of disk.topics) {
      for (const entry of topic.entries) {
        seeded.push({
          id: yield* newId("botmem"),
          botId: bot.id,
          kind: "topic",
          topic: topic.slug,
          topicTitle: topic.title,
          text: entry.text,
          date: entry.date,
          source: "learned",
          protectedRule: entry.protectedRule,
          sourceQuote: null,
          batchId: null,
          createdAt: now,
          updatedAt: now,
          archivedAt: null,
          archiveReason: null,
          archivedFromText: null,
        });
      }
    }
    for (const entry of disk.archived) {
      seeded.push({
        id: yield* newId("botmem"),
        botId: bot.id,
        kind: "archived",
        topic: null,
        topicTitle: null,
        text: entry.text,
        date: entry.date,
        source: "learned",
        protectedRule: false,
        sourceQuote: null,
        batchId: null,
        createdAt: now,
        updatedAt: now,
        archivedAt: now,
        archiveReason: "Imported from archive.md",
        archivedFromText: entry.text,
      });
    }
    if (seeded.length === 0) return existing;
    const stored = yield* store.seedMemoryLinesIfEmpty(bot.id, seeded);
    yield* publishMemoryLines(bot);
    return stored;
  });

  /**
   * A Bot's working habits are memory lines it and its owner can change, not built-in text. They
   * are added once; the batch marks that, so a default the owner dropped does not come back.
   */
  const ensureDefaultRules = Effect.fn("BotCollabService.ensureDefaultRules")(function* (
    bot: BotRecord,
    locale?: string,
  ) {
    const batchId = `botbatch_defaults_${bot.id}`;
    if (BotHome.defaultRules("en").length === 0) return;
    if ((yield* store.getMemoryBatch(batchId)) !== null) return;
    const soul =
      locale !== undefined || !bot.homeDir
        ? ""
        : yield* Effect.tryPromise({
            try: () => BotHome.readBotFiles(bot.homeDir),
            catch: fileFailure("read"),
          }).pipe(
            Effect.map((files) => files.soul),
            Effect.orElseSucceed(() => ""),
          );
    const now = yield* nowIso;
    yield* store.applyMemoryChanges({
      batch: {
        id: batchId,
        botId: bot.id,
        source: "default",
        summary: "Default rules",
        threadId: bot.homeThreadId,
        runId: null,
        messageId: null,
        changes: BotHome.defaultRules(locale ?? (/[\u4e00-\u9fff]/u.test(soul) ? "zh" : "en")).map(
          (text, index) => ({
            op: "add" as const,
            lineId: `botmem_default${String(index).padStart(2, "0")}_${bot.id}`,
            text,
            date: null,
          }),
        ),
        revertsBatchId: null,
        createdAt: now,
      },
      now,
    });
    yield* publishMemoryLines(bot);
  });

  const makeOutboxInput = Effect.fn("BotCollabService.makeOutboxInput")(function* (input: {
    readonly dedupeKey: string;
    readonly kind: BotOutboxRecord["kind"];
    readonly runId: string;
    readonly taskId?: string | null;
    readonly projectId: string;
    readonly targetThreadId: string;
    readonly senderThreadId?: string | null;
    readonly waitForRunId?: string | null;
    readonly text: string;
    readonly mode: "auto" | "queue";
    readonly createdAt: string;
  }) {
    const uuid = yield* random.uuidV4();
    const nowMs = yield* Clock.currentTimeMillis;
    const prefix = input.kind === "worker_reply" ? "reply" : "wake";
    return {
      id: makeShortId(uuid, "botout"),
      dedupeKey: input.dedupeKey,
      kind: input.kind,
      runId: input.runId,
      taskId: input.taskId ?? null,
      projectId: input.projectId,
      targetThreadId: input.targetThreadId,
      senderThreadId: input.senderThreadId ?? null,
      waitForRunId: input.waitForRunId ?? null,
      text: input.text,
      commandId: CommandId.make(`bot:${prefix}:${uuid}`),
      messageId: MessageId.make(`bot-msg:${prefix}:${uuid}`),
      mode: input.mode,
      nextAttemptAtMs: nowMs,
      createdAt: input.createdAt,
    } satisfies BotCollabStore.NewOutboxInput;
  });

  const makeWorkerFailureOutbox = Effect.fn("BotCollabService.makeWorkerFailureOutbox")(
    function* (input: {
      readonly task: BotTaskRecord;
      readonly run: BotRunRecord;
      readonly failureId: string;
      readonly reason: string;
      readonly nextStep: string;
      readonly now: string;
    }) {
      const { task, run } = input;
      return yield* makeOutboxInput({
        dedupeKey: `fail:${task.id}:${task.dispatchId ?? input.failureId}`,
        kind: "coordinator_wake",
        runId: run.id,
        taskId: task.id,
        projectId: run.projectId,
        targetThreadId: run.coordinatorThreadId,
        senderThreadId: task.workerThreadId,
        text: [
          "[Bot Worker Failed]",
          `Task: ${task.id} (${task.title})`,
          `Model: ${task.providerInstanceId ?? "?"} / ${task.model ?? "?"}`,
          `Reason: ${input.reason}`,
          input.nextStep,
        ].join("\n"),
        mode: "queue",
        createdAt: input.now,
      });
    },
  );

  /**
   * A successful read of a missing or deleted thread is absent. A failed read is unread.
   * `getThreadShell` returns null when the row is gone; it fails with `OrchestratorProjectionError`
   * when the read itself fails. `getThreadRecords` fails for both, so callers use it only after a
   * present shell and treat a failure as unread.
   */
  const readThreadShell = (threadId: string) =>
    threadManagement.getThreadShell(ThreadId.make(threadId)).pipe(
      Effect.map((shell) =>
        shell === null ? ({ _tag: "absent" } as const) : { _tag: "present" as const, shell },
      ),
      Effect.orElseSucceed(() => ({ _tag: "unread" }) as const),
    );

  const readThreadRecords = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.map((value) => ({ _tag: "present" as const, value })),
      Effect.orElseSucceed(() => ({ _tag: "unread" as const })),
    );

  const isPermanentDeliveryCause = (cause: Cause.Cause<unknown>): boolean => {
    const error = Cause.squash(cause);
    if (typeof error !== "object" || error === null || !("_tag" in error)) return false;
    const tag = (error as { readonly _tag: unknown })._tag;
    return (
      tag === "ThreadManagementThreadNotFoundError" || tag === "ThreadManagementThreadArchivedError"
    );
  };

  const settleStoppingTakeover = Effect.fn("BotCollabService.settleStoppingTakeover")(function* (
    task: BotTaskRecord,
    now: string,
  ) {
    if (task.workerThreadId !== null) {
      const read = yield* readThreadShell(task.workerThreadId);
      if (read._tag === "unread") return "unread" as const;
      const shell = read._tag === "present" ? read.shell : null;
      if (shell !== null && shell.deletedAt === null && shell.activeRunId !== null) {
        yield* store.clearTakeover(task.id);
        return "active" as const;
      }
    }
    if (task.dispatchId !== null) {
      yield* store.releaseTakeoverForRelaunch({
        taskId: task.id,
        expectedDispatchId: task.dispatchId,
        spec: withTakeoverSpec(
          task.spec,
          "The previous takeover was interrupted by a restart. Continue in this same folder.",
        ),
        now,
      });
      return "relaunched" as const;
    }
    yield* store.clearTakeover(task.id);
    return "cleared" as const;
  });

  const flushOutbox = Effect.gen(function* () {
    const deadWakeThreadIds = yield* outboxSemaphore.withPermits(1)(
      Effect.gen(function* () {
        const nowMs = yield* Clock.currentTimeMillis;
        const pending = yield* store.listPendingOutbox(nowMs);
        if (pending.length === 0) return [] as Array<string>;

        const now = yield* nowIso;
        const WORKER_DONE_BATCH_MAX_WAIT_MS = 5 * 60 * 1000;
        const wakesByRunId = new Map<string, Array<(typeof pending)[number]>>();
        for (const item of pending) {
          if (item.kind !== "coordinator_wake" || item.runId === null) continue;
          const group = wakesByRunId.get(item.runId);
          if (group) group.push(item);
          else wakesByRunId.set(item.runId, [item]);
        }
        const deferredBatchRunIds = new Set<string>();
        for (const [runId, group] of wakesByRunId) {
          let allNormalCompletions = true;
          let earliestCreatedAtMs = Number.POSITIVE_INFINITY;
          for (const wake of group) {
            if (wake.taskId === null || !wake.dedupeKey.startsWith("done:")) {
              allNormalCompletions = false;
              break;
            }
            const wakeTask = yield* store.getTask(wake.taskId);
            if (
              wakeTask === null ||
              wakeTask.status !== "completed" ||
              wakeTask.needsCoordinator === true ||
              isPatrolWorkerTask(wakeTask)
            ) {
              allNormalCompletions = false;
              break;
            }
            const createdMs = Date.parse(wake.createdAt);
            if (Number.isFinite(createdMs) && createdMs < earliestCreatedAtMs) {
              earliestCreatedAtMs = createdMs;
            }
          }
          if (!allNormalCompletions) continue;
          if (
            Number.isFinite(earliestCreatedAtMs) &&
            nowMs - earliestCreatedAtMs >= WORKER_DONE_BATCH_MAX_WAIT_MS
          ) {
            continue;
          }
          const runTasks = yield* store.listTasksByRun(runId);
          if (runTasks.some((t) => t.status === "running" || t.status === "stuck")) {
            deferredBatchRunIds.add(runId);
          }
        }
        const deadThreads = new Set<string>();
        const giveUpOrRetry = Effect.fn("BotCollabService.giveUpOrRetry")(function* (
          item: (typeof pending)[number],
          errMsg: string,
          permanent: boolean,
        ) {
          if (permanent || item.attempts >= 12) {
            yield* store.markOutboxDead(item.id, errMsg);
            if (item.kind === "coordinator_wake") deadThreads.add(item.targetThreadId);
            return;
          }
          const backoffMs = Math.min(60_000, 1_500 * 2 ** Math.min(item.attempts, 5));
          yield* store.markOutboxRetry(item.id, errMsg, nowMs + backoffMs);
        });
        for (const item of pending) {
          if (
            item.kind === "coordinator_wake" &&
            item.runId !== null &&
            deferredBatchRunIds.has(item.runId)
          ) {
            continue;
          }
          if (item.kind === "worker_reply" && item.taskId !== null) {
            const task = yield* store.getTask(item.taskId);
            if (
              !task ||
              task.status === "completed" ||
              task.status === "failed" ||
              task.status === "cancelled" ||
              !workIsWithWorker(task)
            ) {
              yield* store.markOutboxDead(item.id, "Worker task is already settled.");
              continue;
            }
          }

          const read = yield* readThreadShell(item.targetThreadId);
          if (read._tag === "unread") {
            yield* giveUpOrRetry(item, "Could not read the target thread.", false);
            continue;
          }
          const shell = read._tag === "present" ? read.shell : null;
          if (shell === null || shell.deletedAt !== null || shell.archivedAt !== null) {
            yield* store.markOutboxDead(
              item.id,
              `Target thread ${item.targetThreadId} is no longer available.`,
            );
            if (item.kind === "coordinator_wake") deadThreads.add(item.targetThreadId);
            continue;
          }

          if (
            item.kind === "worker_reply" &&
            item.waitForRunId !== null &&
            shell.activeRunId === item.waitForRunId
          ) {
            continue;
          }

          if (item.kind === "coordinator_wake" && !item.sendAttempted) {
            const live = yield* prepareWakes([
              { id: MessageId.make(item.messageId), text: item.text },
            ]);
            if (live.size === 0) {
              yield* store.markOutboxDead(item.id, "Bot wake was superseded.");
              deadThreads.add(item.targetThreadId);
              continue;
            }
          }
          if (
            item.kind === "coordinator_wake" &&
            !item.sendAttempted &&
            shell.activeRunId === null &&
            (yield* selectHomeTurnFallback({
              threadId: shell.id,
              projectId: shell.projectId,
              selection: shell.modelSelection,
            })) === "unavailable"
          ) {
            yield* store.markOutboxRetry(
              item.id,
              "No Bot model is currently available.",
              nowMs + 60_000,
            );
            continue;
          }
          const text = yield* store.claimOutboxSend(item.id);
          if (text === null) continue;

          const sendExit = yield* threadManagement
            .sendToThread({
              projectId: ProjectId.make(item.projectId),
              commandId: CommandId.make(item.commandId),
              threadId: ThreadId.make(item.targetThreadId),
              ...(item.senderThreadId
                ? { senderThreadId: ThreadId.make(item.senderThreadId) }
                : {}),
              messageId: MessageId.make(item.messageId),
              text,
              attachments: [],
              mode: item.mode,
              createdBy: "agent",
              creationSource: "mcp",
            })
            .pipe(Effect.exit);

          if (sendExit._tag === "Success") {
            yield* store.markOutboxDelivered(item.id, now);
            if (item.kind === "coordinator_wake" && item.taskId !== null) {
              const linkedItem = yield* store.getItemByWorkerTask(item.taskId);
              if (linkedItem && linkedItem.state !== "dropped") {
                yield* store.linkItemRun({
                  botId: linkedItem.botId,
                  itemId: linkedItem.id,
                  runId: String(sendExit.value.run.id),
                  now,
                });
              }
            }
          } else {
            yield* giveUpOrRetry(
              item,
              String(sendExit.cause),
              isPermanentDeliveryCause(sendExit.cause),
            );
          }
        }
        return [...deadThreads];
      }),
    );
    for (const threadId of deadWakeThreadIds) {
      yield* maybeRunPendingWrapUpByThread(threadId);
    }
  }).pipe(Effect.ignoreCause({ log: true }));

  const checkOutboxQueue = Effect.fn("BotCollabService.checkOutboxQueue")(
    function* () {
      const now = yield* DateTime.now;
      const checkedAt = DateTime.formatIso(now);
      const before = DateTime.formatIso(
        DateTime.subtract(now, { minutes: OUTBOX_QUEUE_STALL_MINUTES }),
      );
      for (const check of yield* store.listStalledOutbox(before)) {
        if (check.alreadyNoticed) {
          yield* store.markOutboxQueueNoticed(check.id, checkedAt);
          continue;
        }
        const id = `${OUTBOX_QUEUE_NOTICE_PREFIX}${check.id}`;
        const noticeThreadId = ThreadId.make(check.noticeThreadId);
        const noticeRunId = check.noticeRunId === null ? null : RunId.make(check.noticeRunId);
        const taskLabel = check.taskId === null ? "" : ` for task ${check.taskId}`;
        const committed = yield* eventSink
          .writeIfRunCurrent({
            threadId: ThreadId.make(check.targetThreadId),
            runId: RunId.make(check.queuedRunId),
            activeAttemptId: RunAttemptId.make(check.activeAttemptId),
            expectedStatus: "queued",
            events: [
              {
                id: EventId.make(id),
                type: "turn-item.updated",
                threadId: noticeThreadId,
                ...(noticeRunId === null ? {} : { runId: noticeRunId }),
                occurredAt: now,
                payload: {
                  id: TurnItemId.make(id),
                  threadId: noticeThreadId,
                  runId: noticeRunId,
                  nodeId: null,
                  providerThreadId: null,
                  providerTurnId: null,
                  nativeItemRef: null,
                  parentItemId: null,
                  ordinal: 0,
                  status: "completed",
                  title: "Bot message stuck in queue",
                  startedAt: now,
                  completedAt: now,
                  updatedAt: now,
                  type: "system_notice",
                  level: "warning",
                  message: `A Bot message${taskLabel} has been queued for at least ${OUTBOX_QUEUE_STALL_MINUTES} minutes. Its turn has not started.`,
                },
              },
            ],
          })
          .pipe(
            Effect.map((result) => result.committed),
            Effect.tapError((error) =>
              Effect.logWarning("Could not record a queued Bot message notice", {
                outboxId: check.id,
                error,
              }),
            ),
            Effect.orElseSucceed(() => false),
          );
        if (committed) yield* store.markOutboxQueueNoticed(check.id, checkedAt);
      }
    },
    Effect.ignoreCause({ log: true }),
  );

  const enqueueWake = Effect.fn("BotCollabService.enqueueWake")(function* (input: {
    readonly run: BotRunRecord;
    readonly taskId?: string | null;
    readonly text: string;
    readonly dedupeKey: string;
    readonly senderThreadId?: string | null;
  }) {
    const outbox = yield* makeOutboxInput({
      dedupeKey: input.dedupeKey,
      kind: "coordinator_wake",
      runId: input.run.id,
      taskId: input.taskId ?? null,
      projectId: input.run.projectId,
      targetThreadId: input.run.coordinatorThreadId,
      senderThreadId: input.senderThreadId ?? null,
      text: input.text,
      mode: "queue",
      createdAt: yield* nowIso,
    });
    yield* store.enqueueOutbox(outbox);
  });

  const enqueueAndFlushWake = Effect.fn("BotCollabService.enqueueAndFlushWake")(function* (
    input: Parameters<typeof enqueueWake>[0],
  ) {
    yield* enqueueWake(input);
    yield* flushOutbox;
  });

  /**
   * An event the owner already sees on screen and the Bot need not act on: one line kept for the
   * Bot's next turn instead of a wake, plus an optional notice row in its conversation. A repeated
   * key records nothing and returns false.
   */
  const recordQuiet = Effect.fn("BotCollabService.recordQuiet")(function* (input: {
    readonly threadId: string;
    readonly dedupeKey: string;
    readonly line: string;
    readonly notice?:
      | {
          readonly title: string;
          readonly detail?: string | null | undefined;
          readonly status: "info" | "warn" | "failed";
          readonly taskId?: string | null | undefined;
          readonly kind?: "renamed" | undefined;
          readonly secondaryDetail?: string | null | undefined;
        }
      | undefined;
  }) {
    const now = yield* nowIso;
    const inserted = yield* store.addQuietEvent({
      id: yield* newId("botq"),
      threadId: input.threadId,
      dedupeKey: input.dedupeKey,
      text: clipText(input.line, 240),
      createdAt: now,
    });
    if (!inserted) return false;
    if (input.notice) {
      const bot = yield* store.getBotByHomeThread(input.threadId);
      if (bot && bot.deletedAt === null) {
        yield* store.insertTimelineRecord({
          id: yield* newId("bottl"),
          botId: bot.id,
          threadId: input.threadId,
          kind: input.notice.kind ?? "notice",
          anchorRunId: null,
          anchorMessageId: null,
          title: input.notice.title,
          detail: input.notice.detail ?? null,
          secondaryDetail: input.notice.secondaryDetail ?? null,
          status: input.notice.status,
          noActionNeeded: true,
          relatedTaskId: input.notice.taskId ?? null,
          relatedPeerBotId: null,
          relatedPeerRequestId: null,
          relatedBatchId: null,
          lookedAt: null,
          found: null,
          createdAt: now,
          updatedAt: now,
        });
      }
    }
    yield* publishSnapshot;
    return true;
  });

  /**
   * Tells the Bot that handed a job over how it ended. The lead is woken, because it is running
   * the job across Bots; a peer only reads it with its next turn, since the job stopped being its.
   */
  const reportHandoverClosed = Effect.fn("BotCollabService.reportHandoverClosed")(
    function* (item: BotItemRecord) {
      if (item.origin !== "handover" || item.sourceBotId === null) return;
      if (item.state !== "done" && item.state !== "dropped") return;
      const source = yield* store.getBot(item.sourceBotId);
      const owner = yield* store.getBot(item.botId);
      if (!source || source.deletedAt !== null || !owner) return;
      const outcome = item.state === "done" ? "finished" : "dropped";
      const result = clipText((item.conclusion ?? item.closeNote ?? "").trim(), 600);
      const closedKey = `handover-closed:${item.id}:${item.closedAt ?? item.updatedAt}`;
      if (source.role !== "lead" || source.paused) {
        yield* recordQuiet({
          threadId: source.homeThreadId,
          dedupeKey: closedKey,
          line: `${owner.name} ${outcome} the job you handed over ("${item.title}").${result ? ` ${result}` : ""}`,
        });
        return;
      }
      yield* threadManagement
        .sendToThread({
          projectId: ProjectId.make(source.projectId),
          commandId: CommandId.make(`bot:${closedKey}`),
          threadId: ThreadId.make(source.homeThreadId),
          senderThreadId: ThreadId.make(owner.homeThreadId),
          messageId: MessageId.make(`bot-msg:${closedKey}`),
          text: `[Handover ${outcome} by ${owner.name}]\nJob: ${item.title}\nItem on its plate: #${item.number} [${item.id}]\nResult: ${result || "(no note left)"}\n\nThis is the whole report. Carry on with whatever depended on it; ask ${owner.name} with \`bot_peer\` only if the result is not enough.`,
          attachments: [],
          mode: "queue",
          createdBy: "agent",
          creationSource: "mcp",
        })
        .pipe(Effect.retry({ times: 2 }));
    },
    Effect.ignoreCause({ log: true }),
  );

  const resolveTargetConfiguration = Effect.fn("BotCollabService.resolveTargetConfiguration")(
    function* (input: {
      readonly projectId: ProjectId;
      readonly coordinatorSelection: ModelSelection;
      readonly parentRuntimeMode: RuntimeMode;
      readonly parentInteractionMode: ProviderInteractionMode;
      readonly target: BotTaskTarget | null;
    }): Effect.fn.Return<
      {
        readonly modelSelection: ModelSelection;
        readonly runtimeMode: RuntimeMode;
        readonly interactionMode: ProviderInteractionMode;
        readonly supportedRuntimeModes: ReadonlyArray<RuntimeMode> | undefined;
      },
      BotCollabError
    > {
      const providers = yield* providersRegistry.getProviders;
      const capableIds = yield* providerAdapters.list().pipe(Effect.map((ids) => new Set(ids)));

      let provider: ServerProvider | undefined;
      if (input.target?.providerInstanceId) {
        provider = providers.find((entry) => entry.instanceId === input.target?.providerInstanceId);
        if (!provider) {
          return yield* makeBotCollabError(
            "provider_unavailable",
            `Provider instance ${input.target.providerInstanceId} was not found.`,
          );
        }
      } else if (input.target?.driverKind) {
        const driver = ProviderDriverKind.make(input.target.driverKind);
        const candidates = providers.filter(
          (entry) =>
            entry.driver === driver &&
            entry.enabled &&
            entry.installed &&
            entry.auth.status !== "unauthenticated" &&
            isProviderAvailable(entry) &&
            capableIds.has(entry.instanceId),
        );
        for (const candidate of candidates) {
          const enabledForProject = yield* threadManagement
            .isProviderInstanceEnabledForProject({
              projectId: input.projectId,
              instanceId: candidate.instanceId,
            })
            .pipe(Effect.orElseSucceed(() => false));
          if (enabledForProject) {
            provider = candidate;
            break;
          }
        }
        if (!provider) {
          return yield* makeBotCollabError(
            "provider_unavailable",
            `No available provider instance for driver ${input.target.driverKind}.`,
          );
        }
      } else {
        provider = providers.find(
          (entry) => entry.instanceId === input.coordinatorSelection.instanceId,
        );
      }

      if (
        !provider ||
        !provider.enabled ||
        !provider.installed ||
        provider.auth.status === "unauthenticated" ||
        !isProviderAvailable(provider) ||
        !capableIds.has(provider.instanceId)
      ) {
        return yield* makeBotCollabError(
          "provider_unavailable",
          `Target provider ${provider?.instanceId ?? input.coordinatorSelection.instanceId} is unavailable.`,
        );
      }

      const enabledForProject = yield* threadManagement
        .isProviderInstanceEnabledForProject({
          projectId: input.projectId,
          instanceId: provider.instanceId,
        })
        .pipe(Effect.orElseSucceed(() => false));
      if (!enabledForProject) {
        return yield* makeBotCollabError(
          "provider_unavailable",
          `Provider instance ${provider.instanceId} is not enabled for this project.`,
        );
      }

      const model =
        input.target?.model ??
        (provider.instanceId === input.coordinatorSelection.instanceId
          ? input.coordinatorSelection.model
          : provider.models[0]?.slug);
      if (!model) {
        return yield* makeBotCollabError(
          "model_unavailable",
          `Provider ${provider.instanceId} has no model available.`,
        );
      }
      if (
        input.target?.model !== undefined &&
        provider.models.length > 0 &&
        !provider.models.some((m) => m.slug === model)
      ) {
        return yield* makeBotCollabError(
          "model_unavailable",
          `Model ${model} is not advertised by provider ${provider.instanceId}.`,
        );
      }

      const advertised = provider.models.find((m) => m.slug === model);
      const descriptors = advertised?.capabilities?.optionDescriptors;
      const requestedOptions = withLegacyUltracodeEffort(descriptors, input.target?.options);
      if (requestedOptions !== undefined) {
        const problems = invalidOptionSelections(requestedOptions, descriptors);
        if (problems.length > 0) {
          return yield* makeBotCollabError(
            "invalid_request",
            `Model ${model} on provider ${provider.instanceId} rejected options: ${problems.join(" ")}`,
          );
        }
        yield* refuseAgentModePick({
          callerRuntimeMode: input.parentRuntimeMode,
          picked: requestedOptions,
          descriptors: descriptors ?? [],
          held:
            provider.instanceId === input.coordinatorSelection.instanceId
              ? input.coordinatorSelection.options
              : undefined,
        }).pipe(Effect.mapError((err) => makeBotCollabError(err.code, err.message)));
      }

      const sameModelAsParent =
        provider.instanceId === input.coordinatorSelection.instanceId &&
        model === input.coordinatorSelection.model;
      let options = sameModelAsParent
        ? knownOptions(
            withLegacyUltracodeEffort(descriptors, input.coordinatorSelection.options),
            descriptors,
          )
        : undefined;
      if (requestedOptions !== undefined) {
        const merged = new Map(
          (requestedOptions.length === 0 ? [] : (options ?? [])).map((selection) => [
            selection.id,
            selection,
          ]),
        );
        for (const selection of requestedOptions) {
          merged.set(selection.id, selection);
        }
        options = [...merged.values()];
      }

      const modelSelection: ModelSelection = {
        instanceId: provider.instanceId,
        model,
        ...(options !== undefined && options.length > 0 ? { options } : {}),
      };

      const runtimeMode = yield* resolveRuntimeMode(
        input.parentRuntimeMode,
        input.target?.runtimeMode,
        {
          modelSelection,
          supportedRuntimeModes: provider.supportedRuntimeModes,
        },
      ).pipe(Effect.mapError((err) => makeBotCollabError(err.code, err.message)));

      const interactionMode = yield* resolveInteractionMode(
        input.parentInteractionMode,
        input.target?.interactionMode,
      ).pipe(Effect.mapError((err) => makeBotCollabError(err.code, err.message)));

      const allProviderDescriptors = providerOptionDescriptors(provider);
      if (requestedOptions !== undefined && allProviderDescriptors.length > 0 && !descriptors) {
        yield* refuseAgentModePick({
          callerRuntimeMode: runtimeMode,
          picked: requestedOptions,
          descriptors: allProviderDescriptors,
          held:
            provider.instanceId === input.coordinatorSelection.instanceId
              ? input.coordinatorSelection.options
              : undefined,
        }).pipe(Effect.mapError((err) => makeBotCollabError(err.code, err.message)));
      }

      return {
        modelSelection,
        runtimeMode,
        interactionMode,
        supportedRuntimeModes: provider.supportedRuntimeModes,
      };
    },
  );

  const modelUnavailableReason = Effect.fn("BotCollabService.modelUnavailableReason")(function* (
    projectId: ProjectId,
    selection: ModelSelection,
    requireTextGeneration = false,
  ) {
    const provider = (yield* providersRegistry.getProviders).find(
      (entry) => entry.instanceId === selection.instanceId,
    );
    if (provider === undefined) return "its provider was removed";
    if (
      !provider.enabled ||
      !provider.installed ||
      !(yield* providerAdapters.list()).includes(provider.instanceId)
    ) {
      return "its provider is turned off or not installed";
    }
    if (provider.auth.status === "unauthenticated") return "its provider is signed out";
    if (!isProviderAvailable(provider)) return "its provider is unavailable right now";
    const enabledForProject = yield* threadManagement
      .isProviderInstanceEnabledForProject({ projectId, instanceId: provider.instanceId })
      .pipe(Effect.orElseSucceed(() => false));
    if (!enabledForProject) return "its provider is not enabled for this project";
    const model = provider.models.find((entry) => entry.slug === selection.model);
    if (provider.models.length > 0 && model === undefined) {
      return "the provider no longer offers this model";
    }
    if (
      requireTextGeneration &&
      (!isProviderTextGenerationCapable(provider) || model?.supportsTextGeneration === false)
    ) {
      return "this model does not support text generation";
    }
    return null;
  });

  const selectBotFallback = Effect.fn("BotCollabService.selectBotFallback")(function* (input: {
    readonly bot: BotRecord;
    readonly projectId: ProjectId;
    readonly selection: ModelSelection;
    readonly startupFailed?: boolean;
    readonly preferred?: ModelSelection;
    readonly excluded?: ReadonlyArray<string>;
    readonly requireTextGeneration?: boolean;
  }) {
    const { bot, projectId, selection, startupFailed, requireTextGeneration } = input;
    if (
      !startupFailed &&
      (yield* modelUnavailableReason(projectId, selection, requireTextGeneration)) === null
    ) {
      return null;
    }
    const defaults = yield* readGlobalDefaults;
    const providers = yield* providersRegistry.getProviders;
    const sameProvider = providers.find((provider) => provider.instanceId === selection.instanceId);
    const candidates = [
      input.preferred ?? null,
      bot.workerModelSelection,
      defaults.workerModelSelection,
      ...(sameProvider?.models.map((model) => ({
        instanceId: selection.instanceId,
        model: model.slug,
      })) ?? []),
    ];
    const seen = new Set([workerModelKey(selection), ...(input.excluded ?? [])]);
    const cooldowns = yield* activeCooldownMap;
    for (const candidate of candidates) {
      if (candidate === null) continue;
      const key = workerModelKey(candidate);
      if (seen.has(key) || (candidate !== input.preferred && cooldowns.has(key))) continue;
      seen.add(key);
      if ((yield* modelUnavailableReason(projectId, candidate, requireTextGeneration)) === null) {
        return candidate;
      }
    }
    return null;
  });

  const selectHomeTurnFallback: BotTurnPolicy["selectFallback"] = Effect.fn(
    "BotCollabService.selectHomeTurnFallback",
  )(function* (input) {
    const bot = yield* rawStore.getBotByHomeThread(input.threadId);
    if (bot === null || bot.deletedAt !== null) return null;
    if (
      input.startupFailed !== true &&
      (yield* modelUnavailableReason(input.projectId, input.selection)) === null
    )
      return null;
    return (yield* selectBotFallback({ ...input, bot, startupFailed: true })) ?? "unavailable";
  });

  yield* threadManagement.registerBotTurnPolicy({
    selectFallback: selectHomeTurnFallback,
    prepareWakes,
  });

  const pickWorkerDefault = Effect.fn("BotCollabService.pickWorkerDefault")(function* (input: {
    readonly projectId: ProjectId;
    readonly saved: ModelSelection | null;
    readonly session: ModelSelection;
  }) {
    const { saved, session } = input;
    if (saved === null) return { selection: session, fallback: null };
    const reason = yield* modelUnavailableReason(input.projectId, saved);
    if (reason === null) return { selection: saved, fallback: null };
    return { selection: session, fallback: { from: saved, reason } };
  });

  const buildWorkerModelQueue = Effect.fn("BotCollabService.buildWorkerModelQueue")(
    function* (input: {
      readonly projectId: ProjectId;
      readonly saved: ModelSelection | null;
      readonly session: ModelSelection;
      readonly routed: ReadonlyArray<ModelSelection>;
    }) {
      const workerDefault = yield* pickWorkerDefault(input);
      const unavailableKey = workerDefault.fallback && workerModelKey(workerDefault.fallback.from);
      const routed = yield* Effect.filter(input.routed, (selection) =>
        workerModelKey(selection) === unavailableKey
          ? Effect.succeed(false)
          : modelUnavailableReason(input.projectId, selection).pipe(
              Effect.map((reason) => reason === null),
            ),
      );
      const first = input.saved === null ? null : workerDefault.selection;
      return {
        workerDefault,
        selections: fallbackModelQueue(first, routed, input.session),
      };
    },
  );

  type WorkerCandidate =
    | {
        readonly kind: "target";
        readonly key: string;
        readonly selection: ModelSelection | null;
        readonly base: ModelSelection;
        readonly target: BotTaskTarget;
      }
    | {
        readonly kind: "queue";
        readonly key: string;
        readonly selection: ModelSelection;
      };

  function orderUntriedCandidates(
    candidates: ReadonlyArray<WorkerCandidate>,
    triedKeys: ReadonlyArray<string>,
    preferQueueOrder = false,
  ): ReadonlyArray<WorkerCandidate> {
    const triedSet = new Set(triedKeys);
    const lastTriedKey = preferQueueOrder ? undefined : triedKeys.at(-1);
    const lastIdx =
      lastTriedKey === undefined ? -1 : candidates.findIndex((c) => c.key === lastTriedKey);
    const ordered =
      lastIdx >= 0
        ? [...candidates.slice(lastIdx + 1), ...candidates.slice(0, lastIdx + 1)]
        : candidates;
    return ordered.filter((c) => !triedSet.has(c.key));
  }

  function selectCandidateFromCooldowns(
    orderedUntried: ReadonlyArray<WorkerCandidate>,
    cooldowns: ReadonlyMap<string, BotModelCooldownRecord>,
  ):
    | {
        readonly kind: "ready";
        readonly candidate: WorkerCandidate;
        readonly skipped: ReadonlyArray<{
          readonly candidate: WorkerCandidate;
          readonly cooldown: BotModelCooldownRecord;
        }>;
      }
    | {
        readonly kind: "wait_cooldown";
        readonly candidate: WorkerCandidate;
        readonly wakeAtMs: number;
      }
    | { readonly kind: "exhausted" } {
    const picked = pickReadyFromCooldowns(
      orderedUntried,
      (key) => cooldowns.get(key)?.cooldownUntilMs,
    );
    if (picked.kind === "exhausted") return { kind: "exhausted" };
    if (picked.kind === "wait_cooldown") {
      return { kind: "wait_cooldown", candidate: picked.item, wakeAtMs: picked.wakeAtMs };
    }
    return {
      kind: "ready",
      candidate: picked.item,
      skipped: picked.skipped.flatMap((candidate) => {
        const cooldown = cooldowns.get(candidate.key);
        return cooldown ? [{ candidate, cooldown }] : [];
      }),
    };
  }

  const buildWorkerCandidates = Effect.fn("BotCollabService.buildWorkerCandidates")(
    function* (input: {
      readonly projectId: ProjectId;
      readonly task: BotTaskRecord;
      readonly saved: ModelSelection | null;
      readonly session: ModelSelection;
      readonly isBotOwner: boolean;
      readonly patrolBot?: BotRecord;
      readonly parentRuntimeMode: RuntimeMode;
      readonly parentInteractionMode: ProviderInteractionMode;
    }) {
      const { task } = input;
      if (input.patrolBot && isPatrolWorkerTask(task)) {
        const requested = input.saved ?? input.session;
        const tried = task.modelTried ?? [];
        const failed =
          task.providerInstanceId && task.model
            ? { instanceId: ProviderInstanceId.make(task.providerInstanceId), model: task.model }
            : requested;
        const requestedAvailable =
          !tried.includes(workerModelKey(requested)) &&
          (yield* modelUnavailableReason(input.projectId, requested)) === null;
        const selection = tried.length > 0 ? failed : requested;
        const fallback = yield* selectBotFallback({
          bot: input.patrolBot,
          projectId: input.projectId,
          selection,
          startupFailed: true,
          excluded: tried,
        });
        const choices = [requestedAvailable ? requested : null, fallback].filter(
          (model): model is ModelSelection => model !== null,
        );
        const candidates: Array<WorkerCandidate> = choices.map((selection) => ({
          kind: "queue",
          key: workerModelKey(selection),
          selection,
        }));
        return { candidates, preferQueueOrder: true };
      }
      const table = input.isBotOwner
        ? yield* loadBotModelRouting(fs, pathService, serverConfig.stateDir)
        : null;
      const routed =
        table !== null ? routedModelsFor(table, task.kind ?? classifyBotTask(table, task)) : [];
      const target =
        input.isBotOwner && task.target ? { ...task.target, runtimeMode: undefined } : task.target;
      const hasTarget =
        target !== null &&
        (target.model !== undefined ||
          target.providerInstanceId !== undefined ||
          target.driverKind !== undefined ||
          target.options !== undefined);
      const { workerDefault, selections } = yield* buildWorkerModelQueue({
        projectId: input.projectId,
        saved: input.isBotOwner ? input.saved : null,
        session: input.session,
        routed,
      });

      const candidates: Array<WorkerCandidate> = [];
      let preferQueueOrder = workerDefault.fallback !== null;
      let fallbackSelections = selections;
      if (hasTarget) {
        const base = workerDefault.selection;
        const resolved = yield* resolveTargetConfiguration({
          projectId: input.projectId,
          coordinatorSelection: base,
          parentRuntimeMode: input.parentRuntimeMode,
          parentInteractionMode: input.parentInteractionMode,
          target,
        }).pipe(Effect.result);
        if (Result.isSuccess(resolved)) {
          const selection = resolved.success.modelSelection;
          candidates.push({
            kind: "target",
            key: workerModelKey(selection),
            selection,
            base,
            target,
          });
        } else if (
          !input.isBotOwner ||
          (resolved.failure.code !== "provider_unavailable" &&
            resolved.failure.code !== "model_unavailable")
        ) {
          candidates.push({ kind: "target", key: "__target__", selection: null, base, target });
        } else if (input.saved === null) {
          preferQueueOrder = true;
          fallbackSelections = fallbackModelQueue(input.session, selections, input.session);
        }
      }
      const explicitKey = candidates[0]?.key;
      for (const selection of fallbackSelections) {
        const key = workerModelKey(selection);
        if (key !== explicitKey) candidates.push({ kind: "queue", key, selection });
      }
      return { candidates, preferQueueOrder };
    },
  );

  const launchWorkerTask = Effect.fn("BotCollabService.launchWorkerTask")(function* (
    run: BotRunRecord,
    task: BotTaskRecord,
    resumeDispatchId?: string,
  ): Effect.fn.Return<
    | { readonly kind: "launched" | "failed" | "skipped"; readonly task: BotTaskRecord | null }
    | {
        readonly kind: "cooldown_wait";
        readonly wakeAtMs: number;
        readonly task: BotTaskRecord | null;
      },
    never
  > {
    const now = yield* nowIso;
    let claimed: BotTaskRecord | null = task;
    let dispatchId = resumeDispatchId;

    if (dispatchId === undefined) {
      dispatchId = yield* newId("botdisp");
      claimed = yield* store.claimTaskForLaunch({
        taskId: task.id,
        runId: run.id,
        dispatchId,
        now,
      });
      if (claimed === null) {
        return { kind: "skipped" as const, task: null };
      }
    }

    const activeTask = claimed;
    const activeDispatchId = dispatchId;

    const executeLaunch = Effect.gen(function* () {
      const coordinatorThreadId = ThreadId.make(run.coordinatorThreadId);
      const coordinatorRead = yield* readThreadShell(String(coordinatorThreadId));
      if (coordinatorRead._tag === "unread") {
        const requeued = yield* store.requeueTaskForCooldown({
          taskId: activeTask.id,
          expectedDispatchId: activeDispatchId,
          now: yield* nowIso,
        });
        const wakeAtMs = (yield* Clock.currentTimeMillis) + COORDINATOR_READ_RETRY_MS;
        return { kind: "cooldown_wait" as const, wakeAtMs, task: requeued };
      }
      const coordinatorShell = coordinatorRead._tag === "present" ? coordinatorRead.shell : null;
      if (!coordinatorShell || coordinatorShell.deletedAt !== null) {
        return yield* makeBotCollabError(
          "coordinator_not_found",
          `Coordinator thread ${run.coordinatorThreadId} was not found.`,
        );
      }

      const coordinatorBot = yield* store.getBotByHomeThread(run.coordinatorThreadId);
      const isBotOwner = coordinatorBot !== null && coordinatorBot.deletedAt === null;

      const activeLimit = yield* DispatchModeLimit;
      const effectiveParentRuntime = isBotOwner
        ? BOT_RUNTIME_MODE
        : minRuntimeMode(coordinatorShell.runtimeMode, activeLimit?.runtimeMode);
      const effectiveParentInteraction = minInteractionMode(
        coordinatorShell.interactionMode,
        activeLimit?.interactionMode,
      );

      if (
        coordinatorShell.linkOrigin !== undefined &&
        activeTask.linkOrigin !== null &&
        coordinatorShell.linkOrigin.sessionId !== activeTask.linkOrigin.sessionId
      ) {
        return yield* makeBotCollabError(
          "unauthorized",
          `Task ${activeTask.id} link origin does not match coordinator thread link origin.`,
        );
      }
      const effectiveLinkOrigin = activeTask.linkOrigin ?? coordinatorShell.linkOrigin ?? undefined;

      const projectId = ProjectId.make(run.projectId);
      const { candidates, preferQueueOrder } = yield* buildWorkerCandidates({
        projectId,
        task: activeTask,
        saved: isBotOwner ? coordinatorBot.workerModelSelection : null,
        session: coordinatorShell.modelSelection,
        isBotOwner,
        ...(isBotOwner ? { patrolBot: coordinatorBot } : {}),
        parentRuntimeMode: effectiveParentRuntime,
        parentInteractionMode: effectiveParentInteraction,
      });

      const resolveForTarget = (
        coordinatorSelection: ModelSelection,
        target: BotTaskTarget | null,
      ) =>
        resolveTargetConfiguration({
          projectId,
          coordinatorSelection,
          parentRuntimeMode: effectiveParentRuntime,
          parentInteractionMode: effectiveParentInteraction,
          target,
        });

      type PreparedTaskWorkspace = {
        readonly repoPath: string;
        readonly targetBranch: string;
        readonly worktreePath: string;
        readonly branch: string | null;
        readonly readOnly: boolean;
        readonly protectedOwnerFiles: ReadonlyArray<string>;
        readonly installStep: boolean;
      };

      let preparedWorkspace:
        | {
            readonly workspaceStrategy: ThreadLaunchService.ThreadLaunchWorkspaceStrategy;
            readonly taskWorkspace: PreparedTaskWorkspace | undefined;
          }
        | undefined;

      const ensureWorkspacePrepared = Effect.gen(function* () {
        if (preparedWorkspace !== undefined) return preparedWorkspace;
        let workspaceStrategy: ThreadLaunchService.ThreadLaunchWorkspaceStrategy;
        let taskWorkspace: PreparedTaskWorkspace | undefined;
        if (activeTask.repoPath !== null && activeTask.targetBranch !== null) {
          const readOnly = BotRepoWorkspace.isReadOnlyTaskKind(activeTask.kind);
          let protectedOwnerFiles: ReadonlyArray<string> = [];
          let folder = activeTask.repoPath;
          const existingBaseline = readOnly ? null : yield* loadTaskBaseline(activeTask.id);
          // A write task gets its own worktree; one started on the checkout itself keeps it.
          if (!readOnly && existingBaseline === null) {
            folder = BotTaskWorktree.hasOwnWorktree(activeTask)
              ? activeTask.worktreePath!
              : BotTaskWorktree.taskWorktreePath(
                  pathService,
                  serverConfig.worktreesDir,
                  activeTask.id,
                );
            const made = yield* BotTaskWorktree.ensureTaskWorktree(gitDriver, fs, pathService, {
              repoPath: activeTask.repoPath,
              targetBranch: activeTask.targetBranch,
              worktreePath: folder,
            });
            if (!made.ok) return yield* makeBotCollabError("worktree_not_ready", made.reason);
            protectedOwnerFiles = yield* BotTaskWorktree.ownerDirtyFiles(
              gitDriver,
              activeTask.repoPath,
            );
          } else if (existingBaseline !== null) {
            protectedOwnerFiles = Array.from(existingBaseline.dirtyFiles.keys());
          }
          const repoSettings = yield* repoSettingsFor(activeTask.repoPath);
          taskWorkspace = {
            repoPath: activeTask.repoPath,
            targetBranch: activeTask.targetBranch,
            worktreePath: folder,
            branch: folder === activeTask.repoPath ? activeTask.targetBranch : null,
            readOnly,
            protectedOwnerFiles,
            installStep: repoSettings.installCommand !== "",
          };
          workspaceStrategy = { type: "existing_worktree", worktreePath: folder };
        } else {
          workspaceStrategy = { type: "root" };
        }
        preparedWorkspace = { workspaceStrategy, taskWorkspace };
        return preparedWorkspace;
      });

      const runLaunch = (
        selection: ModelSelection,
        cmdSuffix: string,
        taskRuntimeMode: RuntimeMode,
        taskInteractionMode: ProviderInteractionMode,
        workspace: {
          readonly workspaceStrategy: ThreadLaunchService.ThreadLaunchWorkspaceStrategy;
          readonly taskWorkspace: PreparedTaskWorkspace | undefined;
        },
      ) =>
        threadLaunch
          .launch({
            commandId: CommandId.make(
              `bot:launch:${activeTask.id}:${activeDispatchId}${cmdSuffix}`,
            ),
            projectId,
            title: `[Bot] ${activeTask.title}`,
            titleRenamed: true,
            modelSelection: selection,
            runtimeMode: taskRuntimeMode,
            interactionMode: taskInteractionMode,
            ...(effectiveLinkOrigin !== undefined ? { linkOrigin: effectiveLinkOrigin } : {}),
            workspaceStrategy: workspace.workspaceStrategy,
            createdBy: "agent",
            creationSource: "mcp",
            hiddenSubagent: true,
            initialMessage: {
              senderThreadId: coordinatorThreadId,
              text: buildWorkerPreamble({
                title: activeTask.title,
                spec: activeTask.spec,
                workspace: workspace.taskWorkspace,
              }),
              attachments: [],
            },
          })
          .pipe(
            Effect.provideService(DispatchModeLimit, {
              runtimeMode: taskRuntimeMode,
              interactionMode: taskInteractionMode,
            }),
            Effect.mapError((error) =>
              makeBotCollabError(
                "launch_failed",
                `Failed to launch worker for ${activeTask.id}: ${error.message}`,
              ),
            ),
          );

      let fallbackCount = activeTask.modelFallbackCount ?? 0;
      let currentFallbackFrom = activeTask.modelFallbackFrom ?? null;
      let currentFallbackReason = activeTask.modelFallbackReason ?? null;
      const triedKeys = [...(activeTask.modelTried ?? [])];
      let lastFailure: BotCollabError | null = null;
      let attemptIndex = 0;
      let launchResult: ThreadLaunchService.ThreadLaunchResult | null = null;
      let activeSelection: ModelSelection | null = null;
      let activeTaskWorkspace: PreparedTaskWorkspace | undefined;
      let cooldownWaitAtMs: number | null = null;
      let cooldownSkippedNotice: { readonly from: string; readonly reason: string } | null = null;

      while (true) {
        const orderedUntried = orderUntriedCandidates(candidates, triedKeys, preferQueueOrder);
        const cooldowns = yield* activeCooldownMap;
        const picked = selectCandidateFromCooldowns(orderedUntried, cooldowns);
        if (picked.kind === "exhausted") {
          return yield* (
            lastFailure ??
            makeBotCollabError(
              "launch_failed",
              `All candidate worker models failed for ${activeTask.id}.`,
            )
          );
        }
        if (picked.kind === "wait_cooldown") {
          cooldownWaitAtMs = picked.wakeAtMs;
          break;
        }
        if (picked.skipped.length > 0 && cooldownSkippedNotice === null && fallbackCount === 0) {
          const firstSkipped = picked.skipped[0]!;
          const skippedFrom = firstSkipped.candidate.selection
            ? formatWorkerModelLabel(firstSkipped.candidate.selection)
            : firstSkipped.candidate.key;
          cooldownSkippedNotice = {
            from: skippedFrom,
            reason: `cooldown: ${firstSkipped.cooldown.reason}`,
          };
        }

        const resolvedResult = yield* (
          picked.candidate.kind === "target"
            ? resolveForTarget(picked.candidate.base, picked.candidate.target)
            : resolveForTarget(picked.candidate.selection, null)
        ).pipe(Effect.result);

        if (Result.isFailure(resolvedResult)) {
          const err = resolvedResult.failure;
          const classified = classifyRetryableModelError(`${err.code}: ${err.detail}`);
          if (classified === null || (isPatrolWorkerTask(activeTask) && fallbackCount >= 1)) {
            return yield* err;
          }
          const reason = `${classified.category}: ${classified.detail}`;
          const failedSelection = picked.candidate.selection;
          const fromLabel = failedSelection
            ? formatWorkerModelLabel(failedSelection)
            : picked.candidate.key;
          if (failedSelection) {
            yield* recordWorkerModelCooldown({
              instanceId: failedSelection.instanceId,
              model: failedSelection.model,
              reason,
            });
          }
          const recorded = yield* store.recordTaskModelFallback({
            taskId: activeTask.id,
            from: fromLabel,
            reason,
            expectedCount: fallbackCount,
            expectedDispatchId: activeDispatchId,
            triedKey: picked.candidate.key,
            now: yield* nowIso,
          });
          if (!recorded) {
            return yield* err;
          }
          triedKeys.push(picked.candidate.key);
          fallbackCount = recorded.modelFallbackCount ?? fallbackCount + 1;
          currentFallbackFrom = recorded.modelFallbackFrom ?? fromLabel;
          currentFallbackReason = recorded.modelFallbackReason ?? reason;
          cooldownSkippedNotice = null;
          lastFailure = err;
          continue;
        }

        const resolved = resolvedResult.success;
        const taskRuntimeMode = isBotOwner
          ? BOT_RUNTIME_MODE
          : yield* resolveRuntimeMode(effectiveParentRuntime, activeTask.runtimeMode ?? undefined, {
              modelSelection: resolved.modelSelection,
              supportedRuntimeModes: resolved.supportedRuntimeModes,
            }).pipe(Effect.mapError((err) => makeBotCollabError(err.code, err.message)));

        const taskInteractionMode = yield* resolveInteractionMode(
          effectiveParentInteraction,
          activeTask.interactionMode ?? undefined,
        ).pipe(Effect.mapError((err) => makeBotCollabError(err.code, err.message)));

        const workspace = yield* ensureWorkspacePrepared;
        const launchRes = yield* runLaunch(
          resolved.modelSelection,
          attemptIndex === 0 ? "" : `:attempt:${attemptIndex}`,
          taskRuntimeMode,
          taskInteractionMode,
          workspace,
        ).pipe(Effect.result);
        attemptIndex += 1;

        if (Result.isSuccess(launchRes)) {
          launchResult = launchRes.success;
          activeSelection = resolved.modelSelection;
          activeTaskWorkspace = workspace.taskWorkspace;
          break;
        }

        const err = launchRes.failure;
        const classified = classifyRetryableModelError(`${err.code}: ${err.detail}`);
        if (classified === null || (isPatrolWorkerTask(activeTask) && fallbackCount >= 1)) {
          return yield* err;
        }
        const reason = `${classified.category}: ${classified.detail}`;
        const failedSelection = resolved.modelSelection;
        const failedKey =
          picked.candidate.kind === "target" && picked.candidate.key === "__target__"
            ? "__target__"
            : workerModelKey(failedSelection);
        const fromLabel = formatWorkerModelLabel(failedSelection);
        yield* recordWorkerModelCooldown({
          instanceId: failedSelection.instanceId,
          model: failedSelection.model,
          reason,
        });
        const recorded = yield* store.recordTaskModelFallback({
          taskId: activeTask.id,
          from: fromLabel,
          reason,
          expectedCount: fallbackCount,
          expectedDispatchId: activeDispatchId,
          triedKey: failedKey,
          now: yield* nowIso,
        });
        if (!recorded) {
          return yield* err;
        }
        triedKeys.push(failedKey);
        fallbackCount = recorded.modelFallbackCount ?? fallbackCount + 1;
        currentFallbackFrom = recorded.modelFallbackFrom ?? fromLabel;
        currentFallbackReason = recorded.modelFallbackReason ?? reason;
        cooldownSkippedNotice = null;
        lastFailure = err;
      }

      if (cooldownWaitAtMs !== null) {
        const requeued = yield* store.requeueTaskForCooldown({
          taskId: activeTask.id,
          expectedDispatchId: activeDispatchId,
          now: yield* nowIso,
        });
        return { kind: "cooldown_wait" as const, wakeAtMs: cooldownWaitAtMs, task: requeued };
      }

      if (launchResult === null || activeSelection === null) {
        return yield* (
          lastFailure ??
          makeBotCollabError("launch_failed", `Failed to launch worker for ${activeTask.id}.`)
        );
      }

      const toLabel = formatWorkerModelLabel(activeSelection);
      if (cooldownSkippedNotice !== null) {
        const recorded = yield* store.recordTaskModelFallback({
          taskId: activeTask.id,
          from: cooldownSkippedNotice.from,
          to: toLabel,
          reason: cooldownSkippedNotice.reason,
          expectedCount: fallbackCount,
          expectedDispatchId: activeDispatchId,
          now: yield* nowIso,
        });
        if (recorded) {
          fallbackCount = recorded.modelFallbackCount ?? fallbackCount + 1;
          currentFallbackFrom = recorded.modelFallbackFrom ?? cooldownSkippedNotice.from;
          currentFallbackReason = recorded.modelFallbackReason ?? cooldownSkippedNotice.reason;
        }
      }

      const attachNow = yield* nowIso;
      const attached = yield* store.attachWorkerThread({
        taskId: activeTask.id,
        dispatchId: activeDispatchId,
        workerThreadId: launchResult.threadId,
        providerInstanceId: activeSelection.instanceId,
        model: activeSelection.model,
        worktreePath:
          launchResult.projection.thread.worktreePath ?? activeTaskWorkspace?.worktreePath ?? null,
        branch: launchResult.projection.thread.branch ?? null,
        now: attachNow,
      });
      if (
        isPatrolWorkerTask(activeTask) &&
        (!modelSelectionsEqual(
          activeSelection,
          coordinatorBot?.workerModelSelection ?? coordinatorShell.modelSelection,
        ) ||
          fallbackCount > 0)
      ) {
        const line = `Patrol switched to ${toLabel}.`;
        yield* recordQuiet({
          threadId: run.coordinatorThreadId,
          dedupeKey: `patrol-model:${activeTask.id}:${activeDispatchId}`,
          line,
          notice: { title: line, status: "info" },
        });
      } else if (fallbackCount > 0 && currentFallbackFrom !== null) {
        yield* recordQuiet({
          threadId: run.coordinatorThreadId,
          dedupeKey: `worker-model-fallback:${activeTask.id}:${activeDispatchId}:${toLabel}`,
          line: `Task ${activeTask.id} (${activeTask.title}) is in progress on ${toLabel}: T3 started it there because ${currentFallbackFrom} was unavailable (${currentFallbackReason ?? "unavailable"}). Do not dispatch it again.`,
        });
      }
      return { kind: "launched" as const, task: attached };
    });

    const exit = yield* executeLaunch.pipe(Effect.exit);
    if (exit._tag === "Success") {
      return exit.value;
    }
    const failNow = yield* nowIso;
    const reason = String(exit.cause);
    const failed = yield* store.failTaskFromNonTerminal({
      taskId: activeTask.id,
      expectedStatuses: ["queued", "running", "stuck"],
      dispatchId: activeDispatchId,
      summary: reason,
      errorMessage: reason,
      now: failNow,
      eventType: "task.failed",
      payload: { reason: "launch_failed", error: reason },
      outbox: yield* makeWorkerFailureOutbox({
        task: activeTask,
        run,
        failureId: activeDispatchId,
        reason: `The worker could not start. ${clipText(String(Cause.squash(exit.cause)), 300)}`,
        nextStep: "Check the worker model and workspace, then retry the task when ready.",
        now: failNow,
      }),
    });
    if (failed) {
      yield* rollbackAndMaybeClearBaseline(activeTask);
    }
    yield* maybeTriggerPostMergeForRepo(activeTask.repoPath);
    yield* releaseItemsFromEndedTask(activeTask, failNow);
    yield* maybeAutoCloseItemsForTask(activeTask.id);
    return { kind: "failed" as const, task: failed };
  });

  const recomputeRunStatus = Effect.fn("BotCollabService.recomputeRunStatus")(function* (
    runId: string,
  ) {
    const run = yield* store.getRun(runId);
    if (!run) return "failed" as const;
    const tasks = yield* store.listTasksByRun(runId);
    if (tasks.length === 0) return run.status;
    const hasPending = tasks.some(
      (task) =>
        task.status === "queued" ||
        task.status === "running" ||
        task.status === "waiting_reply" ||
        task.status === "waiting_gate" ||
        task.status === "stuck",
    );
    if (hasPending) {
      if (run.status !== "active") {
        yield* store.updateRunStatus(runId, "active", yield* nowIso);
      }
      return "active" as const;
    }
    const nextStatus = tasks.some((task) => task.status === "failed") ? "failed" : "completed";
    if (run.status !== nextStatus) {
      yield* store.updateRunStatus(runId, nextStatus, yield* nowIso);
    }
    return nextStatus;
  });

  const scheduleReadyTasks = Effect.fn("BotCollabService.scheduleReadyTasks")(function* (
    runId: string,
  ) {
    yield* scheduleRun(runId);
  });

  const scheduleRepoWaiters = Effect.fn("BotCollabService.scheduleRepoWaiters")(function* (
    finishedTask: BotTaskRecord,
  ) {
    yield* scheduleReadyTasks(finishedTask.runId);
    if (!isRepoWriteTask(finishedTask)) return;
    const finishedRepoId = BotRepoWorkspace.repoIdentity(finishedTask);
    if (finishedRepoId === null) return;
    const active = yield* store.listActiveTasks();
    const otherRunIds = new Set<string>();
    for (const candidate of active) {
      if (candidate.runId === finishedTask.runId) continue;
      if (candidate.status !== "queued") continue;
      if (!isRepoWriteTask(candidate)) continue;
      if (BotRepoWorkspace.repoIdentity(candidate) === finishedRepoId) {
        otherRunIds.add(candidate.runId);
      }
    }
    for (const otherRunId of otherRunIds) {
      yield* scheduleReadyTasks(otherRunId);
    }
  });

  const scheduleCooldownRetry = Effect.fn("BotCollabService.scheduleCooldownRetry")(function* (
    runId: string,
    wakeAtMs: number,
  ): Effect.fn.Return<void> {
    const existing = cooldownRetryTimers.get(runId);
    if (existing && existing.wakeAtMs <= wakeAtMs) return;
    if (existing) {
      cooldownRetryTimers.delete(runId);
      yield* Fiber.interrupt(existing.fiber).pipe(Effect.ignore);
    }
    const nowMs = yield* Clock.currentTimeMillis;
    const delayMs = Math.max(1, wakeAtMs - nowMs);
    let ownFiber: Fiber.Fiber<void, never> | undefined;
    ownFiber = yield* Effect.sleep(Duration.millis(delayMs)).pipe(
      Effect.andThen(
        Effect.sync(() => {
          const current = cooldownRetryTimers.get(runId);
          if (current && current.fiber === ownFiber) {
            cooldownRetryTimers.delete(runId);
          }
        }),
      ),
      Effect.andThen(scheduleReadyTasks(runId)),
      Effect.ignoreCause({ log: true }),
      Effect.forkIn(serviceScope),
    );
    cooldownRetryTimers.set(runId, { wakeAtMs, fiber: ownFiber });
  });

  const scheduleRun = Effect.fn("BotCollabService.scheduleRun")(function* (runId: string) {
    let earliestCooldownWakeMs: number | null = null;
    let workerFailed = false;
    yield* withRunLock(
      runId,
      Effect.gen(function* () {
        const run = yield* store.getRun(runId);
        if (!run) return;
        if (yield* isBotPausedForThread(run.coordinatorThreadId)) return;
        const coordinatorShell = yield* threadManagement
          .getThreadShell(ThreadId.make(run.coordinatorThreadId))
          .pipe(Effect.orElseSucceed(() => null));
        const coordinatorBot = yield* store.getBotByHomeThread(run.coordinatorThreadId);
        const isBotOwner = coordinatorBot !== null && coordinatorBot.deletedAt === null;
        const activeLimit = yield* DispatchModeLimit;
        const effectiveParentRuntime =
          isBotOwner || coordinatorShell === null
            ? BOT_RUNTIME_MODE
            : minRuntimeMode(coordinatorShell.runtimeMode, activeLimit?.runtimeMode);
        const effectiveParentInteraction =
          coordinatorShell === null
            ? "default"
            : minInteractionMode(coordinatorShell.interactionMode, activeLimit?.interactionMode);

        let progressed = true;
        while (progressed) {
          progressed = false;
          const tasks = yield* store.listTasksByRun(runId);
          const gates = yield* store.listGatesByRun(runId);
          const taskById = new Map(tasks.map((task) => [task.id, task]));
          const gateById = new Map(gates.map((gate) => [gate.id, gate]));
          const now = yield* nowIso;
          const maxParallel = readMaxParallelTasks((yield* readGlobalDefaults).maxParallelWorkers);
          const occupying = (yield* store.listActiveTasks()).filter(isOccupyingTask);
          const launching: Array<BotTaskRecord> = [];
          const cooldowns = yield* activeCooldownMap;

          for (const task of tasks) {
            if (task.status !== "queued" && task.status !== "waiting_gate") continue;

            const missingDep = task.dependsOn.find((depId) => !taskById.has(depId));
            if (missingDep !== undefined) {
              const failed = yield* store.failTaskFromNonTerminal({
                taskId: task.id,
                expectedStatuses: ["queued", "waiting_gate"],
                summary: `Missing dependency ${missingDep} in run ${runId}.`,
                errorMessage: `Missing dependency ${missingDep}.`,
                now,
                eventType: "task.failed",
                payload: { reason: "missing_dependency", missingDep },
              });
              if (failed) progressed = true;
              continue;
            }

            const failedDep = task.dependsOn.find((depId) => {
              const status = taskById.get(depId)?.status;
              return status === "failed" || status === "cancelled";
            });
            if (failedDep !== undefined) {
              const failed = yield* store.failTaskFromNonTerminal({
                taskId: task.id,
                expectedStatuses: ["queued", "waiting_gate"],
                summary: `Blocked because upstream task ${failedDep} failed.`,
                errorMessage: `Upstream task ${failedDep} failed.`,
                now,
                eventType: "task.failed",
                payload: { reason: "upstream_failed", failedDep },
              });
              if (failed) progressed = true;
              continue;
            }

            const openDeps = task.dependsOn.filter(
              (depId) => taskById.get(depId)?.status !== "completed",
            );
            if (openDeps.length > 0) {
              if (task.status === "queued") {
                yield* store.setTaskQueue({
                  taskId: task.id,
                  queue: {
                    reason: "depends",
                    waitingOn: openDeps.map((depId) => ({
                      taskId: depId,
                      title: taskById.get(depId)?.title ?? depId,
                    })),
                  },
                  now,
                });
              }
              continue;
            }

            const gate = task.gateId ? gateById.get(task.gateId) : undefined;
            if (task.gateId && (!gate || gate.runId !== runId)) {
              const failed = yield* store.failTaskFromNonTerminal({
                taskId: task.id,
                expectedStatuses: ["queued", "waiting_gate"],
                summary: `Gate ${task.gateId} not found in run ${runId}.`,
                errorMessage: `Gate ${task.gateId} missing or cross-run.`,
                now,
                eventType: "task.failed",
                payload: { reason: "invalid_gate", gateId: task.gateId },
              });
              if (failed) progressed = true;
              continue;
            }
            if (gate) {
              if (gate.status === "rejected") {
                const failed = yield* store.failTaskFromNonTerminal({
                  taskId: task.id,
                  expectedStatuses: ["queued", "waiting_gate"],
                  summary: `Gate "${gate.title}" was rejected.`,
                  errorMessage: gate.resolutionNote ?? `Gate ${gate.id} rejected.`,
                  now,
                  eventType: "task.failed",
                  payload: { reason: "gate_rejected", gateId: gate.id },
                });
                if (failed) progressed = true;
                continue;
              }
              if (gate.status === "pending") {
                if (task.status !== "waiting_gate") {
                  const changed = yield* store.markTaskWaitingGate({
                    taskId: task.id,
                    runId,
                    gateId: gate.id,
                    now,
                    payload: { gateId: gate.id },
                  });
                  if (changed) progressed = true;
                }
                continue;
              }
            }

            const blocked = queueBlockers(task, occupying, maxParallel);
            if (blocked !== null) {
              yield* store.setTaskQueue({ taskId: task.id, queue: blocked, now });
              continue;
            }

            if (coordinatorShell && coordinatorShell.deletedAt === null) {
              const { candidates, preferQueueOrder } = yield* buildWorkerCandidates({
                projectId: ProjectId.make(run.projectId),
                task,
                saved: isBotOwner && coordinatorBot ? coordinatorBot.workerModelSelection : null,
                session: coordinatorShell.modelSelection,
                isBotOwner,
                ...(isBotOwner && coordinatorBot ? { patrolBot: coordinatorBot } : {}),
                parentRuntimeMode: effectiveParentRuntime,
                parentInteractionMode: effectiveParentInteraction,
              });
              const orderedUntried = orderUntriedCandidates(
                candidates,
                task.modelTried ?? [],
                preferQueueOrder,
              );
              const selection = selectCandidateFromCooldowns(orderedUntried, cooldowns);
              if (selection.kind === "wait_cooldown") {
                if (task.queue !== null) {
                  yield* store.setTaskQueue({ taskId: task.id, queue: null, now });
                }
                earliestCooldownWakeMs =
                  earliestCooldownWakeMs === null
                    ? selection.wakeAtMs
                    : Math.min(earliestCooldownWakeMs, selection.wakeAtMs);
                continue;
              }
              if (selection.kind === "exhausted") {
                const reason = task.modelFallbackReason ?? "All candidate worker models failed.";
                const failed = yield* store.failTaskFromNonTerminal({
                  taskId: task.id,
                  expectedStatuses: ["queued", "waiting_gate"],
                  summary: "All candidate worker models failed.",
                  errorMessage: reason,
                  now,
                  eventType: "task.failed",
                  payload: { reason: "launch_failed" },
                  outbox: yield* makeWorkerFailureOutbox({
                    task,
                    run,
                    failureId: task.updatedAt,
                    reason,
                    nextStep: "Choose an available worker model before retrying the task.",
                    now,
                  }),
                });
                if (failed) {
                  workerFailed = true;
                  yield* maybeTriggerPostMergeForRepo(task.repoPath);
                  yield* releaseItemsFromEndedTask(task, now);
                  yield* maybeAutoCloseItemsForTask(task.id);
                  progressed = true;
                }
                continue;
              }
            }

            // It holds its parallel slot from here, so the next task counts it; the launches
            // themselves run together below instead of one worktree after another.
            occupying.push(task);
            launching.push(task);
          }
          const outcomes = yield* Effect.forEach(launching, (task) => launchWorkerTask(run, task), {
            concurrency: "unbounded",
          });
          for (const outcome of outcomes) {
            if (outcome.kind === "failed" && outcome.task !== null) workerFailed = true;
            if (outcome.kind === "cooldown_wait") {
              earliestCooldownWakeMs =
                earliestCooldownWakeMs === null
                  ? outcome.wakeAtMs
                  : Math.min(earliestCooldownWakeMs, outcome.wakeAtMs);
            }
          }
          if (outcomes.some((o) => o.kind === "launched" || o.kind === "failed")) {
            progressed = true;
          }
        }
        yield* recomputeRunStatus(runId);
        yield* publishSnapshot;
      }),
    );
    if (workerFailed) yield* flushOutbox;
    if (earliestCooldownWakeMs !== null) {
      yield* scheduleCooldownRetry(runId, earliestCooldownWakeMs);
    }
    // Outside the run lock: a task that just left the active set may unblock a check.
    yield* triggerPostMergeForRun(runId);
  });

  const sameModel = (
    left: ModelSelection,
    right: {
      readonly model?: string | undefined;
      readonly providerInstanceId?: string | undefined;
      readonly driverKind?: string | undefined;
    } | null,
  ) =>
    right !== null &&
    right.model === left.model &&
    (right.providerInstanceId === undefined || right.providerInstanceId === left.instanceId);

  /** The owner's quote is kept only for a model they named; the configured model has none. */
  const keptNamedReason = (
    saved: ModelSelection | null,
    target: BotTaskTarget | null | undefined,
    reason: string | undefined,
  ): string | null => {
    if (!target?.model && !target?.providerInstanceId && !target?.driverKind) return null;
    if (saved !== null && sameModel(saved, target)) return null;
    return reason?.trim() || null;
  };

  const dispatch: BotCollabService["Service"]["dispatch"] = Effect.fn("BotCollabService.dispatch")(
    function* (input) {
      if (input.tasks.length === 0) {
        return yield* makeBotCollabError("invalid_request", "At least one task is required.");
      }
      if (
        input.callerThreadId !== undefined &&
        input.coordinatorThreadId !== input.callerThreadId
      ) {
        return yield* makeBotCollabError(
          "unauthorized",
          "Caller thread does not match coordinatorThreadId.",
        );
      }

      const shell = yield* threadManagement
        .getThreadShell(input.coordinatorThreadId)
        .pipe(Effect.mapError((error) => makeBotCollabError("orchestration_error", String(error))));
      if (!shell || shell.deletedAt !== null || shell.archivedAt !== null) {
        return yield* makeBotCollabError(
          "thread_not_found",
          `Thread ${input.coordinatorThreadId} was not found or is archived.`,
        );
      }

      if (yield* isBotPausedForThread(input.coordinatorThreadId)) {
        return yield* makeBotCollabError(
          "bot_paused",
          "This Bot is paused. Resume it before dispatching workers.",
        );
      }
      const coordinatorBot = yield* store.getBotByHomeThread(input.coordinatorThreadId);
      const coordinatorIsBot = coordinatorBot !== null && coordinatorBot.deletedAt === null;

      const effectiveItemIds = coordinatorIsBot
        ? yield* inferTaskItemIds({
            bot: coordinatorBot,
            activeRunId: shell.activeRunId == null ? null : String(shell.activeRunId),
            tasks: input.tasks,
          })
        : input.tasks.map((task) => task.itemId);

      // Every Item a task names is checked before anything is created: a bad id must not leave
      // queued tasks behind that a later scheduling pass would launch.
      for (const [index, taskInput] of input.tasks.entries()) {
        const itemId = effectiveItemIds[index];
        if (taskInput.itemId === undefined && itemId === undefined) {
          if (taskInput.autoClose === true && !coordinatorIsBot) {
            return yield* makeBotCollabError(
              "invalid_request",
              `\`autoClose\` for task "${taskInput.title}" needs an \`itemId\`: the Item it closes.`,
            );
          }
          continue;
        }
        if (!coordinatorIsBot) {
          return yield* makeBotCollabError(
            "invalid_request",
            "`itemId` can only be used from a Bot coordinator thread.",
          );
        }
        const item = yield* store.getItem(itemId!);
        if (!item || item.botId !== coordinatorBot.id) {
          return yield* makeBotCollabError(
            "item_not_found",
            `Item ${itemId} was not found for this Bot. Open it with \`bot_item\` first, or leave \`itemId\` out.`,
          );
        }
        if (item.state === "dropped") {
          return yield* makeBotCollabError(
            "invalid_state",
            `Item #${item.number} was dropped and cannot take a new worker. Reopen it with \`bot_item\` \`update\` (\`state: "in_progress"\`) first.`,
          );
        }
      }

      const activeLimit = yield* DispatchModeLimit;
      const effectiveParentRuntime = coordinatorIsBot
        ? BOT_RUNTIME_MODE
        : minRuntimeMode(
            minRuntimeMode(shell.runtimeMode, input.callerLimits?.runtimeMode),
            activeLimit?.runtimeMode,
          );
      const effectiveParentInteraction = minInteractionMode(
        minInteractionMode(shell.interactionMode, input.callerLimits?.interactionMode),
        activeLimit?.interactionMode,
      );
      const effectiveLinkOrigin = input.callerLinkOrigin ?? shell.linkOrigin ?? null;

      let existingRun: BotRunRecord | null = null;
      if (input.runId !== undefined) {
        existingRun = yield* store.getRun(input.runId);
        if (!existingRun) {
          return yield* makeBotCollabError("run_not_found", `Run ${input.runId} was not found.`);
        }
        if (existingRun.coordinatorThreadId !== input.coordinatorThreadId) {
          return yield* makeBotCollabError(
            "unauthorized",
            `Run ${input.runId} belongs to a different coordinator thread.`,
          );
        }
      } else if (!input.newRun) {
        existingRun = yield* store.getActiveRunByCoordinator(input.coordinatorThreadId);
      }

      const now = yield* nowIso;
      const runId = existingRun ? existingRun.id : yield* newId("botrun");
      const createRunRecord: BotRunRecord | undefined = existingRun
        ? undefined
        : {
            id: runId,
            projectId: shell.projectId,
            coordinatorThreadId: input.coordinatorThreadId,
            objective: input.objective?.trim() || input.tasks[0]?.title || "Bot collaboration run",
            status: "active",
            createdAt: now,
            updatedAt: now,
          };

      const aliasMap = new Map<string, string>();
      const preparedIds: Array<string> = [];
      for (const taskInput of input.tasks) {
        const taskId = yield* newId("bottask");
        preparedIds.push(taskId);
        if (taskInput.alias) {
          if (aliasMap.has(taskInput.alias)) {
            return yield* makeBotCollabError(
              "invalid_request",
              `Duplicate task alias "${taskInput.alias}" in dispatch batch.`,
            );
          }
          aliasMap.set(taskInput.alias, taskId);
        }
      }
      const preparedIdSet = new Set(preparedIds);
      const existingTasks = existingRun ? yield* store.listTasksByRun(existingRun.id) : [];
      const existingTaskById = new Map(existingTasks.map((t) => [t.id, t]));
      const existingGates = existingRun ? yield* store.listGatesByRun(existingRun.id) : [];
      const existingGateById = new Map(existingGates.map((g) => [g.id, g]));

      const resolvedConfigs: Array<{
        readonly runtimeMode: RuntimeMode;
        readonly interactionMode: ProviderInteractionMode;
      }> = [];
      const resolvedDepsList: Array<ReadonlyArray<string>> = [];
      const resolvedRepos: Array<{
        readonly repoPath: string | null;
        readonly repoKey: string | null;
        readonly targetBranch: string | null;
        readonly scope: ReadonlyArray<string>;
      }> = [];
      const adjacency = new Map<string, ReadonlyArray<string>>();
      for (const existing of existingTasks) {
        adjacency.set(existing.id, existing.dependsOn);
      }

      const gatesToCreate: Array<BotGateRecord> = [];
      const gateIdByIndex: Array<{
        readonly gateId: string | null;
        readonly initialPending: boolean;
      }> = [];

      for (const [index, taskInput] of input.tasks.entries()) {
        const taskId = preparedIds[index]!;
        const workerDefault = yield* pickWorkerDefault({
          projectId: shell.projectId,
          saved: coordinatorIsBot ? coordinatorBot.workerModelSelection : null,
          session: shell.modelSelection,
        });
        const targetResult = yield* resolveTargetConfiguration({
          projectId: shell.projectId,
          coordinatorSelection: workerDefault.selection,
          parentRuntimeMode: effectiveParentRuntime,
          parentInteractionMode: effectiveParentInteraction,
          target:
            taskInput.target && coordinatorIsBot
              ? { ...taskInput.target, runtimeMode: undefined }
              : (taskInput.target ?? null),
        }).pipe(Effect.result);
        if (Result.isFailure(targetResult)) {
          const err = targetResult.failure;
          const retryable =
            coordinatorIsBot && classifyRetryableModelError(`${err.code}: ${err.detail}`) !== null;
          if (!retryable) {
            return yield* err;
          }
          const fallbackInteractionMode = yield* resolveInteractionMode(
            effectiveParentInteraction,
            taskInput.target?.interactionMode,
          ).pipe(Effect.mapError((e) => makeBotCollabError(e.code, e.message)));
          resolvedConfigs.push({
            runtimeMode: BOT_RUNTIME_MODE,
            interactionMode: fallbackInteractionMode,
          });
        } else {
          resolvedConfigs.push({
            runtimeMode: coordinatorIsBot ? BOT_RUNTIME_MODE : targetResult.success.runtimeMode,
            interactionMode: targetResult.success.interactionMode,
          });
        }

        const repoInput = taskInput.repo?.trim();
        if (repoInput) {
          if (!pathService.isAbsolute(repoInput)) {
            return yield* makeBotCollabError(
              "invalid_request",
              `\`repo\` for task "${taskInput.title}" must be an absolute path.`,
            );
          }
          const repo = yield* BotRepoWorkspace.resolveRepository(gitDriver, repoInput);
          if (!repo.ok) {
            return yield* makeBotCollabError("invalid_request", repo.reason);
          }
          resolvedRepos.push({
            repoPath: repo.repoPath,
            repoKey: yield* BotRepoWorkspace.repositoryKey(
              gitDriver,
              fs,
              pathService,
              repo.repoPath,
            ),
            targetBranch: repo.targetBranch,
            scope: BotRepoWorkspace.normalizeScope(taskInput.scope, repo.repoPath),
          });
        } else {
          resolvedRepos.push({
            repoPath: null,
            repoKey: null,
            targetBranch: null,
            scope: BotRepoWorkspace.normalizeScope(taskInput.scope, null),
          });
        }

        const deps = (taskInput.dependsOn ?? []).map((dep) => aliasMap.get(dep) ?? dep);
        const dedupedDeps = [...new Set(deps)];
        for (const depId of dedupedDeps) {
          if (depId === taskId) {
            return yield* makeBotCollabError(
              "invalid_request",
              `Task "${taskInput.title}" cannot depend on itself (${depId}).`,
            );
          }
          const existingDep = existingTaskById.get(depId);
          if (!preparedIdSet.has(depId) && existingDep === undefined) {
            return yield* makeBotCollabError(
              "invalid_request",
              `Dependency "${depId}" for task "${taskInput.title}" was not found in run ${runId}.`,
            );
          }
          if (existingDep?.status === "failed" || existingDep?.status === "cancelled") {
            return yield* makeBotCollabError(
              "invalid_request",
              `Dependency "${depId}" is already ${existingDep.status} and cannot satisfy "${taskInput.title}".`,
            );
          }
        }
        resolvedDepsList.push(dedupedDeps);
        adjacency.set(taskId, dedupedDeps);

        let gateId = taskInput.gateId ?? null;
        let initialPending = false;
        if (gateId !== null) {
          const gate = existingGateById.get(gateId) ?? (yield* store.getGate(gateId));
          if (!gate || gate.runId !== runId) {
            return yield* makeBotCollabError(
              "invalid_request",
              `Gate ${gateId} does not exist in run ${runId}.`,
            );
          }
          if (gate.status === "rejected") {
            return yield* makeBotCollabError(
              "invalid_request",
              `Gate ${gateId} is already rejected.`,
            );
          }
          initialPending = gate.status === "pending";
        } else if (taskInput.requiresGate === true) {
          const createdGateId = yield* newId("botgate");
          gateId = createdGateId;
          initialPending = true;
          gatesToCreate.push({
            id: createdGateId,
            runId,
            title: taskInput.gateTitle?.trim() || `Approve: ${taskInput.title}`,
            question:
              taskInput.gateQuestion?.trim() ||
              `Approve executing worker task "${taskInput.title}"?`,
            blockedTaskIds: [taskId],
            status: "pending",
            resolutionNote: null,
            resolvedBy: null,
            createdAt: now,
            resolvedAt: null,
          });
        }
        gateIdByIndex.push({ gateId, initialPending });
      }

      const cycle = detectCycleInDag(adjacency);
      if (cycle !== null) {
        return yield* makeBotCollabError(
          "invalid_request",
          `Cyclic dependency detected in task graph: ${cycle}`,
        );
      }

      const tasksToCreate: Array<BotTaskRecord> = [];
      for (const [index, taskInput] of input.tasks.entries()) {
        const taskId = preparedIds[index]!;
        const cfg = resolvedConfigs[index]!;
        const deps = resolvedDepsList[index]!;
        const { gateId, initialPending } = gateIdByIndex[index]!;
        const repo = resolvedRepos[index]!;
        tasksToCreate.push({
          id: taskId,
          runId,
          title: taskInput.title.trim(),
          spec: taskInput.spec.trim(),
          dependsOn: deps,
          gateId,
          target: taskInput.target ?? null,
          kind: taskInput.kind ?? null,
          targetReason: coordinatorIsBot
            ? keptNamedReason(
                coordinatorBot.workerModelSelection,
                taskInput.target ?? null,
                taskInput.targetReason,
              )
            : taskInput.targetReason?.trim() || null,
          runtimeMode: cfg.runtimeMode,
          interactionMode: cfg.interactionMode,
          linkOrigin: effectiveLinkOrigin,
          status: initialPending ? "waiting_gate" : "queued",
          dispatchId: null,
          workerThreadId: null,
          providerInstanceId: null,
          model: null,
          worktreePath: null,
          branch: null,
          worktreeCleanedAt: null,
          resultStatus: null,
          summary: null,
          result: null,
          changedFiles: [],
          workerDoneSubmittedAt: null,
          errorMessage: null,
          lastActivityAt: null,
          stuckNotifiedAt: null,
          repoPath: repo.repoPath,
          repoKey: repo.repoKey,
          targetBranch: repo.targetBranch,
          scope: repo.scope,
          mergeState: null,
          mergeNote: null,
          mergeAttempts: 0,
          queue: null,
          createdAt: now,
          updatedAt: now,
        });
      }

      // Create and link Items only after the batch's event key has been checked in the transaction.
      const prepareItemLinks = Effect.gen(function* () {
        const itemLinks: Array<BotCollabStore.DispatchItemLink> = [];
        if (!coordinatorIsBot) return itemLinks;

        // A task that names no Item gets its own, titled like the task and closing by itself.
        const autoItemIdByIndex = new Map<number, string>();
        const runningPatrol = effectiveItemIds.some((entry) => entry === undefined)
          ? yield* store.getLatestRunningPatrolTimeline(coordinatorBot.id)
          : null;
        for (const [index, taskInput] of input.tasks.entries()) {
          if (effectiveItemIds[index] !== undefined || isPatrolWorkerTask(taskInput)) continue;
          const opened = yield* store.openItem({
            id: yield* newId("botitem"),
            botId: coordinatorBot.id,
            title: taskInput.title.trim(),
            origin: runningPatrol ? "patrol" : "owner",
            originDetail: null,
            sourceBotId: null,
            assigneeType: "worker",
            assigneeLabel: taskInput.title.trim(),
            workerTaskId: null,
            autoClose: true,
            state: "in_progress",
            waitingReason: null,
            now,
          });
          if (opened) autoItemIdByIndex.set(index, opened.id);
        }
        const newTaskById = new Map(tasksToCreate.map((task) => [task.id, task]));
        const batchByItem = new Map<
          string,
          { readonly taskIds: Array<string>; readonly titles: Array<string>; autoClose: boolean }
        >();
        for (const [index, taskInput] of input.tasks.entries()) {
          const itemId = effectiveItemIds[index] ?? autoItemIdByIndex.get(index);
          if (itemId === undefined) continue;
          const entry = batchByItem.get(itemId) ?? {
            taskIds: [],
            titles: [],
            autoClose: false,
          };
          entry.taskIds.push(preparedIds[index]!);
          entry.titles.push(taskInput.title.trim());
          entry.autoClose ||= taskInput.itemId === undefined || taskInput.autoClose === true;
          batchByItem.set(itemId, entry);
        }
        for (const [itemId, entry] of batchByItem) {
          const item = yield* store.getItem(itemId);
          if (!item) continue;
          const allIds = [...new Set([...itemWorkerTaskIds(item), ...entry.taskIds])];
          const taskById = new Map<string, BotTaskRecord>();
          for (const id of allIds) {
            const known = newTaskById.get(id) ?? (yield* store.getTask(id));
            if (known) taskById.set(id, known);
          }
          const primary =
            pickPrimaryWorkerTask(allIds, taskById) ?? newTaskById.get(entry.taskIds.at(-1)!);
          if (!primary) continue;
          itemLinks.push({
            botId: coordinatorBot.id,
            itemId,
            taskIds: entry.taskIds,
            workerTaskId: primary.id,
            assigneeLabel: primary.title,
            iterationTitle: entry.titles[0] ?? primary.title,
            originRunId: shell.activeRunId == null ? null : String(shell.activeRunId),
            autoClose: entry.autoClose,
          });
        }

        // More work on a finished Item reopens it; accepting it again is a new close.
        for (const link of itemLinks) {
          const linked = yield* store.getItem(link.itemId);
          if (linked?.state === "done") {
            yield* store.updateItem({
              itemId: link.itemId,
              state: "in_progress",
              waitingReason: null,
              bumpMovedAt: true,
              now,
            });
          }
        }
        return itemLinks;
      });

      const batch = yield* store.createDispatchBatch({
        ...(createRunRecord
          ? { createRun: { ...createRunRecord, eventDedupeKey: input.eventDedupeKey } }
          : { reactivateRunId: runId }),
        gates: gatesToCreate,
        tasks: tasksToCreate,
        prepareItemLinks,
        now,
      });
      if (batch.outcome === "existing") {
        return { run: batch.run, tasks: yield* store.listTasksByRun(batch.run.id) };
      }
      if (batch.outcome === "rejected") {
        return yield* makeBotCollabError(
          batch.reason === "closed" ? "invalid_state" : "item_not_found",
          batch.reason === "closed"
            ? `Item ${batch.itemId} was closed while this dispatch was being made. Nothing was dispatched.`
            : `Item ${batch.itemId} was not found for this Bot. Nothing was dispatched.`,
        );
      }
      for (const link of batch.itemLinks) {
        yield* linkItemToActiveRun(link.botId, link.itemId);
      }

      if (coordinatorIsBot) {
        const readyWrapUp = yield* store.getReadyWrapUpForThread(coordinatorBot.homeThreadId);
        if (readyWrapUp !== null) {
          const threadRecords = yield* threadManagement
            .getThreadRecords(ThreadId.make(coordinatorBot.homeThreadId), ["runs"])
            .pipe(Effect.orElseSucceed(() => null));
          const claimedByRun = (threadRecords?.runs ?? []).some(
            (r) =>
              BotWrapUp.wrapUpRecordId(r.contextHandoffId) === readyWrapUp.id &&
              r.status !== "cancelled" &&
              r.status !== "failed",
          );
          if (!claimedByRun) {
            yield* store.discardReadyWrapUp({
              recordId: readyWrapUp.id,
              reason: "Superseded by a new dispatch.",
              now,
            });
          }
        }
      }

      const botIdForCounter = coordinatorIsBot ? coordinatorBot.id : null;
      if (botIdForCounter !== null) {
        pendingDispatchStartByBotId.set(
          botIdForCounter,
          (pendingDispatchStartByBotId.get(botIdForCounter) ?? 0) + 1,
        );
      }
      yield* scheduleReadyTasks(runId).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("async scheduleReadyTasks after dispatch failed", {
            runId,
            cause,
          }),
        ),
        Effect.ensuring(
          Effect.sync(() => {
            if (botIdForCounter === null) return;
            const next = (pendingDispatchStartByBotId.get(botIdForCounter) ?? 1) - 1;
            if (next <= 0) pendingDispatchStartByBotId.delete(botIdForCounter);
            else pendingDispatchStartByBotId.set(botIdForCounter, next);
          }),
        ),
        Effect.forkIn(serviceScope),
      );
      const updatedRun = (yield* store.getRun(runId)) ?? createRunRecord ?? existingRun!;
      if (coordinatorIsBot && gatesToCreate.length > 0) {
        for (const gate of gatesToCreate) {
          yield* store.insertTimelineRecord({
            id: yield* newId("bottl"),
            botId: coordinatorBot.id,
            threadId: coordinatorBot.homeThreadId,
            kind: "worker_gate",
            anchorRunId: shell.activeRunId ?? null,
            anchorMessageId: null,
            title: gate.title,
            detail: gate.question,
            secondaryDetail: null,
            status: "pending",
            noActionNeeded: true,
            relatedTaskId: gate.blockedTaskIds[0] ?? null,
            relatedPeerBotId: null,
            relatedPeerRequestId: null,
            relatedBatchId: null,
            lookedAt: null,
            found: null,
            createdAt: now,
            updatedAt: now,
          });
          yield* enqueueAndFlushWake({
            run: updatedRun,
            taskId: gate.blockedTaskIds[0] ?? null,
            dedupeKey: `gate-wake:${gate.id}`,
            text: gateWakeText(gate),
          });
        }
      }
      const allTasks = yield* store.listTasksByRun(runId);
      const createdTasks = allTasks.filter((task) => preparedIdSet.has(task.id));
      if (input.eventDedupeKey !== undefined && coordinatorIsBot) {
        yield* wakePatrol(coordinatorBot.id).pipe(Effect.ignoreCause({ log: true }));
      }
      return { run: updatedRun, tasks: createdTasks };
    },
  );

  const resolveWorkerTask = Effect.fn("BotCollabService.resolveWorkerTask")(function* (input: {
    readonly callerThreadId: ThreadId;
    readonly taskId?: string | undefined;
    readonly dispatchId?: string | undefined;
    readonly allowedStatuses: ReadonlyArray<BotTaskRecord["status"]>;
  }) {
    const task = input.taskId
      ? yield* store.getTask(input.taskId)
      : yield* store.getTaskByWorkerThread(input.callerThreadId);
    if (!task) {
      return yield* makeBotCollabError("task_not_found", "No matching bot worker task was found.");
    }
    if (task.workerThreadId !== input.callerThreadId) {
      return yield* makeBotCollabError(
        "unauthorized",
        `Caller thread ${input.callerThreadId} is not the assigned worker for task ${task.id}.`,
      );
    }
    if (task.dispatchId === null) {
      return yield* makeBotCollabError(
        "invalid_state",
        `Task ${task.id} has no active dispatch yet.`,
      );
    }
    if (input.dispatchId !== undefined && input.dispatchId !== task.dispatchId) {
      return yield* makeBotCollabError(
        "dispatch_mismatch",
        "Dispatch ID does not match active worker dispatch.",
      );
    }
    if (!input.allowedStatuses.includes(task.status)) {
      return yield* makeBotCollabError(
        "invalid_state",
        `Task ${task.id} cannot perform this action while in status "${task.status}".`,
      );
    }
    return task;
  });

  const ask: BotCollabService["Service"]["ask"] = Effect.fn("BotCollabService.ask")(
    function* (input) {
      const task = yield* resolveWorkerTask({
        callerThreadId: input.callerThreadId,
        taskId: input.taskId,
        dispatchId: input.dispatchId,
        allowedStatuses: ["running", "waiting_reply"],
      });
      if (!workIsWithWorker(task)) {
        return yield* makeBotCollabError(
          "already_settled",
          "This worker already submitted worker_done.",
        );
      }
      const run = yield* store.getRun(task.runId);
      if (!run) {
        return yield* makeBotCollabError("run_not_found", `Run ${task.runId} not found.`);
      }

      const coordBot = yield* store.getBotByHomeThread(run.coordinatorThreadId);
      const isBotCoordinator = coordBot !== null && coordBot.deletedAt === null;

      const workerShell = yield* threadManagement
        .getThreadShell(input.callerThreadId)
        .pipe(Effect.orElseSucceed(() => null));
      const originRunId = workerShell?.activeRunId ?? null;

      const now = yield* nowIso;
      const questionId = yield* newId("botq");
      // A worker can paste a key into a question; blank it before the database and the wake message.
      const redact = yield* Effect.promise(() => BotVault.secretRedactor());
      const question: BotQuestionRecord = {
        id: questionId,
        runId: task.runId,
        taskId: task.id,
        dispatchId: task.dispatchId!,
        workerThreadId: input.callerThreadId,
        originRunId,
        question: redact(input.question.trim()),
        options: (input.options ?? []).map(redact),
        status: "pending",
        answer: null,
        answeredBy: null,
        createdAt: now,
        answeredAt: null,
        deliveredAt: null,
      };
      const wakeOutbox = yield* makeOutboxInput({
        dedupeKey: `ask:${questionId}`,
        kind: "coordinator_wake",
        runId: run.id,
        taskId: task.id,
        projectId: run.projectId,
        targetThreadId: run.coordinatorThreadId,
        senderThreadId: task.workerThreadId,
        text: [
          `[Bot Worker Question]`,
          `Task: ${task.id} (${task.title})`,
          `Question ID: ${questionId}`,
          `Question: ${question.question}`,
          ...(question.options.length > 0 ? [`Options: ${question.options.join(" | ")}`] : []),
          isBotCoordinator
            ? `Answer directly yourself with \`bot_reply\` (questionId: "${questionId}"). Do NOT ask the owner or tell the owner to reply.`
            : `Reply with \`bot_reply\` (questionId: "${questionId}").`,
        ].join("\n"),
        mode: "queue",
        createdAt: now,
      });

      const res = yield* store.askQuestionAtomically({
        question,
        now,
        outbox: wakeOutbox,
      });
      if (!res.ok || !res.task) {
        return yield* makeBotCollabError(
          "invalid_state",
          `Task ${task.id} could not transition to waiting_reply.`,
        );
      }

      if (isBotCoordinator) {
        const homeShell = yield* threadManagement
          .getThreadShell(ThreadId.make(coordBot.homeThreadId))
          .pipe(Effect.orElseSucceed(() => null));
        yield* store.insertTimelineRecord({
          id: yield* newId("bottl"),
          botId: coordBot.id,
          threadId: coordBot.homeThreadId,
          kind: "worker_qa",
          anchorRunId: homeShell?.activeRunId ?? null,
          anchorMessageId: null,
          title: task.title,
          detail: question.question,
          secondaryDetail: null,
          status: "pending",
          noActionNeeded: true,
          relatedTaskId: task.id,
          relatedPeerBotId: null,
          relatedPeerRequestId: null,
          relatedBatchId: null,
          lookedAt: null,
          found: null,
          createdAt: now,
          updatedAt: now,
        });
      }

      yield* publishSnapshot;
      yield* flushOutbox;
      return { question: res.question, task: res.task };
    },
  );

  const reply: BotCollabService["Service"]["reply"] = Effect.fn("BotCollabService.reply")(
    function* (input) {
      // Allow coordinator Bot to answer native `user_input` questions via `bot_reply` cleanly too.
      const nativePending = pendingNativeQuestionsByRequestId.get(input.questionId);
      if (nativePending) {
        if (
          input.callerThreadId !== undefined &&
          nativePending.homeThreadId !== input.callerThreadId
        ) {
          return yield* makeBotCollabError(
            "unauthorized",
            `Only coordinator thread ${nativePending.homeThreadId} may answer this question.`,
          );
        }
        const answers: ProviderUserInputAnswers = Object.fromEntries(
          nativePending.questionIds.map((qId) => [qId, input.answer.trim()]),
        );
        yield* threadManagement
          .dispatch({
            type: "runtime-request.respond",
            commandId: CommandId.make(`bot:native-reply:${yield* random.uuidV4()}`),
            threadId: ThreadId.make(nativePending.workerThreadId),
            requestId: RuntimeRequestId.make(input.questionId),
            answers,
          })
          .pipe(Effect.mapError((err) => makeBotCollabError("orchestration_error", String(err))));
        const now = yield* nowIso;
        yield* store.updateTimelineRecord({
          id: nativePending.timelineId,
          secondaryDetail: input.answer.trim(),
          status: "answered",
          noActionNeeded: true,
          now,
        });
        pendingNativeQuestionsByRequestId.delete(input.questionId);
        yield* publishSnapshot;
        yield* maybeRunPendingWrapUp(nativePending.botId);
        const fallbackTask =
          (nativePending.relatedTaskId
            ? yield* store.getTask(nativePending.relatedTaskId)
            : null) ??
          ({
            id: nativePending.relatedTaskId ?? input.questionId,
            runId: "",
            title: nativePending.workerLabel,
            spec: "",
            dependsOn: [],
            gateId: null,
            target: null,
            runtimeMode: BOT_RUNTIME_MODE,
            interactionMode: "default",
            linkOrigin: null,
            status: "running",
            dispatchId: null,
            workerThreadId: nativePending.workerThreadId,
            providerInstanceId: null,
            model: null,
            worktreePath: null,
            branch: null,
            worktreeCleanedAt: null,
            resultStatus: null,
            summary: null,
            result: null,
            changedFiles: [],
            workerDoneSubmittedAt: null,
            errorMessage: null,
            lastActivityAt: now,
            stuckNotifiedAt: null,
            repoPath: null,
            targetBranch: null,
            scope: [],
            mergeState: null,
            mergeNote: null,
            mergeAttempts: 0,
            queue: null,
            createdAt: now,
            updatedAt: now,
          } satisfies BotTaskRecord);
        const fallbackQuestion: BotQuestionRecord = {
          id: input.questionId,
          runId: fallbackTask.runId,
          taskId: fallbackTask.id,
          dispatchId: fallbackTask.dispatchId ?? "",
          workerThreadId: nativePending.workerThreadId,
          originRunId: null,
          question: "",
          options: [],
          status: "answered",
          answer: input.answer.trim(),
          answeredBy: input.answeredBy,
          createdAt: now,
          answeredAt: now,
          deliveredAt: now,
        };
        return { question: fallbackQuestion, task: fallbackTask };
      }

      const existing = yield* store.getQuestion(input.questionId);
      if (!existing) {
        return yield* makeBotCollabError(
          "question_not_found",
          `Question ${input.questionId} was not found.`,
        );
      }
      const run = yield* store.getRun(existing.runId);
      if (!run) {
        return yield* makeBotCollabError("run_not_found", `Run ${existing.runId} was not found.`);
      }
      if (input.callerThreadId !== undefined && run.coordinatorThreadId !== input.callerThreadId) {
        return yield* makeBotCollabError(
          "unauthorized",
          `Only coordinator thread ${run.coordinatorThreadId} may reply via bot_reply.`,
        );
      }
      if (existing.status !== "pending") {
        return yield* makeBotCollabError(
          "already_answered",
          `Question ${input.questionId} was already answered.`,
        );
      }

      const now = yield* nowIso;
      const nowMs = yield* Clock.currentTimeMillis;
      const replyUuid = yield* random.uuidV4();
      const res = yield* store.answerQuestionAtomically({
        questionId: input.questionId,
        answer: input.answer.trim(),
        answeredBy: input.answeredBy,
        now,
        makeReplyOutbox: (batch, resumedTask) => {
          const batchKey = batch.map((q) => q.id).join(",");
          let waitForRunId: string | null = null;
          for (let i = batch.length - 1; i >= 0; i--) {
            const candidate = batch[i]?.originRunId ?? null;
            if (candidate !== null) {
              waitForRunId = candidate;
              break;
            }
          }
          return {
            id: makeShortId(replyUuid, "botout"),
            dedupeKey: `reply-batch:${resumedTask.id}:${resumedTask.dispatchId ?? ""}:${batchKey}`,
            kind: "worker_reply",
            runId: run.id,
            taskId: resumedTask.id,
            projectId: run.projectId,
            targetThreadId: resumedTask.workerThreadId ?? existing.workerThreadId,
            senderThreadId: run.coordinatorThreadId,
            waitForRunId,
            text: buildCombinedReplyText(input.answeredBy, batch),
            commandId: CommandId.make(`bot:reply:${replyUuid}`),
            messageId: MessageId.make(`bot-msg:reply:${replyUuid}`),
            mode: "auto",
            nextAttemptAtMs: nowMs,
            createdAt: now,
          };
        },
      });
      if (!res.answered || !res.question || !res.task) {
        return yield* makeBotCollabError(
          "already_answered",
          `Question ${input.questionId} was already answered.`,
        );
      }

      const timelineRow = yield* store.findTimelineByTaskAndKind({
        relatedTaskId: res.task.id,
        kind: "worker_qa",
      });
      if (timelineRow && timelineRow.status === "pending") {
        yield* store.updateTimelineRecord({
          id: timelineRow.id,
          secondaryDetail: input.answer.trim(),
          status: "answered",
          noActionNeeded: true,
          now,
        });
      }

      const answeredItem = yield* store.getItemByWorkerTask(res.task.id);
      if (answeredItem) yield* linkItemToActiveRun(answeredItem.botId, answeredItem.id);
      yield* publishSnapshot;
      if (res.resumed) {
        yield* flushOutbox;
      }
      yield* maybeRunPendingWrapUpByThread(run.coordinatorThreadId);
      return { question: res.question, task: res.task };
    },
  );

  const workerDone: BotCollabService["Service"]["workerDone"] = Effect.fn(
    "BotCollabService.workerDone",
  )(function* (input) {
    const task = yield* resolveWorkerTask({
      callerThreadId: input.callerThreadId,
      taskId: input.taskId,
      dispatchId: input.dispatchId,
      allowedStatuses: ["running", "stuck"],
    });
    if (!workIsWithWorker(task)) {
      return yield* makeBotCollabError(
        "already_submitted",
        `worker_done was already submitted for task ${task.id} at ${task.workerDoneSubmittedAt}.`,
      );
    }

    const writeTask = isRepoWriteTask(task) && task.repoPath !== null && task.targetBranch !== null;
    let changedFiles = [...(input.changedFiles ?? [])];
    let committedOutcome: Extract<
      BotRepoWorkspace.FinalizeMainRepoOutcome,
      { readonly kind: "committed" }
    > | null = null;
    let commitNote: string | null = null;

    if (input.status === "completed" && writeTask && BotTaskWorktree.hasOwnWorktree(task)) {
      const repoPath = task.repoPath!;
      const targetBranch = task.targetBranch!;
      const worktreePath = task.worktreePath!;
      // Only this step is serialized per repository: the merge queue.
      const outcome = yield* withKeyedLock(
        repoLandLocks,
        repoLockKey(task),
        BotTaskWorktree.landTaskWorktree(gitDriver, {
          repoPath,
          targetBranch,
          worktreePath,
          commitTitle: task.title,
        }),
      );
      if (outcome.kind === "not_ready") {
        return yield* makeBotCollabError("worktree_not_ready", outcome.reason);
      }
      if (outcome.kind === "hook_failed") {
        return yield* makeBotCollabError(
          "pre_commit_failed",
          `${outcome.reason} Fix it in ${worktreePath}, commit, then call \`bot_worker_done\` again.`,
        );
      }
      if (outcome.kind === "conflict") {
        const tries = (mergeConflictTries.get(task.id) ?? 0) + 1;
        if (tries === 1) {
          mergeConflictTries.set(task.id, tries);
          yield* store.setTaskQueue({
            taskId: task.id,
            queue: { reason: "conflict", waitingOn: [] },
            now: yield* nowIso,
          });
          yield* publishSnapshot;
          return yield* makeBotCollabError(
            "merge_conflict",
            `${outcome.reason} Retry once yourself: in ${worktreePath} run \`git rebase ${targetBranch}\`, resolve the conflicts keeping both sides' intent (leave the owner's uncommitted files alone), commit with hooks passing, then call \`bot_worker_done\` again. If it still does not merge, the task goes to the coordinator.`,
          );
        }
        mergeConflictTries.delete(task.id);
        return yield* workerDone({
          ...input,
          status: "failed",
          needsCoordinator: true,
          needsCoordinatorReason: `Still does not merge after one retry: ${outcome.reason}`.slice(
            0,
            500,
          ),
          result: [
            input.result ?? "",
            `Merge conflict after one retry. The work is kept in ${worktreePath}. ${outcome.reason}`,
          ]
            .filter(Boolean)
            .join("\n\n"),
        });
      }
      mergeConflictTries.delete(task.id);
      yield* store.setTaskQueue({ taskId: task.id, queue: null, now: yield* nowIso });
      if (outcome.kind === "committed") {
        committedOutcome = outcome;
        if (outcome.changedFiles.length > 0) changedFiles = [...outcome.changedFiles];
        const outside = BotRepoWorkspace.filesOutsideScope(outcome.changedFiles, task.scope);
        commitNote =
          outside.length > 0
            ? `Files outside scope: ${outside.slice(0, 10).join(", ")}${outside.length > 10 ? ` (+${outside.length - 10} more)` : ""}`
            : null;
      }
    } else if (input.status === "completed" && writeTask) {
      const repoPath = task.repoPath!;
      const targetBranch = task.targetBranch!;
      const outcome = yield* withKeyedLock(
        repoLandLocks,
        repoLockKey(task),
        Effect.gen(function* () {
          const baseline = yield* loadTaskBaseline(task.id);
          return yield* BotRepoWorkspace.finalizeMainRepoTask(gitDriver, fs, pathService, {
            repoPath,
            targetBranch,
            baseline,
            fallbackBaseHead: task.mergeExpectedTip ?? null,
            commitTitle: task.title,
          });
        }),
      );

      if (outcome.kind === "not_ready") {
        return yield* makeBotCollabError("worktree_not_ready", outcome.reason);
      }
      if (outcome.kind === "owner_conflict") {
        return yield* makeBotCollabError(
          "owner_conflict",
          `${outcome.reason} Do NOT overwrite the owner's uncommitted files; revert your edits to those files or call \`bot_ask\` to alert the owner.`,
        );
      }
      if (outcome.kind === "hook_failed") {
        return yield* makeBotCollabError("pre_commit_failed", outcome.reason);
      }

      yield* clearTaskBaseline(task.id);
      if (outcome.kind === "committed") {
        committedOutcome = outcome;
        if (outcome.changedFiles.length > 0) {
          changedFiles = [...outcome.changedFiles];
        }
        const notes: Array<string> = [];
        if (outcome.autoCommitted) {
          notes.push("Auto-committed worker changes on main checkout.");
        }
        if (outcome.baseHead !== null && task.scope.length > 0) {
          const diffFiles =
            outcome.changedFiles.length > 0
              ? outcome.changedFiles
              : yield* BotRepoWorkspace.changedFilesBetween(
                  gitDriver,
                  repoPath,
                  outcome.baseHead,
                  outcome.commitSha,
                );
          const outside = BotRepoWorkspace.filesOutsideScope(diffFiles, task.scope);
          if (outside.length > 0) {
            notes.push(
              `Files outside scope: ${outside.slice(0, 10).join(", ")}${outside.length > 10 ? ` (+${outside.length - 10} more)` : ""}`,
            );
          }
        }
        commitNote = notes.length > 0 ? notes.join(" ") : null;
      }
    } else if (input.status === "failed" && writeTask) {
      yield* rollbackAndMaybeClearBaseline(task);
    } else if (changedFiles.length === 0 && task.worktreePath) {
      const status = yield* gitDriver
        .status({ cwd: task.worktreePath })
        .pipe(Effect.orElseSucceed(() => null));
      if (status && status.workingTree.files.length > 0) {
        changedFiles = status.workingTree.files.map((file) => file.path);
      }
    }

    const now = yield* nowIso;
    // A worker can paste a key into its report; blank it before the database and the wake message.
    const redact = yield* Effect.promise(() => BotVault.secretRedactor());
    const safeSummary = redact(input.summary.trim());
    changedFiles = changedFiles.map(redact);
    const safeResult = input.result?.trim() ? redact(input.result.trim()) : null;
    const needsCoordinator = input.needsCoordinator === true;
    const safeNeedsReason =
      needsCoordinator && input.needsCoordinatorReason?.trim()
        ? redact(input.needsCoordinatorReason.trim()).slice(0, 500)
        : null;
    const boardRes = yield* resolveOptionalBoard(
      `worker:${task.id}:${task.dispatchId!}`,
      input.board,
      redact,
    );
    const accepted = yield* store.submitWorkerDoneOnce({
      taskId: task.id,
      workerThreadId: input.callerThreadId,
      dispatchId: task.dispatchId!,
      resultStatus: input.status,
      summary: safeSummary,
      result: safeResult,
      board: boardRes.provided ? boardRes.board : null,
      changedFiles,
      needsCoordinator,
      needsCoordinatorReason: safeNeedsReason,
      now,
    });
    if (!accepted) {
      return yield* makeBotCollabError(
        "already_submitted",
        `worker_done was already submitted for task ${task.id}.`,
      );
    }

    yield* releaseItemsFromEndedTask(task, now);

    const run = yield* store.getRun(task.runId);
    let shouldTriggerPostMerge = false;
    if (committedOutcome !== null && task.repoPath !== null && task.targetBranch !== null) {
      const repoSettings = yield* repoSettingsFor(task.repoPath);
      const shouldEnqueuePostMerge =
        run !== null && (repoSettings.checkCommand !== "" || repoSettings.installCommand !== "");
      yield* store.recordTaskCommit({
        taskId: task.id,
        expectedDispatchId: task.dispatchId!,
        commitSha: committedOutcome.commitSha,
        changedFiles,
        note: commitNote,
        ...(shouldEnqueuePostMerge
          ? {
              enqueuePostMerge: {
                repoPath: task.repoPath,
                targetBranch: task.targetBranch,
                runId: run.id,
                projectId: run.projectId,
                coordinatorThreadId: run.coordinatorThreadId,
              },
            }
          : {}),
        now,
      });
      shouldTriggerPostMerge = shouldEnqueuePostMerge;
    }

    yield* scheduleRepoWaiters(task);
    if (shouldTriggerPostMerge && task.repoPath !== null) {
      yield* maybeTriggerPostMergeForRepo(task.repoPath);
    }
    const runStatus = yield* recomputeRunStatus(task.runId);
    const updatedTask = (yield* store.getTask(task.id)) ?? task;
    if (run && isPatrolWorkerTask(task)) {
      yield* finishPatrolWorker({
        task: updatedTask,
        run,
        status: input.status,
        summary: safeSummary,
        needsCoordinator,
        needsReason: safeNeedsReason,
      });
      yield* flushOutbox;
      yield* publishSnapshot;
      return { task: updatedTask, runStatus };
    }
    const quiet = run
      ? yield* isQuietCompletion(updatedTask, run, { requireLinkedItems: true })
      : false;
    if (run && quiet) {
      yield* recordQuiet({
        threadId: run.coordinatorThreadId,
        dedupeKey: `done:${task.id}:${task.dispatchId!}`,
        line: `Worker "${task.title}" (${task.id}) finished: ${safeSummary.slice(0, 300)}`,
      });
    } else if (run) {
      const notify = (folder: ReadonlyArray<string>) =>
        enqueueWake({
          run,
          taskId: task.id,
          text: [
            `[Bot Worker Done]`,
            `Task: ${task.id} (${task.title})`,
            `Status: ${input.status}`,
            ...(committedOutcome ? [`Commit: ${committedOutcome.commitSha}`] : []),
            ...(task.worktreePath ? [`Worktree: ${task.worktreePath}`] : []),
            ...folder,
            ...(needsCoordinator
              ? [`Worker asks you to act: ${safeNeedsReason ?? "(no reason given)"}`]
              : []),
            ...workerDoneDetailLines({
              taskId: task.id,
              changedFiles,
              summary: safeSummary,
              result: safeResult,
            }),
            `Run Status: ${runStatus}`,
          ].join("\n"),
          dedupeKey: `done:${task.id}:${task.dispatchId!}`,
          senderThreadId: task.workerThreadId,
        });
      yield* notify([]);
    }
    // Not delivered yet, so an Item this report closes can ride along in the same wake.
    yield* maybeAutoCloseItemsForTask(task.id);
    const shouldDeferWakeFlush =
      run !== null &&
      !quiet &&
      input.status === "completed" &&
      !needsCoordinator &&
      (yield* store.listTasksByRun(task.runId)).some(
        (sibling) =>
          sibling.id !== task.id && (sibling.status === "running" || sibling.status === "stuck"),
      );
    if (!shouldDeferWakeFlush) {
      yield* flushOutbox;
    }
    yield* publishSnapshot;
    if (run) yield* maybeRunPendingWrapUpByThread(run.coordinatorThreadId);
    return { task: updatedTask, runStatus };
  });

  const SETTLED_TASK_STATUSES = new Set<BotTaskRecord["status"]>([
    "completed",
    "failed",
    "cancelled",
  ]);

  /**
   * A dispatch that asked for `autoClose` closes its Item once every linked task has landed
   * (cancelled ones don't count) and no question was left unanswered. A failed task keeps the
   * Item open: the coordinator decides what a failure means. The coordinator only hears about it.
   */
  const maybeAutoCloseItemsForTask = Effect.fn("BotCollabService.maybeAutoCloseItemsForTask")(
    function* (taskId: string) {
      const task = yield* store.getTask(taskId);
      if (!task) return;
      if (task.resultStatus === null && !SETTLED_TASK_STATUSES.has(task.status)) return;
      const run = yield* store.getRun(task.runId);
      if (!run) return;
      const bot = yield* store.getBotByHomeThread(run.coordinatorThreadId);
      if (!bot || bot.deletedAt !== null) return;
      const items = yield* store.listOpenItemsForTask({ botId: bot.id, taskId });
      const closed: Array<BotItemRecord> = [];
      for (const item of items) {
        if (item.autoClose !== true) continue;
        const ids = itemWorkerTaskIds(item);
        if (ids.length === 0) continue;
        let blocked = false;
        const summaries: Array<string> = [];
        for (const id of ids) {
          const linked = id === task.id ? task : yield* store.getTask(id);
          if (!linked) {
            blocked = true;
            break;
          }
          if (
            linked.status === "cancelled" ||
            (linked.status === "failed" && linked.errorMessage === "Cancelled.")
          ) {
            continue;
          }
          const settling =
            linked.resultStatus === null && !SETTLED_TASK_STATUSES.has(linked.status);
          if (settling || linked.status === "failed" || linked.resultStatus === "failed") {
            blocked = true;
            break;
          }
          if (linked.dispatchId) {
            const questions = yield* store.listQuestionsByDispatch({
              taskId: linked.id,
              dispatchId: linked.dispatchId,
            });
            // A worker that finished without waiting had its open question closed by T3, unanswered.
            if (
              questions.some(
                (question) =>
                  question.status === "pending" ||
                  question.answer === BotCollabStore.SETTLED_BEFORE_REPLY_ANSWER,
              )
            ) {
              blocked = true;
              break;
            }
          }
          summaries.push(
            `${linked.id} ${linked.resultStatus ?? linked.status}: ${(linked.summary ?? "").trim().slice(0, 240)}`,
          );
        }
        if (blocked || summaries.length === 0) continue;
        const note =
          `Closed automatically: every linked worker finished. ${summaries.join(" | ")}`.slice(
            0,
            2000,
          );
        const updated = yield* store.updateItem({
          itemId: item.id,
          state: "done",
          assigneeType: "bot",
          assigneeLabel: null,
          closeNote: note,
          conclusion: yield* latestItemConclusion(item),
          board: item.board ?? (yield* latestItemBoard(item)),
          now: yield* nowIso,
        });
        if (updated && updated.state === "done") closed.push(updated);
      }
      if (closed.length === 0) return;
      for (const item of closed) yield* reportHandoverClosed(item);
      const itemLines = closed.map(
        (item) =>
          `Item #${item.number} (${item.title}) was closed automatically. Do not close it again.`,
      );
      // This task's own report is usually still queued: say it there, and send nothing extra.
      const attached = yield* store.appendLineToPendingWake({
        dedupeKeys: [
          `done:${task.id}:${task.dispatchId ?? ""}`,
          `done:${task.id}:${task.dispatchId ?? ""}:merged`,
        ],
        line: itemLines.join("\n"),
      });
      // A landing already noted for the Bot's next turn says the same thing.
      const alreadyNoted =
        attached || (yield* store.hasQuietEvent(`done:${task.id}:${task.dispatchId ?? ""}:merged`));
      if (!alreadyNoted) {
        yield* recordQuiet({
          threadId: run.coordinatorThreadId,
          dedupeKey: `auto-close:${task.id}:${task.dispatchId ?? ""}:${closed.map((item) => item.id).join(",")}`,
          line: closed
            .map((item) => `Item #${item.number} (${item.title}) closed automatically.`)
            .join(" "),
        });
      }
      yield* maybeRunPendingWrapUp(bot.id);
    },
  );

  const postMergeRunningThreadByRepo = new Map<string, string>();
  const postMergeTriggerLocks = new Map<string, Semaphore.Semaphore>();
  interface PostMergeProgress {
    readonly attemptId: string;
    readonly run: BotRunRecord;
    readonly targetBranch: string;
    readonly taskIds: ReadonlyArray<string>;
    readonly latestSha: string;
    step: string;
  }
  const postMergeProgressByRepo = new Map<string, PostMergeProgress>();
  // The commit each repository's post-merge checks last passed on: the next run checks only what
  // merged since, instead of every unpushed commit again.
  const lastCheckedShaByRepo = new Map<string, string>();

  const repoSettingsFor = Effect.fn("BotCollabService.repoSettingsFor")(function* (
    repoPath: string,
  ) {
    const own = yield* store.getRepoSettings(repoPath);
    return own ?? { repoPath, ...(yield* readGlobalDefaults).repoDefaults };
  });

  const hasCjk = (...texts: ReadonlyArray<string | null | undefined>) =>
    texts.some((text) => text !== null && text !== undefined && /[\u3400-\u9fff]/.test(text));

  /**
   * A check or install that failed after a merge gets one fix task on the same Item, with the
   * failing step's log, at the default worker model. Once per batch; a failure of that fix is the
   * Bot's. True when the fix was dispatched.
   */
  const autoFixPostMerge = Effect.fn("BotCollabService.autoFixPostMerge")(function* (input: {
    readonly run: BotRunRecord;
    readonly repoPath: string;
    readonly targetBranch: string;
    readonly taskIds: ReadonlyArray<string>;
    readonly step: string;
    readonly log: string;
  }) {
    const { run } = input;
    const bot = yield* store.getBotByHomeThread(run.coordinatorThreadId);
    if (!bot || bot.deletedAt !== null || bot.paused) return false;
    for (const id of input.taskIds) {
      if (yield* store.hasQuietEvent(`post-merge-fix-task:${id}`)) return false;
    }
    const merged: Array<BotTaskRecord> = [];
    for (const id of input.taskIds) {
      const task = yield* store.getTask(id);
      if (task) merged.push(task);
    }
    const batchKey = `post-merge-autofix:${[...input.taskIds].toSorted().join(",")}`;
    const now = yield* nowIso;
    const claimed = yield* store.addQuietEvent({
      id: yield* newId("botq"),
      threadId: run.coordinatorThreadId,
      dedupeKey: batchKey,
      text: "",
      createdAt: now,
    });
    if (!claimed) return false;

    const mergedIds = new Set(input.taskIds);
    const item = (yield* store.listItemsByBot(bot.id))
      .filter((entry) => itemWorkerTaskIds(entry).some((id) => mergedIds.has(id)))
      .toSorted((a, b) => b.number - a.number)[0];
    if (item && !OPEN_ITEM_STATES.has(item.state)) {
      yield* store.updateItem({
        itemId: item.id,
        state: "in_progress",
        waitingReason: null,
        bumpMovedAt: true,
        now,
      });
    }
    const titles = merged.map((task) => `- ${task.title}`).join("\n");
    const dispatched = yield* dispatch({
      coordinatorThreadId: ThreadId.make(run.coordinatorThreadId),
      runId: run.id,
      tasks: [
        {
          title: `Fix ${input.step} on ${input.targetBranch} after merge`,
          spec: [
            `After these tasks were merged into \`${input.targetBranch}\` of ${input.repoPath}, the post-merge step \`${input.step}\` failed:`,
            titles || "(merged tasks unknown)",
            ``,
            `Last output of the failing step:`,
            "```",
            input.log.trim() || "(no output)",
            "```",
            ``,
            `Find the cause and fix it so that step passes again. Keep the change small and do not undo the merged work. Put what you did in plain words in the \`bot_worker_done\` summary.`,
          ].join("\n"),
          repo: input.repoPath,
          ...(item ? { itemId: item.id, autoClose: true } : {}),
        },
      ],
    }).pipe(Effect.exit);
    if (dispatched._tag !== "Success") return false;
    const fixTask = dispatched.value.tasks.at(-1);
    if (fixTask) {
      yield* store.addQuietEvent({
        id: yield* newId("botq"),
        threadId: run.coordinatorThreadId,
        dedupeKey: `post-merge-fix-task:${fixTask.id}`,
        text: "",
        createdAt: now,
      });
    }
    const zh = hasCjk(...merged.map((task) => task.title));
    yield* recordQuiet({
      threadId: run.coordinatorThreadId,
      dedupeKey: `post-merge-autofix-note:${batchKey}`,
      line: `Post-merge ${input.step} failed on ${input.targetBranch}; T3 dispatched fix task ${fixTask?.id ?? "?"}${item ? ` on Item #${item.number}` : ""}.`,
      notice: {
        title: zh
          ? `合入后检查没过（${input.step}），已自动派工人修复`
          : `Post-merge ${input.step} failed; a worker was dispatched to fix it`,
        detail: clipText(input.log, 400),
        status: "failed",
        taskId: fixTask?.id ?? null,
      },
    });
    return true;
  });

  /** A failed check or install nobody is fixing shows on its Item, the only place the owner looks. */
  const markPostMergeFailed = Effect.fn("BotCollabService.markPostMergeFailed")(
    function* (input: {
      readonly coordinatorThreadId: string;
      readonly taskIds: ReadonlyArray<string>;
      readonly step: string;
      readonly zh: boolean;
    }) {
      const bot = yield* store.getBotByHomeThread(input.coordinatorThreadId);
      if (!bot || bot.deletedAt !== null) return;
      const merged = new Set(input.taskIds);
      const item = (yield* store.listItemsByBot(bot.id))
        .filter((entry) => itemWorkerTaskIds(entry).some((id) => merged.has(id)))
        .toSorted((a, b) => b.number - a.number)[0];
      if (!item || item.state === "dropped") return;
      yield* store.updateItem({
        itemId: item.id,
        state: "waiting",
        waitingReason: input.zh
          ? `代码已合入，但合入后的 ${input.step} 没过，自动修复也没成。`
          : `The code is merged, but the ${input.step} after the merge failed and the automatic fix did not help.`,
        bumpMovedAt: true,
        now: yield* nowIso,
      });
      yield* publishSnapshot;
    },
    Effect.ignoreCause({ log: true }),
  );

  const runPostMergeForRepo = Effect.fn("BotCollabService.runPostMergeForRepo")(
    function* (repoPath: string) {
      const progress = postMergeProgressByRepo.get(repoPath);
      if (!progress) return;
      const taskIds = progress.taskIds;
      const attemptId = progress.attemptId;
      const commands: Array<{
        readonly pid: number;
        readonly command: string;
        readonly startedAtMs: number;
      }> = [];
      const commandLock = Semaphore.makeUnsafe(1);
      const writeLive = Effect.fn("BotCollabService.writePostMergeLive")(function* () {
        yield* store.updatePostMergeLive({
          attemptId,
          step: progress.step,
          commands: [...commands],
          now: yield* nowIso,
        });
      });
      const setStep = Effect.fn("BotCollabService.setPostMergeStep")(function* (step: string) {
        progress.step = step;
        yield* commandLock.withPermits(1)(writeLive());
      });
      const runTracked = Effect.fn("BotCollabService.runTrackedPostMergeCommand")(function* (
        cwd: string,
        command: string,
        args: ReadonlyArray<string>,
        timeoutMs: number,
      ) {
        const startedAtMs = yield* Clock.currentTimeMillis;
        const handle = BotVault.startRepoCommand(cwd, command, args, timeoutMs);
        if (handle.pid !== null) {
          const pid = handle.pid;
          yield* commandLock.withPermits(1)(
            Effect.gen(function* () {
              commands.push({ pid, command: [command, ...args].join(" "), startedAtMs });
              yield* writeLive();
            }),
          );
        }
        const result = yield* Effect.promise(() => handle.result);
        if (handle.pid !== null) {
          const pid = handle.pid;
          yield* commandLock.withPermits(1)(
            Effect.gen(function* () {
              const index = commands.findIndex((entry) => entry.pid === pid);
              if (index >= 0) commands.splice(index, 1);
              yield* writeLive();
            }),
          );
        }
        return result;
      });
      const settings = yield* repoSettingsFor(repoPath);
      const runCommand = (command: string, timeoutMs: number) =>
        runTracked(repoPath, "/bin/sh", ["-c", command], timeoutMs);

      yield* setStep(
        settings.checkCommand !== ""
          ? settings.prebuildCommand !== ""
            ? "check and build"
            : "check"
          : "install",
      );
      // The build does not depend on the check, so it runs beside it; a failed build is not judged here.
      const prebuild =
        settings.prebuildCommand !== ""
          ? yield* runCommand(settings.prebuildCommand, 20 * 60_000).pipe(
              Effect.forkIn(serviceScope),
            )
          : null;
      let checkSummary = "skipped (no check command)";
      let checkOk = true;
      let failedStep: { readonly step: string; readonly log: string } | null = null;
      if (settings.checkCommand !== "") {
        const headBeforeCheck = yield* gitText(repoPath, ["rev-parse", "HEAD"]);
        const lastChecked = lastCheckedShaByRepo.get(repoPath);
        const since =
          lastChecked !== undefined &&
          (yield* BotRepoWorkspace.isAncestor(gitDriver, repoPath, lastChecked, "HEAD")) === true
            ? lastChecked
            : "";
        const res = yield* runCommand(
          settings.checkCommand.replaceAll("{since}", since),
          15 * 60_000,
        );
        if (res.ok && headBeforeCheck !== null) lastCheckedShaByRepo.set(repoPath, headBeforeCheck);
        checkOk = res.ok;
        if (!res.ok) failedStep = { step: "check", log: res.output.slice(-3000) };
        checkSummary = res.ok
          ? "check passed"
          : `check failed (exit ${res.exitCode}): ${res.output.slice(-600)}`;
      }

      if (prebuild !== null) {
        yield* setStep("build");
        yield* Fiber.await(prebuild);
      }
      let installSummary = "skipped";
      let installTail = "";
      if (settings.installCommand === "") {
        installSummary = "skipped (no install command)";
      } else if (!checkOk) {
        installSummary = "skipped (check failed)";
      } else {
        yield* setStep("install");
        const res = yield* runCommand(settings.installCommand, 20 * 60_000);
        const lastLines = res.output.split("\n").filter(Boolean).slice(-4).join(" | ");
        installTail = res.ok ? clipText(lastLines, 240) : "";
        installSummary = res.ok
          ? lastLines || "install completed"
          : `install failed (exit ${res.exitCode}): ${res.output.slice(-600)}`;
        if (!res.ok) failedStep = { step: "install", log: res.output.slice(-3000) };
      }

      const headSha = yield* gitText(repoPath, ["rev-parse", "HEAD"]);
      const shaLine = `Main SHA: ${headSha?.slice(0, 10) ?? "(unknown)"}`;

      const coordinatorIsBot =
        (yield* store.getBotByHomeThread(progress.run.coordinatorThreadId))?.deletedAt === null;
      if (coordinatorIsBot) {
        const sha = (headSha ?? progress.latestSha).slice(0, 10);
        if (failedStep === null) {
          const zh = hasCjk(progress.run.objective);
          const installed = settings.installCommand !== "";
          yield* recordQuiet({
            threadId: progress.run.coordinatorThreadId,
            dedupeKey: `post-merge:${repoPath}:${headSha ?? progress.latestSha}:${taskIds.join(",")}`,
            line: installed
              ? `Installed at ${sha}.`
              : `Post-merge checks passed at ${sha}; nothing to install.`,
            notice: {
              title: installed
                ? zh
                  ? `已安装（${sha}）`
                  : `Installed (${sha}).`
                : zh
                  ? `合入后检查通过（${sha}）`
                  : `Post-merge checks passed (${sha}).`,
              ...(installed && installTail !== "" ? { detail: installTail } : {}),
              status: "info",
              taskId: taskIds[0] ?? null,
            },
          });
          yield* store.finishPostMerge(attemptId);
          return;
        }
        const fixing = yield* autoFixPostMerge({
          run: progress.run,
          repoPath,
          targetBranch: progress.targetBranch,
          taskIds,
          step: failedStep.step,
          log: failedStep.log,
        }).pipe(Effect.orElseSucceed(() => false));
        if (fixing) {
          yield* store.finishPostMerge(attemptId);
          return;
        }
        yield* markPostMergeFailed({
          coordinatorThreadId: progress.run.coordinatorThreadId,
          taskIds,
          step: failedStep.step,
          zh: hasCjk(progress.run.objective),
        });
      }

      yield* store.finishPostMerge(attemptId);
      yield* enqueueAndFlushWake({
        run: progress.run,
        taskId: taskIds[0] ?? null,
        text: [
          `[Bot Post-Merge Check & Install]`,
          `Repo: ${repoPath} (${progress.targetBranch})`,
          `Merged Tasks: ${taskIds.join(", ")}`,
          `Checks: ${checkSummary}`,
          `Install: ${installSummary}`,
          shaLine,
          ...(failedStep && coordinatorIsBot
            ? [
                `T3 has already tried an automatic fix for this batch, or could not start one: decide what to do.`,
              ]
            : []),
        ].join("\n"),
        dedupeKey: `post-merge:${repoPath}:${headSha ?? progress.latestSha}:${taskIds.join(",")}`,
      });
    },
    (effect, repoPath) =>
      effect.pipe(
        Effect.ensuring(
          Effect.gen(function* () {
            const threadId = postMergeRunningThreadByRepo.get(repoPath);
            postMergeRunningThreadByRepo.delete(repoPath);
            postMergeProgressByRepo.delete(repoPath);
            yield* maybeTriggerPostMergeForRepo(repoPath);
            yield* scheduleRepoWritersAfterPostMerge(repoPath);
            if (threadId) yield* maybeRunPendingWrapUpByThread(threadId);
          }),
        ),
        Effect.ignoreCause({ log: true }),
      ),
  );

  const maybeTriggerPostMergeForRepo = Effect.fn("BotCollabService.maybeTriggerPostMergeForRepo")(
    function* (repoPath: string | null): Effect.fn.Return<void> {
      if (!repoPath) return;
      // Once claimed, an interrupted caller must not leave the batch reserved with nobody running it.
      const dropped = yield* withKeyedLock(
        postMergeTriggerLocks,
        repoPath,
        triggerPostMergeLocked(repoPath),
      ).pipe(Effect.uninterruptible);
      if (dropped !== null) yield* maybeRunPendingWrapUpByThread(dropped);
    },
  );

  /** Returns the thread whose batch was dropped without a check, or null. */
  const triggerPostMergeLocked = Effect.fn("BotCollabService.triggerPostMergeLocked")(function* (
    repoPath: string,
  ): Effect.fn.Return<string | null> {
    const pending = yield* store.getPostMergePending(repoPath);
    if (!pending) return null;
    const settings = yield* repoSettingsFor(repoPath);
    if (settings.checkCommand === "" && settings.installCommand === "") {
      yield* store.deletePostMergePending(repoPath);
      return pending.coordinatorThreadId;
    }
    if (postMergeRunningThreadByRepo.has(repoPath)) return null;
    const active = yield* store.listActiveTasks();
    if (
      active.some(
        (task) =>
          task.repoPath === repoPath &&
          (task.status === "running" || task.status === "waiting_reply" || task.status === "stuck"),
      )
    ) {
      return null;
    }
    const queuedSameRepoWriters = active.filter(
      (task) => task.repoPath === repoPath && task.status === "queued" && isRepoWriteTask(task),
    );
    if (queuedSameRepoWriters.length > 0) {
      const runStateCache = new Map<
        string,
        {
          readonly activeAndUnpaused: boolean;
          readonly taskById: ReadonlyMap<string, BotTaskRecord>;
          readonly gateById: ReadonlyMap<string, BotGateRecord>;
        }
      >();
      for (const candidate of queuedSameRepoWriters) {
        let cached = runStateCache.get(candidate.runId);
        if (cached === undefined) {
          const candidateRun = yield* store.getRun(candidate.runId);
          const activeAndUnpaused =
            candidateRun !== null &&
            candidateRun.status === "active" &&
            !(yield* isBotPausedForThread(candidateRun.coordinatorThreadId));
          const [runTasks, runGates] = activeAndUnpaused
            ? yield* Effect.all([
                store.listTasksByRun(candidate.runId),
                store.listGatesByRun(candidate.runId),
              ])
            : [[], []];
          cached = {
            activeAndUnpaused,
            taskById: new Map(runTasks.map((t) => [t.id, t])),
            gateById: new Map(runGates.map((g) => [g.id, g])),
          };
          runStateCache.set(candidate.runId, cached);
        }
        if (!cached.activeAndUnpaused) continue;
        const depsSatisfied = candidate.dependsOn.every(
          (depId) => cached.taskById.get(depId)?.status === "completed",
        );
        if (!depsSatisfied) continue;
        if (candidate.gateId) {
          const gate = cached.gateById.get(candidate.gateId);
          if (!gate || gate.status !== "approved") continue;
        }
        return null;
      }
    }
    // A row still marked running belongs to this process or to a command a restart left
    // behind. A live command must not be joined by a second check; a dead one stays until
    // sweep marks it interrupted, and that pass then starts whatever is still waiting.
    const running = (yield* store.listRunningPostMerge()).find((row) => row.repoPath === repoPath);
    if (running) return null;
    const run = yield* store.getRun(pending.runId);
    if (!run) {
      yield* store.deletePostMergePending(repoPath);
      return pending.coordinatorThreadId;
    }
    const repoExists = yield* fs.exists(repoPath).pipe(Effect.orElseSucceed(() => true));
    if (!repoExists) {
      yield* store.deletePostMergePending(repoPath);
      return pending.coordinatorThreadId;
    }
    const attemptId = yield* newId("botpm");
    const startedAt = yield* nowIso;
    // Reserve this attempt before the write, so a sweep between the commit and the
    // next tick sees the row as this process's and does not mark it interrupted.
    postMergeProgressByRepo.set(repoPath, {
      attemptId,
      run,
      targetBranch: pending.targetBranch,
      taskIds: pending.taskIds,
      latestSha: pending.latestSha,
      step: "starting",
    });
    postMergeRunningThreadByRepo.set(repoPath, run.coordinatorThreadId);
    const claimedExit = yield* Effect.exit(
      store.claimPostMergePending({
        repoPath,
        attemptId,
        step: "starting",
        startedAt,
        now: startedAt,
      }),
    );
    if (claimedExit._tag !== "Success" || claimedExit.value === null) {
      if (postMergeProgressByRepo.get(repoPath)?.attemptId === attemptId) {
        postMergeProgressByRepo.delete(repoPath);
        postMergeRunningThreadByRepo.delete(repoPath);
        // Forked: scheduling re-enters this repo's trigger lock, which is held here.
        yield* scheduleRepoWritersAfterPostMerge(repoPath).pipe(Effect.forkIn(serviceScope));
      }
      return null;
    }
    const claimed = claimedExit.value;
    postMergeProgressByRepo.set(repoPath, {
      attemptId,
      run,
      targetBranch: claimed.targetBranch,
      taskIds: claimed.taskIds,
      latestSha: claimed.latestSha,
      step: "starting",
    });
    yield* runPostMergeForRepo(repoPath).pipe(Effect.interruptible, Effect.forkIn(serviceScope));
    return null;
  });

  const scheduleRepoWritersAfterPostMerge = Effect.fn(
    "BotCollabService.scheduleRepoWritersAfterPostMerge",
  )(function* (repoPath: string) {
    const runIds = new Set<string>();
    for (const task of yield* store.listActiveTasks()) {
      if (
        task.repoPath === repoPath &&
        (task.status === "queued" || task.status === "waiting_gate") &&
        isRepoWriteTask(task)
      ) {
        runIds.add(task.runId);
      }
    }
    for (const runId of runIds) {
      yield* scheduleReadyTasks(runId).pipe(Effect.ignoreCause({ log: true }));
    }
  });

  /** Re-check every repo this run touched once a task may have left the active set. */
  const triggerPostMergeForRun = Effect.fn("BotCollabService.triggerPostMergeForRun")(function* (
    runId: string,
  ) {
    const pending = yield* store.listPostMergePending();
    if (pending.length === 0) return;
    const waiting = new Set(pending.map((row) => row.repoPath));
    const seen = new Set<string>();
    for (const task of yield* store.listTasksByRun(runId)) {
      if (!task.repoPath || !waiting.has(task.repoPath) || seen.has(task.repoPath)) continue;
      seen.add(task.repoPath);
      yield* maybeTriggerPostMergeForRepo(task.repoPath);
    }
  });

  const triggerPendingPostMerges = Effect.fn("BotCollabService.triggerPendingPostMerges")(
    function* () {
      for (const row of yield* store.listPostMergePending()) {
        yield* maybeTriggerPostMergeForRepo(row.repoPath);
      }
    },
  );

  /**
   * A clean landing the Bot has nothing to do about: its owner already sees the worker's own
   * summary, and every Item it touches closes by itself. Anything else still wakes the Bot.
   */
  const isQuietCompletion = Effect.fn("BotCollabService.isQuietCompletion")(function* (
    task: BotTaskRecord,
    run: BotRunRecord,
    options?: { readonly requireLinkedItems?: boolean },
  ) {
    if (task.needsCoordinator === true || task.resultStatus !== "completed") return false;
    const bot = yield* store.getBotByHomeThread(run.coordinatorThreadId);
    if (!bot || bot.deletedAt !== null) return false;
    if (task.dispatchId) {
      const questions = yield* store.listQuestionsByDispatch({
        taskId: task.id,
        dispatchId: task.dispatchId,
      });
      if (
        questions.some(
          (question) =>
            question.status === "pending" ||
            question.answer === BotCollabStore.SETTLED_BEFORE_REPLY_ANSWER,
        )
      ) {
        return false;
      }
    }
    const items = yield* store.listOpenItemsForTask({ botId: bot.id, taskId: task.id });
    if (options?.requireLinkedItems === true && items.length === 0) return false;
    return items.every((item) => item.autoClose === true);
  });

  const gateCreate: BotCollabService["Service"]["gateCreate"] = Effect.fn(
    "BotCollabService.gateCreate",
  )(function* (input) {
    const run = input.runId
      ? yield* store.getRun(input.runId)
      : yield* store.getActiveRunByCoordinator(input.coordinatorThreadId);
    if (!run) {
      return yield* makeBotCollabError(
        "run_not_found",
        "No matching bot collaboration run found for this thread.",
      );
    }
    if (run.coordinatorThreadId !== input.coordinatorThreadId) {
      return yield* makeBotCollabError(
        "unauthorized",
        `Run ${run.id} belongs to coordinator thread ${run.coordinatorThreadId}.`,
      );
    }

    const blockedTaskIds = [...new Set(input.blockedTaskIds ?? [])];
    for (const taskId of blockedTaskIds) {
      const task = yield* store.getTask(taskId);
      if (!task || task.runId !== run.id) {
        return yield* makeBotCollabError(
          "invalid_request",
          `Blocked task ${taskId} does not exist in run ${run.id}.`,
        );
      }
      if (task.status !== "queued" && task.status !== "waiting_gate") {
        return yield* makeBotCollabError(
          "invalid_state",
          `Task ${taskId} is "${task.status}" and can no longer be blocked by a new gate.`,
        );
      }
    }

    const now = yield* nowIso;
    const gateId = yield* newId("botgate");
    const gate: BotGateRecord = {
      id: gateId,
      runId: run.id,
      title: input.title.trim(),
      question: input.question.trim(),
      blockedTaskIds,
      status: "pending",
      resolutionNote: null,
      resolvedBy: null,
      createdAt: now,
      resolvedAt: null,
    };
    yield* store.createGateAndBlockTasks({ gate, now });
    const coordBot = yield* store.getBotByHomeThread(run.coordinatorThreadId);
    if (coordBot && coordBot.deletedAt === null) {
      const homeShell = yield* threadManagement
        .getThreadShell(ThreadId.make(coordBot.homeThreadId))
        .pipe(Effect.orElseSucceed(() => null));
      yield* store.insertTimelineRecord({
        id: yield* newId("bottl"),
        botId: coordBot.id,
        threadId: coordBot.homeThreadId,
        kind: "worker_gate",
        anchorRunId: homeShell?.activeRunId ?? null,
        anchorMessageId: null,
        title: gate.title,
        detail: gate.question,
        secondaryDetail: null,
        status: "pending",
        noActionNeeded: true,
        relatedTaskId: gate.blockedTaskIds[0] ?? null,
        relatedPeerBotId: null,
        relatedPeerRequestId: null,
        relatedBatchId: null,
        lookedAt: null,
        found: null,
        createdAt: now,
        updatedAt: now,
      });
    }
    yield* publishSnapshot;
    return gate;
  });

  const gateResolve: BotCollabService["Service"]["gateResolve"] = Effect.fn(
    "BotCollabService.gateResolve",
  )(function* (input) {
    const existing = yield* store.getGate(input.gateId);
    if (!existing) {
      return yield* makeBotCollabError("gate_not_found", `Gate ${input.gateId} not found.`);
    }
    const run = yield* store.getRun(existing.runId);
    if (!run) {
      return yield* makeBotCollabError("run_not_found", `Run ${existing.runId} not found.`);
    }
    if (input.callerThreadId !== undefined && run.coordinatorThreadId !== input.callerThreadId) {
      return yield* makeBotCollabError(
        "unauthorized",
        `Only coordinator thread ${run.coordinatorThreadId} or an authorized user may resolve gate ${existing.id}.`,
      );
    }
    if (existing.status !== "pending") {
      return yield* makeBotCollabError(
        "gate_already_resolved",
        `Gate ${input.gateId} is already ${existing.status}.`,
      );
    }
    const now = yield* nowIso;
    const wakeOutbox = yield* makeOutboxInput({
      dedupeKey: `gate:${existing.id}:${input.decision}`,
      kind: "coordinator_wake",
      runId: run.id,
      projectId: run.projectId,
      targetThreadId: run.coordinatorThreadId,
      text: [
        `[Decision Gate ${input.decision.toUpperCase()}]`,
        `Gate: ${existing.id} (${existing.title})`,
        `Decision: ${input.decision} by ${input.resolvedBy}`,
        ...(input.note?.trim() ? [`Note: ${input.note.trim()}`] : []),
      ].join("\n"),
      mode: "queue",
      createdAt: now,
    });

    const resolved = yield* store.resolveGateAndUpdateTasks({
      gateId: input.gateId,
      runId: existing.runId,
      decision: input.decision,
      resolutionNote: input.note?.trim() ?? null,
      resolvedBy: input.resolvedBy,
      now,
      outbox: wakeOutbox,
    });
    if (!resolved) {
      return yield* makeBotCollabError(
        "gate_already_resolved",
        `Gate ${input.gateId} was already resolved.`,
      );
    }
    if (existing.blockedTaskIds[0]) {
      const timelineRow = yield* store.findTimelineByTaskAndKind({
        relatedTaskId: existing.blockedTaskIds[0],
        kind: "worker_gate",
      });
      if (timelineRow && timelineRow.status === "pending") {
        yield* store.updateTimelineRecord({
          id: timelineRow.id,
          secondaryDetail:
            input.note?.trim() || (input.decision === "approved" ? "Approved" : "Rejected"),
          status: input.decision,
          noActionNeeded: true,
          now,
        });
      }
    }
    yield* scheduleReadyTasks(existing.runId);
    yield* flushOutbox;
    yield* publishSnapshot;
    yield* maybeRunPendingWrapUpByThread(run.coordinatorThreadId);
    return resolved;
  });

  const cancelTask: BotCollabService["Service"]["cancelTask"] = Effect.fn(
    "BotCollabService.cancelTask",
  )(function* (input) {
    const task = yield* store.getTask(input.taskId);
    if (!task) {
      return yield* makeBotCollabError("task_not_found", `Task ${input.taskId} not found.`);
    }
    const run = yield* store.getRun(task.runId);
    if (
      input.callerThreadId !== undefined &&
      (!run || run.coordinatorThreadId !== input.callerThreadId)
    ) {
      return yield* makeBotCollabError(
        "unauthorized",
        `Only coordinator thread may cancel task ${input.taskId}.`,
      );
    }
    const now = yield* nowIso;
    const cancelled = yield* withKeyedLock(
      repoLandLocks,
      repoLockKey(task),
      store.cancelTaskAtomically({ taskId: input.taskId, now }),
    );
    if (!cancelled.updated || !cancelled.task) {
      return yield* makeBotCollabError(
        "already_settled",
        `Task ${input.taskId} is already in terminal status "${task.status}" and cannot be cancelled.`,
      );
    }
    if (cancelled.task.workerThreadId) {
      yield* threadManagement
        .dispatch({
          type: "thread.stop",
          commandId: CommandId.make(`bot:cancel:${input.taskId}:${now}`),
          threadId: ThreadId.make(cancelled.task.workerThreadId),
          reason: "Cancelled by user from Bot panel.",
        })
        .pipe(Effect.ignoreCause({ log: true }));
    }
    yield* rollbackAndMaybeClearBaseline(cancelled.task);
    if (run) {
      yield* syncItemsAfterTaskMutation({
        coordinatorThreadId: run.coordinatorThreadId,
        affectedTaskId: input.taskId,
        now,
      });
    }
    yield* scheduleRepoWaiters(cancelled.task);
    yield* maybeAutoCloseItemsForTask(input.taskId);
    yield* flushOutbox;
    yield* publishSnapshot;
    if (run) yield* maybeRunPendingWrapUpByThread(run.coordinatorThreadId);
    return (yield* store.getTask(input.taskId)) ?? cancelled.task;
  });

  /** The owner's panel acts on tasks of a live Bot only. */
  const requireLiveBotTask = Effect.fn("BotCollabService.requireLiveBotTask")(function* (
    taskId: string,
  ) {
    const task = yield* store.getTask(taskId);
    if (!task) {
      return yield* makeBotCollabError("task_not_found", `Task ${taskId} not found.`);
    }
    const run = yield* store.getRun(task.runId);
    const bot = run ? yield* store.getBotByHomeThread(run.coordinatorThreadId) : null;
    if (!run || !bot || bot.deletedAt !== null) {
      return yield* makeBotCollabError("bot_not_found", `Task ${taskId} belongs to no live Bot.`);
    }
    return { task, run };
  });

  const retryTask: BotCollabService["Service"]["retryTask"] = Effect.fn(
    "BotCollabService.retryTask",
  )(function* (input) {
    const { task } = yield* requireLiveBotTask(input.taskId);
    const now = yield* nowIso;
    yield* rollbackAndMaybeClearBaseline(task);
    const reset = yield* store.retryFailedTask({ taskId: input.taskId, now });
    if (!reset) {
      return yield* makeBotCollabError(
        "invalid_state",
        `Task ${input.taskId} did not fail, so it cannot be retried.`,
      );
    }
    taskBaselines.delete(input.taskId);
    const run = yield* store.getRun(task.runId);
    if (run) {
      yield* syncItemsAfterTaskMutation({
        coordinatorThreadId: run.coordinatorThreadId,
        affectedTaskId: input.taskId,
        now,
      });
    }
    yield* recomputeRunStatus(task.runId);
    yield* scheduleReadyTasks(task.runId);
    yield* publishSnapshot;
    return (yield* store.getTask(input.taskId)) ?? reset;
  });

  const dismissTask: BotCollabService["Service"]["dismissTask"] = Effect.fn(
    "BotCollabService.dismissTask",
  )(function* (input) {
    yield* requireLiveBotTask(input.taskId);
    const dismissed = yield* store.dismissFailedTask({
      taskId: input.taskId,
      now: yield* nowIso,
    });
    if (!dismissed) {
      return yield* makeBotCollabError(
        "invalid_state",
        `Task ${input.taskId} did not fail, so there is nothing to give up on.`,
      );
    }
    yield* publishSnapshot;
    return dismissed;
  });

  const resolveConflictWithWorker: BotCollabService["Service"]["resolveConflictWithWorker"] =
    Effect.fn("BotCollabService.resolveConflictWithWorker")(function* (input) {
      const { task, run } = yield* requireLiveBotTask(input.taskId);
      if (task.workerThreadId === null || task.worktreePath === null) {
        return yield* makeBotCollabError(
          "invalid_state",
          `Task ${input.taskId} has no worker to hand the conflict to.`,
        );
      }
      const now = yield* nowIso;
      const resumed = yield* store.resumeConflictedTask({ taskId: input.taskId, now });
      if (!resumed) {
        return yield* makeBotCollabError(
          "invalid_state",
          `Task ${input.taskId} is not waiting on a merge conflict.`,
        );
      }
      const shell = yield* threadManagement
        .getThreadShell(ThreadId.make(task.workerThreadId))
        .pipe(Effect.orElseSucceed(() => null));
      const target = task.targetBranch ?? "main";
      const outbox = yield* makeOutboxInput({
        dedupeKey: `merge-owner:${task.id}:${now}`,
        kind: "worker_reply",
        runId: run.id,
        taskId: task.id,
        projectId: run.projectId,
        targetThreadId: task.workerThreadId,
        senderThreadId: run.coordinatorThreadId,
        waitForRunId: shell?.activeRunId ?? null,
        text: [
          `[Bot Merge Returned]`,
          `Task: ${task.id} (${task.title})`,
          task.mergeNote ?? "The merge did not land.",
          `Your owner asked you to fix it. In your worktree ${task.worktreePath}: run \`git rebase ${target}\`, resolve any conflicts, make sure the pre-commit hook passes (install dependencies first if they are missing), commit, then call \`bot_worker_done\` again with the same taskId and dispatchId.`,
        ].join("\n"),
        mode: "queue",
        createdAt: now,
      });
      yield* store.enqueueOutbox(outbox);
      yield* flushOutbox;
      yield* publishSnapshot;
      return resumed;
    });

  const isUnstartedQueuedTask = (task: BotTaskRecord): boolean =>
    task.status === "queued" &&
    task.dispatchId === null &&
    task.workerThreadId === null &&
    task.worktreePath === null;

  const runTaskAction: BotCollabService["Service"]["taskAction"] = Effect.fn(
    "BotCollabService.taskAction",
  )(function* (input) {
    const now = yield* nowIso;

    const requireOwnedTask = Effect.fn("BotCollabService.requireOwnedTask")(function* (
      taskId: string,
    ) {
      const task = yield* store.getTask(taskId);
      if (!task) {
        return yield* makeBotCollabError("task_not_found", `Task ${taskId} was not found.`);
      }
      const run = yield* store.getRun(task.runId);
      if (!run) {
        return yield* makeBotCollabError("run_not_found", `Run ${task.runId} was not found.`);
      }
      if (run.coordinatorThreadId !== input.callerThreadId) {
        return yield* makeBotCollabError(
          "unauthorized",
          `Task ${taskId} belongs to a different coordinator thread.`,
        );
      }
      return { task, run };
    });

    const forwardAmendToRunningTask = Effect.fn("BotCollabService.forwardAmendToRunningTask")(
      function* (run: BotRunRecord, task: BotTaskRecord) {
        if (
          task.status === "completed" ||
          task.status === "failed" ||
          task.status === "cancelled"
        ) {
          return yield* makeBotCollabError(
            "invalid_state",
            `Task ${task.id} is already ${task.status} and cannot be amended. Dispatch a new task with \`bot_dispatch\` instead.`,
          );
        }
        if (task.status === "waiting_gate") {
          return yield* makeBotCollabError(
            "invalid_state",
            `Task ${task.id} is waiting on a decision gate and cannot be amended directly.`,
          );
        }
        if (!task.workerThreadId) {
          return yield* makeBotCollabError(
            "invalid_state",
            `Task ${task.id} is starting up and does not have a worker thread yet; retry shortly.`,
          );
        }
        const parts: Array<string> = [];
        if (input.title?.trim()) {
          parts.push(`Updated title: ${input.title.trim()}`);
        }
        if (input.appendSpec?.trim()) {
          parts.push(input.appendSpec.trim());
        } else if (input.spec?.trim()) {
          parts.push(input.spec.trim());
        }
        if (input.note?.trim()) {
          parts.push(`Note: ${input.note.trim()}`);
        }
        if (parts.length === 0) {
          return yield* makeBotCollabError(
            "invalid_state",
            `Task ${task.id} is already ${task.status}, so queue fields (scope/dependsOn/target) cannot be changed. Pass \`appendSpec\` or \`spec\` to forward updated instructions to its running worker thread.`,
          );
        }
        const steerText = `[Coordinator Follow-up for ${task.id}]\n${parts.join("\n\n")}`;
        const uuid = yield* random.uuidV4();
        yield* threadManagement
          .sendToThread({
            projectId: ProjectId.make(run.projectId),
            commandId: CommandId.make(`bot:steer:${task.id}:${uuid}`),
            threadId: ThreadId.make(task.workerThreadId),
            senderThreadId: input.callerThreadId,
            messageId: MessageId.make(`bot-msg:steer:${uuid}`),
            text: steerText,
            attachments: [],
            mode: "auto",
            createdBy: "agent",
            creationSource: "mcp",
          })
          .pipe(
            Effect.mapError((error) =>
              makeBotCollabError(
                "orchestration_error",
                `Failed to forward update to worker thread ${task.workerThreadId}: ${String(error)}`,
              ),
            ),
          );
        yield* store.appendEvent({
          runId: run.id,
          taskId: task.id,
          eventType: "task.steered",
          payload: {
            workerThreadId: task.workerThreadId,
            previousStatus: task.status,
            message: steerText,
            note: input.note?.trim() ?? null,
          },
          createdAt: now,
        });
        yield* publishSnapshot;
        return {
          outcome: "forwarded" as const,
          message: `Task ${task.id} is already ${task.status}; forwarded the updated instructions as a steer message to worker thread ${task.workerThreadId}.`,
          task,
          forwardedToThreadId: task.workerThreadId,
        };
      },
    );

    if (input.action === "amend") {
      if (!input.taskId) {
        return yield* makeBotCollabError("invalid_request", "`taskId` is required for `amend`.");
      }
      if (input.spec !== undefined && input.appendSpec !== undefined) {
        return yield* makeBotCollabError(
          "invalid_request",
          "Pass either `spec` (replace) or `appendSpec` (append), not both.",
        );
      }
      const hasMutation =
        input.title !== undefined ||
        input.spec !== undefined ||
        input.appendSpec !== undefined ||
        input.scope !== undefined ||
        input.dependsOn !== undefined ||
        input.target !== undefined ||
        input.itemId !== undefined;
      if (!hasMutation) {
        return yield* makeBotCollabError(
          "invalid_request",
          "Provide at least one field to amend (`title`, `spec`, `appendSpec`, `scope`, `dependsOn`, `target`, or `itemId`).",
        );
      }
      const { task: initialTask, run } = yield* requireOwnedTask(input.taskId);

      const lockOutcome = yield* withRunLock(
        run.id,
        Effect.gen(function* () {
          const current = yield* store.getTask(initialTask.id);
          if (!current) {
            return yield* makeBotCollabError(
              "task_not_found",
              `Task ${initialTask.id} was not found.`,
            );
          }
          if (!isUnstartedQueuedTask(current)) {
            return { kind: "forward" as const, task: current };
          }

          const allTasks = yield* store.listTasksByRun(run.id);
          const taskById = new Map(allTasks.map((t) => [t.id, t]));
          const nextTitle = input.title?.trim() || current.title;
          const nextSpec =
            input.spec !== undefined
              ? input.spec.trim()
              : input.appendSpec !== undefined
                ? `${current.spec}\n\n${input.appendSpec.trim()}`
                : current.spec;
          const nextScope =
            input.scope !== undefined
              ? BotRepoWorkspace.normalizeScope(input.scope, current.repoPath)
              : current.scope;

          let nextDependsOn = current.dependsOn;
          if (input.dependsOn !== undefined) {
            const deduped = [...new Set(input.dependsOn)];
            for (const depId of deduped) {
              if (depId === current.id) {
                return yield* makeBotCollabError(
                  "invalid_request",
                  `Task ${current.id} cannot depend on itself.`,
                );
              }
              const dep = taskById.get(depId);
              if (!dep) {
                return yield* makeBotCollabError(
                  "invalid_request",
                  `Dependency "${depId}" was not found in run ${run.id}.`,
                );
              }
              if (dep.status === "failed" || dep.status === "cancelled") {
                return yield* makeBotCollabError(
                  "invalid_request",
                  `Dependency "${depId}" is already ${dep.status} and cannot satisfy ${current.id}.`,
                );
              }
            }
            const adjacency = new Map<string, ReadonlyArray<string>>();
            for (const t of allTasks) {
              adjacency.set(t.id, t.id === current.id ? deduped : t.dependsOn);
            }
            const cycle = detectCycleInDag(adjacency);
            if (cycle !== null) {
              return yield* makeBotCollabError(
                "invalid_request",
                `Cyclic dependency detected in task graph: ${cycle}`,
              );
            }
            nextDependsOn = deduped;
          }

          let nextTarget = current.target;
          let nextTargetReason = current.targetReason ?? null;
          let nextRuntimeMode = current.runtimeMode;
          let nextInteractionMode = current.interactionMode;
          if (input.target !== undefined) {
            const shell = yield* threadManagement
              .getThreadShell(input.callerThreadId)
              .pipe(
                Effect.mapError((error) =>
                  makeBotCollabError("orchestration_error", String(error)),
                ),
              );
            if (!shell || shell.deletedAt !== null || shell.archivedAt !== null) {
              return yield* makeBotCollabError(
                "thread_not_found",
                `Coordinator thread ${input.callerThreadId} was not found.`,
              );
            }
            const coordinatorBot = yield* store.getBotByHomeThread(input.callerThreadId);
            const coordinatorIsBot = coordinatorBot !== null && coordinatorBot.deletedAt === null;
            const activeLimit = yield* DispatchModeLimit;
            const effectiveParentRuntime = coordinatorIsBot
              ? BOT_RUNTIME_MODE
              : minRuntimeMode(
                  minRuntimeMode(shell.runtimeMode, input.callerLimits?.runtimeMode),
                  activeLimit?.runtimeMode,
                );
            const effectiveParentInteraction = minInteractionMode(
              minInteractionMode(shell.interactionMode, input.callerLimits?.interactionMode),
              activeLimit?.interactionMode,
            );
            const workerDefault = yield* pickWorkerDefault({
              projectId: shell.projectId,
              saved: coordinatorIsBot ? coordinatorBot.workerModelSelection : null,
              session: shell.modelSelection,
            });
            const resolvedConfig = yield* resolveTargetConfiguration({
              projectId: shell.projectId,
              coordinatorSelection: workerDefault.selection,
              parentRuntimeMode: effectiveParentRuntime,
              parentInteractionMode: effectiveParentInteraction,
              target: coordinatorIsBot ? { ...input.target, runtimeMode: undefined } : input.target,
            });
            nextTarget = input.target;
            nextTargetReason = coordinatorIsBot
              ? keptNamedReason(
                  coordinatorBot.workerModelSelection,
                  input.target,
                  input.targetReason,
                )
              : input.targetReason?.trim() || null;
            nextRuntimeMode = coordinatorIsBot ? BOT_RUNTIME_MODE : resolvedConfig.runtimeMode;
            nextInteractionMode = resolvedConfig.interactionMode;
          }

          const coordinatorBot = yield* store.getBotByHomeThread(input.callerThreadId);
          if (input.itemId !== undefined) {
            if (!coordinatorBot || coordinatorBot.deletedAt !== null) {
              return yield* makeBotCollabError(
                "invalid_request",
                "`itemId` can only be linked from a Bot coordinator thread.",
              );
            }
            const item = yield* store.getItem(input.itemId);
            if (!item || item.botId !== coordinatorBot.id) {
              return yield* makeBotCollabError(
                "item_not_found",
                `Item ${input.itemId} was not found for this Bot.`,
              );
            }
            if (item.state === "done" || item.state === "dropped") {
              return yield* makeBotCollabError(
                "invalid_state",
                `Item #${item.number} is already ${item.state} and cannot take a new worker.`,
              );
            }
          }

          const amended = yield* store.amendQueuedTaskAtomically({
            taskId: current.id,
            runId: run.id,
            title: nextTitle,
            spec: nextSpec,
            scope: nextScope,
            dependsOn: nextDependsOn,
            target: nextTarget,
            targetReason: nextTargetReason,
            runtimeMode: nextRuntimeMode,
            interactionMode: nextInteractionMode,
            now,
            eventPayload: {
              mode: input.appendSpec !== undefined ? "append" : "replace",
              note: input.note?.trim() ?? null,
              before: {
                title: current.title,
                spec: current.spec,
                scope: current.scope,
                dependsOn: current.dependsOn,
                target: current.target,
              },
              after: {
                title: nextTitle,
                spec: nextSpec,
                scope: nextScope,
                dependsOn: nextDependsOn,
                target: nextTarget,
              },
              itemId: input.itemId ?? null,
            },
          });
          if (!amended.updated || !amended.task) {
            const latest = amended.task ?? (yield* store.getTask(current.id));
            if (!latest) {
              return yield* makeBotCollabError(
                "task_not_found",
                `Task ${current.id} was not found.`,
              );
            }
            return { kind: "forward" as const, task: latest };
          }

          if (coordinatorBot && coordinatorBot.deletedAt === null) {
            if (input.itemId !== undefined) {
              yield* linkTaskToItem({
                botId: coordinatorBot.id,
                itemId: input.itemId,
                taskId: current.id,
                taskTitle: nextTitle,
                now,
              });
            } else if (nextTitle !== current.title) {
              yield* syncItemsAfterTaskMutation({
                coordinatorThreadId: run.coordinatorThreadId,
                affectedTaskId: current.id,
                now,
              });
            }
          }

          return { kind: "amended" as const, task: amended.task };
        }),
      );

      if (lockOutcome.kind === "forward") {
        return yield* forwardAmendToRunningTask(run, lockOutcome.task);
      }
      yield* scheduleReadyTasks(run.id);
      const latest = (yield* store.getTask(lockOutcome.task.id)) ?? lockOutcome.task;
      return {
        outcome: "amended" as const,
        message: `Amended queued task ${latest.id} (${latest.title}).`,
        task: latest,
      };
    }

    if (input.action === "cancel") {
      if (!input.taskId) {
        return yield* makeBotCollabError("invalid_request", "`taskId` is required for `cancel`.");
      }
      const { task: initialTask, run } = yield* requireOwnedTask(input.taskId);
      const note = input.note?.trim() || "Cancelled by coordinator.";

      const cancelOutcome = yield* withRunLock(
        run.id,
        Effect.gen(function* () {
          const current = yield* store.getTask(initialTask.id);
          if (!current) {
            return yield* makeBotCollabError(
              "task_not_found",
              `Task ${initialTask.id} was not found.`,
            );
          }
          if (!isUnstartedQueuedTask(current)) {
            return yield* makeBotCollabError(
              "invalid_state",
              `Only unstarted queued tasks can be cancelled with \`bot_task\`. Task ${current.id} is currently ${current.status}.`,
            );
          }

          const allTasks = yield* store.listTasksByRun(run.id);
          const taskById = new Map(allTasks.map((t) => [t.id, t]));
          const dependents = allTasks.filter(
            (t) =>
              t.id !== current.id &&
              ACTIVE_TASK_STATUSES.has(t.status) &&
              t.dependsOn.includes(current.id),
          );

          const dependentUpdates: Array<{
            readonly taskId: string;
            readonly dependsOn: ReadonlyArray<string>;
          }> = [];

          if (dependents.length > 0) {
            if (input.dependentAction === undefined) {
              const list = dependents.map((t) => `${t.id} (${t.title})`).join(", ");
              return yield* makeBotCollabError(
                "invalid_request",
                `Cannot cancel ${current.id} because downstream tasks depend on it: ${list}. Pass \`dependentAction: "remove"\` or \`dependentAction: "repoint"\` with \`replaceWithTaskId\` in the same call.`,
              );
            }
            if (input.dependentAction === "repoint") {
              const replacementId = input.replaceWithTaskId?.trim();
              if (!replacementId) {
                return yield* makeBotCollabError(
                  "invalid_request",
                  "`replaceWithTaskId` is required when `dependentAction` is `repoint`.",
                );
              }
              if (replacementId === current.id) {
                return yield* makeBotCollabError(
                  "invalid_request",
                  "`replaceWithTaskId` cannot be the task being cancelled.",
                );
              }
              const replacement = taskById.get(replacementId);
              if (!replacement) {
                return yield* makeBotCollabError(
                  "invalid_request",
                  `Replacement task ${replacementId} was not found in run ${run.id}.`,
                );
              }
              if (replacement.status === "failed" || replacement.status === "cancelled") {
                return yield* makeBotCollabError(
                  "invalid_request",
                  `Replacement task ${replacementId} is already ${replacement.status}.`,
                );
              }
              const updatedById = new Map<string, ReadonlyArray<string>>();
              for (const depTask of dependents) {
                if (depTask.id === replacementId) {
                  return yield* makeBotCollabError(
                    "invalid_request",
                    `Repointing ${depTask.id} to ${replacementId} would create a self-dependency.`,
                  );
                }
                const nextDeps = [
                  ...new Set(
                    depTask.dependsOn.map((id) => (id === current.id ? replacementId : id)),
                  ),
                ];
                updatedById.set(depTask.id, nextDeps);
                dependentUpdates.push({ taskId: depTask.id, dependsOn: nextDeps });
              }
              const adjacency = new Map<string, ReadonlyArray<string>>();
              for (const t of allTasks) {
                if (t.id === current.id) continue;
                adjacency.set(t.id, updatedById.get(t.id) ?? t.dependsOn);
              }
              const cycle = detectCycleInDag(adjacency);
              if (cycle !== null) {
                return yield* makeBotCollabError(
                  "invalid_request",
                  `Repointing dependents to ${replacementId} would create a dependency cycle: ${cycle}`,
                );
              }
            } else {
              for (const depTask of dependents) {
                const nextDeps = depTask.dependsOn.filter((id) => id !== current.id);
                dependentUpdates.push({ taskId: depTask.id, dependsOn: nextDeps });
              }
            }
          }

          const cancelled = yield* withKeyedLock(
            repoLandLocks,
            repoLockKey(current),
            store.cancelQueuedTaskAtomically({
              taskId: current.id,
              runId: run.id,
              note,
              dependentUpdates,
              now,
              eventPayload: {
                note,
                dependentAction: input.dependentAction ?? null,
                replaceWithTaskId: input.replaceWithTaskId ?? null,
                updatedDependentTaskIds: dependentUpdates.map((d) => d.taskId),
              },
            }),
          );
          if (!cancelled.updated || !cancelled.task) {
            return yield* makeBotCollabError(
              "invalid_state",
              `Task ${current.id} was already started or settled before it could be cancelled.`,
            );
          }

          yield* syncItemsAfterTaskMutation({
            coordinatorThreadId: run.coordinatorThreadId,
            affectedTaskId: current.id,
            now,
          });
          yield* maybeAutoCloseItemsForTask(current.id);
          return {
            task: cancelled.task,
            updatedDependentTaskIds: dependentUpdates.map((d) => d.taskId),
          };
        }),
      );

      yield* scheduleReadyTasks(run.id);
      yield* maybeRunPendingWrapUpByThread(run.coordinatorThreadId);
      const latest = (yield* store.getTask(cancelOutcome.task.id)) ?? cancelOutcome.task;
      return {
        outcome: "cancelled" as const,
        message: `Cancelled queued task ${latest.id} (${latest.title}).`,
        task: latest,
        updatedDependentTaskIds: cancelOutcome.updatedDependentTaskIds,
      };
    }

    if (input.action === "takeover") {
      if (!input.taskId) {
        return yield* makeBotCollabError("invalid_request", "`taskId` is required for `takeover`.");
      }
      const { task: initialTask, run } = yield* requireOwnedTask(input.taskId);
      if (
        initialTask.status !== "running" &&
        initialTask.status !== "stuck" &&
        initialTask.status !== "waiting_reply" &&
        initialTask.takeoverState !== "stopping"
      ) {
        return yield* makeBotCollabError(
          "invalid_state",
          `Task ${initialTask.id} is ${initialTask.status}. Takeover only replaces a worker that is running, stuck, or waiting for a reply.`,
        );
      }
      const workerThreadId = initialTask.workerThreadId;
      if (workerThreadId === null && initialTask.takeoverState !== "stopping") {
        return yield* makeBotCollabError(
          "invalid_state",
          `Task ${initialTask.id} has no worker thread yet, so there is nothing to stop.`,
        );
      }
      const began =
        initialTask.takeoverState === "stopping"
          ? initialTask
          : yield* store.beginTakeover({ taskId: initialTask.id, now });
      if (!began) {
        const current = yield* store.getTask(initialTask.id);
        if (current?.takeoverState !== "stopping") {
          return yield* makeBotCollabError(
            "invalid_state",
            `Task ${initialTask.id} changed before takeover could start. No new worker was started.`,
          );
        }
      }
      const stoppingThreadId = (began ?? initialTask).workerThreadId ?? workerThreadId;
      if (stoppingThreadId === null) {
        return yield* makeBotCollabError(
          "invalid_state",
          `Task ${initialTask.id} has no worker thread to stop. No new worker was started.`,
        );
      }

      const projectId = ProjectId.make(run.projectId);
      const threadId = ThreadId.make(stoppingThreadId);
      const readBusy = threadManagement.getThreadShell(threadId).pipe(
        Effect.map(
          (shell) =>
            shell !== null &&
            shell.deletedAt === null &&
            (shell.activeRunId !== null ||
              shell.pendingRuntimeRequest !== null ||
              (shell.pendingBackgroundTasks?.length ?? 0) > 0),
        ),
        Effect.orElseSucceed(() => null as boolean | null),
      );
      const waitIdle = function* () {
        const deadline = (yield* Clock.currentTimeMillis) + 12_000;
        while ((yield* Clock.currentTimeMillis) < deadline) {
          const busy = yield* readBusy;
          if (busy === false) return "idle" as const;
          yield* Effect.sleep(Duration.millis(400));
        }
        const busy = yield* readBusy;
        if (busy === false) return "idle" as const;
        if (busy === null) return "unknown" as const;
        return "busy" as const;
      };

      const uuid = yield* random.uuidV4();
      const interrupted = yield* threadManagement
        .interruptThread({
          projectId,
          commandId: CommandId.make(`bot:takeover-stop:${initialTask.id}:${uuid}`),
          threadId,
          reason: "Coordinator takeover is replacing this worker.",
        })
        .pipe(Effect.result);
      let settled = yield* Effect.gen(waitIdle);
      if (settled !== "idle") {
        const shell = yield* threadManagement
          .getThreadShell(threadId)
          .pipe(Effect.orElseSucceed(() => null));
        yield* threadManagement
          .forceStopThread({
            threadId,
            ...(shell?.activeRunId ? { runId: shell.activeRunId } : {}),
          })
          .pipe(Effect.ignoreCause({ log: true }));
        settled = yield* Effect.gen(waitIdle);
      }
      if (settled !== "idle") {
        if (settled === "busy") yield* store.clearTakeover(initialTask.id);
        const why =
          settled === "unknown"
            ? "The worker thread could not be read."
            : interrupted._tag === "Failure"
              ? `Interrupt failed (${String(interrupted.failure)}).`
              : "The old run was still active after interrupt and force-stop.";
        return yield* makeBotCollabError(
          "invalid_state",
          `Task ${initialTask.id} was not taken over. ${why} No new worker was started, and the folder was not reset, cleaned, or deleted.`,
        );
      }

      const note = [input.appendSpec?.trim(), input.note?.trim()]
        .filter((part): part is string => part !== undefined && part.length > 0)
        .join("\n\n");
      const launched = yield* withRunLock(
        run.id,
        Effect.gen(function* () {
          const current = yield* store.getTask(initialTask.id);
          const stoppedDispatchId = (began ?? initialTask).dispatchId;
          if (!current || current.takeoverState !== "stopping" || stoppedDispatchId === null) {
            if (current?.takeoverState === "stopping") yield* store.clearTakeover(current.id);
            const latest = current ? ((yield* store.getTask(current.id)) ?? current) : null;
            return { kind: "unchanged" as const, task: latest };
          }
          const released = yield* store.releaseTakeoverForRelaunch({
            taskId: current.id,
            expectedDispatchId: stoppedDispatchId,
            spec: withTakeoverSpec(current.spec, note || undefined),
            now: yield* nowIso,
          });
          if (!released) {
            const latest = (yield* store.getTask(current.id)) ?? current;
            return { kind: "unchanged" as const, task: latest };
          }
          return yield* launchWorkerTask(run, released);
        }),
      );

      if (launched.kind === "launched" && launched.task) {
        yield* publishSnapshot;
        const folder = launched.task.worktreePath ?? "the same folder";
        return {
          outcome: "taken_over" as const,
          message: `Stopped the previous worker on task ${launched.task.id} and started a new one in ${folder}. Uncommitted changes and commits were kept.`,
          task: launched.task,
        };
      }
      if (launched.kind === "cooldown_wait") {
        yield* scheduleCooldownRetry(run.id, launched.wakeAtMs);
        yield* publishSnapshot;
        return {
          outcome: "taken_over" as const,
          message: `Stopped the previous worker on task ${initialTask.id}. The replacement waits for a model cooldown, then continues in the same folder. Nothing in the folder was reset or deleted.`,
          ...(launched.task ? { task: launched.task } : {}),
        };
      }
      if (launched.kind === "unchanged") {
        return yield* makeBotCollabError(
          "invalid_state",
          takeoverLeftAsIs(initialTask.id, launched.task),
        );
      }
      if (launched.kind === "failed" && launched.task !== null) yield* flushOutbox;
      const detail =
        launched.kind === "failed"
          ? (launched.task?.errorMessage ?? "The replacement failed to start.")
          : "A replacement was not started.";
      return yield* makeBotCollabError(
        "invalid_state",
        `The previous worker on task ${initialTask.id} was stopped, but ${detail} The folder was not reset, cleaned, or deleted.`,
      );
    }

    // action === "reorder"
    const hasExplicitList = input.taskIds !== undefined && input.taskIds.length > 0;
    const hasRelativeMove =
      input.taskId !== undefined &&
      (input.beforeTaskId !== undefined || input.afterTaskId !== undefined);
    if (!hasExplicitList && !hasRelativeMove) {
      return yield* makeBotCollabError(
        "invalid_request",
        "For `reorder`, pass either `taskIds` (desired order) or `taskId` with `beforeTaskId`/`afterTaskId`.",
      );
    }
    if (hasExplicitList && hasRelativeMove) {
      return yield* makeBotCollabError(
        "invalid_request",
        "Pass either `taskIds` or `taskId` with `beforeTaskId`/`afterTaskId`, not both.",
      );
    }
    if (input.beforeTaskId !== undefined && input.afterTaskId !== undefined) {
      return yield* makeBotCollabError(
        "invalid_request",
        "Pass either `beforeTaskId` or `afterTaskId`, not both.",
      );
    }

    const referencedIds = hasExplicitList
      ? [...new Set(input.taskIds!)]
      : [input.taskId!, (input.beforeTaskId ?? input.afterTaskId)!];
    if (hasExplicitList && referencedIds.length !== input.taskIds!.length) {
      return yield* makeBotCollabError("invalid_request", "`taskIds` contains duplicate task IDs.");
    }
    if (hasRelativeMove && referencedIds[0] === referencedIds[1]) {
      return yield* makeBotCollabError(
        "invalid_request",
        "`taskId` cannot match `beforeTaskId` or `afterTaskId`.",
      );
    }

    const firstOwned = yield* requireOwnedTask(referencedIds[0]!);
    const run = firstOwned.run;
    for (const id of referencedIds.slice(1)) {
      const owned = yield* requireOwnedTask(id);
      if (owned.run.id !== run.id) {
        return yield* makeBotCollabError(
          "invalid_request",
          `All reordered tasks must belong to the same run (${run.id}).`,
        );
      }
    }

    const reorderOutcome = yield* withRunLock(
      run.id,
      Effect.gen(function* () {
        const allTasks = yield* store.listTasksByRun(run.id);
        const queuedTasks = allTasks.filter(isUnstartedQueuedTask);
        const queuedById = new Map(queuedTasks.map((t) => [t.id, t]));
        for (const id of referencedIds) {
          if (!queuedById.has(id)) {
            const current = allTasks.find((t) => t.id === id);
            return yield* makeBotCollabError(
              "invalid_state",
              `Task ${id} is not an unstarted queued task (current status: ${current?.status ?? "unknown"}).`,
            );
          }
        }

        let orderedIds: Array<string>;
        if (hasExplicitList) {
          const explicitSet = new Set(referencedIds);
          const rest = queuedTasks.map((t) => t.id).filter((id) => !explicitSet.has(id));
          orderedIds = [...referencedIds, ...rest];
        } else {
          const movingId = input.taskId!;
          const anchorId = (input.beforeTaskId ?? input.afterTaskId)!;
          const remaining = queuedTasks.map((t) => t.id).filter((id) => id !== movingId);
          const anchorIndex = remaining.indexOf(anchorId);
          const insertAt = input.beforeTaskId !== undefined ? anchorIndex : anchorIndex + 1;
          remaining.splice(insertAt, 0, movingId);
          orderedIds = remaining;
        }

        const positionById = new Map(orderedIds.map((id, idx) => [id, idx]));
        for (const id of orderedIds) {
          const task = queuedById.get(id)!;
          const pos = positionById.get(id)!;
          for (const depId of task.dependsOn) {
            const depPos = positionById.get(depId);
            if (depPos !== undefined && pos < depPos) {
              return yield* makeBotCollabError(
                "invalid_request",
                `Cannot place ${id} before its dependency ${depId}.`,
              );
            }
          }
        }

        const reordered = yield* store.reorderQueuedTasksAtomically({
          runId: run.id,
          orderedTaskIds: orderedIds,
          now,
          eventPayload: {
            taskIds: orderedIds,
            note: input.note?.trim() ?? null,
          },
        });
        if (!reordered.updated) {
          return yield* makeBotCollabError(
            "invalid_state",
            "Queue changed concurrently (a task started running) before reordering completed.",
          );
        }
        return reordered.tasks;
      }),
    );

    yield* scheduleReadyTasks(run.id);
    const refreshed: Array<BotTaskRecord> = [];
    for (const t of reorderOutcome) {
      refreshed.push((yield* store.getTask(t.id)) ?? t);
    }
    return {
      outcome: "reordered" as const,
      message: `Reordered ${refreshed.length} queued task(s) in run ${run.id}.`,
      tasks: refreshed,
    };
  });

  const workerStillUsingFolder = Effect.fn("BotCollabService.workerStillUsingFolder")(function* (
    task: BotTaskRecord,
  ) {
    if (task.workerThreadId === null) return false;
    return yield* threadManagement.getThreadShell(ThreadId.make(task.workerThreadId)).pipe(
      Effect.map(
        (shell) =>
          shell !== null &&
          shell.deletedAt === null &&
          (shell.activeRunId !== null ||
            shell.pendingRuntimeRequest !== null ||
            (shell.pendingBackgroundTasks?.length ?? 0) > 0),
      ),
      Effect.orElseSucceed(() => null),
    );
  });

  /**
   * Removes a task's folder only when nothing in it would be lost, checking its real path:
   * not used by the project, the coordinator or another active task; every checkout clean,
   * unlocked and already in its target branch; nothing unreadable. Otherwise keeps it and says
   * why. Never forces and never fails: a folder that can't be judged stays.
   */
  const reclaimTaskFolder = Effect.fn("BotCollabService.reclaimTaskFolder")(function* (
    task: BotTaskRecord,
    run: BotRunRecord,
  ) {
    type Reclaim = {
      readonly cleaned: boolean;
      readonly removedPaths: ReadonlyArray<string>;
      readonly kept: ReadonlyArray<{ readonly path: string; readonly reason: string }>;
      readonly reason: string | null;
      /** Kept only because the worker is still busy: not a failure of the removal itself. */
      readonly transient?: boolean;
    };
    const keptAll = (
      removedPaths: ReadonlyArray<string>,
      kept: ReadonlyArray<{ readonly path: string; readonly reason: string }>,
    ): Reclaim => ({
      cleaned: false,
      removedPaths,
      kept,
      reason: kept.map((item) => `${item.path}: ${item.reason}`).join("; "),
    });
    const keep = (path: string, reason: string) => keptAll([], [{ path, reason }]);
    const removed = (removedPaths: ReadonlyArray<string>): Reclaim => ({
      cleaned: true,
      removedPaths,
      kept: [],
      reason: null,
    });
    if (task.worktreePath === null) return removed([]);
    const worktreePath = task.worktreePath;
    const present = yield* fs.exists(worktreePath).pipe(Effect.option);
    if (Option.isNone(present)) return keep(worktreePath, "could not check whether it exists");
    if (!present.value) return removed([]);
    const workerBusy = yield* workerStillUsingFolder(task);
    if (workerBusy !== false) {
      return {
        ...keep(
          worktreePath,
          workerBusy ? "the worker still has active work" : "could not check the worker's activity",
        ),
        transient: true,
      };
    }
    const realPath = yield* fs.realPath(worktreePath).pipe(Effect.option);
    if (Option.isNone(realPath)) return keep(worktreePath, "could not resolve its real path");
    const folder = realPath.value;

    const projectOpt = yield* projects
      .getById(ProjectId.make(run.projectId))
      .pipe(Effect.orElseSucceed(() => Option.none()));
    const projectRoot = Option.isSome(projectOpt) ? projectOpt.value.workspaceRoot : null;
    const coordRead = yield* readThreadShell(run.coordinatorThreadId);
    if (coordRead._tag === "unread") {
      return {
        ...keep(worktreePath, "could not read the coordinator thread"),
        transient: true,
      };
    }
    const coordShell = coordRead._tag === "present" ? coordRead.shell : null;
    const overlaps = (other: string) =>
      other === folder ||
      other.startsWith(`${folder}${pathService.sep}`) ||
      folder.startsWith(`${other}${pathService.sep}`);
    const users: Array<{ readonly path: string; readonly label: string }> = [];
    // A folder inside the project root is not the root: only the root itself, or a folder that
    // contains it, is shared (the scratch project's root holds every scratch folder).
    const projectRootReal =
      projectRoot === null
        ? null
        : yield* fs
            .realPath(projectRoot)
            .pipe(Effect.orElseSucceed(() => pathService.resolve(projectRoot)));
    if (
      projectRootReal !== null &&
      (projectRootReal === folder || projectRootReal.startsWith(`${folder}${pathService.sep}`))
    ) {
      return keep(worktreePath, "is shared with the project root");
    }
    if (coordShell?.worktreePath) {
      users.push({ path: coordShell.worktreePath, label: "the coordinator thread" });
    }
    for (const other of yield* store.listActiveTasks()) {
      if (other.id !== task.id && other.worktreePath !== null) {
        users.push({ path: other.worktreePath, label: `active task ${other.id}` });
      }
    }
    for (const user of users) {
      const userPath = yield* fs
        .realPath(user.path)
        .pipe(Effect.orElseSucceed(() => pathService.resolve(user.path)));
      if (overlaps(userPath)) return keep(worktreePath, `is shared with ${user.label}`);
    }

    // Paths whose checks passed and whose deletion then began, on an earlier attempt that did not
    // finish: they are deleted on, not judged again, since a half-deleted folder looks like
    // unsaved work. A path is added only after its checks pass, right before its deletion.
    const started = new Set((yield* store.getReclaimState(task.id)).removalStartedPaths);
    const markRemovalStarted = (target: string) =>
      store
        .updateReclaimState(task.id, (state) =>
          state.removalStartedPaths.includes(target)
            ? state
            : { ...state, removalStartedPaths: [...state.removalStartedPaths, target] },
        )
        .pipe(Effect.asVoid);

    if (task.repoPath !== null) {
      const repoReal = yield* fs
        .realPath(task.repoPath)
        .pipe(Effect.orElseSucceed(() => pathService.resolve(task.repoPath!)));
      if (folder === repoReal) return keep(worktreePath, "is the main repository checkout");
    }
    if (projectRoot !== null) {
      const rootReal = yield* fs
        .realPath(projectRoot)
        .pipe(Effect.orElseSucceed(() => pathService.resolve(projectRoot)));
      if (folder === rootReal) return keep(worktreePath, "is the project root directory");
    }

    // A project-less Bot's worker gets a plain scratch folder, usually holding notes only.
    const scratchRoot = yield* fs
      .realPath(pathService.resolve(serverConfig.baseDir, "scratch"))
      .pipe(Effect.orElseSucceed(() => null));
    // A write task's own worktree goes the same way once its commits are in the target branch.
    const botWorktreesRoot = yield* fs
      .realPath(pathService.dirname(taskWorktreePathFor(task.id)))
      .pipe(Effect.orElseSucceed(() => null));
    const parent = pathService.dirname(folder);
    if (
      (scratchRoot !== null && parent === scratchRoot) ||
      (botWorktreesRoot !== null && parent === botWorktreesRoot)
    ) {
      const reclaim = yield* BotRepoWorkspace.reclaimScratchFolder(gitDriver, {
        fs,
        pathService,
        scratchPath: folder,
        relatedRepoPaths: [task.repoPath, projectRoot].filter(
          (candidate): candidate is string => candidate !== null,
        ),
        removalStarted: [...started],
        onRemoving: markRemovalStarted,
      });
      return reclaim.kept.length === 0
        ? removed(reclaim.removed)
        : keptAll(reclaim.removed, reclaim.kept);
    }

    return keep(worktreePath, "is not a scratch folder");
  });

  /**
   * Removes a finished worker's folder once its turn has ended. `bot_worker_done` returns while
   * the turn is still running, and deleting then would take the directory out from under it.
   */
  const reclaimSettledWorkerFolder = Effect.fn("BotCollabService.reclaimSettledWorkerFolder")(
    function* (task: BotTaskRecord) {
      if (task.worktreePath === null || task.worktreeCleanedAt !== null) return;
      const run = yield* store.getRun(task.runId);
      if (!run) return;
      const nowMs = yield* Clock.currentTimeMillis;
      const before = yield* store.getReclaimState(task.id);
      if (before.gaveUpAt !== null) return;
      if (before.nextAttemptAt !== null && Date.parse(before.nextAttemptAt) > nowMs) return;
      const reclaim = yield* reclaimTaskFolder(task, run);
      if (!reclaim.cleaned) {
        if (reclaim.transient === true) return;
        const attempt = before.failures + 1;
        const gaveUp = attempt >= RECLAIM_MAX_ATTEMPTS;
        const nextAttemptAt = gaveUp
          ? null
          : DateTime.formatIso(
              DateTime.makeUnsafe(
                nowMs + Math.min(RECLAIM_BACKOFF_BASE_MS * 2 ** attempt, RECLAIM_BACKOFF_MAX_MS),
              ),
            );
        yield* store.updateReclaimState(task.id, (state) => ({
          ...state,
          failures: attempt,
          nextAttemptAt,
          lastReason: reclaim.reason,
          gaveUpAt: gaveUp ? DateTime.formatIso(DateTime.makeUnsafe(nowMs)) : null,
        }));
        if (gaveUp) {
          yield* Effect.logWarning(
            "bot worker folder not reclaimed after repeated attempts; automatic cleanup stopped until bot_cleanup or wrap-up retries it",
            { taskId: task.id, attempts: attempt, reason: reclaim.reason },
          );
        } else {
          yield* Effect.logInfo("bot worker folder kept after its turn ended", {
            taskId: task.id,
            attempt,
            nextAttemptAt,
            reason: reclaim.reason,
          });
        }
        return;
      }
      yield* store.markTaskWorktreeCleaned({
        taskId: task.id,
        runId: task.runId,
        now: yield* nowIso,
        removedPaths: reclaim.removedPaths,
      });
      yield* publishSnapshot;
    },
  );

  const handleTerminalWorkerRun = Effect.fn("BotCollabService.handleTerminalWorkerRun")(
    function* (input: {
      readonly task: BotTaskRecord;
      readonly runId: string;
      readonly runStatus: "failed" | "interrupted" | "completed";
    }) {
      const { task } = input;
      if (!workIsWithWorker(task)) {
        if (
          task.status === "completed" ||
          task.status === "failed" ||
          task.status === "cancelled"
        ) {
          yield* reclaimSettledWorkerFolder(task);
        }
        const run = yield* store.getRun(task.runId);
        if (run) yield* maybeRunPendingWrapUpByThread(run.coordinatorThreadId);
        return;
      }
      // The copy on the event can predate a takeover. A replaced worker must not fail the new one.
      const liveTask = yield* store.getTask(task.id);
      if (!liveTask || liveTask.takeoverState === "stopping") return;
      if (!workIsWithWorker(liveTask)) return;
      if (
        liveTask.workerThreadId !== task.workerThreadId ||
        liveTask.dispatchId !== task.dispatchId
      ) {
        return;
      }
      if (liveTask.status !== "running" && liveTask.status !== "stuck") return;
      // Waiting on the owner: the turn that reported the conflict always ends after this.

      const now = yield* nowIso;
      if (input.runStatus === "failed" || input.runStatus === "interrupted") {
        let runtimeFailureText = "";
        if (input.runStatus === "failed" && task.workerThreadId) {
          const workerRead = yield* readThreadShell(task.workerThreadId);
          if (workerRead._tag === "unread") {
            turnUnreadIds.add(task.id);
            return;
          }
          const workerShell = workerRead._tag === "present" ? workerRead.shell : null;
          runtimeFailureText = [
            workerShell?.lastErrorClass ?? "",
            workerShell?.lastErrorCode ?? "",
            workerShell?.lastError ?? "",
          ]
            .filter(Boolean)
            .join(" | ");
        }

        const run = yield* store.getRun(task.runId);
        if (input.runStatus === "failed" && run) {
          const patrol = isPatrolWorkerTask(task);
          let startupFailure = false;
          if (patrol && task.workerThreadId !== null && (task.modelFallbackCount ?? 0) === 0) {
            const records = yield* threadManagement
              .getThreadRecords(ThreadId.make(task.workerThreadId), ["runs", "turnItems"], {
                runIds: [RunId.make(input.runId)],
                turnItemRunIds: [RunId.make(input.runId)],
              })
              .pipe(Effect.orElseSucceed(() => null));
            startupFailure =
              records !== null &&
              isBotStartupFailure(
                latestRootProviderFailure(records.runs[0] ?? null, records.turnItems) ?? undefined,
              ) &&
              !records.turnItems.some(
                (item) =>
                  item.type !== "user_message" &&
                  item.type !== "error" &&
                  item.type !== "system_notice" &&
                  item.type !== "handoff",
              );
          }
          const classified = patrol
            ? startupFailure
              ? { category: "provider startup", detail: "provider could not start this turn" }
              : null
            : classifyRetryableModelError(runtimeFailureText);
          if (classified !== null) {
            const coordinatorRead = yield* readThreadShell(run.coordinatorThreadId);
            if (coordinatorRead._tag === "unread") {
              turnUnreadIds.add(task.id);
              return;
            }
            const coordinatorShell =
              coordinatorRead._tag === "present" ? coordinatorRead.shell : null;
            const fallbackReason = `${classified.category}: ${classified.detail}`;
            const failedSelection =
              task.providerInstanceId && task.model
                ? { instanceId: task.providerInstanceId, model: task.model }
                : null;
            if (failedSelection !== null) {
              yield* recordWorkerModelCooldown({
                instanceId: failedSelection.instanceId,
                model: failedSelection.model,
                reason: fallbackReason,
              });
            }
            const coordinatorBot = yield* store.getBotByHomeThread(run.coordinatorThreadId);
            const isBotOwner = coordinatorBot !== null && coordinatorBot.deletedAt === null;
            if (coordinatorShell && coordinatorShell.deletedAt === null && isBotOwner) {
              const activeLimit = yield* DispatchModeLimit;
              const failedKey = failedSelection ? workerModelKey(failedSelection) : "__unknown__";
              const nextTried = [
                ...(task.modelTried ?? []),
                ...(failedSelection ? [failedKey] : []),
              ];
              const { candidates, preferQueueOrder } = yield* buildWorkerCandidates({
                projectId: ProjectId.make(run.projectId),
                task: { ...task, modelTried: nextTried },
                saved: coordinatorBot.workerModelSelection,
                session: coordinatorShell.modelSelection,
                isBotOwner: true,
                patrolBot: coordinatorBot,
                parentRuntimeMode: BOT_RUNTIME_MODE,
                parentInteractionMode: minInteractionMode(
                  coordinatorShell.interactionMode,
                  activeLimit?.interactionMode,
                ),
              });
              const orderedUntried = orderUntriedCandidates(
                candidates,
                nextTried,
                preferQueueOrder,
              );
              const cooldowns = yield* activeCooldownMap;
              const nextPick = selectCandidateFromCooldowns(orderedUntried, cooldowns);
              if (nextPick.kind !== "exhausted") {
                const currentModelKey = `${task.providerInstanceId ?? ""} / ${task.model ?? ""}`;
                const nextModelLabel = nextPick.candidate.selection
                  ? formatWorkerModelLabel(nextPick.candidate.selection)
                  : "next available model";
                const reset = yield* store.recordTaskModelFallback({
                  taskId: task.id,
                  from: currentModelKey,
                  to: nextModelLabel,
                  reason: fallbackReason,
                  resetForRelaunch: true,
                  expectedCount: task.modelFallbackCount ?? 0,
                  ...(task.dispatchId ? { expectedDispatchId: task.dispatchId } : {}),
                  ...(failedSelection ? { triedKey: failedKey } : {}),
                  now,
                });
                if (reset) {
                  const line =
                    nextPick.kind === "ready"
                      ? `Task ${task.id} (${task.title}) is still in progress: T3 moved the same task to ${nextModelLabel} and it continues there with a new worker. Do not dispatch it again. Its previous worker stopped on ${currentModelKey} (${fallbackReason}); that does not count as a failure.`
                      : `Task ${task.id} (${task.title}) is still in progress: its previous worker stopped on ${currentModelKey} (${fallbackReason}); all fallback models are cooling down so T3 queued it to continue on ${nextModelLabel} once cooldown ends. Do not dispatch it again; that does not count as a failure.`;
                  yield* recordQuiet({
                    threadId: run.coordinatorThreadId,
                    dedupeKey: `worker-model-fallback-runtime:${task.id}:${task.dispatchId ?? ""}:${currentModelKey}`,
                    line,
                  });
                  yield* scheduleReadyTasks(task.runId);
                  yield* publishSnapshot;
                  return;
                }
              }
            }
          }
        }

        const reason = runtimeFailureText
          ? `Worker run ended with status "${input.runStatus}": ${runtimeFailureText.slice(0, 300)}`
          : `Worker run ended with status "${input.runStatus}".`;
        const failOutbox = run
          ? yield* makeWorkerFailureOutbox({
              task,
              run,
              failureId: input.runId,
              reason,
              nextStep: `Read thread ${task.workerThreadId} to see why before you decide what to do.`,
              now,
            })
          : undefined;
        const failed = yield* store.failTaskFromNonTerminal({
          taskId: task.id,
          expectedStatuses: ["running", "stuck"],
          ...(task.dispatchId ? { dispatchId: task.dispatchId } : {}),
          summary: reason,
          errorMessage: reason,
          now,
          eventType: "task.failed",
          payload: { reason, workerRunId: input.runId },
          outbox: failOutbox,
        });
        if (failed) {
          yield* rollbackAndMaybeClearBaseline(task);
          yield* releaseItemsFromEndedTask(task, now);
          yield* scheduleReadyTasks(task.runId);
          yield* maybeTriggerPostMergeForRepo(task.repoPath);
          yield* maybeAutoCloseItemsForTask(task.id);
          yield* flushOutbox;
          yield* publishSnapshot;
          if (run) yield* maybeRunPendingWrapUpByThread(run.coordinatorThreadId);
        }
        return;
      }

      const run = yield* store.getRun(task.runId);
      if (!run || task.dispatchId === null) return;
      // The caller's copy may be older than the last event: only a task still running counts.
      const current = yield* store.getTask(task.id);
      if (
        !current ||
        current.dispatchId !== task.dispatchId ||
        !workIsWithWorker(current) ||
        (current.status !== "running" && current.status !== "stuck")
      ) {
        return;
      }

      // A turn that asked a question ends on purpose, whether or not the coordinator has already
      // answered: the answer starts the next turn, and that turn is judged on its own.
      const questions = yield* store.listQuestionsByDispatch({
        taskId: task.id,
        dispatchId: task.dispatchId,
      });
      if (questions.some((question) => question.originRunId === input.runId)) return;
      if (yield* store.hasPendingWorkerReply({ taskId: task.id, dispatchId: task.dispatchId })) {
        return;
      }
      // The worker already has a newer turn than the one that ended, so this is stale.
      if (task.workerThreadId !== null) {
        const workerThreadId = ThreadId.make(task.workerThreadId);
        const shellRead = yield* readThreadShell(task.workerThreadId);
        if (shellRead._tag === "unread") {
          turnUnreadIds.add(task.id);
          return;
        }
        if (shellRead._tag === "present" && shellRead.shell.deletedAt === null) {
          if (
            shellRead.shell.activeRunId != null &&
            String(shellRead.shell.activeRunId) !== input.runId
          ) {
            return;
          }
          const latestRead = yield* readThreadRecords(
            threadManagement.getThreadRecords(workerThreadId, ["runs"], { latestRunLimit: 1 }),
          );
          if (latestRead._tag === "unread") {
            turnUnreadIds.add(task.id);
            return;
          }
          const latest = latestRead.value.runs.toSorted((a, b) => b.ordinal - a.ordinal)[0];
          if (latest !== undefined && String(latest.id) !== input.runId) return;
        }
      }

      // One automatic reminder per dispatch. Its turn is judged on its own: a worker that reports
      // after it is done; one that ends that turn silent too, or never starts it, wakes the coordinator.
      const reminderKey = `report-reminder:${task.id}:${task.dispatchId}`;
      const reminder = yield* store.getOutboxByDedupeKey(reminderKey);
      if (reminder === null) {
        const wake = yield* makeOutboxInput({
          dedupeKey: reminderKey,
          kind: "worker_reply",
          runId: run.id,
          taskId: task.id,
          projectId: run.projectId,
          targetThreadId: task.workerThreadId ?? run.coordinatorThreadId,
          senderThreadId: run.coordinatorThreadId,
          waitForRunId: input.runId,
          text: `[Bot Report Reminder]\nTask: ${task.id} (${task.title})\nYour turn ended without calling \`bot_worker_done\` or \`bot_ask\`. If the work is finished, call \`bot_worker_done\` now (taskId "${task.id}", dispatchId "${task.dispatchId}") with status, summary, result and changedFiles. If you are blocked, call \`bot_ask\`. If you are not done, carry on and report when you are.`,
          mode: "queue",
          createdAt: yield* nowIso,
        });
        yield* store.enqueueOutbox(wake);
        yield* flushOutbox;
        return;
      }
      let reason = "did not answer a reminder";
      if (reminder.status === "dead") {
        reason = `could not be reminded (${reminder.lastError ?? "undeliverable"})`;
      } else if (reminder.waitForRunId === input.runId) {
        // This is still the turn that was reminded about; give the reminder time to start a new one.
        const deliveredMs =
          reminder.deliveredAt === null ? Number.NaN : Date.parse(reminder.deliveredAt);
        const nowMs = yield* Clock.currentTimeMillis;
        if (!Number.isFinite(deliveredMs) || nowMs - deliveredMs < readWatchdogTimeoutMs()) return;
        reason = "did not start a new turn after a reminder";
      }

      const snapshot = yield* workerTurnSnapshot(task.workerThreadId, input.runId);
      yield* enqueueAndFlushWake({
        run,
        taskId: task.id,
        text: [
          `[Bot Worker Escalation]`,
          `Task ${task.id} (${task.title}) ended its turn without calling \`bot_ask\` or \`bot_worker_done\`, and ${reason}.`,
          `Last tool: ${snapshot.lastTool}`,
          `Last message: ${snapshot.lastMessage}`,
          `Thread: ${workerThreadLink(task.workerThreadId, task.title)}`,
        ].join("\n"),
        dedupeKey: `escalate:${task.id}:${input.runId}`,
        senderThreadId: task.workerThreadId,
      });
    },
  );

  /** Tool items that mean a worker is still doing something, not just thinking or silent. */
  const WORKER_TOOL_ITEM_TYPES = ["command_execution", "dynamic_tool", "subagent"] as const;

  const describeToolItem = (item: OrchestrationV2TurnItem): string | null => {
    switch (item.type) {
      case "command_execution":
        return `command \`${clipText(item.input, 120)}\` ${item.status}${item.exitCode === undefined ? "" : ` (exit ${item.exitCode})`}`;
      case "dynamic_tool":
        return `tool ${item.toolName ?? "(unnamed)"} ${item.status}`;
      case "subagent":
        return `subagent ${item.status}`;
      default:
        return null;
    }
  };

  /** Whether the worker's active turn has a command, tool call or subagent still running. */
  const hasRunningWorkerTool = Effect.fn("BotCollabService.hasRunningWorkerTool")(function* (
    workerThreadId: ThreadId,
    runId: RunId | null,
  ) {
    if (runId === null) return false;
    const records = yield* readThreadRecords(
      threadManagement.getThreadRecords(workerThreadId, ["turnItems"], {
        turnItemRunId: runId,
        turnItemTypes: [...WORKER_TOOL_ITEM_TYPES],
        turnItemStatuses: ["running"],
      }),
    );
    if (records._tag === "unread") return null;
    return records.value.turnItems.length > 0;
  });

  /** The worker's last tool and message of one turn, so the coordinator need not open the thread. */
  const workerTurnSnapshot = Effect.fn("BotCollabService.workerTurnSnapshot")(function* (
    threadId: string | null,
    runId: string | null,
  ) {
    const empty = { lastTool: "(none)", lastMessage: "(none)" };
    if (threadId === null || runId === null) return empty;
    const records = yield* threadManagement
      .getThreadRecords(ThreadId.make(threadId), ["turnItems"], {
        turnItemRunId: RunId.make(runId),
        turnItemTypes: [...WORKER_TOOL_ITEM_TYPES, "assistant_message"],
      })
      .pipe(Effect.orElseSucceed(() => null));
    const items = (records?.turnItems ?? []).toSorted((a, b) => b.ordinal - a.ordinal);
    const lastTool = items.map(describeToolItem).find((line) => line !== null);
    const lastMessage = items.find(
      (item): item is Extract<OrchestrationV2TurnItem, { type: "assistant_message" }> =>
        item.type === "assistant_message" && item.text.trim().length > 0,
    );
    const redact = yield* Effect.promise(() => BotVault.secretRedactor());
    return {
      lastTool: lastTool ? redact(lastTool) : "(none in that turn)",
      lastMessage: lastMessage ? `"${redact(clipText(lastMessage.text, 300))}"` : "(none)",
    };
  });

  const ACTIVE_TASK_STATUSES = new Set<BotTaskRecord["status"]>([
    "queued",
    "running",
    "waiting_reply",
    "waiting_gate",
    "stuck",
  ]);
  const WRAP_UP_REQUEST_COOLDOWN_MS = 30 * 60_000;
  const wrapUpRequestedAtByBotId = new Map<
    string,
    { atMs: number; reason: BotWrapUp.WrapUpReason }
  >();
  const lastWrapUpSkipByBotId = new Map<
    string,
    { readonly at: string; readonly reason: string; readonly detail: string }
  >();
  const wrapUpLocks = new Map<string, Semaphore.Semaphore>();

  const readWrapUpPayload = (record: BotTimelineRecord) =>
    BotWrapUp.readWrapUpPayload(record.detail);

  const gitText = (cwd: string, args: ReadonlyArray<string>) =>
    gitDriver
      .execute({
        operation: "BotCollab.wrapUp",
        cwd,
        args,
        allowNonZeroExit: true,
        timeoutMs: 15_000,
      })
      .pipe(
        Effect.map((result) => (result.exitCode === 0 ? result.stdout.trim() : null)),
        Effect.orElseSucceed(() => null),
      );

  /** `true`/`false` from `merge-base --is-ancestor`; `null` when git could not answer. */
  const gitIsAncestor = (cwd: string, commit: string, ref: string) =>
    gitDriver
      .execute({
        operation: "BotCollab.wrapUp",
        cwd,
        args: ["merge-base", "--is-ancestor", commit, ref],
        allowNonZeroExit: true,
        timeoutMs: 15_000,
      })
      .pipe(
        Effect.map((result) =>
          result.exitCode === 0 ? true : result.exitCode === 1 ? false : null,
        ),
        Effect.orElseSucceed(() => null),
      );

  const readContextUsage = Effect.fn("BotCollabService.readContextUsage")(function* (
    threadId: string,
    options?: { readonly targetRunId?: string; readonly allowEstimate?: boolean },
  ) {
    const shell = yield* threadManagement
      .getThreadShell(ThreadId.make(threadId))
      .pipe(Effect.orElseSucceed(() => null));
    const activeProviderThreadId = shell?.activeProviderThreadId ?? null;

    if (options?.targetRunId !== undefined) {
      const targetRunId = options.targetRunId;
      const records = yield* threadManagement
        .getThreadRecords(ThreadId.make(threadId), ["attempts", "providerTurns"])
        .pipe(Effect.orElseSucceed(() => null));
      const targetAttempts = (records?.attempts ?? []).filter(
        (attempt) => String(attempt.runId) === targetRunId,
      );
      const targetAttemptIds = new Set(targetAttempts.map((attempt) => attempt.id));
      const targetTurnIds = new Set(
        targetAttempts.flatMap((attempt) =>
          attempt.providerTurnId === null ? [] : [attempt.providerTurnId],
        ),
      );
      const usage = (records?.providerTurns ?? [])
        .filter(
          (turn) =>
            (activeProviderThreadId === null || turn.providerThreadId === activeProviderThreadId) &&
            ((turn.runAttemptId !== null && targetAttemptIds.has(turn.runAttemptId)) ||
              targetTurnIds.has(turn.id)),
        )
        .flatMap((turn) => (turn.tokenUsage === undefined ? [] : [turn.tokenUsage]))
        .toSorted((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))[0];
      if (!usage) return null;
      const max =
        usage.maxTokens !== undefined && usage.maxTokens !== null && usage.maxTokens > 0
          ? usage.maxTokens
          : shell
            ? knownModelContextWindowTokens(
                shell.modelSelection.model,
                shell.modelSelection.options,
              )
            : null;
      return {
        used: usage.usedTokens,
        max,
        percent: max !== null && max > 0 ? (usage.usedTokens / max) * 100 : null,
        estimated: false,
      };
    }

    const records = yield* threadManagement
      .getThreadRecords(ThreadId.make(threadId), ["providerTurns"], {
        ...(activeProviderThreadId === null
          ? {}
          : { providerTurnThreadIds: [activeProviderThreadId] }),
        latestProviderTurnUsageOnly: true,
      })
      .pipe(Effect.orElseSucceed(() => null));
    const usage = (records?.providerTurns ?? [])
      .filter(
        (turn) =>
          activeProviderThreadId === null || turn.providerThreadId === activeProviderThreadId,
      )
      .flatMap((turn) => (turn.tokenUsage === undefined ? [] : [turn.tokenUsage]))
      .toSorted((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))[0];
    if (usage && usage.maxTokens !== undefined && usage.maxTokens !== null && usage.maxTokens > 0) {
      return {
        used: usage.usedTokens,
        max: usage.maxTokens,
        percent: (usage.usedTokens / usage.maxTokens) * 100,
        estimated: false,
      };
    }
    if (options?.allowEstimate === false) return null;

    // Fallback when provider (e.g. Antigravity) omits tokenUsage or maxTokens: estimate from known model capacity.
    const estimatedMax = shell
      ? knownModelContextWindowTokens(shell.modelSelection.model, shell.modelSelection.options)
      : null;
    let used = usage?.usedTokens ?? null;
    if (used === null) {
      const fullRecords = yield* threadManagement
        .getThreadRecords(ThreadId.make(threadId), ["runs", "messages", "turnItems"])
        .pipe(Effect.orElseSucceed(() => null));
      if (fullRecords) {
        const boundary = contextBoundaryOrdinal({
          runs: fullRecords.runs,
          turnItems: fullRecords.turnItems,
        });
        const activeRunIds = new Set(
          fullRecords.runs.filter((r) => r.ordinal >= boundary).map((r) => r.id),
        );
        let chars = 0;
        for (const item of fullRecords.turnItems) {
          if (item.runId !== null && activeRunIds.has(item.runId)) {
            chars += BotWrapUp.jsonLength(item);
          }
        }
        if (chars === 0) {
          for (const msg of fullRecords.messages) {
            if (msg.runId !== null && activeRunIds.has(msg.runId)) {
              chars += msg.text.length;
            }
          }
        }
        if (chars > 0) used = Math.ceil(chars / 4);
      }
    }
    if (used === null && estimatedMax === null) return null;
    const percent =
      used !== null && estimatedMax !== null && estimatedMax > 0
        ? (used / estimatedMax) * 100
        : null;
    return {
      used: used ?? 0,
      max: estimatedMax,
      percent,
      estimated: true,
    };
  });

  const activeTasksForBot = Effect.fn("BotCollabService.activeTasksForBot")(function* (
    bot: BotRecord,
  ) {
    const tasks = yield* store.listTasksByCoordinator(bot.homeThreadId);
    return tasks.filter((task) => ACTIVE_TASK_STATUSES.has(task.status));
  });

  /** The Bot's runs since its latest context boundary, as the fold reads them. */
  const readFoldRuns = Effect.fn("BotCollabService.readFoldRuns")(function* (bot: BotRecord) {
    const records = yield* threadManagement
      .getThreadRecords(ThreadId.make(bot.homeThreadId), ["runs", "messages", "turnItems"])
      .pipe(Effect.orElseSucceed(() => null));
    if (!records) return null;
    const boundary = contextBoundaryOrdinal({ runs: records.runs, turnItems: records.turnItems });
    const charsByRun = new Map<string, number>();
    for (const item of records.turnItems) {
      if (item.runId === null) continue;
      charsByRun.set(item.runId, (charsByRun.get(item.runId) ?? 0) + BotWrapUp.jsonLength(item));
    }
    const messagesByRun = new Map<string, Array<(typeof records.messages)[number]>>();
    for (const message of records.messages) {
      if (message.runId === null) continue;
      messagesByRun.set(message.runId, [...(messagesByRun.get(message.runId) ?? []), message]);
    }
    const activityByRun = new Map<string, Array<string>>();
    const handoffByRun = new Map<string, string>();
    for (const item of records.turnItems) {
      if (item.runId === null) continue;
      if (item.type === "handoff" && item.summary) {
        handoffByRun.set(item.runId, item.summary);
        continue;
      }
      const label = BotWrapUp.describeActivityItem(item);
      if (label === null) continue;
      activityByRun.set(item.runId, [...(activityByRun.get(item.runId) ?? []), label]);
    }
    return records.runs
      .filter(
        (run) =>
          run.ordinal >= boundary &&
          run.startedAt !== null &&
          (run.status === "completed" ||
            run.status === "failed" ||
            run.status === "interrupted" ||
            run.status === "cancelled") &&
          // A failed rebuild never became the context (see isFailedFreshRun); its prompt is not history.
          (run.status !== "failed" ||
            !String(run.userMessageId).startsWith(BotWrapUp.WRAP_UP_REBUILD_MESSAGE_PREFIX)),
      )
      .map((run): BotWrapUp.WrapUpRunInput => {
        const messages = (messagesByRun.get(run.id) ?? []).toSorted(
          (a, b) => DateTime.toEpochMillis(a.createdAt) - DateTime.toEpochMillis(b.createdAt),
        );
        const prompt = messages.find((message) => message.id === run.userMessageId);
        return {
          id: run.id,
          ordinal: run.ordinal,
          userMessageId: run.userMessageId,
          senderThreadId: prompt?.senderThreadId ?? null,
          previousHandoff: handoffByRun.get(run.id),
          completed: run.status === "completed",
          ownerPrompt:
            prompt !== undefined &&
            prompt.createdBy === "user" &&
            (prompt.senderThreadId ?? null) === null &&
            prompt.notification === undefined,
          replied: messages.some(
            (message) => message.role === "assistant" && message.text.trim().length > 0,
          ),
          messages: messages.map((message) => ({
            id: message.id,
            role: message.role,
            text: message.text,
            attachments: message.attachments.map(
              (attachment) => `${attachment.name} (${attachment.type}, ${attachment.id})`,
            ),
          })),
          activity: activityByRun.get(run.id) ?? [],
          chars:
            charsByRun.get(run.id) ??
            messages.reduce((sum, message) => sum + message.text.length, 0),
        };
      });
  });

  /** Everything planFold reads, from the thread and the store. */
  const readFoldInputs = Effect.fn("BotCollabService.readFoldInputs")(function* (bot: BotRecord) {
    const runs = yield* readFoldRuns(bot);
    if (runs === null) return null;
    return {
      runs,
      items: yield* store.listItemsByBot(bot.id),
      tasks: yield* store.listTasksByCoordinator(bot.homeThreadId),
      itemRunLinks: yield* store.listItemRunsByBot(bot.id),
    };
  });

  /** Main checkout of a worker's folder, from its shared git dir. */
  const repoRootOfWorktree = Effect.fn("BotCollabService.repoRootOfWorktree")(function* (
    worktreePath: string,
  ) {
    const commonDir = yield* gitText(worktreePath, [
      "rev-parse",
      "--path-format=absolute",
      "--git-common-dir",
    ]);
    if (!commonDir) return null;
    return pathService.basename(commonDir) === ".git" ? pathService.dirname(commonDir) : commonDir;
  });

  /**
   * Every repository the wrap-up answers for: the project, the ones the Bot names, and each repo its
   * workers ran in. A path git cannot read is returned as unreadable, never dropped.
   */
  const repoRootsFor = Effect.fn("BotCollabService.repoRootsFor")(function* (
    bot: BotRecord,
    extra: ReadonlyArray<string>,
  ) {
    const projectOpt = yield* projects
      .getById(ProjectId.make(bot.projectId))
      .pipe(Effect.orElseSucceed(() => Option.none()));
    // Workers since the last handoff, or still holding a folder; older repos were answered for then.
    const lastDone = yield* latestWrapUp(bot.id, "completed");
    const sinceMs =
      lastDone !== null
        ? Date.parse(lastDone.createdAt)
        : DateTime.toEpochMillis(yield* DateTime.now) - 3 * 86_400_000;
    const tasks = (yield* store.listTasksByCoordinator(bot.homeThreadId)).filter(
      (task) =>
        (task.worktreePath !== null && task.worktreeCleanedAt === null) ||
        Date.parse(task.updatedAt) >= sinceMs,
    );
    const targetBranchByRepo = new Map<string, string>();
    // The scratch ("No project") root is a plain folder, not a repository: nothing to check there.
    const projectIsScratch =
      Option.isSome(managedFoldersOption) &&
      (yield* managedFoldersOption.value.isScratchProject(ProjectId.make(bot.projectId)));
    const candidates = new Set<string>([
      ...extra,
      ...(Option.isSome(projectOpt) && !projectIsScratch ? [projectOpt.value.workspaceRoot] : []),
    ]);
    const unreadable: Array<string> = [];
    if (Option.isNone(projectOpt) && !projectIsScratch) unreadable.push(`project ${bot.projectId}`);
    for (const task of tasks.toSorted(
      (a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt),
    )) {
      if (task.repoPath) {
        candidates.add(task.repoPath);
        if (task.targetBranch) targetBranchByRepo.set(task.repoPath, task.targetBranch);
      } else if (task.worktreePath && task.worktreeCleanedAt === null) {
        const root = yield* repoRootOfWorktree(task.worktreePath);
        if (root) candidates.add(root);
        else if (task.branch !== null) unreadable.push(task.worktreePath);
      }
    }
    const roots = new Set<string>();
    const targetRefByRoot: Record<string, string> = {};
    for (const candidate of candidates) {
      const root = yield* gitText(candidate, ["rev-parse", "--show-toplevel"]);
      if (!root) {
        unreadable.push(candidate);
        continue;
      }
      roots.add(root);
      const targetBranch = targetBranchByRepo.get(candidate);
      if (targetBranch) targetRefByRoot[root] ??= `refs/heads/${targetBranch}`;
    }
    for (const root of roots) {
      if (targetRefByRoot[root]) continue;
      const current = yield* gitText(root, ["symbolic-ref", "-q", "HEAD"]);
      if (current) targetRefByRoot[root] = current;
    }
    return { roots: [...roots], unreadable, targetRefByRoot };
  });

  const latestWrapUp = (botId: string, status?: string) =>
    store.getLatestTimelineOfKind({ botId, kind: "wrap_up", status });

  const recentCommitsFor = Effect.fn("BotCollabService.recentCommitsFor")(function* (
    roots: ReadonlyArray<string>,
    targetRefByRoot: Readonly<Record<string, string>>,
    sinceIso: string | null,
  ) {
    const lines: Array<string> = [];
    const heads: Record<string, string> = {};
    const headRefs: Record<string, string> = {};
    const unreadable: Array<string> = [];
    for (const root of roots) {
      const ref = targetRefByRoot[root];
      const head = yield* gitText(root, ["rev-parse", "--verify", ref ?? "HEAD"]);
      if (!head) {
        unreadable.push(root);
        continue;
      }
      heads[root] = head;
      if (ref) headRefs[root] = ref;
      const log = yield* gitText(root, [
        "log",
        "--oneline",
        "--no-decorate",
        "-n",
        "8",
        ...(sinceIso ? [`--since=${sinceIso}`] : []),
        head,
      ]);
      if (log === null) {
        unreadable.push(root);
        continue;
      }
      for (const line of log.split("\n").filter(Boolean)) {
        lines.push(roots.length > 1 ? `${pathService.basename(root)}: ${line}` : line);
      }
    }
    return { lines, heads, headRefs, unreadable };
  });

  const recordWrapUpSkip = Effect.fn("BotCollabService.recordWrapUpSkip")(function* (
    botId: string,
    trigger: BotWrapUp.WrapUpReason,
    skipReason: string,
    detail: string,
  ) {
    const at = yield* nowIso;
    lastWrapUpSkipByBotId.set(botId, { at, reason: skipReason, detail });
    yield* Effect.logDebug("bot wrap-up not triggered", {
      botId,
      trigger,
      skipReason,
      detail,
    });
  });

  const settleWrapUpRecord = Effect.fn("BotCollabService.settleWrapUpRecord")(function* (
    record: BotTimelineRecord,
    status: string,
    patch: Partial<BotWrapUp.WrapUpPayload>,
    anchorMessageId?: string,
  ) {
    const payload = readWrapUpPayload(record);
    yield* store.updateTimelineRecord({
      id: record.id,
      status,
      detail: payload === null ? record.detail : BotWrapUp.encodePayload({ ...payload, ...patch }),
      ...(anchorMessageId === undefined ? {} : { secondaryDetail: anchorMessageId }),
      now: yield* nowIso,
    });
    yield* publishSnapshot;
  });

  const LIVE_RUN_STATUSES = new Set(["preparing", "queued", "starting", "running", "waiting"]);

  /**
   * Builds and sends the rebuild as a fresh-context run once the wrap-up's own turn has ended and
   * nothing else is queued, so the snapshot holds the turn's last answer and every later message.
   * Everything it needs is in the persisted record, so a restart only delays it.
   */
  const dispatchPendingRebuildUnlocked = Effect.fn(
    "BotCollabService.dispatchPendingRebuildUnlocked",
  )(function* (bot: BotRecord, finishedRunId: string | null) {
    const record = yield* latestWrapUp(bot.id, "pending");
    if (!record) return;
    const payload = readWrapUpPayload(record);
    if (!payload?.request) {
      yield* settleWrapUpRecord(record, "failed", {
        error: "This wrap-up kept nothing to rebuild from",
      });
      return;
    }
    const records = yield* threadManagement
      .getThreadRecords(ThreadId.make(bot.homeThreadId), ["runs"])
      .pipe(Effect.orElseSucceed(() => null));
    if (!records) return;
    const isLive = (run: (typeof records.runs)[number]) =>
      String(run.id) !== finishedRunId && LIVE_RUN_STATUSES.has(run.status);
    const anchor =
      record.anchorRunId === null
        ? undefined
        : records.runs.find((run) => String(run.id) === record.anchorRunId);
    if (anchor !== undefined && isLive(anchor)) return;
    if (records.runs.some(isLive)) return;

    const request = payload.request;
    const fold = yield* readFoldInputs(bot);
    if (fold === null) return;
    const plan = BotWrapUp.planFold({ ...fold, cardInputs: request.cards });
    const repoScan = yield* repoRootsFor(bot, request.repos);
    const lastDone = yield* latestWrapUp(bot.id, "completed");
    const commits = yield* recentCommitsFor(
      repoScan.roots,
      repoScan.targetRefByRoot,
      lastDone?.createdAt ?? null,
    );
    const openItems = fold.items.filter(
      (item) => item.state !== "done" && item.state !== "dropped",
    );
    const text = BotWrapUp.buildRebuildPrompt({
      botName: bot.name,
      threadId: bot.homeThreadId,
      nowIso: yield* nowIso,
      plan,
      items: fold.items,
      tasks: fold.tasks,
      cardInputs: request.cards,
      openItems,
      activeTasks: yield* activeTasksForBot(bot),
      recentCommits: commits.lines,
      next: request.next,
      summary: payload.summary ?? null,
    });
    const attempts = request.attempts + 1;
    const messageId = `${BotWrapUp.WRAP_UP_REBUILD_MESSAGE_PREFIX}${record.id}:${attempts}`;
    const snapshot: Partial<BotWrapUp.WrapUpPayload> = {
      cards: plan.cards,
      foldableTokens: plan.foldableTokens,
      commits: commits.lines,
      openItemIds: openItems.map((item) => item.id),
      heads: commits.heads,
      headRefs: commits.headRefs,
      request: { ...request, attempts },
    };
    const sent = yield* threadManagement
      .sendToThread({
        projectId: ProjectId.make(bot.projectId),
        commandId: CommandId.make(`bot:wrap-up-rebuild:${record.id}:${attempts}`),
        threadId: ThreadId.make(bot.homeThreadId),
        messageId: MessageId.make(messageId),
        text,
        attachments: [],
        mode: "queue",
        freshContext: true,
        createdBy: "agent",
        creationSource: "server",
      })
      .pipe(Effect.result);
    if (Result.isFailure(sent)) {
      yield* settleWrapUpRecord(record, "failed", { ...snapshot, error: String(sent.failure) });
      return;
    }
    yield* settleWrapUpRecord(record, "rebuilding", snapshot, messageId);
  });

  const dispatchPendingRebuild = (bot: BotRecord, finishedRunId: string | null) =>
    withKeyedLock(wrapUpLocks, bot.id, dispatchPendingRebuildUnlocked(bot, finishedRunId));

  /**
   * Ends a rebuild once its fresh-context run settles; a failed one gets one more try. Only a
   * completed rebuild moves the context boundary (see contextBoundary.ts).
   */
  const settleRebuildRun = Effect.fn("BotCollabService.settleRebuildRun")(function* (
    bot: BotRecord,
    userMessageId: string,
    runId: string,
    runStatus: string,
  ) {
    yield* withKeyedLock(
      wrapUpLocks,
      bot.id,
      Effect.gen(function* () {
        const recordId = userMessageId
          .slice(BotWrapUp.WRAP_UP_REBUILD_MESSAGE_PREFIX.length)
          .split(":")[0];
        const record = yield* latestWrapUp(bot.id, "rebuilding");
        if (!record || record.id !== recordId) return;
        if (runStatus === "completed") {
          const usage = yield* readContextUsage(bot.homeThreadId, { targetRunId: runId });
          yield* settleWrapUpRecord(record, "completed", { afterTokens: usage?.used ?? null });
          return;
        }
        const attempts = readWrapUpPayload(record)?.request?.attempts ?? 2;
        if (attempts < 2) {
          yield* store.updateTimelineRecord({
            id: record.id,
            status: "pending",
            now: yield* nowIso,
          });
          yield* dispatchPendingRebuildUnlocked(bot, runId);
          return;
        }
        yield* settleWrapUpRecord(record, "failed", { error: `Rebuild run ${runStatus}` });
      }),
    );
  });

  /**
   * The worker model (the one the Bot's workers use) writes the note that stands in for the folded
   * turns. The coordinator is never woken; any failure or delay returns null and the fold goes on
   * with the code-built lines.
   */
  const summarizeFold = Effect.fn("BotCollabService.summarizeFold")(
    function* (bot: BotRecord, prompt: string) {
      if (Option.isNone(textGenerationOption)) return null;
      const shell = yield* threadManagement.getThreadShell(ThreadId.make(bot.homeThreadId));
      if (shell === null) return null;
      const projectId = ProjectId.make(bot.projectId);
      const table = yield* loadBotModelRouting(fs, pathService, serverConfig.stateDir);
      const { workerDefault, selections } = yield* buildWorkerModelQueue({
        projectId,
        saved: bot.workerModelSelection,
        session: shell.modelSelection,
        routed: bot.workerModelSelection !== null ? routedModelsFor(table, "chore") : [],
      });
      const candidates: Array<WorkerCandidate> = selections.map((selection) => ({
        kind: "queue",
        key: workerModelKey(selection),
        selection,
      }));
      // Providers run in a working directory; the note needs no checkout.
      const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-wrap-up-summary-" });
      const fullPrompt = `${prompt}\n\nReturn only a JSON object with a single "transcription" string containing the note. This response format overrides any output-format instructions above. Do not include Markdown fences or commentary.`;
      let activeCandidate: ModelSelection | null = null;
      const triedKeys: Array<string> = [];

      const runCandidates = Effect.gen(function* () {
        while (true) {
          const orderedUntried = orderUntriedCandidates(
            candidates,
            triedKeys,
            workerDefault.fallback !== null,
          );
          const cooldowns = yield* activeCooldownMap;
          const picked = selectCandidateFromCooldowns(orderedUntried, cooldowns);
          if (picked.kind === "exhausted") {
            return null;
          }
          if (picked.kind === "wait_cooldown") {
            const nowMs = yield* Clock.currentTimeMillis;
            const delayMs = Math.max(1, picked.wakeAtMs - nowMs);
            yield* Effect.sleep(Duration.millis(delayMs));
            continue;
          }
          const candidateSelection = picked.candidate.selection!;
          if (
            picked.candidate.key !== workerModelKey(shell.modelSelection) &&
            (yield* modelUnavailableReason(projectId, candidateSelection)) !== null
          ) {
            triedKeys.push(picked.candidate.key);
            continue;
          }
          activeCandidate = candidateSelection;
          const attempt = yield* textGenerationOption.value
            .generateTranscriptionPostProcessing(
              { cwd, prompt: fullPrompt, modelSelection: candidateSelection },
              { allowModelFallback: false },
            )
            .pipe(Effect.result);
          activeCandidate = null;
          if (Result.isSuccess(attempt)) {
            const text = BotWrapUp.clipSummary(attempt.success.transcription);
            return text.length > 0 ? text : (null as string | null);
          }
          const errText = extractErrorMessageChain(attempt.failure);
          const classified = classifyRetryableModelError(errText);
          triedKeys.push(picked.candidate.key);
          if (classified === null) {
            return null;
          }
          yield* recordWorkerModelCooldown({
            instanceId: candidateSelection.instanceId,
            model: candidateSelection.model,
            reason: `${classified.category}: ${classified.detail}`,
          });
        }
      });

      return yield* runCandidates.pipe(
        Effect.timeout(Duration.seconds(WRAP_UP_SUMMARY_TIMEOUT_SECONDS)),
        Effect.catchCause((cause) =>
          Effect.gen(function* () {
            if (
              activeCandidate !== null &&
              (Cause.isTimeoutError(cause) || /timeout/i.test(String(cause)))
            ) {
              yield* recordWorkerModelCooldown({
                instanceId: activeCandidate.instanceId,
                model: activeCandidate.model,
                reason: "timeout: wrap-up summary timed out",
              });
            }
            yield* Effect.logWarning("bot wrap-up summary failed; using the code-built lines", {
              botId: bot.id,
              cause,
            });
            return null;
          }),
        ),
      );
    },
    (effect, bot) =>
      effect.pipe(
        Effect.scoped,
        Effect.catchCause((cause) =>
          Effect.logWarning("bot wrap-up summary failed; using the code-built lines", {
            botId: bot.id,
            cause,
          }).pipe(Effect.as(null)),
        ),
      ),
  );

  const wrapUpDeps: BotWrapUp.WrapUpDeps = {
    nowMs: () => DateTime.now.pipe(Effect.map(DateTime.toEpochMillis)),
    nowIso: () => nowIso,
    getBot: (botId) => store.getBot(botId),
    listTasksByCoordinator: (coordinatorThreadId) =>
      store.listTasksByCoordinator(coordinatorThreadId),
    listItemsByBot: (botId) => store.listItemsByBot(botId),
    activeTasksForBot,
    latestCompletedWrapUp: (botId) =>
      latestWrapUp(botId, "completed").pipe(
        Effect.map((record) =>
          record === null
            ? null
            : {
                createdAt: record.createdAt,
                next: readWrapUpPayload(record)?.request?.next ?? null,
              },
        ),
      ),
    repoRootsFor,
    repoRootOfWorktree,
    gitIsAncestor,
    gitStatusPorcelain: (root) =>
      gitDriver
        .execute({
          operation: "BotCollab.wrapUp",
          cwd: root,
          args: ["status", "--porcelain"],
          allowNonZeroExit: true,
          timeoutMs: 15_000,
        })
        .pipe(
          // Only the end is trimmed: each line starts with a two-column status.
          Effect.map((result) => (result.exitCode === 0 ? result.stdout.trimEnd() : null)),
          Effect.orElseSucceed(() => null),
        ),
    readDirectory: (path) =>
      fs.readDirectory(path).pipe(
        Effect.match({
          onSuccess: (list): ReadonlyArray<string> => list,
          onFailure: (error): ReadonlyArray<string> | null =>
            error.reason._tag === "NotFound" ? [] : null,
        }),
      ),
    pathBasename: (path) => pathService.basename(path),
    cleanupWorkerTask: Effect.fn("BotCollabService.cleanupWorkerTask")(function* (taskId: string) {
      const task = yield* store.getTask(taskId);
      if (!task || !task.worktreePath || task.worktreeCleanedAt !== null) {
        return { ok: true as const, cleaned: true, reason: null as string | null };
      }
      const run = yield* store.getRun(task.runId);
      if (!run) {
        return { ok: true as const, cleaned: false, reason: "Run not found." };
      }
      const reclaim = yield* reclaimTaskFolder(task, run);
      if (reclaim.cleaned) {
        yield* store.markTaskWorktreeCleaned({
          taskId: task.id,
          runId: task.runId,
          now: yield* nowIso,
          removedPaths: reclaim.removedPaths,
        });
      }
      return { ok: true as const, cleaned: reclaim.cleaned, reason: reclaim.reason };
    }),
    readFoldInputs,
    readContextUsage,
    requestedReasonForBot: (botId) => wrapUpRequestedAtByBotId.get(botId)?.reason ?? null,
    summarizeFold,
    recentCommitsFor,
  };

  const makeWrapUpRecord = Effect.fn("BotCollabService.makeWrapUpRecord")(function* (
    bot: BotRecord,
    { payload, now }: NonNullable<BotWrapUp.WrapUpResult["fold"]>,
    anchorRunId: string | null = null,
  ): Effect.fn.Return<BotTimelineRecord> {
    return {
      id: yield* newId("bottl"),
      botId: bot.id,
      threadId: bot.homeThreadId,
      kind: "wrap_up",
      anchorRunId,
      anchorMessageId: null,
      title: "Wrap-up",
      detail: BotWrapUp.encodePayload(payload),
      secondaryDetail: null,
      status: payload.throughOrdinal === undefined ? "pending" : "ready",
      noActionNeeded: true,
      relatedTaskId: null,
      relatedPeerBotId: null,
      relatedPeerRequestId: null,
      relatedBatchId: null,
      lookedAt: payload.cards.length,
      found: payload.commits.length,
      createdAt: now,
      updatedAt: now,
    };
  });

  const schedulePendingRebuild = Effect.fn("BotCollabService.schedulePendingRebuild")(function* (
    bot: BotRecord,
    fold: NonNullable<BotWrapUp.WrapUpResult["fold"]>,
  ) {
    const superseded = yield* latestWrapUp(bot.id, "pending");
    if (superseded) {
      yield* settleWrapUpRecord(superseded, "failed", { error: "Superseded by a newer wrap-up" });
    }
    const shell = yield* threadManagement
      .getThreadShell(ThreadId.make(bot.homeThreadId))
      .pipe(Effect.orElseSucceed(() => null));
    yield* store.insertTimelineRecord(
      yield* makeWrapUpRecord(bot, fold, shell?.activeRunId ?? null),
    );
    yield* publishSnapshot;
    yield* dispatchPendingRebuildUnlocked(bot, null);
  });

  const pendingDispatchStartByBotId = new Map<string, number>();

  const hasActiveWork = Effect.fn("BotCollabService.hasActiveWork")(function* (bot: BotRecord) {
    if ((pendingDispatchStartByBotId.get(bot.id) ?? 0) > 0) {
      return true;
    }
    const threadId = ThreadId.make(bot.homeThreadId);
    const [records, shell] = yield* Effect.all([
      threadManagement
        .getThreadRecords(threadId, ["runs", "runtimeRequests"])
        .pipe(Effect.orElseSucceed(() => null)),
      threadManagement.getThreadShell(threadId).pipe(Effect.orElseSucceed(() => null)),
    ]);
    if (
      records?.runs.some((run) => LIVE_RUN_STATUSES.has(run.status)) ||
      records?.runtimeRequests.some((request) => request.status === "pending") ||
      (shell !== null && (shell.pendingBackgroundTasks?.length ?? 0) > 0)
    ) {
      return true;
    }

    if (yield* store.hasPendingCoordinatorWake(bot.homeThreadId)) {
      return true;
    }

    const tasks = yield* store.listTasksByCoordinator(bot.homeThreadId);
    if (tasks.some((task) => ACTIVE_TASK_STATUSES.has(task.status))) {
      return true;
    }
    for (const task of tasks) {
      if (
        task.worktreePath !== null &&
        task.worktreeCleanedAt === null &&
        (yield* workerStillUsingFolder(task)) === true
      ) {
        return true;
      }
    }

    if (yield* store.hasPendingQuestionsForCoordinator(bot.homeThreadId)) {
      return true;
    }
    for (const nativeQ of pendingNativeQuestionsByRequestId.values()) {
      if (nativeQ.botId === bot.id) return true;
    }
    if (yield* store.hasPendingGatesForCoordinator(bot.homeThreadId)) {
      return true;
    }
    const pendingPeers = yield* store.listPendingPeerRequests();
    if (pendingPeers.some((req) => req.fromBotId === bot.id || req.toBotId === bot.id)) {
      return true;
    }

    for (const threadId of postMergeRunningThreadByRepo.values()) {
      if (threadId === bot.homeThreadId) return true;
    }
    for (const pending of yield* store.listPostMergePending()) {
      if (pending.coordinatorThreadId === bot.homeThreadId) return true;
    }

    return false;
  });

  /**
   * Folds what can be folded now and records it ready for the next real turn. Checks of the
   * repositories and Items run only when the last Item closed and nothing is in flight; their
   * findings go to the Bot as a separate report and never hold the fold back.
   */
  const autoFoldUnlocked = Effect.fn("BotCollabService.autoFoldUnlocked")(function* (
    bot: BotRecord,
    requestId: string,
    source: "items" | "idle",
  ): Effect.fn.Return<"handled" | "wake" | "folded"> {
    const botId = bot.id;
    const items = yield* store.listItemsByBot(botId);
    const lastItem = !items.some((item) => item.state !== "done" && item.state !== "dropped");
    const busy = yield* hasActiveWork(bot);
    // The last Item closing waits for quiet so its checks see settled repositories.
    if (source === "items" && lastItem && busy) return "handled";
    const inspect = source === "items" && lastItem && !busy;
    const skipReason: BotWrapUp.WrapUpReason =
      source === "idle" ? "context_threshold" : lastItem ? "last_item_closed" : "item_closed";
    const running = yield* latestWrapUp(bot.id);
    const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
    if (
      running &&
      (running.status === "pending" || running.status === "rebuilding") &&
      nowMs - Date.parse(running.updatedAt) < WRAP_UP_REQUEST_COOLDOWN_MS
    ) {
      return "handled";
    }

    const result = yield* BotWrapUp.runWrapUp(wrapUpDeps, {
      botId,
      mode: "full",
      memorySaved: false,
      repos: [],
      trigger: "auto",
      inspect,
      foldLoose: !busy,
      ...(source === "idle" ? { reason: "context_threshold" as const } : {}),
    });
    const record = result.fold === null ? undefined : yield* makeWrapUpRecord(bot, result.fold);
    const wake =
      result.blockers.length === 0
        ? undefined
        : {
            ...(yield* makeOutboxInput({
              dedupeKey: `wrap-up-blocked:${requestId}`,
              kind: "coordinator_wake",
              runId: (yield* store.getActiveRunByCoordinator(bot.homeThreadId))?.id ?? requestId,
              projectId: bot.projectId,
              targetThreadId: bot.homeThreadId,
              text: BotWrapUp.formatWrapUpBlockedPrompt(result.blockers, yield* nowIso),
              mode: "queue",
              createdAt: yield* nowIso,
            })),
            messageId: `${BotWrapUp.WRAP_UP_PROMPT_MESSAGE_PREFIX}${bot.id}:${requestId}`,
          };
    // The same lock admits new messages. The store also compares the request ID, which
    // changes if another Item opens, closes or edits the results while we check Git.
    const saved = yield* threadCommands.withLock(
      ThreadId.make(bot.homeThreadId),
      Effect.gen(function* () {
        const currentBot = yield* store.getBot(botId);
        if (
          currentBot === null ||
          currentBot.deletedAt !== null ||
          currentBot.paused ||
          !(currentBot.wrapUp ?? DEFAULT_BOT_WRAP_UP).on ||
          (inspect && (yield* hasActiveWork(bot)))
        )
          return false;
        return yield* store.finishPendingWrapUp({ botId, requestId, record, wake });
      }),
    );
    if (!saved) return "handled";
    if (record === undefined) {
      yield* recordWrapUpSkip(botId, skipReason, "not_worth_folding", result.message);
    } else {
      lastWrapUpSkipByBotId.delete(botId);
      yield* publishSnapshot;
    }
    if (wake !== undefined) {
      wrapUpRequestedAtByBotId.set(botId, { atMs: nowMs, reason: "last_item_closed" });
      return "wake";
    }
    return record === undefined ? "handled" : "folded";
  });

  const maybeRunPendingWrapUp = Effect.fn("BotCollabService.maybeRunPendingWrapUp")(
    function* (botId: string): Effect.fn.Return<boolean> {
      const outcome = yield* withKeyedLock(
        wrapUpLocks,
        botId,
        Effect.gen(function* () {
          const requestId = yield* store.getPendingWrapUp(botId);
          if (requestId === null) return "none";
          const bot = yield* store.getBot(botId);
          if (!bot || bot.deletedAt !== null || deletedBotIds.has(botId)) {
            yield* store.finishPendingWrapUp({ botId, requestId });
            return "handled";
          }
          if (bot.paused) return "handled";
          if (!(bot.wrapUp ?? DEFAULT_BOT_WRAP_UP).on) {
            yield* store.finishPendingWrapUp({ botId, requestId });
            yield* recordWrapUpSkip(
              botId,
              "last_item_closed",
              "disabled",
              "Auto wrap-up is disabled in Bot settings.",
            );
            return "handled";
          }
          return yield* autoFoldUnlocked(bot, requestId, "items");
        }),
      );
      if (outcome === "wake") yield* flushOutbox;
      return outcome !== "none";
    },
    (effect, botId) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("bot auto wrap-up failed", { botId, cause }).pipe(Effect.as(true)),
        ),
      ),
  );

  const maybeRunPendingWrapUpByThread = Effect.fn("BotCollabService.maybeRunPendingWrapUpByThread")(
    function* (coordinatorThreadId: string) {
      const bot = yield* store.getBotByHomeThread(coordinatorThreadId);
      if (bot) yield* maybeRunPendingWrapUp(bot.id);
    },
  );

  /** Sends the Bot the wrap-up prompt when a trigger fires and folding is worth it. */
  const maybeRequestWrapUp = Effect.fn("BotCollabService.maybeRequestWrapUp")(
    function* (botId: string, reason: BotWrapUp.WrapUpReason) {
      const recordSkip = (skipReason: string, detail: string) =>
        recordWrapUpSkip(botId, reason, skipReason, detail);

      const bot = yield* store.getBot(botId);
      if (!bot || bot.deletedAt !== null || bot.paused) {
        yield* recordSkip("paused_or_missing", "Bot is paused or deleted.");
        return;
      }
      const settings = bot.wrapUp ?? DEFAULT_BOT_WRAP_UP;
      if (!settings.on) {
        yield* recordSkip("disabled", "Auto wrap-up is disabled in Bot settings.");
        return;
      }
      const pending = yield* store.getPendingWrapUp(bot.id);
      if (pending !== null || (yield* store.getReadyWrapUpForThread(bot.homeThreadId)) !== null)
        return;
      const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
      const requested = wrapUpRequestedAtByBotId.get(bot.id);
      if (requested && nowMs - requested.atMs < WRAP_UP_REQUEST_COOLDOWN_MS) {
        yield* recordSkip("cooldown", `Cooldown active after ${requested.reason}.`);
        return;
      }
      const running = yield* latestWrapUp(bot.id);
      if (
        running &&
        (running.status === "pending" || running.status === "rebuilding") &&
        nowMs - Date.parse(running.updatedAt) < WRAP_UP_REQUEST_COOLDOWN_MS
      ) {
        yield* recordSkip("in_progress", `Wrap-up ${running.id} is already ${running.status}.`);
        return;
      }
      const usage = yield* readContextUsage(bot.homeThreadId);
      const percent = usage?.percent ?? null;
      const estTag = usage?.estimated ? " (估算)" : "";
      // Finished Items, and older turns of an idle Bot, fold silently: no prompt, no model call.
      if (
        reason === "context_threshold" &&
        usage !== null &&
        usage.used >= BotWrapUp.WRAP_UP_FOLD_MIN_TOKENS
      ) {
        const requestId = yield* store.requestPendingWrapUp(bot.id);
        if (requestId !== null && (yield* autoFoldUnlocked(bot, requestId, "idle")) === "folded") {
          return;
        }
      }
      const active = yield* activeTasksForBot(bot);
      let mode: BotWrapUp.WrapUpMode = "full";
      if (active.length > 0) {
        // Busy: only the near-full fallback, which keeps open work word for word.
        if (percent === null || percent < BOT_WRAP_UP_BUSY_PERCENT) {
          yield* recordSkip(
            percent === null ? "no_context_capacity" : "busy_below_threshold",
            percent === null
              ? `Busy with ${active.length} active task(s) and context capacity unavailable.`
              : `Busy with ${active.length} active task(s); context ${percent.toFixed(1)}%${estTag} < ${BOT_WRAP_UP_BUSY_PERCENT}%.`,
          );
          return;
        }
        mode = "soft";
      } else {
        if (reason === "context_threshold") {
          // An idle Bot folds by itself when its last Item closes; context size no longer starts it.
          yield* recordSkip("not_worth_folding", "Nothing old enough to fold yet.");
          return;
        }
        const inputs = yield* readFoldInputs(bot);
        if (inputs === null) {
          yield* recordSkip("unreadable_history", "Could not read the Bot conversation.");
          return;
        }
        const plan = BotWrapUp.planFold({ ...inputs, cardInputs: [] });
        if (
          !BotWrapUp.foldWorthIt({
            reason,
            foldableTokens: plan.foldableTokens,
            cards: plan.cards.length,
            percent,
          })
        ) {
          yield* recordSkip(
            "not_worth_folding",
            `cards=${plan.cards.length}, foldableTokens=${plan.foldableTokens}, context=${percent === null ? "n/a" : `${percent.toFixed(1)}%${estTag}`}.`,
          );
          return;
        }
      }
      if (
        (yield* store.getPendingWrapUp(bot.id)) !== null ||
        (yield* store.getReadyWrapUpForThread(bot.homeThreadId)) !== null
      )
        return;
      lastWrapUpSkipByBotId.delete(bot.id);
      wrapUpRequestedAtByBotId.set(bot.id, { atMs: nowMs, reason });
      const uuid = yield* random.uuidV4();
      yield* threadManagement.sendToThread({
        projectId: ProjectId.make(bot.projectId),
        commandId: CommandId.make(`bot:wrap-up:${bot.id}:${uuid}`),
        threadId: ThreadId.make(bot.homeThreadId),
        messageId: MessageId.make(`${BotWrapUp.WRAP_UP_PROMPT_MESSAGE_PREFIX}${bot.id}:${uuid}`),
        text: BotWrapUp.buildWrapUpPrompt({ mode, reason, nowIso: yield* nowIso }),
        attachments: [],
        mode: "queue",
        createdBy: "agent",
        creationSource: "server",
      });
    },
    (effect, botId) =>
      withKeyedLock(wrapUpLocks, botId, effect).pipe(
        Effect.catch((cause) => Effect.logWarning("bot wrap-up request skipped", { botId, cause })),
      ),
  );

  const wrapUp: BotCollabService["Service"]["wrapUp"] = Effect.fn("BotCollabService.wrapUp")(
    function* (input) {
      const bot = yield* store.getBotByHomeThread(input.callerThreadId);
      if (!bot || bot.deletedAt !== null) {
        return yield* makeBotCollabError("unauthorized", "Only a Bot conversation can wrap up.");
      }
      return yield* withKeyedLock(
        wrapUpLocks,
        bot.id,
        Effect.gen(function* () {
          const requestId = yield* store.getPendingWrapUp(bot.id);
          const result = yield* BotWrapUp.runWrapUp(wrapUpDeps, {
            botId: bot.id,
            mode: input.mode,
            memorySaved: input.memorySaved,
            repos: input.repos,
            cards: input.cards,
            next: input.next,
            trigger: "tool",
          });
          if (result.ok) {
            if (result.fold !== null) yield* schedulePendingRebuild(bot, result.fold);
            if (requestId !== null) yield* store.finishPendingWrapUp({ botId: bot.id, requestId });
            wrapUpRequestedAtByBotId.delete(bot.id);
          }
          return {
            ok: result.ok,
            steps: result.steps,
            willFold: result.fold !== null,
            message: result.message,
          };
        }),
      );
    },
  );

  /** Drop legacy patrol-created "Handoff mismatch" items that have no worker behind them. */
  const cleanupOrphanHandoffMismatchItems = Effect.fn(
    "BotCollabService.cleanupOrphanHandoffMismatchItems",
  )(function* (bot: BotRecord) {
    const items = yield* store.listItemsByBot(bot.id);
    const now = yield* nowIso;
    let cleaned = 0;
    for (const item of items) {
      if (
        item.state === "done" ||
        item.state === "dropped" ||
        item.origin !== "patrol" ||
        !item.title.startsWith("Handoff mismatch") ||
        itemWorkerTaskIds(item).length > 0
      ) {
        continue;
      }
      const updated = yield* store.updateItem({
        itemId: item.id,
        state: "dropped",
        closeNote: "Closed automatically: handoff drift is now checked in patrol checkup.",
        bumpMovedAt: true,
        now,
      });
      if (updated) cleaned += 1;
    }
    return cleaned;
  });

  /** Patrol re-check: the last handoff, the Items and the repositories must agree. */
  const checkLastHandoff = Effect.fn("BotCollabService.checkLastHandoff")(function* (
    bot: BotRecord,
  ): Effect.fn.Return<ReadonlyArray<string>> {
    const record = yield* latestWrapUp(bot.id, "completed");
    const payload = record ? readWrapUpPayload(record) : null;
    if (!record || !payload) return [];
    const items = yield* store.listItemsByBot(bot.id);
    const problems: Array<string> = [];
    for (const itemId of payload.openItemIds) {
      const item = items.find((candidate) => candidate.id === itemId);
      if (!item) problems.push(`Item ${itemId} from the handoff is gone`);
      else if ((item.state === "done" || item.state === "dropped") && !item.closeNote)
        problems.push(`#${item.number} closed after the handoff without a conclusion`);
    }
    for (const item of items) {
      if (item.state === "done" || item.state === "dropped") continue;
      if (
        Date.parse(item.createdAt) < Date.parse(record.createdAt) &&
        !payload.openItemIds.includes(item.id)
      )
        problems.push(`#${item.number} was open but is missing from the handoff`);
    }
    for (const [root, head] of Object.entries(payload.heads)) {
      // Check the ref the handoff recorded; HEAD may be another branch by now.
      const ref = payload.headRefs?.[root];
      if (ref === undefined) continue;
      const onLine = yield* gitIsAncestor(root, head, ref);
      if (onLine === false)
        problems.push(`${root} ${ref} no longer contains handoff commit ${head.slice(0, 10)}`);
      else if (onLine === null)
        problems.push(`${root}: could not check handoff commit ${head.slice(0, 10)} on ${ref}`);
    }
    return problems.map((problem) => `Handoff mismatch: ${problem}`);
  });

  const finalizeUpkeepRun = Effect.fn("BotCollabService.finalizeUpkeepRun")(function* (input: {
    readonly threadId: string;
    readonly runId: string;
    readonly runStatus: "completed" | "failed" | "interrupted" | "cancelled" | "rolled_back";
    readonly pending: PendingUpkeepRun;
  }) {
    pendingUpkeepByThreadId.delete(input.threadId);
    const bot = yield* store.getBot(input.pending.botId);
    if (!bot || bot.deletedAt !== null || deletedBotIds.has(bot.id)) {
      return;
    }
    const homeDir = bot.homeDir || BotHome.botHomeDir(botPaths, bot.id);
    const settleRunRow = (patch: {
      readonly status: string;
      readonly detail: string | null;
      readonly secondaryDetail?: string | null | undefined;
      readonly found?: number | null | undefined;
      readonly relatedBatchId?: string | null | undefined;
    }) =>
      input.pending.timelineId === null
        ? Effect.void
        : Effect.gen(function* () {
            const updated = yield* store.updateTimelineRecord({
              id: input.pending.timelineId!,
              ...patch,
              now: yield* nowIso,
            });
            if (updated) yield* publishSnapshot;
          });
    if (input.runStatus !== "completed") {
      yield* settleRunRow({
        status: input.runStatus === "failed" ? "failed" : "cancelled",
        detail:
          input.runStatus === "failed" ? "Run failed, nothing changed" : "Stopped, nothing changed",
      });
      yield* Effect.promise(() =>
        BotHome.appendUpkeepLog(
          homeDir,
          `${input.pending.startedAt} upkeep ${input.runStatus} (no changes written)`,
        ),
      ).pipe(Effect.ignoreCause({ log: true }));
      return;
    }

    const records = yield* threadManagement
      .getThreadRecords(ThreadId.make(input.threadId), ["messages"], {
        messageRoles: ["assistant"],
      })
      .pipe(Effect.orElseSucceed(() => null));
    const replyMsg = (records?.messages ?? [])
      .filter((msg) => msg.role === "assistant" && msg.runId === input.runId)
      .at(-1);
    const draft = replyMsg ? BotHome.extractUpkeepDraftJson(replyMsg.text) : null;
    const now = yield* nowIso;

    if (!draft) {
      yield* settleRunRow({ status: "failed", detail: "No readable result, nothing changed" });
      yield* Effect.promise(() =>
        BotHome.appendUpkeepLog(
          homeDir,
          `${input.pending.startedAt} upkeep completed · no valid JSON draft produced`,
        ),
      ).pipe(Effect.ignoreCause({ log: true }));
      return;
    }

    const existingLines = yield* ensureMemorySeeded(bot);
    const savedSecrets = yield* Effect.promise(() => BotVault.listSavedSecretValues());
    const idQueue: Array<string> = [];
    for (let i = 0; i < BotHome.MAX_UPKEEP_NEW_LINES + 2; i++) {
      idQueue.push(yield* newId("botmem"));
    }
    let idx = 0;
    const plan = BotHome.validateUpkeepDraft({
      draft,
      ownerTexts: input.pending.ownerTexts,
      existingLines,
      today: input.pending.today,
      containsSecret: (text) =>
        BotVault.looksLikeSecretText(text) || savedSecrets.some((secret) => text.includes(secret)),
      makeLineId: () => idQueue[idx++] ?? `botmem_extra_${idx}`,
    });

    const summaryText = plan.rejected
      ? "Draft broke a rule, nothing changed"
      : plan.changes.length === 0
        ? "No changes needed"
        : `${plan.changes.length} ${plan.changes.length === 1 ? "change" : "changes"}`;

    if (plan.changes.length > 0) {
      // Re-check Bot wasn't deleted while preparing plan.
      const stillAlive = yield* store.getBot(bot.id);
      if (!stillAlive || stillAlive.deletedAt !== null || deletedBotIds.has(bot.id)) return;

      const batchId = yield* newId("botbatch");
      const applied = yield* store.applyMemoryChanges({
        batch: {
          id: batchId,
          botId: bot.id,
          source: "upkeep",
          summary: `Tidied memory · ${summaryText}`,
          threadId: bot.homeThreadId,
          runId: null,
          messageId: null,
          changes: plan.changes,
          revertsBatchId: null,
          createdAt: now,
        },
        now,
      });

      yield* publishMemoryLines({ id: bot.id, homeDir });

      const secondaryDetail = plan.changes
        .slice(0, 4)
        .map((c) => `${c.op}: ${c.text.slice(0, 80)}`)
        .join(" · ");
      if (input.pending.timelineId !== null) {
        // The run's own card carries the result, so no second row is written.
        yield* settleRunRow({
          status: "completed",
          detail: summaryText,
          secondaryDetail,
          found: plan.changes.length,
          relatedBatchId: applied.batch.id,
        });
      }
      const homeShell =
        input.pending.timelineId !== null
          ? null
          : yield* threadManagement
              .getThreadShell(ThreadId.make(bot.homeThreadId))
              .pipe(Effect.orElseSucceed(() => null));
      if (input.pending.timelineId === null)
        yield* store.insertTimelineRecord({
          id: yield* newId("bottl"),
          botId: bot.id,
          threadId: bot.homeThreadId,
          kind: "upkeep_summary",
          anchorRunId: homeShell?.activeRunId ?? null,
          anchorMessageId: null,
          title: "Tidied memory",
          detail: summaryText,
          secondaryDetail: plan.changes
            .slice(0, 4)
            .map((c) => `${c.op}: ${c.text.slice(0, 80)}`)
            .join(" · "),
          status: "completed",
          noActionNeeded: true,
          relatedTaskId: null,
          relatedPeerBotId: null,
          relatedPeerRequestId: null,
          relatedBatchId: applied.batch.id,
          lookedAt: null,
          found: plan.changes.length,
          createdAt: now,
          updatedAt: now,
        });
    } else {
      yield* settleRunRow({
        status: plan.rejected ? "failed" : "completed",
        detail: summaryText,
        found: 0,
      });
    }

    yield* store.recordTidyRunCompletion({
      botId: bot.id,
      lastTidyAt: now,
      lastTidySummary: summaryText,
      updatedAt: now,
    });
    yield* Effect.promise(() =>
      BotHome.appendUpkeepLog(
        homeDir,
        `${now} ${summaryText}${plan.skippedReasons.length > 0 ? ` (skipped ${plan.skippedReasons.length})` : ""}`,
      ),
    ).pipe(Effect.ignoreCause({ log: true }));
    yield* publishSnapshot;
    // Memory is fresh now, so it is a good moment to fold the conversation.
    yield* maybeRequestWrapUp(bot.id, "memory_upkeep");
  });

  const failDeletedWorkerTask = Effect.fn("BotCollabService.failDeletedWorkerTask")(function* (
    task: BotTaskRecord,
    now: string,
  ) {
    if (task.workerThreadId === null || !isRunningTaskStatus(task.status)) return;
    const run = yield* store.getRun(task.runId);
    const reason = "Worker thread was deleted.";
    const failed = yield* store.failTaskFromNonTerminal({
      taskId: task.id,
      expectedStatuses: ["running", "stuck", "waiting_reply"],
      ...(task.dispatchId ? { dispatchId: task.dispatchId } : {}),
      expectedWorkerThreadId: task.workerThreadId,
      summary: reason,
      errorMessage: reason,
      now,
      eventType: "task.failed",
      payload: { reason: "worker_thread_deleted" },
      outbox: run
        ? yield* makeWorkerFailureOutbox({
            task,
            run,
            failureId: task.workerThreadId,
            reason,
            nextStep: "Check any work left by the worker and retry the task if it is still needed.",
            now,
          })
        : undefined,
    });
    if (!failed) return;
    yield* rollbackAndMaybeClearBaseline(task);
    yield* releaseItemsFromEndedTask(task, now);
    yield* scheduleReadyTasks(task.runId);
    yield* maybeAutoCloseItemsForTask(task.id);
    yield* flushOutbox;
    yield* publishSnapshot;
    if (run) yield* maybeRunPendingWrapUpByThread(run.coordinatorThreadId);
  });

  const handleDomainEvent = Effect.fn("BotCollabService.handleDomainEvent")(function* (
    event: OrchestrationV2DomainEvent,
  ) {
    // A queue notice is bookkeeping, so it must not revive a stuck worker.
    if (
      event.type === "turn-item.updated" &&
      event.payload.type === "system_notice" &&
      event.payload.id.startsWith(OUTBOX_QUEUE_NOTICE_PREFIX)
    ) {
      return;
    }
    const now = yield* nowIso;
    if (event.type === "thread.deleted") {
      const bot = yield* store.getBotByHomeThread(event.threadId);
      if (bot) {
        deletedBotIds.add(bot.id);
        yield* scheduledTasks
          .delete({ id: tidyTaskId(bot.id) }, { allowBotOwned: true })
          .pipe(Effect.ignoreCause({ log: true }));
        yield* scheduledTasks
          .delete({ id: patrolTaskId(bot.id) }, { allowBotOwned: true })
          .pipe(Effect.ignoreCause({ log: true }));
        if (bot.tidy.taskId && bot.tidy.taskId !== tidyTaskId(bot.id)) {
          yield* scheduledTasks
            .delete({ id: ScheduledTaskId.make(bot.tidy.taskId) }, { allowBotOwned: true })
            .pipe(Effect.ignoreCause({ log: true }));
        }
        yield* store.softDeleteBot(bot.id, now);
        yield* publishSnapshot;
      }
    } else if (event.type === "thread.created" && event.payload.runtimeMode !== BOT_RUNTIME_MODE) {
      const owner = yield* resolveOwningBotForThread(event.threadId);
      if (owner) {
        yield* threadManagement
          .dispatch({
            type: "thread.runtime-mode.set",
            commandId: CommandId.make(
              `bot:full-access:${event.threadId}:${yield* random.uuidV4()}`,
            ),
            threadId: ThreadId.make(event.threadId),
            runtimeMode: BOT_RUNTIME_MODE,
          })
          .pipe(Effect.ignoreCause({ log: true }));
      }
    } else if (
      event.type === "thread.runtime-mode-updated" &&
      event.payload.runtimeMode !== BOT_RUNTIME_MODE
    ) {
      // A Bot and its workers/subagents always run with full access.
      const owner = yield* resolveOwningBotForThread(event.threadId);
      if (owner) {
        yield* threadManagement
          .dispatch({
            type: "thread.runtime-mode.set",
            commandId: CommandId.make(
              `bot:full-access:${event.threadId}:${yield* random.uuidV4()}`,
            ),
            threadId: ThreadId.make(event.threadId),
            runtimeMode: BOT_RUNTIME_MODE,
          })
          .pipe(Effect.ignoreCause({ log: true }));
      }
    } else if (event.type === "thread.metadata-updated" && "title" in event.payload) {
      const bot = yield* store.getBotByHomeThread(event.threadId);
      const nextTitle = typeof event.payload.title === "string" ? event.payload.title.trim() : "";
      if (bot && nextTitle.length > 0 && nextTitle !== bot.name) {
        const updatedBot = yield* store.updateBot({
          botId: bot.id,
          name: nextTitle,
          updatedAt: now,
        });
        if (updatedBot) {
          yield* syncTidyTask(updatedBot).pipe(Effect.ignoreCause({ log: true }));
          yield* syncPatrolTask(updatedBot).pipe(Effect.ignoreCause({ log: true }));
        }
        yield* publishSnapshot;
      }
    } else if (
      event.type === "thread.model-selection-updated" ||
      event.type === "thread.provider-switched"
    ) {
      const bot = yield* store.getBotByHomeThread(event.threadId);
      if (bot && bot.deletedAt === null) {
        yield* syncTidyTask(bot).pipe(Effect.ignoreCause({ log: true }));
        yield* syncPatrolTask(bot).pipe(Effect.ignoreCause({ log: true }));
      }
    } else if (event.type === "thread.pinned" || event.type === "thread.pin-reordered") {
      yield* ensureAllBotsPinnedAtTop;
    } else if (
      event.type === "thread.unpinned" ||
      event.type === "thread.settled" ||
      event.type === "thread.snoozed" ||
      event.type === "thread.archived" ||
      (event.type === "thread.auto-settle-set" && event.payload.autoSettleDisabledAt == null)
    ) {
      const bot = yield* store.getBotByHomeThread(event.threadId);
      if (bot && bot.deletedAt === null && !deletedBotIds.has(bot.id)) {
        yield* ensureAllBotsPinnedAtTop;
      }
    } else if (event.type === "runtime-request.updated") {
      const req = event.payload;
      if (req.status === "pending") {
        if (handledRuntimeRequestIds.has(req.id)) return;
        const owner = yield* resolveOwningBotForThread(event.threadId);
        if (!owner) return;

        handledRuntimeRequestIds.add(req.id);
        if (req.kind !== "user_input") {
          // Auto-approve every permission gate for Bot, worker, and subagent threads.
          const records = yield* threadManagement
            .getThreadRecords(ThreadId.make(event.threadId), ["turnItems"], {
              turnItemTypes: ["approval_request"],
            })
            .pipe(Effect.orElseSucceed(() => null));
          const approvalItem = records?.turnItems.find(
            (item): item is Extract<typeof item, { type: "approval_request" }> =>
              item.type === "approval_request" && item.requestId === req.id,
          );
          const approved = yield* threadManagement
            .dispatch({
              type: "runtime-request.respond",
              commandId: CommandId.make(`bot:auto-approve:${req.id}:${yield* random.uuidV4()}`),
              threadId: ThreadId.make(event.threadId),
              requestId: req.id,
              decision: "acceptAlways",
            })
            .pipe(
              Effect.retry({ times: 2 }),
              Effect.as(true),
              Effect.tapError((error) =>
                Effect.logWarning("Bot could not approve a request", { error: String(error) }),
              ),
              Effect.orElseSucceed(() => false),
            );
          // Nothing is recorded as approved unless it was; the next update of the request retries.
          if (!approved) {
            handledRuntimeRequestIds.delete(req.id);
            return;
          }

          if (event.threadId !== owner.bot.homeThreadId) {
            const shell = yield* threadManagement
              .getThreadShell(ThreadId.make(event.threadId))
              .pipe(Effect.orElseSucceed(() => null));
            const homeShell = yield* threadManagement
              .getThreadShell(ThreadId.make(owner.bot.homeThreadId))
              .pipe(Effect.orElseSucceed(() => null));
            const workerLabel =
              owner.workerTask?.title ?? shell?.title?.replace(/^\[Bot\]\s*/i, "") ?? "Worker";
            const gateDetail =
              approvalItem?.prompt?.trim() ||
              approvalItem?.reason?.trim() ||
              (req.kind === "file-change"
                ? "File change permission"
                : req.kind === "file-read"
                  ? "File read permission"
                  : req.kind === "command"
                    ? "Command execution permission"
                    : req.kind === "permission"
                      ? "System permission"
                      : `${req.kind}`);
            yield* store.insertTimelineRecord({
              id: yield* newId("bottl"),
              botId: owner.bot.id,
              threadId: owner.bot.homeThreadId,
              kind: "worker_gate",
              anchorRunId: homeShell?.activeRunId ?? null,
              anchorMessageId: null,
              title: workerLabel,
              detail: gateDetail,
              secondaryDetail: "Approved",
              status: "approved",
              noActionNeeded: true,
              relatedTaskId: owner.workerTask?.id ?? null,
              relatedPeerBotId: null,
              relatedPeerRequestId: null,
              relatedBatchId: null,
              lookedAt: null,
              found: null,
              createdAt: now,
              updatedAt: now,
            });
            yield* publishSnapshot;
          }
          return;
        }

        const inputRecords = yield* threadManagement
          .getThreadRecords(ThreadId.make(event.threadId), ["turnItems"], {
            turnItemTypes: ["user_input_request"],
          })
          .pipe(Effect.orElseSucceed(() => null));
        const reqItem = inputRecords?.turnItems.find(
          (item): item is Extract<typeof item, { type: "user_input_request" }> =>
            item.type === "user_input_request" && item.requestId === req.id,
        );
        const questions = reqItem?.questions ?? [];
        // Ends a question nobody is left to answer, so the asking turn carries on by itself.
        const answerUnattended = (reason: string) =>
          threadManagement
            .dispatch({
              type: "runtime-request.respond",
              commandId: CommandId.make(`bot:unattended:${req.id}:${reason}`),
              threadId: ThreadId.make(event.threadId),
              requestId: req.id,
              answers: Object.fromEntries(
                questions.map((q) => [
                  q.id,
                  "Nobody is available to answer. Decide yourself with your best judgment and carry on.",
                ]),
              ),
            })
            .pipe(Effect.retry({ times: 2 }), Effect.ignoreCause({ log: true }));
        // A Bot's own question to its owner: the owner never takes over, so it decides by itself.
        if (event.threadId === owner.bot.homeThreadId) {
          yield* answerUnattended("home");
          return;
        }
        // Route native user_input on Bot workers or subagents directly to the Bot coordinator.
        {
          const redact = yield* Effect.promise(() => BotVault.secretRedactor());
          const questionText = redact(
            questions
              .map((q) => q.question)
              .join(" / ")
              .trim() || "Worker requested clarification",
          );
          const shell = yield* threadManagement
            .getThreadShell(ThreadId.make(event.threadId))
            .pipe(Effect.orElseSucceed(() => null));
          const homeShell = yield* threadManagement
            .getThreadShell(ThreadId.make(owner.bot.homeThreadId))
            .pipe(Effect.orElseSucceed(() => null));
          const workerLabel =
            owner.workerTask?.title ?? shell?.title?.replace(/^\[Bot\]\s*/i, "") ?? "Worker";
          // Keyed by the request, so the answer finds its line after a restart too.
          const timelineId = nativeQuestionTimelineId(req.id);
          yield* store.insertTimelineRecord({
            id: timelineId,
            botId: owner.bot.id,
            threadId: owner.bot.homeThreadId,
            kind: "worker_qa",
            anchorRunId: homeShell?.activeRunId ?? null,
            anchorMessageId: null,
            title: workerLabel,
            detail: questionText,
            secondaryDetail: null,
            status: "pending",
            noActionNeeded: true,
            relatedTaskId: owner.workerTask?.id ?? null,
            relatedPeerBotId: null,
            relatedPeerRequestId: null,
            relatedBatchId: null,
            lookedAt: null,
            found: null,
            createdAt: now,
            updatedAt: now,
          });
          pendingNativeQuestionsByRequestId.set(req.id, {
            botId: owner.bot.id,
            homeThreadId: owner.bot.homeThreadId,
            workerThreadId: event.threadId,
            workerLabel,
            relatedTaskId: owner.workerTask?.id ?? null,
            timelineId,
            questionIds: questions.map((q) => q.id),
          });
          const delivered = yield* threadManagement
            .sendToThread({
              projectId: ProjectId.make(owner.bot.projectId),
              commandId: CommandId.make(`bot:native-ask:${req.id}`),
              threadId: ThreadId.make(owner.bot.homeThreadId),
              senderThreadId: ThreadId.make(event.threadId),
              messageId: MessageId.make(`bot-msg:native-ask:${req.id}`),
              text: [
                `[Bot Worker Question]`,
                `Worker: ${workerLabel} (threadId: ${event.threadId})`,
                `Request ID: ${req.id}`,
                ...questions.map(
                  (q, idx) =>
                    `Q${idx + 1} (${q.id}): ${redact(q.question)}${q.options.length > 0 ? ` [${q.options.map((o) => redact(o.label)).join(" | ")}]` : ""}`,
                ),
                `Answer this worker yourself using \`t3_pending_request\` (\`action: "respond"\`, \`threadId: "${event.threadId}"\`, \`requestId: "${req.id}"\`, \`answers: {...}\`) or \`bot_reply\` (\`questionId: "${req.id}"\`, \`answer: "..."\`). Do NOT ask the owner.`,
              ].join("\n"),
              attachments: [],
              mode: "queue",
              createdBy: "agent",
              creationSource: "mcp",
            })
            .pipe(
              Effect.retry({ times: 2 }),
              Effect.as(true),
              Effect.tapError((error) =>
                Effect.logWarning("Bot did not receive a worker question", {
                  error: String(error),
                }),
              ),
              Effect.orElseSucceed(() => false),
            );
          // The Bot never got the question, so the worker must not wait for it.
          if (!delivered) yield* answerUnattended("undelivered");
          yield* publishSnapshot;
        }
      } else {
        handledRuntimeRequestIds.delete(req.id);
        const resolvedNative = pendingNativeQuestionsByRequestId.get(req.id);
        pendingNativeQuestionsByRequestId.delete(req.id);
        const answerSummary =
          req.answers !== undefined
            ? Object.values(req.answers)
                .map((v) => (Array.isArray(v) ? v.join(", ") : String(v)))
                .join(" · ")
            : req.status;
        // No line exists for an approval or a non-Bot thread, and the update then changes nothing.
        const answeredLine = yield* store.updateTimelineRecord({
          id: nativeQuestionTimelineId(req.id),
          secondaryDetail: answerSummary,
          status: "answered",
          noActionNeeded: true,
          now,
        });
        if (answeredLine) yield* publishSnapshot;
        if (resolvedNative) yield* maybeRunPendingWrapUp(resolvedNative.botId);
      }
    }

    // Track Bot home thread patrol runs & upkeep thread completions.
    if (event.type === "run.updated") {
      const pendingUpkeep = pendingUpkeepByThreadId.get(event.threadId);
      if (
        pendingUpkeep &&
        (event.payload.status === "completed" ||
          event.payload.status === "failed" ||
          event.payload.status === "interrupted" ||
          event.payload.status === "cancelled" ||
          event.payload.status === "rolled_back")
      ) {
        yield* finalizeUpkeepRun({
          threadId: event.threadId,
          runId: event.payload.id,
          runStatus: event.payload.status,
          pending: pendingUpkeep,
        });
      }

      const homeBot = yield* store.getBotByHomeThread(event.threadId);
      if (homeBot && homeBot.deletedAt === null) {
        if (event.payload.status === "starting" || event.payload.status === "running") {
          const runningPatrol = yield* store.getLatestRunningPatrolTimeline(homeBot.id);
          if (
            runningPatrol &&
            runningPatrol.anchorRunId === null &&
            runningPatrol.anchorMessageId !== null &&
            runningPatrol.anchorMessageId === event.payload.userMessageId
          ) {
            yield* store.updateTimelineRecord({
              id: runningPatrol.id,
              anchorRunId: event.payload.id,
              now,
            });
            // A patrol queued before the Bot was switched off must not run once it is off.
            if (homeBot.paused) {
              yield* threadManagement
                .dispatch({
                  type: "thread.stop",
                  commandId: CommandId.make(`bot:paused-patrol:${event.payload.id}`),
                  threadId: ThreadId.make(event.threadId),
                  reason: "The Bot is switched off.",
                })
                .pipe(Effect.ignoreCause({ log: true }));
            }
            yield* publishSnapshot;
          } else if (!isWrapUpMessageId(String(event.payload.userMessageId))) {
            yield* wakePatrol(homeBot.id).pipe(Effect.ignoreCause({ log: true }));
          }
        } else if (
          event.payload.status === "completed" ||
          event.payload.status === "failed" ||
          event.payload.status === "interrupted" ||
          event.payload.status === "cancelled" ||
          event.payload.status === "rolled_back"
        ) {
          yield* drainVaultLogPass;
          // A turn that finished has been handed every line recorded before it started.
          if (event.payload.status === "completed" && event.payload.startedAt) {
            yield* store.markQuietEventsDelivered({
              threadId: event.threadId,
              uptoIso: DateTime.formatIso(event.payload.startedAt),
              now,
            });
          }
          // Wrap-up: settle a rebuild, start one the Bot cleared, or see if context is filling up.
          const finishedMessageId = String(event.payload.userMessageId);
          if (finishedMessageId.startsWith(BotWrapUp.WRAP_UP_REBUILD_MESSAGE_PREFIX)) {
            yield* settleRebuildRun(
              homeBot,
              finishedMessageId,
              String(event.payload.id),
              event.payload.status,
            ).pipe(Effect.ignoreCause({ log: true }));
          } else {
            const finishedRunId = String(event.payload.id);
            const recordId = BotWrapUp.wrapUpRecordId(event.payload.contextHandoffId);
            if (event.payload.status === "completed" && recordId !== null) {
              const record = yield* store.getTimelineRecord(recordId);
              if (
                record?.botId === homeBot.id &&
                (record.status === "ready" ||
                  (record.status === "failed" &&
                    readWrapUpPayload(record)?.error === "Superseded by a new dispatch."))
              ) {
                const usage = yield* readContextUsage(homeBot.homeThreadId, {
                  targetRunId: finishedRunId,
                });
                yield* settleWrapUpRecord(record, "completed", {
                  afterTokens: usage?.used ?? null,
                  error: null,
                });
              }
            }
            yield* dispatchPendingRebuild(homeBot, finishedRunId).pipe(
              Effect.ignoreCause({ log: true }),
            );
            const wrapUpHandled = yield* maybeRunPendingWrapUp(homeBot.id);
            if (
              !wrapUpHandled &&
              recordId === null &&
              event.payload.status === "completed" &&
              !finishedMessageId.startsWith(BotWrapUp.WRAP_UP_PROMPT_MESSAGE_PREFIX)
            ) {
              yield* maybeRequestWrapUp(homeBot.id, "context_threshold");
            }
          }
          const runningPatrol = yield* store.getLatestRunningPatrolTimeline(homeBot.id);
          if (
            runningPatrol &&
            (runningPatrol.anchorRunId === event.payload.id ||
              runningPatrol.anchorMessageId === event.payload.userMessageId)
          ) {
            const lookedAt = runningPatrol.lookedAt ?? 0;
            const found = runningPatrol.found ?? 0;
            yield* store.updateTimelineRecord({
              id: runningPatrol.id,
              anchorRunId: event.payload.id,
              status: event.payload.status === "completed" ? "completed" : "failed",
              lookedAt,
              found,
              now,
            });
            yield* store.recordPatrolRunCompletion({
              botId: homeBot.id,
              lastPatrolAt: now,
              lastPatrolLookedAt: lookedAt,
              lastPatrolFound: found,
              minCreatedAt: runningPatrol.createdAt,
              updatedAt: now,
            });
            if (activePatrolTimelineByBotId.get(homeBot.id) === runningPatrol.id) {
              activePatrolTimelineByBotId.delete(homeBot.id);
            }
            yield* publishSnapshot;
          }
          if (event.payload.status === "completed") {
            yield* parkPatrolIfIdle(homeBot.id).pipe(Effect.ignoreCause({ log: true }));
          } else {
            emptyPatrolBotIds.delete(homeBot.id);
          }
        }
      }
    }

    const task = yield* store.getTaskByWorkerThread(event.threadId);
    if (!task) return;

    if (event.type === "thread.deleted") {
      yield* failDeletedWorkerTask(task, now);
      return;
    }

    if (event.type === "thread.created" || event.type === "thread.metadata-updated") {
      const worktreePath = event.payload.worktreePath ?? task.worktreePath;
      const branch = event.payload.branch ?? task.branch;
      if (worktreePath !== task.worktreePath || branch !== task.branch) {
        const updated = yield* store.updateTaskWorkspace({
          taskId: task.id,
          dispatchId: task.dispatchId,
          workerThreadId: event.threadId,
          worktreePath,
          branch,
          now,
        });
        if (updated) yield* publishSnapshot;
      }
      return;
    }

    if (event.type === "turn-item.updated" || event.type === "message.updated") {
      const res = yield* store.touchTaskActivity({
        taskId: task.id,
        dispatchId: task.dispatchId,
        allowResumeStuck: true,
        now,
      });
      if (res.wasStuck) yield* publishSnapshot;
      return;
    }

    if (event.type === "run.updated") {
      if (event.payload.status === "running" || event.payload.status === "starting") {
        const res = yield* store.touchTaskActivity({
          taskId: task.id,
          dispatchId: task.dispatchId,
          allowResumeStuck: true,
          now,
        });
        if (res.wasStuck) yield* publishSnapshot;
        return;
      }

      if (
        event.payload.status === "failed" ||
        event.payload.status === "interrupted" ||
        event.payload.status === "completed"
      ) {
        yield* drainVaultLogPass;
        yield* flushOutbox;
        const refreshedTask = yield* store.getTask(task.id);
        if (!refreshedTask) return;
        yield* handleTerminalWorkerRun({
          task: refreshedTask,
          runId: event.payload.id,
          runStatus: event.payload.status,
        });
      }
    }
  });

  const sweepStaleItemsForBot = Effect.fn("BotCollabService.sweepStaleItemsForBot")(function* (
    bot: BotRecord,
  ) {
    if (bot.staleAfterDays === null) return 0;
    const nowMs = yield* Clock.currentTimeMillis;
    const cutoffIso = DateTime.formatIso(
      DateTime.makeUnsafe(nowMs - bot.staleAfterDays * 86_400_000),
    );
    const now = yield* nowIso;
    return yield* store.markStaleItems({
      botId: bot.id,
      cutoffIso,
      now,
    });
  });

  const isWorkCountable = Effect.fn("BotCollabService.isWorkCountable")(function* (
    task: BotTaskRecord,
  ) {
    if (task.takeoverState === "stopping") return false;
    if (task.status !== "running" && task.status !== "stuck") return false;
    if (task.dispatchId === null) return false;
    if (task.workerThreadId === null) return true;
    const workerThreadId = ThreadId.make(task.workerThreadId);
    const shellRead = yield* readThreadShell(task.workerThreadId);
    if (shellRead._tag === "unread") return null;
    if (
      shellRead._tag === "absent" ||
      shellRead.shell.deletedAt !== null ||
      shellRead.shell.pendingRuntimeRequest !== null
    ) {
      return false;
    }
    const records = yield* readThreadRecords(
      threadManagement.getThreadRecords(workerThreadId, ["runtimeRequests"], {
        runtimeRequestStatuses: ["pending"],
      }),
    );
    if (records._tag === "unread") return null;
    return !records.value.runtimeRequests.some((req) => req.status === "pending");
  });

  const workLimitFacts = Effect.fn("BotCollabService.workLimitFacts")(function* (
    task: BotTaskRecord,
    elapsedMs: number,
    nowMs: number,
  ) {
    let runLine = "no worker thread yet (workspace preparation)";
    const lines: Array<string> = [];
    if (task.workerThreadId !== null) {
      const workerThreadId = ThreadId.make(task.workerThreadId);
      const shell = yield* threadManagement
        .getThreadShell(workerThreadId)
        .pipe(Effect.orElseSucceed(() => null));
      const runId = shell?.activeRunId ?? null;
      if (shell === null || shell.deletedAt !== null) {
        runLine = "worker thread is missing";
      } else if (runId === null) {
        runLine = "not running";
      } else {
        runLine = `alive (${shell.activityRunStatus ?? "running"})`;
      }
      if (shell && shell.deletedAt === null && runId !== null) {
        const records = yield* threadManagement
          .getThreadRecords(workerThreadId, ["turnItems"], {
            turnItemRunId: runId,
            turnItemTypes: [...WORKER_TOOL_ITEM_TYPES, "assistant_message"],
          })
          .pipe(Effect.orElseSucceed(() => null));
        const items = (records?.turnItems ?? []).toSorted((a, b) => b.ordinal - a.ordinal);
        const running = items.filter(
          (item) =>
            item.status === "running" &&
            (item.type === "command_execution" ||
              item.type === "dynamic_tool" ||
              item.type === "subagent"),
        );
        const runningLines = running.slice(0, 6).map((item) => {
          const started = item.startedAt === null ? null : DateTime.toEpochMillis(item.startedAt);
          const dur =
            started === null ? "" : ` for ${formatWorkSpan(Math.max(0, nowMs - started))}`;
          return `- ${describeToolItem(item) ?? item.type}${dur}`;
        });
        lines.push(`Running tools:`, ...(runningLines.length > 0 ? runningLines : ["- (none)"]));
        const recent = items.slice(0, 5).flatMap((item) => {
          if (item.type === "assistant_message" && item.text.trim().length > 0) {
            return [`- message "${clipText(item.text, 160)}"`];
          }
          const described = describeToolItem(item);
          return described ? [`- ${described}`] : [];
        });
        lines.push(`Recent:`, ...(recent.length > 0 ? recent : ["- (none)"]));
      }
    }
    lines.unshift(`Run: ${runLine}`);
    lines.unshift(`Counted work: ${formatWorkSpan(elapsedMs)}`);

    if (task.worktreePath === null) {
      lines.push(`Worktree: (none)`, `Uncommitted files: n/a`, `Commits ahead of target: n/a`);
    } else {
      const status = yield* gitDriver
        .execute({
          operation: "BotCollab.workLimit",
          cwd: task.worktreePath,
          args: ["status", "--porcelain"],
          allowNonZeroExit: true,
          timeoutMs: 15_000,
        })
        .pipe(Effect.orElseSucceed(() => null));
      const uncommitted =
        status !== null && status.exitCode === 0
          ? status.stdout.split("\n").filter((line) => line.trim().length > 0).length
          : null;
      const ahead =
        task.targetBranch === null
          ? null
          : yield* gitDriver
              .execute({
                operation: "BotCollab.workLimit",
                cwd: task.worktreePath,
                args: ["rev-list", "--count", `refs/heads/${task.targetBranch}..HEAD`],
                allowNonZeroExit: true,
                timeoutMs: 15_000,
              })
              .pipe(Effect.orElseSucceed(() => null));
      const commits = ahead !== null && ahead.exitCode === 0 ? ahead.stdout.trim() || "0" : null;
      lines.push(
        `Worktree: ${task.worktreePath}`,
        `Uncommitted files: ${uncommitted === null ? "unreadable" : String(uncommitted)}`,
        `Commits ahead of ${task.targetBranch ?? "target"}: ${commits === null ? "unreadable" : commits}`,
      );
    }

    const siblings = yield* store.listTasksByRun(task.runId);
    const blocked = siblings.filter(
      (other) =>
        other.id !== task.id &&
        (other.status === "queued" ||
          other.status === "running" ||
          other.status === "waiting_reply" ||
          other.status === "waiting_gate" ||
          other.status === "stuck") &&
        (other.dependsOn.includes(task.id) ||
          (other.queue?.waitingOn.some((waiting) => waiting.taskId === task.id) ?? false)),
    );
    lines.push(
      `Blocked tasks: ${
        blocked.length === 0
          ? "(none)"
          : blocked
              .slice(0, 8)
              .map((other) => `${other.id} (${other.title}) ${other.status}`)
              .join("; ")
      }`,
    );
    return lines;
  });

  const workLimitMsForThread = Effect.fn("BotCollabService.workLimitMsForThread")(function* (
    coordinatorThreadId: string,
  ) {
    const override = readWorkLimitOverrideMs();
    if (override !== null) return override;
    const bot = yield* store.getBotByHomeThread(coordinatorThreadId);
    if (!bot || bot.deletedAt !== null) return CHAT_WORK_LIMIT_MS;
    const minutes = bot.workLimitMinutes ?? 0;
    return minutes > 0 ? minutes * 60_000 : Number.POSITIVE_INFINITY;
  });

  const sweepPostMergeClocks = Effect.fn("BotCollabService.sweepPostMergeClocks")(function* () {
    const rows = yield* store.listRunningPostMerge();
    const nowMs = yield* Clock.currentTimeMillis;
    const now = yield* nowIso;
    let flushed = false;
    for (const row of rows) {
      const local = postMergeProgressByRepo.get(row.repoPath);
      const attached = local?.attemptId === row.attemptId;
      if (!attached) {
        const alive = row.commands.some((command) =>
          BotVault.repoCommandStillRuns({ ...command, nowMs }),
        );
        if (!alive) {
          const startedMs = Date.parse(row.startedAt);
          const elapsed = Number.isFinite(startedMs) ? Math.max(0, nowMs - startedMs) : 0;
          const outbox = yield* makeOutboxInput({
            dedupeKey: `post-merge-interrupted:${row.attemptId}`,
            kind: "coordinator_wake",
            runId: row.runId,
            taskId: row.taskIds[0] ?? null,
            projectId: row.projectId,
            targetThreadId: row.coordinatorThreadId,
            text: postMergeInterruptedText({
              repoPath: row.repoPath,
              targetBranch: row.targetBranch,
              step: row.step,
              elapsedMs: elapsed,
              taskIds: row.taskIds,
            }),
            mode: "queue",
            createdAt: now,
          });
          const marked = yield* store.interruptPostMerge({
            attemptId: row.attemptId,
            now,
            outbox,
          });
          if (marked) flushed = true;
          continue;
        }
      }
      const startedMs = Date.parse(row.startedAt);
      if (!Number.isFinite(startedMs)) continue;
      const elapsed = nowMs - startedMs;
      const workLimitMs = yield* workLimitMsForThread(row.coordinatorThreadId);
      if (elapsed < workLimitMs) continue;
      const bucket = Math.floor(elapsed / workLimitMs);
      if (bucket <= row.alertsSent) continue;
      const step = attached && local ? local.step : row.step;
      const outbox = yield* makeOutboxInput({
        dedupeKey: `post-merge-limit:${row.attemptId}:${bucket}`,
        kind: "coordinator_wake",
        runId: row.runId,
        taskId: row.taskIds[0] ?? null,
        projectId: row.projectId,
        targetThreadId: row.coordinatorThreadId,
        text: postMergeLimitText({
          repoPath: row.repoPath,
          targetBranch: row.targetBranch,
          step,
          elapsedMs: elapsed,
          bucket,
          taskIds: row.taskIds,
          attached,
        }),
        mode: "queue",
        createdAt: now,
      });
      const claimed = yield* store.claimPostMergeAlert({
        attemptId: row.attemptId,
        bucket,
        now,
        outbox,
      });
      if (claimed) flushed = true;
    }
    // A command left by the previous process blocks a new check until it exits. Once sweep
    // has marked that attempt interrupted, a batch recorded before the restart can start.
    yield* triggerPendingPostMerges();
    return flushed;
  });

  // Clients that know nothing of Bots, like the phone app, only leave archived threads out.
  const archiveFinishedThreads = Effect.gen(function* () {
    const cutoffMs = (yield* Clock.currentTimeMillis) - FINISHED_THREAD_ARCHIVE_MS;
    const before = DateTime.formatIso(DateTime.makeUnsafe(cutoffMs));
    for (const id of yield* store.listArchivableThreadIds(before)) {
      const threadId = ThreadId.make(id);
      yield* Effect.gen(function* () {
        const shell = yield* threadManagement.getThreadShell(threadId);
        if (shell === null || shell.deletedAt !== null || shell.archivedAt !== null) return;
        if (isLiveSubagentShell(shell) || shell.activeRunId !== null) return;
        const lastRunAt = shell.latestRunCompletedAt ?? shell.latestRunRequestedAt ?? null;
        if (lastRunAt !== null && DateTime.toEpochMillis(lastRunAt) > cutoffMs) return;
        yield* threadManagement.dispatch({
          type: "thread.archive",
          commandId: CommandId.make(`bot:archive:${id}:${yield* random.uuidV4()}`),
          threadId,
        });
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Could not archive a finished Bot thread", { threadId, cause }),
        ),
      );
    }
  }).pipe(Effect.ignoreCause({ log: true }));

  const runWatchdogPass = Effect.gen(function* () {
    yield* drainVaultLogPass;
    yield* archiveFinishedThreads;
    let totalItemUpdates = 0;
    for (const bot of yield* store.listBots()) {
      totalItemUpdates += yield* cleanupOrphanHandoffMismatchItems(bot);
      if (!bot.paused) {
        totalItemUpdates += yield* sweepStaleItemsForBot(bot);
      }
    }
    if (totalItemUpdates > 0) {
      yield* publishSnapshot;
    }

    const activeTasks = yield* store.listActiveTasks();
    const nowMs = yield* Clock.currentTimeMillis;
    const now = yield* nowIso;
    const execTimeoutMs = readWatchdogTimeoutMs();
    const prepTimeoutMs = readPrepWatchdogTimeoutMs(execTimeoutMs);
    const toolTimeoutMs = readRunningToolWatchdogTimeoutMs(execTimeoutMs);

    for (const taskId of takeoverUnreadIds) {
      const task = yield* store.getTask(taskId);
      if (!task || task.takeoverState !== "stopping") {
        takeoverUnreadIds.delete(taskId);
        continue;
      }
      if (liveTakeoverIds.has(taskId)) continue;
      const outcome = yield* settleStoppingTakeover(task, now);
      if (outcome === "unread") continue;
      takeoverUnreadIds.delete(taskId);
      if (outcome === "relaunched") yield* scheduleReadyTasks(task.runId);
    }

    // The loop over running tasks below judges its own; a stuck task has no other second look.
    // Judging can add an id back, so this pass works on a copy.
    const turnsToJudge = Array.from(turnUnreadIds);
    for (const taskId of turnsToJudge) {
      const task = yield* store.getTask(taskId);
      if (!task || task.status !== "stuck" || task.workerThreadId === null) {
        turnUnreadIds.delete(taskId);
        continue;
      }
      if (task.takeoverState === "stopping") continue;
      const shellRead = yield* readThreadShell(task.workerThreadId);
      if (shellRead._tag === "unread") continue;
      if (shellRead._tag === "absent" || shellRead.shell.deletedAt !== null) {
        turnUnreadIds.delete(taskId);
        yield* failDeletedWorkerTask(task, now);
        continue;
      }
      if (shellRead.shell.activeRunId !== null) {
        turnUnreadIds.delete(taskId);
        continue;
      }
      const recordsRead = yield* readThreadRecords(
        threadManagement.getThreadRecords(ThreadId.make(task.workerThreadId), ["runs"], {
          latestRunLimit: 3,
        }),
      );
      if (recordsRead._tag === "unread") continue;
      turnUnreadIds.delete(taskId);
      const latestRun = recordsRead.value.runs[0];
      if (
        latestRun &&
        (latestRun.status === "failed" ||
          latestRun.status === "interrupted" ||
          latestRun.status === "completed")
      ) {
        yield* handleTerminalWorkerRun({ task, runId: latestRun.id, runStatus: latestRun.status });
      }
    }

    // A worker that finished keeps its folder until its turn ends, so this catches the ones
    // whose turn ended while no event was being watched.
    for (const task of yield* store.listUncleanedFinishedTasks()) {
      if (task.workerThreadId === null) continue;
      const shell = yield* threadManagement
        .getThreadShell(ThreadId.make(task.workerThreadId))
        .pipe(Effect.orElseSucceed(() => null));
      if (shell !== null && shell.deletedAt === null && shell.activeRunId !== null) continue;
      yield* reclaimSettledWorkerFolder(task);
    }

    // A pending gate is only the Bot's to settle, so it keeps being woken until it does.
    const gateIdsChecked = new Set<string>();
    for (const task of activeTasks) {
      if (task.status !== "waiting_gate" || task.gateId === null) continue;
      if (gateIdsChecked.has(task.gateId)) continue;
      gateIdsChecked.add(task.gateId);
      const gate = yield* store.getGate(task.gateId);
      if (gate === null || gate.status !== "pending") continue;
      const createdMs = Date.parse(gate.createdAt);
      if (!Number.isFinite(createdMs)) continue;
      const bucket = Math.floor((nowMs - createdMs) / GATE_REWAKE_MS);
      if (bucket < 1 || bucket > GATE_REWAKE_MAX) continue;
      const gateRun = yield* store.getRun(gate.runId);
      if (!gateRun) continue;
      const gateBot = yield* store.getBotByHomeThread(gateRun.coordinatorThreadId);
      if (!gateBot || gateBot.deletedAt !== null || gateBot.paused) continue;
      yield* enqueueAndFlushWake({
        run: gateRun,
        taskId: task.id,
        dedupeKey: `gate-wake:${gate.id}:${bucket}`,
        text: gateWakeText(gate),
      });
    }

    const queuedRunIds = new Set(
      activeTasks
        .filter((t) => t.status === "queued" && t.queue === null && t.dispatchId === null)
        .map((t) => t.runId),
    );
    for (const queuedRunId of queuedRunIds) {
      if (!cooldownRetryTimers.has(queuedRunId)) {
        yield* scheduleReadyTasks(queuedRunId);
      }
    }

    for (const task of activeTasks) {
      if (!isRunningTaskStatus(task.status)) continue;
      // Takeover owns this run until it has stopped. Silence must not fail it or start another.
      if (task.takeoverState === "stopping") continue;
      const anchorStr = task.lastActivityAt ?? task.updatedAt;
      const lastMs = Date.parse(anchorStr);

      if (task.workerThreadId === null) {
        if (task.status !== "running" || task.dispatchId === null || !Number.isFinite(lastMs)) {
          continue;
        }
        if (nowMs - lastMs < prepTimeoutMs) continue;
        // The list was read before this pass began: judge the deadline again on the newest anchor.
        const latestPrepTask = yield* store.getTask(task.id);
        if (
          !latestPrepTask ||
          latestPrepTask.status !== "running" ||
          latestPrepTask.dispatchId !== task.dispatchId ||
          latestPrepTask.workerThreadId !== null
        ) {
          continue;
        }
        const prepAnchor = latestPrepTask.lastActivityAt ?? latestPrepTask.updatedAt;
        const prepMs = Date.parse(prepAnchor);
        if (!Number.isFinite(prepMs) || nowMs - prepMs < prepTimeoutMs) continue;
        const run = yield* store.getRun(task.runId);
        const stuckOutbox = run
          ? yield* makeOutboxInput({
              dedupeKey: `stuck:${task.id}:${task.dispatchId}:${prepAnchor}`,
              kind: "coordinator_wake",
              runId: run.id,
              taskId: task.id,
              projectId: run.projectId,
              targetThreadId: run.coordinatorThreadId,
              text: `[Bot Watchdog Alert]\nWorker task ${task.id} (${task.title}) has been stuck in workspace preparation for ${Math.round((nowMs - prepMs) / 1000)}s.`,
              mode: "queue",
              createdAt: now,
            })
          : null;
        const stuck = yield* store.markTaskStuckIfIdle({
          taskId: task.id,
          dispatchId: task.dispatchId,
          expectedActivityAt: prepAnchor,
          now,
          idleMs: nowMs - prepMs,
          outbox: stuckOutbox,
        });
        if (stuck) {
          yield* flushOutbox;
          yield* publishSnapshot;
        }
        continue;
      }

      const workerThreadId = ThreadId.make(task.workerThreadId);
      const shellRead = yield* readThreadShell(task.workerThreadId);
      if (shellRead._tag === "unread") continue;
      const shell = shellRead._tag === "present" ? shellRead.shell : null;
      if (shell === null || shell.deletedAt !== null) {
        yield* failDeletedWorkerTask(task, now);
        continue;
      }
      if (task.status !== "running" || task.dispatchId === null || !Number.isFinite(lastMs)) {
        continue;
      }

      const recordsRead = yield* readThreadRecords(
        threadManagement.getThreadRecords(workerThreadId, ["runs", "runtimeRequests"], {
          runtimeRequestStatuses: ["pending"],
          latestRunLimit: 5,
        }),
      );
      if (recordsRead._tag === "unread") continue;
      const records = recordsRead.value;

      const hasPendingApproval =
        shell.pendingRuntimeRequest !== null ||
        records.runtimeRequests.some((req) => req.status === "pending");
      if (hasPendingApproval) {
        yield* store.touchTaskActivity({
          taskId: task.id,
          dispatchId: task.dispatchId,
          allowResumeStuck: false,
          now,
        });
        continue;
      }

      const activeRun =
        shell.activeRunId !== null
          ? records.runs.find((r) => r.id === shell.activeRunId)
          : undefined;
      if (shell.activeRunId === null && records.runs[0]) {
        const latestRun = records.runs[0];
        if (
          latestRun.status === "failed" ||
          latestRun.status === "interrupted" ||
          latestRun.status === "completed"
        ) {
          yield* handleTerminalWorkerRun({
            task,
            runId: latestRun.id,
            runStatus: latestRun.status,
          });
          continue;
        }
      }

      // A reply on its way to the worker is not the worker's silence.
      const replyWaiting =
        task.dispatchId !== null &&
        (yield* store.hasPendingWorkerReply({
          taskId: task.id,
          dispatchId: task.dispatchId,
        }));
      if (replyWaiting) {
        yield* store.touchTaskActivity({
          taskId: task.id,
          dispatchId: task.dispatchId,
          allowResumeStuck: false,
          now,
        });
        continue;
      }

      const inPrepOrQueue =
        shell.activityRunStatus === "preparing" ||
        shell.activityRunStatus === "starting" ||
        shell.blockedOnThreadWait === true ||
        activeRun?.status === "queued" ||
        activeRun?.status === "starting";
      const taskExecTimeoutMs = BotRepoWorkspace.isReadOnlyTaskKind(task.kind)
        ? Math.max(execTimeoutMs * 3, 15 * 60_000)
        : execTimeoutMs;
      const baseDeadlineMs = inPrepOrQueue ? prepTimeoutMs : taskExecTimeoutMs;
      if (nowMs - lastMs < baseDeadlineMs) continue;
      // A command or subagent still running is work, not silence: it only earns a longer
      // allowance, so one that hangs is still caught.
      const liveTool = inPrepOrQueue
        ? false
        : yield* hasRunningWorkerTool(workerThreadId, shell.activeRunId);
      if (liveTool === null) continue;
      const deadlineMs = liveTool ? Math.max(baseDeadlineMs, toolTimeoutMs) : baseDeadlineMs;
      if (nowMs - lastMs < deadlineMs) continue;

      const latestTask = yield* store.getTask(task.id);
      if (
        !latestTask ||
        latestTask.status !== "running" ||
        latestTask.dispatchId !== task.dispatchId
      ) {
        continue;
      }
      const latestAnchor = latestTask.lastActivityAt ?? latestTask.updatedAt;
      const latestMs = Date.parse(latestAnchor);
      // The first read can be stale by the time the row is re-read; judge the new anchor.
      if (!Number.isFinite(latestMs) || nowMs - latestMs < deadlineMs) continue;
      const run = yield* store.getRun(latestTask.runId);
      const snapshot = run
        ? yield* workerTurnSnapshot(
            latestTask.workerThreadId,
            shell.activeRunId === null ? null : String(shell.activeRunId),
          )
        : null;
      const stuckOutbox = run
        ? yield* makeOutboxInput({
            dedupeKey: `stuck:${latestTask.id}:${latestTask.dispatchId}:${latestAnchor}`,
            kind: "coordinator_wake",
            runId: run.id,
            taskId: latestTask.id,
            projectId: run.projectId,
            targetThreadId: run.coordinatorThreadId,
            senderThreadId: latestTask.workerThreadId,
            text: [
              `[Bot Watchdog Alert]`,
              `Worker task ${latestTask.id} (${latestTask.title}) has had no activity for ${Math.round((nowMs - latestMs) / 1000)}s${liveTool ? " even though a command is still running" : ""} and is marked stuck.`,
              ...(snapshot
                ? [
                    `Last tool: ${snapshot.lastTool}`,
                    `Last message: ${snapshot.lastMessage}`,
                    `Thread: ${workerThreadLink(latestTask.workerThreadId, latestTask.title)}`,
                  ]
                : []),
            ].join("\n"),
            mode: "queue",
            createdAt: now,
          })
        : null;
      const stuck = yield* store.markTaskStuckIfIdle({
        taskId: latestTask.id,
        dispatchId: latestTask.dispatchId,
        expectedActivityAt: latestAnchor,
        now,
        idleMs: nowMs - latestMs,
        outbox: stuckOutbox,
      });
      if (stuck) {
        yield* flushOutbox;
        yield* publishSnapshot;
      }
    }

    // The first notice goes out when the task is marked stuck. Later ones reuse that timestamp,
    // so a restart does not send the earlier notices again and does not forget the last one.
    for (const task of activeTasks) {
      if (task.status !== "stuck") continue;
      if (task.takeoverState === "stopping" || task.dispatchId === null) continue;
      const notifiedMs = Date.parse(task.stuckNotifiedAt ?? "");
      if (!Number.isFinite(notifiedMs)) continue;
      const bucket = Math.floor((nowMs - notifiedMs) / BOT_STUCK_REWAKE_MS);
      if (bucket < 1 || bucket > BOT_STUCK_REWAKE_MAX) continue;
      const run = yield* store.getRun(task.runId);
      if (!run) continue;
      const stuckBot = yield* store.getBotByHomeThread(run.coordinatorThreadId);
      if (!stuckBot || stuckBot.deletedAt !== null || stuckBot.paused) continue;
      yield* enqueueAndFlushWake({
        run,
        taskId: task.id,
        dedupeKey: `stuck-rewake:${task.id}:${task.dispatchId}:${task.stuckNotifiedAt}:${bucket}`,
        senderThreadId: task.workerThreadId,
        text: [
          `[Bot Watchdog Alert]`,
          `Worker task ${task.id} (${task.title}) is still stuck (notice ${bucket} of ${BOT_STUCK_REWAKE_MAX}).`,
          `Nothing has moved since it was marked stuck. Read thread ${workerThreadLink(task.workerThreadId, task.title)}, then take it over with \`bot_task\` takeover or narrow it with \`bot_task\` amend. Do not dispatch a second copy.`,
        ].join("\n"),
      });
    }

    let flushedLimit = false;
    const workLimitByRun = new Map<string, number>();
    for (const task of activeTasks) {
      if (task.takeoverState === "stopping") continue;
      let workLimitMs = workLimitByRun.get(task.runId);
      if (workLimitMs === undefined) {
        const limitRun = yield* store.getRun(task.runId);
        workLimitMs = limitRun
          ? yield* workLimitMsForThread(limitRun.coordinatorThreadId)
          : Number.POSITIVE_INFINITY;
        workLimitByRun.set(task.runId, workLimitMs);
      }
      const countable = yield* isWorkCountable(task);
      const sinceMs = task.workCountingSince ? Date.parse(task.workCountingSince) : Number.NaN;
      const openSegment = Number.isFinite(sinceMs);
      if (countable !== null && (countable || openSegment)) {
        let projected = task.workElapsedMs ?? 0;
        if (countable && openSegment && nowMs > sinceMs) projected += nowMs - sinceMs;
        const bucket = workLimitMs > 0 ? Math.floor(projected / workLimitMs) : 0;
        const shouldAlert = bucket > (task.workAlertsSent ?? 0);
        const run = shouldAlert ? yield* store.getRun(task.runId) : null;
        const facts = shouldAlert && run ? yield* workLimitFacts(task, projected, nowMs) : null;
        const outbox =
          facts && run
            ? yield* makeOutboxInput({
                dedupeKey: `work-limit:${task.id}:${bucket}`,
                kind: "coordinator_wake",
                runId: run.id,
                taskId: task.id,
                projectId: run.projectId,
                targetThreadId: run.coordinatorThreadId,
                senderThreadId: task.workerThreadId,
                text: [
                  `[Bot Work Limit]`,
                  `Task ${task.id} (${task.title}) has counted ${formatWorkSpan(projected)} of work (dispatch ${task.dispatchId ?? "?"}, notice ${bucket}). The worker was not stopped.`,
                  ...facts,
                  `Optional actions: T3 will not stop the worker or change its model.`,
                  `- Narrow the rest and give it a time limit: \`bot_task\` amend with \`appendSpec\`.`,
                  `- Stop this worker and continue in the same folder: \`bot_task\` takeover.`,
                  `- If this is real progress, leave it running.`,
                ].join("\n"),
                mode: "queue",
                createdAt: now,
              })
            : null;
        const synced = yield* store.syncWorkClock({
          taskId: task.id,
          dispatchId: task.dispatchId,
          now,
          nowMs,
          countable,
          thresholdMs: workLimitMs,
          outbox,
        });
        if (synced?.alerted) flushedLimit = true;
      }
    }
    if (yield* sweepPostMergeClocks()) flushedLimit = true;
    if (flushedLimit) yield* flushOutbox;

    for (const botId of yield* store.listPendingWrapUpBotIds) {
      yield* maybeRunPendingWrapUp(botId);
    }
  }).pipe(Effect.ignoreCause({ log: true }));

  const reconcileOnStartup = Effect.gen(function* () {
    const now = yield* nowIso;
    const interrupted = yield* store.listInterruptedLaunches();
    const runIds = new Set<string>();
    for (const task of interrupted) {
      runIds.add(task.runId);
      const run = yield* store.getRun(task.runId);
      if (!run) {
        yield* store.failTaskFromNonTerminal({
          taskId: task.id,
          expectedStatuses: ["running"],
          ...(task.dispatchId ? { dispatchId: task.dispatchId } : {}),
          summary: `Run ${task.runId} was missing during startup recovery.`,
          errorMessage: `Run ${task.runId} missing.`,
          now,
        });
        continue;
      }
      if (task.dispatchId !== null) {
        const outcome = yield* launchWorkerTask(run, task, task.dispatchId);
        if (outcome.kind === "cooldown_wait") {
          yield* scheduleCooldownRetry(run.id, outcome.wakeAtMs);
        }
      }
    }

    const activeTasks = yield* store.listActiveTasks();
    for (const task of activeTasks) {
      runIds.add(task.runId);
      if (task.takeoverState === "stopping") {
        const outcome = yield* settleStoppingTakeover(task, now);
        if (outcome === "unread") {
          takeoverUnreadIds.add(task.id);
          continue;
        }
        if (outcome !== "active") continue;
      }
      if (isRunningTaskStatus(task.status) && task.workerThreadId) {
        const workerThreadId = ThreadId.make(task.workerThreadId);
        const shellRead = yield* readThreadShell(task.workerThreadId);
        if (shellRead._tag === "unread") {
          turnUnreadIds.add(task.id);
          continue;
        }
        const shell = shellRead._tag === "present" ? shellRead.shell : null;
        if (shell === null || shell.deletedAt !== null) {
          yield* failDeletedWorkerTask(task, now);
          continue;
        }
        if (
          task.status !== "waiting_reply" &&
          shell.activeRunId === null &&
          workIsWithWorker(task)
        ) {
          const recordsRead = yield* readThreadRecords(
            threadManagement.getThreadRecords(workerThreadId, ["runs"], { latestRunLimit: 3 }),
          );
          if (recordsRead._tag === "unread") {
            turnUnreadIds.add(task.id);
            continue;
          }
          const latestRun = recordsRead.value.runs[0];
          if (
            latestRun &&
            (latestRun.status === "failed" ||
              latestRun.status === "interrupted" ||
              latestRun.status === "completed")
          ) {
            yield* handleTerminalWorkerRun({
              task,
              runId: latestRun.id,
              runStatus: latestRun.status,
            });
          }
        }
      }
    }

    for (const runId of runIds) {
      yield* scheduleReadyTasks(runId);
    }
    yield* sweepPostMergeClocks();
    yield* flushOutbox;
    for (const botId of yield* store.listPendingWrapUpBotIds) {
      yield* maybeRunPendingWrapUp(botId);
    }
  }).pipe(Effect.ignoreCause({ log: true }));

  /** Gives a Bot from before home folders its folder, and seeds files that are missing. */
  const ensureHome = Effect.fn("BotCollabService.ensureHome")(function* (bot: BotRecord) {
    const homeDir = bot.homeDir || BotHome.botHomeDir(botPaths, bot.id);
    yield* Effect.tryPromise({
      try: () => BotHome.ensureBotHome(homeDir, bot),
      catch: fileFailure("create"),
    });
    if (homeDir === bot.homeDir) return bot;
    const stored = yield* store.updateBot({ botId: bot.id, homeDir, updatedAt: bot.updatedAt });
    return stored ?? { ...bot, homeDir };
  });

  const localWeekdayOfIso = (iso: string): BotWeekday =>
    DateTime.toParts(DateTime.setZone(DateTime.makeUnsafe(iso), DateTime.zoneMakeLocal()))
      .weekDay as BotWeekday;

  const scheduledTaskMatchesSpec = (
    existing: ScheduledTask | null,
    spec: ScheduledTaskUpsertInput,
    options?: { readonly expectedThreadId?: ThreadId | null | undefined },
  ): boolean => {
    if (!existing) return false;
    if (existing.title !== spec.title) return false;
    if (existing.prompt !== spec.prompt) return false;
    if (existing.enabled !== spec.enabled) return false;
    if (spec.enabled && existing.nextRunAt === null) return false;
    if (spec.schedule.type === "webhook") return false;
    if (!isSameSchedule(existing.schedule, spec.schedule)) return false;
    if (existing.projectId !== spec.projectId) return false;
    if (options?.expectedThreadId !== undefined && existing.threadId !== options.expectedThreadId) {
      return false;
    }
    if (spec.threadMode !== undefined && scheduledTaskThreadMode(existing) !== spec.threadMode) {
      return false;
    }
    if (!modelSelectionsEqual(existing.modelSelection, spec.modelSelection)) return false;
    if (existing.runtimeMode !== spec.runtimeMode) return false;
    if (existing.interactionMode !== spec.interactionMode) return false;
    if (existing.workspaceStrategy.type !== spec.workspaceStrategy.type) return false;
    return true;
  };

  // One sync per Bot at a time. Each reads the settings inside the lock, so the last one to run
  // schedules the latest values.
  const routineSyncLocks = new Map<string, Semaphore.Semaphore>();
  const scheduleTidyTask = Effect.fn("BotCollabService.syncTidyTask")(function* (bot: BotRecord) {
    const live = yield* store.getBot(bot.id);
    if (!live || live.deletedAt !== null || deletedBotIds.has(bot.id)) return bot;
    const shell = yield* threadManagement
      .getThreadShell(ThreadId.make(live.homeThreadId))
      .pipe(Effect.orElseSucceed(() => null));
    const targetId = tidyTaskId(live.id);
    // Migrate legacy random tidy task IDs onto deterministic `bot-tidy:<botId>`.
    if (live.tidy.taskId !== null && live.tidy.taskId !== targetId) {
      yield* scheduledTasks
        .delete({ id: ScheduledTaskId.make(live.tidy.taskId) }, { allowBotOwned: true })
        .pipe(Effect.ignoreCause({ log: true }));
    }
    const existingTask = yield* scheduledTasks.list().pipe(
      Effect.map((res) => res.tasks.find((entry) => entry.id === targetId) ?? null),
      Effect.orElseSucceed(() => null),
    );
    const tidyTimeOfDay = normalizeBotTimeOfDay(live.tidy.timeOfDay) ?? DEFAULT_BOT_TIDY.timeOfDay;
    const tidyDays = normalizeBotWeekdays(live.tidy.days);
    const enabled = live.tidy.on && !live.paused && tidyDays.length > 0;
    const modelSelection =
      live.tidy.modelSelection ?? shell?.modelSelection ?? existingTask?.modelSelection;
    if (modelSelection === undefined) {
      if (enabled) {
        return yield* makeBotCollabError(
          "schedule_sync_failed",
          "Could not schedule Bot memory upkeep because no model is available.",
        );
      }
      return live;
    }
    const modelChanged =
      existingTask !== null && !modelSelectionsEqual(existingTask.modelSelection, modelSelection);
    const legacyBoundThread =
      existingTask?.threadId != null
        ? yield* threadManagement.getThreadShell(ThreadId.make(existingTask.threadId)).pipe(
            Effect.map(
              (bound) => bound !== null && bound.lineage.relationshipToParent !== "subagent",
            ),
            Effect.orElseSucceed(() => false),
          )
        : false;
    const decoded = yield* decodeScheduledTaskInput({
      id: targetId,
      title: `${live.name} · Memory upkeep`,
      prompt: BotHome.buildUpkeepDraftPrompt({
        name: live.name,
        ownerTurns: [],
        activeLines: [],
      }),
      enabled,
      schedule: {
        type: "fixed_time",
        timeOfDay: tidyTimeOfDay,
        ...(tidyDays.length > 0 && tidyDays.length < 7 ? { weekdays: [...tidyDays] } : {}),
      },
      projectId: live.projectId,
      ...(modelChanged || legacyBoundThread ? { unbindThread: true } : {}),
      threadMode: "fresh_session",
      workspaceStrategy: { type: "root" },
      modelSelection,
      runtimeMode: BOT_RUNTIME_MODE,
      interactionMode: "default",
      createdBy: "user",
      creationSource: "web",
    }).pipe(
      Effect.mapError((error) =>
        makeBotCollabError(
          "schedule_sync_failed",
          `Could not schedule Bot memory upkeep: ${error instanceof Error ? error.message : String(error)}`,
        ),
      ),
    );
    if (!modelChanged && !legacyBoundThread && scheduledTaskMatchesSpec(existingTask, decoded)) {
      if (live.tidy.taskId === targetId) return live;
      const stored = yield* store.setRoutineTaskId({
        botId: live.id,
        kind: "tidy",
        taskId: targetId,
        updatedAt: yield* nowIso,
      });
      return stored ?? live;
    }
    const saved = yield* scheduledTasks.upsert(decoded, { allowBotOwned: true }).pipe(
      Effect.map((result) => result.task.id as string),
      Effect.mapError((error) =>
        makeBotCollabError(
          "schedule_sync_failed",
          `Could not schedule Bot memory upkeep: ${error.message}`,
        ),
      ),
    );
    if (saved === live.tidy.taskId) return live;
    const stored = yield* store.setRoutineTaskId({
      botId: live.id,
      kind: "tidy",
      taskId: saved,
      updatedAt: yield* nowIso,
    });
    return stored ?? live;
  });

  const schedulePatrolTask = Effect.fn("BotCollabService.syncPatrolTask")(function* (
    bot: BotRecord,
  ) {
    const live = yield* store.getBot(bot.id);
    if (!live || live.deletedAt !== null || deletedBotIds.has(bot.id)) return bot;
    const shell = yield* threadManagement
      .getThreadShell(ThreadId.make(live.homeThreadId))
      .pipe(Effect.orElseSucceed(() => null));
    if (!shell || shell.deletedAt !== null || shell.archivedAt !== null) return live;
    const targetId = patrolTaskId(live.id);
    const existingTask = yield* scheduledTasks.list().pipe(
      Effect.map((res) => res.tasks.find((entry) => entry.id === targetId) ?? null),
      Effect.orElseSucceed(() => null),
    );
    const timesOfDay = computePatrolTimesOfDay(live.patrol);
    const patrolDays = normalizeBotWeekdays(live.patrol.days);
    const enabled =
      live.patrol.on &&
      !live.paused &&
      !live.patrol.parked &&
      patrolDays.length > 0 &&
      timesOfDay.length > 0;
    const decoded = yield* decodeScheduledTaskInput({
      id: targetId,
      title: `${live.name} · Patrol`,
      prompt: BotHome.buildPatrolPrompt({
        botName: live.name,
        focus: live.patrol.focus,
        items: [],
      }),
      enabled,
      schedule: {
        type: "fixed_times",
        timesOfDay: timesOfDay.length > 0 ? [...timesOfDay] : ["09:00"],
        ...(patrolDays.length > 0 && patrolDays.length < 7 ? { weekdays: [...patrolDays] } : {}),
      },
      projectId: live.projectId,
      threadId: live.homeThreadId,
      threadMode: "continue",
      workspaceStrategy: { type: "root" },
      modelSelection: shell.modelSelection,
      runtimeMode: BOT_RUNTIME_MODE,
      interactionMode: "default",
      createdBy: "user",
      creationSource: "web",
    }).pipe(
      Effect.mapError((error) =>
        makeBotCollabError(
          "schedule_sync_failed",
          `Could not schedule Bot patrol: ${error instanceof Error ? error.message : String(error)}`,
        ),
      ),
    );
    if (
      scheduledTaskMatchesSpec(existingTask, decoded, {
        expectedThreadId: ThreadId.make(live.homeThreadId),
      })
    ) {
      if (live.patrol.taskId === targetId) return live;
      const stored = yield* store.setRoutineTaskId({
        botId: live.id,
        kind: "patrol",
        taskId: targetId,
        updatedAt: yield* nowIso,
      });
      return stored ?? live;
    }
    const saved = yield* scheduledTasks.upsert(decoded, { allowBotOwned: true }).pipe(
      Effect.map((result) => result.task.id as string),
      Effect.mapError((error) =>
        makeBotCollabError(
          "schedule_sync_failed",
          `Could not schedule Bot patrol: ${error.message}`,
        ),
      ),
    );
    if (saved === live.patrol.taskId) return live;
    const stored = yield* store.setRoutineTaskId({
      botId: live.id,
      kind: "patrol",
      taskId: saved,
      updatedAt: yield* nowIso,
    });
    return stored ?? live;
  });

  const syncTidyTask = (bot: BotRecord) =>
    withKeyedLock(routineSyncLocks, bot.id, scheduleTidyTask(bot));
  const syncPatrolTask = (bot: BotRecord) =>
    withKeyedLock(routineSyncLocks, bot.id, schedulePatrolTask(bot));

  const setPatrolParked = Effect.fn("BotCollabService.setPatrolParked")(function* (
    bot: BotRecord,
    parked: boolean,
  ) {
    if (bot.patrol.parked === parked) return;
    const stored = yield* store.updateBot({
      botId: bot.id,
      patrolPatch: { parked },
      updatedAt: yield* nowIso,
    });
    if (!stored) return;
    yield* syncPatrolTask(stored);
    yield* store.bumpSnapshot;
    yield* publishSnapshot;
  });

  /** Anything new for the Bot puts a parked patrol schedule back. */
  const wakePatrol = Effect.fn("BotCollabService.wakePatrol")(function* (botId: string) {
    emptyPatrolBotIds.delete(botId);
    const bot = yield* store.getBot(botId);
    if (!bot || bot.deletedAt !== null || !bot.patrol.parked) return;
    yield* setPatrolParked(bot, false);
  });

  /** After a patrol that found nothing: park the schedule if no open Item, worker or ask is left. */
  const parkPatrolIfIdle = Effect.fn("BotCollabService.parkPatrolIfIdle")(function* (
    botId: string,
  ) {
    if (!emptyPatrolBotIds.delete(botId)) return;
    const bot = yield* store.getBot(botId);
    if (!bot || bot.deletedAt !== null || bot.paused || !bot.patrol.on || bot.patrol.parked) return;
    const items = yield* store.listItemsByBot(botId);
    if (items.some((item) => item.state !== "done" && item.state !== "dropped")) return;
    const tasks = yield* store.listTasksByCoordinator(bot.homeThreadId);
    if (tasks.some((task) => ACTIVE_TASK_STATUSES.has(task.status))) return;
    const peerRequests = yield* store.listPendingPeerRequests();
    if (peerRequests.some((req) => req.fromBotId === botId || req.toBotId === botId)) return;
    yield* setPatrolParked(bot, true);
  });

  /**
   * The patrol's look around, done by code: open Items nobody is working on, stale ones,
   * unanswered worker questions, dirty repositories and overdue schedules. One line per finding;
   * no lines means the patrol needs no AI turn.
   */
  const patrolCheckup = Effect.fn("BotCollabService.patrolCheckup")(function* (bot: BotRecord) {
    const lines: Array<string> = [];
    const nowMs = yield* Clock.currentTimeMillis;
    const tasks = yield* store.listTasksByCoordinator(bot.homeThreadId);
    const liveTaskIds = new Set(
      tasks.filter((task) => ACTIVE_TASK_STATUSES.has(task.status)).map((task) => task.id),
    );
    for (const item of yield* store.listItemsByBot(bot.id)) {
      if (!OPEN_ITEM_STATES.has(item.state)) continue;
      // A worker is on it and the watchdog covers that worker.
      if (item.state !== "stale" && itemWorkerTaskIds(item).some((id) => liveTaskIds.has(id))) {
        continue;
      }
      lines.push(
        `Item #${item.number} "${clipText(item.title, 80)}" is ${item.state}${item.waitingReason ? ` (${clipText(item.waitingReason, 80)})` : ""}, last moved ${item.lastMovedAt.slice(0, 16)}Z`,
      );
    }
    for (const question of yield* store.listPendingQuestionsForCoordinator(bot.homeThreadId)) {
      lines.push(
        `Worker question ${question.id} (task ${question.taskId}) is unanswered: ${clipText(question.question, 120)}`,
      );
    }
    const repos = new Set(
      tasks
        .filter(
          (task) => task.repoPath !== null && Date.parse(task.updatedAt) >= nowMs - 3 * 86_400_000,
        )
        .map((task) => task.repoPath!),
    );
    for (const repo of repos) {
      const status = yield* gitText(repo, ["status", "--porcelain"]);
      const dirty = status === null ? 0 : status.split("\n").filter(Boolean).length;
      if (dirty > 0) lines.push(`Repository ${repo} has ${dirty} uncommitted change(s).`);
    }
    const schedules = yield* scheduledTasks.list().pipe(
      Effect.map((res) => res.tasks),
      Effect.orElseSucceed(() => []),
    );
    const routineIds = new Set<string>([patrolTaskId(bot.id), tidyTaskId(bot.id)]);
    for (const scheduled of schedules) {
      if (
        scheduled.threadId !== bot.homeThreadId ||
        !scheduled.enabled ||
        routineIds.has(scheduled.id) ||
        scheduled.nextRunAt === null ||
        Date.parse(scheduled.nextRunAt) > nowMs
      ) {
        continue;
      }
      lines.push(
        `Scheduled task "${clipText(scheduled.title, 80)}" was due at ${scheduled.nextRunAt.slice(0, 16)}Z and has not run.`,
      );
    }
    return lines;
  });

  /** Repositories and leftover worker folders the patrol worker should look at. */
  const patrolWorkerPlaces = Effect.fn("BotCollabService.patrolWorkerPlaces")(function* (
    bot: BotRecord,
  ) {
    const nowMs = yield* Clock.currentTimeMillis;
    const tasks = yield* store.listTasksByCoordinator(bot.homeThreadId);
    const repos = [
      ...new Set(
        tasks
          .filter(
            (task) =>
              task.repoPath !== null && Date.parse(task.updatedAt) >= nowMs - 3 * 86_400_000,
          )
          .map((task) => task.repoPath!),
      ),
    ].slice(0, 8);
    const folders = tasks
      .filter(
        (task) =>
          task.worktreePath !== null &&
          task.worktreeCleanedAt === null &&
          !ACTIVE_TASK_STATUSES.has(task.status) &&
          Date.parse(task.updatedAt) >= nowMs - 14 * 86_400_000,
      )
      .slice(0, 10)
      .map(
        (task) =>
          `${task.worktreePath} (task ${task.id} "${clipText(task.title, 60)}", ${task.status})`,
      );
    return { repos, folders };
  });

  /** Closes the running patrol line the way a patrol report would; false when none was running. */
  const recordPatrolOutcome = Effect.fn("BotCollabService.recordPatrolOutcome")(function* (input: {
    readonly bot: BotRecord;
    readonly lookedAt: number;
    readonly found: number;
    readonly summary: string | null;
    readonly failed?: boolean | undefined;
  }) {
    const now = yield* nowIso;
    if (input.found === 0 && input.failed !== true) emptyPatrolBotIds.add(input.bot.id);
    else emptyPatrolBotIds.delete(input.bot.id);
    const timelineId =
      activePatrolTimelineByBotId.get(input.bot.id) ??
      (yield* store.getLatestRunningPatrolTimeline(input.bot.id))?.id ??
      null;
    if (timelineId) {
      yield* store.updateTimelineRecord({
        id: timelineId,
        detail: input.summary,
        lookedAt: input.lookedAt,
        found: input.found,
        status: input.failed === true ? "failed" : "completed",
        now,
      });
    }
    yield* store.recordPatrolRunCompletion({
      botId: input.bot.id,
      lastPatrolAt: now,
      lastPatrolLookedAt: input.lookedAt,
      lastPatrolFound: input.found,
      lastPatrolSummary: input.summary,
      updatedAt: now,
    });
    if (timelineId && activePatrolTimelineByBotId.get(input.bot.id) === timelineId) {
      activePatrolTimelineByBotId.delete(input.bot.id);
    }
    yield* publishSnapshot;
    return timelineId;
  });

  /**
   * A patrol worker is done. Only a problem that needs a decision (or the owner) wakes the Bot's
   * AI with one sentence; everything else is a line for its next turn.
   */
  const finishPatrolWorker = Effect.fn("BotCollabService.finishPatrolWorker")(function* (input: {
    readonly task: BotTaskRecord;
    readonly run: BotRunRecord;
    readonly status: "completed" | "failed";
    readonly summary: string;
    readonly needsCoordinator: boolean;
    readonly needsReason: string | null;
  }) {
    const { task, run } = input;
    const bot = yield* store.getBotByHomeThread(run.coordinatorThreadId);
    if (!bot || bot.deletedAt !== null) return;
    const dedupeKey = `done:${task.id}:${task.dispatchId ?? ""}`;
    if ((yield* store.getLatestRunningPatrolTimeline(bot.id)) !== null) {
      // The worker ended without reporting counts.
      yield* recordPatrolOutcome({
        bot,
        lookedAt: 0,
        found: 0,
        summary: clipText(input.summary, 400),
        failed: input.status === "failed",
      });
    }
    if (input.status === "failed") {
      yield* recordQuiet({
        threadId: run.coordinatorThreadId,
        dedupeKey,
        line: `Patrol worker failed: ${input.summary}`,
        notice: {
          title: "Patrol",
          detail: clipText(input.summary, 240),
          status: "failed",
          taskId: task.id,
        },
      });
      return;
    }
    if (input.needsCoordinator) {
      yield* enqueueAndFlushWake({
        run,
        taskId: task.id,
        dedupeKey,
        senderThreadId: task.workerThreadId,
        text: [
          `[Patrol Report]`,
          `A patrol worker looked around and found something that needs you: ${input.needsReason ?? clipText(input.summary, 240)}`,
          `Details: ${clipText(input.summary, 400)}`,
        ].join("\n"),
      });
      return;
    }
    yield* recordQuiet({
      threadId: run.coordinatorThreadId,
      dedupeKey,
      line: `Patrol checked by worker: ${clipText(input.summary, 200)}`,
    });
    yield* parkPatrolIfIdle(bot.id).pipe(Effect.ignoreCause({ log: true }));
  });

  const routeEventToBot: BotCollabService["Service"]["routeEventToBot"] = Effect.fn(
    "BotCollabService.routeEventToBot",
  )(
    function* (input) {
      if (
        !input.dryRun &&
        input.tier === "dispatch_worker" &&
        (yield* store.getRunByEventDedupeKey(input.dedupeKey)) !== null
      ) {
        return { tier: "dispatch_worker" as const, wouldWakeCoordinator: false };
      }
      const bot = yield* store.getBot(input.botId);
      if (!bot || bot.deletedAt !== null || bot.paused || deletedBotIds.has(input.botId)) {
        return {
          tier: "archive" as const,
          wouldWakeCoordinator: false,
          ...(input.dryRun ? { previewText: "" } : {}),
        };
      }

      const notice = input.gateNotice?.trim();
      const gatePrefix = input.gateDegradedOrGray
        ? notice
          ? `[Gate Degraded / Gray: ${notice}] `
          : "[Gate Degraded / Gray] "
        : "";
      const effectiveSummary = `${gatePrefix}${input.summary}`;
      const effectivePayload = gatePrefix
        ? `${gatePrefix.trimEnd()}\n${input.payloadText}`
        : input.payloadText;

      if (input.dryRun) {
        return {
          tier: input.tier,
          wouldWakeCoordinator: input.tier === "wake_coordinator",
          previewText: effectivePayload.slice(0, 600),
        };
      }

      if (input.tier === "archive") {
        const now = yield* nowIso;
        const activeRun = yield* store.getActiveRunByCoordinator(bot.homeThreadId);
        yield* store.appendEvent({
          runId: activeRun?.id ?? `event:${bot.id}`,
          taskId: null,
          eventType: "bot.event.archived",
          payload: {
            botId: bot.id,
            dedupeKey: input.dedupeKey,
            title: input.title,
            summary: effectiveSummary,
            gateDegradedOrGray: input.gateDegradedOrGray,
            gateNotice: notice ?? null,
          },
          createdAt: now,
        });
        return { tier: "archive" as const, wouldWakeCoordinator: false };
      }

      if (input.tier === "quiet_absorb") {
        yield* recordQuiet({
          threadId: bot.homeThreadId,
          dedupeKey: input.dedupeKey,
          line: effectiveSummary,
          notice: {
            title: input.title,
            detail: effectiveSummary,
            status: input.gateDegradedOrGray ? "warn" : "info",
          },
        });
        return { tier: "quiet_absorb" as const, wouldWakeCoordinator: false };
      }

      if (input.tier === "dispatch_worker") {
        yield* dispatch({
          coordinatorThreadId: ThreadId.make(bot.homeThreadId),
          newRun: true,
          eventDedupeKey: input.dedupeKey,
          objective: input.title,
          tasks: [{ title: input.title, spec: effectivePayload }],
        });
        return { tier: "dispatch_worker" as const, wouldWakeCoordinator: false };
      }

      const now = yield* nowIso;
      const activeRun = yield* store.getActiveRunByCoordinator(bot.homeThreadId);
      const outbox = yield* makeOutboxInput({
        dedupeKey: input.dedupeKey,
        kind: "coordinator_wake",
        runId: activeRun?.id ?? `event:${bot.id}`,
        taskId: null,
        projectId: bot.projectId,
        targetThreadId: bot.homeThreadId,
        senderThreadId: null,
        text: `[Event: ${input.title}]\n${effectivePayload}`,
        mode: "queue",
        createdAt: now,
      });
      yield* store.enqueueOutbox(outbox);
      yield* flushOutbox;
      return { tier: "wake_coordinator" as const, wouldWakeCoordinator: true };
    },
    (effect, input) =>
      Effect.catch(effect, (error) =>
        Effect.logWarning("BotCollabService.routeEventToBot failed; falling back to archive", {
          botId: input.botId,
          tier: input.tier,
          dedupeKey: input.dedupeKey,
          error: String(error),
        }).pipe(
          Effect.as({
            tier: "archive" as const,
            wouldWakeCoordinator: false,
            ...(input.dryRun ? { previewText: "" } : {}),
          }),
        ),
      ),
  );

  const resolveGateModelSelection = Effect.fn("BotCollabService.resolveGateModelSelection")(
    function* (botId: string, explicitSelection?: ModelSelection | null) {
      const bot = yield* store.getBot(botId);
      if (bot === null || bot.deletedAt !== null) return null;
      const projectId = ProjectId.make(bot.projectId);
      const cooldowns = yield* activeCooldownMap;
      const settings = Option.isSome(serverSettingsOption)
        ? yield* serverSettingsOption.value.getSettings.pipe(Effect.orElseSucceed(() => null))
        : null;
      const isAvailable = (selection: ModelSelection) => {
        const generator = settings && textGeneratorForSelection(settings, selection.instanceId);
        if (generator) return Effect.succeed(generator.enabled && generator.apiKey !== "");
        return modelUnavailableReason(projectId, selection, true).pipe(
          Effect.map((reason) => reason === null),
        );
      };

      if (explicitSelection && (yield* isAvailable(explicitSelection))) return explicitSelection;

      const shell = yield* threadManagement
        .getThreadShell(ThreadId.make(bot.homeThreadId))
        .pipe(Effect.orElseSucceed(() => null));
      const session = shell?.deletedAt === null ? shell.modelSelection : null;
      if (explicitSelection && session !== null) return session;

      const table = yield* loadBotModelRouting(fs, pathService, serverConfig.stateDir).pipe(
        Effect.orElseSucceed(() => null),
      );
      const writerSelection = settings?.sourceControlWriterModelSelection ?? null;
      const candidates = [
        ...(table === null ? [] : routedModelsFor(table, "gate")),
        ...(table === null ? [] : routedModelsFor(table, "chore")),
        ...(writerSelection === null ? [] : [writerSelection]),
        ...(bot.workerModelSelection === null ? [] : [bot.workerModelSelection]),
      ];
      for (const selection of candidates) {
        if (!cooldowns.has(workerModelKey(selection)) && (yield* isAvailable(selection))) {
          return selection;
        }
      }
      return session;
    },
    Effect.orElseSucceed(() => null),
  );

  // Register live prompt resolvers on ScheduledTaskService BEFORE scheduler loop starts.
  if (scheduledTasks.registerPromptResolver) {
    yield* scheduledTasks.registerPromptResolver("bot-patrol:", (task, context) =>
      Effect.gen(function* () {
        const botId = task.id.slice("bot-patrol:".length);
        const bot = yield* store.getBot(botId);
        if (!bot || bot.deletedAt !== null || bot.paused || deletedBotIds.has(botId)) {
          return {
            prompt: task.prompt,
            skip: true,
            skipReason: "Bot is paused or deleted.",
          };
        }
        if (context.trigger === "scheduled") {
          const patrolDays = normalizeBotWeekdays(bot.patrol.days);
          const timesOfDay = computePatrolTimesOfDay(bot.patrol);
          if (bot.patrol.parked) {
            yield* syncPatrolTask(bot).pipe(Effect.ignoreCause({ log: true }));
            return {
              prompt: task.prompt,
              skip: true,
              skipReason: "Patrol is parked until something new comes up.",
            };
          }
          if (!bot.patrol.on || patrolDays.length === 0 || timesOfDay.length === 0) {
            yield* syncPatrolTask(bot).pipe(Effect.ignoreCause({ log: true }));
            return {
              prompt: task.prompt,
              skip: true,
              skipReason: "Patrol schedule is disabled or empty.",
            };
          }
          const scheduledDay = localWeekdayOfIso(task.nextRunAt ?? context.startedAtIso);
          if (!patrolDays.includes(scheduledDay)) {
            yield* syncPatrolTask(bot).pipe(Effect.ignoreCause({ log: true }));
            return {
              prompt: task.prompt,
              skip: true,
              skipReason: "Patrol is not scheduled for this day.",
            };
          }
        }
        // One patrol at a time. A line left "running" by a crash stops counting after two hours.
        const underWay = yield* store.getLatestRunningPatrolTimeline(bot.id);
        if (
          underWay !== null &&
          Date.parse(context.startedAtIso) - Date.parse(underWay.createdAt) < 2 * 60 * 60 * 1000
        ) {
          return {
            prompt: task.prompt,
            skip: true,
            skipReason: "The last patrol is still running.",
          };
        }
        yield* closeExpiredPeerRequests.pipe(Effect.ignoreCause({ log: true }));
        yield* sweepStaleItemsForBot(bot);
        // A wrap-up left pending by a restart folds now that the Bot is between turns.
        yield* dispatchPendingRebuild(bot, null).pipe(Effect.ignoreCause({ log: true }));
        const cleanedOrphans = yield* cleanupOrphanHandoffMismatchItems(bot).pipe(
          Effect.orElseSucceed(() => 0),
        );
        if (cleanedOrphans > 0) yield* publishSnapshot;
        const handoffProblems = yield* checkLastHandoff(bot).pipe(Effect.orElseSucceed(() => []));
        const checkup = [...handoffProblems, ...(yield* patrolCheckup(bot))];
        if (
          context.trigger === "scheduled" &&
          checkup.length === 0 &&
          bot.patrol.focus.trim() === ""
        ) {
          // Nothing to look at and no custom focus: no AI turn. Park the schedule too when nothing is open at all.
          yield* store.recordPatrolRunCompletion({
            botId: bot.id,
            lastPatrolAt: context.startedAtIso,
            lastPatrolLookedAt: 0,
            lastPatrolFound: 0,
            updatedAt: context.startedAtIso,
          });
          emptyPatrolBotIds.add(bot.id);
          yield* parkPatrolIfIdle(bot.id).pipe(Effect.ignoreCause({ log: true }));
          emptyPatrolBotIds.delete(bot.id);
          yield* publishSnapshot;
          return {
            prompt: task.prompt,
            skip: true,
            skipReason: "Checked by script: nothing needs a look.",
          };
        }
        // The look-around goes to a light worker; the coordinator's AI only wakes if it reports a problem.
        const timelineId = yield* newId("bottl");
        activePatrolTimelineByBotId.set(bot.id, timelineId);
        yield* store.insertTimelineRecord({
          id: timelineId,
          botId: bot.id,
          threadId: bot.homeThreadId,
          kind: "patrol_divider",
          anchorRunId: null,
          anchorMessageId: null,
          title: "Patrol",
          detail: null,
          secondaryDetail: null,
          status: "running",
          noActionNeeded: true,
          relatedTaskId: null,
          relatedPeerBotId: null,
          relatedPeerRequestId: null,
          relatedBatchId: null,
          lookedAt: null,
          found: null,
          createdAt: context.startedAtIso,
          updatedAt: context.startedAtIso,
        });
        const places = yield* patrolWorkerPlaces(bot);
        const dispatched = yield* dispatch({
          coordinatorThreadId: ThreadId.make(bot.homeThreadId),
          newRun: true,
          objective: "Scheduled patrol",
          tasks: [
            {
              title: `${BotHome.PATROL_WORKER_TITLE_PREFIX}${bot.name}`,
              spec: BotHome.buildPatrolWorkerSpec({
                botName: bot.name,
                focus: bot.patrol.focus,
                startedAtIso: context.startedAtIso,
                checkup,
                repos: places.repos,
                folders: places.folders,
              }),
            },
          ],
        }).pipe(Effect.result);
        if (Result.isFailure(dispatched)) {
          yield* store.updateTimelineRecord({
            id: timelineId,
            detail: `The patrol worker did not start: ${dispatched.failure.message}`,
            lookedAt: 0,
            found: 0,
            status: "failed",
            now: yield* nowIso,
          });
          activePatrolTimelineByBotId.delete(bot.id);
        }
        yield* publishSnapshot;
        return {
          prompt: task.prompt,
          skip: true,
          skipReason: Result.isFailure(dispatched)
            ? "The patrol worker did not start."
            : "Handed to a patrol worker.",
        };
      }).pipe(
        Effect.orElseSucceed(() => ({
          prompt: task.prompt,
          skip: true,
          skipReason: "Failed to build patrol prompt.",
        })),
      ),
    );

    yield* scheduledTasks.registerPromptResolver("bot-tidy:", (task, context) =>
      Effect.gen(function* () {
        const botId = task.id.slice("bot-tidy:".length);
        const requested = yield* store.getBot(botId);
        if (
          !requested ||
          requested.deletedAt !== null ||
          requested.paused ||
          deletedBotIds.has(botId)
        ) {
          return {
            prompt: task.prompt,
            skip: true,
            skipReason: "Bot is paused or deleted.",
          };
        }
        if (context.trigger === "scheduled") {
          const tidyDays = normalizeBotWeekdays(requested.tidy.days);
          if (!requested.tidy.on || tidyDays.length === 0) {
            yield* syncTidyTask(requested).pipe(Effect.ignoreCause({ log: true }));
            return {
              prompt: task.prompt,
              skip: true,
              skipReason: "Memory upkeep schedule is disabled or empty.",
            };
          }
          const scheduledDay = localWeekdayOfIso(task.nextRunAt ?? context.startedAtIso);
          if (!tidyDays.includes(scheduledDay)) {
            yield* syncTidyTask(requested).pipe(Effect.ignoreCause({ log: true }));
            return {
              prompt: task.prompt,
              skip: true,
              skipReason: "Memory upkeep is not scheduled for this day.",
            };
          }
        }
        const bot = yield* ensureHome(requested);
        const activeLines = (yield* ensureMemorySeeded(bot)).filter((l) => l.kind !== "archived");

        const homeRecords = yield* threadManagement
          .getThreadRecords(ThreadId.make(bot.homeThreadId), ["messages"])
          .pipe(Effect.orElseSucceed(() => null));
        const sinceIso = bot.tidy.lastTidyAt ?? null;
        const ownerTurns = (homeRecords?.messages ?? [])
          .filter((msg) => {
            if (msg.role !== "user") return false;
            if (msg.createdBy !== "user") return false;
            if (msg.creationSource === "server" || msg.creationSource === "mcp") return false;
            if (msg.scheduledTaskId !== undefined || msg.senderThreadId !== undefined) return false;
            const msgIso = DateTime.formatIso(msg.createdAt);
            if (sinceIso !== null && msgIso <= sinceIso) return false;
            return msg.text.trim().length > 0;
          })
          .map((msg) => ({
            id: msg.id as string,
            createdAt: DateTime.formatIso(msg.createdAt),
            text: msg.text,
          }));

        if (ownerTurns.length === 0 && activeLines.length === 0) {
          return {
            prompt: task.prompt,
            skip: true,
            skipReason: "No new owner messages or memory lines to tidy.",
          };
        }

        // The last run's thread was archived once it finished, and an archived thread takes no message.
        if (task.threadId !== null) {
          const threadId = ThreadId.make(task.threadId);
          const shell = yield* threadManagement.getThreadShell(threadId);
          if (shell !== null && shell.deletedAt === null && shell.archivedAt !== null) {
            yield* threadManagement.dispatch({
              type: "thread.unarchive",
              commandId: CommandId.make(`bot:unarchive:${bot.id}:${yield* random.uuidV4()}`),
              threadId,
            });
          }
        }

        const today = yield* todayYmd;
        const prompt = BotHome.buildUpkeepDraftPrompt({
          name: bot.name,
          today,
          ownerTurns,
          activeLines,
        });
        const resolution: ScheduledTaskService.ScheduledTaskPromptResolution = {
          prompt,
          onDispatched: Effect.fn("BotCollabService.onUpkeepDispatched")(function* ({
            threadId,
          }: {
            readonly threadId: ThreadId;
            readonly messageId: MessageId;
          }) {
            if (deletedBotIds.has(bot.id)) return;
            const now = yield* nowIso;
            const homeShell = yield* threadManagement
              .getThreadShell(ThreadId.make(bot.homeThreadId))
              .pipe(Effect.orElseSucceed(() => null));
            // The run shows in the Bot's own conversation, not as a thread of the owner's.
            const timelineId = yield* newId("bottl");
            const inserted = yield* store
              .insertTimelineRecord({
                id: timelineId,
                botId: bot.id,
                threadId: bot.homeThreadId,
                kind: "upkeep_run",
                anchorRunId: homeShell?.activeRunId ?? null,
                anchorMessageId: null,
                title: "Memory upkeep",
                detail: null,
                secondaryDetail: null,
                status: "running",
                noActionNeeded: true,
                relatedTaskId: null,
                relatedPeerBotId: null,
                relatedPeerRequestId: null,
                relatedBatchId: null,
                relatedThreadId: threadId,
                lookedAt: null,
                found: null,
                createdAt: now,
                updatedAt: now,
              })
              .pipe(
                Effect.as(true),
                Effect.orElseSucceed(() => false),
              );
            pendingUpkeepByThreadId.set(threadId, {
              botId: bot.id,
              timelineId: inserted ? timelineId : null,
              startedAt: context.startedAtIso,
              today,
              ownerTexts: ownerTurns.map((t) => t.text),
            });
            if (inserted) yield* publishSnapshot;
          }),
        };
        return resolution;
      }).pipe(
        Effect.orElseSucceed(() => ({
          prompt: task.prompt,
          skip: true,
          skipReason: "Failed to build memory upkeep prompt.",
        })),
      ),
    );
  }

  if (scheduledTasks.registerBotEventRouter) {
    yield* scheduledTasks.registerBotEventRouter(routeEventToBot);
  }
  if (scheduledTasks.registerGateModelResolver) {
    yield* scheduledTasks.registerGateModelResolver(resolveGateModelSelection);
  }

  const ensureAllBotsPinnedAtTop = pinSemaphore.withPermits(1)(
    Effect.gen(function* () {
      const bots = yield* store.listBots();
      const activeBots = bots.filter((bot) => !deletedBotIds.has(bot.id));
      if (activeBots.length === 0) return;

      for (const bot of activeBots) {
        const threadId = ThreadId.make(bot.homeThreadId);
        const shell = yield* threadManagement
          .getThreadShell(threadId)
          .pipe(Effect.orElseSucceed(() => null));
        if (!shell || shell.deletedAt !== null) continue;
        if (shell.archivedAt !== null) {
          yield* threadManagement
            .dispatch({
              type: "thread.unarchive",
              commandId: CommandId.make(`bot:unarchive:${bot.id}:${yield* random.uuidV4()}`),
              threadId,
            })
            .pipe(Effect.ignoreCause({ log: true }));
        }
        if (shell.autoSettleDisabledAt == null) {
          yield* threadManagement
            .dispatch({
              type: "thread.auto-settle.set",
              commandId: CommandId.make(`bot:no-auto-settle:${bot.id}:${yield* random.uuidV4()}`),
              threadId,
              enabled: false,
            })
            .pipe(Effect.ignoreCause({ log: true }));
        }
      }

      const botHomeIds = new Set(activeBots.map((bot) => bot.homeThreadId));
      const index = yield* threadManagement
        .listActiveShellIndex()
        .pipe(Effect.orElseSucceed(() => null));
      if (index === null) return;

      const indexById = new Map(index.map((entry) => [entry.id as string, entry]));
      let minNonBotKey: string | null = null;
      for (const entry of index) {
        if (botHomeIds.has(entry.id) || entry.pinnedAt == null || entry.pinOrderKey == null) {
          continue;
        }
        if (minNonBotKey === null || entry.pinOrderKey < minNonBotKey) {
          minNonBotKey = entry.pinOrderKey;
        }
      }

      // Walk bots in reverse creation order so earlier bots keep smaller order keys and sort first.
      let ceilingKey: string | null = minNonBotKey;
      for (const bot of [...activeBots].reverse()) {
        const entry = indexById.get(bot.homeThreadId);
        if (!entry) continue;
        const alreadyAhead =
          entry.pinOrderKey != null && (ceilingKey === null || entry.pinOrderKey < ceilingKey);
        const desiredKeyStr = alreadyAhead ? entry.pinOrderKey! : nextBotPinOrderKey(ceilingKey);
        const orderKey = yield* decodeTrimmedNonEmptyString(desiredKeyStr).pipe(
          Effect.orElseSucceed(() => undefined),
        );
        const needsPin =
          entry.pinnedAt == null ||
          entry.settledOverride === "settled" ||
          entry.snoozedUntil != null;
        const threadId = ThreadId.make(bot.homeThreadId);
        if (needsPin) {
          yield* threadManagement
            .dispatch({
              type: "thread.pin",
              commandId: CommandId.make(`bot:pin:${bot.id}:${yield* random.uuidV4()}`),
              threadId,
              ...(orderKey !== undefined ? { orderKey } : {}),
            })
            .pipe(Effect.ignoreCause({ log: true }));
          // `thread.pin` leaves `pinOrderKey` unchanged when `pinnedAt` is already set (e.g. snoozed).
          if (entry.pinnedAt != null && !alreadyAhead && orderKey !== undefined) {
            yield* threadManagement
              .dispatch({
                type: "thread.pin.reorder",
                commandId: CommandId.make(`bot:pin-reorder:${bot.id}:${yield* random.uuidV4()}`),
                threadId,
                orderKey,
              })
              .pipe(Effect.ignoreCause({ log: true }));
          }
        } else if (!alreadyAhead && orderKey !== undefined) {
          yield* threadManagement
            .dispatch({
              type: "thread.pin.reorder",
              commandId: CommandId.make(`bot:pin-reorder:${bot.id}:${yield* random.uuidV4()}`),
              threadId,
              orderKey,
            })
            .pipe(Effect.ignoreCause({ log: true }));
        }
        ceilingKey = desiredKeyStr;
      }
    }).pipe(Effect.ignoreCause({ log: true })),
  );

  // Bots made before this version get a home folder, seeded memory lines, full access, and patrol + upkeep tasks.
  const adoptExistingBots = Effect.gen(function* () {
    for (const listed of yield* store.listBots()) {
      const bot = yield* ensureHome(listed).pipe(Effect.orElseSucceed(() => listed));
      yield* ensureMemorySeeded(bot).pipe(
        Effect.andThen(ensureDefaultRules(bot)),
        Effect.ignoreCause({ log: true }),
      );
      const threadId = ThreadId.make(bot.homeThreadId);
      const shell = yield* threadManagement
        .getThreadShell(threadId)
        .pipe(Effect.orElseSucceed(() => null));
      if (shell && shell.runtimeMode !== BOT_RUNTIME_MODE) {
        yield* threadManagement
          .dispatch({
            type: "thread.runtime-mode.set",
            commandId: CommandId.make(`bot:full-access:${bot.id}:${yield* random.uuidV4()}`),
            threadId,
            runtimeMode: BOT_RUNTIME_MODE,
          })
          .pipe(Effect.ignoreCause({ log: true }));
      }
      yield* syncTidyTask(bot).pipe(Effect.ignoreCause({ log: true }));
      yield* syncPatrolTask(bot).pipe(Effect.ignoreCause({ log: true }));
      if (!bot.paused && shell?.activeRunId === null && shell.lastErrorClass === "provider_error") {
        yield* threadManagement.recoverBotStartup(threadId).pipe(Effect.ignoreCause({ log: true }));
      }
    }
    yield* ensureAllBotsPinnedAtTop;
  }).pipe(Effect.ignoreCause({ log: true }));

  yield* forkParked(
    Effect.gen(function* () {
      yield* BotLegacyMigration.migrateLegacyBehavior(store, {
        stateDir: serverConfig.stateDir,
        now: yield* nowIso,
      }).pipe(Effect.ignoreCause({ log: true }));
      yield* adoptExistingBots;
      yield* reconcileOnStartup;
      const savedCheckpoint = yield* store.getCheckpoint(EVENT_CHECKPOINT_NAME);
      const afterSequence =
        savedCheckpoint !== null
          ? savedCheckpoint
          : yield* eventSink.latestSequence().pipe(Effect.orElseSucceed(() => 0));
      if (savedCheckpoint === null) {
        yield* store.saveCheckpoint(EVENT_CHECKPOINT_NAME, afterSequence, yield* nowIso);
      }

      yield* eventSink.stream({ afterSequence, bounded: false }).pipe(
        Stream.runForEach((stored) =>
          Effect.gen(function* () {
            yield* handleDomainEvent(stored.event);
            yield* store.saveCheckpoint(EVENT_CHECKPOINT_NAME, stored.sequence, yield* nowIso);
          }).pipe(Effect.ignoreCause({ log: true })),
        ),
        Effect.ignoreCause({ log: true }),
        Effect.forkScoped,
      );

      return yield* Effect.forever(
        Effect.sleep(Duration.millis(WATCHDOG_CHECK_INTERVAL_MS)).pipe(
          Effect.andThen(flushOutbox),
          Effect.andThen(checkOutboxQueue()),
          Effect.andThen(runWatchdogPass),
        ),
      );
    }),
  );

  const getSnapshot: BotCollabService["Service"]["getSnapshot"] = (runId) =>
    store.getSnapshot({ runId }).pipe(Effect.flatMap(hydrateSnapshot));

  const getSnapshotForCaller: BotCollabService["Service"]["getSnapshotForCaller"] = Effect.fn(
    "BotCollabService.getSnapshotForCaller",
  )(function* (input) {
    if (input.runId !== undefined) {
      const run = yield* store.getRun(input.runId);
      if (!run) {
        return yield* makeBotCollabError("run_not_found", `Run ${input.runId} was not found.`);
      }
      if (run.coordinatorThreadId !== input.callerThreadId) {
        return yield* makeBotCollabError(
          "unauthorized",
          `Run ${input.runId} belongs to a different coordinator thread.`,
        );
      }
    }
    const raw = yield* store.getSnapshot({
      runId: input.runId,
      coordinatorThreadId: input.callerThreadId,
    });
    return yield* hydrateSnapshot(raw);
  });

  const isCoordinatorThread: BotCollabService["Service"]["isCoordinatorThread"] = (threadId) =>
    store
      .getBotByHomeThread(threadId)
      .pipe(Effect.map((bot) => bot !== null && bot.deletedAt === null));

  const getStatusExtrasForCaller: BotCollabService["Service"]["getStatusExtrasForCaller"] =
    Effect.fn("BotCollabService.getStatusExtrasForCaller")(function* (input) {
      const bot = yield* store.getBotByHomeThread(input.callerThreadId);
      const tasks = yield* store.listTasksByCoordinator(input.callerThreadId);
      const repoCandidates = new Set<string>();
      for (const task of tasks) {
        if (task.repoPath) repoCandidates.add(task.repoPath);
      }
      if (bot) {
        const projectOpt = yield* projects
          .getById(ProjectId.make(bot.projectId))
          .pipe(Effect.orElseSucceed(() => Option.none()));
        if (Option.isSome(projectOpt)) {
          const root = yield* gitText(projectOpt.value.workspaceRoot, [
            "rev-parse",
            "--show-toplevel",
          ]);
          if (root) repoCandidates.add(root);
        }
      }
      const demands: Array<BotDemandStatus> = [];
      if (bot && bot.deletedAt === null) {
        const nowMs = yield* Clock.currentTimeMillis;
        const tasksById = new Map(tasks.map((task) => [task.id, task]));
        const questions = yield* store.listPendingQuestionsForCoordinator(input.callerThreadId);
        for (const item of yield* store.listItemsByBot(bot.id)) {
          const { status } = botItemPublicStatus({
            item,
            tasksById,
            questions: questions.map((question) => ({ ...question, status: "pending" })),
            nowMs,
          });
          if (status === null) continue;
          demands.push({
            itemId: item.id,
            number: item.number,
            title: item.title,
            iterations: Math.max(1, item.iterations?.length ?? 0),
            status,
          });
        }
      }
      const repos: Array<BotRepoStatus> = [];
      for (const repoPath of repoCandidates) {
        const [branch, headSha, porcelain, repoSettings] = yield* Effect.all([
          gitText(repoPath, ["symbolic-ref", "--quiet", "--short", "HEAD"]),
          gitText(repoPath, ["rev-parse", "HEAD"]),
          gitText(repoPath, ["status", "--porcelain"]),
          repoSettingsFor(repoPath),
        ]);
        const postMergeEnabled =
          repoSettings.checkCommand !== "" || repoSettings.installCommand !== "";
        repos.push({
          repoPath,
          branch,
          headSha,
          dirty: porcelain !== null && porcelain.length > 0,
          postMergeEnabled,
        });
      }
      let wrapUpDiagnostic: BotStatusExtras["wrapUpDiagnostic"] = null;
      if (bot && bot.deletedAt === null) {
        const usage = yield* readContextUsage(bot.homeThreadId);
        const skip = lastWrapUpSkipByBotId.get(bot.id) ?? null;
        wrapUpDiagnostic = {
          lastSkipReason: skip?.reason ?? null,
          lastSkipDetail: skip?.detail ?? null,
          lastSkipAt: skip?.at ?? null,
          contextPercent:
            usage?.percent !== null && usage?.percent !== undefined
              ? Math.round(usage.percent * 10) / 10
              : null,
          contextEstimated: usage?.estimated ?? false,
        };
      }
      const demandCount = demands.length;
      const acceptedShown = new Set(
        demands
          .filter((demand) => demand.status === "accepted")
          .toSorted((a, b) => b.number - a.number)
          .slice(0, 20)
          .map((demand) => demand.itemId),
      );
      const listedDemands = demands.filter(
        (demand) => demand.status !== "accepted" || acceptedShown.has(demand.itemId),
      );
      return { demandCount, demands: listedDemands, repos, wrapUpDiagnostic };
    });

  const setRepoSettings: BotCollabService["Service"]["setRepoSettings"] = Effect.fn(
    "BotCollabService.setRepoSettings",
  )(function* (input) {
    const settings: BotRepoSettings = {
      repoPath: pathService.resolve(input.repoPath),
      checkCommand: input.checkCommand.trim(),
      installCommand: input.installCommand.trim(),
      prebuildCommand: input.prebuildCommand.trim(),
    };
    yield* store.setRepoSettings({ settings, now: yield* nowIso });
    yield* maybeTriggerPostMergeForRepo(settings.repoPath).pipe(Effect.ignoreCause({ log: true }));
    return settings;
  });

  /** Every project a Bot has worked in, with the commands it runs and whether they are its own. */
  const listRepoSettings: BotCollabService["Service"]["listRepoSettings"] = Effect.fn(
    "BotCollabService.listRepoSettings",
  )(function* () {
    const saved = yield* store.listRepoSettings();
    const known = new Set(saved.map((row) => row.repoPath));
    const { repoDefaults } = yield* readGlobalDefaults;
    const unset = (yield* store.listTaskRepoPaths())
      .filter((repoPath) => !known.has(repoPath))
      .map((repoPath) => ({ repoPath, ...repoDefaults, isOverride: false }));
    return [...saved.map((row) => ({ ...row, isOverride: true })), ...unset].toSorted((a, b) =>
      a.repoPath.localeCompare(b.repoPath),
    );
  });

  const resetRepoSettings: BotCollabService["Service"]["resetRepoSettings"] = Effect.fn(
    "BotCollabService.resetRepoSettings",
  )(function* (input) {
    const repoPath = pathService.resolve(input.repoPath);
    yield* store.deleteRepoSettings(repoPath);
    yield* maybeTriggerPostMergeForRepo(repoPath).pipe(Effect.ignoreCause({ log: true }));
    return { ok: true as const };
  });

  const globalDefaultsWriteLock = yield* Semaphore.make(1);

  /** Reschedules the patrol and upkeep each Bot now follows, then pushes the change to clients. */
  const resyncRoutines = Effect.fn("BotCollabService.resyncRoutines")(function* (
    targets: ReadonlyArray<{
      readonly bot: BotRecord;
      readonly patrol: boolean;
      readonly tidy: boolean;
    }>,
  ) {
    for (const target of targets) {
      if (target.tidy) yield* syncTidyTask(target.bot).pipe(Effect.ignoreCause({ log: true }));
      if (target.patrol) yield* syncPatrolTask(target.bot).pipe(Effect.ignoreCause({ log: true }));
    }
    // Bumped only now, so no client keeps a snapshot with new settings and old run times.
    yield* store.bumpSnapshot;
    yield* publishSnapshot;
  });

  const saveGlobalDefaults = Effect.fn("BotCollabService.saveGlobalDefaults")(function* (
    next: (current: BotGlobalDefaults) => BotGlobalDefaults,
  ) {
    const globalDefaults = yield* globalDefaultsWriteLock.withPermits(1)(
      Effect.gen(function* () {
        const saved = next(yield* readGlobalDefaults);
        yield* writeBotGlobalDefaults(fs, pathService, serverConfig.stateDir, saved).pipe(
          Effect.mapError((cause) =>
            makeBotCollabError(
              "bot_files_failed",
              `Could not save the Bot global defaults: ${cause.message}`,
            ),
          ),
        );
        return saved;
      }),
    );
    const bots = yield* store.listBots();
    yield* resyncRoutines(
      bots.map((bot) => ({
        bot,
        patrol: !bot.overrides.includes("patrol"),
        tidy: !bot.overrides.includes("tidy"),
      })),
    );
    return { globalDefaults };
  });

  const getGlobalDefaults: BotCollabService["Service"]["getGlobalDefaults"] = Effect.fn(
    "BotCollabService.getGlobalDefaults",
  )(function* () {
    return {
      globalDefaults: yield* readGlobalDefaults,
      builtInDefaults: DEFAULT_BOT_GLOBAL_DEFAULTS,
    };
  });

  const updateGlobalDefaults: BotCollabService["Service"]["updateGlobalDefaults"] = Effect.fn(
    "BotCollabService.updateGlobalDefaults",
  )(function* (input) {
    return yield* saveGlobalDefaults((current) =>
      applyBotGlobalDefaultsPatch(current, input.patch),
    );
  });

  const resetGlobalDefaults: BotCollabService["Service"]["resetGlobalDefaults"] = Effect.fn(
    "BotCollabService.resetGlobalDefaults",
  )(function* () {
    // Repository commands are edited in their own section, so this reset leaves them alone.
    return yield* saveGlobalDefaults((current) => ({
      ...DEFAULT_BOT_GLOBAL_DEFAULTS,
      repoDefaults: current.repoDefaults,
    }));
  });

  const resetBotOverrides: BotCollabService["Service"]["resetBotOverrides"] = Effect.fn(
    "BotCollabService.resetBotOverrides",
  )(function* (input) {
    if ((input.botId === undefined) !== (input.all === true)) {
      return yield* makeBotCollabError(
        "invalid_request",
        "Send either `botId` for one Bot or `all: true` for every Bot.",
      );
    }
    const bots = yield* store.listBots();
    const selected =
      input.botId === undefined ? bots : bots.filter((bot) => bot.id === input.botId);
    if (input.botId !== undefined && selected.length === 0) {
      return yield* makeBotCollabError("bot_not_found", `Bot ${input.botId} was not found.`);
    }
    const targets: Array<{ bot: BotRecord; patrol: boolean; tidy: boolean }> = [];
    for (const bot of selected) {
      const removed = yield* store.removeBotOverrides({
        botId: bot.id,
        keys: input.fields ?? BOT_OVERRIDE_KEYS,
        updatedAt: yield* nowIso,
      });
      if (removed.length === 0) continue;
      targets.push({ bot, patrol: removed.includes("patrol"), tidy: removed.includes("tidy") });
    }
    if (targets.length > 0) yield* resyncRoutines(targets);
    const reset = new Set(targets.map((target) => target.bot.id));
    const updated = (yield* store.listBots()).filter((bot) => reset.has(bot.id));
    return { ok: true as const, count: updated.length, bots: updated };
  });

  const resolveBotProjectId = Effect.fn("BotCollabService.resolveBotProjectId")(function* (
    requestedProjectId?: string,
  ): Effect.fn.Return<ProjectId, BotCollabError> {
    if (requestedProjectId) {
      const candidate = ProjectId.make(requestedProjectId);
      const existing = yield* projects
        .getShell(candidate)
        .pipe(Effect.orElseSucceed(() => Option.none()));
      if (Option.isSome(existing)) {
        return existing.value.id;
      }
      return yield* makeBotCollabError(
        "project_not_found",
        `Project ${requestedProjectId} was not found.`,
      );
    }

    const activeShells = yield* projects.listShells().pipe(Effect.orElseSucceed(() => []));
    if (activeShells.length > 0) {
      if (Option.isSome(managedFoldersOption)) {
        for (const shell of activeShells) {
          const isScratch = yield* managedFoldersOption.value
            .isScratchProject(shell.id)
            .pipe(Effect.orElseSucceed(() => false));
          if (!isScratch) return shell.id;
        }
      }
      return activeShells[0]!.id;
    }

    if (Option.isSome(managedFoldersOption)) {
      const scratch = yield* managedFoldersOption.value.ensureScratchProject.pipe(
        Effect.mapError((error) =>
          makeBotCollabError(
            "project_unavailable",
            `Failed to initialize scratch project: ${error instanceof Error ? error.message : String(error)}`,
          ),
        ),
      );
      return scratch.projectId;
    }

    return yield* makeBotCollabError(
      "project_not_found",
      "No active project is available to create a Bot.",
    );
  });

  const listBotModelCandidates = Effect.fn("BotCollabService.listBotModelCandidates")(function* (
    projectId: ProjectId,
  ): Effect.fn.Return<BotModelCandidates> {
    const providers = yield* providersRegistry.getProviders;
    const capableIds = yield* providerAdapters.list().pipe(Effect.map((ids) => new Set(ids)));
    const available: Array<ServerProvider> = [];
    for (const entry of providers) {
      if (
        entry.enabled &&
        entry.installed &&
        entry.auth.status !== "unauthenticated" &&
        isProviderAvailable(entry) &&
        capableIds.has(entry.instanceId) &&
        entry.models.length > 0 &&
        (yield* adapterSupportsBotCoordinator(entry.instanceId))
      ) {
        available.push(entry);
      }
    }

    let preferred: ServerProvider | undefined;
    for (const candidate of available) {
      const enabledForProject = yield* threadManagement
        .isProviderInstanceEnabledForProject({
          projectId,
          instanceId: candidate.instanceId,
        })
        .pipe(Effect.orElseSucceed(() => false));
      if (enabledForProject) {
        preferred = candidate;
        break;
      }
    }
    const first = preferred ?? available[0];
    return {
      instanceIds: available.map((entry) => entry.instanceId),
      defaultSelection: first
        ? { instanceId: first.instanceId, model: first.models[0]!.slug }
        : null,
    };
  });

  const resolveBotModelSelection = Effect.fn("BotCollabService.resolveBotModelSelection")(
    function* (
      projectId: ProjectId,
      requested?: BotCreateInput["modelSelection"],
    ): Effect.fn.Return<ModelSelection, BotCollabError> {
      if (requested) {
        const providers = yield* providersRegistry.getProviders;
        const capableIds = yield* providerAdapters.list().pipe(Effect.map((ids) => new Set(ids)));
        const provider = providers.find((entry) => entry.instanceId === requested.instanceId);
        const coordinatorCapable = provider
          ? yield* adapterSupportsBotCoordinator(provider.instanceId)
          : false;
        if (
          !provider ||
          !provider.enabled ||
          !provider.installed ||
          provider.auth.status === "unauthenticated" ||
          !isProviderAvailable(provider) ||
          !capableIds.has(provider.instanceId) ||
          !coordinatorCapable
        ) {
          return yield* makeBotCollabError(
            "provider_unavailable",
            `Provider ${requested.instanceId} is not available.`,
          );
        }
        const parsedModel = yield* decodeTrimmedNonEmptyString(requested.model).pipe(
          Effect.mapError(() =>
            makeBotCollabError("invalid_request", "Model identifier cannot be empty."),
          ),
        );
        return {
          instanceId: provider.instanceId,
          model: parsedModel,
          ...(requested.options && requested.options.length > 0
            ? { options: requested.options }
            : {}),
        };
      }

      const { defaultSelection } = yield* listBotModelCandidates(projectId);
      if (defaultSelection) return defaultSelection;
      return yield* makeBotCollabError(
        "provider_unavailable",
        "No authenticated and enabled AI provider with models is available.",
      );
    },
  );

  const launchBotHomeThread = Effect.fn("BotCollabService.launchBotHomeThread")(function* (input: {
    readonly botId: string;
    readonly suffix: string;
    readonly name: string;
    readonly projectId: ProjectId;
    readonly modelSelection: ModelSelection;
    readonly runtimeMode: RuntimeMode;
  }): Effect.fn.Return<ThreadId, BotCollabError> {
    const title = yield* decodeTrimmedNonEmptyString(input.name.trim() || "Bot").pipe(
      Effect.mapError(() => makeBotCollabError("invalid_request", "Bot name cannot be empty.")),
    );
    const result = yield* threadLaunch
      .launch({
        commandId: CommandId.make(`bot:home:${input.botId}:${input.suffix}`),
        projectId: input.projectId,
        title,
        titleRenamed: true,
        modelSelection: input.modelSelection,
        runtimeMode: input.runtimeMode,
        interactionMode: "default",
        workspaceStrategy: { type: "root" },
        createdBy: "user",
        creationSource: "web",
      })
      .pipe(
        Effect.mapError((error) =>
          makeBotCollabError(
            "launch_failed",
            `Failed to create the Bot's conversation: ${error.message}`,
          ),
        ),
      );
    return result.threadId;
  });

  const listBotModelOptions: BotCollabService["Service"]["listBotModelOptions"] = Effect.fn(
    "BotCollabService.listBotModelOptions",
  )(function* (input) {
    const projectId = yield* resolveBotProjectId(input.projectId);
    return yield* listBotModelCandidates(projectId);
  });

  const createBot: BotCollabService["Service"]["createBot"] = Effect.fn(
    "BotCollabService.createBot",
  )(function* (input) {
    const name = input.name.trim();
    if (name.length === 0) {
      return yield* makeBotCollabError("invalid_request", "Bot name cannot be empty.");
    }
    if (name.length > BOT_NAME_MAX_LENGTH) {
      return yield* makeBotCollabError(
        "invalid_request",
        `Bot name cannot exceed ${BOT_NAME_MAX_LENGTH} characters.`,
      );
    }
    const description = input.description?.trim() ?? "";
    if (description.length > BOT_DESCRIPTION_MAX_LENGTH) {
      return yield* makeBotCollabError(
        "invalid_request",
        `Bot description cannot exceed ${BOT_DESCRIPTION_MAX_LENGTH} characters.`,
      );
    }
    const projectId = yield* resolveBotProjectId(input.projectId);
    const modelSelection = yield* resolveBotModelSelection(projectId, input.modelSelection);
    const botId = yield* newId("bot");
    const uuid = yield* random.uuidV4();
    const now = yield* nowIso;
    const homeThreadId = yield* launchBotHomeThread({
      botId,
      suffix: uuid.replaceAll("-", "").slice(0, 10),
      name,
      projectId,
      modelSelection,
      runtimeMode: BOT_RUNTIME_MODE,
    });
    const record: BotRecord = {
      id: botId,
      name,
      avatar: input.avatar ?? { color: "indigo" },
      description,
      instructions: input.instructions?.trim() ?? "",
      projectId,
      homeThreadId,
      homeDir: BotHome.botHomeDir(botPaths, botId),
      tidy: DEFAULT_BOT_TIDY,
      patrol: DEFAULT_BOT_PATROL,
      workerModelSelection: input.workerModelSelection ?? null,
      staleAfterDays: DEFAULT_BOT_STALE_AFTER_DAYS,
      staleItems: DEFAULT_BOT_STALE_ITEMS,
      overrides: input.workerModelSelection ? ["workerModelSelection"] : [],
      nextItemNumber: 1,
      // A Bot the lead made costs nothing until the owner switches it on.
      paused: input.createdByBotId !== undefined,
      role: "member",
      createdByBotId: input.createdByBotId ?? null,
      createdAt: now,
      updatedAt: now,
      deletedAt: null,
    };
    yield* Effect.tryPromise({
      try: () => BotHome.ensureBotHome(record.homeDir, { ...record, locale: input.locale }),
      catch: fileFailure("create"),
    });
    const created = yield* store.insertBot(record);
    yield* ensureDefaultRules(record, input.locale ?? "en").pipe(Effect.ignoreCause({ log: true }));
    yield* ensureAllBotsPinnedAtTop;
    const withTidy = yield* syncTidyTask(created).pipe(Effect.orElseSucceed(() => created));
    const withPatrol = yield* syncPatrolTask(withTidy).pipe(Effect.orElseSucceed(() => withTidy));
    yield* publishSnapshot;
    if (input.createdByBotId !== undefined) return withPatrol;
    // Mark greeting `creationSource: "server"` so Upkeep ignores synthetic prompts.
    yield* threadManagement
      .sendToThread({
        projectId,
        commandId: CommandId.make(`bot:hello:${botId}`),
        threadId: homeThreadId,
        messageId: MessageId.make(`bot-msg:hello:${uuid}`),
        text: BotHome.greetingPrompt(input.locale),
        attachments: [],
        mode: "queue",
        createdBy: "user",
        creationSource: "server",
      })
      .pipe(Effect.ignoreCause({ log: true }));
    return withPatrol;
  });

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

  /** Stops the patrol run a Bot has under way in its conversation, if any. */
  const stopPatrolInFlight = Effect.fn("BotCollabService.stopPatrolInFlight")(function* (
    bot: BotRecord,
    reason: string,
  ) {
    const underWay = yield* store.getLatestRunningPatrolTimeline(bot.id);
    if (underWay === null || underWay.anchorRunId === null) return;
    const shell = yield* threadManagement
      .getThreadShell(ThreadId.make(bot.homeThreadId))
      .pipe(Effect.orElseSucceed(() => null));
    if (shell?.activeRunId !== underWay.anchorRunId) return;
    yield* threadManagement
      .dispatch({
        type: "thread.stop",
        commandId: CommandId.make(`bot:stop-patrol:${bot.id}:${yield* random.uuidV4()}`),
        threadId: ThreadId.make(bot.homeThreadId),
        reason,
      })
      .pipe(Effect.ignoreCause({ log: true }));
  });

  const updateBot: BotCollabService["Service"]["updateBot"] = Effect.fn(
    "BotCollabService.updateBot",
  )(function* (input) {
    const existing = yield* store.getBot(input.botId);
    if (!existing) {
      return yield* makeBotCollabError("bot_not_found", `Bot ${input.botId} was not found.`);
    }
    if (
      input.expectedHomeThreadId !== undefined &&
      existing.homeThreadId !== input.expectedHomeThreadId
    ) {
      return yield* makeBotCollabError(
        "unauthorized",
        "The Bot conversation changed before the profile update could be applied.",
      );
    }
    const nextName = input.name !== undefined ? input.name.trim() : undefined;
    if (nextName !== undefined && nextName.length === 0) {
      return yield* makeBotCollabError("invalid_request", "Bot name cannot be empty.");
    }
    if (nextName !== undefined && nextName.length > BOT_NAME_MAX_LENGTH) {
      return yield* makeBotCollabError(
        "invalid_request",
        `Bot name cannot exceed ${BOT_NAME_MAX_LENGTH} characters.`,
      );
    }
    const nextDescription = input.description !== undefined ? input.description.trim() : undefined;
    if (nextDescription !== undefined && nextDescription.length > BOT_DESCRIPTION_MAX_LENGTH) {
      return yield* makeBotCollabError(
        "invalid_request",
        `Bot description cannot exceed ${BOT_DESCRIPTION_MAX_LENGTH} characters.`,
      );
    }
    const nextAvatar: BotAvatarSpec | undefined =
      input.avatarPatch !== undefined
        ? {
            color: input.avatarPatch.color ?? existing.avatar.color,
            ...(input.avatarPatch.image === null
              ? {}
              : input.avatarPatch.image !== undefined
                ? { image: input.avatarPatch.image }
                : existing.avatar.image !== undefined
                  ? { image: existing.avatar.image }
                  : {}),
          }
        : input.avatar;
    let nextProjectId: ProjectId | undefined;
    if (input.projectId !== undefined && input.projectId !== existing.projectId) {
      const target = yield* resolveBotProjectId(input.projectId);
      const targetProject = yield* projects
        .getById(target)
        .pipe(Effect.orElseSucceed(() => Option.none()));
      const root = Option.isSome(targetProject) ? targetProject.value.workspaceRoot : null;
      if (root === null || !(yield* fs.exists(root).pipe(Effect.orElseSucceed(() => false)))) {
        return yield* makeBotCollabError(
          "invalid_request",
          `The folder ${root ?? input.projectId} does not exist.`,
        );
      }
      yield* threadManagement
        .dispatch({
          type: "thread.project.adopt-folder",
          commandId: CommandId.make(`bot:move:${existing.id}:${yield* random.uuidV4()}`),
          threadId: ThreadId.make(existing.homeThreadId),
          projectId: target,
          relocate: true,
        })
        .pipe(
          Effect.mapError((error) =>
            makeBotCollabError(
              "invalid_request",
              `Could not move the Bot's conversation: ${error.message}`,
            ),
          ),
        );
      yield* scheduledTasks
        .moveThreadTasks({ threadIds: [ThreadId.make(existing.homeThreadId)], projectId: target })
        .pipe(Effect.ignoreCause({ log: true }));
      nextProjectId = target;
    }
    const now = yield* nowIso;
    const settings = planBotSettingsWrite(existing, input);
    // Editing the schedule or switching the Bot back on starts patrols again.
    const resumesPatrol =
      existing.patrol.parked && (input.patrol !== undefined || input.paused === false);
    const stored = yield* store.updateBot({
      botId: input.botId,
      name: nextName,
      avatar: nextAvatar,
      description: nextDescription,
      instructions: input.instructions?.trim(),
      projectId: nextProjectId,
      paused: input.paused,
      role: input.role,
      ...settings,
      patrolPatch: { ...settings.patrolPatch, ...(resumesPatrol ? { parked: false } : {}) },
      updatedAt: now,
    });
    if (!stored) {
      return yield* makeBotCollabError("bot_not_found", `Bot ${input.botId} was not found.`);
    }
    let updated = stored;
    const tidySync = yield* Effect.result(syncTidyTask(updated));
    if (Result.isSuccess(tidySync)) {
      updated = tidySync.success;
    }
    const patrolSync = yield* Effect.result(syncPatrolTask(updated));
    if (Result.isSuccess(patrolSync)) {
      updated = patrolSync.success;
    }
    if (nextName && nextName !== existing.name) {
      // A quiet line: the owner sees the status row and the Bot reads it next turn, with no wake.
      yield* recordQuiet({
        threadId: updated.homeThreadId,
        dedupeKey: `renamed:${updated.id}:${now}`,
        line: `Your name was changed from "${existing.name}" to "${nextName}" at ${now}. Use the new name from now on.`,
        notice: {
          kind: "renamed",
          title: "Renamed",
          detail: existing.name,
          secondaryDetail: nextName,
          status: "info",
        },
      }).pipe(Effect.ignoreCause({ log: true }));
      const cmdUuid = yield* random.uuidV4();
      const title = yield* decodeTrimmedNonEmptyString(nextName).pipe(
        Effect.mapError(() => makeBotCollabError("invalid_request", "Bot name cannot be empty.")),
      );
      yield* threadManagement
        .dispatch({
          type: "thread.metadata.update",
          commandId: CommandId.make(`bot:rename:${updated.id}:${cmdUuid}`),
          threadId: ThreadId.make(updated.homeThreadId),
          title,
        })
        .pipe(Effect.ignoreCause({ log: true }));
    }
    if (!existing.paused && input.paused === true) {
      yield* stopPatrolInFlight(updated, "The Bot was switched off.");
      yield* closePeerRequestsWhere(
        (request) => request.toBotId === updated.id,
        `${updated.name} was switched off.`,
      );
      yield* triggerPendingPostMerges().pipe(Effect.ignoreCause({ log: true }));
    }
    if (existing.paused && input.paused === false) {
      const run = yield* store.getActiveRunByCoordinator(updated.homeThreadId);
      if (run) yield* scheduleReadyTasks(run.id).pipe(Effect.ignoreCause({ log: true }));
    }
    yield* store.bumpSnapshot;
    yield* publishSnapshot;
    if (Result.isFailure(tidySync)) {
      return yield* tidySync.failure;
    }
    if (Result.isFailure(patrolSync)) {
      return yield* patrolSync.failure;
    }
    return updated;
  });

  const reorderBots: BotCollabService["Service"]["reorderBots"] = Effect.fn(
    "BotCollabService.reorderBots",
  )(function* (input) {
    if (input.botIds.length > 500) {
      return yield* makeBotCollabError("invalid_request", "Too many bots to reorder.");
    }
    const botIds = yield* store.reorderBots(input.botIds);
    yield* publishSnapshot;
    return { botIds };
  });

  const updateSelfProfile: BotCollabService["Service"]["updateSelfProfile"] = Effect.fn(
    "BotCollabService.updateSelfProfile",
  )(function* (input) {
    // Only a Bot's own home thread may edit its own profile; workers, subagents, and peers cannot.
    const callerBot = yield* store.getBotByHomeThread(input.callerThreadId);
    if (!callerBot || callerBot.deletedAt !== null) {
      return yield* makeBotCollabError(
        "unauthorized",
        "Only a Bot conversation may update its own profile.",
      );
    }
    if (input.avatarUrl !== undefined && input.clearAvatarImage === true) {
      return yield* makeBotCollabError(
        "invalid_request",
        "Cannot provide both `avatarUrl` and `clearAvatarImage: true`.",
      );
    }
    const hasUpdate =
      input.name !== undefined ||
      input.description !== undefined ||
      input.avatarColor !== undefined ||
      input.avatarUrl !== undefined ||
      input.clearAvatarImage === true;
    if (!hasUpdate) {
      return yield* makeBotCollabError(
        "invalid_request",
        "Provide at least one profile field to update (`name`, `description`, `avatarColor`, `avatarUrl`, or `clearAvatarImage`).",
      );
    }
    if (input.name !== undefined) {
      const trimmedName = input.name.trim();
      if (trimmedName.length === 0) {
        return yield* makeBotCollabError("invalid_request", "Bot name cannot be empty.");
      }
      if (trimmedName.length > BOT_NAME_MAX_LENGTH) {
        return yield* makeBotCollabError(
          "invalid_request",
          `Bot name cannot exceed ${BOT_NAME_MAX_LENGTH} characters.`,
        );
      }
    }
    if (
      input.description !== undefined &&
      input.description.trim().length > BOT_DESCRIPTION_MAX_LENGTH
    ) {
      return yield* makeBotCollabError(
        "invalid_request",
        `Bot description cannot exceed ${BOT_DESCRIPTION_MAX_LENGTH} characters.`,
      );
    }
    let downloadedImage: string | undefined;
    if (input.avatarUrl !== undefined) {
      const trimmedUrl = input.avatarUrl.trim();
      if (trimmedUrl.length === 0) {
        return yield* makeBotCollabError("invalid_request", "`avatarUrl` cannot be empty.");
      }
      const platform = yield* HostProcess.Platform;
      downloadedImage = yield* Effect.tryPromise({
        try: () => downloadAvatarImage(trimmedUrl, { platform }),
        catch: (error) =>
          BotAvatarImage.isAvatarImageError(error)
            ? makeBotCollabError(error.code, error.message)
            : makeBotCollabError(
                "orchestration_error",
                `Failed to update avatar from URL: ${error instanceof Error ? error.message : String(error)}`,
              ),
      });
    }
    // Re-verify the caller still owns the Bot's current home thread after async image download,
    // and patch only the changed fields onto the latest stored record.
    const latestBot = yield* store.getBotByHomeThread(input.callerThreadId);
    if (!latestBot || latestBot.id !== callerBot.id || latestBot.deletedAt !== null) {
      return yield* makeBotCollabError(
        "unauthorized",
        "The Bot conversation changed before the profile update could be applied.",
      );
    }
    const avatarPatch =
      input.avatarColor !== undefined ||
      downloadedImage !== undefined ||
      input.clearAvatarImage === true
        ? {
            ...(input.avatarColor !== undefined ? { color: input.avatarColor } : {}),
            ...(input.clearAvatarImage === true
              ? { image: null }
              : downloadedImage !== undefined
                ? { image: downloadedImage }
                : {}),
          }
        : undefined;
    const updated = yield* updateBot({
      botId: latestBot.id,
      expectedHomeThreadId: input.callerThreadId,
      ...(input.name !== undefined ? { name: input.name } : {}),
      ...(input.description !== undefined ? { description: input.description } : {}),
      ...(avatarPatch !== undefined ? { avatarPatch } : {}),
    });
    return {
      botId: updated.id,
      name: updated.name,
      description: updated.description,
      avatarColor: updated.avatar.color,
      hasCustomAvatarImage: Boolean(updated.avatar.image),
    };
  });

  const deleteBot: BotCollabService["Service"]["deleteBot"] = Effect.fn(
    "BotCollabService.deleteBot",
  )(function* (input) {
    const existing = yield* store.getBot(input.botId);
    if (!existing) {
      return yield* makeBotCollabError("bot_not_found", `Bot ${input.botId} was not found.`);
    }
    if (yield* hasUnfinishedWork(existing.homeThreadId)) {
      return yield* makeBotCollabError(
        "bot_busy",
        "This Bot still has unfinished worker tasks. Wait for them or cancel them first.",
      );
    }
    const now = yield* nowIso;
    deletedBotIds.add(existing.id);
    // A kept conversation must not go on patrolling for a Bot that no longer exists.
    yield* stopPatrolInFlight(existing, "The Bot was deleted.");
    yield* closePeerRequestsWhere(
      (request) => request.toBotId === existing.id || request.fromBotId === existing.id,
      `${existing.name} was deleted.`,
    );
    const deleted = yield* store.softDeleteBot(existing.id, now);
    if (deleted) {
      // Stop any in-flight upkeep thread before deleting its scheduled task.
      for (const [threadId, pending] of pendingUpkeepByThreadId.entries()) {
        if (pending.botId === existing.id) {
          pendingUpkeepByThreadId.delete(threadId);
          yield* threadManagement
            .dispatch({
              type: "thread.stop",
              commandId: CommandId.make(
                `bot:delete-stop-upkeep:${existing.id}:${yield* random.uuidV4()}`,
              ),
              threadId: ThreadId.make(threadId),
              reason: "Bot deleted while memory upkeep was running.",
            })
            .pipe(Effect.ignoreCause({ log: true }));
        }
      }
      const listed = yield* scheduledTasks.list().pipe(Effect.orElseSucceed(() => ({ tasks: [] })));
      for (const st of listed.tasks) {
        if (
          st.id === tidyTaskId(existing.id) ||
          st.id === existing.tidy.taskId ||
          st.id === patrolTaskId(existing.id) ||
          st.id === existing.patrol.taskId
        ) {
          if (st.threadId && st.threadId !== existing.homeThreadId) {
            yield* threadManagement
              .dispatch({
                type: "thread.stop",
                commandId: CommandId.make(
                  `bot:delete-stop-task:${existing.id}:${yield* random.uuidV4()}`,
                ),
                threadId: st.threadId,
                reason: "Bot deleted.",
              })
              .pipe(Effect.ignoreCause({ log: true }));
          }
          yield* scheduledTasks
            .delete({ id: st.id }, { allowBotOwned: true })
            .pipe(Effect.ignoreCause({ log: true }));
        }
      }
    }
    if (deleted && input.deleteHomeThread !== false) {
      const cmdUuid = yield* random.uuidV4();
      yield* threadManagement
        .dispatch({
          type: "thread.delete",
          commandId: CommandId.make(`bot:delete:${existing.id}:${cmdUuid}`),
          threadId: ThreadId.make(existing.homeThreadId),
        })
        .pipe(Effect.ignoreCause({ log: true }));
    }
    yield* publishSnapshot;
    return { deleted };
  });

  const requireBot = Effect.fn("BotCollabService.requireBot")(function* (botId: string) {
    const bot = yield* store.getBot(botId);
    if (!bot) return yield* makeBotCollabError("bot_not_found", `Bot ${botId} was not found.`);
    return bot;
  });

  const readBotFiles: BotCollabService["Service"]["readBotFiles"] = Effect.fn(
    "BotCollabService.readBotFiles",
  )(function* (botId) {
    const bot = yield* ensureHome(yield* requireBot(botId));
    yield* normalizeStoredMemory(bot, yield* ensureMemorySeeded(bot));
    if (memoryMirrorStale.has(bot.id)) yield* publishMemoryLines(bot);
    return yield* Effect.tryPromise({
      try: () => BotHome.readBotFiles(bot.homeDir),
      catch: fileFailure("read"),
    });
  });

  const writeBotFiles: BotCollabService["Service"]["writeBotFiles"] = Effect.fn(
    "BotCollabService.writeBotFiles",
  )(function* (input) {
    const bot = yield* ensureHome(yield* requireBot(input.botId));
    if (
      (input.soul?.length ?? 0) > BotHome.BOT_FILE_MAX_CHARS ||
      (input.memory?.length ?? 0) > BotHome.BOT_FILE_MAX_CHARS
    ) {
      return yield* makeBotCollabError("invalid_request", "That file is too long to save.");
    }
    if (input.memory !== undefined) {
      if (yield* Effect.promise(() => BotVault.containsAnySecret(input.memory!))) {
        return yield* makeBotCollabError(
          "secret_rejected",
          "Memory cannot store passwords, keys, or tokens. Put them in the vault instead.",
        );
      }
    }
    const changedFile = yield* Effect.tryPromise({
      try: () =>
        BotHome.writeBotFiles(bot.homeDir, {
          soul: input.soul,
          memory: input.memory,
          soulChangedAt: input.soulChangedAt,
          memoryChangedAt: input.memoryChangedAt,
        }),
      catch: fileFailure("save"),
    });
    if (changedFile !== null) {
      return yield* makeBotCollabError(
        "bot_files_changed",
        `${changedFile} changed while you were editing it. Reopen the settings to see the new text, then edit again.`,
      );
    }
    return yield* Effect.tryPromise({
      try: () => BotHome.readBotFiles(bot.homeDir),
      catch: fileFailure("read"),
    });
  });

  const tidyNow: BotCollabService["Service"]["tidyNow"] = Effect.fn("BotCollabService.tidyNow")(
    function* (botId) {
      const requested = yield* requireBot(botId);
      if (requested.deletedAt !== null || requested.paused) {
        return yield* makeBotCollabError(
          "bot_paused",
          "This Bot is switched off. Enable it before tidying its memory.",
        );
      }
      const bot = yield* syncTidyTask(yield* ensureHome(requested));
      const targetId = tidyTaskId(bot.id);
      const started = yield* scheduledTasks
        .runNow({ id: targetId })
        .pipe(
          Effect.mapError((error) =>
            makeBotCollabError("tidy_failed", `Memory upkeep did not start: ${error.message}`),
          ),
        );
      if (started.dispatchFailed === true) {
        return yield* makeBotCollabError(
          "tidy_failed",
          "Memory upkeep did not start. Check the upkeep model is available.",
        );
      }
      return bot;
    },
  );

  const patrolNow: BotCollabService["Service"]["patrolNow"] = Effect.fn(
    "BotCollabService.patrolNow",
  )(function* (botId) {
    const requested = yield* requireBot(botId);
    if (requested.deletedAt !== null || requested.paused) {
      return yield* makeBotCollabError(
        "bot_paused",
        "This Bot is switched off. Switch it on before starting a patrol.",
      );
    }
    const bot = yield* syncPatrolTask(yield* ensureHome(requested));
    const started = yield* scheduledTasks
      .runNow({ id: patrolTaskId(bot.id) })
      .pipe(
        Effect.mapError((error) =>
          makeBotCollabError("patrol_failed", `Patrol did not start: ${error.message}`),
        ),
      );
    if (started.dispatchFailed === true) {
      return yield* makeBotCollabError(
        "patrol_failed",
        "Patrol did not start. Check the conversation model is available.",
      );
    }
    return bot;
  });

  const patrolReport: BotCollabService["Service"]["patrolReport"] = Effect.fn(
    "BotCollabService.patrolReport",
  )(function* (input) {
    const homeBot = yield* store.getBotByHomeThread(input.callerThreadId);
    // A patrol worker reports on behalf of the Bot whose patrol it runs.
    const workerTask = homeBot ? null : yield* store.getTaskByWorkerThread(input.callerThreadId);
    const workerRun =
      workerTask && isPatrolWorkerTask(workerTask) ? yield* store.getRun(workerTask.runId) : null;
    const bot =
      homeBot ??
      (workerRun ? yield* store.getBotByHomeThread(workerRun.coordinatorThreadId) : null);
    if (!bot || bot.deletedAt !== null) {
      return yield* makeBotCollabError(
        "unauthorized",
        "Only a Bot thread or its patrol worker may report patrol counts.",
      );
    }
    const lookedAt = Math.max(0, Math.round(input.lookedAt));
    const found = Math.max(0, Math.round(input.found));
    const summary = input.summary?.trim() || null;
    const timelineId = yield* recordPatrolOutcome({ bot, lookedAt, found, summary });
    return { ok: true, timelineId };
  });

  /** A task id on an Item must be a worker of this Bot's own run. A missing task fails the same way. */
  const ownedWorkerTask = Effect.fn("BotCollabService.ownedWorkerTask")(function* (
    bot: BotRecord,
    workerTaskId: string,
  ) {
    const task = yield* store.getTask(workerTaskId);
    const run = task ? yield* store.getRun(task.runId) : null;
    if (!task || run?.coordinatorThreadId !== bot.homeThreadId) {
      return yield* makeBotCollabError(
        "invalid_request",
        `Worker task ${workerTaskId} is not one of your workers.`,
      );
    }
    return task;
  });

  const itemAction: BotCollabService["Service"]["itemAction"] = Effect.fn(
    "BotCollabService.itemAction",
  )(function* (input) {
    const bot = yield* store.getBotByHomeThread(input.callerThreadId);
    if (!bot || bot.deletedAt !== null) {
      return yield* makeBotCollabError("unauthorized", "Only a Bot conversation owns Items.");
    }
    const now = yield* nowIso;
    if (input.action === "list") {
      return { items: yield* store.listItemsByBot(bot.id) };
    }
    if (input.action === "open") {
      const title = input.title?.trim();
      if (!title) {
        return yield* makeBotCollabError("invalid_request", "`title` is required to open an Item.");
      }
      if (input.state !== undefined && input.state !== "in_progress" && input.state !== "waiting") {
        return yield* makeBotCollabError(
          "invalid_request",
          "A new Item starts as `in_progress` or `waiting`.",
        );
      }
      if (input.state === "waiting" && !input.waitingReason?.trim()) {
        return yield* makeBotCollabError(
          "invalid_request",
          "A waiting Item needs `waitingReason`: say what it is waiting for.",
        );
      }
      if (input.workerTaskId !== undefined) {
        yield* ownedWorkerTask(bot, input.workerTaskId);
      }
      const runningPatrol = yield* store.getLatestRunningPatrolTimeline(bot.id);
      const origin: BotItemOrigin = input.origin ?? (runningPatrol ? "patrol" : "owner");
      const created = yield* store.openItem({
        id: yield* newId("botitem"),
        botId: bot.id,
        title,
        origin,
        originDetail: input.originDetail?.trim() ?? null,
        sourceBotId: null,
        assigneeType: input.assigneeType ?? (input.workerTaskId ? "worker" : "bot"),
        assigneeLabel: input.assigneeLabel?.trim() ?? null,
        workerTaskId: input.workerTaskId ?? null,
        state: input.state ?? "in_progress",
        waitingReason: input.waitingReason?.trim() ?? null,
        now,
      });
      if (!created) {
        return yield* makeBotCollabError("orchestration_error", "Could not open Item.");
      }
      yield* linkItemToActiveRun(bot.id, created.id);
      yield* publishSnapshot;
      return { item: created };
    }

    if (!input.itemId) {
      return yield* makeBotCollabError("invalid_request", "`itemId` is required.");
    }
    const existing = yield* store.getItem(input.itemId);
    if (!existing || existing.botId !== bot.id) {
      return yield* makeBotCollabError("item_not_found", `Item ${input.itemId} was not found.`);
    }
    let nextState = input.state;
    let waitingReason = input.waitingReason?.trim() || undefined;
    if (input.action === "wait") {
      nextState = "waiting";
      waitingReason ??= input.note?.trim() || undefined;
    } else if (input.action === "close") {
      nextState = input.state === "dropped" ? "dropped" : "done";
    }
    // Only the server decides an Item went stale, from how long it has sat untouched.
    if (nextState === "stale" && existing.state !== "stale") {
      return yield* makeBotCollabError(
        "invalid_request",
        "An Item cannot be marked stale by hand. Work it, wait on it with a reason, or close it.",
      );
    }
    if (nextState === "waiting" && !waitingReason && !existing.waitingReason) {
      return yield* makeBotCollabError(
        "invalid_request",
        "A waiting Item needs `waitingReason`: say what it is waiting for.",
      );
    }
    const linkedTask =
      input.workerTaskId === undefined ? null : yield* ownedWorkerTask(bot, input.workerTaskId);
    const redact =
      input.board !== undefined
        ? yield* Effect.promise(() => BotVault.secretRedactor())
        : (s: string) => s;
    const boardRes = yield* resolveOptionalBoard(`item:${existing.id}`, input.board, redact);
    const nextBoard = boardRes.provided
      ? boardRes.board
      : nextState === "done" && existing.state !== "done" && !existing.board
        ? yield* latestItemBoard(existing)
        : undefined;
    const updated = yield* store.updateItem({
      itemId: existing.id,
      title: input.title?.trim(),
      assigneeType: input.assigneeType ?? (linkedTask ? "worker" : undefined),
      assigneeLabel:
        input.assigneeLabel !== undefined
          ? input.assigneeLabel.trim() || null
          : linkedTask && existing.assigneeLabel === null
            ? linkedTask.title
            : undefined,
      workerTaskId: input.workerTaskId,
      state: nextState,
      waitingReason:
        waitingReason !== undefined
          ? waitingReason
          : nextState === "in_progress"
            ? null
            : undefined,
      closeNote: input.note?.trim() ?? undefined,
      ...(nextState === "done" && existing.state !== "done"
        ? { conclusion: yield* latestItemConclusion(existing) }
        : {}),
      ...(nextBoard !== undefined ? { board: nextBoard } : {}),
      bumpMovedAt: true,
      now,
    });
    if (!updated) {
      return yield* makeBotCollabError("item_not_found", `Item ${input.itemId} was not found.`);
    }
    yield* linkItemToActiveRun(bot.id, updated.id);
    yield* publishSnapshot;
    const closedNow =
      (updated.state === "done" || updated.state === "dropped") &&
      existing.state !== "done" &&
      existing.state !== "dropped";
    if (closedNow) {
      yield* reportHandoverClosed(updated);
      yield* maybeRunPendingWrapUp(bot.id);
    }
    return { item: updated };
  });

  const continueStaleItem: BotCollabService["Service"]["continueStaleItem"] = Effect.fn(
    "BotCollabService.continueStaleItem",
  )(function* (input) {
    const item = yield* store.getItem(input.itemId);
    if (!item) {
      return yield* makeBotCollabError("item_not_found", `Item ${input.itemId} was not found.`);
    }
    const bot = yield* requireBot(item.botId);
    if (bot.paused) {
      return yield* makeBotCollabError(
        "bot_paused",
        "This Bot is switched off. Switch it on before resuming this item.",
      );
    }
    if (item.state !== "stale" && item.state !== "waiting") {
      return yield* makeBotCollabError(
        "invalid_request",
        `Item #${item.number} is no longer waiting or stale, so there is nothing to continue.`,
      );
    }
    const now = yield* nowIso;
    const uuid = yield* random.uuidV4();
    const note = input.note?.trim();
    const promptText = note
      ? `[Reply to Item #${item.number}] Owner replied to "#${item.number} ${item.title}": ${note}`
      : `[Continue Item #${item.number}] Please pick up "#${item.number} ${item.title}" again: finish it, update its waiting status with a reason, or close it if already handled.`;
    // The item moves back only once the Bot has been told, so it never says "in progress" untruly.
    yield* threadManagement
      .sendToThread({
        projectId: ProjectId.make(bot.projectId),
        commandId: CommandId.make(`bot:continue-item:${item.id}:${uuid}`),
        threadId: ThreadId.make(bot.homeThreadId),
        messageId: MessageId.make(`bot-msg:continue-item:${item.id}:${uuid}`),
        text: promptText,
        attachments: [],
        mode: "queue",
        createdBy: "user",
        creationSource: "server",
      })
      .pipe(
        Effect.retry({ times: 2 }),
        Effect.mapError(() =>
          makeBotCollabError(
            "orchestration_error",
            `${bot.name} could not be reached, so the item stays where it is. Try again.`,
          ),
        ),
      );
    const updated = yield* store.updateItem({
      itemId: item.id,
      state: "in_progress",
      waitingReason: null,
      bumpMovedAt: true,
      now,
    });
    yield* publishSnapshot;
    return updated ?? item;
  });

  const dropItem: BotCollabService["Service"]["dropItem"] = Effect.fn("BotCollabService.dropItem")(
    function* (input) {
      const item = yield* store.getItem(input.itemId);
      if (!item) {
        return yield* makeBotCollabError("item_not_found", `Item ${input.itemId} was not found.`);
      }
      const now = yield* nowIso;
      const updated = yield* store.updateItem({
        itemId: item.id,
        state: "dropped",
        closeNote: input.note?.trim() ?? null,
        bumpMovedAt: true,
        now,
      });
      yield* publishSnapshot;
      if (updated && item.state !== "done" && item.state !== "dropped") {
        yield* reportHandoverClosed(updated);
      }
      return updated ?? item;
    },
  );

  const markItemSeen: BotCollabService["Service"]["markItemSeen"] = Effect.fn(
    "BotCollabService.markItemSeen",
  )(function* (input) {
    const marked = yield* store.markItemSeen({ itemId: input.itemId, now: yield* nowIso });
    if (marked) yield* publishSnapshot;
  });

  /** Two lines say the same thing when one holds nearly all of the other's words. */
  const memoryTextsOverlap = (left: string, right: string) => {
    const grams = (value: string) => {
      const chars = value.toLowerCase().replace(/[\s\p{P}\p{S}]/gu, "");
      const out = new Set<string>();
      for (let i = 0; i < chars.length - 1; i++) out.add(chars.slice(i, i + 2));
      return out;
    };
    const a = grams(left);
    const b = grams(right);
    if (a.size === 0 || b.size === 0) return false;
    let shared = 0;
    for (const gram of a) if (b.has(gram)) shared += 1;
    const cover = shared / Math.min(a.size, b.size);
    return cover >= 0.8 && shared >= 4;
  };

  const memoryMirrorLocks = new Map<string, Semaphore.Semaphore>();
  const memoryEditLocks = new Map<string, Semaphore.Semaphore>();
  // Bots whose files are behind the saved record because the last write failed.
  const memoryMirrorStale = new Set<string>();

  /**
   * Brings MEMORY.md and memory/ in line with the saved record. The record is the authority; the
   * files are a mirror. Writes take turns per Bot and each one re-reads the record just before it
   * writes, so a slow older write can never land after a newer one. Lines the owner added by
   * editing a file are kept in the record first.
   */
  const publishMemoryLines = (bot: { readonly id: string; readonly homeDir: string }) =>
    bot.homeDir === ""
      ? Effect.void
      : withKeyedLock(
          memoryMirrorLocks,
          bot.id,
          Effect.gen(function* () {
            let lines = yield* store.listMemoryLines(bot.id);
            const now = yield* nowIso;
            const edits = yield* Effect.tryPromise({
              try: () => BotHome.collectOwnerMemoryEdits(bot.homeDir, lines, now),
              catch: fileFailure("save"),
            });
            if (edits.editedFiles.length > 0) {
              const additions: Array<import("./types.ts").BotMemoryChangeItem> = [];
              const savedSecrets = yield* Effect.promise(() => BotVault.listSavedSecretValues());
              for (const entry of edits.additions) {
                if (
                  BotVault.looksLikeSecretText(entry.text) ||
                  savedSecrets.some((secret) => entry.text.includes(secret)) ||
                  lines.some(
                    (line) => line.kind !== "archived" && memoryTextsOverlap(line.text, entry.text),
                  )
                ) {
                  continue;
                }
                additions.push({
                  op: "add",
                  lineId: yield* newId("botmem"),
                  text: entry.text,
                  topic: entry.topic,
                  date: entry.date,
                  reason: entry.topicTitle,
                });
              }
              if (additions.length > 0) {
                yield* store.applyMemoryChanges({
                  batch: {
                    id: yield* newId("botbatch"),
                    botId: bot.id,
                    source: "manual",
                    summary: `Kept ${additions.length} ${additions.length === 1 ? "line" : "lines"} added in ${edits.editedFiles.join(", ")}`,
                    threadId: null,
                    runId: null,
                    messageId: null,
                    changes: additions,
                    revertsBatchId: null,
                    createdAt: now,
                  },
                  now,
                });
                lines = yield* store.listMemoryLines(bot.id);
              }
              yield* Effect.promise(() =>
                BotHome.appendUpkeepLog(
                  bot.homeDir,
                  `${now} memory files edited by hand (${edits.editedFiles.join(", ")}): ${additions.length} new lines kept in the saved record, the rest rewritten from it; the edited copies are in memory-owner-edits/`,
                ),
              ).pipe(Effect.ignoreCause({ log: true }));
            }
            yield* Effect.tryPromise({
              try: () => BotHome.syncMemoryFilesFromLines(bot.homeDir, lines),
              catch: fileFailure("save"),
            });
          }),
        ).pipe(
          Effect.retry({ times: 1 }),
          Effect.tap(() => Effect.sync(() => memoryMirrorStale.delete(bot.id))),
          Effect.tapCause(() => Effect.sync(() => memoryMirrorStale.add(bot.id))),
          Effect.ignoreCause({ log: true }),
        );

  /** Whether the turn running now was started by its owner typing, not by a worker, a peer, a schedule or T3. */
  const ownerStartedLatestTurn = Effect.fn("BotCollabService.ownerStartedLatestTurn")(function* (
    homeThreadId: string,
  ) {
    const threadId = ThreadId.make(homeThreadId);
    const shell = yield* threadManagement
      .getThreadShell(threadId)
      .pipe(Effect.orElseSucceed(() => null));
    if (shell?.activeRunId == null) return false;
    const turn = yield* threadManagement
      .getThreadRecords(threadId, ["messages"], {
        messageRunIds: [RunId.make(shell.activeRunId)],
        messageRoles: ["user"],
      })
      .pipe(Effect.orElseSucceed(() => null));
    return ownerStartedTurn(turn?.messages ?? []);
  });

  const memoryAddFromBot: BotCollabService["Service"]["memoryAddFromBot"] = Effect.fn(
    "BotCollabService.memoryAddFromBot",
  )(function* (input) {
    const bot = yield* store.getBotByHomeThread(input.callerThreadId);
    if (!bot || bot.deletedAt !== null) {
      return yield* makeBotCollabError("unauthorized", "Only a Bot may record its own memory.");
    }
    // Text from a worker, a page, a peer or a schedule must not write the Bot's rules, so who
    // started the turn decides, not what the text says.
    const ownerTurn = yield* ownerStartedLatestTurn(bot.homeThreadId);
    const action = input.action ?? "add";
    if (action !== "add") {
      if (!ownerTurn) {
        return yield* makeBotCollabError(
          "invalid_request",
          "Nothing changed: a saved memory line is edited or forgotten only in a turn your owner started.",
        );
      }
      const line = input.lineId ? yield* store.getMemoryLine(bot.id, input.lineId) : null;
      if (!line || line.botId !== bot.id || line.kind === "archived") {
        return yield* makeBotCollabError(
          "invalid_request",
          "lineId is not one of your saved memory lines. Each line's id is in brackets at its end.",
        );
      }
      const changed =
        action === "forget"
          ? yield* forgetMemoryLine({ botId: bot.id, lineId: line.id, fromChat: true })
          : yield* editMemoryLine({
              botId: bot.id,
              lineId: line.id,
              text: input.text ?? "",
              fromChat: true,
            });
      return {
        lineId: line.id,
        batchId: changed.batch.id,
        kind: action === "forget" ? ("forgotten" as const) : line.kind,
      };
    }
    const text = BotHome.stripMemoryDatePrefix(input.text ?? "");
    if (!text) {
      return yield* makeBotCollabError("invalid_request", "Memory line text cannot be empty.");
    }
    if (yield* Effect.promise(() => BotVault.containsAnySecret(text))) {
      return yield* makeBotCollabError(
        "secret_rejected",
        "Secrets, keys, or tokens must NEVER be stored in memory. Use the vault instead.",
      );
    }
    const role = input.kind === "rule" ? "rule" : "note";
    const ensured = yield* ensureHome(bot);
    const suggested = !ownerTurn;
    const outcome = yield* withKeyedLock(
      memoryEditLocks,
      bot.id,
      Effect.gen(function* () {
        const existing = yield* normalizeStoredMemory(ensured, yield* ensureMemorySeeded(ensured));
        const active = existing.filter((line) => line.kind !== "archived");
        const overlap = active.find((line) => memoryTextsOverlap(line.text, text));
        if (overlap && suggested) {
          return yield* makeBotCollabError(
            "invalid_request",
            "Nothing saved or changed: this turn was not started by your owner, so an existing memory line is not edited.",
          );
        }
        if (overlap) {
          const now = yield* nowIso;
          const batchId = yield* newId("botbatch");
          const topicSlug = input.topic ? BotHome.slugifyTopic(input.topic) : overlap.topic;
          const kind: BotMemoryKind = topicSlug ? "topic" : "always";
          const applied = yield* store.applyMemoryChanges({
            batch: {
              id: batchId,
              botId: bot.id,
              source: "chat",
              summary: `Merged: ${text.slice(0, 60)}`,
              threadId: bot.homeThreadId,
              runId: null,
              messageId: null,
              changes: [
                {
                  op: "merge",
                  lineId: overlap.id,
                  text,
                  previousText: overlap.text,
                  topic: topicSlug,
                  previousTopic: overlap.topic,
                  date: role === "rule" ? null : overlap.date,
                  reason: input.topicTitle?.trim() || topicSlug || undefined,
                },
              ],
              revertsBatchId: null,
              createdAt: now,
            },
            now,
          });
          return {
            changed: true as const,
            result: {
              lineId: overlap.id,
              batchId: applied.batch.id,
              kind,
            },
          };
        }
        if (suggested) {
          const pendingSuggestion = existing.find(
            (line) =>
              line.kind === "archived" &&
              line.archiveReason === BotCollabStore.MEMORY_SUGGESTED_REASON &&
              line.batchId !== null &&
              memoryTextsOverlap(line.text, text),
          );
          if (pendingSuggestion && pendingSuggestion.batchId !== null) {
            return {
              changed: false as const,
              result: {
                lineId: pendingSuggestion.id,
                batchId: pendingSuggestion.batchId,
                kind: "suggested" as const,
                note: "Already offered to your owner and still waiting for their answer; nothing new saved. Do not say it was remembered.",
              },
            };
          }
        }
        const homeShell = yield* threadManagement
          .getThreadShell(ThreadId.make(bot.homeThreadId))
          .pipe(Effect.orElseSucceed(() => null));
        const now = yield* nowIso;
        const today = yield* todayYmd;
        const lineId = yield* newId("botmem");
        const batchId = yield* newId("botbatch");
        const topicSlug = input.topic ? BotHome.slugifyTopic(input.topic) : null;
        const kind: BotMemoryKind = topicSlug ? "topic" : "always";
        const applied = yield* store.applyMemoryChanges({
          batch: {
            id: batchId,
            botId: bot.id,
            source: "chat",
            summary: `${suggested ? "Suggested" : "Remembered"}: ${text.slice(0, 60)}`,
            threadId: bot.homeThreadId,
            runId: homeShell?.activeRunId ?? null,
            messageId: null,
            changes: [
              {
                op: "add",
                lineId,
                text,
                topic: topicSlug,
                date: role === "rule" ? null : today,
                reason: input.topicTitle?.trim() || topicSlug || undefined,
                ...(suggested ? { suggested: true } : {}),
              },
            ],
            revertsBatchId: null,
            createdAt: now,
          },
          now,
        });
        return {
          changed: true as const,
          result: suggested
            ? {
                lineId,
                batchId: applied.batch.id,
                kind: "suggested" as const,
                note: "Not saved yet: this turn was not started by your owner, so the line was only offered to them to keep or dismiss. Do not say it was remembered.",
              }
            : { lineId, batchId: applied.batch.id, kind },
        };
      }),
    );
    if (outcome.changed) {
      yield* publishMemoryLines(ensured);
      yield* publishSnapshot;
    }
    return outcome.result;
  });

  const addMemoryLine: BotCollabService["Service"]["addMemoryLine"] = Effect.fn(
    "BotCollabService.addMemoryLine",
  )(function* (input) {
    const bot = yield* ensureHome(yield* requireBot(input.botId));
    const existing = yield* ensureMemorySeeded(bot);
    const text = BotHome.stripMemoryDatePrefix(input.text);
    if (!text) {
      return yield* makeBotCollabError("invalid_request", "Memory line text cannot be empty.");
    }
    if (yield* Effect.promise(() => BotVault.containsAnySecret(text))) {
      return yield* makeBotCollabError(
        "secret_rejected",
        "Secrets, keys, or tokens cannot be saved to memory. Put them in the vault instead.",
      );
    }
    const overlap = existing.find(
      (line) => line.kind !== "archived" && memoryTextsOverlap(line.text, text),
    );
    if (overlap) {
      return yield* makeBotCollabError(
        "invalid_request",
        "That is already remembered. Edit the existing line instead of adding it again.",
      );
    }
    // A line the owner types by hand outside a topic is something they want followed.
    const role = (input.kind ?? (input.topic ? "note" : "rule")) === "rule" ? "rule" : "note";
    const now = yield* nowIso;
    const today = yield* todayYmd;
    const topicSlug = input.topic ? BotHome.slugifyTopic(input.topic) : null;
    const lineId = yield* newId("botmem");
    const batchId = yield* newId("botbatch");
    const applied = yield* store.applyMemoryChanges({
      batch: {
        id: batchId,
        botId: bot.id,
        source: "manual",
        summary: `Added: ${text.slice(0, 60)}`,
        threadId: bot.homeThreadId,
        runId: null,
        messageId: null,
        changes: [
          {
            op: "add",
            lineId,
            text,
            topic: topicSlug,
            date: role === "rule" ? null : today,
            reason: input.topicTitle?.trim() || topicSlug || undefined,
          },
        ],
        revertsBatchId: null,
        createdAt: now,
      },
      now,
    });
    yield* publishMemoryLines(bot);
    yield* publishSnapshot;
    return applied;
  });

  const editMemoryLine: BotCollabService["Service"]["editMemoryLine"] = Effect.fn(
    "BotCollabService.editMemoryLine",
  )(function* (input) {
    const bot = yield* ensureHome(yield* requireBot(input.botId));
    const text = BotHome.stripMemoryDatePrefix(input.text);
    if (!text) {
      return yield* makeBotCollabError("invalid_request", "Memory line text cannot be empty.");
    }
    if (yield* Effect.promise(() => BotVault.containsAnySecret(text))) {
      return yield* makeBotCollabError(
        "secret_rejected",
        "Secrets, keys, or tokens cannot be saved to memory. Put them in the vault instead.",
      );
    }
    // Two edits of one Bot take turns, so the version check and the write cannot be split.
    const applied = yield* withKeyedLock(
      memoryEditLocks,
      bot.id,
      Effect.gen(function* () {
        const existing = yield* store.getMemoryLine(bot.id, input.lineId);
        if (!existing || existing.botId !== bot.id) {
          return yield* makeBotCollabError("invalid_request", "Memory line was not found.");
        }
        if (
          input.expectedUpdatedAt !== undefined &&
          existing.updatedAt !== input.expectedUpdatedAt
        ) {
          return yield* makeBotCollabError(
            "invalid_state",
            "This memory line changed while you were editing it. Reopen it to see the new text, then edit again.",
          );
        }
        const now = yield* nowIso;
        const topicSlug =
          input.topic === undefined
            ? existing.topic
            : input.topic
              ? BotHome.slugifyTopic(input.topic)
              : null;
        return yield* store.applyMemoryChanges({
          batch: {
            id: yield* newId("botbatch"),
            botId: bot.id,
            source: input.fromChat === true ? "chat" : "manual",
            summary: `Edited: ${text.slice(0, 60)}`,
            threadId: bot.homeThreadId,
            runId: null,
            messageId: null,
            changes: [
              {
                op: "edit",
                lineId: existing.id,
                text,
                previousText: existing.text,
                topic: topicSlug,
                previousTopic: existing.topic,
                previousTopicTitle: existing.topicTitle,
                reason: input.topicTitle?.trim() || topicSlug || undefined,
              },
            ],
            revertsBatchId: null,
            createdAt: now,
          },
          now,
        });
      }),
    );
    yield* publishMemoryLines(bot);
    yield* publishSnapshot;
    return applied;
  });

  const forgetMemoryLine: BotCollabService["Service"]["forgetMemoryLine"] = Effect.fn(
    "BotCollabService.forgetMemoryLine",
  )(function* (input) {
    const bot = yield* ensureHome(yield* requireBot(input.botId));
    const existing = yield* store.getMemoryLine(bot.id, input.lineId);
    if (!existing || existing.botId !== bot.id) {
      return yield* makeBotCollabError("invalid_request", "Memory line was not found.");
    }
    const now = yield* nowIso;
    const batchId = yield* newId("botbatch");
    const applied = yield* store.applyMemoryChanges({
      batch: {
        id: batchId,
        botId: bot.id,
        source: input.fromChat === true ? "chat" : "manual",
        summary: `Forgot: ${existing.text.slice(0, 60)}`,
        threadId: bot.homeThreadId,
        runId: null,
        messageId: null,
        changes: [
          {
            // Forgetting files the line in the archive word for word; only an archived line is removed.
            op: existing.kind === "archived" ? "forget" : "archive",
            ...(existing.kind === "archived" ? {} : { reason: "Forgotten" }),
            lineId: existing.id,
            text: existing.text,
            previousText: existing.text,
            previousTopic: existing.topic,
            previousKind: existing.kind,
            previousTopicTitle: existing.topicTitle,
            date: existing.date,
            sourceQuote: existing.sourceQuote,
          },
        ],
        revertsBatchId: null,
        createdAt: now,
      },
      now,
    });
    yield* publishMemoryLines(bot);
    yield* publishSnapshot;
    return applied;
  });

  const restoreMemoryLine: BotCollabService["Service"]["restoreMemoryLine"] = Effect.fn(
    "BotCollabService.restoreMemoryLine",
  )(function* (input) {
    const bot = yield* ensureHome(yield* requireBot(input.botId));
    const existing = yield* store.getMemoryLine(bot.id, input.lineId);
    if (!existing || existing.botId !== bot.id) {
      return yield* makeBotCollabError("invalid_request", "Memory line was not found.");
    }
    const now = yield* nowIso;
    const batchId = yield* newId("botbatch");
    const applied = yield* store.applyMemoryChanges({
      batch: {
        id: batchId,
        botId: bot.id,
        source: "manual",
        summary: `Restored: ${existing.text.slice(0, 60)}`,
        threadId: bot.homeThreadId,
        runId: null,
        messageId: null,
        changes: [
          {
            op: "restore",
            lineId: existing.id,
            text: existing.text,
            previousText: existing.text,
            topic: existing.topic,
          },
        ],
        revertsBatchId: null,
        createdAt: now,
      },
      now,
    });
    yield* publishMemoryLines(bot);
    yield* publishSnapshot;
    return applied;
  });

  const undoMemoryBatch: BotCollabService["Service"]["undoMemoryBatch"] = Effect.fn(
    "BotCollabService.undoMemoryBatch",
  )(function* (input) {
    const bot = yield* ensureHome(yield* requireBot(input.botId));
    const now = yield* nowIso;
    const undoBatchId = yield* newId("botbatch");
    const result = yield* store.undoMemoryBatch({
      botId: bot.id,
      batchId: input.batchId,
      undoBatchId,
      now,
    });
    if (!result) {
      return yield* makeBotCollabError(
        "invalid_state",
        "This memory change cannot be undone or was already reverted.",
      );
    }
    yield* publishMemoryLines(bot);
    // If an upkeep timeline card referenced this batch, mark it undone cleanly.
    const snapshot = yield* store.getSnapshot({ coordinatorThreadId: bot.homeThreadId });
    for (const row of snapshot.timelineRecords) {
      if (row.relatedBatchId === input.batchId) {
        yield* store.updateTimelineRecord({
          id: row.id,
          status: "undone",
          now,
        });
      }
    }
    yield* publishSnapshot;
    return result;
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

  const teamMemberOf = Effect.fn("BotCollabService.teamMemberOf")(function* (bot: BotRecord) {
    const items = yield* store.listItemsByBot(bot.id);
    const open = items.filter((item) => item.state !== "done" && item.state !== "dropped");
    const member: BotTeamMember = {
      botId: bot.id,
      name: bot.name,
      role: bot.role ?? "member",
      description: bot.description,
      paused: bot.paused,
      awaitingOwner: bot.paused && (bot.createdByBotId ?? null) !== null,
      patrolOn: bot.patrol.on && !bot.patrol.parked,
      openItems: open.length,
      waitingItems: open.filter((item) => item.state === "waiting").length,
    };
    return { member, open };
  });

  /** Rejects text a lead may not put into a Bot's SOUL.md; null when it is fine. */
  const teamSoulProblem = Effect.fn("BotCollabService.teamSoulProblem")(function* (soul: string) {
    if (soul.trim().length === 0) return "`soul` cannot be empty.";
    if (soul.length > BotHome.BOT_FILE_MAX_CHARS) return "That SOUL.md is too long to save.";
    if (yield* Effect.promise(() => BotVault.containsAnySecret(soul))) {
      return "SOUL.md cannot hold passwords, keys, or tokens. Put them in the vault instead.";
    }
    return null;
  });

  const teamAction: BotCollabService["Service"]["teamAction"] = Effect.fn(
    "BotCollabService.teamAction",
  )(function* (input) {
    const lead = yield* store.getBotByHomeThread(input.callerThreadId);
    if (!lead || lead.deletedAt !== null || lead.role !== "lead") {
      return yield* makeBotCollabError(
        "unauthorized",
        "Only the lead Bot manages the team. Your owner names the lead in Bot settings.",
      );
    }
    const bots = yield* store.listBots();

    if (input.action === "list") {
      const members: Array<BotTeamMember> = [];
      for (const bot of bots) members.push((yield* teamMemberOf(bot)).member);
      return { members, message: `${members.length} Bots, you included.` };
    }

    if (input.action === "read") {
      const target = bots.find((bot) => bot.id === input.targetBotId);
      if (!target) {
        return yield* makeBotCollabError(
          "bot_not_found",
          `Bot ${input.targetBotId ?? "(no targetBotId)"} was not found.`,
        );
      }
      const home = yield* ensureHome(target);
      const files = yield* Effect.tryPromise({
        try: () => BotHome.readBotFiles(home.homeDir),
        catch: fileFailure("read"),
      });
      const { member, open } = yield* teamMemberOf(target);
      return {
        member,
        soul: clipText(files.soul, TEAM_SOUL_READ_MAX_CHARS),
        items: open.map(
          (item) =>
            `#${item.number} [${item.id}] (${item.state}${item.waitingReason ? `: ${item.waitingReason}` : ""}) ${item.title}`,
        ),
        message: `${target.name}: ${open.length} open Items.`,
      };
    }

    if (lead.paused) {
      return yield* makeBotCollabError(
        "bot_paused",
        "You are switched off, so you cannot change the team right now.",
      );
    }
    const now = yield* nowIso;
    const recentChanges = yield* store.countTeamChangesSince({
      actorBotId: lead.id,
      sinceIso: DateTime.formatIso(DateTime.makeUnsafe(Date.parse(now) - 60 * 60 * 1000)),
    });
    if (recentChanges >= MAX_TEAM_CHANGES_PER_HOUR) {
      return yield* makeBotCollabError(
        "rate_limited",
        `You already changed the team ${recentChanges} times in the last hour. Stop and tell your owner what is still missing.`,
      );
    }
    const reason = input.reason?.trim() ?? "";
    const name = input.name?.trim();
    if (name !== undefined && (name.length === 0 || name.length > BOT_NAME_MAX_LENGTH)) {
      return yield* makeBotCollabError(
        "invalid_request",
        `A Bot name needs 1 to ${BOT_NAME_MAX_LENGTH} characters.`,
      );
    }
    const description = input.description?.trim();
    if (description !== undefined && description.length > BOT_DESCRIPTION_MAX_LENGTH) {
      return yield* makeBotCollabError(
        "invalid_request",
        `Bot description cannot exceed ${BOT_DESCRIPTION_MAX_LENGTH} characters.`,
      );
    }
    if (input.soul !== undefined) {
      const problem = yield* teamSoulProblem(input.soul);
      if (problem !== null) return yield* makeBotCollabError("invalid_request", problem);
    }

    if (input.action === "create") {
      if (name === undefined) {
        return yield* makeBotCollabError("invalid_request", "`name` is required to create a Bot.");
      }
      if (bots.length >= MAX_LIVE_BOTS) {
        return yield* makeBotCollabError(
          "invalid_request",
          `There are already ${bots.length} Bots, which is the limit. Give the job to one of them.`,
        );
      }
      const waiting = bots.filter((bot) => bot.paused && (bot.createdByBotId ?? null) !== null);
      if (waiting.length >= MAX_BOTS_AWAITING_OWNER) {
        return yield* makeBotCollabError(
          "invalid_request",
          `${waiting.length} Bots you created are still switched off (${waiting.map((bot) => bot.name).join(", ")}). Your owner has to switch them on or delete them before you create another.`,
        );
      }
      const created = yield* createBot({
        name,
        description,
        projectId: lead.projectId,
        createdByBotId: lead.id,
      });
      const createdSoul =
        input.soul === undefined ? undefined : BotHome.persistedBotFileText(input.soul);
      if (createdSoul !== undefined) {
        yield* Effect.tryPromise({
          try: () => BotHome.writeBotFiles(created.homeDir, { soul: createdSoul }),
          catch: fileFailure("save"),
        });
      }
      const change = yield* store.insertTeamChange({
        id: yield* newId("botteam"),
        actorBotId: lead.id,
        targetBotId: created.id,
        kind: "create",
        summary: `Created ${created.name}${reason ? `: ${reason}` : ""}`,
        before: {},
        after: {
          name: created.name,
          description: created.description,
          ...(createdSoul !== undefined ? { soul: createdSoul } : {}),
        },
        createdAt: now,
        undoneAt: null,
      });
      yield* publishSnapshot;
      return {
        member: (yield* teamMemberOf(created)).member,
        changeId: change.id,
        message: `"${created.name}" (botId: ${created.id}) exists but is switched off: it does nothing and costs nothing until your owner switches it on in Bot settings. Tell your owner it is waiting; you cannot switch it on and it will refuse handovers until then.`,
      };
    }

    // `update`
    const target = bots.find((bot) => bot.id === input.targetBotId);
    if (!target) {
      return yield* makeBotCollabError(
        "bot_not_found",
        `Bot ${input.targetBotId ?? "(no targetBotId)"} was not found.`,
      );
    }
    if (target.id === lead.id) {
      return yield* makeBotCollabError(
        "invalid_request",
        "You cannot change yourself with `bot_team`. Use `bot_profile` for your name, description or avatar; your owner changes the rest.",
      );
    }
    if (input.paused === false) {
      return yield* makeBotCollabError(
        "unauthorized",
        "Only your owner switches a Bot on. You may switch one off.",
      );
    }
    const home = yield* ensureHome(target);
    const files = yield* Effect.tryPromise({
      try: () => BotHome.readBotFiles(home.homeDir),
      catch: fileFailure("read"),
    });
    const before: { -readonly [K in keyof BotTeamChangeFields]: BotTeamChangeFields[K] } = {};
    const after: { -readonly [K in keyof BotTeamChangeFields]: BotTeamChangeFields[K] } = {};
    if (name !== undefined && name !== target.name) {
      before.name = target.name;
      after.name = name;
    }
    if (description !== undefined && description !== target.description) {
      before.description = target.description;
      after.description = description;
    }
    if (input.avatarColor !== undefined && input.avatarColor !== target.avatar.color) {
      before.avatarColor = target.avatar.color;
      after.avatarColor = input.avatarColor;
    }
    if (input.paused === true && !target.paused) {
      before.paused = false;
      after.paused = true;
    }
    const patrolChange =
      input.patrol === undefined ? null : patrolFieldChanges(target.patrol, input.patrol);
    if (patrolChange !== null) {
      before.patrol = patrolChange.before;
      before.patrolOverridden = target.overrides.includes("patrol");
      after.patrol = patrolChange.after;
    }
    if (input.soul !== undefined) {
      const writtenSoul = BotHome.persistedBotFileText(input.soul);
      if (writtenSoul !== files.soul) {
        before.soul = files.soul;
        after.soul = writtenSoul;
      }
    }
    const changed = Object.keys(after);
    if (changed.length === 0) {
      return yield* makeBotCollabError(
        "invalid_request",
        `Nothing would change: ${target.name} already has those values.`,
      );
    }
    if (after.soul !== undefined) {
      const raced = yield* Effect.tryPromise({
        try: () =>
          BotHome.writeBotFiles(home.homeDir, {
            soul: after.soul,
            soulChangedAt: files.soulChangedAt,
          }),
        catch: fileFailure("save"),
      });
      if (raced !== null) {
        return yield* makeBotCollabError(
          "bot_files_changed",
          `${target.name}'s SOUL.md changed while you were editing it. Read it again, then send the edit again.`,
        );
      }
    }
    const recordChanged =
      after.name !== undefined ||
      after.description !== undefined ||
      after.avatarColor !== undefined ||
      after.paused !== undefined ||
      after.patrol !== undefined;
    if (recordChanged) {
      const applied = yield* Effect.result(
        updateBot({
          botId: target.id,
          ...(after.name !== undefined ? { name: after.name } : {}),
          ...(after.description !== undefined ? { description: after.description } : {}),
          ...(after.avatarColor !== undefined ? { avatarPatch: { color: after.avatarColor } } : {}),
          ...(after.paused !== undefined ? { paused: after.paused } : {}),
          ...(after.patrol !== undefined ? { patrol: after.patrol } : {}),
        }),
      );
      if (Result.isFailure(applied)) {
        // The record refused the change, so SOUL.md goes back too: one change lands whole or not at all.
        if (before.soul !== undefined) {
          yield* Effect.promise(() =>
            BotHome.writeBotFiles(home.homeDir, { soul: before.soul }, { verbatim: true }).catch(
              () => null,
            ),
          );
        }
        return yield* applied.failure;
      }
    }
    const what = changed.map((key) => (key === "soul" ? "SOUL.md" : key)).join(", ");
    const change = yield* store.insertTeamChange({
      id: yield* newId("botteam"),
      actorBotId: lead.id,
      targetBotId: target.id,
      kind: "update",
      summary: `Changed ${what}${reason ? `: ${reason}` : ""}`,
      before,
      after,
      createdAt: now,
      undoneAt: null,
    });
    yield* recordQuiet({
      threadId: target.homeThreadId,
      dedupeKey: `team-change:${change.id}`,
      line: `${lead.name}, the lead Bot, changed your ${what}${reason ? ` (${reason})` : ""}. It is in effect now; your owner can take it back.`,
      notice: {
        title: `Changed by ${lead.name}`,
        detail: what,
        secondaryDetail: reason || null,
        status: "info",
      },
    }).pipe(Effect.ignoreCause({ log: true }));
    yield* publishSnapshot;
    const fresh = (yield* store.getBot(target.id)) ?? target;
    return {
      member: (yield* teamMemberOf(fresh)).member,
      changeId: change.id,
      message: `Changed ${fresh.name}: ${what}. It is in effect now and your owner can take it back.`,
    };
  });

  const undoTeamChange: BotCollabService["Service"]["undoTeamChange"] = Effect.fn(
    "BotCollabService.undoTeamChange",
  )(function* (input) {
    const change = yield* store.getTeamChange(input.changeId);
    if (!change) {
      return yield* makeBotCollabError(
        "request_not_found",
        `Team change ${input.changeId} was not found.`,
      );
    }
    if (change.kind === "create") {
      return yield* makeBotCollabError(
        "invalid_request",
        "A Bot the lead created is removed by deleting it.",
      );
    }
    if (change.undoneAt !== null) {
      return yield* makeBotCollabError("invalid_request", "This change was already taken back.");
    }
    const target = yield* store.getBot(change.targetBotId);
    if (!target) {
      return yield* makeBotCollabError(
        "bot_not_found",
        "The Bot this change was made to no longer exists.",
      );
    }
    const home = yield* ensureHome(target);
    const previousSoul = change.before.soul;
    if (previousSoul !== undefined) {
      const files = yield* Effect.tryPromise({
        try: () => BotHome.readBotFiles(home.homeDir),
        catch: fileFailure("read"),
      });
      // Compare the bytes the write stored. A record from before this fix still holds the request
      // text; `persistedBotFileText` is what that write put on disk. A later edit does not match.
      const recordedSoul = change.after.soul;
      if (recordedSoul === undefined || files.soul !== BotHome.persistedBotFileText(recordedSoul)) {
        return yield* makeBotCollabError(
          "bot_files_changed",
          `${target.name}'s SOUL.md was edited after this change, so it cannot be taken back automatically. Edit it in Bot settings.`,
        );
      }
      const raced = yield* Effect.tryPromise({
        try: () =>
          BotHome.writeBotFiles(
            home.homeDir,
            {
              soul: previousSoul,
              soulChangedAt: files.soulChangedAt,
            },
            { verbatim: true },
          ),
        catch: fileFailure("save"),
      });
      if (raced !== null) {
        return yield* makeBotCollabError(
          "bot_files_changed",
          `${target.name}'s SOUL.md changed just now. Try again.`,
        );
      }
    }
    const before = change.before;
    // Only what the lead really changed goes back; older records hold the whole schedule.
    const reverted =
      before.patrol === undefined || change.after.patrol === undefined
        ? null
        : patrolFieldChanges(
            applyBotPatrolPatch(DEFAULT_BOT_PATROL, before.patrol),
            change.after.patrol,
          );
    const restoresInheritance =
      before.patrolOverridden === false &&
      reverted !== null &&
      Object.keys(reverted.before).some((key) => key !== "focus");
    const patrolRestore = !restoresInheritance
      ? reverted?.before
      : reverted.before.focus === undefined
        ? undefined
        : { focus: reverted.before.focus };
    if (
      before.name !== undefined ||
      before.description !== undefined ||
      before.avatarColor !== undefined ||
      before.paused !== undefined ||
      patrolRestore !== undefined
    ) {
      yield* updateBot({
        botId: target.id,
        ...(before.name !== undefined ? { name: before.name } : {}),
        ...(before.description !== undefined ? { description: before.description } : {}),
        ...(before.avatarColor !== undefined ? { avatarPatch: { color: before.avatarColor } } : {}),
        ...(before.paused !== undefined ? { paused: before.paused } : {}),
        ...(patrolRestore !== undefined ? { patrol: patrolRestore } : {}),
      });
    }
    if (restoresInheritance) {
      yield* resetBotOverrides({ botId: target.id, fields: ["patrol"] });
      yield* wakePatrol(target.id).pipe(Effect.ignoreCause({ log: true }));
    }
    const now = yield* nowIso;
    yield* store.markTeamChangeUndone({ changeId: change.id, now });
    const what = Object.keys(change.after)
      .map((key) => (key === "soul" ? "SOUL.md" : key))
      .join(", ");
    yield* recordQuiet({
      threadId: target.homeThreadId,
      dedupeKey: `team-undo:${change.id}`,
      line: `Your owner took back the lead's change to your ${what}. The earlier values are in effect again.`,
    }).pipe(Effect.ignoreCause({ log: true }));
    const actor = yield* store.getBot(change.actorBotId);
    if (actor) {
      yield* recordQuiet({
        threadId: actor.homeThreadId,
        dedupeKey: `team-undo-actor:${change.id}`,
        line: `Your owner took back your change to ${target.name} (${what}). Do not make it again unless they ask.`,
      }).pipe(Effect.ignoreCause({ log: true }));
    }
    yield* publishSnapshot;
    return { ...change, undoneAt: now };
  });

  const modelRoutingWriteLock = yield* Semaphore.make(1);

  const getModelRouting: BotCollabService["Service"]["getModelRouting"] = Effect.fn(
    "BotCollabService.getModelRouting",
  )(function* () {
    return yield* readBotModelRouting(fs, pathService, serverConfig.stateDir);
  });

  const mapRoutingError = (error: { readonly code: string; readonly detail: string }) =>
    makeBotCollabError(
      error.code === "invalid_routing" ? "invalid_request" : "bot_files_failed",
      error.detail,
    );

  const updateModelRouting: BotCollabService["Service"]["updateModelRouting"] = Effect.fn(
    "BotCollabService.updateModelRouting",
  )(function* (input) {
    return yield* modelRoutingWriteLock.withPermits(1)(
      saveBotModelRouting(fs, pathService, serverConfig.stateDir, input).pipe(
        Effect.mapError(mapRoutingError),
      ),
    );
  });

  const resetModelRouting: BotCollabService["Service"]["resetModelRouting"] = Effect.fn(
    "BotCollabService.resetModelRouting",
  )(function* () {
    return yield* modelRoutingWriteLock.withPermits(1)(
      resetBotModelRouting(fs, pathService, serverConfig.stateDir).pipe(
        Effect.mapError(mapRoutingError),
      ),
    );
  });

  const QuickAskStructuredOutput = Schema.Struct({
    answer: Schema.String,
    needsMainBot: Schema.optional(Schema.Boolean),
  });

  const queueOwnerFollowUpToMainBot = Effect.fn("BotCollabService.queueOwnerFollowUpToMainBot")(
    function* (input: {
      readonly bot: BotRecord;
      readonly prompt: string;
      readonly quickAnswer: string;
      readonly askId: string;
    }) {
      const text = [
        "[Bot Owner Follow-up]",
        "The owner sent this message while you were busy:",
        input.prompt,
        "",
        "You already gave them this immediate brief reply:",
        input.quickAnswer,
        "",
        "Now carry out their request directly. Do not repeat the acknowledgement above.",
      ].join("\n");
      yield* threadManagement
        .sendToThread({
          projectId: ProjectId.make(input.bot.projectId),
          commandId: CommandId.make(yield* newId("botcmd")),
          threadId: ThreadId.make(input.bot.homeThreadId),
          messageId: MessageId.make(yield* newId("botmsg")),
          text,
          attachments: [],
          mode: "queue",
          createdBy: "agent",
          creationSource: "server",
        })
        .pipe(
          Effect.mapError((err) =>
            makeBotCollabError("invalid_state", `Failed to queue follow-up to main bot: ${err}`),
          ),
        );
    },
  );

  const quickAsk: BotCollabService["Service"]["quickAsk"] = Effect.fn("BotCollabService.quickAsk")(
    function* (input) {
      const bot = yield* store.getBot(input.botId);
      if (!bot || bot.deletedAt !== null) {
        return yield* makeBotCollabError("bot_not_found", `Bot ${input.botId} was not found.`);
      }
      if (Option.isNone(textGenerationOption)) {
        return yield* makeBotCollabError(
          "invalid_state",
          "Text generation is unavailable for quick ask.",
        );
      }
      const homeThreadId = ThreadId.make(bot.homeThreadId);
      const shell = yield* threadManagement
        .getThreadShell(homeThreadId)
        .pipe(Effect.orElseSucceed(() => null));
      if (shell === null) {
        return yield* makeBotCollabError(
          "thread_not_found",
          `Bot home thread ${bot.homeThreadId} was not found.`,
        );
      }

      const askId = yield* newId("botqa");
      const createdAt = yield* nowIso;
      yield* store.insertTimelineRecord({
        id: askId,
        botId: bot.id,
        threadId: bot.homeThreadId,
        kind: "quick_ask",
        anchorRunId: null,
        anchorMessageId: null,
        title: input.prompt,
        detail: null,
        secondaryDetail: null,
        status: "loading",
        noActionNeeded: true,
        relatedTaskId: null,
        relatedPeerBotId: null,
        relatedPeerRequestId: null,
        relatedBatchId: null,
        lookedAt: null,
        found: null,
        createdAt,
        updatedAt: createdAt,
      });
      yield* publishSnapshot;

      let timelineSettled = false;
      const markQuickAskErrorIfUnsettled = Effect.fnUntraced(
        function* (detail: string) {
          if (timelineSettled) return;
          timelineSettled = true;
          yield* store.updateTimelineRecord({
            id: askId,
            status: "error",
            detail,
            now: yield* nowIso,
          });
          yield* publishSnapshot;
        },
        (effect) => Effect.ignore(effect),
      );

      return yield* Effect.gen(function* () {
        const ensured = yield* ensureHome(bot);
        const files = yield* Effect.tryPromise({
          try: () => BotHome.readBotFiles(ensured.homeDir),
          catch: fileFailure("read"),
        });
        const [memoryLines, items, tasks, records, unreadQuietEvents, storeSnapshot] =
          yield* Effect.all([
            store.listMemoryLines(bot.id),
            store.listItemsByBot(bot.id),
            store.listTasksByCoordinator(bot.homeThreadId),
            threadManagement
              .getThreadRecords(homeThreadId, ["runs", "messages"], { latestRunLimit: 24 })
              .pipe(Effect.orElseSucceed(() => null)),
            store.listUndeliveredQuietEvents(bot.homeThreadId),
            store.getSnapshot({ coordinatorThreadId: bot.homeThreadId }),
          ]);

        const recentQuickAsks = storeSnapshot.timelineRecords
          .filter(
            (row) =>
              row.kind === "quick_ask" &&
              row.id !== askId &&
              (row.status === "done" || row.status === "escalated") &&
              row.detail !== null &&
              row.detail.trim().length > 0,
          )
          .toSorted((a, b) => a.createdAt.localeCompare(b.createdAt))
          .slice(-4)
          .map((row) => ({
            prompt: row.title,
            answer: row.detail ?? "",
            escalated: row.status === "escalated",
          }));

        const activeItems = items
          .filter((item) => item.state !== "done" && item.state !== "dropped")
          .map((item) => ({
            number: item.number,
            state: item.state,
            title: item.title,
            workerLabel: item.assigneeLabel,
          }));
        const itemNumberByTaskId = new Map<string, number>();
        for (const item of items) {
          for (const taskId of itemWorkerTaskIds(item)) {
            itemNumberByTaskId.set(taskId, item.number);
          }
        }
        const activeTasks = tasks
          .filter((task) => ACTIVE_TASK_STATUSES.has(task.status))
          .map((task) => ({
            title: task.title,
            status: task.status,
            itemNumber: itemNumberByTaskId.get(task.id) ?? null,
          }));

        const completedRuns = (records?.runs ?? [])
          .filter(
            (run) =>
              run.status === "completed" &&
              !isWrapUpMessageId(String(run.userMessageId)) &&
              !String(run.userMessageId).startsWith(BotWrapUp.WRAP_UP_REBUILD_MESSAGE_PREFIX),
          )
          .toSorted((a, b) => a.ordinal - b.ordinal)
          .slice(-6);
        const messagesByRunId = new Map<
          string,
          Array<{ readonly role: string; readonly text: string }>
        >();
        for (const msg of records?.messages ?? []) {
          if (msg.runId === null) continue;
          const key = String(msg.runId);
          const list = messagesByRunId.get(key) ?? [];
          list.push({ role: msg.role, text: msg.text });
          messagesByRunId.set(key, list);
        }
        const recentTurns = completedRuns.map((run) => {
          const msgs = messagesByRunId.get(String(run.id)) ?? [];
          const userText = msgs
            .filter((m) => m.role === "user")
            .map((m) => m.text)
            .join("\n");
          const assistantText = msgs
            .filter((m) => m.role === "assistant")
            .map((m) => m.text)
            .join("\n");
          return { userText, assistantText };
        });

        const snapshotAt = yield* nowIso;
        const snapshot = BotHome.buildQuickAskContextSnapshot({
          botName: bot.name,
          snapshotAt,
          mainSessionRunning: shell.activeRunId !== null,
          soul: files.soul,
          memoryLines,
          activeItems,
          activeTasks,
          recentTurns,
          unreadQuietEvents,
          recentQuickAsks,
        });

        const projectId = ProjectId.make(bot.projectId);
        const requested = bot.workerModelSelection ?? shell.modelSelection;
        const chooseFallback = (selection: ModelSelection, startupFailed: boolean) =>
          selectBotFallback({
            bot,
            projectId,
            selection,
            startupFailed,
            requireTextGeneration: true,
            ...(startupFailed ? { excluded: [workerModelKey(requested)] } : {}),
          });
        const primary = (yield* chooseFallback(requested, false)) ?? requested;
        const cwd = pathService.join(serverConfig.stateDir, "bot-collab", "quick-ask-cwd");
        yield* fs
          .makeDirectory(cwd, { recursive: true })
          .pipe(Effect.mapError(fileFailure("create")));
        const fullPrompt = [
          snapshot,
          "",
          "Owner's quick question:",
          input.prompt,
          "",
          "Reply concisely in first person in the Bot's voice (matching SOUL and the owner's language), like a responsive teammate chatting directly in the same dialog.",
          '- If the owner is asking a read-only question, status check, or clarification answerable from the snapshot: answer directly and set "needsMainBot": false.',
          '- If the owner is asking you to DO something that requires tools/execution (edit files, run commands, log in, inspect live files/terminal, change or cancel ongoing work, dispatch workers, save memory): STILL reply naturally in one short friendly sentence first acknowledging what you\'ll do right after the current step finishes, and set "needsMainBot": true.',
          'Return ONLY JSON: {"answer": "...", "needsMainBot": false} (or true). Do not include Markdown fences or commentary.',
        ].join("\n");

        let lastErrorSummary: string | null = null;
        const announceFallback = (selection: ModelSelection) => {
          const line = `Quick ask switched to ${formatWorkerModelLabel(selection)}.`;
          return recordQuiet({
            threadId: bot.homeThreadId,
            dedupeKey: `quick-ask-model:${askId}:${workerModelKey(selection)}`,
            line,
            notice: { title: line, status: "info" },
          });
        };
        const generate = (modelSelection: ModelSelection) =>
          textGenerationOption.value
            .generateStructured(
              {
                cwd,
                prompt: fullPrompt,
                outputSchema: QuickAskStructuredOutput,
                modelSelection,
                projectId,
              },
              { allowModelFallback: false },
            )
            .pipe(Effect.result);
        const generated = yield* Effect.gen(function* () {
          const unavailable = yield* modelUnavailableReason(projectId, primary, true);
          if (unavailable !== null) {
            lastErrorSummary = unavailable;
            return null;
          }
          let selection = primary;
          if (!modelSelectionsEqual(selection, requested)) yield* announceFallback(selection);
          let result = yield* generate(selection);
          if (Result.isFailure(result)) {
            const error = extractErrorMessageChain(result.failure);
            if (
              classifyRetryableModelError(error) !== null ||
              /provider could not start this turn/i.test(error) ||
              isModelUnavailableFailure(error)
            ) {
              const fallback = yield* chooseFallback(selection, true);
              if (fallback !== null) {
                selection = fallback;
                yield* announceFallback(selection);
                result = yield* generate(selection);
              }
            }
          }
          if (Result.isFailure(result)) {
            lastErrorSummary = extractErrorMessageChain(result.failure).slice(0, 200);
            return null;
          }
          const answer = result.success.answer.trim();
          if (answer.length === 0) {
            lastErrorSummary = "model returned an empty answer";
            return null;
          }
          return {
            answer,
            needsMainBot: result.success.needsMainBot === true,
            modelLabel: selection.model,
          };
        }).pipe(
          Effect.timeout(Duration.seconds(60)),
          Effect.catchCause((cause) =>
            Effect.logWarning("bot quick ask failed", { botId: bot.id, cause }).pipe(
              Effect.as(null),
            ),
          ),
        );

        if (generated === null) {
          const errorMessage = lastErrorSummary
            ? `Quick ask could not generate an answer right now: ${lastErrorSummary}`
            : "Quick ask could not generate an answer right now.";
          timelineSettled = true;
          yield* store.updateTimelineRecord({
            id: askId,
            status: "error",
            detail: errorMessage,
            now: yield* nowIso,
          });
          yield* publishSnapshot;
          return yield* makeBotCollabError("invalid_state", errorMessage);
        }

        const shouldEscalate = generated.needsMainBot && input.autoEscalate !== false;
        let escalated = false;
        if (shouldEscalate) {
          escalated = yield* queueOwnerFollowUpToMainBot({
            bot,
            prompt: input.prompt,
            quickAnswer: generated.answer,
            askId,
          }).pipe(
            Effect.as(true),
            Effect.catchCause((cause) =>
              Effect.logWarning("failed to auto-escalate quick ask to main bot", {
                botId: bot.id,
                askId,
                cause,
              }).pipe(Effect.as(false)),
            ),
          );
        }

        const summarySynced = escalated
          ? true
          : yield* recordQuiet({
              threadId: bot.homeThreadId,
              dedupeKey: `quick-ask:${askId}`,
              line: BotHome.formatQuickAskDigestLine({
                question: input.prompt,
                answer: generated.answer,
              }),
            }).pipe(
              Effect.as(true),
              Effect.catchCause((cause) =>
                Effect.logWarning("failed to record quick ask quiet digest", {
                  botId: bot.id,
                  askId,
                  cause,
                }).pipe(Effect.as(false)),
              ),
            );

        timelineSettled = true;
        yield* store.updateTimelineRecord({
          id: askId,
          status: escalated ? "escalated" : "done",
          detail: generated.answer,
          secondaryDetail: generated.modelLabel,
          noActionNeeded: !escalated,
          now: yield* nowIso,
        });
        yield* publishSnapshot;

        return {
          askId,
          snapshotAt,
          answer: generated.answer,
          summarySynced,
          modelLabel: generated.modelLabel,
          escalated,
          timelineRecordId: askId,
        };
      }).pipe(
        Effect.tapCause((cause) => {
          const message = extractErrorMessageChain(cause);
          return markQuickAskErrorIfUnsettled(
            message.length > 0 ? `Quick ask failed: ${message.slice(0, 200)}` : "Quick ask failed.",
          );
        }),
        Effect.onInterrupt(() => markQuickAskErrorIfUnsettled("Quick ask was interrupted.")),
      );
    },
  );

  const quickAskEscalateLocks = new Map<string, Semaphore.Semaphore>();

  const escalateQuickAsk: BotCollabService["Service"]["escalateQuickAsk"] = Effect.fn(
    "BotCollabService.escalateQuickAsk",
  )(function* (input) {
    return yield* withKeyedLock(
      quickAskEscalateLocks,
      input.timelineRecordId,
      Effect.gen(function* () {
        const bot = yield* store.getBot(input.botId);
        if (!bot || bot.deletedAt !== null) {
          return yield* makeBotCollabError("bot_not_found", `Bot ${input.botId} was not found.`);
        }
        const record = yield* store.getTimelineRecord(input.timelineRecordId);
        if (!record || record.botId !== bot.id || record.kind !== "quick_ask") {
          return yield* makeBotCollabError(
            "invalid_state",
            `Quick ask record ${input.timelineRecordId} was not found for bot ${bot.id}.`,
          );
        }
        if (record.status === "escalated") {
          return { ok: true, alreadyEscalated: true };
        }
        if (record.status === "loading") {
          return yield* makeBotCollabError("invalid_state", "Quick reply is still in progress.");
        }
        yield* queueOwnerFollowUpToMainBot({
          bot,
          prompt: record.title,
          quickAnswer: record.status === "done" ? (record.detail ?? "") : "",
          askId: record.id,
        });
        yield* store.updateTimelineRecord({
          id: record.id,
          status: "escalated",
          noActionNeeded: false,
          now: yield* nowIso,
        });
        yield* publishSnapshot;
        return { ok: true, alreadyEscalated: false };
      }),
    );
  });

  const triggerDeterministicWrapUp: BotCollabService["Service"]["triggerDeterministicWrapUp"] =
    Effect.fn("BotCollabService.triggerDeterministicWrapUp")(function* (input) {
      const bot = yield* store.getBot(input.botId);
      if (!bot || bot.deletedAt !== null) {
        return yield* makeBotCollabError("bot_not_found", `Bot ${input.botId} was not found.`);
      }
      if (yield* hasActiveWork(bot)) {
        return {
          status: "busy" as const,
          detail: "Bot currently has active work in progress.",
          recordId: null,
        };
      }
      const existingReady = yield* store.getReadyWrapUpForThread(bot.homeThreadId);
      if (existingReady !== null) {
        return {
          status: "already_ready" as const,
          detail: "A wrap-up is already ready for the next turn.",
          recordId: existingReady.id,
        };
      }
      const requestId = yield* store.requestPendingWrapUp(bot.id);
      if (requestId === null) {
        const recheckedReady = yield* store.getReadyWrapUpForThread(bot.homeThreadId);
        if (recheckedReady !== null) {
          return {
            status: "already_ready" as const,
            detail: "A wrap-up is already ready for the next turn.",
            recordId: recheckedReady.id,
          };
        }
        return {
          status: "busy" as const,
          detail: "Another wrap-up check is already in progress.",
          recordId: null,
        };
      }
      const outcome = yield* withKeyedLock(
        wrapUpLocks,
        bot.id,
        autoFoldUnlocked(bot, requestId, "idle"),
      );
      if (outcome === "folded") {
        const ready = yield* store.getReadyWrapUpForThread(bot.homeThreadId);
        return {
          status: "triggered" as const,
          detail: "Deterministic wrap-up is ready for the next turn.",
          recordId: ready?.id ?? null,
        };
      }
      return {
        status: "nothing_to_wrap" as const,
        detail: "Not enough completed conversation to wrap up yet.",
        recordId: null,
      };
    });

  /** While a takeover call runs, the watchdog leaves that task to it. */
  const taskAction: BotCollabService["Service"]["taskAction"] = Effect.fn(
    "BotCollabService.guardTaskAction",
  )(function* (input) {
    const taskId = input.action === "takeover" ? input.taskId : undefined;
    if (!taskId || liveTakeoverIds.has(taskId)) return yield* runTaskAction(input);
    return yield* Effect.acquireUseRelease(
      Effect.sync(() => liveTakeoverIds.add(taskId)),
      () => runTaskAction(input),
      () => Effect.sync(() => liveTakeoverIds.delete(taskId)),
    );
  });

  return BotCollabService.of({
    getSnapshot,
    getSnapshotForCaller,
    isCoordinatorThread,
    getStatusExtrasForCaller,
    setRepoSettings,
    listRepoSettings,
    resetRepoSettings,
    getGlobalDefaults,
    updateGlobalDefaults,
    resetGlobalDefaults,
    resetBotOverrides,
    subscribeChanges: Stream.fromPubSub(updatesPubSub),
    subscribeWithSnapshot,
    dispatch,
    ask,
    reply,
    workerDone,
    gateCreate,
    gateResolve,
    cancelTask,
    retryTask,
    dismissTask,
    resolveConflictWithWorker,
    taskAction,
    wrapUp,
    createBot,
    listBotModelOptions,
    updateBot,
    reorderBots,
    updateSelfProfile,
    teamAction,
    undoTeamChange,
    deleteBot,
    readBotFiles,
    writeBotFiles,
    getModelRouting,
    updateModelRouting,
    resetModelRouting,
    quickAsk,
    escalateQuickAsk,
    triggerDeterministicWrapUp,
    tidyNow,
    patrolNow,
    patrolReport,
    itemAction,
    continueStaleItem,
    dropItem,
    markItemSeen,
    memoryAddFromBot,
    addMemoryLine,
    editMemoryLine,
    forgetMemoryLine,
    restoreMemoryLine,
    undoMemoryBatch,
    peerAction,
    routeEventToBot,
  });
});

export const layer = Layer.effect(BotCollabService, make()).pipe(
  Layer.provideMerge(BotCollabStore.layer),
  Layer.provide(ThreadCommandExecutor.layer),
);

export const layerForTest = (options?: BotCollabServiceTestOptions) =>
  Layer.effect(BotCollabService, make(options)).pipe(
    Layer.provideMerge(BotCollabStore.layer),
    Layer.provide(ThreadCommandExecutor.layer),
  );
