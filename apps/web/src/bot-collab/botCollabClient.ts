import { environmentEndpointUrl } from "@t3tools/client-runtime/environment";
import { ManagedRelay } from "@t3tools/client-runtime/relay";
import type { EnvironmentId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import type { HttpMethod } from "effect/http";
import { useSyncExternalStore } from "react";

import { resolvePrimaryEnvironmentHttpUrl } from "../environments/primary";
import { readDesktopPrimaryBearerToken } from "../environments/primary/desktopAuth";
import * as Runtime from "../lib/runtime";
import { readPrimaryEnvironmentId } from "../state/environments";
import { readPreparedConnection } from "../state/session";
import type { BotCleanupWorktreeResult, BotCollabSnapshot } from "./types";

const EMPTY_SNAPSHOT: BotCollabSnapshot = {
  version: 0,
  runs: [],
  tasks: [],
  questions: [],
  gates: [],
  events: [],
};

interface StoreState {
  readonly environmentId: EnvironmentId | null;
  readonly snapshot: BotCollabSnapshot;
  readonly connected: boolean;
  readonly loading: boolean;
  readonly error: string | null;
}

interface EnvEntry {
  state: StoreState;
  listeners: Set<() => void>;
  streamController: AbortController | null;
  reconnectTimer: ReturnType<typeof setTimeout> | null;
  subscriberCount: number;
  readonly subscribe: (listener: () => void) => () => void;
  readonly getSnapshot: () => StoreState;
}

const entries = new Map<string, EnvEntry>();

function keyFor(environmentId: EnvironmentId | null): string {
  return environmentId ?? "__none__";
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
        loading: false,
        error: null,
      },
      listeners: new Set(),
      streamController: null,
      reconnectTimer: null,
      subscriberCount: 0,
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
  entry.state = { ...entry.state, ...patch };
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
    throw new Error("所选环境尚未就绪或未建立连接。");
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
    throw new Error(message);
  }
  return (text ? JSON.parse(text) : {}) as T;
}

export async function refreshBotSnapshot(environmentId: EnvironmentId | null): Promise<void> {
  setEntryState(environmentId, { loading: true, error: null });
  try {
    const snapshot = await requestJson<BotCollabSnapshot>(environmentId, "/api/bot/state");
    setEntryState(environmentId, { snapshot, loading: false, error: null });
  } catch (error) {
    setEntryState(environmentId, {
      loading: false,
      error: error instanceof Error ? error.message : String(error),
    });
  }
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
}

export async function cancelBotTask(
  environmentId: EnvironmentId | null,
  taskId: string,
): Promise<void> {
  await requestJson(environmentId, "/api/bot/task/cancel", {
    method: "POST",
    body: JSON.stringify({ taskId }),
  });
}

export async function cleanupBotTask(
  environmentId: EnvironmentId | null,
  taskId: string,
): Promise<BotCleanupWorktreeResult> {
  return await requestJson<BotCleanupWorktreeResult>(environmentId, "/api/bot/task/cleanup", {
    method: "POST",
    body: JSON.stringify({ taskId }),
  });
}

export async function dispatchBotTask(
  environmentId: EnvironmentId | null,
  input: {
    readonly coordinatorThreadId: string;
    readonly runId?: string;
    readonly objective?: string;
    readonly title: string;
    readonly spec: string;
    readonly dependsOn?: ReadonlyArray<string>;
    readonly requiresGate?: boolean;
    readonly gateTitle?: string;
    readonly gateQuestion?: string;
    readonly providerInstanceId?: string;
    readonly driverKind?: string;
    readonly model?: string;
  },
): Promise<void> {
  await requestJson(environmentId, "/api/bot/dispatch", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

async function connectSseLoop(environmentId: EnvironmentId | null, signal: AbortSignal) {
  let backoffMs = 1_000;
  while (!signal.aborted) {
    try {
      const { url, fetchInit } = await resolveTargetAndAuthInit(environmentId, "/api/bot/events", {
        signal,
      });
      const response = await fetch(url, fetchInit);
      if (!response.ok || !response.body) {
        throw new Error(`SSE HTTP ${response.status}`);
      }
      setEntryState(environmentId, { connected: true, error: null });
      backoffMs = 1_000;

      let streamLastVersion = -1;
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      while (!signal.aborted) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let boundary = buffer.indexOf("\n\n");
        while (boundary !== -1) {
          const chunk = buffer.slice(0, boundary);
          buffer = buffer.slice(boundary + 2);
          for (const line of chunk.split("\n")) {
            if (line.startsWith("data: ")) {
              try {
                const snapshot = JSON.parse(line.slice(6)) as BotCollabSnapshot;
                if (snapshot.version !== undefined) {
                  if (snapshot.version <= streamLastVersion) continue;
                  streamLastVersion = snapshot.version;
                }
                setEntryState(environmentId, {
                  snapshot,
                  connected: true,
                  loading: false,
                  error: null,
                });
              } catch {
                // Ignore malformed event line and keep stream alive.
              }
            }
          }
          boundary = buffer.indexOf("\n\n");
        }
      }
    } catch {
      const entry = getEntry(environmentId);
      if (signal.aborted || entry.subscriberCount === 0) break;
      setEntryState(environmentId, { connected: false });
      await new Promise<void>((resolve) => {
        entry.reconnectTimer = setTimeout(() => {
          entry.reconnectTimer = null;
          resolve();
        }, backoffMs);
      });
      backoffMs = Math.min(10_000, backoffMs * 2);
    }
  }
}

function ensureStarted(environmentId: EnvironmentId | null) {
  if (environmentId === null || typeof window === "undefined") return;
  const entry = getEntry(environmentId);
  if (entry.streamController !== null) return;
  entry.streamController = new AbortController();
  void connectSseLoop(environmentId, entry.streamController.signal);
}

function maybeStop(environmentId: EnvironmentId | null) {
  const entry = getEntry(environmentId);
  if (entry.subscriberCount > 0) return;
  entry.streamController?.abort();
  entry.streamController = null;
  if (entry.reconnectTimer !== null) {
    clearTimeout(entry.reconnectTimer);
    entry.reconnectTimer = null;
  }
}

function subscribe(environmentId: EnvironmentId | null, listener: () => void): () => void {
  const entry = getEntry(environmentId);
  entry.listeners.add(listener);
  entry.subscriberCount += 1;
  ensureStarted(environmentId);
  return () => {
    entry.listeners.delete(listener);
    entry.subscriberCount = Math.max(0, entry.subscriberCount - 1);
    maybeStop(environmentId);
  };
}

export function useBotCollabState(environmentId: EnvironmentId | null): StoreState {
  const entry = getEntry(environmentId);
  return useSyncExternalStore(entry.subscribe, entry.getSnapshot, entry.getSnapshot);
}
