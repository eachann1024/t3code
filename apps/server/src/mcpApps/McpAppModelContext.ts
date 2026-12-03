import type { ThreadId, TurnItemId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { readBotGlobalDefaults } from "../bot-collab/BotGlobalDefaults.ts";
import * as BotHome from "../bot-collab/BotHome.ts";
import * as BotVault from "../bot-collab/BotVault.ts";
import * as ServerConfig from "../config.ts";
import {
  type BotAvatarColor,
  type BotAvatarSpec,
  type BotMemoryKind,
  type BotMemoryLineRecord,
  type BotMemorySource,
} from "../bot-collab/types.ts";

const VALID_BOT_AVATAR_COLORS = new Set<BotAvatarColor>([
  "indigo",
  "amber",
  "rose",
  "slate",
  "emerald",
  "violet",
]);

function parseBotAvatarSummary(
  colorRaw: string | null | undefined,
  imagePrefix: string | null | undefined,
): BotAvatarSpec {
  const color =
    typeof colorRaw === "string" && VALID_BOT_AVATAR_COLORS.has(colorRaw as BotAvatarColor)
      ? (colorRaw as BotAvatarColor)
      : "indigo";
  return typeof imagePrefix === "string" && imagePrefix.length > 0
    ? { color, image: imagePrefix }
    : { color };
}

export const MCP_APP_MODEL_CONTEXT_MAX_BYTES = 16 * 1024;

export class McpAppModelContextError extends Schema.TaggedError<McpAppModelContextError>()(
  "McpAppModelContextError",
  { cause: Schema.optional(Schema.Defect()) },
) {}

export interface McpAppModelContextEntry {
  readonly itemId: string;
  readonly server: string;
  readonly tool: string;
  readonly text: string;
  /** ISO time the app last set the note. */
  readonly updatedAt: string;
  /** T3's own standing instructions, which a provider may keep in its system prompt. */
  readonly system?: true;
  /** With `system`: the thread is a Bot's, and gets only this text of T3's standing guidance. */
  readonly lean?: true;
  /** With `lean`: the T3 tools the thread lists up front; the rest are found with `tool_search`. */
  readonly residentTools?: ReadonlyArray<string>;
}

export class McpAppModelContext extends Context.Service<
  McpAppModelContext,
  {
    /** Empty text removes the app's context. */
    readonly set: (input: {
      readonly threadId: ThreadId;
      readonly itemId: TurnItemId;
      readonly server: string;
      readonly tool: string;
      readonly text: string;
    }) => Effect.Effect<void, McpAppModelContextError>;
    readonly forThread: (
      threadId: ThreadId,
    ) => Effect.Effect<ReadonlyArray<McpAppModelContextEntry>, McpAppModelContextError>;
  }
>()("t3/mcpApps/McpAppModelContext") {}

/** The thread's notes as a provider turn or steer sends them; a failed read sends none. */
export const forProvider = Effect.fn("McpAppModelContext.forProvider")(function* (
  modelContext: McpAppModelContext["Service"],
  threadId: ThreadId,
) {
  const entries = yield* modelContext
    .forThread(threadId)
    .pipe(
      Effect.catch((cause) =>
        Effect.logWarning("Failed to read MCP app model context.", { cause }).pipe(
          Effect.as([] as ReadonlyArray<McpAppModelContextEntry>),
        ),
      ),
    );
  return entries.map((entry) => ({
    // The item id alone is unique and needs no escaping; server and
    // tool names are free text that would break the tag Codex wraps
    // the context in.
    key: `mcp_app_${entry.itemId.replace(/[^\w.-]/g, "_")}`,
    text: entry.text,
    updatedAt: entry.updatedAt,
    ...(entry.system ? { system: true as const } : {}),
    ...(entry.lean ? { lean: true as const } : {}),
    ...(entry.residentTools ? { residentTools: entry.residentTools } : {}),
  }));
});

export const layer = Layer.effect(
  McpAppModelContext,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const config = yield* Effect.serviceOption(ServerConfig.ServerConfig);
    const fs = yield* Effect.serviceOption(FileSystem.FileSystem);
    const path = yield* Effect.serviceOption(Path.Path);
    const globalWorkLimitMinutes =
      Option.isSome(config) && Option.isSome(fs) && Option.isSome(path)
        ? readBotGlobalDefaults(fs.value, path.value, config.value.stateDir).pipe(
            Effect.map((defaults) => defaults.workLimitMinutes),
          )
        : Effect.succeed(0);
    const fail = (cause: unknown) => new McpAppModelContextError({ cause });

    const set = Effect.fn("McpAppModelContext.set")(function* (input: {
      readonly threadId: ThreadId;
      readonly itemId: TurnItemId;
      readonly server: string;
      readonly tool: string;
      readonly text: string;
    }) {
      if (input.text.trim() === "") {
        yield* sql`
          DELETE FROM mcp_app_model_context
          WHERE thread_id = ${input.threadId} AND item_id = ${input.itemId}
        `.pipe(Effect.mapError(fail));
        return;
      }
      const updatedAt = DateTime.formatIso(yield* DateTime.now);
      yield* sql`
        INSERT INTO mcp_app_model_context (thread_id, item_id, server, tool, text, updated_at)
        VALUES (${input.threadId}, ${input.itemId}, ${input.server}, ${input.tool}, ${input.text}, ${updatedAt})
        ON CONFLICT(thread_id, item_id) DO UPDATE SET text = excluded.text, updated_at = excluded.updated_at
      `.pipe(Effect.mapError(fail));
    });

    const forThread = Effect.fn("McpAppModelContext.forThread")(function* (threadId: ThreadId) {
      // Match by id across fork lineage; later source rollbacks leave the fork's copy intact,
      // while a started non-scheduled /clear (freshContext) run on this thread clears older notes.
      const appEntries = yield* sql<McpAppModelContextEntry>`
        WITH boundary AS (
          SELECT COALESCE(MAX(b.ordinal), 0) AS min_ordinal
          FROM orchestration_v2_projection_runs AS b
          WHERE b.thread_id = ${threadId}
            AND json_extract(b.payload_json, '$.freshContext') = 1
            AND b.status <> 'queued'
            -- Mirrors isFailedFreshRun: a failed fresh run never became the conversation.
            AND b.status <> 'failed'
            AND NOT (
              b.status = 'cancelled'
              AND json_extract(b.payload_json, '$.startedAt') IS NULL
              AND json_extract(b.payload_json, '$.restartContinuationOfRunId') IS NULL
            )
            -- Mirrors isScheduledFreshRun: the run's first prompt, else its userMessageId's row.
            AND (
              SELECT json_extract(ti.payload_json, '$.scheduledTaskId')
              FROM orchestration_v2_projection_turn_items AS ti
              WHERE ti.thread_id = b.thread_id
                AND ti.type = 'user_message'
                AND (
                  ti.run_id = b.run_id
                  OR json_extract(ti.payload_json, '$.messageId') = json_extract(b.payload_json, '$.userMessageId')
                )
              ORDER BY ti.run_id = b.run_id DESC, ti.ordinal
              LIMIT 1
            ) IS NULL
        )
        SELECT context.item_id AS "itemId", context.server, context.tool, context.text,
          context.updated_at AS "updatedAt"
        FROM mcp_app_model_context AS context
        CROSS JOIN boundary
        JOIN orchestration_v2_projection_turn_items AS item
          ON item.turn_item_id = context.item_id
        LEFT JOIN orchestration_v2_projection_runs AS run
          ON run.run_id = item.run_id
        WHERE context.thread_id = ${threadId}
          AND (
            run.status IS NULL
            OR run.status <> 'rolled_back'
            OR run.thread_id <> context.thread_id
          )
          AND (
            boundary.min_ordinal = 0
            OR (run.thread_id = context.thread_id AND run.ordinal >= boundary.min_ordinal)
          )
        ORDER BY context.updated_at, context.item_id
      `.pipe(NodeSqliteClient.readOnly, Effect.mapError(fail));

      // Fork: a Bot's conversation is told who it is, what it remembers and how it works alone.
      const selfBotRows = yield* sql<{
        readonly id: string;
        readonly name: string;
        readonly avatar_color: string | null;
        readonly avatar_image_prefix: string | null;
        readonly description: string;
        readonly home_thread_id: string;
        readonly home_dir: string;
        readonly paused: number;
        readonly role: string | null;
        readonly work_limit_minutes: number | null;
        readonly overrides_json: string | null;
        readonly updated_at: string;
      }>`
        SELECT
          id,
          name,
          CASE WHEN json_valid(avatar_json) THEN json_extract(avatar_json, '$.color') ELSE NULL END AS avatar_color,
          CASE WHEN json_valid(avatar_json) THEN substr(json_extract(avatar_json, '$.image'), 1, 48) ELSE NULL END AS avatar_image_prefix,
          description,
          home_thread_id,
          home_dir,
          paused,
          role,
          work_limit_minutes,
          overrides_json,
          updated_at
        FROM bot_collab_bots
        WHERE home_thread_id = ${threadId} AND deleted_at IS NULL
        LIMIT 1
      `.pipe(
        NodeSqliteClient.readOnly,
        Effect.orElseSucceed(() => []),
      );

      const selfBot = selfBotRows[0];
      if (!selfBot) {
        // A Bot worker follows its assignment; it never delegates or coordinates.
        const workerRows = yield* sql<{ readonly one: number }>`
          SELECT 1 AS one FROM bot_collab_tasks WHERE worker_thread_id = ${threadId} LIMIT 1
        `.pipe(
          NodeSqliteClient.readOnly,
          Effect.orElseSucceed(() => []),
        );
        return workerRows.length === 0
          ? appEntries
          : [
              ...appEntries,
              {
                itemId: `bot_worker_${threadId}`,
                server: "t3-bot-collab",
                tool: "bot_worker",
                text: BotHome.botWorkerRulesText(),
                updatedAt: "",
                system: true as const,
                lean: true as const,
              },
            ];
      }

      // A row without recorded overrides keeps its own limit when it set one.
      const ownsWorkLimit =
        selfBot.overrides_json === null
          ? (selfBot.work_limit_minutes ?? 0) !== 0
          : selfBot.overrides_json.includes('"workLimitMinutes"');
      const workLimitMinutes = ownsWorkLimit
        ? (selfBot.work_limit_minutes ?? 0)
        : yield* globalWorkLimitMinutes;

      const peerRows = yield* sql<{
        readonly id: string;
        readonly name: string;
        readonly description: string;
        readonly home_thread_id: string;
        readonly home_dir: string;
        readonly paused: number;
        readonly role: string | null;
      }>`
        SELECT id, name, description, home_thread_id, home_dir, paused, role
        FROM bot_collab_bots
        WHERE deleted_at IS NULL AND id <> ${selfBot.id}
        ORDER BY created_at ASC
      `.pipe(
        NodeSqliteClient.readOnly,
        Effect.orElseSucceed(() => []),
      );

      const peers = yield* Effect.promise(() =>
        Promise.all(
          peerRows.map(async (peer) => ({
            id: peer.id,
            name: peer.name,
            threadId: peer.home_thread_id,
            paused: peer.paused === 1,
            lead: peer.role === "lead",
            purpose:
              (peer.home_dir === ""
                ? ""
                : BotHome.soulPurpose((await BotHome.readBotFiles(peer.home_dir)).soul)) ||
              peer.description.trim(),
          })),
        ),
      );
      const files =
        selfBot.home_dir === ""
          ? { soul: selfBot.description, memory: "" }
          : yield* Effect.promise(() => BotHome.readBotFiles(selfBot.home_dir));
      const memoryLineRows = yield* sql<{
        readonly id: string;
        readonly bot_id: string;
        readonly kind: BotMemoryKind;
        readonly topic: string | null;
        readonly topic_title: string | null;
        readonly text: string;
        readonly date: string | null;
        readonly source: BotMemorySource;
        readonly protected_rule: number;
        readonly source_quote: string | null;
        readonly batch_id: string | null;
        readonly created_at: string;
        readonly updated_at: string;
        readonly archived_at: string | null;
        readonly archive_reason: string | null;
        readonly archived_from_text: string | null;
      }>`
        SELECT
          id, bot_id, kind, topic, topic_title, text, date, source, protected_rule,
          source_quote, batch_id, created_at, updated_at, archived_at,
          archive_reason, archived_from_text
        FROM bot_collab_memory_lines
        WHERE bot_id = ${selfBot.id} AND kind <> 'archived'
        ORDER BY created_at ASC, id ASC
      `.pipe(
        NodeSqliteClient.readOnly,
        Effect.orElseSucceed(() => []),
      );
      const memoryLines: Array<BotMemoryLineRecord> = memoryLineRows.map((row) => ({
        id: row.id,
        botId: row.bot_id,
        kind: row.kind,
        topic: row.topic,
        topicTitle: row.topic_title,
        text: row.text,
        date: row.date,
        source: row.source,
        protectedRule: row.protected_rule === 1,
        sourceQuote: row.source_quote,
        batchId: row.batch_id,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
        archivedAt: row.archived_at,
        archiveReason: row.archive_reason,
        archivedFromText: row.archived_from_text,
      }));
      const memoryStats = yield* sql<{
        readonly total: number;
        readonly latest_batch: string | null;
      }>`
        SELECT
          (SELECT COUNT(*) FROM bot_collab_memory_lines WHERE bot_id = ${selfBot.id}) AS total,
          (SELECT MAX(created_at) FROM bot_collab_memory_batches WHERE bot_id = ${selfBot.id}) AS latest_batch
      `.pipe(
        NodeSqliteClient.readOnly,
        Effect.orElseSucceed(() => []),
      );
      // The saved record is what the model is told. MEMORY.md is read only for a Bot that has no
      // saved lines at all, never because every line was archived or forgotten.
      const memory =
        (memoryStats[0]?.total ?? 0) > 0
          ? BotHome.renderMemoryForModel(memoryLines)
          : files.memory.trim();
      // Archiving or forgetting a line leaves no live row behind, so the newest batch counts too.
      const memoryUpdatedAt = memoryLines.reduce(
        (latest, line) => Math.max(latest, Date.parse(line.updatedAt) || 0),
        Date.parse(memoryStats[0]?.latest_batch ?? "") || 0,
      );
      const filesChangedAt =
        selfBot.home_dir === ""
          ? 0
          : yield* Effect.promise(() => BotHome.botFilesChangedAt(selfBot.home_dir));
      const recordChangedAt = Math.max(Date.parse(selfBot.updated_at) || 0, memoryUpdatedAt);

      const openItems = yield* sql<{
        readonly id: string;
        readonly botId: string;
        readonly number: number;
        readonly title: string;
        readonly origin: "owner" | "patrol" | "handover";
        readonly originDetail: string | null;
        readonly sourceBotId: string | null;
        readonly assigneeType: "bot" | "worker";
        readonly assigneeLabel: string | null;
        readonly workerTaskId: string | null;
        readonly state: "in_progress" | "waiting" | "stale" | "done" | "dropped";
        readonly waitingReason: string | null;
        readonly closeNote: string | null;
        readonly lastMovedAt: string;
        readonly createdAt: string;
        readonly updatedAt: string;
        readonly closedAt: string | null;
      }>`
        SELECT
          id, bot_id AS "botId", number, title, origin, origin_detail AS "originDetail",
          source_bot_id AS "sourceBotId", assignee_type AS "assigneeType",
          assignee_label AS "assigneeLabel", worker_task_id AS "workerTaskId", state,
          waiting_reason AS "waitingReason", close_note AS "closeNote",
          last_moved_at AS "lastMovedAt", created_at AS "createdAt",
          updated_at AS "updatedAt", closed_at AS "closedAt"
        FROM bot_collab_items
        WHERE bot_id = ${selfBot.id} AND state NOT IN ('done', 'dropped')
        ORDER BY number ASC
      `.pipe(
        NodeSqliteClient.readOnly,
        Effect.orElseSucceed(() => []),
      );

      const quietRows = yield* sql<{
        readonly text: string;
        readonly created_at: string;
      }>`
        SELECT text, created_at FROM bot_collab_quiet_events
        WHERE thread_id = ${threadId} AND delivered_at IS NULL AND text <> ''
        ORDER BY created_at ASC
        LIMIT 100
      `.pipe(
        NodeSqliteClient.readOnly,
        Effect.orElseSucceed(() => []),
      );

      return [
        ...appEntries,
        ...(quietRows.length > 0
          ? [
              {
                itemId: `bot_since_${selfBot.id}`,
                server: "t3-bot-collab",
                tool: "bot_since_last",
                text: BotHome.sinceLastTimeText(
                  quietRows.map((row) => ({ text: row.text, createdAt: row.created_at })),
                ),
                updatedAt: quietRows[quietRows.length - 1]!.created_at,
              },
            ]
          : []),
        {
          itemId: `bot_rules_${selfBot.id}`,
          server: "t3-bot-collab",
          tool: "bot_rules",
          text: BotHome.botRulesText({
            id: selfBot.id,
            name: selfBot.name,
            threadId: selfBot.home_thread_id,
            homeDir: selfBot.home_dir,
            vaultBin: BotVault.configuredPaths()?.vaultBin ?? null,
            workLimitMinutes,
          }),
          updatedAt: selfBot.updated_at,
          system: true as const,
          lean: true as const,
          residentTools: BotHome.BOT_COORDINATOR_RESIDENT_TOOLS,
        },
        {
          itemId: `bot_coordinator_${selfBot.id}`,
          server: "t3-bot-collab",
          tool: "bot_coordinator",
          text: BotHome.botPersonaText({
            id: selfBot.id,
            name: selfBot.name,
            avatar: parseBotAvatarSummary(selfBot.avatar_color, selfBot.avatar_image_prefix),
            description: selfBot.description,
            threadId: selfBot.home_thread_id,
            homeDir: selfBot.home_dir,
            paused: selfBot.paused === 1,
            lead: selfBot.role === "lead",
            soul: files.soul,
            memory,
            peers,
          }),
          // A saved memory line changes what the model is told, the same as an edit to SOUL.md.
          updatedAt:
            filesChangedAt > recordChangedAt
              ? DateTime.formatIso(DateTime.makeUnsafe(filesChangedAt))
              : selfBot.updated_at,
        },
        {
          itemId: `bot_items_${selfBot.id}`,
          server: "t3-bot-collab",
          tool: "bot_items",
          text: BotHome.botItemsText(openItems),
          updatedAt: openItems.reduce(
            (latest, item) => (item.updatedAt > latest ? item.updatedAt : latest),
            selfBot.updated_at,
          ),
        },
      ];
    });

    return McpAppModelContext.of({ set, forThread });
  }),
);

export const layerEmpty = Layer.succeed(
  McpAppModelContext,
  McpAppModelContext.of({
    set: Effect.fn("McpAppModelContext.set")(function () {
      return Effect.void;
    }),
    forThread: Effect.fn("McpAppModelContext.forThread")(function () {
      return Effect.succeed([]);
    }),
  }),
);
