// @effect-diagnostics-next-line nodeBuiltinImport:off
import * as NodeChildProcess from "node:child_process";
// @effect-diagnostics-next-line nodeBuiltinImport:off
import * as NodeCrypto from "node:crypto";
import * as NodeDns from "node:dns";
import * as NodeNet from "node:net";
import * as NodeReadline from "node:readline";

import * as NodeHttpClient from "@effect/platform-node/NodeHttpClient";
import {
  mcpServerVariableRecord,
  type McpHttpTransport,
  type McpStdioTransport,
  type ProjectId,
  type ResolvedMcpServer,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as HttpBody from "effect/http/HttpBody";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";

import { isGloballyRoutable } from "./McpWebhookTransport.ts";
import { resolveAgentTools } from "./resolveAgentTools.ts";
import { ServerSettingsService } from "../serverSettings.ts";

const PROTOCOL_VERSION = "2025-06-18";
const HANDSHAKE_TIMEOUT_MS = 10_000;
const DEFAULT_CALL_TIMEOUT_MS = 30_000;
const IDLE_TTL_MS = 5 * 60 * 1000;
const CLEANUP_INTERVAL_MS = 60_000;
const SIGKILL_GRACE_MS = 2_000;

const LOCALHOST_LITERALS: ReadonlySet<string> = new Set(["localhost", "127.0.0.1", "::1"]);

const EXTERNAL_MCP_ALLOWED_HOSTS_ENV = "T3CODE_EXTERNAL_MCP_ALLOWED_HOSTS";

export const externalMcpAllowedHosts = Config.String(EXTERNAL_MCP_ALLOWED_HOSTS_ENV).pipe(
  Config.withDefault(""),
  Config.map((value) =>
    value
      .split(",")
      .map((host) => host.trim().toLowerCase())
      .filter((host) => host.length > 0),
  ),
);

export const ExternalMcpErrorCode = Schema.Literals([
  "server_not_found",
  "address_rejected",
  "handshake_failed",
  "timeout",
  "transport_error",
  "tool_error",
]);
export type ExternalMcpErrorCode = typeof ExternalMcpErrorCode.Type;

export class ExternalMcpError extends Schema.TaggedError<ExternalMcpError>()("ExternalMcpError", {
  code: ExternalMcpErrorCode,
  message: Schema.String,
  serverName: Schema.optional(Schema.String),
}) {}

const isExternalMcpError = Schema.is(ExternalMcpError);

export interface ExternalMcpToolInfo {
  readonly name: string;
  readonly description?: string;
  readonly inputSchema?: unknown;
}

export interface ExternalMcpToolContentItem {
  readonly type: string;
  readonly text?: string;
  readonly [key: string]: unknown;
}

export interface ExternalMcpToolResult {
  readonly content: ReadonlyArray<ExternalMcpToolContentItem>;
  readonly structuredContent?: unknown;
  readonly isError?: boolean;
}

const hostOf = (url: URL): string => url.hostname.replace(/^\[(.*)\]$/, "$1").toLowerCase();

const resolveAll = (host: string) =>
  Effect.callback<ReadonlyArray<NodeDns.LookupAddress>, Error>((resume) => {
    NodeDns.lookup(host, { all: true }, (error, addresses) =>
      resume(error === null ? Effect.succeed(addresses) : Effect.fail(error)),
    );
  });

/**
 * SSRF guard for external MCP & HTTP polling: explicitly allows literal
 * `localhost` / `127.0.0.1` / `::1` and `T3CODE_EXTERNAL_MCP_ALLOWED_HOSTS`,
 * while blocking DNS rebinding or direct requests to private/metadata IPs.
 */
export const createExternalMcpHttpTransport = (extraAllowedHosts: ReadonlyArray<string>) => {
  const allowed = new Set<string>([
    ...LOCALHOST_LITERALS,
    ...extraAllowedHosts.map((h) => h.trim().toLowerCase()).filter((h) => h.length > 0),
  ]);

  const check = Effect.fn("ExternalMcpClient.checkAddress")(function* (
    url: URL,
    serverName?: string,
  ) {
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      return yield* new ExternalMcpError({
        code: "address_rejected",
        message: `Unsupported protocol: ${url.protocol}`,
        ...(serverName === undefined ? {} : { serverName }),
      });
    }
    const host = hostOf(url);
    if (allowed.has(host)) return;

    const addresses =
      NodeNet.isIP(host) !== 0
        ? [host]
        : (yield* resolveAll(host).pipe(
            Effect.timeout("5 seconds"),
            Effect.mapError(
              () =>
                new ExternalMcpError({
                  code: "address_rejected",
                  message: `${host} could not be resolved`,
                  ...(serverName === undefined ? {} : { serverName }),
                }),
            ),
          )).map((resolved) => resolved.address);

    if (addresses.length === 0 || !addresses.every(isGloballyRoutable)) {
      return yield* new ExternalMcpError({
        code: "address_rejected",
        message: `${host} resolved to a non-public address`,
        ...(serverName === undefined ? {} : { serverName }),
      });
    }
  });

  const lookup: NodeNet.LookupFunction = (hostname, lookupOptions, callback) => {
    const normalized = hostname.replace(/^\[(.*)\]$/, "$1").toLowerCase();
    NodeDns.lookup(hostname, { ...lookupOptions, all: true }, (error, addresses) => {
      if (error !== null) return callback(error, "");
      if (
        !allowed.has(normalized) &&
        (addresses.length === 0 ||
          addresses.some((address) => !isGloballyRoutable(address.address)))
      ) {
        return callback(
          Object.assign(new Error(`${hostname} is not a public address`), {
            code: "ECONNREFUSED",
          }),
          "",
        );
      }
      if (lookupOptions.all === true) return callback(null, addresses);
      const [first] = addresses;
      return callback(null, first!.address, first!.family);
    });
  };

  return {
    check,
    layerClient: NodeHttpClient.layerNodeHttpOptions({ lookup }),
  };
};

interface JsonRpcResponse {
  readonly id?: number | string | null;
  readonly result?: unknown;
  readonly error?: { readonly code?: number; readonly message?: string };
}

const parseHttpRpcBody = (
  contentType: string | undefined,
  text: string,
): JsonRpcResponse | null => {
  const trimmed = text.trim();
  if (trimmed.length === 0) return null;

  if (contentType?.includes("text/event-stream") === true) {
    const dataLines = trimmed
      .split(/\r?\n/)
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice("data:".length).trim())
      .filter((line) => line.length > 0 && line !== "[DONE]");

    let lastParsed: JsonRpcResponse | null = null;
    for (const line of dataLines) {
      try {
        const parsed = JSON.parse(line) as JsonRpcResponse;
        if (parsed !== null && typeof parsed === "object") {
          lastParsed = parsed;
          if ("result" in parsed || "error" in parsed) {
            return parsed;
          }
        }
      } catch {
        // Ignore non-JSON SSE data chunks
      }
    }
    if (lastParsed !== null) return lastParsed;
    try {
      return JSON.parse(dataLines.join("")) as JsonRpcResponse;
    } catch {
      return null;
    }
  }

  try {
    return JSON.parse(trimmed) as JsonRpcResponse;
  } catch {
    return null;
  }
};

interface HttpPoolEntry {
  readonly kind: "http";
  sessionId: string | null;
  lastUsedAt: number;
}

interface PendingStdioRequest {
  readonly resolve: (response: JsonRpcResponse) => void;
  readonly reject: (error: ExternalMcpError) => void;
}

interface StdioPoolEntry {
  readonly kind: "stdio";
  readonly serverName: string;
  readonly child: NodeChildProcess.ChildProcess;
  readonly rl: NodeReadline.Interface;
  readonly pending: Map<number, PendingStdioRequest>;
  nextId: number;
  initialized: boolean;
  closed: boolean;
  lastUsedAt: number;
}

type PoolEntry = HttpPoolEntry | StdioPoolEntry;

const terminateChildProcess = (child: NodeChildProcess.ChildProcess): void => {
  if (child.killed || child.exitCode !== null) return;
  try {
    child.kill("SIGTERM");
  } catch {
    return;
  }
  Effect.runFork(
    Effect.sleep(Duration.millis(SIGKILL_GRACE_MS)).pipe(
      Effect.andThen(
        Effect.sync(() => {
          if (!child.killed && child.exitCode === null) {
            try {
              child.kill("SIGKILL");
            } catch {
              // Process already exited
            }
          }
        }),
      ),
    ),
  );
};

const closeStdioEntry = (entry: StdioPoolEntry, reason: string): void => {
  if (entry.closed) return;
  entry.closed = true;
  entry.rl.close();
  const error = new ExternalMcpError({
    code: "transport_error",
    message: reason,
    serverName: entry.serverName,
  });
  for (const [, pending] of entry.pending) {
    pending.reject(error);
  }
  entry.pending.clear();
  terminateChildProcess(entry.child);
};

const parseUrlSafe = (raw: string): URL | null => {
  try {
    return new URL(raw);
  } catch {
    return null;
  }
};

const encodeJsonRpc = (payload: unknown): string => JSON.stringify(payload);
const encodeJsonRpcLine = (payload: unknown): string => `${JSON.stringify(payload)}\n`;

const hashConfig = (server: ResolvedMcpServer): string =>
  NodeCrypto.createHash("sha256")
    .update(JSON.stringify(server.transport))
    .digest("hex")
    .slice(0, 16);

const normalizeToolResult = (raw: unknown, serverName: string): ExternalMcpToolResult => {
  if (raw === null || typeof raw !== "object") {
    return {
      content: [{ type: "text", text: String(raw ?? "") }],
      isError: false,
    };
  }
  const record = raw as Record<string, unknown>;
  const contentRaw = Array.isArray(record.content) ? record.content : [];
  const content: ExternalMcpToolContentItem[] = contentRaw
    .filter((item): item is Record<string, unknown> => item !== null && typeof item === "object")
    .map((item) => ({
      ...item,
      type: typeof item.type === "string" ? item.type : "text",
      ...(typeof item.text === "string" ? { text: item.text } : {}),
    }));
  const isError = record.isError === true;
  if (isError && content.length === 0 && record.structuredContent === undefined) {
    return {
      content: [{ type: "text", text: `Tool returned an error from ${serverName}` }],
      isError: true,
    };
  }
  return {
    content,
    ...(record.structuredContent !== undefined
      ? { structuredContent: record.structuredContent }
      : {}),
    isError,
  };
};

const normalizeToolsList = (raw: unknown): ReadonlyArray<ExternalMcpToolInfo> => {
  if (raw === null || typeof raw !== "object") return [];
  const tools = (raw as { readonly tools?: unknown }).tools;
  if (!Array.isArray(tools)) return [];
  const result: ExternalMcpToolInfo[] = [];
  for (const item of tools) {
    if (item === null || typeof item !== "object") continue;
    const record = item as Record<string, unknown>;
    if (typeof record.name !== "string" || record.name.length === 0) continue;
    result.push({
      name: record.name,
      ...(typeof record.description === "string" ? { description: record.description } : {}),
      ...(record.inputSchema !== undefined ? { inputSchema: record.inputSchema } : {}),
    });
  }
  return result;
};

export class ExternalMcpClient extends Context.Service<
  ExternalMcpClient,
  {
    readonly listTools: (input: {
      readonly projectId: ProjectId | null;
      readonly serverName: string;
      readonly timeoutMs?: number;
    }) => Effect.Effect<ReadonlyArray<ExternalMcpToolInfo>, ExternalMcpError>;

    readonly callTool: (input: {
      readonly projectId: ProjectId | null;
      readonly serverName: string;
      readonly toolName: string;
      readonly arguments?: Record<string, unknown>;
      readonly timeoutMs?: number;
    }) => Effect.Effect<ExternalMcpToolResult, ExternalMcpError>;
  }
>()("t3/mcp/ExternalMcpClient") {
  static readonly layer: Layer.Layer<ExternalMcpClient, never, ServerSettingsService> =
    Layer.effect(
      ExternalMcpClient,
      Effect.gen(function* () {
        const settingsService = yield* ServerSettingsService;
        const allowedHosts = yield* externalMcpAllowedHosts.pipe(Effect.orElseSucceed(() => []));
        const httpTransport = createExternalMcpHttpTransport(allowedHosts);
        const httpClientCtx = yield* Layer.build(httpTransport.layerClient);
        const httpClient = Context.get(httpClientCtx, HttpClient.HttpClient);

        const pool = new Map<string, PoolEntry>();

        const evictIdle = Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis;
          for (const [key, entry] of pool) {
            if (now - entry.lastUsedAt > IDLE_TTL_MS) {
              pool.delete(key);
              if (entry.kind === "stdio") {
                closeStdioEntry(entry, "MCP stdio connection closed due to inactivity");
              }
            }
          }
        });

        yield* Effect.forkScoped(
          evictIdle.pipe(
            Effect.repeat(Schedule.spaced(Duration.millis(CLEANUP_INTERVAL_MS))),
            Effect.ignore,
          ),
        );

        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            for (const [, entry] of pool) {
              if (entry.kind === "stdio") {
                closeStdioEntry(entry, "ExternalMcpClient shutting down");
              }
            }
            pool.clear();
          }),
        );

        const resolveServer = Effect.fn("ExternalMcpClient.resolveServer")(function* (
          projectId: ProjectId | null,
          serverName: string,
        ) {
          const settings = yield* settingsService.getSettings.pipe(
            Effect.mapError(
              (error) =>
                new ExternalMcpError({
                  code: "transport_error",
                  message: `Failed to load server settings: ${error.message}`,
                  serverName,
                }),
            ),
          );
          const resolved = resolveAgentTools(settings, projectId);
          const server = resolved.servers.find((item) => item.name === serverName);
          if (server === undefined) {
            return yield* new ExternalMcpError({
              code: "server_not_found",
              message: `MCP server "${serverName}" is not configured or disabled`,
              serverName,
            });
          }
          return server;
        });

        const httpPost = (
          url: string,
          headers: Record<string, string>,
          body: unknown,
          serverName: string,
          timeoutMs: number,
        ) =>
          httpClient
            .execute(
              HttpClientRequest.post(url).pipe(
                HttpClientRequest.setHeaders({
                  accept: "application/json, text/event-stream",
                  ...headers,
                }),
                HttpClientRequest.setBody(HttpBody.text(encodeJsonRpc(body), "application/json")),
              ),
            )
            .pipe(
              Effect.timeout(Duration.millis(timeoutMs)),
              Effect.mapError((error) => {
                const isTimeout =
                  error !== null &&
                  typeof error === "object" &&
                  "_tag" in error &&
                  error._tag === "TimeoutError";
                return new ExternalMcpError({
                  code: isTimeout ? "timeout" : "transport_error",
                  message: isTimeout
                    ? `MCP HTTP request timed out after ${timeoutMs}ms`
                    : `MCP HTTP request failed: ${String(error)}`,
                  serverName,
                });
              }),
            );

        const openHttpSession = Effect.fn("ExternalMcpClient.openHttpSession")(function* (
          url: string,
          baseHeaders: Record<string, string>,
          serverName: string,
        ) {
          const initResponse = yield* httpPost(
            url,
            baseHeaders,
            {
              jsonrpc: "2.0",
              id: 0,
              method: "initialize",
              params: {
                protocolVersion: PROTOCOL_VERSION,
                capabilities: {},
                clientInfo: { name: "t3code-external-mcp", version: "1.0.0" },
              },
            },
            serverName,
            HANDSHAKE_TIMEOUT_MS,
          );

          if (initResponse.status < 200 || initResponse.status >= 300) {
            return yield* new ExternalMcpError({
              code: "handshake_failed",
              message: `MCP HTTP initialize failed with status ${initResponse.status}`,
              serverName,
            });
          }

          const sessionId = initResponse.headers["mcp-session-id"] ?? null;
          const notifyHeaders: Record<string, string> = {
            ...baseHeaders,
            "mcp-protocol-version": PROTOCOL_VERSION,
            ...(sessionId === null ? {} : { "mcp-session-id": sessionId }),
          };

          yield* httpPost(
            url,
            notifyHeaders,
            { jsonrpc: "2.0", method: "notifications/initialized" },
            serverName,
            HANDSHAKE_TIMEOUT_MS,
          ).pipe(Effect.ignore);

          return sessionId;
        });

        const executeHttpRpc = Effect.fn("ExternalMcpClient.executeHttpRpc")(function* (
          poolKey: string,
          serverName: string,
          transport: McpHttpTransport,
          method: string,
          params: Record<string, unknown>,
          timeoutMs: number,
        ) {
          const parsedUrl = parseUrlSafe(transport.url);
          if (parsedUrl === null) {
            return yield* new ExternalMcpError({
              code: "address_rejected",
              message: `Invalid MCP server URL: ${transport.url}`,
              serverName,
            });
          }
          yield* httpTransport.check(parsedUrl, serverName);

          const baseHeaders = mcpServerVariableRecord(transport.headers);
          const existing = pool.get(poolKey);
          let entry: HttpPoolEntry;
          if (existing !== undefined && existing.kind === "http") {
            entry = existing;
          } else {
            const sessionId = yield* openHttpSession(transport.url, baseHeaders, serverName);
            entry = { kind: "http", sessionId, lastUsedAt: yield* Clock.currentTimeMillis };
            pool.set(poolKey, entry);
          }

          const sendRequest = (sessionId: string | null) =>
            httpPost(
              transport.url,
              {
                ...baseHeaders,
                "mcp-protocol-version": PROTOCOL_VERSION,
                ...(sessionId === null ? {} : { "mcp-session-id": sessionId }),
              },
              { jsonrpc: "2.0", id: 1, method, params },
              serverName,
              timeoutMs,
            );

          let response = yield* sendRequest(entry.sessionId);
          if (response.status === 404) {
            const renewedSessionId = yield* openHttpSession(transport.url, baseHeaders, serverName);
            entry.sessionId = renewedSessionId;
            response = yield* sendRequest(renewedSessionId);
          }
          entry.lastUsedAt = yield* Clock.currentTimeMillis;

          if (response.status < 200 || response.status >= 300) {
            return yield* new ExternalMcpError({
              code: "transport_error",
              message: `MCP HTTP ${method} failed with status ${response.status}`,
              serverName,
            });
          }

          const bodyText = yield* response.text.pipe(
            Effect.mapError(
              (error) =>
                new ExternalMcpError({
                  code: "transport_error",
                  message: `Failed to read MCP HTTP response: ${String(error)}`,
                  serverName,
                }),
            ),
          );

          const rpc = parseHttpRpcBody(response.headers["content-type"], bodyText);
          if (rpc === null) {
            return yield* new ExternalMcpError({
              code: "transport_error",
              message: `Invalid JSON-RPC response from MCP HTTP server`,
              serverName,
            });
          }
          if (rpc.error !== undefined) {
            return yield* new ExternalMcpError({
              code: "tool_error",
              message: rpc.error.message ?? `MCP JSON-RPC error ${rpc.error.code ?? "unknown"}`,
              serverName,
            });
          }
          return rpc.result;
        });

        const sendStdioRpc = (
          entry: StdioPoolEntry,
          method: string,
          params: Record<string, unknown>,
          timeoutMs: number,
        ): Effect.Effect<unknown, ExternalMcpError> => {
          const id = entry.nextId++;
          return Effect.callback<unknown, ExternalMcpError>((resume) => {
            if (entry.closed || entry.child.stdin === null) {
              resume(
                Effect.fail(
                  new ExternalMcpError({
                    code: "transport_error",
                    message: `MCP stdio process is not running`,
                    serverName: entry.serverName,
                  }),
                ),
              );
              return;
            }

            entry.pending.set(id, {
              resolve: (response) => {
                if (response.error !== undefined) {
                  resume(
                    Effect.fail(
                      new ExternalMcpError({
                        code: "tool_error",
                        message:
                          response.error.message ??
                          `MCP stdio error ${response.error.code ?? "unknown"}`,
                        serverName: entry.serverName,
                      }),
                    ),
                  );
                } else {
                  resume(Effect.succeed(response.result));
                }
              },
              reject: (error) => resume(Effect.fail(error)),
            });

            const payload = encodeJsonRpcLine({ jsonrpc: "2.0", id, method, params });
            entry.child.stdin.write(payload, (writeError) => {
              if (writeError !== null && writeError !== undefined) {
                if (entry.pending.delete(id)) {
                  resume(
                    Effect.fail(
                      new ExternalMcpError({
                        code: "transport_error",
                        message: `Failed to write to MCP stdio process: ${writeError.message}`,
                        serverName: entry.serverName,
                      }),
                    ),
                  );
                }
              }
            });

            return Effect.sync(() => {
              entry.pending.delete(id);
            });
          }).pipe(
            Effect.timeout(Duration.millis(timeoutMs)),
            Effect.mapError((error) => {
              if (isExternalMcpError(error)) return error;
              entry.pending.delete(id);
              return new ExternalMcpError({
                code: "timeout",
                message: `MCP stdio ${method} timed out after ${timeoutMs}ms`,
                serverName: entry.serverName,
              });
            }),
          );
        };

        const getOrCreateStdioEntry = Effect.fn("ExternalMcpClient.getOrCreateStdioEntry")(
          function* (poolKey: string, serverName: string, transport: McpStdioTransport) {
            const existing = pool.get(poolKey);
            if (existing !== undefined && existing.kind === "stdio" && !existing.closed) {
              existing.lastUsedAt = yield* Clock.currentTimeMillis;
              return existing;
            }

            const envVars = mcpServerVariableRecord(transport.env);
            const child = NodeChildProcess.spawn(transport.command, [...transport.args], {
              env: { ...process.env, ...envVars },
              stdio: ["pipe", "pipe", "pipe"],
            });

            if (child.stdout === null || child.stdin === null) {
              terminateChildProcess(child);
              return yield* new ExternalMcpError({
                code: "transport_error",
                message: `Failed to open stdio pipes for MCP server "${serverName}"`,
                serverName,
              });
            }

            const rl = NodeReadline.createInterface({ input: child.stdout });
            const entry: StdioPoolEntry = {
              kind: "stdio",
              serverName,
              child,
              rl,
              pending: new Map(),
              nextId: 1,
              initialized: false,
              closed: false,
              lastUsedAt: yield* Clock.currentTimeMillis,
            };

            rl.on("line", (line) => {
              const trimmed = line.trim();
              if (trimmed.length === 0) return;
              const parsed = parseHttpRpcBody(undefined, trimmed);
              if (parsed === null || typeof parsed.id !== "number") return;
              const pending = entry.pending.get(parsed.id);
              if (pending === undefined) return;
              entry.pending.delete(parsed.id);
              pending.resolve(parsed);
            });

            const onExit = (reason: string) => {
              closeStdioEntry(entry, reason);
              if (pool.get(poolKey) === entry) {
                pool.delete(poolKey);
              }
            };

            child.once("error", (err) => onExit(`MCP stdio process error: ${err.message}`));
            child.once("exit", (code, signal) =>
              onExit(
                `MCP stdio process exited (code=${code ?? "null"}, signal=${signal ?? "null"})`,
              ),
            );

            pool.set(poolKey, entry);

            yield* sendStdioRpc(
              entry,
              "initialize",
              {
                protocolVersion: PROTOCOL_VERSION,
                capabilities: {},
                clientInfo: { name: "t3code-external-mcp", version: "1.0.0" },
              },
              HANDSHAKE_TIMEOUT_MS,
            ).pipe(
              Effect.mapError((error) => {
                closeStdioEntry(entry, error.message);
                return new ExternalMcpError({
                  code: error.code === "timeout" ? "timeout" : "handshake_failed",
                  message: error.message,
                  serverName,
                });
              }),
            );

            if (!entry.closed && entry.child.stdin !== null) {
              entry.child.stdin.write(
                encodeJsonRpcLine({ jsonrpc: "2.0", method: "notifications/initialized" }),
              );
            }
            entry.initialized = true;
            entry.lastUsedAt = yield* Clock.currentTimeMillis;
            return entry;
          },
        );

        const executeRpc = Effect.fn("ExternalMcpClient.executeRpc")(function* (
          projectId: ProjectId | null,
          serverName: string,
          method: string,
          params: Record<string, unknown>,
          timeoutMs: number,
        ) {
          const server = yield* resolveServer(projectId, serverName);
          const poolKey = `${projectId ?? "env"}:${serverName}:${hashConfig(server)}`;

          if (server.transport.type === "http") {
            return yield* executeHttpRpc(
              poolKey,
              serverName,
              server.transport,
              method,
              params,
              timeoutMs,
            );
          }

          const entry = yield* getOrCreateStdioEntry(poolKey, serverName, server.transport);
          const result = yield* sendStdioRpc(entry, method, params, timeoutMs);
          entry.lastUsedAt = yield* Clock.currentTimeMillis;
          return result;
        });

        const listTools: ExternalMcpClient["Service"]["listTools"] = Effect.fn(
          "ExternalMcpClient.listTools",
        )(function* (input) {
          const result = yield* executeRpc(
            input.projectId,
            input.serverName,
            "tools/list",
            {},
            input.timeoutMs ?? DEFAULT_CALL_TIMEOUT_MS,
          );
          return normalizeToolsList(result);
        });

        const callTool: ExternalMcpClient["Service"]["callTool"] = Effect.fn(
          "ExternalMcpClient.callTool",
        )(function* (input) {
          const result = yield* executeRpc(
            input.projectId,
            input.serverName,
            "tools/call",
            { name: input.toolName, arguments: input.arguments ?? {} },
            input.timeoutMs ?? DEFAULT_CALL_TIMEOUT_MS,
          );
          return normalizeToolResult(result, input.serverName);
        });

        return { listTools, callTool };
      }),
    );
}
