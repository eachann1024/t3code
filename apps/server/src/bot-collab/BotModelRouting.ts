import { ModelSelection } from "@t3tools/contracts";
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
  /** Tried in order: a quota or server error moves the task to the next one. Empty keeps the Bot's worker model. */
  models: Schema.Array(ModelSelection),
});

const RoutingTable = Schema.Struct({
  version: Schema.Literal(1),
  rules: Schema.Array(RoutingRule),
});
export type BotModelRoutingTable = typeof RoutingTable.Type;

const decodeTableText = Schema.decodeUnknownEffect(Schema.fromJsonString(RoutingTable));

const BUNDLED_ROUTING_TABLE: BotModelRoutingTable =
  Schema.decodeUnknownSync(RoutingTable)(defaultsJson);

const BUNDLED_TEXT = `${JSON.stringify(defaultsJson, null, 2)}\n`;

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

/**
 * The owner's table lives beside the Bot data so it can be edited by hand. The first read writes the
 * bundled one; a file that no longer parses is ignored rather than stopping dispatch.
 */
export const loadBotModelRouting = Effect.fn("BotModelRouting.load")(function* (
  fs: FileSystem.FileSystem,
  path: Path.Path,
  stateDir: string,
) {
  const filePath = path.join(stateDir, "bot-model-routing.json");
  const text = yield* fs.readFileString(filePath).pipe(Effect.option);
  if (text._tag === "None") {
    yield* fs.writeFileString(filePath, BUNDLED_TEXT).pipe(Effect.ignore);
    return BUNDLED_ROUTING_TABLE;
  }
  return yield* decodeTableText(text.value).pipe(
    Effect.catch((error) =>
      Effect.logWarning(`bot-model-routing.json ignored: ${String(error)}`).pipe(
        Effect.as(BUNDLED_ROUTING_TABLE),
      ),
    ),
  );
});
