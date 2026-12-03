import {
  CommandId,
  MessageId,
  PROVIDER_SEND_TURN_MAX_INPUT_CHARS,
  type BotEventActionTier,
  type ModelSelection,
  ProjectId,
  ScheduledTask,
  ScheduledTaskError,
  ScheduledTaskId,
  ThreadId,
  ScheduledTaskWebhookDeliveryId,
  type ScheduledTaskDeleteInput,
  type ScheduledTaskDeleteResult,
  type ScheduledTaskEventSource,
  type ScheduledTaskFilterCombinator,
  type ScheduledTaskGetHealthInput,
  type ScheduledTaskGetWebhookDeliveryInput,
  type ScheduledTaskGetWebhookDeliveryResult,
  type ScheduledTaskListWebhookDeliveriesInput,
  type ScheduledTaskListWebhookDeliveriesResult,
  type ScheduledTaskReplayInput,
  type ScheduledTaskReplayResult,
  type ScheduledTaskRotateWebhookTokenInput,
  type ScheduledTaskSemanticGate,
  type ScheduledTaskSourceHealth,
  type ScheduledTaskWebhookDeliveryOutcome,
  type ScheduledTaskWebhookFilter,
  type ScheduledTaskListResult,
  type ScheduledTaskMutationResult,
  type ScheduledTaskRunNowInput,
  type ScheduledTaskRunNowResult,
  type ScheduledTaskSetEnabledInput,
  type ScheduledTaskThreadMode,
  type ScheduledTaskUpsertInput,
  managedPolicyDeniedMessage,
  scheduledTaskThreadMode,
  managedRuntimeModeDenial,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as Mac from "effect/crypto/Mac";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import { splitsSurrogatePair } from "@t3tools/shared/assistantCitations";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Duration from "effect/Duration";
import * as Metric from "effect/Metric";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as Metrics from "../observability/Metrics.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { OrchestratorDispatchError } from "../orchestration-v2/Orchestrator.ts";
import { userFacingDispatchErrorMessage } from "../orchestration-v2/UserFacingErrors.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as DueHint from "../scheduling/DueHint.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import { latestRootProviderFailure } from "@t3tools/shared/orchestrationV2ThreadError";
import { isMissedFixedTimeRun, isSameSchedule, nextScheduledRunAt } from "./Schedule.ts";
import {
  redactHeaders,
  redactQuery,
  renderWebhookPrompt,
  type WebhookRequest,
} from "./webhookTemplate.ts";
import {
  acceptWebhookDedupe,
  webhookCoalesceKey,
  foldWebhookCooldown,
  releaseWebhookReplay,
  decodePendingTask,
  encodePendingTask,
  decodePendingRequest,
  materializePendingWebhookRequest,
  dedupeError,
} from "./webhookDedupe.ts";
import {
  describeFailedWebhookFilter,
  findFailedTaskEventFilter,
  type EventFilterPayload,
  type FilterableEventInput,
} from "./webhookFilter.ts";
import { EventSourcePoller, type EventSourcePollConfig } from "./EventSourcePoller.ts";
import { pollFilterPayload } from "./eventSourceDiff.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import {
  evaluateSemanticGate,
  isSemanticGateDegraded,
  shouldPassSemanticGate,
} from "../textGeneration/SemanticGate.ts";
import { constantTimeEquals, verifyWebhookSignature } from "./webhookVerification.ts";
import { withLocalTracing } from "@t3tools/shared/relayTracing";
import { routineSpan } from "@t3tools/shared/observability";

export const WEBHOOK_ROUTE_PREFIX = "/api/hooks";

/** The task a create carrying this idempotency key writes, and rewrites when the key is replayed. */
export const scheduledTaskIdForCommand = (commandId: CommandId) =>
  ScheduledTaskId.make(`scheduled-task:${commandId}`);
const isScheduledTaskError = Schema.is(ScheduledTaskError);
const isOrchestratorDispatchError = Schema.is(OrchestratorDispatchError);
const PROMPT_TOO_LONG = "The filled-in prompt is too long.";
const WEBHOOK_DELIVERY_RETENTION = 50;
const WEBHOOK_DEDUPE_DELIVERY_RETENTION = 20;
const WEBHOOK_FILTERED_DELIVERY_RETENTION = 20;
const WEBHOOK_DEDUPE_LOG_PER_MINUTE = 10;
const WEBHOOK_FILTERED_LOG_PER_MINUTE = 10;
const WEBHOOK_DELIVERY_LOG_BODY_LIMIT = 64 * 1024;
const WEBHOOK_DELIVERY_LOG_PROMPT_LIMIT = 64 * 1024;
const loggedWebhookPrompt = (prompt: string) =>
  prompt.slice(
    0,
    splitsSurrogatePair(prompt, WEBHOOK_DELIVERY_LOG_PROMPT_LIMIT)
      ? WEBHOOK_DELIVERY_LOG_PROMPT_LIMIT - 1
      : WEBHOOK_DELIVERY_LOG_PROMPT_LIMIT,
  );
const WEBHOOK_MAX_QUEUED_PER_TASK = 20;
const POLL_COOLDOWN_KEY = "poll:cooldown";
const PENDING_RETRY_MS = 5_000;
const MAX_POLL_RETRY_ATTEMPTS = 5;
const ONCE_POLL_RETRY_MS = 60_000;
// Enforce the relay's per-task/minute limit here too; tunnel hostnames are public.
const WEBHOOK_RATE_LIMIT_PER_MINUTE = 60;
const LEGACY_DELIVERY_OUTCOMES: ReadonlySet<string> = new Set([
  "accepted",
  "dispatch_failed",
  "rejected_signature",
  "disabled",
  "rate_limited",
  "expired",
]);

interface WebhookOrigin {
  readonly relayHookBaseUrl: string | null;
}

const ENDPOINT_KEY = /^[0-9a-f]{16}$/;

export function relayHookBaseUrl(input: {
  readonly relayUrl: string;
  readonly tunnelName: string | undefined;
}): string | null {
  const endpointKey = input.tunnelName?.split("-").at(-1);
  const relayUrl = input.relayUrl.replace(/\/+$/, "");
  if (relayUrl === "" || endpointKey === undefined || !ENDPOINT_KEY.test(endpointKey)) {
    return null;
  }
  return `${relayUrl}/v1/hooks/${endpointKey}`;
}

export class ScheduledTaskWebhookOrigin extends Context.Reference<Effect.Effect<WebhookOrigin>>(
  "t3/scheduledTasks/ScheduledTaskWebhookOrigin",
  {
    defaultValue: () => Effect.succeed({ relayHookBaseUrl: null }),
  },
) {}

class PendingDeliverySkipped extends Schema.TaggedError<PendingDeliverySkipped>()(
  "PendingDeliverySkipped",
  { reason: Schema.String },
) {}
const isPendingDeliverySkipped = Schema.is(PendingDeliverySkipped);

class PendingDeliveryBusy extends Schema.TaggedError<PendingDeliveryBusy>()(
  "PendingDeliveryBusy",
  {},
) {}

type PendingDeliverySource =
  | { readonly kind: "webhook" }
  | { readonly kind: "poll"; readonly sourceRevision: number };

interface PendingDeliveryRow {
  readonly delivery_id: string;
  readonly coalesce_key: string;
  readonly due_at: number;
  readonly task_json: string;
  readonly request_json: string;
  readonly collected_requests_json: string | null;
  readonly state: "pending" | "dispatching" | "running" | "completed" | "failed";
}

interface RateWindow {
  readonly accepted: ReadonlyArray<{ readonly at: number }>;
  readonly rejectedLogged: boolean;
}

export interface WebhookTriggerRequest extends WebhookRequest {
  readonly hookId: string;
  readonly token: string;
  readonly body: Uint8Array;
  readonly relayDeliveryId?: string;
  readonly receivedAt?: string;
}

export type WebhookDeliveryOutcome =
  | "accepted"
  | "duplicate"
  | "coalesced"
  | "prompt_too_long"
  | "queue_full"
  | "rate_limited"
  | "disabled"
  | "rejected_signature"
  | "expired"
  | "filtered"
  | "not_found"
  | "blocked_by_policy"
  | "error";

export type WebhookTriggerResult =
  | {
      readonly _tag: "accepted";
      readonly deliveryId: ScheduledTaskWebhookDeliveryId;
      readonly outcome: "accepted" | "duplicate" | "coalesced" | "prompt_too_long" | "filtered";
    }
  | { readonly _tag: "not_found" }
  | { readonly _tag: "rejected_signature" }
  | { readonly _tag: "disabled" }
  | { readonly _tag: "blocked_by_policy" }
  | {
      readonly _tag: "rate_limited";
      readonly outcome: "rate_limited" | "queue_full";
    }
  | { readonly _tag: "expired" };

const webhookFilters = (filters: ReadonlyArray<ScheduledTaskWebhookFilter> | undefined) =>
  filters?.length ? { filters } : {};

const decodeTask = Schema.decodeUnknownEffect(ScheduledTask);
const decodeTaskId = Schema.decodeUnknownOption(ScheduledTaskId);
const decodeScheduleJson = Schema.decodeUnknownEffect(
  Schema.fromJsonString(ScheduledTask.fields.schedule),
);
const decodeWorkspaceStrategyJson = Schema.decodeUnknownEffect(
  Schema.fromJsonString(ScheduledTask.fields.workspaceStrategy),
);
const decodeModelSelectionJson = Schema.decodeUnknownEffect(
  Schema.fromJsonString(ScheduledTask.fields.modelSelection),
);
const HeadersJson = Schema.fromJsonString(Schema.Record(Schema.String, Schema.String));
const MissingFieldsJson = Schema.fromJsonString(Schema.Array(Schema.String));
const decodeHeadersJson = Schema.decodeUnknownOption(HeadersJson);
const decodeMissingFieldsJson = Schema.decodeUnknownOption(MissingFieldsJson);
const encodeHeadersJson = Schema.encodeSync(HeadersJson);
const encodeMissingFieldsJson = Schema.encodeSync(MissingFieldsJson);
const PollPromptJson = Schema.fromJsonString(
  Schema.Struct({ prompt: Schema.String, sourceRevision: Schema.optionalKey(Schema.Number) }),
);
const decodePollPrompt = Schema.decodeUnknownEffect(PollPromptJson);
const encodePollPrompt = Schema.encodeSync(PollPromptJson);

/**
 * Clients that predate thread modes send none, and may send a thread loaded before the first run
 * bound one. An edit keeps the stored mode; binding a thread to a new-thread task continues it.
 */
function resolveThreadMode(
  input: Pick<ScheduledTaskUpsertInput, "threadId" | "threadMode">,
  existing: Pick<ScheduledTask, "threadId" | "threadMode"> | null,
): ScheduledTaskThreadMode {
  if (input.threadMode !== undefined) return input.threadMode;
  const stored = existing === null ? "new_thread" : scheduledTaskThreadMode(existing);
  return stored === "new_thread" && input.threadId != null ? "continue" : stored;
}

interface ScheduledTaskRow {
  readonly task_id: string;
  readonly title: string;
  readonly prompt: string;
  readonly enabled: number;
  readonly schedule_json: string;
  readonly project_id: string;
  readonly thread_id: string | null;
  readonly thread_mode: string;
  readonly workspace_strategy_json: string;
  readonly model_selection_json: string;
  readonly runtime_mode: string;
  readonly interaction_mode: string;
  readonly created_by: string;
  readonly creation_source: string;
  readonly created_at: string;
  readonly updated_at: string;
  readonly next_run_at: string | null;
  readonly last_run_at: string | null;
  readonly last_run_status: string;
  readonly last_run_error: string | null;
  readonly run_count: number;
  readonly webhook_token: string | null;
  readonly webhook_secret: string | null;
  readonly event_pipeline_json?: string | null;
  readonly poll_source_revision: number;
  readonly last_triggered_at?: string | null;
}

interface EventPipelineStored {
  readonly eventSource?: ScheduledTaskEventSource | null | undefined;
  readonly eventFilters?: ReadonlyArray<ScheduledTaskWebhookFilter> | undefined;
  readonly eventFilterCombinator?: ScheduledTaskFilterCombinator | undefined;
  readonly cooldownSeconds?: number | null | undefined;
  readonly semanticGate?: ScheduledTaskSemanticGate | null | undefined;
  readonly targetBotId?: string | null | undefined;
  readonly botActionTier?: BotEventActionTier | null | undefined;
}

function parseEventPipelineJson(raw: string | null | undefined): EventPipelineStored {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    return parsed as EventPipelineStored;
  } catch {
    return {};
  }
}

function safeJsonStringify(value: unknown, indent?: number): string {
  try {
    return JSON.stringify(value, null, indent) ?? "";
  } catch {
    return String(value);
  }
}

function parseReplaySnapshotPayload(snap: string): EventFilterPayload {
  try {
    const parsed = JSON.parse(snap) as unknown;
    return typeof parsed === "object" && parsed !== null && "event" in parsed && "diff" in parsed
      ? { event: parsed.event, diff: parsed.diff }
      : { event: parsed, diff: { added: parsed } };
  } catch {
    return { event: snap };
  }
}

function encodeEventPipelineJson(task: EventPipelineStored): string | null {
  const payload: Record<string, unknown> = {};
  if (task.eventSource !== undefined && task.eventSource !== null) {
    payload.eventSource = task.eventSource;
  }
  if (task.eventFilters !== undefined && task.eventFilters.length > 0) {
    payload.eventFilters = task.eventFilters;
  }
  if (task.eventFilterCombinator !== undefined) {
    payload.eventFilterCombinator = task.eventFilterCombinator;
  }
  if (task.cooldownSeconds !== undefined && task.cooldownSeconds !== null) {
    payload.cooldownSeconds = task.cooldownSeconds;
  }
  if (task.semanticGate !== undefined && task.semanticGate !== null) {
    payload.semanticGate = task.semanticGate;
  }
  if (task.targetBotId !== undefined && task.targetBotId !== null) {
    payload.targetBotId = task.targetBotId;
  }
  if (task.botActionTier !== undefined && task.botActionTier !== null) {
    payload.botActionTier = task.botActionTier;
  }
  return Object.keys(payload).length === 0 ? null : JSON.stringify(payload);
}

function samePollSource(
  left: Pick<ScheduledTask, "projectId" | "eventSource">,
  right: Pick<ScheduledTask, "projectId" | "eventSource">,
) {
  return (
    left.projectId === right.projectId &&
    safeJsonStringify(left.eventSource ?? null) === safeJsonStringify(right.eventSource ?? null)
  );
}

function sameScheduledTaskAccess(left: ScheduledTask | null, right: ScheduledTask | null) {
  if (left === null || right === null) return left === right;
  return (
    left.createdAt === right.createdAt &&
    left.threadId === right.threadId &&
    left.runtimeMode === right.runtimeMode &&
    left.interactionMode === right.interactionMode &&
    (left.targetBotId ?? null) === (right.targetBotId ?? null) &&
    (left.botActionTier ?? null) === (right.botActionTier ?? null) &&
    samePollSource(left, right)
  );
}

function toPollConfig(source: ScheduledTaskEventSource): EventSourcePollConfig {
  if (source.type === "mcp_poll") {
    return {
      kind: "mcp_poll",
      serverName: source.serverName,
      toolName: source.tool,
      ...(source.arguments !== undefined ? { arguments: source.arguments } : {}),
      ...(source.cursorArg !== undefined ? { cursorArg: source.cursorArg } : {}),
      ...(source.itemsPath !== undefined ? { itemsPath: source.itemsPath } : {}),
      ...(source.idPath !== undefined ? { idPath: source.idPath } : {}),
      ...(source.cursorPath !== undefined ? { cursorPath: source.cursorPath } : {}),
      ...(source.hasMorePath !== undefined ? { hasMorePath: source.hasMorePath } : {}),
      ...(source.watermarkPath !== undefined ? { watermarkPath: source.watermarkPath } : {}),
      ...(source.maxItems !== undefined ? { maxItems: source.maxItems } : {}),
    };
  }
  return {
    kind: "http_poll",
    url: source.url,
    ...(source.method !== undefined ? { method: source.method } : {}),
    ...(source.headers !== undefined ? { headers: source.headers } : {}),
    ...(source.body !== undefined ? { body: source.body } : {}),
    ...(source.itemsPath !== undefined ? { itemsPath: source.itemsPath } : {}),
    ...(source.idPath !== undefined ? { idPath: source.idPath } : {}),
    ...(source.cursorPath !== undefined ? { cursorPath: source.cursorPath } : {}),
    ...(source.hasMorePath !== undefined ? { hasMorePath: source.hasMorePath } : {}),
    ...(source.watermarkPath !== undefined ? { watermarkPath: source.watermarkPath } : {}),
    ...(source.maxItems !== undefined ? { maxItems: source.maxItems } : {}),
  };
}

const cooldownSecondsFor = (task: ScheduledTask) =>
  task.schedule.type === "webhook"
    ? (task.schedule.dedupe?.cooldownSeconds ?? task.cooldownSeconds)
    : task.cooldownSeconds;

function botTierToDeliveryOutcome(tier: BotEventActionTier): ScheduledTaskWebhookDeliveryOutcome {
  switch (tier) {
    case "archive":
      return "routed_archive";
    case "quiet_absorb":
      return "routed_quiet";
    case "dispatch_worker":
      return "routed_worker";
    case "wake_coordinator":
      return "routed_wake";
  }
}

interface WebhookDeliveryRow {
  readonly delivery_id: string;
  readonly task_id: string;
  readonly received_at: string;
  readonly method: string;
  readonly query: string;
  readonly headers_json: string;
  readonly body: string;
  readonly body_bytes: number;
  readonly body_truncated: number;
  readonly outcome: string;
  readonly signature_verified: number;
  readonly missing_fields_json: string;
  readonly rendered_prompt: string | null;
  readonly pending_window: number;
  readonly error: string | null;
}

export interface ScheduledTaskPromptContext {
  readonly startedAtIso: string;
  readonly trigger: "scheduled" | "manual" | "webhook";
  readonly commandId: CommandId;
  readonly messageId: MessageId;
}

export interface ScheduledTaskPromptResolution {
  readonly prompt: string;
  readonly skip?: boolean | undefined;
  readonly skipReason?: string | undefined;
  readonly onDispatched?: (info: {
    readonly threadId: ThreadId;
    readonly messageId: MessageId;
  }) => Effect.Effect<void>;
}

export type ScheduledTaskPromptResolver = (
  task: ScheduledTask,
  context: ScheduledTaskPromptContext,
) => Effect.Effect<ScheduledTaskPromptResolution>;

export interface ScheduledTaskInternalMutationOptions {
  readonly allowBotOwned?: boolean | undefined;
  readonly expectedAccess?: ScheduledTask | null;
}

const BOT_OWNED_TASK_PREFIXES = ["bot-patrol:", "bot-tidy:"] as const;

function isBotOwnedScheduledTaskId(taskId: string): boolean {
  return BOT_OWNED_TASK_PREFIXES.some((prefix) => taskId.startsWith(prefix));
}

export interface BotEventRouteInput {
  readonly botId: string;
  readonly tier: BotEventActionTier;
  readonly dedupeKey: string;
  readonly title: string;
  readonly summary: string;
  readonly payloadText: string;
  readonly gateDegradedOrGray: boolean;
  readonly gateNotice?: string | undefined;
  readonly dryRun?: boolean | undefined;
}

export class BotEventRouteRejected extends Schema.TaggedError<BotEventRouteRejected>()(
  "BotEventRouteRejected",
  { message: Schema.String },
) {}
export class BotEventRoutePaused extends Schema.TaggedError<BotEventRoutePaused>()(
  "BotEventRoutePaused",
  { message: Schema.String },
) {}
const isBotEventRoutePaused = Schema.is(BotEventRoutePaused);
export type BotEventRouteError = ScheduledTaskError | BotEventRouteRejected | BotEventRoutePaused;

export interface BotEventRouteResult {
  readonly tier: BotEventActionTier;
  readonly wouldWakeCoordinator: boolean;
  readonly previewText?: string | undefined;
}

export class ScheduledTaskService extends Context.Service<
  ScheduledTaskService,
  {
    readonly list: () => Effect.Effect<ScheduledTaskListResult, ScheduledTaskError>;
    readonly subscribeList: () => Stream.Stream<ScheduledTaskListResult, ScheduledTaskError>;
    readonly upsert: (
      input: ScheduledTaskUpsertInput,
      options?: ScheduledTaskInternalMutationOptions,
    ) => Effect.Effect<ScheduledTaskMutationResult, ScheduledTaskError>;
    readonly setEnabled: (
      input: ScheduledTaskSetEnabledInput,
    ) => Effect.Effect<ScheduledTaskMutationResult, ScheduledTaskError>;
    readonly delete: (
      input: ScheduledTaskDeleteInput,
      options?: ScheduledTaskInternalMutationOptions,
    ) => Effect.Effect<ScheduledTaskDeleteResult, ScheduledTaskError>;
    /** Deletes only tasks that still target this thread, including their webhook deliveries. */
    readonly deleteForThread: (threadId: ThreadId) => Effect.Effect<void, ScheduledTaskError>;
    /** Points tasks bound to these threads at the project the threads moved to. */
    readonly moveThreadTasks: (input: {
      readonly threadIds: ReadonlyArray<ThreadId>;
      readonly projectId: ProjectId;
    }) => Effect.Effect<void, ScheduledTaskError>;
    /** The dispatched thread, or null if dispatch failed; leaves the task's binding unchanged. */
    readonly runNow: (input: ScheduledTaskRunNowInput) => Effect.Effect<
      ScheduledTaskRunNowResult & {
        readonly threadId: ThreadId | null;
        readonly dispatchFailed?: boolean;
      },
      ScheduledTaskError
    >;
    readonly rotateWebhookToken: (
      input: ScheduledTaskRotateWebhookTokenInput,
    ) => Effect.Effect<ScheduledTaskMutationResult, ScheduledTaskError>;
    readonly listWebhookDeliveries: (
      input: ScheduledTaskListWebhookDeliveriesInput,
    ) => Effect.Effect<ScheduledTaskListWebhookDeliveriesResult, ScheduledTaskError>;
    readonly getWebhookDelivery: (
      input: ScheduledTaskGetWebhookDeliveryInput,
    ) => Effect.Effect<ScheduledTaskGetWebhookDeliveryResult, ScheduledTaskError>;
    readonly getHealth: (
      input: ScheduledTaskGetHealthInput,
    ) => Effect.Effect<ScheduledTaskSourceHealth, ScheduledTaskError>;
    readonly replay: (
      input: ScheduledTaskReplayInput,
    ) => Effect.Effect<ScheduledTaskReplayResult, ScheduledTaskError>;
    /** Verifies and persists a delivery before acknowledging it. The run continues in the background. */
    readonly triggerWebhook: (
      request: WebhookTriggerRequest,
    ) => Effect.Effect<WebhookTriggerResult, ScheduledTaskError>;
    /** Optional dynamic prompt builder registered by server features (e.g. Bot Patrol/Upkeep). */
    readonly registerPromptResolver?: (
      taskIdPrefix: string,
      resolver: ScheduledTaskPromptResolver,
    ) => Effect.Effect<void>;
    readonly registerBotEventRouter?: (
      router: (input: BotEventRouteInput) => Effect.Effect<BotEventRouteResult, BotEventRouteError>,
    ) => Effect.Effect<void>;
    readonly registerGateModelResolver?: (resolver: GateModelResolver) => Effect.Effect<void>;
  }
>()("t3/scheduledTasks/ScheduledTaskService") {}

type GateModelResolver = (
  botId: string,
  explicitSelection: ModelSelection | null,
) => Effect.Effect<ModelSelection | null>;

function taskError(message: string, input?: { taskId?: ScheduledTaskId; cause?: unknown }) {
  return new ScheduledTaskError({
    message,
    ...(input?.taskId === undefined ? {} : { taskId: input.taskId }),
    ...(input?.cause === undefined ? {} : { cause: input.cause }),
  });
}

function iso(value: DateTime.DateTime): string {
  return DateTime.formatIso(DateTime.toUtc(value));
}

const RUN_OUTCOME_WAIT_MS = 24 * 60 * 60 * 1_000;
const HELD_OCCURRENCE_ERROR =
  "A previous occurrence is held in the thread queue. Resume or remove it to run this task again.";
const UNSUCCESSFUL_RUN_ERRORS = {
  failed: "The run failed.",
  interrupted: "The run was stopped.",
  cancelled: "The run was cancelled.",
  rolled_back: "The run was rolled back.",
} as const;
const localNow = DateTime.withCurrentZoneLocal(DateTime.nowInCurrentZone);

function nextRunAt(
  task: Pick<ScheduledTask, "enabled" | "schedule">,
  from: DateTime.DateTime,
): string | null {
  if (!task.enabled) return null;
  // Decoded intervals can overflow DateTime; unrepresentable occurrences have no next run.
  try {
    const next = nextScheduledRunAt(task.schedule, from);
    return next !== null && Number.isFinite(DateTime.toEpochMillis(next)) ? iso(next) : null;
  } catch {
    return null;
  }
}

/**
 * A one-time task counts from the run's start, so a manual run before its time does not use it up.
 */
function nextRunAfterRun(
  task: Pick<ScheduledTask, "enabled" | "schedule" | "lastRunAt" | "eventSource">,
  now: DateTime.DateTime,
  continuePoll = false,
): string | null {
  const startedAt =
    task.schedule.type === "once" && task.lastRunAt !== null
      ? DateTime.make(task.lastRunAt)
      : Option.none();
  const next = nextRunAt(
    task,
    Option.getOrElse(startedAt, () => now),
  );
  return (
    next ??
    (continuePoll && task.enabled && task.schedule.type === "once" && task.eventSource != null
      ? iso(DateTime.addDuration(now, ONCE_POLL_RETRY_MS))
      : null)
  );
}

/** An enabled one-time task with a past time would never run, so saving it is an error. */
function requireFutureOnce(
  task: Pick<ScheduledTask, "enabled" | "schedule">,
  now: DateTime.DateTime,
  taskId: ScheduledTaskId,
) {
  return task.enabled && task.schedule.type === "once" && nextRunAt(task, now) === null
    ? taskError("The run time has passed. Pick a time in the future.", { taskId })
    : Effect.void;
}

function errorMessage(error: unknown): string {
  const failure = Cause.isCause(error) ? Cause.squash(error) : error;
  return failure instanceof Error ? failure.message : String(failure);
}

function pendingFailureReason(cause: Cause.Cause<unknown>): string {
  const failure = Cause.squash(cause);
  return isPendingDeliverySkipped(failure) ? failure.reason : errorMessage(failure);
}

function dispatchErrorMessage(cause: Cause.Cause<unknown>): string {
  const failure = Cause.squash(cause);
  // Direct orchestration refusals are user-facing; nested defects can contain private data.
  return isOrchestratorDispatchError(failure) && typeof failure.cause === "string"
    ? (userFacingDispatchErrorMessage(failure.cause) ?? errorMessage(failure))
    : errorMessage(failure);
}

function webhookPath(taskId: string, token: string): string {
  return `${WEBHOOK_ROUTE_PREFIX}/${encodeURIComponent(taskId)}/${token}`;
}

function webhookEndpoint(
  row: Pick<ScheduledTaskRow, "task_id" | "webhook_token" | "webhook_secret">,
  origin: WebhookOrigin | null,
): ScheduledTask["webhook"] {
  if (row.webhook_token === null) return undefined;
  const base = origin?.relayHookBaseUrl ?? null;
  return {
    path: webhookPath(row.task_id, row.webhook_token),
    url: base === null ? null : `${base}/${encodeURIComponent(row.task_id)}/${row.webhook_token}`,
    hasSecret: row.webhook_secret !== null,
  };
}

// Runs per task row; list and lookup operations already own the span.
const decodeRow = Effect.fnUntraced(
  function* (row: ScheduledTaskRow, origin: WebhookOrigin | null = null) {
    const schedule = yield* decodeScheduleJson(row.schedule_json);
    const webhook = schedule.type === "webhook" ? webhookEndpoint(row, origin) : undefined;
    const workspaceStrategy = yield* decodeWorkspaceStrategyJson(row.workspace_strategy_json);
    const modelSelection = yield* decodeModelSelectionJson(row.model_selection_json);
    const pipeline = parseEventPipelineJson(row.event_pipeline_json);
    return yield* decodeTask({
      id: row.task_id,
      title: row.title,
      prompt: row.prompt,
      enabled: row.enabled === 1,
      schedule,
      projectId: row.project_id,
      threadId: row.thread_id,
      threadMode: row.thread_mode,
      workspaceStrategy,
      modelSelection,
      runtimeMode: row.runtime_mode,
      interactionMode: row.interaction_mode,
      createdBy: row.created_by,
      creationSource: row.creation_source,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      nextRunAt: row.next_run_at,
      lastRunAt: row.last_run_at,
      lastRunStatus: row.last_run_status,
      lastRunError: row.last_run_error,
      runCount: row.run_count,
      ...(webhook === undefined ? {} : { webhook }),
      ...(pipeline.eventSource !== undefined ? { eventSource: pipeline.eventSource } : {}),
      ...(pipeline.eventFilters !== undefined ? { eventFilters: pipeline.eventFilters } : {}),
      ...(pipeline.eventFilterCombinator !== undefined
        ? { eventFilterCombinator: pipeline.eventFilterCombinator }
        : {}),
      ...(pipeline.cooldownSeconds !== undefined
        ? { cooldownSeconds: pipeline.cooldownSeconds }
        : {}),
      ...(pipeline.semanticGate !== undefined ? { semanticGate: pipeline.semanticGate } : {}),
      ...(pipeline.targetBotId !== undefined ? { targetBotId: pipeline.targetBotId } : {}),
      ...(pipeline.botActionTier !== undefined ? { botActionTier: pipeline.botActionTier } : {}),
    });
  },
  (effect, row, _origin?) =>
    effect.pipe(
      Effect.mapError((cause) => {
        const taskId = decodeTaskId(row.task_id);
        return taskError("Could not decode schedule task row.", {
          ...(Option.isSome(taskId) ? { taskId: taskId.value } : {}),
          cause,
        });
      }),
    ),
);

export const listDueTasks = Effect.fn("ScheduledTaskService.listDueTasks")(function* (
  now: DateTime.DateTime,
) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<ScheduledTaskRow>`
    SELECT * FROM scheduled_tasks
    WHERE enabled = 1 AND next_run_at IS NOT NULL
      AND next_run_at <= ${iso(now)} AND last_run_status <> 'running'
    ORDER BY next_run_at ASC, task_id ASC
  `.pipe(NodeSqliteClient.readOnly);
  const tasks: ScheduledTask[] = [];
  for (const row of rows) {
    const decoded = yield* Effect.result(decodeRow(row));
    if (Result.isSuccess(decoded)) {
      const task = decoded.success;
      // next_run_at is freeform; skip unparseable values before they defect the poll.
      if (task.nextRunAt === null || Option.isSome(DateTime.make(task.nextRunAt))) {
        tasks.push(task);
      } else {
        yield* Effect.logWarning("Skipping schedule task row with invalid next_run_at", {
          taskId: row.task_id,
        });
      }
    } else {
      yield* Effect.logWarning("Skipping undecodable schedule task row", {
        taskId: row.task_id,
        cause: decoded.failure,
      });
    }
  }
  return tasks;
});

export const layer = Layer.effect(
  ScheduledTaskService,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const random = yield* SecureRandom.SecureRandom;
    const digest = yield* Digest.Digest;
    const mac = yield* Mac.Mac;
    const threadLaunch = yield* ThreadLaunchService.ThreadLaunchService;
    const threadManagement = yield* ThreadManagementService.ThreadManagementService;
    const serviceScope = yield* Effect.scope;
    const managedFolders = yield* ManagedProjectFolders.ManagedProjectFolders;
    const secretRequests = yield* SecretRequests.SecretRequests;
    const scheduler = yield* Scheduler.Scheduler;
    const readWebhookOrigin = yield* ScheduledTaskWebhookOrigin;
    const managedPolicy = yield* ManagedPolicy.ManagedPolicy;
    const eventSourcePollerOpt = yield* Effect.serviceOption(EventSourcePoller);
    const textGenerationOpt = yield* Effect.serviceOption(TextGeneration.TextGeneration);
    // A folder that is not a Git repository, Scratch included, cannot hold a worktree.
    // Checked at fire time too: rows saved before this fallback, or whose folder has
    // since stopped being a repository, still carry a worktree strategy.
    const resolveWorkspaceStrategy = Effect.fn("ScheduledTaskService.resolveWorkspaceStrategy")(
      function* (projectId: ProjectId, strategy: ScheduledTask["workspaceStrategy"]) {
        return strategy.type === "worktree" &&
          ((yield* managedFolders.isScratchProject(projectId)) ||
            (yield* threadLaunch.isNonGitProject(projectId)))
          ? ({ type: "root" } as const)
          : strategy;
      },
    );
    const webhookPolicyOrganization = ManagedPolicy.deniedBy(managedPolicy, "webhookTasks");
    // Existing webhook tasks stay stored but report why they do not run.
    const webhookPolicyBlock =
      webhookPolicyOrganization === undefined
        ? undefined
        : managedPolicyDeniedMessage(webhookPolicyOrganization, "webhook tasks");
    const withPolicy = (task: ScheduledTask): ScheduledTask =>
      webhookPolicyBlock !== undefined && task.schedule.type === "webhook"
        ? { ...task, blockedByPolicy: webhookPolicyBlock }
        : task;
    const webhookRateWindows = yield* Ref.make<ReadonlyMap<ScheduledTaskId, RateWindow>>(new Map());
    const webhookRejectedRateWindows = yield* Ref.make<ReadonlyMap<ScheduledTaskId, RateWindow>>(
      new Map(),
    );
    const webhookDedupeLogWindows = yield* Ref.make<
      ReadonlyMap<ScheduledTaskId, ReadonlyArray<number>>
    >(new Map());
    const pendingInFlight = yield* Ref.make<ReadonlySet<string>>(new Set());
    const webhookFilteredLogWindows = yield* Ref.make<
      ReadonlyMap<ScheduledTaskId, ReadonlyArray<number>>
    >(new Map());
    const activeRuns = yield* Ref.make<ReadonlySet<ScheduledTaskId>>(new Set());
    const promptResolvers = new Map<string, ScheduledTaskPromptResolver>();
    const registerPromptResolver = (taskIdPrefix: string, resolver: ScheduledTaskPromptResolver) =>
      Effect.sync(() => {
        promptResolvers.set(taskIdPrefix, resolver);
      });
    let botEventRouter:
      | ((input: BotEventRouteInput) => Effect.Effect<BotEventRouteResult, BotEventRouteError>)
      | null = null;
    const registerBotEventRouter = (
      router: (input: BotEventRouteInput) => Effect.Effect<BotEventRouteResult, BotEventRouteError>,
    ) =>
      Effect.sync(() => {
        botEventRouter = router;
      });
    let gateModelResolver: GateModelResolver | null = null;
    const registerGateModelResolver = (resolver: GateModelResolver) =>
      Effect.sync(() => {
        gateModelResolver = resolver;
      });
    // Notifications re-emit the full list; slow subscribers need only the newest dirty signal.
    const changesPubSub = yield* PubSub.sliding<void>(1);
    const dueTasks = DueHint.make();
    const pendingEvents = DueHint.make();
    // Every scheduled_tasks write that can change next_run_at, enabled or run state notifies.
    const notifyChanged = dueTasks.invalidate.pipe(
      Effect.andThen(PubSub.publish(changesPubSub, undefined)),
      Effect.asVoid,
    );

    const selectAllRows = () =>
      sql<ScheduledTaskRow>`
      SELECT
        task_id,
        title,
        prompt,
        enabled,
        schedule_json,
        project_id,
        thread_id,
        thread_mode,
        workspace_strategy_json,
        model_selection_json,
        runtime_mode,
        interaction_mode,
        created_by,
        creation_source,
        created_at,
        updated_at,
        next_run_at,
        last_run_at,
        last_run_status,
        last_run_error,
        run_count,
        webhook_token,
        webhook_secret,
        event_pipeline_json,
        poll_source_revision,
        last_triggered_at
      FROM scheduled_tasks
      -- Not updated_at: toggles, runs and edits rewrite it, and clients render
      -- this order as-is, so rows would move under the pointer.
      ORDER BY created_at DESC, task_id ASC
    `.pipe(NodeSqliteClient.readOnly);

    const listRows = Effect.fn("ScheduledTaskService.listRows")(function* () {
      const rows = yield* selectAllRows();
      const origin = yield* readWebhookOrigin;
      return yield* Effect.forEach(
        rows,
        (row) => decodeRow(row, origin).pipe(Effect.map(withPolicy)),
        { concurrency: 1 },
      );
    });

    const getRows = (id: ScheduledTaskId) =>
      sql<ScheduledTaskRow>`
      SELECT
        task_id,
        title,
        prompt,
        enabled,
        schedule_json,
        project_id,
        thread_id,
        thread_mode,
        workspace_strategy_json,
        model_selection_json,
        runtime_mode,
        interaction_mode,
        created_by,
        creation_source,
        created_at,
        updated_at,
        next_run_at,
        last_run_at,
        last_run_status,
        last_run_error,
        run_count,
        webhook_token,
        webhook_secret,
        event_pipeline_json,
        poll_source_revision,
        last_triggered_at
      FROM scheduled_tasks
      WHERE task_id = ${id}
    `.pipe(NodeSqliteClient.readOnly);

    const findTaskRow = (id: ScheduledTaskId) =>
      getRows(id).pipe(
        Effect.map(([row]) => row),
        Effect.mapError((cause) =>
          taskError("Could not load schedule task.", { taskId: id, cause }),
        ),
      );

    const findTask = Effect.fn("ScheduledTaskService.findTask")(function* (id: ScheduledTaskId) {
      const row = yield* findTaskRow(id);
      if (row === undefined) return null;
      return withPolicy(yield* decodeRow(row, yield* readWebhookOrigin));
    });

    const findWebhookCredentials = (id: ScheduledTaskId) =>
      getRows(id).pipe(
        Effect.map((rows) =>
          rows[0] === undefined
            ? null
            : { token: rows[0].webhook_token, secret: rows[0].webhook_secret },
        ),
        Effect.mapError((cause) =>
          taskError("Could not load schedule task.", { taskId: id, cause }),
        ),
      );

    const newWebhookToken = random.randomBytes(32).pipe(
      Effect.map((bytes) => Buffer.from(bytes).toString("base64url")),
      Effect.mapError((cause) => taskError("Could not generate webhook token.", { cause })),
    );

    const loadTask = Effect.fn("ScheduledTaskService.loadTask")(function* (id: ScheduledTaskId) {
      const task = yield* findTask(id);
      if (task === null) {
        return yield* taskError("Schedule task not found.", { taskId: id });
      }
      return task;
    });

    // Run transitions own run-state columns; settings saves must not overwrite them.
    // Check existence in the write so edits cannot undo concurrent deletion.
    const saveTask = (
      task: ScheduledTask,
      requireExisting: boolean,
      /** The schedule this save read, when it left the schedule unchanged. */
      keptSchedule: ScheduledTask["schedule"] | null,
      /** The thread this save unbinds; any other stored thread is kept. */
      unboundThreadId: ThreadId | null,
      webhook: {
        readonly token: string | null;
        readonly secret: string | null;
        readonly secretChanged: boolean;
      },
    ) =>
      sql<{ task_id: string }>`
        INSERT INTO scheduled_tasks (
          task_id,
          title,
          prompt,
          enabled,
          schedule_json,
          project_id,
          thread_id,
          thread_mode,
          workspace_strategy_json,
          model_selection_json,
          runtime_mode,
          interaction_mode,
          created_by,
          creation_source,
          created_at,
          updated_at,
          next_run_at,
          last_run_at,
          last_run_status,
          last_run_error,
          run_count,
          webhook_token,
          webhook_secret,
          event_pipeline_json
        )
        SELECT
          ${task.id},
          ${task.title},
          ${task.prompt},
          ${task.enabled ? 1 : 0},
          ${JSON.stringify(task.schedule)},
          ${task.projectId},
          ${task.threadId},
          ${scheduledTaskThreadMode(task)},
          ${JSON.stringify(task.workspaceStrategy)},
          ${JSON.stringify(task.modelSelection)},
          ${task.runtimeMode},
          ${task.interactionMode},
          ${task.createdBy},
          ${task.creationSource},
          ${task.createdAt},
          ${task.updatedAt},
          ${task.nextRunAt},
          ${task.lastRunAt},
          ${task.lastRunStatus},
          ${task.lastRunError},
          ${task.runCount},
          ${webhook.token},
          ${webhook.secret},
          ${encodeEventPipelineJson(task)}
        WHERE ${requireExisting ? 0 : 1} = 1
           OR EXISTS (SELECT 1 FROM scheduled_tasks WHERE task_id = ${task.id})
        ON CONFLICT (task_id)
        DO UPDATE SET
          title = excluded.title,
          prompt = excluded.prompt,
          enabled = excluded.enabled,
          schedule_json = excluded.schedule_json,
          project_id = excluded.project_id,
          -- A first run may bind the thread while this save is in flight, so a save
          -- without a thread keeps any thread but the one it unbinds.
          thread_id = CASE
            WHEN excluded.thread_mode = 'new_thread' THEN NULL
            WHEN excluded.project_id != scheduled_tasks.project_id THEN excluded.thread_id
            ELSE COALESCE(excluded.thread_id, NULLIF(scheduled_tasks.thread_id, ${unboundThreadId}))
          END,
          thread_mode = excluded.thread_mode,
          workspace_strategy_json = excluded.workspace_strategy_json,
          model_selection_json = excluded.model_selection_json,
          runtime_mode = excluded.runtime_mode,
          interaction_mode = excluded.interaction_mode,
          updated_at = excluded.updated_at,
          -- Keep a next_run_at that a finishing run moved during this save, unless
          -- another edit changed the schedule or enabled state meanwhile.
          next_run_at = CASE
            WHEN ${keptSchedule === null ? 0 : 1} = 1
              AND scheduled_tasks.schedule_json IN (
                excluded.schedule_json,
                ${keptSchedule === null ? null : JSON.stringify(keptSchedule)}
              )
              AND scheduled_tasks.enabled = excluded.enabled
            THEN scheduled_tasks.next_run_at
            ELSE excluded.next_run_at
          END,
          -- Only rotate changes a live token, so a save racing a rotation
          -- cannot bring the old URL back.
          webhook_token = CASE
            WHEN excluded.webhook_token IS NULL THEN NULL
            ELSE COALESCE(scheduled_tasks.webhook_token, excluded.webhook_token)
          END,
          webhook_secret = CASE
            WHEN ${webhook.secretChanged ? 1 : 0} = 1 THEN excluded.webhook_secret
            ELSE scheduled_tasks.webhook_secret
          END,
          event_pipeline_json = excluded.event_pipeline_json
        RETURNING task_id
      `.pipe(
        Effect.mapError((cause) =>
          taskError("Could not save schedule task.", { taskId: task.id, cause }),
        ),
        Effect.flatMap((rows) =>
          rows.length > 0
            ? Effect.void
            : taskError("Schedule task not found.", { taskId: task.id }),
        ),
      );

    const deleteRow = (id: ScheduledTaskId) =>
      sql
        .withTransaction(
          Effect.gen(function* () {
            yield* sql`DELETE FROM event_source_state WHERE source_id = ${`task:${id}`}`;
            yield* sql`DELETE FROM scheduled_task_webhook_deliveries WHERE task_id = ${id}`;
            yield* sql`DELETE FROM scheduled_tasks WHERE task_id = ${id}`;
          }),
        )
        .pipe(
          Effect.mapError((cause) =>
            taskError("Could not delete schedule task.", { taskId: id, cause }),
          ),
        );

    const markRunning = (
      task: ScheduledTask,
      startedAtIso: string,
      webhookDeliveryId?: string,
      pollSourceRevision?: number,
    ) =>
      sql<{ task_id: string }>`
        UPDATE scheduled_tasks
        SET updated_at = ${startedAtIso},
            last_run_at = ${startedAtIso},
            last_run_webhook_delivery_id = ${webhookDeliveryId ?? null},
            last_run_status = 'running',
            last_run_error = NULL
        WHERE task_id = ${task.id} AND created_at = ${task.createdAt}
          ${pollSourceRevision === undefined ? sql`` : sql`AND poll_source_revision = ${pollSourceRevision}`}
        RETURNING task_id
      `.pipe(
        Effect.mapError((cause) =>
          taskError("Could not mark schedule task as running.", { taskId: task.id, cause }),
        ),
        Effect.flatMap((rows) =>
          rows.length > 0
            ? Effect.void
            : taskError("The schedule task changed before the run started.", { taskId: task.id }),
        ),
      );

    const markCompleted = (input: {
      readonly id: ScheduledTaskId;
      readonly completedAtIso: string;
      readonly nextRunAtIso: string | null;
      readonly status: "succeeded" | "failed";
      readonly error: string | null;
      readonly startedAtIso: string;
      readonly keepNextRunAt?: boolean;
      readonly countRun?: boolean;
    }) =>
      sql`
        UPDATE scheduled_tasks
        SET updated_at = ${input.completedAtIso},
            next_run_at = ${input.keepNextRunAt === true ? sql`next_run_at` : input.nextRunAtIso},
            last_run_status = ${input.status},
            last_run_error = ${input.error},
            run_count = run_count + ${input.countRun === false ? 0 : 1}
        WHERE task_id = ${input.id}
          AND last_run_status = 'running'
          AND last_run_at = ${input.startedAtIso}
        RETURNING task_id
      `.pipe(
        Effect.map((rows) => rows.length > 0),
        Effect.mapError((cause) =>
          taskError("Could not record schedule task run.", { taskId: input.id, cause }),
        ),
      );

    // A failure between markRunning and markCompleted must still write a terminal record:
    // runDueTasks skips 'running' rows forever, and the dispatch may already have gone out,
    // so next_run_at must advance. Pending webhook attempts count only with their completion.
    const releaseStuckRun = Effect.fn("ScheduledTaskService.releaseStuckRun")(
      function* (
        task: ScheduledTask,
        startedAtIso: string,
        message: string,
        pending?: { readonly deliveryId: string; readonly kind: "webhook" | "poll" },
        pollSourceRevision?: number,
      ) {
        const now = yield* localNow;
        const reread = yield* Effect.result(findTask(task.id));
        if (Result.isSuccess(reread) && reread.success === null) return;
        const source = Result.isSuccess(reread) && reread.success !== null ? reread.success : task;
        yield* sql`
          UPDATE scheduled_tasks
          SET last_run_status = 'failed',
              last_run_error = ${message},
              next_run_at = CASE WHEN ${pending?.kind === "poll" ? 1 : 0} = 1
                OR poll_source_revision != COALESCE(${pollSourceRevision ?? null}, poll_source_revision)
                THEN next_run_at ELSE ${nextRunAfterRun({ ...source, lastRunAt: startedAtIso }, now, true)} END,
              updated_at = ${iso(now)},
              run_count = run_count + CASE WHEN EXISTS (
                SELECT 1 FROM scheduled_task_webhook_pending
                WHERE delivery_id = ${pending?.deliveryId ?? null} AND state = 'running'
              ) THEN 0 ELSE 1 END
          WHERE task_id = ${task.id} AND last_run_status = 'running' AND last_run_at = ${startedAtIso}
        `;
        yield* notifyChanged;
      },
      (effect, task) =>
        effect.pipe(
          Effect.catch((cause) =>
            Effect.logWarning("Could not release stuck schedule task run", {
              taskId: task.id,
              cause,
            }),
          ),
        ),
    );

    // Reads every run row but only the queued runs' messages, so the cost per
    // due interval tracks the thread's run count, not its transcript.
    const queuedOccurrence = Effect.fn("ScheduledTaskService.queuedOccurrence")(function* (
      taskId: ScheduledTaskId,
      threadId: ThreadId,
    ) {
      const { runs } = yield* threadManagement.getThreadRecords(threadId, ["runs"]);
      const queued = runs.filter((run) => run.status === "queued");
      if (queued.length === 0) return null;
      const queuedMessageIds = new Set(queued.map((run) => run.userMessageId));
      const { messages } = yield* threadManagement.getThreadRecords(threadId, ["messages"], {
        messageIds: [...queuedMessageIds],
      });
      const taskMessageIds = new Set(
        messages
          .filter((message) => message.scheduledTaskId === taskId)
          .map((message) => message.id),
      );
      const occurrences = queued.filter((run) => taskMessageIds.has(run.userMessageId));
      return occurrences.some((run) => run.queueHeld === true)
        ? "held"
        : occurrences.length > 0
          ? "queued"
          : null;
    });

    const writeThreadBinding = (task: ScheduledTask, threadId: ThreadId) => sql`
      UPDATE scheduled_tasks SET thread_id = ${threadId}
      WHERE task_id = ${task.id} AND created_at = ${task.createdAt}
        AND project_id = ${task.projectId}
        AND thread_id IS NULL AND thread_mode != 'new_thread'
    `;

    // A thread deleted before the binding landed already ran its task cleanup, so apply that
    // cleanup here; a later deletion finds the binding. An unconfirmed lookup keeps the binding.
    const cleanDeletedThreadBinding = Effect.fn("ScheduledTaskService.cleanDeletedThreadBinding")(
      function* (threadId: ThreadId) {
        const shell = yield* threadManagement.getThreadShell(threadId);
        if (shell === null || shell.deletedAt != null) yield* deleteForThread(threadId);
      },
      Effect.catchCause((cause) =>
        Effect.logWarning("Could not check a scheduled task's first thread.", cause),
      ),
    );
    const bindThread = Effect.fn("ScheduledTaskService.bindThread")(
      function* (task: ScheduledTask, threadId: ThreadId) {
        yield* writeThreadBinding(task, threadId);
        yield* cleanDeletedThreadBinding(threadId);
      },
      Effect.catchCause((cause) =>
        Effect.logWarning("Could not bind a scheduled task to its first thread.", cause),
      ),
    );

    // A dispatch is recorded once the message is accepted; the provider can still
    // reject the turn after that, so follow the run and record its failure. A one-time
    // task whose turn completed at or after its runAt is spent, so it is removed; its
    // thread stays. A paused task always has a NULL next_run_at, so that alone proves nothing.
    const recordRunOutcome = Effect.fn("ScheduledTaskService.recordRunOutcome")(function* (
      taskId: ScheduledTaskId,
      startedAtIso: string,
      threadId: ThreadId,
      messageId: MessageId,
    ) {
      const shell = yield* threadManagement.getThreadShell(threadId);
      if (shell === null) return;
      const thread = { projectId: shell.projectId, threadId };
      const { runs } = yield* threadManagement.getProjectThreadRecords(thread, ["runs"]);
      const dispatched = runs.find((run) => run.userMessageId === messageId);
      if (dispatched === undefined) return;
      const { run } = yield* threadManagement.waitForThread({
        ...thread,
        runId: dispatched.id,
        timeoutMs: RUN_OUTCOME_WAIT_MS,
      });
      if (run === null || !ThreadManagementService.isTerminalRunStatus(run.status)) return;
      if (run.status === "completed") {
        const removed = yield* sql`
          DELETE FROM scheduled_tasks
          WHERE task_id = ${taskId} AND last_run_at = ${startedAtIso}
            AND last_run_status = 'succeeded' AND next_run_at IS NULL
            AND json_extract(schedule_json, '$.type') = 'once'
            AND julianday(last_run_at) >= julianday(json_extract(schedule_json, '$.runAt'))
            AND NOT EXISTS (SELECT 1 FROM scheduled_task_webhook_pending p
              WHERE p.task_id = scheduled_tasks.task_id AND p.coalesce_key = ${POLL_COOLDOWN_KEY}
                AND p.state IN ('pending', 'dispatching', 'running'))
          RETURNING task_id
        `;
        if (removed.length > 0) yield* notifyChanged;
        return;
      }
      // Only the run's failed errors feed latestRootProviderFailure; a long-lived task
      // thread holds tens of thousands of items.
      const { turnItems, messages } = yield* threadManagement.getProjectThreadRecords(
        thread,
        ["turnItems", "messages"],
        {
          messageIds: [messageId],
          turnItemRunId: run.id,
          turnItemTypes: ["error"],
          turnItemStatuses: ["failed"],
        },
      );
      // A queued message promoted to a steer cancels its run and joins the active one.
      if (
        run.status === "cancelled" &&
        messages.find((message) => message.id === messageId)?.runId !== run.id
      )
        return;
      const error =
        latestRootProviderFailure(run, turnItems)?.message ?? UNSUCCESSFUL_RUN_ERRORS[run.status];
      const updated = yield* sql`
        UPDATE scheduled_tasks
        SET last_run_status = 'failed', last_run_error = ${error}
        WHERE task_id = ${taskId} AND last_run_at = ${startedAtIso}
          AND (last_run_status = 'succeeded'
            OR (last_run_status = 'failed' AND last_run_error = ${HELD_OCCURRENCE_ERROR}))
        RETURNING task_id
      `;
      if (updated.length > 0) yield* notifyChanged;
    });

    const recordPipelineAudit = Effect.fn("ScheduledTaskService.recordPipelineAudit")(
      function* (input: {
        readonly taskId: ScheduledTaskId;
        readonly receivedAt: string;
        readonly outcome: ScheduledTaskWebhookDeliveryOutcome;
        readonly body?: string;
        readonly renderedPrompt?: string | null;
        readonly error?: string | null;
        readonly method?: string;
      }) {
        yield* Effect.gen(function* () {
          const uuid = yield* random.uuidV4();
          const deliveryId = `event:${uuid}`;
          const bodyText = input.body ?? "";
          const bodyBytes = Buffer.byteLength(bodyText, "utf8");
          const truncated = bodyBytes > WEBHOOK_DELIVERY_LOG_BODY_LIMIT;
          const loggedBody = truncated
            ? bodyText.slice(0, WEBHOOK_DELIVERY_LOG_BODY_LIMIT)
            : bodyText;
          yield* sql`
          INSERT INTO scheduled_task_webhook_deliveries (
            delivery_id, task_id, received_at, method, query, headers_json, body,
            body_bytes, body_truncated, outcome, signature_verified,
            missing_fields_json, rendered_prompt, error
          )
          SELECT
            ${deliveryId}, ${input.taskId}, ${input.receivedAt}, ${input.method ?? "EVENT"},
            '', '{}', ${loggedBody},
            ${bodyBytes}, ${truncated ? 1 : 0}, ${input.outcome},
            0, '[]',
            ${input.renderedPrompt == null ? null : loggedWebhookPrompt(input.renderedPrompt)},
            ${input.error ?? null}
          WHERE EXISTS (SELECT 1 FROM scheduled_tasks WHERE task_id = ${input.taskId})
        `;
        }).pipe(Effect.ignore);
      },
    );

    const updateDeliveryOutcome = (
      deliveryId: string,
      outcome: ScheduledTaskWebhookDeliveryOutcome,
      error?: string | null,
    ) =>
      sql`
        UPDATE scheduled_task_webhook_deliveries
        SET outcome = ${outcome}, error = ${error ?? null}
        WHERE delivery_id = ${deliveryId}
      `;

    const resolveGateModel = Effect.fn("ScheduledTaskService.resolveGateModel")(function* (
      task: ScheduledTask,
    ) {
      const explicitSelection = task.semanticGate?.modelSelection ?? null;
      if (task.targetBotId != null && gateModelResolver !== null) {
        const botModel = yield* gateModelResolver(task.targetBotId, explicitSelection);
        if (botModel !== null) return { modelSelection: botModel, allowModelFallback: false };
      }
      return { modelSelection: explicitSelection ?? task.modelSelection };
    });

    const cooldownEndsAt = Effect.fn("ScheduledTaskService.cooldownEndsAt")(function* (
      task: ScheduledTask,
    ) {
      const seconds = cooldownSecondsFor(task);
      if (seconds == null || seconds <= 0) return null;
      const [row] = yield* sql<{ last_triggered_at: string | null }>`
        SELECT last_triggered_at FROM scheduled_tasks WHERE task_id = ${task.id} LIMIT 1
      `.pipe(NodeSqliteClient.readOnly);
      const last = row?.last_triggered_at == null ? NaN : Date.parse(row.last_triggered_at);
      return Number.isFinite(last) ? last + seconds * 1000 : null;
    });

    const recordTriggered = Effect.fn("ScheduledTaskService.recordTriggered")(function* (
      task: ScheduledTask,
      startedAt: DateTime.DateTime,
    ) {
      yield* sql`UPDATE scheduled_tasks SET last_triggered_at = ${iso(startedAt)} WHERE task_id = ${task.id}`;
      const seconds = cooldownSecondsFor(task);
      if (task.schedule.type !== "webhook" || seconds == null || seconds <= 0) return;
      const start = DateTime.toEpochMillis(startedAt);
      const due = start + seconds * 1000;
      // Requests admitted during dispatch could not yet see the cooldown in last_triggered_at.
      yield* sql`UPDATE scheduled_task_webhook_pending SET due_at = ${due}
        WHERE task_id = ${task.id} AND state IN ('pending', 'dispatching') AND due_at > ${due}
          AND json_extract(request_json, '$.acceptedAt') BETWEEN ${start} AND ${due}`;
    });

    const pollQueue = (taskId: ScheduledTaskId) =>
      sql<{
        count: number;
        last_due_at: number | null;
      }>`SELECT COUNT(*) AS count, MAX(due_at) AS last_due_at
        FROM scheduled_task_webhook_pending WHERE task_id = ${taskId} AND coalesce_key = ${POLL_COOLDOWN_KEY}
          AND state IN ('pending', 'dispatching', 'running')`.pipe(
        NodeSqliteClient.readOnly,
        Effect.map(([queue]) => queue),
      );

    const hasPendingPoll = (taskId: ScheduledTaskId) =>
      pollQueue(taskId).pipe(Effect.map((queue) => (queue?.count ?? 0) > 0));

    const enqueuePoll = Effect.fn("ScheduledTaskService.enqueuePoll")(function* (
      task: ScheduledTask,
      prompt: string,
      sourceRevision: number,
      dueAt: number,
      state: "dispatching" | "running",
    ) {
      const tail = state === "dispatching" ? (yield* pollQueue(task.id))?.last_due_at : null;
      const deliveryId = `poll:${yield* random.uuidV4()}`;
      yield* sql`INSERT INTO scheduled_task_webhook_pending (delivery_id, task_id, coalesce_key, due_at, task_json, request_json, delivery_ids_json, state)
        VALUES (${deliveryId}, ${task.id}, ${POLL_COOLDOWN_KEY}, ${Math.max(dueAt, tail ?? dueAt)}, ${yield* encodePendingTask(task)}, ${encodePollPrompt({ prompt, sourceRevision })}, json_array(${deliveryId}), ${state})`;
      return deliveryId;
    });

    const incrementPollAttempts = sql`json_set(request_json, '$.attempts', COALESCE(json_extract(request_json, '$.attempts'), 0) + 1)`;

    const runTask = Effect.fn("ScheduledTaskService.runTask")(function* (
      task: ScheduledTask,
      trigger: "scheduled" | "manual" | "webhook",
      pending?: PendingDeliverySource & {
        readonly deliveryId: string;
        readonly prompt: string;
        readonly recovering: boolean;
      },
    ) {
      // Read before reserving: nothing between the reservation and its release may fail.
      const startedAt = yield* localNow;
      const startedAtIso = iso(startedAt);
      let pollSourceRevision: number | undefined;
      let immediatePollDeliveryId: string | undefined;
      const run = Effect.gen(function* () {
        // Re-read stale poll snapshots so deleted, paused or postponed tasks cannot fire.
        const activeRow = yield* findTaskRow(task.id);
        if (activeRow === undefined) {
          if (pending !== undefined) {
            return yield* new PendingDeliverySkipped({
              reason: "The task was deleted before this delivery ran.",
            });
          }
          if (trigger !== "scheduled") {
            return yield* taskError("Schedule task not found.", { taskId: task.id });
          }
          return { task, threadId: null, dispatchFailed: false };
        }
        const currentTask = withPolicy(yield* decodeRow(activeRow, yield* readWebhookOrigin));
        const sourceRevision = activeRow.poll_source_revision;
        const active =
          pending?.recovering === true
            ? {
                ...currentTask,
                targetBotId: task.targetBotId ?? null,
                botActionTier: task.botActionTier ?? null,
                semanticGate: task.semanticGate ?? null,
              }
            : currentTask;
        if (
          pending !== undefined &&
          (yield* sql`SELECT 1 FROM scheduled_task_webhook_pending WHERE delivery_id = ${pending.deliveryId} AND state = 'completed'`.pipe(
            NodeSqliteClient.readOnly,
          )).length > 0
        )
          return {
            task: { ...active, lastRunStatus: "succeeded" as const },
            threadId: null,
            dispatchFailed: false,
          };
        const parsedNextRunAt =
          active.nextRunAt === null ? Option.none() : DateTime.make(active.nextRunAt);
        if (
          trigger === "scheduled" &&
          pending === undefined &&
          (!active.enabled ||
            Option.isNone(parsedNextRunAt) ||
            DateTime.toEpochMillis(parsedNextRunAt.value) > DateTime.toEpochMillis(startedAt))
        ) {
          return { task: active, threadId: null, dispatchFailed: false };
        }
        if (pending === undefined && trigger === "manual" && active.schedule.type === "webhook") {
          return yield* taskError("Webhook tasks run when their URL receives a request.", {
            taskId: active.id,
          });
        }
        const queuedPolls =
          pending === undefined && active.eventSource != null
            ? yield* pollQueue(active.id)
            : undefined;
        if ((queuedPolls?.count ?? 0) >= WEBHOOK_MAX_QUEUED_PER_TASK) {
          if (trigger === "manual") {
            return yield* taskError("The poll event queue is full.", { taskId: active.id });
          }
          return { task: active, threadId: null, dispatchFailed: false };
        }
        // A thread that stays busy would otherwise collect one copy of the
        // prompt per interval. A failed read falls through to the normal send.
        if (
          trigger === "scheduled" &&
          pending === undefined &&
          active.eventSource == null &&
          active.schedule.type !== "once" &&
          active.threadId !== null
        ) {
          const occurrence = yield* queuedOccurrence(
            active.id,
            ThreadId.make(active.threadId),
          ).pipe(Effect.orElseSucceed(() => null));
          if (occurrence !== null) {
            yield* rescheduleMissedRun(
              active,
              startedAt,
              "previous occurrence still queued",
              occurrence === "held" ? HELD_OCCURRENCE_ERROR : undefined,
            );
            return { task: active, threadId: null, dispatchFailed: false };
          }
        }
        // The pending worker waits while the task is paused. A deleted or replaced trigger is stale.
        if (pending !== undefined) {
          const sourceChanged =
            pending.kind === "webhook"
              ? active.schedule.type !== "webhook"
              : active.schedule.type === "webhook" ||
                active.eventSource == null ||
                pending.sourceRevision !== sourceRevision ||
                !samePollSource(active, task);
          const reason =
            active.createdAt !== task.createdAt
              ? "The task was replaced before this delivery ran."
              : sourceChanged
                ? "The task's trigger changed before this delivery ran."
                : pending.kind === "webhook" && webhookPolicyBlock !== undefined
                  ? webhookPolicyBlock
                  : null;
          if (reason !== null) return yield* new PendingDeliverySkipped({ reason });
          if (!active.enabled) return yield* new PendingDeliveryBusy();
        }

        const deliveryFireKey = (delivery: NonNullable<typeof pending>) =>
          `${active.id}:${delivery.kind}:${delivery.deliveryId}`;
        const fireKey =
          pending === undefined
            ? `${active.id}:${DateTime.toEpochMillis(startedAt)}:${trigger}`
            : deliveryFireKey(pending);
        let commandId = CommandId.make(`scheduled-task:${fireKey}`);
        let messageId = MessageId.make(`scheduled-task-message:${fireKey}`);
        const matchingResolver =
          pending === undefined
            ? [...promptResolvers.entries()].find(([prefix]) => active.id.startsWith(prefix))?.[1]
            : undefined;
        const resolved = matchingResolver
          ? yield* matchingResolver(active, {
              startedAtIso,
              trigger,
              commandId,
              messageId,
            }).pipe(
              Effect.catchCause((cause) =>
                Effect.logWarning("Scheduled task prompt resolver failed", {
                  taskId: active.id,
                  cause,
                }).pipe(Effect.as(null)),
              ),
            )
          : null;
        if (resolved?.skip === true) {
          if (trigger === "scheduled") {
            yield* rescheduleMissedRun(
              active,
              startedAt,
              resolved.skipReason ?? "skipped by handler",
            );
          }
          return { task: active, threadId: null, dispatchFailed: false };
        }

        const initialDelivery = pending;
        pollSourceRevision =
          active.schedule.type !== "webhook" && active.eventSource != null
            ? sourceRevision
            : undefined;
        if (initialDelivery === undefined)
          yield* markRunning(active, startedAtIso, undefined, pollSourceRevision);
        else
          yield* sql
            .withTransaction(
              Effect.gen(function* () {
                yield* markRunning(
                  active,
                  startedAtIso,
                  initialDelivery.deliveryId,
                  initialDelivery.kind === "poll" ? sourceRevision : undefined,
                );
                const execution = initialDelivery.recovering
                  ? task
                  : {
                      ...task,
                      targetBotId: active.targetBotId ?? null,
                      botActionTier: active.botActionTier ?? null,
                      semanticGate: active.semanticGate ?? null,
                    };
                yield* sql`UPDATE scheduled_task_webhook_pending SET state = 'running', task_json = ${yield* encodePendingTask(execution)} WHERE delivery_id = ${initialDelivery.deliveryId}`;
              }),
            )
            .pipe(
              Effect.mapError((cause) =>
                taskError("Could not start pending event run.", { taskId: task.id, cause }),
              ),
            );

        yield* notifyChanged;

        let acknowledgePoll: Effect.Effect<void, ScheduledTaskError> = Effect.void;
        let morePollEvents = false;
        const finishWithoutThread = Effect.fn("ScheduledTaskService.finishWithoutThread")(
          function* (
            status: "succeeded" | "failed",
            error: string | null,
            options?: {
              readonly markTriggered?: boolean;
              readonly deferPoll?: { readonly prompt: string; readonly dueAt: number };
              readonly webhookOutcome?: {
                readonly outcome: ScheduledTaskWebhookDeliveryOutcome;
                readonly error?: string | null;
              };
            },
          ) {
            const completedAt = yield* localNow;
            let next: string | null = null;
            const origin = yield* readWebhookOrigin;
            const written = yield* sql
              .withTransaction(
                Effect.gen(function* () {
                  const [row] = yield* getRows(active.id);
                  if (row === undefined) return false;
                  const current = yield* decodeRow(row, origin);
                  const sourceChanged =
                    pollSourceRevision !== undefined &&
                    row.poll_source_revision !== pollSourceRevision;
                  const keepNextRunAt = pending?.kind === "poll" || sourceChanged;
                  next = keepNextRunAt
                    ? current.nextRunAt
                    : nextRunAfterRun(
                        { ...current, lastRunAt: startedAtIso },
                        completedAt,
                        morePollEvents || status === "failed",
                      );
                  const completed = yield* markCompleted({
                    id: active.id,
                    completedAtIso: iso(completedAt),
                    nextRunAtIso: next,
                    status,
                    error,
                    startedAtIso,
                    keepNextRunAt,
                    countRun: status === "succeeded" || pending === undefined,
                  });
                  if (!completed) return false;
                  if (!sourceChanged) yield* acknowledgePoll;
                  if (status === "failed") return true;
                  if (!sourceChanged) {
                    if (options?.deferPoll !== undefined) {
                      yield* enqueuePoll(
                        active,
                        options.deferPoll.prompt,
                        sourceRevision,
                        options.deferPoll.dueAt,
                        "dispatching",
                      );
                    }
                    if (options?.markTriggered === true) yield* recordTriggered(active, startedAt);
                  }
                  if (pending !== undefined) {
                    if (pending.kind === "webhook" && options?.webhookOutcome !== undefined) {
                      yield* updateDeliveryOutcome(
                        pending.deliveryId,
                        options.webhookOutcome.outcome,
                        options.webhookOutcome.error,
                      );
                    }
                    yield* sql`UPDATE scheduled_task_webhook_pending SET state = 'completed' WHERE delivery_id = ${pending.deliveryId}`;
                  }
                  return true;
                }),
              )
              .pipe(
                Effect.mapError((cause) =>
                  isScheduledTaskError(cause)
                    ? cause
                    : taskError("Could not record schedule task completion.", {
                        taskId: active.id,
                        cause,
                      }),
                ),
              );
            if (
              options?.deferPoll !== undefined ||
              (pending?.kind === "webhook" && options?.markTriggered === true)
            )
              yield* pendingEvents.invalidate;
            yield* notifyChanged;
            const latest = (yield* findTask(active.id).pipe(Effect.orElseSucceed(() => null))) ?? {
              ...active,
              updatedAt: iso(completedAt),
              lastRunAt: startedAtIso,
              nextRunAt: next,
              lastRunStatus: status,
              lastRunError: error,
              runCount: active.runCount + (status === "succeeded" || pending === undefined ? 1 : 0),
            };
            return {
              task: latest,
              threadId: null as ThreadId | null,
              dispatchFailed: status === "failed" || (pending !== undefined && !written),
            };
          },
        );

        let resolvedPrompt = resolved?.prompt ?? pending?.prompt ?? active.prompt;

        // Stage 1: Active polling & diff (for non-webhook tasks with eventSource).
        if (pending === undefined && active.eventSource != null) {
          if (Option.isNone(eventSourcePollerOpt)) {
            const msg = "EventSourcePoller service is not available.";
            yield* recordPipelineAudit({
              taskId: active.id,
              receivedAt: startedAtIso,
              outcome: "poll_error",
              method: "POLL",
              error: msg,
            });
            return yield* finishWithoutThread("failed", msg);
          }
          const pollRes = yield* eventSourcePollerOpt.value.poll({
            sourceId: `task:${active.id}`,
            projectId: active.projectId,
            source: toPollConfig(active.eventSource),
          });
          acknowledgePoll = (pollRes.acknowledge ?? Effect.void).pipe(
            Effect.mapError((cause) =>
              taskError("Could not save event source progress.", { taskId: active.id, cause }),
            ),
          );
          if (!pollRes.ok) {
            yield* recordPipelineAudit({
              taskId: active.id,
              receivedAt: startedAtIso,
              outcome: "poll_error",
              method: "POLL",
              error: pollRes.error,
            });
            return yield* finishWithoutThread("failed", pollRes.error);
          }
          morePollEvents = pollRes.hasMore;
          if (pollRes.isBaseline) {
            yield* recordPipelineAudit({
              taskId: active.id,
              receivedAt: startedAtIso,
              outcome: "baseline",
              method: "POLL",
            });
            return yield* finishWithoutThread("succeeded", null);
          }
          if (pollRes.added.length === 0 && pollRes.updated.length === 0) {
            yield* recordPipelineAudit({
              taskId: active.id,
              receivedAt: startedAtIso,
              outcome: "poll_unchanged",
              method: "POLL",
            });
            return yield* finishWithoutThread("succeeded", null);
          }
          const pollPayload = pollFilterPayload(pollRes);
          const failedPollFilter = findFailedTaskEventFilter(active, pollPayload);
          if (failedPollFilter !== null) {
            yield* recordPipelineAudit({
              taskId: active.id,
              receivedAt: startedAtIso,
              outcome: "filtered",
              method: "POLL",
              body: safeJsonStringify(pollPayload),
              error: describeFailedWebhookFilter(failedPollFilter),
            });
            return yield* finishWithoutThread("succeeded", null);
          }
          const diffLines: string[] = [];
          if (pollRes.truncated) {
            diffLines.push("[Truncated: more events exist]");
          }
          if (pollRes.added.length > 0) {
            diffLines.push(
              `Added (${pollRes.added.length}):\n${safeJsonStringify(pollRes.added, 2)}`,
            );
          }
          if (pollRes.updated.length > 0) {
            diffLines.push(
              `Updated (${pollRes.updated.length}):\n${safeJsonStringify(pollRes.updated, 2)}`,
            );
          }
          resolvedPrompt = `${resolvedPrompt}\n\n${diffLines.join("\n\n")}`;
        }

        if (pending === undefined) {
          const startedAtMs = DateTime.toEpochMillis(startedAt);
          const hasSource = active.eventSource != null;
          const cooldown = yield* cooldownEndsAt(active).pipe(
            hasSource ? (effect) => effect : Effect.orElseSucceed(() => null),
          );
          if ((cooldown !== null && cooldown > startedAtMs) || (queuedPolls?.count ?? 0) > 0) {
            yield* recordPipelineAudit({
              taskId: active.id,
              receivedAt: startedAtIso,
              outcome: "cooldown",
              error: hasSource
                ? "The event is queued for later delivery."
                : `Skipped due to cooldown (${active.cooldownSeconds}s).`,
            });
            return yield* finishWithoutThread(
              "succeeded",
              null,
              hasSource
                ? {
                    deferPoll: {
                      prompt: resolvedPrompt,
                      dueAt: Math.max(
                        startedAtMs,
                        cooldown ?? startedAtMs,
                        queuedPolls?.last_due_at ?? startedAtMs,
                      ),
                    },
                  }
                : undefined,
            );
          }
        }

        // Acknowledge a changed poll only with a durable delivery whose identity survives retries.
        if (pending === undefined && active.eventSource != null) {
          const deliveryId = yield* sql
            .withTransaction(
              Effect.gen(function* () {
                const [row] = yield* getRows(active.id);
                if (row === undefined) return null;
                const current = yield* decodeRow(row);
                if (
                  current.enabled !== active.enabled ||
                  current.createdAt !== active.createdAt ||
                  current.schedule.type === "webhook" ||
                  row.poll_source_revision !== sourceRevision
                )
                  return null;
                const now = yield* localNow;
                const next = nextRunAfterRun(current, now, morePollEvents);
                const id = yield* enqueuePoll(
                  active,
                  resolvedPrompt,
                  sourceRevision,
                  DateTime.toEpochMillis(now) + PENDING_RETRY_MS,
                  "running",
                );
                yield* sql`UPDATE scheduled_tasks SET next_run_at = ${next}, last_run_webhook_delivery_id = ${id}
              WHERE task_id = ${active.id}`;
                yield* acknowledgePoll;
                return id;
              }),
            )
            .pipe(
              Effect.mapError((cause) =>
                isScheduledTaskError(cause)
                  ? cause
                  : taskError("Could not save the polled event.", { taskId: active.id, cause }),
              ),
            );
          if (deliveryId === null)
            return yield* finishWithoutThread("failed", "The poll source was changed or paused.");
          immediatePollDeliveryId = deliveryId;
          pending = {
            kind: "poll",
            deliveryId,
            prompt: resolvedPrompt,
            recovering: false,
            sourceRevision,
          };
          commandId = CommandId.make(`scheduled-task:${deliveryFireKey(pending)}`);
          messageId = MessageId.make(`scheduled-task-message:${deliveryFireKey(pending)}`);
          acknowledgePoll = Effect.void;
          yield* pendingEvents.invalidate;
        }

        // Stage 3: Lightweight 3-state semantic gate (all sources).
        const [savedGate] =
          pending?.recovering === true
            ? yield* sql<{
                notice: string | null;
              }>`SELECT json_extract(request_json, '$.gate.notice') AS notice
              FROM scheduled_task_webhook_pending WHERE delivery_id = ${pending.deliveryId}
                AND json_type(request_json, '$.gate') = 'object'`.pipe(NodeSqliteClient.readOnly)
            : [];
        let gateNotice = savedGate?.notice ?? undefined;
        let gateDegradedOrGray = gateNotice !== undefined;
        if (
          savedGate === undefined &&
          active.semanticGate?.enabled === true &&
          Option.isSome(textGenerationOpt)
        ) {
          const gateModel = yield* resolveGateModel(active);
          const gateRes = yield* evaluateSemanticGate({
            ...gateModel,
            cwd: process.cwd(),
            projectId: active.projectId,
            policy: active.semanticGate.condition,
            eventSummary: resolvedPrompt,
            ...(active.semanticGate.dropConfidenceThreshold !== undefined
              ? { dropConfidenceThreshold: active.semanticGate.dropConfidenceThreshold }
              : {}),
            ...(active.semanticGate.timeoutMs !== undefined
              ? { timeoutMs: active.semanticGate.timeoutMs }
              : {}),
          }).pipe(Effect.provideService(TextGeneration.TextGeneration, textGenerationOpt.value));

          if (!shouldPassSemanticGate(gateRes)) {
            if (pending?.kind === "webhook") {
              return yield* finishWithoutThread("succeeded", null, {
                webhookOutcome: { outcome: "gated_out", error: gateRes.reason },
              });
            }
            yield* recordPipelineAudit({
              taskId: active.id,
              receivedAt: startedAtIso,
              outcome: "gated_out",
              renderedPrompt: resolvedPrompt,
              error: gateRes.reason,
            });
            return yield* finishWithoutThread("succeeded", null);
          }

          if (isSemanticGateDegraded(gateRes)) {
            gateDegradedOrGray = true;
            gateNotice = `[Gate ${gateRes.outcome}: ${gateRes.degradedReason ?? ""}, ${gateRes.reason}]`;
            const degradedOutcome: ScheduledTaskWebhookDeliveryOutcome =
              gateRes.outcome === "gray_pass" ? "gray_passed" : "gate_error_passed";
            if (pending?.kind === "webhook") {
              yield* updateDeliveryOutcome(
                pending.deliveryId,
                degradedOutcome,
                gateRes.reason,
              ).pipe(Effect.ignore);
            } else {
              yield* recordPipelineAudit({
                taskId: active.id,
                receivedAt: startedAtIso,
                outcome: degradedOutcome,
                renderedPrompt: resolvedPrompt,
                error: gateRes.reason,
              });
            }
          }
        }

        if (pending !== undefined && savedGate === undefined) {
          yield* sql`UPDATE scheduled_task_webhook_pending SET request_json = json_set(request_json, '$.gate', json_object('notice', ${gateNotice ?? null}))
            WHERE delivery_id = ${pending.deliveryId}`;
        }

        // Stage 4: Bot 4-tier deterministic routing (replaces generic thread dispatch when bound).
        if (active.targetBotId != null) {
          if (botEventRouter === null) {
            return yield* finishWithoutThread("failed", "The Bot event router is unavailable.");
          }
          const tier: BotEventActionTier = active.botActionTier ?? "wake_coordinator";
          const payloadText =
            gateNotice !== undefined ? `${gateNotice}\n\n${resolvedPrompt}` : resolvedPrompt;
          const routeRes = yield* botEventRouter({
            botId: active.targetBotId,
            tier,
            dedupeKey: `st:${active.id}:${pending?.deliveryId ?? startedAtIso}`,
            title: active.title,
            summary: resolvedPrompt.slice(0, 240),
            payloadText: resolvedPrompt,
            gateDegradedOrGray,
            ...(gateNotice !== undefined ? { gateNotice } : {}),
          }).pipe(
            Effect.catchTags({
              BotEventRoutePaused: (error) =>
                pending?.kind === "poll"
                  ? Effect.fail(error)
                  : Effect.fail(taskError(error.message, { taskId: active.id })),
              BotEventRouteRejected: ({ message }) =>
                pending === undefined
                  ? Effect.fail(taskError(message, { taskId: active.id }))
                  : Effect.fail(new PendingDeliverySkipped({ reason: message })),
            }),
          );
          if (routeRes.tier !== tier) {
            return yield* finishWithoutThread("failed", "The Bot did not accept the event.");
          }
          const routedOutcome = botTierToDeliveryOutcome(routeRes.tier);
          if (pending?.kind === "webhook") {
            return yield* finishWithoutThread("succeeded", null, {
              markTriggered: true,
              webhookOutcome: { outcome: routedOutcome, error: gateNotice ?? null },
            });
          }
          yield* recordPipelineAudit({
            taskId: active.id,
            receivedAt: startedAtIso,
            outcome: routedOutcome,
            renderedPrompt: payloadText,
            ...(gateNotice !== undefined ? { error: gateNotice } : {}),
          });
          return yield* finishWithoutThread("succeeded", null, { markTriggered: true });
        }

        const prompt =
          gateNotice !== undefined ? `${gateNotice}\n\n${resolvedPrompt}` : resolvedPrompt;
        if (pending !== undefined && prompt.trim().length > PROVIDER_SEND_TURN_MAX_INPUT_CHARS) {
          return yield* new PendingDeliverySkipped({ reason: PROMPT_TOO_LONG });
        }
        const threadMode = scheduledTaskThreadMode(active);

        // A bound thread can move to another project (No project to a project) while
        // this fires. Follow it; one move needs at most two retries. Same ids replay safely.
        const sendBound = (
          threadId: ThreadId,
          projectId: ProjectId,
          retries: number,
        ): ReturnType<typeof threadManagement.sendToThread> =>
          threadManagement
            .sendToThread({
              projectId,
              commandId,
              threadId,
              messageId,
              scheduledTaskId: active.id,
              text: prompt,
              attachments: [],
              mode: "queue",
              ...(threadMode === "fresh_session" ? { freshContext: true } : {}),
              createdBy: active.createdBy,
              creationSource: active.creationSource,
            })
            .pipe(
              Effect.catchTags({
                ThreadManagementThreadNotFoundError: (error) =>
                  retries === 0
                    ? Effect.fail(error)
                    : threadManagement.getThreadShell(threadId).pipe(
                        Effect.orElseSucceed(() => null),
                        Effect.flatMap((shell) =>
                          shell === null || shell.projectId === projectId
                            ? Effect.fail(error)
                            : sendBound(threadId, shell.projectId, retries - 1),
                        ),
                      ),
              }),
            );

        const boundThreadId = active.threadId === null ? null : ThreadId.make(active.threadId);
        // Older rows could bind their first thread before recording delivery completion.
        const accepted =
          pending?.recovering === true && boundThreadId !== null
            ? yield* threadManagement
                .getThreadRecords(boundThreadId, ["messages"], { messageIds: [messageId] })
                .pipe(
                  Effect.map(({ messages }) =>
                    messages.some(
                      (message) =>
                        message.id === messageId && message.scheduledTaskId === active.id,
                    ),
                  ),
                  Effect.orElseSucceed(() => false),
                )
            : false;
        // A recovered delivery uses the same command id through a restart or an ambiguous failure.
        const result =
          boundThreadId === null
            ? yield* Effect.exit(
                resolveWorkspaceStrategy(active.projectId, active.workspaceStrategy).pipe(
                  Effect.flatMap((workspaceStrategy) =>
                    threadLaunch.launch({
                      commandId,
                      projectId: active.projectId,
                      title: active.title,
                      titleRenamed: true,
                      modelSelection: active.modelSelection,
                      runtimeMode: active.runtimeMode,
                      interactionMode: active.interactionMode,
                      workspaceStrategy,
                      initialMessage: {
                        messageId,
                        scheduledTaskId: active.id,
                        text: prompt,
                        attachments: [],
                      },
                      createdBy: active.createdBy,
                      creationSource: active.creationSource,
                      ...(isBotOwnedScheduledTaskId(active.id) ? { hiddenSubagent: true } : {}),
                    }),
                  ),
                  Effect.map((launched) => launched.threadId),
                  Effect.tap((threadId) =>
                    pending === undefined && threadMode !== "new_thread"
                      ? bindThread(active, threadId)
                      : Effect.void,
                  ),
                ),
              )
            : yield* Effect.exit(
                // The stored selection only seeds fresh threads. A bound run
                // follows the thread's current provider, so it passes none.
                (accepted ? Effect.void : sendBound(boundThreadId, active.projectId, 2)).pipe(
                  Effect.as(boundThreadId),
                ),
              );

        const runSucceeded = result._tag === "Success";
        if (!runSucceeded && Cause.hasInterruptsOnly<unknown>(result.cause))
          return yield* Effect.interrupt;
        const completedAt = yield* localNow;
        const lastRunStatus = runSucceeded ? ("succeeded" as const) : ("failed" as const);
        const lastRunError = runSucceeded ? null : dispatchErrorMessage(result.cause);
        const threadId = runSucceeded ? result.value : null;
        const firstPendingThread =
          pending !== undefined && boundThreadId === null && threadMode !== "new_thread"
            ? threadId
            : null;
        if (runSucceeded && threadId !== null && resolved?.onDispatched) {
          yield* resolved.onDispatched({ threadId, messageId }).pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("Scheduled task onDispatched callback failed", {
                taskId: active.id,
                cause,
              }),
            ),
          );
        }
        // One transaction, so an edit cannot land between reading the schedule and
        // writing the next run computed from it. The origin is read first: it reads
        // files, and the transaction holds SQLite's writer lock.
        const origin = yield* readWebhookOrigin;
        const record = Effect.gen(function* () {
          const [row] = yield* getRows(task.id);
          const current = row === undefined ? null : yield* decodeRow(row, origin);
          const scheduleSource = current ?? task;
          const completed: ScheduledTask = {
            ...scheduleSource,
            updatedAt: iso(completedAt),
            lastRunAt: startedAtIso,
            // A manual run that starts before a one-time run must not use it up.
            nextRunAt:
              pending?.kind === "poll"
                ? scheduleSource.nextRunAt
                : nextRunAfterRun(
                    { ...scheduleSource, lastRunAt: startedAtIso },
                    completedAt,
                    morePollEvents || !runSucceeded,
                  ),
            lastRunStatus,
            lastRunError,
            runCount: scheduleSource.runCount + (runSucceeded || pending === undefined ? 1 : 0),
          };
          if (current === null) return { recorded: completed, written: false };
          // startedAtIso in the guard ensures this writes only to the row this
          // run marked as running — a task deleted mid-run and recreated with
          // the same id (idempotent commandId replay) must not be stamped.
          const completion = markCompleted({
            id: task.id,
            completedAtIso: completed.updatedAt,
            nextRunAtIso: completed.nextRunAt,
            status: lastRunStatus,
            error: lastRunError,
            startedAtIso,
            keepNextRunAt: pending?.kind === "poll",
            countRun: runSucceeded || pending === undefined,
          });
          const written = yield* completion;
          if (written && runSucceeded) {
            yield* acknowledgePoll;
            if (pending?.kind !== "poll" || row?.poll_source_revision === sourceRevision) {
              yield* recordTriggered(active, startedAt);
              if (firstPendingThread !== null)
                yield* writeThreadBinding(active, firstPendingThread);
            }
            if (pending !== undefined) {
              yield* sql`UPDATE scheduled_task_webhook_pending SET state = 'completed' WHERE delivery_id = ${pending.deliveryId}`;
            }
          }
          // A row recreated mid-run is not this run's, so report what is stored.
          return { recorded: written ? completed : current, written };
        });
        const { recorded, written } = yield* sql
          .withTransaction(record)
          .pipe(
            Effect.mapError((cause) =>
              isScheduledTaskError(cause)
                ? cause
                : taskError(
                    pending === undefined
                      ? "Could not record schedule task run."
                      : "Could not record pending event completion.",
                    { taskId: task.id, cause },
                  ),
            ),
          );
        if (written && runSucceeded && pending?.kind === "webhook") yield* pendingEvents.invalidate;
        if (written && firstPendingThread !== null) {
          yield* cleanDeletedThreadBinding(firstPendingThread);
        }
        if (written) yield* notifyChanged;
        if (written && threadId !== null) {
          yield* recordRunOutcome(active.id, startedAtIso, threadId, messageId).pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("Could not record scheduled run outcome", {
                taskId: active.id,
                cause,
              }),
            ),
            Effect.forkIn(serviceScope),
          );
        }
        // The stored row can belong to a replacement, so report this dispatch separately.
        return {
          task: recorded,
          threadId,
          dispatchFailed: !runSucceeded || (pending !== undefined && !written),
        };
      }).pipe(
        Effect.onError((cause) =>
          releaseStuckRun(
            task,
            startedAtIso,
            pendingFailureReason(cause),
            pending,
            pollSourceRevision,
          ),
        ),
        Effect.onExit((exit) => {
          if (immediatePollDeliveryId === undefined) return Effect.void;
          if (Exit.isSuccess(exit)) {
            if (!exit.value.dispatchFailed) return Effect.void;
          } else {
            const error = Cause.squash(exit.cause);
            if (
              Cause.hasInterruptsOnly(exit.cause) ||
              isBotEventRoutePaused(error) ||
              isPendingDeliverySkipped(error)
            )
              return Effect.void;
          }
          return sql`UPDATE scheduled_task_webhook_pending SET request_json = ${incrementPollAttempts}
            WHERE delivery_id = ${immediatePollDeliveryId} AND state = 'running'`.pipe(
            Effect.asVoid,
            Effect.catch((cause) =>
              Effect.logWarning("Could not count the initial poll delivery failure", {
                taskId: task.id,
                cause,
              }),
            ),
          );
        }),
        Effect.catchTags({
          BotEventRoutePaused: (error) =>
            immediatePollDeliveryId === undefined
              ? Effect.fail(error)
              : Effect.fail(taskError(error.message, { taskId: task.id })),
        }),
      );

      // Reserve and release as one bracket so an interrupt cannot leave the task marked busy.
      return yield* Effect.acquireUseRelease(
        Ref.modify(activeRuns, (active) => {
          if (active.has(task.id)) return [false, active] as const;
          const next = new Set(active);
          next.add(task.id);
          return [true, next] as const;
        }),
        Effect.fnUntraced(function* (reserved: boolean) {
          if (reserved) return yield* run;
          if (pending !== undefined) return yield* new PendingDeliveryBusy();
          if (trigger !== "scheduled")
            return yield* taskError("Schedule task is already running.", { taskId: task.id });
          return { task, threadId: null, dispatchFailed: false };
        }),
        (reserved) =>
          reserved
            ? Ref.update(activeRuns, (active) => {
                const next = new Set(active);
                next.delete(task.id);
                return next;
              })
            : Effect.void,
      );
    });

    const rescheduleMissedRun = Effect.fn("ScheduledTaskService.rescheduleMissedRun")(function* (
      task: ScheduledTask,
      now: DateTime.DateTime,
      reason = "missed",
      runError?: string,
    ) {
      const next = nextRunAt(task, now);
      yield* Effect.logInfo("Skipping schedule task run", {
        taskId: task.id,
        reason,
        missedRunAt: task.nextRunAt,
        rescheduledTo: next,
      });
      // `task` can be a stale batch snapshot; a run or edit since then already moved the row on.
      const updated = yield* sql`
        UPDATE scheduled_tasks
        SET next_run_at = ${next},
            updated_at = ${iso(now)}
            ${
              runError === undefined
                ? sql``
                : sql`, last_run_status = CASE
                    WHEN last_run_status IS ${task.lastRunStatus} AND last_run_error IS ${task.lastRunError}
                    THEN 'failed' ELSE last_run_status END,
                  last_run_error = CASE
                    WHEN last_run_status IS ${task.lastRunStatus} AND last_run_error IS ${task.lastRunError}
                    THEN ${runError} ELSE last_run_error END`
            }
        WHERE task_id = ${task.id}
          AND next_run_at IS ${task.nextRunAt}
          AND last_run_at IS ${task.lastRunAt}
        RETURNING task_id
      `.pipe(
        Effect.mapError((cause) =>
          taskError("Could not reschedule missed schedule task run.", { taskId: task.id, cause }),
        ),
      );
      if (updated.length > 0) yield* notifyChanged;
    });

    const runDueTasks = Effect.fn("ScheduledTaskService.runDueTasks", { attributes: routineSpan })(
      function* () {
        const now = yield* localNow;
        const nowMs = DateTime.toEpochMillis(now);
        if (yield* dueTasks.isIdle(nowMs)) return;
        const readVersion = yield* dueTasks.version;
        const [next] = yield* sql<{ next_run_at: string | null }>`
        SELECT MIN(next_run_at) AS next_run_at FROM scheduled_tasks
        WHERE enabled = 1 AND next_run_at IS NOT NULL AND last_run_status <> 'running'
      `.pipe(
          NodeSqliteClient.readOnly,
          Effect.mapError((cause) => taskError("Could not list schedule tasks.", { cause })),
        );
        // Compare as text like listDueTasks: expanded years (`+011533-…`) sort first but parse far ahead.
        const nextRunAt = next?.next_run_at ?? null;
        if (nextRunAt === null || nextRunAt > iso(now)) {
          const nextDueAt =
            nextRunAt === null
              ? Option.some(Infinity)
              : DateTime.make(nextRunAt).pipe(Option.map(DateTime.toEpochMillis));
          if (Option.isSome(nextDueAt) && nextDueAt.value > nowMs) {
            yield* dueTasks.record(readVersion, nextDueAt.value, nowMs);
          }
          return;
        }
        const tasks = yield* listDueTasks(now).pipe(
          Effect.mapError((cause) => taskError("Could not list schedule tasks.", { cause })),
        );
        const due = tasks.flatMap((task) =>
          task.nextRunAt === null ? [] : [{ task, dueAt: DateTime.makeUnsafe(task.nextRunAt) }],
        );
        yield* Effect.forEach(
          due,
          ({ task, dueAt }) =>
            Effect.suspend(() =>
              isMissedFixedTimeRun(task.schedule, dueAt, now)
                ? rescheduleMissedRun(
                    task,
                    now,
                    "missed",
                    "Missed a scheduled run because the server was not running at that time.",
                  )
                : runTask(task, "scheduled"),
            ).pipe(
              Effect.catch((cause) =>
                Effect.logWarning("Scheduled task run failed", { taskId: task.id, cause }),
              ),
            ),
          { concurrency: 1, discard: true },
        );
      },
    );

    // Recover crash-left running rows that the due-task filter would otherwise skip forever.
    yield* Effect.gen(function* () {
      const rows = yield* selectAllRows();
      const stuck = rows.filter((row) => row.last_run_status === "running");
      if (stuck.length === 0) return;
      const now = yield* localNow;
      yield* Effect.forEach(
        stuck,
        (row) =>
          Effect.gen(function* () {
            const decoded = yield* Effect.result(decodeRow(row));
            if (Result.isSuccess(decoded)) {
              yield* sql`
                UPDATE scheduled_tasks
                SET last_run_status = 'failed',
                    last_run_error = 'Run was interrupted by a server restart.',
                    next_run_at = CASE WHEN EXISTS (
                      SELECT 1 FROM scheduled_task_webhook_pending
                      WHERE delivery_id = scheduled_tasks.last_run_webhook_delivery_id
                        AND coalesce_key = ${POLL_COOLDOWN_KEY} AND state = 'running'
                    ) THEN next_run_at ELSE ${nextRunAfterRun(decoded.success, now, true)} END,
                    updated_at = ${iso(now)},
                    run_count = run_count + CASE WHEN EXISTS (
                      SELECT 1 FROM scheduled_task_webhook_pending
                      WHERE task_id IS ${row.task_id} AND state = 'running'
                        AND delivery_id = scheduled_tasks.last_run_webhook_delivery_id
                    ) THEN 0 ELSE 1 END
                WHERE task_id IS ${row.task_id} AND last_run_status = 'running'
              `;
              return;
            }
            yield* Effect.logWarning(
              "Recovering undecodable schedule task row without rescheduling",
              { taskId: row.task_id, cause: decoded.failure },
            );
            yield* sql`
              UPDATE scheduled_tasks
              SET last_run_status = 'failed',
                  last_run_error = 'Run was interrupted by a server restart.',
                  updated_at = ${iso(now)},
                  run_count = run_count + CASE WHEN EXISTS (
                    SELECT 1 FROM scheduled_task_webhook_pending
                    WHERE task_id IS ${row.task_id} AND state = 'running'
                        AND delivery_id = scheduled_tasks.last_run_webhook_delivery_id
                  ) THEN 0 ELSE 1 END
              WHERE task_id IS ${row.task_id} AND last_run_status = 'running'
            `;
          }),
        { concurrency: 1, discard: true },
      );
      yield* notifyChanged;
    }).pipe(
      Effect.catch((cause) =>
        Effect.logWarning("Could not reset interrupted schedule task runs", { cause }),
      ),
    );

    yield* scheduler.register("scheduled-tasks", runDueTasks());

    const list: ScheduledTaskService["Service"]["list"] = () =>
      listRows().pipe(
        Effect.map((tasks) => ({
          tasks,
          timeZone: DateTime.zoneToString(DateTime.zoneMakeLocal()),
        })),
        Effect.mapError((cause) => taskError("Could not list schedule tasks.", { cause })),
      );

    const subscribeList: ScheduledTaskService["Service"]["subscribeList"] = () =>
      Stream.unwrap(
        Effect.gen(function* () {
          // Subscribe before reading to buffer concurrent changes.
          const subscription = yield* PubSub.subscribe(changesPubSub);
          return Stream.concat(
            Stream.fromEffect(list()),
            Stream.fromSubscription(subscription).pipe(Stream.mapEffect(() => list())),
          );
        }),
      );

    const requireDestinationThread = Effect.fn("ScheduledTaskService.requireDestinationThread")(
      function* (threadId: ThreadId, projectId: ProjectId, taskId: ScheduledTaskId) {
        const thread = yield* threadManagement
          .getThreadShell(threadId)
          .pipe(
            Effect.mapError((cause) =>
              taskError("Could not read the destination thread.", { taskId, cause }),
            ),
          );
        if (thread === null || thread.deletedAt !== null) {
          return yield* taskError("That thread no longer exists.", { taskId });
        }
        if (thread.archivedAt !== null) {
          return yield* taskError(
            "That thread is archived. Unarchive it or pick another destination.",
            { taskId },
          );
        }
        if (thread.projectId !== projectId) {
          return yield* taskError("That thread belongs to a different project.", { taskId });
        }
      },
    );

    const upsert: ScheduledTaskService["Service"]["upsert"] = Effect.fn(
      "ScheduledTaskService.upsert",
    )(function* (input, options) {
      // A webhook task the policy blocks can still be edited while it is off.
      if (input.enabled && input.schedule.type === "webhook" && webhookPolicyBlock !== undefined) {
        return yield* taskError(
          webhookPolicyBlock,
          input.id === undefined ? {} : { taskId: input.id },
        );
      }
      const now = yield* localNow;
      const uuid =
        input.commandId === undefined
          ? yield* random
              .uuidV4()
              .pipe(
                Effect.mapError((cause) =>
                  taskError("Could not generate schedule task id.", { cause }),
                ),
              )
          : null;
      const id =
        input.id ??
        (input.commandId
          ? scheduledTaskIdForCommand(input.commandId)
          : ScheduledTaskId.make(`scheduled-task:${uuid}`));
      if (!options?.allowBotOwned && isBotOwnedScheduledTaskId(id)) {
        return yield* taskError("Bot routine tasks are managed in Bot settings.", { taskId: id });
      }
      // Look up by the *resolved* id so idempotent creates (commandId replays)
      // keep their run history, and so real load failures propagate instead
      // of silently resetting an existing row.
      const existingTask = yield* findTask(id);
      const expectedAccess = options?.expectedAccess;
      const accessChanged = () =>
        taskError("Schedule task access changed. Read the task and retry.", { taskId: id });
      if (expectedAccess !== undefined && !sameScheduledTaskAccess(existingTask, expectedAccess)) {
        return yield* accessChanged();
      }
      const threadMode = resolveThreadMode(input, existingTask);
      const keptThreadId =
        input.threadId ?? (input.unbindThread === true ? null : (existingTask?.threadId ?? null));
      // A bound thread belongs to its project, so moving the task leaves it for a new one.
      const movedOffThread =
        existingTask !== null &&
        existingTask.projectId !== input.projectId &&
        keptThreadId === existingTask.threadId;
      const threadId = threadMode === "new_thread" || movedOffThread ? null : keptThreadId;
      // An unchanged destination is not rechecked, so a task on an archived thread stays editable.
      if (threadId !== null && threadId !== existingTask?.threadId) {
        yield* requireDestinationThread(threadId, input.projectId, id);
      }
      // Refused on save rather than at run time; a disabled task can still be saved, so one
      // stored above the ceiling can be turned off before its mode is lowered. A task bound to a
      // thread runs in that thread's mode, which the orchestrator checks instead. Checked before
      // the save consumes a webhook secret.
      const modeDenial =
        input.enabled && threadId === null
          ? managedRuntimeModeDenial(managedPolicy.summary, input.runtimeMode)
          : undefined;
      if (modeDenial !== undefined) return yield* taskError(modeDenial, { taskId: id });
      // Keep the existing next_run_at when the schedule itself is untouched:
      // editing a title or prompt must not postpone (or resurrect) a due
      // run — only schedule/enabled changes restart the clock.
      const schedule: ScheduledTask["schedule"] =
        input.schedule.type === "webhook"
          ? {
              type: "webhook",
              signature:
                input.schedule.signature == null
                  ? null
                  : {
                      header: input.schedule.signature.header.toLowerCase(),
                      encoding: input.schedule.signature.encoding,
                      prefix: input.schedule.signature.prefix,
                    },
              maxDeliveryAgeMinutes: input.schedule.maxDeliveryAgeMinutes ?? null,
              ...(input.schedule.dedupe === undefined
                ? existingTask?.schedule.type === "webhook" &&
                  existingTask.schedule.dedupe !== undefined
                  ? { dedupe: existingTask.schedule.dedupe }
                  : {}
                : { dedupe: input.schedule.dedupe }),
              ...webhookFilters(
                // Omitted keeps the stored filters, so a client that predates
                // them can re-save a task without clearing them.
                input.schedule.filters ??
                  (existingTask?.schedule.type === "webhook"
                    ? existingTask.schedule.filters
                    : undefined),
              ),
            }
          : input.schedule.type === "once"
            ? { type: "once", runAt: iso(DateTime.makeUnsafe(input.schedule.runAt)) }
            : input.schedule;
      const webhook =
        input.schedule.type === "webhook"
          ? yield* Effect.gen(function* () {
              const existing = existingTask === null ? null : yield* findWebhookCredentials(id);
              const token = existing?.token ?? (yield* newWebhookToken);
              const signature = input.schedule.type === "webhook" ? input.schedule.signature : null;
              // A secretRef is a value the user entered for an agent; this
              // save consumes it, so it cannot be used again. A replay of a
              // save that already used it keeps the secret that save stored.
              const replay = input.commandId !== undefined && existing?.secret != null;
              const fromRef =
                signature?.secretRef === undefined
                  ? undefined
                  : yield* secretRequests
                      .consume({ ref: signature.secretRef, projectId: input.projectId })
                      .pipe(
                        Effect.catch((error) =>
                          replay
                            ? Effect.void
                            : Effect.fail(taskError(error.message, { taskId: id })),
                        ),
                      );
              // A ref, when given, is the only source: a plain secret sent
              // alongside it must not replace what a replayed save stored.
              const provided = signature?.secretRef === undefined ? signature?.secret : fromRef;
              const secret = signature == null ? null : (provided ?? existing?.secret ?? null);
              const secretChanged =
                signature == null || provided !== undefined || existing === null;
              if (signature != null && secret === null) {
                return yield* taskError("A webhook signature check needs a signing secret.", {
                  taskId: id,
                });
              }
              return { token, secret, secretChanged };
            })
          : { token: null, secret: null, secretChanged: true };
      const workspaceStrategy = yield* resolveWorkspaceStrategy(
        input.projectId,
        input.workspaceStrategy,
      );
      const scheduleUnchanged =
        existingTask !== null &&
        existingTask.enabled === input.enabled &&
        isSameSchedule(existingTask.schedule, schedule);
      if (!scheduleUnchanged)
        yield* requireFutureOnce({ enabled: input.enabled, schedule }, now, id);
      const task: ScheduledTask = {
        id,
        title: input.title,
        prompt: input.prompt,
        enabled: input.enabled,
        schedule,
        projectId: input.projectId,
        threadId,
        threadMode,
        workspaceStrategy,
        modelSelection: input.modelSelection,
        runtimeMode: input.runtimeMode,
        interactionMode: input.interactionMode,
        createdBy: existingTask?.createdBy ?? input.createdBy ?? "user",
        creationSource: input.creationSource ?? "web",
        createdAt: existingTask?.createdAt ?? iso(now),
        updatedAt: iso(now),
        nextRunAt: scheduleUnchanged
          ? existingTask.nextRunAt
          : nextRunAt({ enabled: input.enabled, schedule }, now),
        lastRunAt: existingTask?.lastRunAt ?? null,
        lastRunStatus: existingTask?.lastRunStatus ?? "never",
        lastRunError: existingTask?.lastRunError ?? null,
        runCount: existingTask?.runCount ?? 0,
        ...(input.eventSource !== undefined
          ? { eventSource: input.eventSource }
          : existingTask?.eventSource !== undefined
            ? { eventSource: existingTask.eventSource }
            : {}),
        ...(input.eventFilters !== undefined
          ? { eventFilters: input.eventFilters ?? [] }
          : existingTask?.eventFilters !== undefined
            ? { eventFilters: existingTask.eventFilters }
            : {}),
        ...(input.eventFilterCombinator !== undefined
          ? input.eventFilterCombinator === null
            ? {}
            : { eventFilterCombinator: input.eventFilterCombinator }
          : existingTask?.eventFilterCombinator !== undefined
            ? { eventFilterCombinator: existingTask.eventFilterCombinator }
            : {}),
        ...(input.cooldownSeconds !== undefined
          ? { cooldownSeconds: input.cooldownSeconds }
          : existingTask?.cooldownSeconds !== undefined
            ? { cooldownSeconds: existingTask.cooldownSeconds }
            : {}),
        ...(input.semanticGate !== undefined
          ? { semanticGate: input.semanticGate }
          : existingTask?.semanticGate !== undefined
            ? { semanticGate: existingTask.semanticGate }
            : {}),
        ...(input.targetBotId !== undefined
          ? { targetBotId: input.targetBotId }
          : existingTask?.targetBotId !== undefined
            ? { targetBotId: existingTask.targetBotId }
            : {}),
        ...(input.botActionTier !== undefined
          ? { botActionTier: input.botActionTier }
          : existingTask?.botActionTier !== undefined
            ? { botActionTier: existingTask.botActionTier }
            : {}),
      };
      yield* sql
        .withTransaction(
          Effect.gen(function* () {
            const [previous] = yield* getRows(id);
            if (expectedAccess !== undefined) {
              const current = previous === undefined ? null : yield* decodeRow(previous);
              if (!sameScheduledTaskAccess(current, expectedAccess)) return yield* accessChanged();
            }
            yield* saveTask(
              task,
              input.requireExisting === true,
              scheduleUnchanged ? existingTask.schedule : null,
              threadId === null && input.unbindThread === true
                ? (existingTask?.threadId ?? null)
                : null,
              webhook,
            );
            const previousSchedule =
              previous === undefined
                ? null
                : yield* decodeScheduleJson(previous.schedule_json).pipe(
                    Effect.mapError((cause) =>
                      taskError("Could not read the stored schedule.", { taskId: id, cause }),
                    ),
                  );
            if (
              previous === undefined ||
              (previousSchedule?.type === "webhook") !== (schedule.type === "webhook") ||
              !samePollSource(
                {
                  projectId: ProjectId.make(previous.project_id),
                  ...parseEventPipelineJson(previous.event_pipeline_json),
                },
                task,
              )
            ) {
              if (previous !== undefined)
                yield* sql`UPDATE scheduled_tasks SET poll_source_revision = poll_source_revision + 1 WHERE task_id = ${id}`;
              yield* sql`DELETE FROM event_source_state WHERE source_id = ${`task:${id}`}`;
            }
          }),
        )
        .pipe(
          Effect.mapError((cause) =>
            isScheduledTaskError(cause)
              ? cause
              : taskError("Could not save the event source.", { taskId: id, cause }),
          ),
        );
      yield* pendingEvents.invalidate;
      yield* notifyChanged;
      return { task: (yield* findTask(id)) ?? task };
    });

    const setEnabled: ScheduledTaskService["Service"]["setEnabled"] = Effect.fn(
      "ScheduledTaskService.setEnabled",
    )(function* (input) {
      if (isBotOwnedScheduledTaskId(input.id)) {
        return yield* taskError("Bot routine tasks are managed in Bot settings.", {
          taskId: input.id,
        });
      }
      const existing = yield* loadTask(input.id);
      if (existing.enabled === input.enabled) return { task: existing };
      if (
        input.enabled &&
        existing.schedule.type === "webhook" &&
        webhookPolicyBlock !== undefined
      ) {
        return yield* taskError(webhookPolicyBlock, { taskId: input.id });
      }
      const modeDenial =
        input.enabled && existing.threadId === null
          ? managedRuntimeModeDenial(managedPolicy.summary, existing.runtimeMode)
          : undefined;
      if (modeDenial !== undefined) {
        return yield* taskError(modeDenial, { taskId: input.id });
      }
      const now = yield* localNow;
      const canResumePoll =
        input.enabled &&
        existing.schedule.type === "once" &&
        (yield* hasPendingPoll(input.id).pipe(Effect.mapError(dedupeError)));
      if (!canResumePoll) {
        yield* requireFutureOnce(
          { enabled: input.enabled, schedule: existing.schedule },
          now,
          input.id,
        );
      }
      const next = nextRunAt({ enabled: input.enabled, schedule: existing.schedule }, now);
      // RETURNING so a task deleted between the load and this UPDATE is a
      // visible not-found error, not a false success.
      const updated = yield* sql<{ task_id: string }>`
          UPDATE scheduled_tasks
          SET enabled = ${input.enabled ? 1 : 0},
              next_run_at = ${next},
              updated_at = ${iso(now)}
          WHERE task_id = ${input.id}
          RETURNING task_id
        `.pipe(
        Effect.mapError((cause) =>
          taskError("Could not update schedule task.", { taskId: input.id, cause }),
        ),
      );
      if (updated.length === 0) {
        return yield* taskError("Schedule task not found.", { taskId: input.id });
      }
      yield* pendingEvents.invalidate;
      yield* notifyChanged;
      return {
        task: { ...existing, enabled: input.enabled, nextRunAt: next, updatedAt: iso(now) },
      };
    });

    const forgetWebhookTask = (id: ScheduledTaskId) =>
      Effect.all(
        [
          Ref.update(webhookRateWindows, (windows) => {
            const next = new Map(windows);
            next.delete(id);
            return next;
          }),
          Ref.update(webhookRejectedRateWindows, (windows) => {
            const next = new Map(windows);
            next.delete(id);
            return next;
          }),
          Ref.update(webhookDedupeLogWindows, (windows) => {
            const next = new Map(windows);
            next.delete(id);
            return next;
          }),
          Ref.update(webhookFilteredLogWindows, (windows) => {
            const next = new Map(windows);
            next.delete(id);
            return next;
          }),
        ],
        { discard: true },
      );

    const deleteTask: ScheduledTaskService["Service"]["delete"] = (input, options) =>
      !options?.allowBotOwned && isBotOwnedScheduledTaskId(input.id)
        ? taskError("Bot routine tasks are managed in Bot settings.", { taskId: input.id })
        : deleteRow(input.id).pipe(
            Effect.andThen(forgetWebhookTask(input.id)),
            Effect.andThen(notifyChanged),
            Effect.as({ id: input.id }),
          );

    const deleteForThread = Effect.fn("ScheduledTaskService.deleteForThread")(function* (
      threadId: ThreadId,
    ) {
      // Check the current binding in the transaction: an automation may have
      // been unbound or moved since thread deletion queued this cleanup.
      const removed = yield* sql
        .withTransaction(
          Effect.gen(function* () {
            yield* sql`
            DELETE FROM event_source_state
            WHERE source_id IN (SELECT 'task:' || task_id FROM scheduled_tasks WHERE thread_id = ${threadId})
          `;
            yield* sql`
            DELETE FROM scheduled_task_webhook_deliveries
            WHERE task_id IN (SELECT task_id FROM scheduled_tasks WHERE thread_id = ${threadId})
          `;
            return yield* sql<{ task_id: ScheduledTaskId }>`
            DELETE FROM scheduled_tasks WHERE thread_id = ${threadId} RETURNING task_id
          `;
          }),
        )
        .pipe(
          Effect.mapError((cause) =>
            taskError("Could not delete thread's schedule tasks.", { cause }),
          ),
        );
      yield* Effect.forEach(removed, ({ task_id }) => forgetWebhookTask(task_id), {
        discard: true,
      });
      if (removed.length > 0) yield* notifyChanged;
    });

    const moveThreadTasks: ScheduledTaskService["Service"]["moveThreadTasks"] = Effect.fn(
      "ScheduledTaskService.moveThreadTasks",
    )(function* (input) {
      if (input.threadIds.length === 0) return;
      const moved = yield* sql
        .withTransaction(
          Effect.gen(function* () {
            const rows = yield* sql<{ task_id: ScheduledTaskId }>`
          UPDATE scheduled_tasks SET project_id = ${input.projectId},
            poll_source_revision = poll_source_revision + 1
          WHERE project_id != ${input.projectId} AND thread_id IN ${sql.in(input.threadIds)}
          RETURNING task_id
        `;
            if (rows.length > 0) {
              yield* sql`DELETE FROM event_source_state WHERE source_id IN ${sql.in(rows.map(({ task_id }) => `task:${task_id}`))}`;
            }
            return rows;
          }),
        )
        .pipe(
          Effect.mapError((cause) =>
            taskError("Could not move the thread's schedule tasks.", { cause }),
          ),
        );
      if (moved.length > 0) yield* notifyChanged;
    });

    const runNow: ScheduledTaskService["Service"]["runNow"] = Effect.fn(
      "ScheduledTaskService.runNow",
    )(function* (input: ScheduledTaskRunNowInput) {
      const task = yield* loadTask(input.id);
      if (task.schedule.type === "webhook") {
        return yield* taskError("Webhook tasks run when their URL receives a request.", {
          taskId: input.id,
        });
      }
      return yield* runTask(task, "manual").pipe(
        Effect.mapError((cause) =>
          isScheduledTaskError(cause)
            ? cause
            : taskError("Could not run schedule task.", { taskId: input.id, cause }),
        ),
      );
    });

    const rotateWebhookToken: ScheduledTaskService["Service"]["rotateWebhookToken"] = Effect.fn(
      "ScheduledTaskService.rotateWebhookToken",
    )(function* (input) {
      const task = yield* loadTask(input.id);
      if (task.schedule.type !== "webhook") {
        return yield* taskError("Only webhook tasks have a URL token.", { taskId: input.id });
      }
      const token = yield* newWebhookToken;
      const now = yield* localNow;
      // Matching created_at keeps a rotation from landing on a task deleted
      // and recreated under the same id since it was loaded.
      const updated = yield* sql<{ task_id: string }>`
          UPDATE scheduled_tasks
          SET webhook_token = ${token}, updated_at = ${iso(now)}
          WHERE task_id = ${input.id} AND created_at = ${task.createdAt}
          RETURNING task_id
        `.pipe(
        Effect.mapError((cause) =>
          taskError("Could not rotate webhook token.", { taskId: input.id, cause }),
        ),
      );
      if (updated.length === 0) {
        return yield* taskError("Schedule task was deleted or replaced.", { taskId: input.id });
      }
      yield* notifyChanged;
      return { task: yield* loadTask(input.id) };
    });

    const deliveryHeaders = (row: WebhookDeliveryRow): Readonly<Record<string, string>> =>
      Option.getOrElse(decodeHeadersJson(row.headers_json), () => ({}));
    const decodeDeliverySummary = (row: WebhookDeliveryRow) => ({
      id: ScheduledTaskWebhookDeliveryId.make(row.delivery_id),
      taskId: ScheduledTaskId.make(row.task_id),
      receivedAt: row.received_at,
      method: row.method,
      contentType: deliveryHeaders(row)["content-type"] ?? null,
      bodyBytes: row.body_bytes,
      outcome: row.outcome as ScheduledTaskWebhookDeliveryOutcome,
      signatureVerified: row.signature_verified === 1,
      pendingWindow: row.outcome === "accepted" && row.pending_window === 1,
      missingFields: Option.getOrElse(decodeMissingFieldsJson(row.missing_fields_json), () => []),
      error: row.error,
    });

    const listWebhookDeliveries: ScheduledTaskService["Service"]["listWebhookDeliveries"] = (
      input,
    ) =>
      sql<WebhookDeliveryRow>`
        SELECT d.*, EXISTS (SELECT 1 FROM scheduled_task_webhook_pending p
          WHERE p.delivery_id = d.delivery_id AND p.state IN ('pending', 'dispatching')) AS pending_window
        FROM scheduled_task_webhook_deliveries d WHERE task_id = ${input.id}
        ORDER BY received_at DESC, rowid DESC
      `.pipe(
        NodeSqliteClient.readOnly,
        Effect.map((rows) => ({
          deliveries: rows
            .filter(
              (row) => input.acceptAnyOutcome === true || LEGACY_DELIVERY_OUTCOMES.has(row.outcome),
            )
            .map(decodeDeliverySummary),
        })),
        Effect.mapError((cause) =>
          taskError("Could not list webhook deliveries.", { taskId: input.id, cause }),
        ),
      );

    const getWebhookDelivery: ScheduledTaskService["Service"]["getWebhookDelivery"] = Effect.fn(
      "ScheduledTaskService.getWebhookDelivery",
    )(function* (input) {
      const rows = yield* sql<WebhookDeliveryRow>`
          SELECT d.*, EXISTS (SELECT 1 FROM scheduled_task_webhook_pending p
            WHERE p.delivery_id = d.delivery_id AND p.state IN ('pending', 'dispatching')) AS pending_window
          FROM scheduled_task_webhook_deliveries d WHERE task_id = ${input.id} AND delivery_id = ${input.deliveryId}
        `.pipe(
        NodeSqliteClient.readOnly,
        Effect.mapError((cause) =>
          taskError("Could not load webhook delivery.", { taskId: input.id, cause }),
        ),
      );
      const row = rows[0];
      if (
        row === undefined ||
        (input.acceptAnyOutcome !== true && !LEGACY_DELIVERY_OUTCOMES.has(row.outcome))
      ) {
        return yield* taskError("Webhook delivery not found.", { taskId: input.id });
      }
      return {
        delivery: {
          ...decodeDeliverySummary(row),
          query: row.query,
          headers: deliveryHeaders(row),
          body: row.body,
          bodyTruncated: row.body_truncated === 1,
          renderedPrompt: row.rendered_prompt,
        },
      };
    });

    const deliveryRequestBody = (request: WebhookTriggerRequest) => {
      const truncated = request.body.byteLength > WEBHOOK_DELIVERY_LOG_BODY_LIMIT;
      return {
        truncated,
        // Streaming decode drops a character the byte limit split, instead of ending in U+FFFD.
        body: truncated
          ? new TextDecoder().decode(request.body.subarray(0, WEBHOOK_DELIVERY_LOG_BODY_LIMIT), {
              stream: true,
            })
          : request.bodyText,
      };
    };
    const replaceDeliveryRequest = (deliveryId: string, request: WebhookTriggerRequest) => {
      const logged = deliveryRequestBody(request);
      return sql`UPDATE scheduled_task_webhook_deliveries SET
        method = ${request.method}, query = ${redactQuery(request.query)},
        headers_json = ${encodeHeadersJson(redactHeaders(request.headers))}, body = ${logged.body},
        body_bytes = ${request.body.byteLength}, body_truncated = ${logged.truncated ? 1 : 0}
        WHERE delivery_id = ${deliveryId}`.pipe(Effect.asVoid, Effect.mapError(dedupeError));
    };

    // Each suppression bucket retains its own rows, never real run history.
    const deliveryBucket = (outcome: string, error: string | undefined) =>
      outcome === "filtered"
        ? "filtered"
        : outcome === "duplicate" ||
            outcome === "coalesced" ||
            outcome === "rate_limited" ||
            error === PROMPT_TOO_LONG
          ? "dedupe"
          : "main";
    const pruneDeliveries = (
      taskId: string,
      retentionBucket: ReturnType<typeof deliveryBucket>,
    ) => {
      const rowBucket = sql.literal(`CASE WHEN outcome = 'filtered' THEN 'filtered'
        WHEN outcome IN ('duplicate', 'coalesced', 'rate_limited') OR error = 'The filled-in prompt is too long.' THEN 'dedupe'
        ELSE 'main' END`);
      return sql`
        DELETE FROM scheduled_task_webhook_deliveries
        WHERE task_id = ${taskId} AND ${rowBucket} = ${retentionBucket}
          AND delivery_id NOT IN (
            SELECT delivery_id FROM scheduled_task_webhook_deliveries
            WHERE task_id = ${taskId} AND ${rowBucket} = ${retentionBucket}
            ORDER BY received_at DESC, rowid DESC
            LIMIT ${retentionBucket === "main" ? WEBHOOK_DELIVERY_RETENTION : retentionBucket === "filtered" ? WEBHOOK_FILTERED_DELIVERY_RETENTION : WEBHOOK_DEDUPE_DELIVERY_RETENTION}
          )
      `;
    };

    const recordDelivery = (input: {
      readonly id: string;
      readonly taskId: ScheduledTaskId;
      readonly receivedAt: string;
      readonly request: WebhookTriggerRequest;
      readonly outcome: ScheduledTaskWebhookDeliveryOutcome;
      readonly signatureVerified: boolean;
      readonly missing: ReadonlyArray<string>;
      readonly renderedPrompt: string | null;
      readonly error?: string;
    }) => {
      const { truncated, body: loggedBody } = deliveryRequestBody(input.request);
      return sql
        .withTransaction(
          Effect.gen(function* () {
            // Require the task to exist so deletes cannot leave deliveries for a recreated task.
            yield* sql`
              INSERT INTO scheduled_task_webhook_deliveries (
                delivery_id, task_id, received_at, method, query, headers_json, body,
                body_bytes, body_truncated, outcome, signature_verified,
                missing_fields_json, rendered_prompt, error
              )
              SELECT
                ${input.id}, ${input.taskId}, ${input.receivedAt}, ${input.request.method},
                ${redactQuery(input.request.query)},
                ${encodeHeadersJson(redactHeaders(input.request.headers))},
                ${loggedBody},
                ${input.request.body.byteLength}, ${truncated ? 1 : 0}, ${input.outcome},
                ${input.signatureVerified ? 1 : 0}, ${encodeMissingFieldsJson(input.missing)},
                ${input.renderedPrompt === null ? null : loggedWebhookPrompt(input.renderedPrompt)},
                ${input.error ?? null}
              WHERE EXISTS (SELECT 1 FROM scheduled_tasks WHERE task_id = ${input.taskId})
              -- A held request retried after a rate limit reuses its relay
              -- delivery id; the newer attempt replaces the logged one.
              ON CONFLICT (delivery_id) DO UPDATE SET
                outcome = excluded.outcome,
                signature_verified = excluded.signature_verified,
                missing_fields_json = excluded.missing_fields_json,
                rendered_prompt = excluded.rendered_prompt,
                error = excluded.error
            `;
            yield* pruneDeliveries(input.taskId, deliveryBucket(input.outcome, input.error));
          }),
        )
        .pipe(
          Effect.mapError((cause) =>
            taskError("Could not record webhook delivery.", { taskId: input.taskId, cause }),
          ),
        );
    };

    const markDeliveryFailed = (deliveryId: string, message: string) =>
      sql
        .withTransaction(
          Effect.gen(function* () {
            const [updated] = yield* sql<{ task_id: string }>`
              UPDATE scheduled_task_webhook_deliveries
              SET outcome = 'dispatch_failed', error = ${message}
              WHERE delivery_id = ${deliveryId}
              RETURNING task_id
            `;
            // An oversized prompt moves the row into the suppression bucket.
            if (updated !== undefined)
              yield* pruneDeliveries(updated.task_id, deliveryBucket("dispatch_failed", message));
          }),
        )
        .pipe(Effect.mapError(dedupeError));

    /** Sliding one-minute window for deliveries that can start work. */
    const takeRateSlot = (
      id: ScheduledTaskId,
      nowMs: number,
      rateWindows = webhookRateWindows,
      reservation = { at: nowMs },
    ) =>
      Ref.modify(
        rateWindows,
        (
          windows,
        ): readonly [
          "allowed" | "first_rejected" | "rejected",
          ReadonlyMap<ScheduledTaskId, RateWindow>,
        ] => {
          const current = windows.get(id);
          const recent = (current?.accepted ?? []).filter((entry) => nowMs - entry.at < 60_000);
          if (recent.length >= WEBHOOK_RATE_LIMIT_PER_MINUTE) {
            const first = current?.rejectedLogged !== true;
            return [
              first ? "first_rejected" : "rejected",
              new Map(windows).set(id, { accepted: recent, rejectedLogged: true }),
            ];
          }
          return [
            "allowed",
            new Map(windows).set(id, { accepted: [...recent, reservation], rejectedLogged: false }),
          ];
        },
      );

    const takeDedupeLogSlot = (id: ScheduledTaskId, nowMs: number) =>
      Ref.modify(webhookDedupeLogWindows, (windows) => {
        const recent = (windows.get(id) ?? []).filter((at) => nowMs - at < 60_000);
        return recent.length >= WEBHOOK_DEDUPE_LOG_PER_MINUTE
          ? ([false, windows] as const)
          : ([true, new Map(windows).set(id, [...recent, nowMs])] as const);
      });
    const releaseReplay = (deliveryId: string) =>
      releaseWebhookReplay(deliveryId).pipe(
        Effect.provideService(SqlClient.SqlClient, sql),
        Effect.mapError(dedupeError),
      );
    /** Sliding one-minute window of filtered requests written to the delivery log. */
    const takeFilteredLogSlot = (id: ScheduledTaskId, nowMs: number) =>
      Ref.modify(
        webhookFilteredLogWindows,
        (windows): readonly [boolean, ReadonlyMap<ScheduledTaskId, ReadonlyArray<number>>] => {
          const recent = (windows.get(id) ?? []).filter((at) => nowMs - at < 60_000);
          return recent.length >= WEBHOOK_FILTERED_LOG_PER_MINUTE
            ? [false, windows]
            : [true, new Map(windows).set(id, [...recent, nowMs])];
        },
      );

    const releaseFailedDelivery = Effect.fn("ScheduledTaskService.releaseFailedDelivery")(
      function* (deliveryId: string) {
        yield* releaseReplay(deliveryId);
        yield* sql`DELETE FROM scheduled_task_webhook_relay_deliveries WHERE relay_delivery_id IN (
          SELECT substr(value, ${"delivery:relay:".length + 1}) FROM scheduled_task_webhook_pending, json_each(delivery_ids_json)
          WHERE delivery_id = ${deliveryId} AND value LIKE 'delivery:relay:%'
        )`.pipe(Effect.mapError(dedupeError));
        if (deliveryId.startsWith("delivery:relay:"))
          yield* sql`DELETE FROM scheduled_task_webhook_relay_deliveries WHERE relay_delivery_id = ${deliveryId.slice("delivery:relay:".length)}`.pipe(
            Effect.mapError(dedupeError),
          );
      },
      (effect) => sql.withTransaction(effect).pipe(Effect.mapError(dedupeError)),
    );

    const discardPendingDelivery = Effect.fn("ScheduledTaskService.discardPendingDelivery")(
      function* (deliveryId: string, reason: string) {
        yield* markDeliveryFailed(deliveryId, reason);
        yield* releaseFailedDelivery(deliveryId);
        yield* sql`DELETE FROM scheduled_task_webhook_pending WHERE delivery_id = ${deliveryId}`;
      },
      (effect) => sql.withTransaction(effect),
    );

    const runPendingDelivery = Effect.fn("ScheduledTaskService.runPendingDelivery")(function* (
      task: ScheduledTask,
      entry: PendingDeliveryRow,
      source: PendingDeliverySource,
      prompt: string,
    ) {
      const { kind } = source;
      return yield* runTask(task, kind === "webhook" ? "webhook" : "scheduled", {
        ...source,
        deliveryId: entry.delivery_id,
        prompt,
        recovering: entry.state === "running",
      }).pipe(
        Effect.map(({ dispatchFailed }) =>
          dispatchFailed ? { outcome: "retry" as const } : { outcome: "started" as const },
        ),
        Effect.catchTags({
          PendingDeliverySkipped: ({ reason }) =>
            Effect.succeed({ outcome: "skipped" as const, reason }),
          PendingDeliveryBusy: () => Effect.succeed({ outcome: "busy" as const }),
          BotEventRoutePaused: () => Effect.succeed({ outcome: "retry_paused" as const }),
        }),
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.interrupt
            : Effect.logWarning("Pending event dispatch failed", { taskId: task.id, cause }).pipe(
                Effect.as({ outcome: "retry" as const }),
              ),
        ),
        Effect.tap(({ outcome }) => {
          if (kind === "poll" || outcome === "busy") return Effect.void;
          const metricOutcome = outcome === "retry" ? "failed" : outcome;
          return Effect.all([
            Effect.annotateCurrentSpan({ "scheduled_task.webhook.run_outcome": metricOutcome }),
            Metrics.increment(Metrics.webhookRunsTotal, { outcome: metricOutcome }),
          ]);
        }),
      );
    });

    // Delivery attributes belong to the enclosing triggerWebhook span.
    const observeDelivery = Effect.fnUntraced(function* (
      request: WebhookTriggerRequest,
      outcome: WebhookDeliveryOutcome,
      receivedAt: DateTime.DateTime | undefined,
      now: DateTime.DateTime | undefined,
    ) {
      const source = request.relayDeliveryId === undefined ? "direct" : "relay";
      yield* Effect.annotateCurrentSpan({
        "scheduled_task.webhook.outcome": outcome,
        "scheduled_task.webhook.source": source,
      });
      yield* Metrics.increment(Metrics.webhookDeliveriesTotal, { outcome, source });
      if (request.receivedAt !== undefined && receivedAt !== undefined && now !== undefined) {
        const heldMs = Math.max(
          0,
          DateTime.toEpochMillis(now) - DateTime.toEpochMillis(receivedAt),
        );
        yield* Effect.annotateCurrentSpan({ "scheduled_task.webhook.held_ms": heldMs });
        yield* Metric.update(Metrics.webhookHeldDelay, Duration.millis(heldMs));
      }
    });

    const triggerWebhook: ScheduledTaskService["Service"]["triggerWebhook"] = (request) =>
      triggerWebhookUnobserved(request).pipe(
        Effect.ensuring(pendingEvents.invalidate),
        Effect.tapError(() => observeDelivery(request, "error", undefined, undefined)),
        Metrics.withMetrics({ timer: Metrics.webhookDeliveryDuration }),
        Effect.withSpan("ScheduledTaskService.triggerWebhook", {
          attributes: {
            "scheduled_task.webhook.method": request.method,
            "scheduled_task.webhook.body_bytes": request.body.byteLength,
            "scheduled_task.webhook.source":
              request.relayDeliveryId === undefined ? "direct" : "relay",
          },
        }),
      );

    // triggerWebhook owns the operation span and its task-id annotation.
    const triggerWebhookUnobserved = Effect.fnUntraced(function* (request: WebhookTriggerRequest) {
      // Refused before any lookup or log, so a blocked hook neither runs nor records a delivery.
      if (webhookPolicyBlock !== undefined) {
        return yield* observeDelivery(request, "blocked_by_policy", undefined, undefined).pipe(
          Effect.as({ _tag: "blocked_by_policy" as const }),
        );
      }
      const taskId = decodeTaskId(request.hookId);
      const notFound = observeDelivery(request, "not_found", undefined, undefined).pipe(
        Effect.as({ _tag: "not_found" as const }),
      );
      if (Option.isNone(taskId)) return yield* notFound;
      const rows = yield* getRows(taskId.value).pipe(
        Effect.mapError((cause) =>
          taskError("Could not load schedule task.", { taskId: taskId.value, cause }),
        ),
      );
      const row = rows[0];
      // A wrong token is indistinguishable from an unknown hook, so the URL
      // does not reveal which hooks exist.
      if (
        row === undefined ||
        row.webhook_token === null ||
        !(yield* constantTimeEquals(request.token, row.webhook_token).pipe(
          Effect.provideService(Digest.Digest, digest),
        ))
      ) {
        return yield* notFound;
      }
      const task = yield* decodeRow(row);
      yield* Effect.annotateCurrentSpan({ "scheduled_task.id": task.id });
      const schedule = task.schedule;
      if (schedule.type !== "webhook") return yield* notFound;

      const now = yield* localNow;
      // Anyone can reach the tunnel directly and set the relay's header, so
      // a receive time is never later than now: a future one would pin the
      // delivery in the log and slip past the task's max age.
      const receivedAt =
        request.receivedAt === undefined
          ? now
          : DateTime.min(
              Option.getOrElse(DateTime.make(request.receivedAt), () => now),
              now,
            );
      const observe = (outcome: WebhookDeliveryOutcome) =>
        observeDelivery(request, outcome, receivedAt, now);
      const deliveryId = ScheduledTaskWebhookDeliveryId.make(
        request.relayDeliveryId === undefined
          ? `delivery:${yield* random
              .uuidV4()
              .pipe(
                Effect.mapError((cause) => taskError("Could not generate delivery id.", { cause })),
              )}`
          : `delivery:relay:${request.relayDeliveryId}`,
      );
      const relayDeliveryId = request.relayDeliveryId;
      const relaySeen =
        relayDeliveryId === undefined
          ? Effect.succeed(false)
          : sql`SELECT 1 FROM scheduled_task_webhook_relay_deliveries WHERE relay_delivery_id = ${relayDeliveryId}`.pipe(
              NodeSqliteClient.readOnly,
              Effect.map((rows) => rows.length > 0),
              Effect.mapError(dedupeError),
            );
      if (yield* relaySeen) {
        yield* observe("duplicate");
        return { _tag: "accepted" as const, deliveryId, outcome: "duplicate" as const };
      }
      return yield* Effect.gen(function* () {
        const log = (
          outcome: ScheduledTaskWebhookDeliveryOutcome,
          details: {
            readonly signatureVerified?: boolean;
            readonly missing?: ReadonlyArray<string>;
            readonly renderedPrompt?: string;
            readonly error?: string;
          } = {},
        ) =>
          recordDelivery({
            id: deliveryId,
            taskId: task.id,
            receivedAt: iso(receivedAt),
            request,
            outcome,
            signatureVerified: details.signatureVerified ?? false,
            missing: details.missing ?? [],
            renderedPrompt: details.renderedPrompt ?? null,
            ...(details.error === undefined ? {} : { error: details.error }),
          });

        // Reject floods before signature work or rejection-log writes; valid
        // deliveries give this reservation back once validation succeeds.
        const rejectionReservation = { at: DateTime.toEpochMillis(now) };
        const rejectionSlot = yield* takeRateSlot(
          task.id,
          DateTime.toEpochMillis(now),
          webhookRejectedRateWindows,
          rejectionReservation,
        );
        if (rejectionSlot !== "allowed") {
          if (rejectionSlot === "first_rejected") yield* log("rate_limited");
          yield* observe("rate_limited");
          return { _tag: "rate_limited", outcome: "rate_limited" } as const;
        }
        if (!task.enabled) {
          yield* log("disabled");
          yield* observe("disabled");
          return { _tag: "disabled" as const };
        }
        const signature = schedule.signature;
        if (signature !== null) {
          const verified =
            row.webhook_secret !== null &&
            (yield* verifyWebhookSignature({
              signature,
              secret: row.webhook_secret,
              headers: request.headers,
              body: request.body,
            }).pipe(Effect.provideService(Mac.Mac, mac)));
          if (!verified) {
            yield* log("rejected_signature");
            yield* observe("rejected_signature");
            return { _tag: "rejected_signature" as const };
          }
        }
        const maxAgeMinutes = schedule.maxDeliveryAgeMinutes ?? null;
        if (
          maxAgeMinutes !== null &&
          DateTime.toEpochMillis(now) - DateTime.toEpochMillis(receivedAt) > maxAgeMinutes * 60_000
        ) {
          yield* log("expired", { signatureVerified: signature !== null });
          yield* observe("expired");
          return { _tag: "expired" as const };
        }

        const refundRejectionSlot = Ref.update(webhookRejectedRateWindows, (windows) => {
          const current = windows.get(task.id);
          if (current === undefined) return windows;
          return new Map(windows).set(task.id, {
            ...current,
            accepted: current.accepted.filter((entry) => entry !== rejectionReservation),
          });
        });

        const failedFilter = findFailedTaskEventFilter(task, request);
        if (failedFilter !== null) {
          if (yield* takeFilteredLogSlot(task.id, DateTime.toEpochMillis(now))) {
            yield* log("filtered", {
              signatureVerified: signature !== null,
              error: describeFailedWebhookFilter(failedFilter),
            });
          }
          yield* refundRejectionSlot;
          yield* observe("filtered");
          return { _tag: "accepted", deliveryId, outcome: "filtered" } as const;
        }

        const runWindow = (yield* Ref.get(webhookRateWindows)).get(task.id);
        if (
          schedule.dedupe === undefined &&
          task.cooldownSeconds == null &&
          (runWindow?.accepted.filter((entry) => DateTime.toEpochMillis(now) - entry.at < 60_000)
            .length ?? 0) >= WEBHOOK_RATE_LIMIT_PER_MINUTE
        ) {
          if ((yield* takeRateSlot(task.id, DateTime.toEpochMillis(now))) === "first_rejected")
            yield* log("rate_limited");
          yield* observe("rate_limited");
          return { _tag: "rate_limited", outcome: "rate_limited" } as const;
        }
        const coalesceKey = webhookCoalesceKey(task, request);
        const frameId =
          coalesceKey === ""
            ? yield* random.randomBytes(6).pipe(
                Effect.map((bytes) => Buffer.from(bytes).toString("hex")),
                Effect.mapError((cause) => taskError("Could not generate frame id.", { cause })),
              )
            : undefined;
        const rendered =
          frameId === undefined ? undefined : renderWebhookPrompt(task.prompt, request, frameId);
        // Providers trim the prompt before checking, so whitespace around it is free.
        if (
          rendered !== undefined &&
          rendered.prompt.trim().length > PROVIDER_SEND_TURN_MAX_INPUT_CHARS
        ) {
          yield* log("dispatch_failed", {
            signatureVerified: signature !== null,
            missing: rendered.missing,
            renderedPrompt: rendered.prompt,
            error: PROMPT_TOO_LONG,
          });
          yield* observe("prompt_too_long");
          return { _tag: "accepted", deliveryId, outcome: "prompt_too_long" } as const;
        }
        const reserve = takeRateSlot(task.id, DateTime.toEpochMillis(now)).pipe(
          Effect.flatMap((slot) => (slot === "allowed" ? Effect.void : Effect.fail(slot))),
        );
        const checkCapacity = Effect.gen(function* () {
          const [row] = yield* sql<{ count: number }>`
              SELECT COUNT(*) AS count FROM scheduled_task_webhook_pending
              WHERE task_id = ${task.id} AND state IN ('pending', 'dispatching', 'running')`;
          if ((row?.count ?? 0) >= WEBHOOK_MAX_QUEUED_PER_TASK)
            return yield* Effect.fail("queue_full" as const);
        }).pipe(Effect.mapError((cause) => (cause === "queue_full" ? cause : dedupeError(cause))));

        // Relay claims, replay keys and pending payloads commit together before the 202.
        const admitted = yield* sql
          .withTransaction(
            Effect.gen(function* () {
              if (yield* relaySeen) return "duplicate" as const;
              const [current] = yield* sql<{ enabled: number }>`
              SELECT enabled FROM scheduled_tasks WHERE task_id = ${task.id}
              AND created_at = ${task.createdAt} AND webhook_token = ${row.webhook_token}
              AND webhook_secret IS ${row.webhook_secret} AND schedule_json = ${row.schedule_json}
              AND event_pipeline_json IS ${row.event_pipeline_json ?? null}`;
              if (current === undefined) return "not_found" as const;
              if (current.enabled !== 1) return "disabled" as const;
              const admittedAt = DateTime.toEpochMillis(yield* localNow);
              const outcome = yield* acceptWebhookDedupe({
                task,
                request,
                deliveryId,
                now: admittedAt,
                coalesceKey,
                cooldownUntil: yield* cooldownEndsAt(task),
                ...(frameId === undefined ? {} : { frameId }),
                reserve,
                reserveCoalescedLog: takeDedupeLogSlot(task.id, admittedAt),
                checkCapacity,
                replaceDeliveryRequest: (ownerId) => replaceDeliveryRequest(ownerId, request),
              }).pipe(Effect.provideService(SqlClient.SqlClient, sql));
              if (outcome === "duplicate") {
                if (yield* takeDedupeLogSlot(task.id, admittedAt))
                  yield* log("duplicate", { signatureVerified: signature !== null });
                return outcome;
              }
              if (relayDeliveryId !== undefined) {
                yield* sql`INSERT INTO scheduled_task_webhook_relay_deliveries (relay_delivery_id, task_id, seen_at)
                VALUES (${relayDeliveryId}, ${task.id}, ${iso(now)})`;
                yield* sql`DELETE FROM scheduled_task_webhook_relay_deliveries AS relay
                WHERE seen_at < ${iso(DateTime.subtract(now, { hours: 48 }))}
                AND NOT EXISTS (SELECT 1 FROM scheduled_task_webhook_pending p, json_each(p.delivery_ids_json) member
                  WHERE p.task_id = relay.task_id AND member.value = 'delivery:relay:' || relay.relay_delivery_id)`;
              }
              if (outcome !== "coalesced_unlogged") {
                yield* log(outcome === "coalesced" ? outcome : "accepted", {
                  signatureVerified: signature !== null,
                  ...(outcome !== "ready" || rendered === undefined
                    ? {}
                    : {
                        missing: rendered.missing,
                        renderedPrompt: rendered.prompt,
                      }),
                });
              }
              return outcome;
            }),
          )
          .pipe(
            Effect.catch((cause) =>
              cause === "first_rejected" || cause === "rejected" || cause === "queue_full"
                ? Effect.succeed(cause)
                : Effect.fail(isScheduledTaskError(cause) ? cause : dedupeError(cause)),
            ),
          );
        if (admitted !== "coalesced" && admitted !== "coalesced_unlogged")
          yield* refundRejectionSlot;
        if (admitted === "not_found" || admitted === "disabled") {
          yield* observe(admitted);
          return admitted === "not_found"
            ? ({ _tag: "not_found" } as const)
            : ({ _tag: "disabled" } as const);
        }
        if (admitted === "first_rejected" || admitted === "rejected" || admitted === "queue_full") {
          if (admitted === "first_rejected") yield* log("rate_limited");
          const outcome = admitted === "queue_full" ? admitted : "rate_limited";
          yield* observe(outcome);
          return { _tag: "rate_limited", outcome } as const;
        }
        const outcome =
          admitted === "pending" || admitted === "ready"
            ? "accepted"
            : admitted === "coalesced_unlogged"
              ? "coalesced"
              : admitted;
        yield* observe(outcome);
        if (admitted === "ready") yield* wakePendingTask(task.id).pipe(withLocalTracing);
        return { _tag: "accepted", deliveryId, outcome } as const;
      });
    });

    const nextPendingDelivery = (taskId: ScheduledTaskId) =>
      sql<PendingDeliveryRow>`SELECT delivery_id, coalesce_key, due_at, task_json, request_json, collected_requests_json, state
        FROM scheduled_task_webhook_pending WHERE task_id = ${taskId}
        ORDER BY CASE WHEN state IN ('running', 'completed', 'failed') THEN 0 ELSE 1 END, due_at, rowid LIMIT 1`.pipe(
        NodeSqliteClient.readOnly,
      );

    const claimPendingDelivery = Effect.fn("ScheduledTaskService.claimPendingDelivery")(
      function* (taskId: ScheduledTaskId, current: ScheduledTask | null, now: number) {
        const [entry] = yield* nextPendingDelivery(taskId);
        if (entry === undefined || entry.state === "completed" || entry.state === "failed")
          return entry;
        if (current?.enabled !== true || entry.due_at > now) return undefined;
        if (entry.state === "running") return entry;
        const isPoll = entry.coalesce_key === POLL_COOLDOWN_KEY;
        if ((current.schedule.type === "webhook") !== isPoll) {
          const cooldown = yield* cooldownEndsAt(current);
          if (cooldown !== null && entry.due_at <= cooldown) {
            if (cooldown > now) {
              yield* sql`UPDATE scheduled_task_webhook_pending SET due_at = ${cooldown}
                WHERE task_id = ${taskId} AND state IN ('pending', 'dispatching') AND due_at < ${cooldown}`;
              yield* pendingEvents.invalidate;
              return undefined;
            }
            if (!isPoll)
              yield* foldWebhookCooldown(current, cooldown).pipe(
                Effect.provideService(SqlClient.SqlClient, sql),
              );
          }
        }
        const [claimed] =
          yield* sql<PendingDeliveryRow>`UPDATE scheduled_task_webhook_pending SET state = 'dispatching'
          WHERE delivery_id = ${entry.delivery_id} RETURNING delivery_id, coalesce_key, due_at, task_json, request_json, collected_requests_json, state`;
        return claimed;
      },
      (effect) => sql.withTransaction(effect),
    );

    const drainPendingTask = Effect.fn("ScheduledTaskService.drainPendingTask")(function* (
      taskId: ScheduledTaskId,
    ) {
      while (!(yield* Ref.get(activeRuns)).has(taskId)) {
        const now = DateTime.toEpochMillis(yield* localNow);
        const current = yield* findTask(taskId);
        const entry = yield* claimPendingDelivery(taskId, current, now);
        if (entry === undefined) return;
        const remove = sql`DELETE FROM scheduled_task_webhook_pending WHERE delivery_id = ${entry.delivery_id}`;
        if (entry.state === "completed") {
          yield* remove;
          continue;
        }
        if (entry.state === "failed") {
          yield* discardPendingDelivery(entry.delivery_id, "The run failed to start.");
          continue;
        }

        const isPoll = entry.coalesce_key === POLL_COOLDOWN_KEY;
        const payload = yield* Effect.gen(function* () {
          const snapshot = yield* decodePendingTask(entry.task_json);
          if (isPoll) {
            const { prompt, sourceRevision } = yield* decodePollPrompt(entry.request_json);
            return {
              kind: "poll" as const,
              task: snapshot,
              prompt,
              sourceRevision: sourceRevision ?? 0,
            };
          }
          const request = yield* decodePendingRequest(entry.request_json);
          const canUpdatePrompt =
            entry.state === "dispatching" && entry.coalesce_key !== entry.delivery_id;
          const task =
            canUpdatePrompt &&
            current?.createdAt === snapshot.createdAt &&
            current.prompt !== snapshot.prompt
              ? { ...snapshot, prompt: current.prompt }
              : snapshot;
          return {
            kind: "webhook" as const,
            task,
            taskJson: task === snapshot ? null : yield* encodePendingTask(task),
            request,
          };
        }).pipe(Effect.result);
        if (Result.isFailure(payload)) {
          yield* discardPendingDelivery(
            entry.delivery_id,
            "The pending event payload could not be prepared.",
          );
          continue;
        }
        const prepared = payload.success;
        let prompt: string;
        if (prepared.kind === "poll") {
          prompt = prepared.prompt;
        } else {
          const frameId =
            prepared.request.frameId ?? Buffer.from(yield* random.randomBytes(6)).toString("hex");
          const request = materializePendingWebhookRequest(
            prepared.request,
            entry.collected_requests_json,
          );
          const rendered = renderWebhookPrompt(prepared.task.prompt, request, frameId);
          prompt = rendered.prompt;
          if (prompt.trim().length > PROVIDER_SEND_TURN_MAX_INPUT_CHARS) {
            yield* discardPendingDelivery(entry.delivery_id, PROMPT_TOO_LONG);
            continue;
          }
          yield* sql`UPDATE scheduled_task_webhook_pending SET task_json = COALESCE(${prepared.taskJson}, task_json),
            request_json = json_set(request_json, '$.frameId', ${frameId}) WHERE delivery_id = ${entry.delivery_id}`;
          yield* sql`UPDATE scheduled_task_webhook_deliveries SET outcome = 'accepted', error = NULL, rendered_prompt = ${loggedWebhookPrompt(prompt)}, missing_fields_json = ${encodeMissingFieldsJson(rendered.missing)} WHERE delivery_id = ${entry.delivery_id}`;
        }

        const run = yield* runPendingDelivery(prepared.task, entry, prepared, prompt);
        if (run.outcome === "busy") return;
        if (run.outcome === "retry" || run.outcome === "retry_paused") {
          const retryAt = DateTime.toEpochMillis(yield* localNow) + PENDING_RETRY_MS;
          const exhausted = yield* sql.withTransaction(
            Effect.gen(function* () {
              if (!isPoll) {
                yield* markDeliveryFailed(
                  entry.delivery_id,
                  "The run failed to start. It will be retried.",
                );
              }
              const [retry] = yield* sql<{ attempts: number }>`UPDATE scheduled_task_webhook_pending
                SET due_at = ${retryAt}, request_json = ${
                  isPoll && run.outcome === "retry" ? incrementPollAttempts : sql`request_json`
                }
                WHERE delivery_id = ${entry.delivery_id} AND state IN ('running', 'dispatching')
                RETURNING COALESCE(json_extract(request_json, '$.attempts'), 0) AS attempts`;
              if (!isPoll || retry === undefined) return false;
              if (retry.attempts >= MAX_POLL_RETRY_ATTEMPTS) {
                yield* recordPipelineAudit({
                  taskId,
                  outcome: "dispatch_failed",
                  receivedAt: iso(DateTime.makeUnsafe(now)),
                  error: "The poll batch could not be delivered after repeated attempts.",
                  renderedPrompt: prompt,
                  method: "POLL",
                });
                yield* remove;
                return true;
              }
              // Keep later batches behind this retry even if it failed before entering running.
              yield* sql`UPDATE scheduled_task_webhook_pending SET due_at = ${retryAt}
                WHERE task_id = ${taskId} AND coalesce_key = ${POLL_COOLDOWN_KEY}
                  AND state IN ('pending', 'dispatching') AND due_at < ${retryAt}`;
              return false;
            }),
          );
          if (exhausted) continue;
          return;
        }
        if (run.outcome === "skipped") yield* discardPendingDelivery(entry.delivery_id, run.reason);
        else yield* remove;
      }
    });

    const wakePendingTask = Effect.fn("ScheduledTaskService.wakePendingTask")(function* (
      taskId: ScheduledTaskId,
    ) {
      yield* Effect.acquireUseRelease(
        Ref.modify(pendingInFlight, (active) =>
          active.has(taskId)
            ? ([false, active] as const)
            : ([true, new Set(active).add(taskId)] as const),
        ),
        (reserved) =>
          reserved
            ? drainPendingTask(taskId).pipe(
                Effect.catch((cause) =>
                  Effect.logWarning("Pending event dispatch failed", { taskId, cause }),
                ),
                Effect.withSpan("ScheduledTaskService.dispatchPendingEvent", { root: true }),
              )
            : Effect.void,
        (reserved) =>
          reserved
            ? Ref.update(pendingInFlight, (active) => {
                const next = new Set(active);
                next.delete(taskId);
                return next;
              })
            : Effect.void,
      ).pipe(Effect.forkIn(serviceScope));
    });

    const dispatchPending = Effect.fn("ScheduledTaskService.dispatchPendingEvents", {
      attributes: routineSpan,
    })(function* () {
      const now = DateTime.toEpochMillis(yield* localNow);
      if (yield* pendingEvents.isIdle(now)) return;
      const readVersion = yield* pendingEvents.version;
      const tasks = yield* sql<{ task_id: ScheduledTaskId }>`
        SELECT DISTINCT p.task_id FROM scheduled_task_webhook_pending p
        JOIN scheduled_tasks t ON t.task_id = p.task_id
        WHERE p.state IN ('completed', 'failed') OR (t.enabled = 1 AND p.due_at <= ${now})
      `.pipe(NodeSqliteClient.readOnly);
      if (tasks.length === 0) {
        const [next] = yield* sql<{
          due_at: number | null;
        }>`SELECT MIN(p.due_at) AS due_at FROM scheduled_task_webhook_pending p
          JOIN scheduled_tasks t ON t.task_id = p.task_id WHERE t.enabled = 1`.pipe(
          NodeSqliteClient.readOnly,
        );
        yield* pendingEvents.record(readVersion, next?.due_at ?? Infinity, now);
      }
      yield* Effect.forEach(tasks, ({ task_id }) => wakePendingTask(task_id), { discard: true });
    });
    yield* scheduler.register("webhook-coalescing", dispatchPending());

    const getHealth: ScheduledTaskService["Service"]["getHealth"] = Effect.fn(
      "ScheduledTaskService.getHealth",
    )(function* (input) {
      const task = yield* loadTask(input.id);
      const sourceId = `task:${task.id}`;
      const pollerState = Option.isSome(eventSourcePollerOpt)
        ? yield* eventSourcePollerOpt.value.getState(sourceId)
        : yield* sql<{
            cursor: string | null;
            consecutive_errors: number;
            last_healthy_at: string | null;
            truncated: number;
          }>`
            SELECT cursor, consecutive_errors, last_healthy_at, truncated
            FROM event_source_state
            WHERE source_id = ${sourceId}
            LIMIT 1
          `.pipe(
            NodeSqliteClient.readOnly,
            Effect.map((rows) =>
              rows[0] === undefined
                ? null
                : {
                    cursor: rows[0].cursor,
                    consecutiveErrors: Number(rows[0].consecutive_errors ?? 0),
                    lastHealthyAt: rows[0].last_healthy_at,
                    truncated: Number(rows[0].truncated ?? 0) !== 0,
                  },
            ),
            Effect.orElseSucceed(() => null),
          );

      const deliveries = yield* sql<{ outcome: string }>`
        SELECT outcome FROM scheduled_task_webhook_deliveries
        WHERE task_id = ${task.id}
      `.pipe(
        NodeSqliteClient.readOnly,
        Effect.mapError((cause) =>
          taskError("Could not read scheduled task health.", { taskId: task.id, cause }),
        ),
      );

      let filteredCount = 0;
      let gatedOutCount = 0;
      let degradedPassCount = 0;
      let cooldownCount = 0;
      let dispatchedCount = 0;
      for (const row of deliveries) {
        switch (row.outcome) {
          case "filtered":
            filteredCount += 1;
            break;
          case "gated_out":
            gatedOutCount += 1;
            break;
          case "gray_passed":
          case "gate_error_passed":
            degradedPassCount += 1;
            break;
          case "cooldown":
            cooldownCount += 1;
            break;
          case "accepted":
          case "routed_archive":
          case "routed_quiet":
          case "routed_worker":
          case "routed_wake":
            dispatchedCount += 1;
            break;
        }
      }

      const consecutiveErrors = pollerState?.consecutiveErrors ?? 0;
      const truncated = pollerState?.truncated ?? false;
      const status = !task.enabled
        ? ("paused" as const)
        : consecutiveErrors >= 3
          ? ("disconnected" as const)
          : consecutiveErrors > 0 || task.lastRunStatus === "failed" || truncated
            ? ("degraded" as const)
            : ("healthy" as const);

      return {
        taskId: task.id,
        status,
        consecutiveErrors,
        lastHealthyAt: pollerState?.lastHealthyAt ?? task.lastRunAt,
        truncated,
        cursor: pollerState?.cursor ?? null,
        totalDeliveries: deliveries.length,
        filteredCount,
        gatedOutCount,
        degradedPassCount,
        cooldownCount,
        dispatchedCount,
      } satisfies ScheduledTaskSourceHealth;
    });

    const replay: ScheduledTaskService["Service"]["replay"] = Effect.fn(
      "ScheduledTaskService.replay",
    )(function* (input) {
      const task = yield* loadTask(input.id);

      let filterInput: FilterableEventInput = {};
      let sampleWebhookReq: WebhookRequest | null = null;
      let sampleSummaryText = "";

      if (input.samplePayload !== undefined) {
        const raw = input.samplePayload;
        if (
          raw !== null &&
          typeof raw === "object" &&
          !Array.isArray(raw) &&
          ("body" in raw ||
            "headers" in raw ||
            "query" in raw ||
            "event" in raw ||
            "diff" in raw ||
            "prev" in raw)
        ) {
          filterInput = raw as EventFilterPayload;
        } else {
          filterInput = { body: raw, event: raw };
        }
        sampleSummaryText = typeof raw === "string" ? raw : safeJsonStringify(raw, 2);
      } else {
        const deliveryRows = yield* (
          input.deliveryId !== undefined
            ? sql<WebhookDeliveryRow>`
                SELECT d.*, 0 AS pending_window
                FROM scheduled_task_webhook_deliveries d
                WHERE task_id = ${task.id} AND delivery_id = ${input.deliveryId}
                LIMIT 1
              `
            : task.eventSource != null
              ? Effect.succeed([])
              : sql<WebhookDeliveryRow>`
                SELECT d.*, 0 AS pending_window
                FROM scheduled_task_webhook_deliveries d
                WHERE task_id = ${task.id}
                ORDER BY received_at DESC, rowid DESC
                LIMIT 1
              `
        ).pipe(
          NodeSqliteClient.readOnly,
          Effect.orElseSucceed(() => [] as ReadonlyArray<WebhookDeliveryRow>),
        );
        const deliveryRow = deliveryRows[0];
        if (deliveryRow?.method === "POLL") {
          filterInput = parseReplaySnapshotPayload(deliveryRow.body);
          sampleSummaryText = deliveryRow.body;
        } else if (deliveryRow !== undefined) {
          const req: WebhookRequest = {
            method: deliveryRow.method,
            path: `/api/hooks/${task.id}`,
            query: deliveryRow.query,
            headers: deliveryHeaders(deliveryRow),
            bodyText: deliveryRow.body,
          };
          sampleWebhookReq = req;
          filterInput = req;
          sampleSummaryText = deliveryRow.body;
        } else {
          const snapshotRows = yield* sql<{ last_snapshot_json: string | null }>`
            SELECT last_snapshot_json FROM event_source_state
            WHERE source_id = ${`task:${task.id}`}
            LIMIT 1
          `.pipe(
            NodeSqliteClient.readOnly,
            Effect.orElseSucceed(() => [] as ReadonlyArray<{ last_snapshot_json: string | null }>),
          );
          const snap = snapshotRows[0]?.last_snapshot_json ?? null;
          if (snap !== null) {
            filterInput = parseReplaySnapshotPayload(snap);
            sampleSummaryText = snap;
          }
        }
      }

      const failedFilter = findFailedTaskEventFilter(task, filterInput);
      const matchedFilters = failedFilter === null;
      const failedFilterDescription =
        failedFilter === null ? null : describeFailedWebhookFilter(failedFilter);

      const resolvedPrompt =
        sampleWebhookReq !== null
          ? renderWebhookPrompt(task.prompt, sampleWebhookReq, "replay").prompt
          : sampleSummaryText !== ""
            ? `${task.prompt}\n\n${sampleSummaryText}`
            : task.prompt;

      let gateOutcome: ScheduledTaskReplayResult["gateOutcome"] = null;
      let gateConfidence: number | null = null;
      let gateReason: string | null = null;
      let gateDegradedReason: string | null = null;
      let gateLatencyMs: number | null = null;
      let gateModelLabel: string | null = null;
      let gateDegradedOrGray = false;
      let gateNotice: string | undefined = undefined;

      if (
        matchedFilters &&
        input.runSemanticGate !== false &&
        task.semanticGate?.enabled === true &&
        Option.isSome(textGenerationOpt)
      ) {
        const gateModel = yield* resolveGateModel(task);
        const gateRes = yield* evaluateSemanticGate({
          ...gateModel,
          cwd: process.cwd(),
          projectId: task.projectId,
          policy: task.semanticGate.condition,
          eventSummary: resolvedPrompt,
          ...(task.semanticGate.dropConfidenceThreshold !== undefined
            ? { dropConfidenceThreshold: task.semanticGate.dropConfidenceThreshold }
            : {}),
          ...(task.semanticGate.timeoutMs !== undefined
            ? { timeoutMs: task.semanticGate.timeoutMs }
            : {}),
        }).pipe(Effect.provideService(TextGeneration.TextGeneration, textGenerationOpt.value));

        gateOutcome = gateRes.outcome;
        gateConfidence = gateRes.confidence;
        gateReason = gateRes.reason;
        gateDegradedReason = gateRes.degradedReason ?? null;
        gateLatencyMs = gateRes.latencyMs;
        gateModelLabel = gateRes.modelLabel;
        if (isSemanticGateDegraded(gateRes)) {
          gateDegradedOrGray = true;
          gateNotice = `[Gate ${gateRes.outcome}: ${gateRes.degradedReason ?? ""}, ${gateRes.reason}]`;
        }
      }

      const blockedByPipeline = !matchedFilters || gateOutcome === "drop";
      let resolvedTier: BotEventActionTier | null =
        task.targetBotId == null ? null : (task.botActionTier ?? "wake_coordinator");
      let wouldWakeCoordinator = false;
      let previewText: string | null = null;

      if (!blockedByPipeline) {
        const payloadText =
          gateNotice !== undefined ? `${gateNotice}\n\n${resolvedPrompt}` : resolvedPrompt;
        if (task.targetBotId != null) {
          if (botEventRouter === null)
            return yield* taskError("The Bot event router is unavailable.", { taskId: task.id });
          const routeRes = yield* botEventRouter({
            botId: task.targetBotId,
            tier: resolvedTier ?? "wake_coordinator",
            dedupeKey: `st:${task.id}:replay`,
            title: task.title,
            summary: resolvedPrompt.slice(0, 240),
            payloadText: resolvedPrompt,
            gateDegradedOrGray,
            ...(gateNotice !== undefined ? { gateNotice } : {}),
            dryRun: true,
          }).pipe(
            Effect.catchTags({
              BotEventRoutePaused: ({ message }) =>
                Effect.fail(taskError(message, { taskId: task.id })),
              BotEventRouteRejected: ({ message }) =>
                Effect.fail(taskError(message, { taskId: task.id })),
            }),
          );
          resolvedTier = routeRes.tier;
          wouldWakeCoordinator = routeRes.wouldWakeCoordinator;
          previewText = routeRes.previewText ?? null;
        } else {
          wouldWakeCoordinator = resolvedTier === null || resolvedTier === "wake_coordinator";
          previewText = payloadText.slice(0, 500);
        }
      }

      return {
        taskId: task.id,
        matchedFilters,
        failedFilterDescription,
        gateOutcome,
        gateConfidence,
        gateReason,
        gateDegradedReason,
        gateLatencyMs,
        gateModelLabel,
        resolvedTier,
        wouldWakeCoordinator,
        previewText,
      } satisfies ScheduledTaskReplayResult;
    });

    return ScheduledTaskService.of({
      list,
      subscribeList,
      upsert,
      setEnabled,
      delete: deleteTask,
      deleteForThread,
      moveThreadTasks,
      runNow,
      rotateWebhookToken,
      listWebhookDeliveries,
      getWebhookDelivery,
      getHealth,
      replay,
      triggerWebhook,
      registerPromptResolver,
      registerBotEventRouter,
      registerGateModelResolver,
    });
  }),
);
