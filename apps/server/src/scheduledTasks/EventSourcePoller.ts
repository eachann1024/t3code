import type { ProjectId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as HttpBody from "effect/http/HttpBody";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";

import {
  createExternalMcpHttpTransport,
  ExternalMcpClient,
  externalMcpAllowedHosts,
} from "../mcp/ExternalMcpClient.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import {
  diffPollResult,
  type EventSourceStateRow,
  type PolledEventItem,
} from "./eventSourceDiff.ts";

const DEFAULT_HTTP_POLL_TIMEOUT_MS = 15_000;
const MAX_HTTP_RESPONSE_BYTES = 1024 * 1024;

export interface McpPollConfig {
  readonly kind: "mcp_poll";
  readonly serverName: string;
  readonly toolName: string;
  readonly arguments?: Record<string, unknown>;
  readonly cursorArg?: string | null;
  readonly itemsPath?: string | null;
  readonly idPath?: string | null;
  readonly cursorPath?: string | null;
  readonly hasMorePath?: string | null;
  readonly watermarkPath?: string | null;
  readonly maxItems?: number | null;
  readonly timeoutMs?: number | null;
}

export interface HttpPollConfig {
  readonly kind: "http_poll";
  readonly url: string;
  readonly method?: "GET" | "POST";
  readonly headers?: Record<string, string>;
  readonly body?: unknown;
  readonly itemsPath?: string | null;
  readonly idPath?: string | null;
  readonly cursorPath?: string | null;
  readonly hasMorePath?: string | null;
  readonly watermarkPath?: string | null;
  readonly maxItems?: number | null;
  readonly timeoutMs?: number | null;
}

export type EventSourcePollConfig = McpPollConfig | HttpPollConfig;

export interface EventSourcePollInput {
  readonly sourceId: string;
  readonly projectId: ProjectId | null;
  readonly source: EventSourcePollConfig;
  readonly dryRun?: boolean;
}

export interface EventSourcePollSuccess {
  readonly ok: true;
  readonly isBaseline: boolean;
  readonly added: ReadonlyArray<PolledEventItem>;
  readonly updated: ReadonlyArray<PolledEventItem>;
  readonly unchangedCount: number;
  readonly truncated: boolean;
  readonly hasMore: boolean;
  readonly cursor: string | null;
  readonly watermark: string | null;
  readonly acknowledge: Effect.Effect<void, SqlError>;
}

export interface EventSourcePollFailure {
  readonly ok: false;
  readonly error: string;
  readonly consecutiveErrors: number;
}

export type EventSourcePollResult = EventSourcePollSuccess | EventSourcePollFailure;

interface SqlEventSourceStateRow {
  readonly source_id: string;
  readonly cursor: string | null;
  readonly watermark: string | null;
  readonly seen_hashes_json: string;
  readonly last_snapshot_json: string | null;
  readonly consecutive_errors: number;
  readonly last_healthy_at: string | null;
  readonly truncated: number;
  readonly updated_at: string;
}

const parseSeenHashes = (raw: string): Record<string, string> => {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      return {};
    }
    return Object.fromEntries(
      Object.entries(parsed).filter(
        (entry): entry is [string, string] => typeof entry[1] === "string",
      ),
    );
  } catch {
    return {};
  }
};

const decodeStateRow = (row: SqlEventSourceStateRow): EventSourceStateRow => ({
  sourceId: row.source_id,
  cursor: row.cursor,
  watermark: row.watermark,
  seenHashes: parseSeenHashes(row.seen_hashes_json),
  lastSnapshotJson: row.last_snapshot_json,
  consecutiveErrors: Number(row.consecutive_errors ?? 0),
  lastHealthyAt: row.last_healthy_at,
  truncated: Number(row.truncated ?? 0) !== 0,
  updatedAt: row.updated_at,
});

const parseUrlSafe = (raw: string): URL | null => {
  try {
    return new URL(raw);
  } catch {
    return null;
  }
};

const serializeHttpBody = (
  body: unknown,
): { readonly text: string; readonly contentType: string } =>
  typeof body === "string"
    ? { text: body, contentType: "text/plain" }
    : { text: JSON.stringify(body), contentType: "application/json" };

const parseHttpPollBody = (text: string): unknown => {
  const trimmed = text.trim();
  if (trimmed.length === 0) return [];
  try {
    return JSON.parse(trimmed) as unknown;
  } catch {
    return { id: "text", text };
  }
};

export class EventSourcePoller extends Context.Service<
  EventSourcePoller,
  {
    readonly poll: (input: EventSourcePollInput) => Effect.Effect<EventSourcePollResult>;
    readonly getState: (sourceId: string) => Effect.Effect<EventSourceStateRow | null>;
    readonly resetState: (sourceId: string) => Effect.Effect<void>;
  }
>()("t3/scheduledTasks/EventSourcePoller") {
  static readonly layer: Layer.Layer<
    EventSourcePoller,
    never,
    SqlClient.SqlClient | ExternalMcpClient | ServerSettingsService
  > = Layer.effect(
    EventSourcePoller,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const mcpClient = yield* ExternalMcpClient;
      // Keep ServerSettingsService in the dependency graph for future auth/header resolution.
      yield* ServerSettingsService;

      const allowedHosts = yield* externalMcpAllowedHosts.pipe(Effect.orElseSucceed(() => []));
      const httpTransport = createExternalMcpHttpTransport(allowedHosts);
      const httpClientCtx = yield* Layer.build(httpTransport.layerClient);
      const httpClient = Context.get(httpClientCtx, HttpClient.HttpClient);

      const readState = Effect.fn("EventSourcePoller.readState")(function* (sourceId: string) {
        const rows = yield* sql<SqlEventSourceStateRow>`
          SELECT
            source_id,
            cursor,
            watermark,
            seen_hashes_json,
            last_snapshot_json,
            consecutive_errors,
            last_healthy_at,
            truncated,
            updated_at
          FROM event_source_state
          WHERE source_id = ${sourceId}
          LIMIT 1
        `;

        const row = rows[0];
        return row === undefined ? null : decodeStateRow(row);
      });
      const getState: EventSourcePoller["Service"]["getState"] = (sourceId) =>
        readState(sourceId).pipe(Effect.orElseSucceed(() => null));

      const resetState: EventSourcePoller["Service"]["resetState"] = Effect.fn(
        "EventSourcePoller.resetState",
      )(function* (sourceId: string) {
        yield* sql`
          DELETE FROM event_source_state
          WHERE source_id = ${sourceId}
        `.pipe(Effect.ignore);
      });

      const recordError = Effect.fn("EventSourcePoller.recordError")(function* (
        sourceId: string,
        nowIso: string,
      ) {
        yield* sql`
            INSERT INTO event_source_state (
              source_id,
              cursor,
              watermark,
              seen_hashes_json,
              last_snapshot_json,
              consecutive_errors,
              last_healthy_at,
              truncated,
              updated_at
            ) VALUES (
              ${sourceId},
              NULL,
              NULL,
              '{}',
              NULL,
              1,
              NULL,
              0,
              ${nowIso}
            )
            ON CONFLICT(source_id) DO UPDATE SET
              consecutive_errors = consecutive_errors + 1,
              updated_at = excluded.updated_at
          `.pipe(Effect.ignore);

        const updated = yield* getState(sourceId);
        return updated?.consecutiveErrors ?? 1;
      });

      const saveState = (state: EventSourceStateRow) =>
        sql`
          INSERT INTO event_source_state (
            source_id,
            cursor,
            watermark,
            seen_hashes_json,
            last_snapshot_json,
            consecutive_errors,
            last_healthy_at,
            truncated,
            updated_at
          ) VALUES (
            ${state.sourceId},
            ${state.cursor},
            ${state.watermark},
            ${JSON.stringify(state.seenHashes)},
            ${state.lastSnapshotJson},
            0,
            ${state.lastHealthyAt},
            ${state.truncated ? 1 : 0},
            ${state.updatedAt}
          )
          ON CONFLICT(source_id) DO UPDATE SET
            cursor = excluded.cursor,
            watermark = excluded.watermark,
            seen_hashes_json = excluded.seen_hashes_json,
            last_snapshot_json = excluded.last_snapshot_json,
            consecutive_errors = 0,
            last_healthy_at = excluded.last_healthy_at,
            truncated = excluded.truncated,
            updated_at = excluded.updated_at
        `.pipe(Effect.asVoid);

      const fetchHttpPoll = Effect.fn("EventSourcePoller.fetchHttpPoll")(function* (
        source: HttpPollConfig,
      ) {
        const parsedUrl = parseUrlSafe(source.url);
        if (parsedUrl === null) {
          return yield* Effect.fail(`Invalid HTTP poll URL: ${source.url}`);
        }

        yield* httpTransport.check(parsedUrl).pipe(Effect.mapError((error) => error.message));

        const method = source.method ?? "GET";
        const timeoutMs =
          source.timeoutMs !== null && source.timeoutMs !== undefined && source.timeoutMs > 0
            ? source.timeoutMs
            : DEFAULT_HTTP_POLL_TIMEOUT_MS;

        let request =
          method === "POST"
            ? HttpClientRequest.post(source.url)
            : HttpClientRequest.get(source.url);

        if (source.headers !== undefined) {
          request = HttpClientRequest.setHeaders(request, source.headers);
        }

        if (method === "POST" && source.body !== undefined) {
          const { text, contentType } = serializeHttpBody(source.body);
          request = HttpClientRequest.setBody(request, HttpBody.text(text, contentType));
        }

        const response = yield* httpClient.execute(request).pipe(
          Effect.timeout(Duration.millis(timeoutMs)),
          Effect.mapError((error) => `HTTP poll request failed: ${String(error)}`),
        );

        if (response.status < 200 || response.status >= 300) {
          return yield* Effect.fail(`HTTP poll returned status ${response.status}`);
        }

        const bodyBytes = yield* response.arrayBuffer.pipe(
          Effect.mapError((error) => `Failed to read HTTP poll response: ${String(error)}`),
        );

        if (bodyBytes.byteLength > MAX_HTTP_RESPONSE_BYTES) {
          return yield* Effect.fail(
            `HTTP poll response exceeded ${MAX_HTTP_RESPONSE_BYTES} bytes limit`,
          );
        }

        const text = new TextDecoder().decode(bodyBytes);
        return parseHttpPollBody(text);
      });

      const poll: EventSourcePoller["Service"]["poll"] = Effect.fn("EventSourcePoller.poll")(
        function* (input: EventSourcePollInput) {
          const nowIso = DateTime.formatIso(yield* DateTime.now);
          const dryRun = input.dryRun === true;
          const previous = yield* readState(input.sourceId).pipe(Effect.result);
          if (Result.isFailure(previous)) {
            return {
              ok: false,
              error: "Could not read event source progress.",
              consecutiveErrors: 1,
            } satisfies EventSourcePollFailure;
          }
          const prevState = previous.success;

          const fetchResult = yield* Effect.gen(function* () {
            if (input.source.kind === "mcp_poll") {
              const args: Record<string, unknown> = { ...input.source.arguments };
              if (
                input.source.cursorArg !== null &&
                input.source.cursorArg !== undefined &&
                input.source.cursorArg.trim().length > 0 &&
                prevState?.cursor !== null &&
                prevState?.cursor !== undefined &&
                prevState.cursor.length > 0
              ) {
                args[input.source.cursorArg] = prevState.cursor;
              }

              const toolResult = yield* mcpClient
                .callTool({
                  projectId: input.projectId,
                  serverName: input.source.serverName,
                  toolName: input.source.toolName,
                  arguments: args,
                  ...(input.source.timeoutMs !== null && input.source.timeoutMs !== undefined
                    ? { timeoutMs: input.source.timeoutMs }
                    : {}),
                })
                .pipe(Effect.mapError((error) => error.message));

              if (toolResult.isError === true) {
                const firstText = toolResult.content.find((item) => typeof item.text === "string");
                return yield* Effect.fail(
                  firstText?.text ?? `MCP tool "${input.source.toolName}" returned isError=true`,
                );
              }
              return toolResult as unknown;
            }

            return yield* fetchHttpPoll(input.source);
          }).pipe(Effect.result);

          if (fetchResult._tag === "Failure") {
            const errorMessage = fetchResult.failure;
            const consecutiveErrors = dryRun
              ? (prevState?.consecutiveErrors ?? 0) + 1
              : yield* recordError(input.sourceId, nowIso);
            return {
              ok: false,
              error: errorMessage,
              consecutiveErrors,
            } satisfies EventSourcePollFailure;
          }

          const diff = diffPollResult({
            sourceId: input.sourceId,
            rawData: fetchResult.success,
            prevState: prevState?.lastHealthyAt == null ? null : prevState,
            usesCursor: input.source.kind === "mcp_poll" && !!input.source.cursorArg,
            ...(input.source.itemsPath !== undefined ? { itemsPath: input.source.itemsPath } : {}),
            ...(input.source.idPath !== undefined ? { idPath: input.source.idPath } : {}),
            ...(input.source.cursorPath !== undefined
              ? { cursorPath: input.source.cursorPath }
              : {}),
            ...(input.source.hasMorePath !== undefined
              ? { hasMorePath: input.source.hasMorePath }
              : {}),
            ...(input.source.watermarkPath !== undefined
              ? { watermarkPath: input.source.watermarkPath }
              : {}),
            ...(input.source.maxItems !== undefined ? { maxItems: input.source.maxItems } : {}),
            nowIso,
          });

          return {
            ok: true,
            isBaseline: diff.isBaseline,
            added: diff.added,
            updated: diff.updated,
            unchangedCount: diff.unchangedCount,
            truncated: diff.truncated,
            hasMore: diff.hasMore,
            cursor: diff.cursor,
            watermark: diff.watermark,
            acknowledge: dryRun ? Effect.void : saveState(diff.nextState),
          } satisfies EventSourcePollSuccess;
        },
      );

      return { poll, getState, resetState };
    }),
  );
}
