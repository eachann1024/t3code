import { useSyncExternalStore } from "react";

import { resolvePrimaryEnvironmentHttpUrl } from "../environments/primary";
import { readDesktopPrimaryBearerToken } from "../environments/primary/desktopAuth";
import type { BotCollabSnapshot } from "./types";

const EMPTY_SNAPSHOT: BotCollabSnapshot = {
  runs: [],
  tasks: [],
  questions: [],
  gates: [],
  events: [],
};

interface StoreState {
  readonly snapshot: BotCollabSnapshot;
  readonly connected: boolean;
  readonly loading: boolean;
  readonly error: string | null;
}

let state: StoreState = {
  snapshot: EMPTY_SNAPSHOT,
  connected: false,
  loading: false,
  error: null,
};

const listeners = new Set<() => void>();
let streamController: AbortController | null = null;
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
let subscriberCount = 0;

function setState(patch: Partial<StoreState>) {
  state = { ...state, ...patch };
  for (const listener of listeners) {
    listener();
  }
}

async function buildAuthFetchInit(init?: RequestInit): Promise<RequestInit> {
  const sameOrigin =
    typeof window !== "undefined" &&
    window.desktopBridge === undefined &&
    window.location.origin.startsWith("http") &&
    new URL(resolvePrimaryEnvironmentHttpUrl("/")).origin === window.location.origin;
  const headers = new Headers(init?.headers);
  if (!sameOrigin) {
    const token = await readDesktopPrimaryBearerToken().catch(() => null);
    if (token) headers.set("Authorization", `Bearer ${token}`);
  }
  return {
    ...init,
    headers,
    credentials: sameOrigin ? "include" : "omit",
  };
}

async function requestJson<T>(path: string, init?: RequestInit): Promise<T> {
  const url = resolvePrimaryEnvironmentHttpUrl(path);
  const headers = new Headers(init?.headers);
  if (init?.body && !headers.has("Content-Type")) {
    headers.set("Content-Type", "application/json");
  }
  const fetchInit = await buildAuthFetchInit({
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

export async function refreshBotSnapshot(): Promise<void> {
  setState({ loading: true, error: null });
  try {
    const snapshot = await requestJson<BotCollabSnapshot>("/api/bot/state");
    setState({ snapshot, loading: false, error: null });
  } catch (error) {
    setState({
      loading: false,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

export async function replyBotQuestion(questionId: string, answer: string): Promise<void> {
  await requestJson("/api/bot/reply", {
    method: "POST",
    body: JSON.stringify({ questionId, answer }),
  });
}

export async function resolveBotGate(
  gateId: string,
  decision: "approved" | "rejected",
  note?: string,
): Promise<void> {
  await requestJson("/api/bot/gate/resolve", {
    method: "POST",
    body: JSON.stringify({ gateId, decision, ...(note?.trim() ? { note: note.trim() } : {}) }),
  });
}

export async function cancelBotTask(taskId: string): Promise<void> {
  await requestJson("/api/bot/task/cancel", {
    method: "POST",
    body: JSON.stringify({ taskId }),
  });
}

export async function dispatchBotTask(input: {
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
}): Promise<void> {
  await requestJson("/api/bot/dispatch", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

async function connectSseLoop(signal: AbortSignal) {
  let backoffMs = 1_000;
  while (!signal.aborted) {
    try {
      const url = resolvePrimaryEnvironmentHttpUrl("/api/bot/events");
      const fetchInit = await buildAuthFetchInit({ signal });
      const response = await fetch(url, fetchInit);
      if (!response.ok || !response.body) {
        throw new Error(`SSE HTTP ${response.status}`);
      }
      setState({ connected: true, error: null });
      backoffMs = 1_000;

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
                setState({ snapshot, connected: true, loading: false, error: null });
              } catch {
                // Ignore malformed event line and keep stream alive.
              }
            }
          }
          boundary = buffer.indexOf("\n\n");
        }
      }
    } catch {
      if (signal.aborted || subscriberCount === 0) break;
      setState({ connected: false });
      await new Promise<void>((resolve) => {
        reconnectTimer = setTimeout(() => {
          reconnectTimer = null;
          resolve();
        }, backoffMs);
      });
      backoffMs = Math.min(10_000, backoffMs * 2);
    }
  }
}

function ensureStarted() {
  if (streamController !== null || typeof window === "undefined") return;
  streamController = new AbortController();
  void connectSseLoop(streamController.signal);
}

function maybeStop() {
  if (subscriberCount > 0) return;
  streamController?.abort();
  streamController = null;
  if (reconnectTimer !== null) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  subscriberCount += 1;
  ensureStarted();
  return () => {
    listeners.delete(listener);
    subscriberCount = Math.max(0, subscriberCount - 1);
    maybeStop();
  };
}

function getSnapshotState(): StoreState {
  return state;
}

export function useBotCollabState(): StoreState {
  return useSyncExternalStore(subscribe, getSnapshotState, getSnapshotState);
}
