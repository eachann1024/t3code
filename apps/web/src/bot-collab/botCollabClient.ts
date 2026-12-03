import { environmentEndpointUrl } from "@t3tools/client-runtime/environment";
import { ManagedRelay } from "@t3tools/client-runtime/relay";
import {
  botSnapshotRecordKey,
  BOT_SNAPSHOT_DELTA_ACCEPT,
  decodeBotPatrolSettings,
  decodeBotStaleItemsSettings,
  decodeBotWrapUpSettings,
  decodeBotTidySettings,
  hasModernBotRoutineShape,
  type BotGlobalDefaults,
  type BotOverrideKey,
  type BotQuickAskEscalateInput,
  type BotQuickAskEscalateResult,
  type BotQuickAskResult,
  type BotSnapshotDelta,
  type BotWrapUpTriggerResult,
  type EnvironmentId,
  type ModelSelection,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import type { HttpMethod } from "effect/http";
import { useSyncExternalStoreWithSelector } from "use-sync-external-store/with-selector";

import { resolvePrimaryEnvironmentHttpUrl } from "../environments/primary";
import { readDesktopPrimaryBearerToken } from "../environments/primary/desktopAuth";
import * as Runtime from "../lib/runtime";
import { readPrimaryEnvironmentId } from "../state/environments";
import { readPreparedConnection } from "../state/session";
import type {
  BotCollabSnapshot,
  BotFiles,
  BotItemRecord,
  BotMemoryBatchRecord,
  BotMemoryLineRecord,
  BotPatrolUpdatePatch,
  BotRecord,
  BotRole,
  BotStaleAfterDays,
  BotStaleItemsUpdatePatch,
  BotWrapUpUpdatePatch,
  BotTidyUpdatePatch,
} from "./types";

const EMPTY_SNAPSHOT: BotCollabSnapshot = {
  version: 0,
  bots: [],
  runs: [],
  tasks: [],
  questions: [],
  gates: [],
  events: [],
  items: [],
  memoryLines: [],
  memoryBatches: [],
  peerRequests: [],
  timelineRecords: [],
  patrolNextRunByBotId: {},
  tidyNextRunByBotId: {},
};

interface StoreState {
  readonly environmentId: EnvironmentId | null;
  readonly snapshot: BotCollabSnapshot;
  readonly connected: boolean;
  readonly hasSnapshot: boolean;
  readonly loading: boolean;
  readonly error: string | null;
}

interface EnvEntry {
  state: StoreState;
  listeners: Set<() => void>;
  streamController: AbortController | null;
  streamEpoch: number;
  refreshing: Promise<string | null> | null;
  queuedRefresh: Promise<string | null> | null;
  readonly markingSeen: Map<string, Promise<void>>;
  readonly subscribe: (listener: () => void) => () => void;
  readonly getSnapshot: () => StoreState;
}

const entries = new Map<string, EnvEntry>();
const customRoutineSupportByEnv = new Map<string, boolean>();

function keyFor(environmentId: EnvironmentId | null): string {
  return environmentId ?? "__none__";
}

function normalizeBotRecord(raw: BotRecord): BotRecord {
  const staleItems = decodeBotStaleItemsSettings(raw.staleItems, raw.staleAfterDays);
  const sidebarOrder = raw.sidebarOrder;
  return {
    ...raw,
    sidebarOrder:
      typeof sidebarOrder === "number" && Number.isFinite(sidebarOrder) ? sidebarOrder : 0,
    tidy: decodeBotTidySettings(raw.tidy),
    patrol: decodeBotPatrolSettings(raw.patrol),
    staleItems,
    staleAfterDays: staleItems.on ? staleItems.days : null,
    wrapUp: decodeBotWrapUpSettings(raw.wrapUp),
    // Servers without setting inheritance do not report overrides; null keeps that visible.
    overrides: Array.isArray(raw.overrides) ? raw.overrides : null,
  };
}

function normalizeBotCollabSnapshot(
  environmentId: EnvironmentId | null,
  raw: BotCollabSnapshot,
): BotCollabSnapshot {
  if (Array.isArray(raw.bots) && raw.bots.length > 0) {
    customRoutineSupportByEnv.set(
      keyFor(environmentId),
      raw.bots.every((bot) => hasModernBotRoutineShape(bot)),
    );
  }
  return {
    ...raw,
    ...(Array.isArray(raw.bots) ? { bots: raw.bots.map(normalizeBotRecord) } : {}),
  };
}

function normalizeBotResponse(environmentId: EnvironmentId | null, raw: BotRecord): BotRecord {
  customRoutineSupportByEnv.set(keyFor(environmentId), hasModernBotRoutineShape(raw));
  return normalizeBotRecord(raw);
}

export function readBotSupportsCustomRoutine(
  environmentId: EnvironmentId | null,
  rawBot?: unknown,
): boolean | null {
  const recorded = customRoutineSupportByEnv.get(keyFor(environmentId));
  if (recorded !== undefined) return recorded;
  return rawBot === undefined ? null : hasModernBotRoutineShape(rawBot);
}

function getEntry(environmentId: EnvironmentId | null): EnvEntry {
  const key = keyFor(environmentId);
  let entry = entries.get(key);
  if (!entry) {
    const newEntry: EnvEntry = {
      state: {
        environmentId,
        snapshot: EMPTY_SNAPSHOT,
        connected: false,
        hasSnapshot: false,
        loading: false,
        error: null,
      },
      listeners: new Set(),
      streamController: null,
      streamEpoch: 0,
      refreshing: null,
      queuedRefresh: null,
      markingSeen: new Map(),
      subscribe: (listener) => subscribe(environmentId, listener),
      getSnapshot: () => getEntry(environmentId).state,
    };
    entry = newEntry;
    entries.set(key, entry);
  }
  return entry;
}

function setEntryState(environmentId: EnvironmentId | null, patch: Partial<StoreState>) {
  const entry = getEntry(environmentId);
  const next = { ...entry.state, ...patch };
  if (
    next.snapshot === entry.state.snapshot &&
    next.connected === entry.state.connected &&
    next.hasSnapshot === entry.state.hasSnapshot &&
    next.loading === entry.state.loading &&
    next.error === entry.state.error
  ) {
    return;
  }
  entry.state = next;
  for (const listener of entry.listeners) {
    listener();
  }
}

async function resolveTargetAndAuthInit(
  environmentId: EnvironmentId | null,
  path: string,
  init?: RequestInit,
): Promise<{ readonly url: string; readonly fetchInit: RequestInit }> {
  const headers = new Headers(init?.headers);
  const method = (init?.method ?? "GET").toUpperCase() as HttpMethod.HttpMethod;
  const prepared = environmentId ? readPreparedConnection(environmentId) : null;

  if (prepared !== null) {
    const url = environmentEndpointUrl(prepared.httpBaseUrl, path);
    const auth = prepared.httpAuthorization;
    if (auth === null) {
      return {
        url,
        fetchInit: {
          ...init,
          headers,
          credentials: "include",
        },
      };
    }
    if (auth._tag === "Bearer") {
      headers.set("Authorization", `Bearer ${auth.token}`);
      return {
        url,
        fetchInit: {
          ...init,
          headers,
          credentials: "omit",
        },
      };
    }
    const proof = await Runtime.runtime.runPromise(
      Effect.flatMap(ManagedRelay.ManagedRelayDpopSigner, (signer) =>
        signer.createProof({
          method,
          url,
          accessToken: auth.accessToken,
        }),
      ),
    );
    headers.set("Authorization", `DPoP ${auth.accessToken}`);
    headers.set("DPoP", proof);
    return {
      url,
      fetchInit: {
        ...init,
        headers,
        credentials: "omit",
      },
    };
  }

  const primaryId = readPrimaryEnvironmentId();
  if (environmentId !== null && environmentId !== primaryId) {
    throw new Error("The selected environment is not ready or connected.");
  }

  const url = resolvePrimaryEnvironmentHttpUrl(path);
  const sameOrigin =
    typeof window !== "undefined" &&
    window.desktopBridge === undefined &&
    window.location.origin.startsWith("http") &&
    new URL(resolvePrimaryEnvironmentHttpUrl("/")).origin === window.location.origin;
  if (!sameOrigin) {
    const token = await readDesktopPrimaryBearerToken().catch(() => null);
    if (token) headers.set("Authorization", `Bearer ${token}`);
  }
  return {
    url,
    fetchInit: {
      ...init,
      headers,
      credentials: sameOrigin ? "include" : "omit",
    },
  };
}

async function requestJson<T>(
  environmentId: EnvironmentId | null,
  path: string,
  init?: RequestInit,
): Promise<T> {
  const headers = new Headers(init?.headers);
  if (init?.body && !headers.has("Content-Type")) {
    headers.set("Content-Type", "application/json");
  }
  const { url, fetchInit } = await resolveTargetAndAuthInit(environmentId, path, {
    ...init,
    headers,
  });
  const response = await fetch(url, fetchInit);
  const text = await response.text();
  if (!response.ok) {
    let message = `Request failed (${response.status})`;
    try {
      const parsed = JSON.parse(text) as { message?: string };
      if (parsed.message) message = parsed.message;
    } catch {
      if (text) message = text;
    }
    throw Object.assign(new Error(message), { status: response.status });
  }
  return (text ? JSON.parse(text) : {}) as T;
}

function isJsonObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function snapshotRecordId(value: unknown): string | null {
  return isJsonObject(value) && typeof value.id === "string" ? value.id : null;
}

function shareSnapshotValue(previous: unknown, next: unknown): unknown {
  if (previous === next) return previous;
  if (Array.isArray(previous) && Array.isArray(next)) {
    let previousById: Map<string, unknown> | undefined;
    const shared = next.map((value, index) => {
      const id = snapshotRecordId(value);
      const old = previous[index];
      if (id === null || snapshotRecordId(old) === id) return shareSnapshotValue(old, value);
      if (previousById === undefined) {
        previousById = new Map();
        for (const previousValue of previous) {
          const previousId = snapshotRecordId(previousValue);
          if (previousId !== null) previousById.set(previousId, previousValue);
        }
      }
      return shareSnapshotValue(previousById.get(id), value);
    });
    return shared.length === previous.length &&
      shared.every((value, index) => value === previous[index])
      ? previous
      : shared;
  }
  if (isJsonObject(previous) && isJsonObject(next)) {
    const entries = Object.entries(next);
    let changed = entries.length !== Object.keys(previous).length;
    const shared = entries.map(([key, value]) => {
      const oldValue = Object.hasOwn(previous, key) ? previous[key] : undefined;
      const retained = shareSnapshotValue(oldValue, value);
      changed ||= retained !== oldValue || !Object.hasOwn(previous, key);
      return [key, retained];
    });
    return changed ? Object.fromEntries(shared) : previous;
  }
  return next;
}

function applyBotSnapshot(entry: EnvEntry, raw: BotCollabSnapshot, connected: boolean) {
  const { environmentId, snapshot: previous } = entry.state;
  const snapshot = shareSnapshotValue(
    previous,
    normalizeBotCollabSnapshot(environmentId, raw),
  ) as BotCollabSnapshot;
  setEntryState(environmentId, {
    snapshot,
    connected,
    hasSnapshot: true,
    loading: false,
    error: null,
  });
}

async function loadBotSnapshot(environmentId: EnvironmentId | null): Promise<string | null> {
  const entry = getEntry(environmentId);
  const { streamEpoch } = entry;
  const baseline = entry.state.snapshot;
  setEntryState(environmentId, { loading: true, error: null });
  try {
    const snapshot = await requestJson<BotCollabSnapshot>(environmentId, "/api/bot/state");
    if (entry.streamEpoch !== streamEpoch) return null;
    const current = entry.state.snapshot;
    if (
      (entry.state.connected || current !== baseline) &&
      (snapshot.version === undefined ||
        (current.version !== undefined && snapshot.version <= current.version))
    ) {
      setEntryState(environmentId, { loading: false });
      return null;
    }
    applyBotSnapshot(entry, snapshot, entry.state.connected);
    return null;
  } catch (error) {
    if (entry.streamEpoch !== streamEpoch || entry.state.snapshot !== baseline) return null;
    const message = error instanceof Error ? error.message : String(error);
    setEntryState(environmentId, {
      loading: false,
      ...(entry.state.connected ? {} : { error: message }),
    });
    return message;
  }
}

/** An offline mutation can share a trailing reload, but only one that starts after it finishes. */
function refreshBotSnapshot(
  environmentId: EnvironmentId | null,
  force = false,
): Promise<string | null> {
  const entry = getEntry(environmentId);
  if (entry.state.connected && !force) return Promise.resolve(null);
  if (entry.queuedRefresh !== null) return entry.queuedRefresh;
  const start = () => {
    entry.queuedRefresh = null;
    const refresh = loadBotSnapshot(environmentId).then((result) => {
      entry.refreshing = null;
      return result;
    });
    entry.refreshing = refresh;
    return refresh;
  };
  if (entry.refreshing === null) return start();
  entry.queuedRefresh = entry.refreshing.then(start);
  return entry.queuedRefresh;
}

export function reloadBotSnapshot(environmentId: EnvironmentId | null): Promise<string | null> {
  return refreshBotSnapshot(environmentId, true);
}

export async function replyBotQuestion(
  environmentId: EnvironmentId | null,
  questionId: string,
  answer: string,
): Promise<void> {
  await requestJson(environmentId, "/api/bot/reply", {
    method: "POST",
    body: JSON.stringify({ questionId, answer }),
  });
  void refreshBotSnapshot(environmentId);
}

export async function runBotQuickAsk(
  environmentId: EnvironmentId | null,
  input: { readonly botId: string; readonly prompt: string },
): Promise<BotQuickAskResult> {
  return requestJson<BotQuickAskResult>(environmentId, "/api/bot/bots/quick-ask", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export async function escalateBotQuickAsk(
  environmentId: EnvironmentId | null,
  input: BotQuickAskEscalateInput,
): Promise<BotQuickAskEscalateResult> {
  return requestJson<BotQuickAskEscalateResult>(environmentId, "/api/bot/bots/quick-ask/escalate", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export async function triggerBotWrapUp(
  environmentId: EnvironmentId | null,
  input: { readonly botId: string },
): Promise<BotWrapUpTriggerResult> {
  return requestJson<BotWrapUpTriggerResult>(environmentId, "/api/bot/bots/wrap-up", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export async function cancelBotTask(
  environmentId: EnvironmentId | null,
  taskId: string,
): Promise<void> {
  await requestJson(environmentId, "/api/bot/task/cancel", {
    method: "POST",
    body: JSON.stringify({ taskId }),
  });
  void refreshBotSnapshot(environmentId);
}

export async function takeoverBotTask(
  environmentId: EnvironmentId | null,
  taskId: string,
  coordinatorThreadId: string,
): Promise<void> {
  await requestJson(environmentId, "/api/bot/task/takeover", {
    method: "POST",
    body: JSON.stringify({ taskId, coordinatorThreadId }),
  });
  void refreshBotSnapshot(environmentId);
}

export async function retryBotTask(
  environmentId: EnvironmentId | null,
  taskId: string,
): Promise<void> {
  await requestJson(environmentId, "/api/bot/task/retry", {
    method: "POST",
    body: JSON.stringify({ taskId }),
  });
  void refreshBotSnapshot(environmentId);
}

export async function dismissBotTask(
  environmentId: EnvironmentId | null,
  taskId: string,
): Promise<void> {
  await requestJson(environmentId, "/api/bot/task/dismiss", {
    method: "POST",
    body: JSON.stringify({ taskId }),
  });
  void refreshBotSnapshot(environmentId);
}

export async function resolveBotGate(
  environmentId: EnvironmentId | null,
  gateId: string,
  decision: "approved" | "rejected",
  note?: string,
): Promise<void> {
  await requestJson(environmentId, "/api/bot/gate/resolve", {
    method: "POST",
    body: JSON.stringify({ gateId, decision, ...(note?.trim() ? { note: note.trim() } : {}) }),
  });
  void refreshBotSnapshot(environmentId);
}

export async function readBotModelOptions(
  environmentId: EnvironmentId | null,
  projectId: string | undefined,
): Promise<{
  readonly instanceIds: ReadonlyArray<string>;
  readonly defaultSelection: ModelSelection | null;
}> {
  return await requestJson(environmentId, "/api/bot/bots/model-options", {
    method: "POST",
    body: JSON.stringify(projectId ? { projectId } : {}),
  });
}

export async function createBot(
  environmentId: EnvironmentId | null,
  input: {
    readonly name: string;
    readonly avatar?: BotRecord["avatar"];
    readonly description?: string;
    readonly instructions?: string;
    readonly projectId?: string;
    readonly modelSelection?: ModelSelection;
    readonly workerModelSelection?: ModelSelection | null;
    readonly locale?: string;
  },
): Promise<BotRecord> {
  const result = await requestJson<{ readonly bot: BotRecord }>(
    environmentId,
    "/api/bot/bots/create",
    {
      method: "POST",
      body: JSON.stringify(input),
    },
  );
  void refreshBotSnapshot(environmentId);
  return normalizeBotResponse(environmentId, result.bot);
}

export async function updateBot(
  environmentId: EnvironmentId | null,
  input: {
    readonly botId: string;
    readonly name?: string;
    readonly avatar?: BotRecord["avatar"];
    readonly description?: string;
    readonly instructions?: string;
    readonly projectId?: string;
    readonly paused?: boolean;
    readonly role?: BotRole;
    readonly tidy?: BotTidyUpdatePatch | Record<string, unknown>;
    readonly patrol?: BotPatrolUpdatePatch | Record<string, unknown>;
    readonly workerModelSelection?: ModelSelection | null;
    readonly staleAfterDays?: BotStaleAfterDays;
    readonly staleItems?: BotStaleItemsUpdatePatch;
    readonly wrapUp?: BotWrapUpUpdatePatch;
    readonly workLimitMinutes?: number;
    /** The settings this update makes the Bot's own. */
    readonly overrideFields?: ReadonlyArray<BotOverrideKey>;
  },
): Promise<BotRecord> {
  const result = await requestJson<{ readonly bot: BotRecord }>(
    environmentId,
    "/api/bot/bots/update",
    {
      method: "POST",
      body: JSON.stringify(input),
    },
  );
  void refreshBotSnapshot(environmentId);
  return normalizeBotResponse(environmentId, result.bot);
}

export async function undoBotTeamChange(
  environmentId: EnvironmentId | null,
  changeId: string,
): Promise<void> {
  await requestJson(environmentId, "/api/bot/team/undo", {
    method: "POST",
    body: JSON.stringify({ changeId }),
  });
  void refreshBotSnapshot(environmentId);
}

export async function reorderBots(
  environmentId: EnvironmentId | null,
  botIds: ReadonlyArray<string>,
): Promise<ReadonlyArray<string>> {
  const result = await requestJson<{ readonly botIds: ReadonlyArray<string> }>(
    environmentId,
    "/api/bot/bots/reorder",
    {
      method: "POST",
      body: JSON.stringify({ botIds }),
    },
  );
  await reloadBotSnapshot(environmentId);
  return result.botIds;
}

export async function readBotFiles(
  environmentId: EnvironmentId | null,
  botId: string,
): Promise<BotFiles> {
  return await requestJson<BotFiles>(environmentId, "/api/bot/bots/files/read", {
    method: "POST",
    body: JSON.stringify({ botId }),
  });
}

export async function writeBotFiles(
  environmentId: EnvironmentId | null,
  input: {
    readonly botId: string;
    readonly soul?: string;
    readonly memory?: string;
    readonly soulChangedAt?: number;
    readonly memoryChangedAt?: number;
  },
): Promise<BotFiles> {
  return await requestJson<BotFiles>(environmentId, "/api/bot/bots/files/write", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export type BotTaskKind =
  | "implement"
  | "fix"
  | "investigate"
  | "chore"
  | "review"
  | "web"
  | "design"
  | "hard"
  | "gate";

export interface BotModelRoutingRule {
  readonly kind: BotTaskKind;
  readonly label: string;
  readonly keywords?: ReadonlyArray<string>;
  readonly models: ReadonlyArray<ModelSelection>;
}

export interface BotModelRoutingTable {
  readonly version: 1;
  readonly rules: ReadonlyArray<BotModelRoutingRule>;
}

export interface BotModelRoutingResponse {
  readonly table: BotModelRoutingTable;
  readonly defaults: BotModelRoutingTable;
  readonly fellBackToDefault: boolean;
}

export async function readBotModelRouting(
  environmentId: EnvironmentId | null,
): Promise<BotModelRoutingResponse> {
  return await requestJson<BotModelRoutingResponse>(environmentId, "/api/bot/model-routing");
}

export async function writeBotModelRouting(
  environmentId: EnvironmentId | null,
  table: BotModelRoutingTable,
): Promise<BotModelRoutingResponse> {
  return await requestJson<BotModelRoutingResponse>(environmentId, "/api/bot/model-routing", {
    method: "POST",
    body: JSON.stringify(table),
  });
}

export async function resetBotModelRouting(
  environmentId: EnvironmentId | null,
): Promise<BotModelRoutingResponse> {
  return await requestJson<BotModelRoutingResponse>(environmentId, "/api/bot/model-routing/reset", {
    method: "POST",
    body: "{}",
  });
}

export interface BotRepoSettings {
  readonly repoPath: string;
  readonly checkCommand: string;
  readonly installCommand: string;
  readonly prebuildCommand: string;
}

export interface BotRepoSettingsEntry extends BotRepoSettings {
  /** True when this repository overrides the global default commands. */
  readonly isOverride: boolean;
}

export async function readBotRepoSettings(
  environmentId: EnvironmentId | null,
): Promise<ReadonlyArray<BotRepoSettingsEntry>> {
  const entries = await requestJson<ReadonlyArray<BotRepoSettingsEntry>>(
    environmentId,
    "/api/bot/repo-settings",
  );
  return entries.map((entry) => ({ ...entry, isOverride: entry.isOverride ?? false }));
}

export async function writeBotRepoSettings(
  environmentId: EnvironmentId | null,
  settings: BotRepoSettings,
): Promise<BotRepoSettings> {
  return await requestJson<BotRepoSettings>(environmentId, "/api/bot/repo-settings", {
    method: "POST",
    body: JSON.stringify(settings),
  });
}

export async function resetBotRepoSettings(
  environmentId: EnvironmentId | null,
  repoPath: string,
): Promise<void> {
  await requestJson(environmentId, "/api/bot/repo-settings/reset", {
    method: "POST",
    body: JSON.stringify({ repoPath }),
  });
}

export interface BotGlobalDefaultsResponse {
  readonly globalDefaults: BotGlobalDefaults;
  readonly builtInDefaults: BotGlobalDefaults;
}

/** Only the fields that change; the server keeps the rest of each group. */
export type BotGlobalDefaultsPatch = {
  readonly [Key in keyof BotGlobalDefaults]?: Key extends
    | "workerModelSelection"
    | "workLimitMinutes"
    ? BotGlobalDefaults[Key]
    : Partial<BotGlobalDefaults[Key]>;
};

/** "unsupported" means the server predates global defaults and needs an update. */
export async function readBotGlobalDefaults(
  environmentId: EnvironmentId | null,
): Promise<BotGlobalDefaultsResponse | "unsupported"> {
  try {
    const result = await requestJson<Partial<BotGlobalDefaultsResponse>>(
      environmentId,
      "/api/bot/global-defaults",
    );
    return result.globalDefaults ? (result as BotGlobalDefaultsResponse) : "unsupported";
  } catch (error) {
    // An older server answers an unknown route with 404, or with the web app's HTML page.
    if (error instanceof SyntaxError) return "unsupported";
    if (error instanceof Error && "status" in error && error.status === 404) return "unsupported";
    throw error;
  }
}

export async function writeBotGlobalDefaults(
  environmentId: EnvironmentId | null,
  patch: BotGlobalDefaultsPatch,
): Promise<BotGlobalDefaults> {
  const result = await requestJson<{ readonly globalDefaults: BotGlobalDefaults }>(
    environmentId,
    "/api/bot/global-defaults",
    { method: "POST", body: JSON.stringify({ patch }) },
  );
  void refreshBotSnapshot(environmentId);
  return result.globalDefaults;
}

export async function resetBotGlobalDefaults(
  environmentId: EnvironmentId | null,
): Promise<BotGlobalDefaults> {
  const result = await requestJson<{ readonly globalDefaults: BotGlobalDefaults }>(
    environmentId,
    "/api/bot/global-defaults/reset",
    { method: "POST", body: "{}" },
  );
  void refreshBotSnapshot(environmentId);
  return result.globalDefaults;
}

/**
 * Makes one Bot, or with `all` every Bot, follow the global defaults again. Rejects when the reset
 * fails; `refreshError` is set when it succeeded but the Bot list could not be reloaded.
 */
export async function resetBotOverrides(
  environmentId: EnvironmentId | null,
  input: {
    readonly botId?: string;
    readonly all?: true;
    readonly fields?: ReadonlyArray<BotOverrideKey>;
  },
): Promise<{
  readonly ok: boolean;
  readonly count: number;
  readonly bots: ReadonlyArray<BotRecord>;
  readonly refreshError: string | null;
}> {
  const result = await requestJson<{
    readonly ok: boolean;
    readonly count: number;
    readonly bots?: ReadonlyArray<BotRecord>;
  }>(environmentId, "/api/bot/bots/reset-overrides", {
    method: "POST",
    body: JSON.stringify(input),
  });
  const bots = result.bots ?? [];
  const refreshError = await reloadBotSnapshot(environmentId);
  return { ok: result.ok, count: result.count, bots, refreshError };
}

export async function tidyBotNow(
  environmentId: EnvironmentId | null,
  botId: string,
): Promise<BotRecord> {
  const result = await requestJson<{ readonly bot: BotRecord }>(
    environmentId,
    "/api/bot/bots/tidy",
    {
      method: "POST",
      body: JSON.stringify({ botId }),
    },
  );
  void refreshBotSnapshot(environmentId);
  return normalizeBotResponse(environmentId, result.bot);
}

export async function patrolBotNow(
  environmentId: EnvironmentId | null,
  botId: string,
): Promise<BotRecord> {
  const result = await requestJson<{ readonly bot: BotRecord }>(
    environmentId,
    "/api/bot/bots/patrol",
    {
      method: "POST",
      body: JSON.stringify({ botId }),
    },
  );
  void refreshBotSnapshot(environmentId);
  return normalizeBotResponse(environmentId, result.bot);
}

export async function continueBotItem(
  environmentId: EnvironmentId | null,
  itemId: string,
  note?: string,
): Promise<BotItemRecord> {
  const result = await requestJson<{ readonly item: BotItemRecord }>(
    environmentId,
    "/api/bot/items/continue",
    {
      method: "POST",
      body: JSON.stringify({ itemId, ...(note?.trim() ? { note: note.trim() } : {}) }),
    },
  );
  void refreshBotSnapshot(environmentId);
  return result.item;
}

/** Tells the server the owner has seen a finished item, so the lists can drop it later. */
export function markBotItemSeen(
  environmentId: EnvironmentId | null,
  itemId: string,
): Promise<void> {
  const { markingSeen } = getEntry(environmentId);
  const pending = markingSeen.get(itemId);
  if (pending) return pending;
  const request = requestJson(environmentId, "/api/bot/items/seen", {
    method: "POST",
    body: JSON.stringify({ itemId }),
  })
    .then(() => {
      void refreshBotSnapshot(environmentId);
    })
    .finally(() => {
      markingSeen.delete(itemId);
    });
  markingSeen.set(itemId, request);
  return request;
}

export async function dropBotItem(
  environmentId: EnvironmentId | null,
  itemId: string,
  note?: string,
): Promise<BotItemRecord> {
  const result = await requestJson<{ readonly item: BotItemRecord }>(
    environmentId,
    "/api/bot/items/drop",
    {
      method: "POST",
      body: JSON.stringify({ itemId, ...(note?.trim() ? { note: note.trim() } : {}) }),
    },
  );
  void refreshBotSnapshot(environmentId);
  return result.item;
}

export async function addBotMemoryLine(
  environmentId: EnvironmentId | null,
  input: {
    readonly botId: string;
    readonly text: string;
    readonly topic?: string | null;
    readonly topicTitle?: string | null;
  },
): Promise<{
  readonly batch: BotMemoryBatchRecord;
  readonly lines: ReadonlyArray<BotMemoryLineRecord>;
}> {
  const result = await requestJson<{
    readonly batch: BotMemoryBatchRecord;
    readonly lines: ReadonlyArray<BotMemoryLineRecord>;
  }>(environmentId, "/api/bot/memory/add", {
    method: "POST",
    body: JSON.stringify(input),
  });
  void refreshBotSnapshot(environmentId);
  return result;
}

export async function editBotMemoryLine(
  environmentId: EnvironmentId | null,
  input: {
    readonly botId: string;
    readonly lineId: string;
    readonly text: string;
    /** The line's `updatedAt` when editing began; the server refuses a line changed since. */
    readonly expectedUpdatedAt?: string;
    readonly topic?: string | null;
    readonly topicTitle?: string | null;
  },
): Promise<{
  readonly batch: BotMemoryBatchRecord;
  readonly lines: ReadonlyArray<BotMemoryLineRecord>;
}> {
  const result = await requestJson<{
    readonly batch: BotMemoryBatchRecord;
    readonly lines: ReadonlyArray<BotMemoryLineRecord>;
  }>(environmentId, "/api/bot/memory/edit", {
    method: "POST",
    body: JSON.stringify(input),
  });
  void refreshBotSnapshot(environmentId);
  return result;
}

export async function forgetBotMemoryLine(
  environmentId: EnvironmentId | null,
  input: { readonly botId: string; readonly lineId: string },
): Promise<{
  readonly batch: BotMemoryBatchRecord;
  readonly lines: ReadonlyArray<BotMemoryLineRecord>;
}> {
  const result = await requestJson<{
    readonly batch: BotMemoryBatchRecord;
    readonly lines: ReadonlyArray<BotMemoryLineRecord>;
  }>(environmentId, "/api/bot/memory/forget", {
    method: "POST",
    body: JSON.stringify(input),
  });
  void refreshBotSnapshot(environmentId);
  return result;
}

export async function restoreBotMemoryLine(
  environmentId: EnvironmentId | null,
  input: { readonly botId: string; readonly lineId: string },
): Promise<{
  readonly batch: BotMemoryBatchRecord;
  readonly lines: ReadonlyArray<BotMemoryLineRecord>;
}> {
  const result = await requestJson<{
    readonly batch: BotMemoryBatchRecord;
    readonly lines: ReadonlyArray<BotMemoryLineRecord>;
  }>(environmentId, "/api/bot/memory/restore", {
    method: "POST",
    body: JSON.stringify(input),
  });
  void refreshBotSnapshot(environmentId);
  return result;
}

export async function undoBotMemoryBatch(
  environmentId: EnvironmentId | null,
  input: { readonly botId: string; readonly batchId: string },
): Promise<{
  readonly undoneBatchId: string;
  readonly lines: ReadonlyArray<BotMemoryLineRecord>;
}> {
  const result = await requestJson<{
    readonly undoneBatchId: string;
    readonly lines: ReadonlyArray<BotMemoryLineRecord>;
  }>(environmentId, "/api/bot/memory/undo", {
    method: "POST",
    body: JSON.stringify(input),
  });
  void refreshBotSnapshot(environmentId);
  return result;
}

export async function deleteBot(
  environmentId: EnvironmentId | null,
  botId: string,
  options?: { readonly deleteHomeThread?: boolean },
): Promise<void> {
  await requestJson(environmentId, "/api/bot/bots/delete", {
    method: "POST",
    body: JSON.stringify({
      botId,
      ...(options?.deleteHomeThread === false ? { deleteHomeThread: false } : {}),
    }),
  });
  void refreshBotSnapshot(environmentId);
}

function waitForStreamRetry(signal: AbortSignal, delayMs: number): Promise<void> {
  return new Promise((resolve) => {
    const finish = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", finish);
      resolve();
    };
    const timer = setTimeout(finish, delayMs);
    signal.addEventListener("abort", finish, { once: true });
    if (signal.aborted) finish();
  });
}

function applyBotSnapshotDelta(
  snapshot: BotCollabSnapshot | null,
  delta: BotSnapshotDelta,
): BotCollabSnapshot {
  if (
    snapshot === null ||
    snapshot.version !== delta.baseVersion ||
    delta.version <= delta.baseVersion
  ) {
    throw new Error("Bot event stream lost its snapshot baseline.");
  }
  const next = new Map<string, unknown>(Object.entries(snapshot));
  next.set("version", delta.version);
  for (const [field, change] of Object.entries(delta.fields)) {
    const previous = next.get(field);
    if (change.kind === "value") {
      next.set(field, change.value);
    } else if (change.kind === "map") {
      const map = { ...(isJsonObject(previous) ? previous : {}), ...change.upsert };
      for (const key of change.remove) delete map[key];
      next.set(field, map);
    } else if (change.kind === "list") {
      if (!Array.isArray(previous))
        throw new Error("Bot event stream sent a patch for an unknown list.");
      const current = new Map(
        previous.map((record: unknown) => [botSnapshotRecordKey(record), record]),
      );
      for (const [key, value] of Object.entries(change.upsert)) current.set(key, value);
      const order = change.order ?? previous.map(botSnapshotRecordKey);
      next.set(
        field,
        order.map((key) => {
          if (!current.has(key))
            throw new Error("Bot event stream sent a patch for an unknown record.");
          return current.get(key);
        }),
      );
    }
  }
  return Object.fromEntries(next) as unknown as BotCollabSnapshot;
}

function parseStreamSnapshot(frame: string): BotCollabSnapshot | BotSnapshotDelta | null {
  const data = frame
    .split(/\r?\n/)
    .filter((line) => line.startsWith("data:"))
    .map((line) => line.slice(5).replace(/^ /, ""))
    .join("\n");
  if (!data) return null;
  try {
    const parsed: unknown = JSON.parse(data);
    if (!isJsonObject(parsed)) return null;
    if (
      parsed.type === "bot_snapshot_delta" &&
      typeof parsed.baseVersion === "number" &&
      typeof parsed.version === "number" &&
      isJsonObject(parsed.fields)
    ) {
      return parsed as unknown as BotSnapshotDelta;
    }
    const snapshot = parsed as unknown as BotCollabSnapshot;
    return Array.isArray(snapshot.runs) &&
      Array.isArray(snapshot.tasks) &&
      Array.isArray(snapshot.questions) &&
      Array.isArray(snapshot.gates) &&
      Array.isArray(snapshot.events)
      ? snapshot
      : null;
  } catch {
    return null;
  }
}

async function connectSseLoop(entry: EnvEntry, signal: AbortSignal) {
  const { environmentId } = entry.state;
  let backoffMs = 1_000;
  while (!signal.aborted) {
    const openedAt = Date.now();
    const connection = new AbortController();
    const connectionSignal = AbortSignal.any([signal, connection.signal]);
    const armTimeout = () =>
      setTimeout(() => connection.abort(new Error("Bot event stream timed out.")), 60_000);
    let timeout = armTimeout();
    let error = "Bot event stream closed.";
    try {
      const { url, fetchInit } = await resolveTargetAndAuthInit(environmentId, "/api/bot/events", {
        headers: { Accept: BOT_SNAPSHOT_DELTA_ACCEPT },
        signal: connectionSignal,
      });
      const response = await fetch(url, fetchInit);
      if (!response.ok || !response.body) {
        await response.body?.cancel();
        throw new Error(`SSE HTTP ${response.status}`);
      }
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      let wireSnapshot: BotCollabSnapshot | null = null;
      let initial = true;
      try {
        while (!connectionSignal.aborted) {
          const { done, value } = await reader.read();
          if (done || connectionSignal.aborted) break;
          if (!initial) {
            clearTimeout(timeout);
            timeout = armTimeout();
          }
          buffer += decoder.decode(value, { stream: true });
          let latest: BotCollabSnapshot | null = null;
          for (
            let boundary = /\r?\n\r?\n/.exec(buffer);
            boundary;
            boundary = /\r?\n\r?\n/.exec(buffer)
          ) {
            const frame = buffer.slice(0, boundary.index);
            buffer = buffer.slice(boundary.index + boundary[0].length);
            const event = parseStreamSnapshot(frame);
            if (event === null) continue;
            if ("type" in event) {
              wireSnapshot = applyBotSnapshotDelta(wireSnapshot, event);
            } else {
              if (
                event.version !== undefined &&
                wireSnapshot?.version !== undefined &&
                event.version <= wireSnapshot.version
              )
                continue;
              wireSnapshot = event;
            }
            latest = wireSnapshot;
          }
          if (latest === null) continue;
          if (initial) {
            entry.streamEpoch += 1;
            initial = false;
            clearTimeout(timeout);
            timeout = armTimeout();
          } else if (
            latest.version !== undefined &&
            entry.state.snapshot.version !== undefined &&
            latest.version < entry.state.snapshot.version
          ) {
            continue;
          }
          applyBotSnapshot(entry, latest, true);
        }
      } finally {
        await reader.cancel().catch(() => undefined);
        reader.releaseLock();
      }
    } catch (cause) {
      const reason = connection.signal.aborted ? connection.signal.reason : cause;
      error = reason instanceof Error ? reason.message : String(reason);
    } finally {
      clearTimeout(timeout);
    }
    if (signal.aborted) break;
    if (entry.state.connected && Date.now() - openedAt >= 10_000) backoffMs = 1_000;
    setEntryState(environmentId, { connected: false, loading: entry.refreshing !== null, error });
    await waitForStreamRetry(signal, backoffMs);
    backoffMs = Math.min(10_000, backoffMs * 2);
  }
}

function subscribe(environmentId: EnvironmentId | null, listener: () => void): () => void {
  const entry = getEntry(environmentId);
  const notify = () => listener();
  entry.listeners.add(notify);
  if (environmentId !== null && typeof window !== "undefined" && entry.streamController === null) {
    entry.streamController = new AbortController();
    setEntryState(environmentId, { loading: !entry.state.hasSnapshot, error: null });
    void connectSseLoop(entry, entry.streamController.signal);
  }
  return () => {
    entry.listeners.delete(notify);
    if (entry.listeners.size > 0 || entry.streamController === null) return;
    entry.streamController.abort();
    entry.streamController = null;
    setEntryState(environmentId, { connected: false, loading: false });
  };
}

export function readBotCollabSnapshot(environmentId: EnvironmentId | null): BotCollabSnapshot {
  return getEntry(environmentId).state.snapshot;
}

export function subscribeBotCollab(
  environmentId: EnvironmentId | null,
  listener: () => void,
): () => void {
  return subscribe(environmentId, listener);
}

export function useBotCollabSelector<T>(
  environmentId: EnvironmentId | null,
  selector: (state: StoreState) => T,
  isEqual?: (previous: T, next: T) => boolean,
): T {
  const entry = getEntry(environmentId);
  return useSyncExternalStoreWithSelector(
    entry.subscribe,
    entry.getSnapshot,
    entry.getSnapshot,
    selector,
    isEqual,
  );
}

function selectStoreState(state: StoreState): StoreState {
  return state;
}

export function useBotCollabState(environmentId: EnvironmentId | null): StoreState {
  return useBotCollabSelector(environmentId, selectStoreState);
}
