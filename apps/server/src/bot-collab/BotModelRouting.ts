import { ModelSelection } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import defaultsJson from "./botModelRouting.defaults.json" with { type: "json" };

export const BOT_TASK_KINDS = [
  "implement",
  "fix",
  "investigate",
  "chore",
  "review",
  "web",
  "design",
  "hard",
] as const;
export type BotTaskKind = (typeof BOT_TASK_KINDS)[number];

const RoutingRule = Schema.Struct({
  kind: Schema.Literals(BOT_TASK_KINDS),
  label: Schema.String,
  keywords: Schema.optional(Schema.Array(Schema.String)),
  /**
   * Fallback after a configured worker model, in order. A quota or server error moves to the next.
   * Empty leaves that worker model, or the Bot's own model when none is set.
   */
  models: Schema.Array(ModelSelection),
});

const RoutingTable = Schema.Struct({
  version: Schema.Literal(1),
  rules: Schema.Array(RoutingRule),
});
export type BotModelRoutingTable = typeof RoutingTable.Type;

export interface BotModelRoutingReadResult {
  readonly table: BotModelRoutingTable;
  readonly defaults: BotModelRoutingTable;
  readonly fellBackToDefault: boolean;
}

export class BotModelRoutingError extends Schema.TaggedError<BotModelRoutingError>()(
  "BotModelRoutingError",
  {
    code: Schema.Literals(["invalid_routing", "io_failed"]),
    detail: Schema.String,
  },
) {}

const decodeTable = Schema.decodeUnknownEffect(RoutingTable);
const decodeTableText = Schema.decodeUnknownEffect(Schema.fromJsonString(RoutingTable));

const DEFAULT_BOT_MODEL_ROUTING_TABLE: BotModelRoutingTable =
  Schema.decodeUnknownSync(RoutingTable)(defaultsJson);

const BUNDLED_TEXT = `${JSON.stringify(defaultsJson, null, 2)}\n`;
const ROUTING_FILENAME = "bot-model-routing.json";
let tempWriteCounter = 0;

function formatRoutingTableJson(table: BotModelRoutingTable): string {
  return `${JSON.stringify(table, null, 2)}\n`;
}

function normalizeReadTable(parsed: BotModelRoutingTable): BotModelRoutingTable {
  const byKind = new Map<BotTaskKind, (typeof parsed.rules)[number]>();
  for (const rule of parsed.rules) {
    if (!byKind.has(rule.kind)) {
      const keywords = currentRoutingKeywords(rule.kind, rule.keywords);
      byKind.set(
        rule.kind,
        keywords === rule.keywords || keywords === undefined ? rule : { ...rule, keywords },
      );
    }
  }
  const rules: Array<(typeof parsed.rules)[number]> = [];
  for (const kind of byKind.keys()) {
    const rule = byKind.get(kind);
    if (rule) rules.push(rule);
  }
  for (const def of DEFAULT_BOT_MODEL_ROUTING_TABLE.rules) {
    if (!byKind.has(def.kind)) {
      rules.push(def);
    }
  }
  return { version: 1, rules };
}

function writeTableAtomically(
  fs: FileSystem.FileSystem,
  path: Path.Path,
  stateDir: string,
  text: string,
): Effect.Effect<void, BotModelRoutingError> {
  const filePath = path.join(stateDir, ROUTING_FILENAME);
  return Effect.gen(function* () {
    const nowMs = yield* Clock.currentTimeMillis;
    tempWriteCounter += 1;
    const tempPath = path.join(
      stateDir,
      `.${ROUTING_FILENAME}.${process.pid}.${nowMs}.${tempWriteCounter}.tmp`,
    );
    yield* Effect.gen(function* () {
      yield* fs.makeDirectory(stateDir, { recursive: true });
      yield* fs.writeFileString(tempPath, text);
      yield* fs.rename(tempPath, filePath);
    }).pipe(Effect.tapError(() => fs.remove(tempPath).pipe(Effect.ignore)));
  }).pipe(
    Effect.mapError(
      (error) =>
        new BotModelRoutingError({
          code: "io_failed",
          detail: `Failed to write ${ROUTING_FILENAME}: ${error instanceof Error ? error.message : String(error)}`,
        }),
    ),
  );
}

/** Titles only: every spec carries the same commit/cleanup boilerplate. Ties go to the earlier rule. */
export function classifyBotTask(
  table: BotModelRoutingTable,
  task: { readonly title: string },
): BotTaskKind | null {
  const title = task.title.toLowerCase();
  let best: BotTaskKind | null = null;
  let bestScore = 0;
  for (const rule of table.rules) {
    const score = (rule.keywords ?? []).filter((word) => title.includes(word.toLowerCase())).length;
    if (score > bestScore) {
      best = rule.kind;
      bestScore = score;
    }
  }
  return best;
}

export function routedModelsFor(
  table: BotModelRoutingTable,
  kind: BotTaskKind | null,
): ReadonlyArray<ModelSelection> {
  if (!kind) return [];
  return table.rules.find((rule) => rule.kind === kind)?.models ?? [];
}

// "不再" matched titles that were not bug fixes. Only an unedited copy of that default list is
// replaced; a list the owner changed is kept, models included.
const RETIRED_DEFAULT_KEYWORDS: Partial<Record<BotTaskKind, ReadonlyArray<string>>> = {
  fix: ["修", "失败", "报错", "不消失", "仍显示", "卡住", "误报", "不再", "fix", "bug"],
};

function sameKeywordList(
  left: ReadonlyArray<string> | undefined,
  right: ReadonlyArray<string>,
): boolean {
  return (
    left !== undefined &&
    left.length === right.length &&
    left.every((word, index) => word === right[index])
  );
}

function currentRoutingKeywords(
  kind: BotTaskKind,
  keywords: ReadonlyArray<string> | undefined,
): ReadonlyArray<string> | undefined {
  const retired = RETIRED_DEFAULT_KEYWORDS[kind];
  if (!retired || !sameKeywordList(keywords, retired)) return keywords;
  return DEFAULT_BOT_MODEL_ROUTING_TABLE.rules.find((rule) => rule.kind === kind)?.keywords;
}

export function workerModelIdentity(selection: {
  readonly instanceId: string;
  readonly model: string;
}): string {
  return `${selection.instanceId}::${selection.model}`;
}

/**
 * Configured worker model, then that kind's table, then the Bot's own model.
 * The same model is kept once, at its earliest place.
 */
export function fallbackModelQueue<
  T extends { readonly instanceId: string; readonly model: string },
>(saved: T | null, routed: ReadonlyArray<T>, session: T): ReadonlyArray<T> {
  const raw: Array<T> = [];
  if (saved) raw.push(saved);
  raw.push(...routed, session);
  const queue: Array<T> = [];
  const seen = new Set<string>();
  for (const entry of raw) {
    const key = workerModelIdentity(entry);
    if (seen.has(key)) continue;
    seen.add(key);
    queue.push(entry);
  }
  return queue;
}

/** An explicit target stays ahead of `fallbackModelQueue`. One entry per model. */
export function dispatchModelSelections<
  T extends { readonly instanceId: string; readonly model: string },
>(input: {
  readonly saved: T | null;
  readonly routed: ReadonlyArray<T>;
  readonly session: T;
  readonly explicit: T | null;
}): ReadonlyArray<T> {
  const queue = fallbackModelQueue(input.saved, input.routed, input.session);
  if (!input.explicit) return queue;
  return fallbackModelQueue(input.explicit, queue, input.session);
}

/**
 * First model that is not cooling. When every one is, wait for whichever cooldown ends soonest.
 */
export function pickReadyFromCooldowns<T extends { readonly key: string }>(
  ordered: ReadonlyArray<T>,
  cooldownUntilMs: (key: string) => number | undefined,
):
  | { readonly kind: "ready"; readonly item: T; readonly skipped: ReadonlyArray<T> }
  | { readonly kind: "wait_cooldown"; readonly item: T; readonly wakeAtMs: number }
  | { readonly kind: "exhausted" } {
  if (ordered.length === 0) return { kind: "exhausted" };
  const skipped: Array<T> = [];
  let earliest = ordered[0]!;
  let earliestMs = Number.POSITIVE_INFINITY;
  for (const item of ordered) {
    const until = cooldownUntilMs(item.key);
    if (until === undefined) return { kind: "ready", item, skipped };
    skipped.push(item);
    if (until < earliestMs) {
      earliestMs = until;
      earliest = item;
    }
  }
  return { kind: "wait_cooldown", item: earliest, wakeAtMs: earliestMs };
}

/**
 * The owner's table lives beside the Bot data so it can be edited by hand. The first read writes the
 * bundled one; a file that no longer parses is ignored rather than stopping dispatch.
 */
export const readBotModelRouting = Effect.fn("BotModelRouting.read")(function* (
  fs: FileSystem.FileSystem,
  path: Path.Path,
  stateDir: string,
): Effect.fn.Return<BotModelRoutingReadResult> {
  const filePath = path.join(stateDir, ROUTING_FILENAME);
  const text = yield* fs.readFileString(filePath).pipe(Effect.option);
  if (text._tag === "None") {
    yield* writeTableAtomically(fs, path, stateDir, BUNDLED_TEXT).pipe(Effect.ignore);
    return {
      table: DEFAULT_BOT_MODEL_ROUTING_TABLE,
      defaults: DEFAULT_BOT_MODEL_ROUTING_TABLE,
      fellBackToDefault: false,
    };
  }
  return yield* decodeTableText(text.value).pipe(
    Effect.map((table) => ({
      table: normalizeReadTable(table),
      defaults: DEFAULT_BOT_MODEL_ROUTING_TABLE,
      fellBackToDefault: false,
    })),
    Effect.catch((error) =>
      Effect.logWarning(`bot-model-routing.json ignored: ${String(error)}`).pipe(
        Effect.as({
          table: DEFAULT_BOT_MODEL_ROUTING_TABLE,
          defaults: DEFAULT_BOT_MODEL_ROUTING_TABLE,
          fellBackToDefault: true,
        }),
      ),
    ),
  );
});

export const loadBotModelRouting = Effect.fn("BotModelRouting.load")(function* (
  fs: FileSystem.FileSystem,
  path: Path.Path,
  stateDir: string,
) {
  return (yield* readBotModelRouting(fs, path, stateDir)).table;
});

export const saveBotModelRouting = Effect.fn("BotModelRouting.save")(function* (
  fs: FileSystem.FileSystem,
  path: Path.Path,
  stateDir: string,
  input: unknown,
): Effect.fn.Return<BotModelRoutingReadResult, BotModelRoutingError> {
  const decoded = yield* decodeTable(input).pipe(
    Effect.mapError(
      (error) =>
        new BotModelRoutingError({
          code: "invalid_routing",
          detail: `Invalid bot model routing table: ${error.message}`,
        }),
    ),
  );

  const byKind = new Map<BotTaskKind, (typeof decoded.rules)[number]>();
  for (const rule of decoded.rules) {
    if (byKind.has(rule.kind)) {
      return yield* new BotModelRoutingError({
        code: "invalid_routing",
        detail: `Duplicate routing rule for task kind "${rule.kind}".`,
      });
    }
    const seenModels = new Set<string>();
    for (const model of rule.models) {
      const modelKey = `${model.instanceId}\u0000${model.model}`;
      if (seenModels.has(modelKey)) {
        return yield* new BotModelRoutingError({
          code: "invalid_routing",
          detail: `Duplicate model "${model.instanceId} / ${model.model}" in "${rule.kind}" rule.`,
        });
      }
      seenModels.add(modelKey);
    }
    byKind.set(rule.kind, rule);
  }

  for (const kind of BOT_TASK_KINDS) {
    if (!byKind.has(kind)) {
      return yield* new BotModelRoutingError({
        code: "invalid_routing",
        detail: `Missing routing rule for task kind "${kind}".`,
      });
    }
  }

  const existing = (yield* readBotModelRouting(fs, path, stateDir)).table;
  const existingByKind = new Map(existing.rules.map((rule) => [rule.kind, rule] as const));

  // Keep canonical rule order and keywords so classifyBotTask tie-breaking stays stable.
  const rules = DEFAULT_BOT_MODEL_ROUTING_TABLE.rules.map((bundled) => {
    const incoming = byKind.get(bundled.kind)!;
    const prev = existingByKind.get(bundled.kind);
    const label = incoming.label.trim() || prev?.label || bundled.label;
    const keywords = currentRoutingKeywords(
      bundled.kind,
      incoming.keywords ?? prev?.keywords ?? bundled.keywords,
    );
    return {
      kind: bundled.kind,
      label,
      ...(keywords !== undefined ? { keywords } : {}),
      models: incoming.models,
    };
  });

  const normalized: BotModelRoutingTable = { version: 1, rules };
  yield* writeTableAtomically(fs, path, stateDir, formatRoutingTableJson(normalized));
  return {
    table: normalized,
    defaults: DEFAULT_BOT_MODEL_ROUTING_TABLE,
    fellBackToDefault: false,
  };
});

export const resetBotModelRouting = Effect.fn("BotModelRouting.reset")(function* (
  fs: FileSystem.FileSystem,
  path: Path.Path,
  stateDir: string,
): Effect.fn.Return<BotModelRoutingReadResult, BotModelRoutingError> {
  yield* writeTableAtomically(fs, path, stateDir, BUNDLED_TEXT);
  return {
    table: DEFAULT_BOT_MODEL_ROUTING_TABLE,
    defaults: DEFAULT_BOT_MODEL_ROUTING_TABLE,
    fellBackToDefault: false,
  };
});
