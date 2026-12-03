import * as Effect from "effect/Effect";
import type { StoreCtx } from "./BotCollabStoreCtx.ts";
import type { RawCountRow } from "./BotCollabStoreShared.ts";

export const makeSchemaOps = (ctx: StoreCtx) => {
  const { sql, ensureColumn } = ctx;

  const ensureSchema = Effect.gen(function* () {
    yield* sql`
      CREATE TABLE IF NOT EXISTS bot_collab_runs (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        coordinator_thread_id TEXT NOT NULL,
        objective TEXT NOT NULL,
        status TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )
    `;
    yield* ensureColumn("bot_collab_runs", "event_dedupe_key", "TEXT");
    yield* sql`
      CREATE UNIQUE INDEX IF NOT EXISTS idx_bot_collab_runs_event_dedupe
      ON bot_collab_runs (event_dedupe_key)
      WHERE event_dedupe_key IS NOT NULL
    `;
    yield* sql`
      CREATE INDEX IF NOT EXISTS idx_bot_collab_runs_coord
      ON bot_collab_runs (coordinator_thread_id, updated_at DESC)
    `;
    yield* sql`
      CREATE TABLE IF NOT EXISTS bot_collab_tasks (
        id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        title TEXT NOT NULL,
        spec TEXT NOT NULL,
        depends_on_json TEXT NOT NULL,
        gate_id TEXT,
        target_json TEXT,
        runtime_mode TEXT,
        interaction_mode TEXT,
        link_origin_json TEXT,
        status TEXT NOT NULL,
        dispatch_id TEXT,
        worker_thread_id TEXT,
        provider_instance_id TEXT,
        model TEXT,
        worktree_path TEXT,
        branch TEXT,
        worktree_cleaned_at TEXT,
        result_status TEXT,
        summary TEXT,
        result TEXT,
        changed_files_json TEXT NOT NULL,
        worker_done_submitted_at TEXT,
        error_message TEXT,
        last_activity_at TEXT,
        stuck_notified_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )
    `;
    yield* ensureColumn("bot_collab_tasks", "runtime_mode", "TEXT");
    yield* ensureColumn("bot_collab_tasks", "interaction_mode", "TEXT");
    yield* ensureColumn("bot_collab_tasks", "link_origin_json", "TEXT");
    yield* ensureColumn("bot_collab_tasks", "worktree_cleaned_at", "TEXT");
    yield* ensureColumn("bot_collab_tasks", "reclaim_state_json", "TEXT");
    yield* ensureColumn("bot_collab_tasks", "repo_path", "TEXT");
    yield* ensureColumn("bot_collab_tasks", "target_branch", "TEXT");
    yield* ensureColumn("bot_collab_tasks", "scope_json", "TEXT");
    yield* ensureColumn("bot_collab_tasks", "merge_state", "TEXT");
    yield* ensureColumn("bot_collab_tasks", "merge_note", "TEXT");
    yield* ensureColumn("bot_collab_tasks", "merge_attempts", "INTEGER NOT NULL DEFAULT 0");
    yield* ensureColumn("bot_collab_tasks", "merged_commit_sha", "TEXT");
    yield* ensureColumn("bot_collab_tasks", "pre_commit_exit_code", "INTEGER");
    yield* ensureColumn("bot_collab_tasks", "repo_key", "TEXT");
    yield* ensureColumn("bot_collab_tasks", "merge_stage", "TEXT");
    yield* ensureColumn("bot_collab_tasks", "merge_expected_tip", "TEXT");
    yield* ensureColumn("bot_collab_tasks", "merge_verified_sha", "TEXT");
    yield* ensureColumn("bot_collab_tasks", "merge_blocked_since", "TEXT");
    yield* ensureColumn("bot_collab_tasks", "merge_retry_at", "TEXT");
    yield* ensureColumn("bot_collab_tasks", "merge_blocked_count", "INTEGER NOT NULL DEFAULT 0");
    yield* ensureColumn("bot_collab_tasks", "model_fallback_count", "INTEGER NOT NULL DEFAULT 0");
    yield* ensureColumn("bot_collab_tasks", "model_fallback_from", "TEXT");
    yield* ensureColumn("bot_collab_tasks", "model_fallback_to", "TEXT");
    yield* ensureColumn("bot_collab_tasks", "model_fallback_reason", "TEXT");
    yield* ensureColumn("bot_collab_tasks", "model_tried_json", "TEXT");
    yield* ensureColumn("bot_collab_tasks", "queue_json", "TEXT");
    yield* ensureColumn("bot_collab_tasks", "target_reason", "TEXT");
    yield* ensureColumn("bot_collab_tasks", "kind", "TEXT");
    yield* ensureColumn("bot_collab_tasks", "sort_order", "INTEGER NOT NULL DEFAULT 0");
    yield* ensureColumn("bot_collab_tasks", "needs_coordinator", "INTEGER NOT NULL DEFAULT 0");
    yield* ensureColumn("bot_collab_tasks", "needs_coordinator_reason", "TEXT");
    yield* ensureColumn("bot_collab_tasks", "work_elapsed_ms", "INTEGER NOT NULL DEFAULT 0");
    yield* ensureColumn("bot_collab_tasks", "work_counting_since", "TEXT");
    yield* ensureColumn("bot_collab_tasks", "work_alerts_sent", "INTEGER NOT NULL DEFAULT 0");
    yield* ensureColumn("bot_collab_tasks", "takeover_state", "TEXT");
    yield* ensureColumn("bot_collab_tasks", "merge_started_at", "TEXT");
    yield* ensureColumn("bot_collab_tasks", "merge_alerts_sent", "INTEGER NOT NULL DEFAULT 0");
    yield* ensureColumn("bot_collab_tasks", "board_json", "TEXT");
    yield* ensureColumn("bot_collab_tasks", "workspace_baseline_json", "TEXT");
    yield* sql`
      CREATE TABLE IF NOT EXISTS bot_collab_model_cooldowns (
        provider_instance_id TEXT NOT NULL,
        model TEXT NOT NULL,
        cooldown_until_ms INTEGER NOT NULL,
        reason TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (provider_instance_id, model)
      )
    `;
    yield* sql`
      CREATE TABLE IF NOT EXISTS bot_collab_repo_settings (
        repo_path TEXT PRIMARY KEY,
        post_merge_enabled INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL
      )
    `;
    yield* ensureColumn("bot_collab_repo_settings", "auto_merge", "INTEGER");
    yield* ensureColumn("bot_collab_repo_settings", "setup_command", "TEXT");
    yield* ensureColumn("bot_collab_repo_settings", "check_command", "TEXT");
    yield* ensureColumn("bot_collab_repo_settings", "install_command", "TEXT");
    yield* ensureColumn("bot_collab_repo_settings", "prebuild_command", "TEXT");
    yield* sql`
      CREATE TABLE IF NOT EXISTS bot_collab_migrations (
        id TEXT PRIMARY KEY,
        applied_at TEXT NOT NULL
      )
    `;
    // One row per repo. The phase and its start time stay here so a restart keeps the clock.
    // `running` means the step was still in progress; `interrupted` means a restart found it gone.
    yield* sql`
      CREATE TABLE IF NOT EXISTS bot_collab_post_merge (
        repo_path TEXT PRIMARY KEY,
        attempt_id TEXT NOT NULL,
        run_id TEXT NOT NULL,
        project_id TEXT NOT NULL,
        coordinator_thread_id TEXT NOT NULL,
        target_branch TEXT NOT NULL,
        task_ids_json TEXT NOT NULL,
        step TEXT NOT NULL,
        started_at TEXT NOT NULL,
        alerts_sent INTEGER NOT NULL DEFAULT 0,
        commands_json TEXT NOT NULL DEFAULT '[]',
        status TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )
    `;
    // One row per repo for the batch that has not started. It stays out of
    // bot_collab_post_merge so a merge during a running check cannot overwrite that row.
    yield* sql`
      CREATE TABLE IF NOT EXISTS bot_collab_post_merge_pending (
        repo_path TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        project_id TEXT NOT NULL,
        coordinator_thread_id TEXT NOT NULL,
        target_branch TEXT NOT NULL,
        task_ids_json TEXT NOT NULL,
        latest_sha TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )
    `;
    yield* sql`
      CREATE INDEX IF NOT EXISTS idx_bot_collab_tasks_run
      ON bot_collab_tasks (run_id, created_at ASC)
    `;
    yield* sql`
      CREATE INDEX IF NOT EXISTS idx_bot_collab_tasks_worker
      ON bot_collab_tasks (worker_thread_id)
    `;
    yield* sql`
      CREATE TABLE IF NOT EXISTS bot_collab_task_deps (
        task_id TEXT NOT NULL,
        dep_task_id TEXT NOT NULL,
        run_id TEXT NOT NULL,
        PRIMARY KEY (task_id, dep_task_id)
      )
    `;
    yield* sql`
      CREATE INDEX IF NOT EXISTS idx_bot_collab_task_deps_run_dep
      ON bot_collab_task_deps (run_id, dep_task_id)
    `;
    yield* sql`
      CREATE TABLE IF NOT EXISTS bot_collab_questions (
        id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        task_id TEXT NOT NULL,
        dispatch_id TEXT NOT NULL,
        worker_thread_id TEXT NOT NULL,
        origin_run_id TEXT,
        question TEXT NOT NULL,
        options_json TEXT NOT NULL,
        status TEXT NOT NULL,
        answer TEXT,
        answered_by TEXT,
        created_at TEXT NOT NULL,
        answered_at TEXT,
        delivered_at TEXT
      )
    `;
    yield* ensureColumn("bot_collab_questions", "origin_run_id", "TEXT");
    yield* ensureColumn("bot_collab_questions", "delivered_at", "TEXT");
    yield* sql`
      CREATE INDEX IF NOT EXISTS idx_bot_collab_questions_run
      ON bot_collab_questions (run_id, created_at DESC)
    `;
    yield* sql`
      CREATE INDEX IF NOT EXISTS idx_bot_collab_questions_task
      ON bot_collab_questions (task_id, status, delivered_at)
    `;
    yield* sql`
      CREATE TABLE IF NOT EXISTS bot_collab_gates (
        id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        title TEXT NOT NULL,
        question TEXT NOT NULL,
        blocked_task_ids_json TEXT NOT NULL,
        status TEXT NOT NULL,
        resolution_note TEXT,
        resolved_by TEXT,
        created_at TEXT NOT NULL,
        resolved_at TEXT
      )
    `;
    yield* sql`
      CREATE INDEX IF NOT EXISTS idx_bot_collab_gates_run
      ON bot_collab_gates (run_id, created_at DESC)
    `;
    yield* sql`
      CREATE TABLE IF NOT EXISTS bot_collab_events (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        run_id TEXT NOT NULL,
        task_id TEXT,
        event_type TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      )
    `;
    yield* sql`
      CREATE INDEX IF NOT EXISTS idx_bot_collab_events_run
      ON bot_collab_events (run_id, seq DESC)
    `;
    yield* sql`
      CREATE INDEX IF NOT EXISTS idx_bot_collab_events_owned_worker
      ON bot_collab_events (run_id)
      WHERE event_type = 'task.dispatched'
    `;
    yield* sql`
      CREATE TABLE IF NOT EXISTS bot_collab_outbox (
        id TEXT PRIMARY KEY,
        dedupe_key TEXT NOT NULL UNIQUE,
        kind TEXT NOT NULL,
        run_id TEXT NOT NULL,
        task_id TEXT,
        project_id TEXT NOT NULL,
        target_thread_id TEXT NOT NULL,
        sender_thread_id TEXT,
        wait_for_run_id TEXT,
        text TEXT NOT NULL,
        command_id TEXT NOT NULL,
        message_id TEXT NOT NULL,
        mode TEXT NOT NULL,
        status TEXT NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        -- 1 once send starts. The text and command id stay fixed so a retry is the same letter.
        send_attempted INTEGER NOT NULL DEFAULT 0,
        last_error TEXT,
        next_attempt_at_ms INTEGER NOT NULL,
        created_at TEXT NOT NULL,
        delivered_at TEXT
      )
    `;
    yield* ensureColumn("bot_collab_outbox", "send_attempted", "INTEGER NOT NULL DEFAULT 0");
    yield* ensureColumn("bot_collab_outbox", "queue_noticed_at", "TEXT");
    yield* sql`
      CREATE INDEX IF NOT EXISTS idx_bot_collab_outbox_pending
      ON bot_collab_outbox (status, next_attempt_at_ms ASC)
    `;
    yield* sql`
      CREATE INDEX IF NOT EXISTS idx_bot_collab_outbox_task_wakes
      ON bot_collab_outbox (task_id, created_at)
      WHERE kind = 'coordinator_wake' AND task_id IS NOT NULL
    `;
    yield* sql`
      CREATE INDEX IF NOT EXISTS idx_bot_collab_outbox_queue_check
      ON bot_collab_outbox (message_id)
      WHERE status = 'delivered' AND queue_noticed_at IS NULL
    `;
    yield* sql`
      CREATE INDEX IF NOT EXISTS idx_bot_collab_outbox_message_wake
      ON bot_collab_outbox (message_id) WHERE kind = 'coordinator_wake'
    `;
    yield* sql`
      CREATE INDEX IF NOT EXISTS idx_bot_collab_outbox_pending_target
      ON bot_collab_outbox (target_thread_id) WHERE status = 'pending' AND kind = 'coordinator_wake'
    `;
    yield* sql`
      CREATE INDEX IF NOT EXISTS idx_bot_collab_outbox_pending_reply
      ON bot_collab_outbox (task_id) WHERE status = 'pending' AND kind = 'worker_reply'
    `;
    // Keep the wake keys and receipt metadata after the message body has been delivered.
    yield* sql`
      CREATE TABLE IF NOT EXISTS bot_collab_outbox_keys (
        dedupe_key TEXT PRIMARY KEY,
        outbox_id TEXT NOT NULL
      )
    `;
    yield* sql`
      CREATE INDEX IF NOT EXISTS idx_bot_collab_outbox_keys_outbox
      ON bot_collab_outbox_keys (outbox_id)
    `;
    yield* sql`
      CREATE TABLE IF NOT EXISTS bot_collab_checkpoints (
        name TEXT PRIMARY KEY,
        last_sequence INTEGER NOT NULL,
        updated_at TEXT NOT NULL
      )
    `;
    yield* sql`
      CREATE TABLE IF NOT EXISTS bot_collab_bots (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        avatar_json TEXT NOT NULL,
        description TEXT NOT NULL,
        instructions TEXT NOT NULL,
        project_id TEXT NOT NULL,
        home_thread_id TEXT NOT NULL UNIQUE,
        paused INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        deleted_at TEXT
      )
    `;
    yield* ensureColumn("bot_collab_bots", "home_dir", "TEXT NOT NULL DEFAULT ''");
    yield* ensureColumn("bot_collab_bots", "tidy_json", "TEXT NOT NULL DEFAULT '{}'");
    yield* ensureColumn("bot_collab_bots", "patrol_json", "TEXT NOT NULL DEFAULT '{}'");
    yield* ensureColumn("bot_collab_bots", "worker_model_json", "TEXT");
    yield* ensureColumn("bot_collab_bots", "stale_after_days", "INTEGER DEFAULT 5");
    yield* ensureColumn("bot_collab_bots", "stale_items_on", "INTEGER");
    yield* ensureColumn("bot_collab_bots", "wrap_up_json", "TEXT");
    yield* ensureColumn("bot_collab_bots", "work_limit_minutes", "INTEGER NOT NULL DEFAULT 0");
    yield* ensureColumn("bot_collab_bots", "next_item_number", "INTEGER NOT NULL DEFAULT 1");
    // 0 keeps bots created before this column in created_at order. A later reorder writes 10, 20, 30…
    yield* ensureColumn("bot_collab_bots", "sidebar_order", "INTEGER NOT NULL DEFAULT 0");
    yield* ensureColumn("bot_collab_bots", "role", "TEXT NOT NULL DEFAULT 'member'");
    yield* ensureColumn("bot_collab_bots", "created_by_bot_id", "TEXT");
    // NULL means the row predates overrides; decodeBot infers them.
    yield* ensureColumn("bot_collab_bots", "overrides_json", "TEXT");
    yield* sql`
      CREATE TABLE IF NOT EXISTS bot_collab_team_changes (
        id TEXT PRIMARY KEY,
        actor_bot_id TEXT NOT NULL,
        target_bot_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        summary TEXT NOT NULL,
        before_json TEXT NOT NULL,
        after_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        undone_at TEXT
      )
    `;
    yield* sql`
      CREATE INDEX IF NOT EXISTS idx_bot_collab_team_changes_created
      ON bot_collab_team_changes (created_at DESC)
    `;
    yield* sql`
      CREATE TABLE IF NOT EXISTS bot_collab_pending_wrap_ups (
        bot_id TEXT PRIMARY KEY,
        request_id TEXT NOT NULL,
        ready_record_id TEXT
      )
    `;
    yield* sql`
      CREATE INDEX IF NOT EXISTS idx_bot_collab_bots_active
      ON bot_collab_bots (deleted_at, created_at ASC)
    `;
    yield* sql`
      CREATE INDEX IF NOT EXISTS idx_bot_collab_bots_home_thread
      ON bot_collab_bots (home_thread_id)
    `;

    yield* sql`
      CREATE TABLE IF NOT EXISTS bot_collab_items (
        id TEXT PRIMARY KEY,
        bot_id TEXT NOT NULL,
        number INTEGER NOT NULL,
        title TEXT NOT NULL,
        origin TEXT NOT NULL,
        origin_detail TEXT,
        source_bot_id TEXT,
        assignee_type TEXT NOT NULL,
        assignee_label TEXT,
        worker_task_id TEXT,
        state TEXT NOT NULL,
        waiting_reason TEXT,
        close_note TEXT,
        last_moved_at TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        closed_at TEXT
      )
    `;
    yield* sql`
      CREATE INDEX IF NOT EXISTS idx_bot_collab_items_bot
      ON bot_collab_items (bot_id, number DESC)
    `;
    yield* sql`
      CREATE INDEX IF NOT EXISTS idx_bot_collab_items_worker_task
      ON bot_collab_items (worker_task_id)
    `;
    yield* ensureColumn("bot_collab_items", "worker_task_ids_json", "TEXT");
    yield* ensureColumn("bot_collab_items", "auto_close", "INTEGER NOT NULL DEFAULT 0");
    yield* ensureColumn("bot_collab_items", "conclusion", "TEXT");
    yield* ensureColumn("bot_collab_items", "iterations_json", "TEXT");
    yield* ensureColumn("bot_collab_items", "seen_at", "TEXT");
    yield* ensureColumn("bot_collab_items", "board_json", "TEXT");
    yield* sql`
      CREATE TABLE IF NOT EXISTS bot_collab_item_runs (
        item_id TEXT NOT NULL,
        run_id TEXT NOT NULL,
        bot_id TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY (item_id, run_id)
      )
    `;
    yield* sql`
      CREATE INDEX IF NOT EXISTS idx_bot_collab_item_runs_bot
      ON bot_collab_item_runs (bot_id)
    `;

    yield* sql`
      CREATE TABLE IF NOT EXISTS bot_collab_memory_lines (
        id TEXT PRIMARY KEY,
        bot_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        topic TEXT,
        topic_title TEXT,
        text TEXT NOT NULL,
        date TEXT,
        source TEXT NOT NULL,
        protected_rule INTEGER NOT NULL DEFAULT 0,
        source_quote TEXT,
        batch_id TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        archived_at TEXT,
        archive_reason TEXT,
        archived_from_text TEXT
      )
    `;
    yield* sql`
      CREATE INDEX IF NOT EXISTS idx_bot_collab_memory_lines_bot
      ON bot_collab_memory_lines (bot_id, kind, created_at ASC)
    `;
    yield* sql`
      CREATE INDEX IF NOT EXISTS idx_bot_collab_memory_lines_page
      ON bot_collab_memory_lines (bot_id, created_at, id)
    `;

    yield* sql`
      CREATE TABLE IF NOT EXISTS bot_collab_memory_batches (
        id TEXT PRIMARY KEY,
        bot_id TEXT NOT NULL,
        source TEXT NOT NULL,
        summary TEXT NOT NULL,
        thread_id TEXT,
        run_id TEXT,
        message_id TEXT,
        changes_json TEXT NOT NULL,
        undone_by_batch_id TEXT,
        reverts_batch_id TEXT,
        created_at TEXT NOT NULL
      )
    `;
    yield* sql`
      CREATE INDEX IF NOT EXISTS idx_bot_collab_memory_batches_bot
      ON bot_collab_memory_batches (bot_id, created_at DESC)
    `;

    yield* sql`
      CREATE TABLE IF NOT EXISTS bot_collab_peer_requests (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        from_bot_id TEXT NOT NULL,
        to_bot_id TEXT NOT NULL,
        from_thread_id TEXT NOT NULL,
        to_thread_id TEXT NOT NULL,
        title TEXT NOT NULL,
        body TEXT NOT NULL,
        status TEXT NOT NULL,
        reply TEXT,
        refusal_reason TEXT,
        item_id TEXT,
        created_at TEXT NOT NULL,
        resolved_at TEXT
      )
    `;
    yield* sql`
      CREATE INDEX IF NOT EXISTS idx_bot_collab_peer_to
      ON bot_collab_peer_requests (to_bot_id, status, created_at DESC)
    `;

    yield* sql`
      CREATE INDEX IF NOT EXISTS idx_bot_collab_peer_pair_created
      ON bot_collab_peer_requests (from_bot_id, to_bot_id, created_at)
    `;
    yield* sql`
      CREATE TABLE IF NOT EXISTS bot_collab_timeline (
        id TEXT PRIMARY KEY,
        bot_id TEXT NOT NULL,
        thread_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        anchor_run_id TEXT,
        anchor_message_id TEXT,
        title TEXT NOT NULL,
        detail TEXT,
        secondary_detail TEXT,
        status TEXT NOT NULL,
        no_action_needed INTEGER NOT NULL DEFAULT 1,
        related_task_id TEXT,
        related_peer_bot_id TEXT,
        related_peer_request_id TEXT,
        related_batch_id TEXT,
        looked_at INTEGER,
        found INTEGER,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )
    `;
    yield* sql`
      CREATE INDEX IF NOT EXISTS idx_bot_collab_timeline_bot
      ON bot_collab_timeline (bot_id, created_at ASC)
    `;
    yield* sql`
      CREATE INDEX IF NOT EXISTS idx_bot_collab_timeline_thread
      ON bot_collab_timeline (thread_id, created_at ASC)
    `;
    yield* ensureColumn("bot_collab_timeline", "related_thread_id", "TEXT");

    // Events that did not wake the Bot: one line each, handed over with its next turn.
    yield* sql`
      CREATE TABLE IF NOT EXISTS bot_collab_quiet_events (
        id TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL,
        dedupe_key TEXT NOT NULL UNIQUE,
        text TEXT NOT NULL,
        created_at TEXT NOT NULL,
        delivered_at TEXT
      )
    `;
    yield* sql`
      CREATE INDEX IF NOT EXISTS idx_bot_collab_quiet_events_thread
      ON bot_collab_quiet_events (thread_id, delivered_at, created_at)
    `;

    yield* sql.withTransaction(
      Effect.gen(function* () {
        const migration = "backfill-bot-lookups-v1";
        const [applied] = yield* sql<RawCountRow>`
        SELECT count(*) AS cnt FROM bot_collab_migrations WHERE id = ${migration}
      `;
        if (applied?.cnt) return;
        yield* sql`
        INSERT OR IGNORE INTO bot_collab_task_deps (task_id, dep_task_id, run_id)
        SELECT t.id, dep.value, t.run_id
        FROM bot_collab_tasks t
        JOIN json_each(CASE WHEN json_valid(t.depends_on_json) THEN t.depends_on_json ELSE '[]' END) dep
        WHERE dep.type = 'text' AND dep.key IS NOT NULL
      `;
        yield* sql`
        INSERT OR IGNORE INTO bot_collab_outbox_keys (dedupe_key, outbox_id)
        SELECT dedupe_key, id FROM bot_collab_outbox
      `;
        yield* sql`
        UPDATE bot_collab_outbox SET text = ''
        WHERE status = 'delivered' AND text <> '' AND EXISTS (
          SELECT 1 FROM orchestration_v2_projection_messages m
          WHERE m.message_id = bot_collab_outbox.message_id AND m.thread_id = bot_collab_outbox.target_thread_id
        )
      `;
        yield* sql`
        INSERT INTO bot_collab_migrations (id, applied_at)
        VALUES (${migration}, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
      `;
      }),
    );
  }).pipe(Effect.orDie);

  return {
    ensureSchema,
  };
};
