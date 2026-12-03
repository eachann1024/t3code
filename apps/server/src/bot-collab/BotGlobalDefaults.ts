import {
  applyBotGlobalDefaultsPatch,
  applyBotPatrolPatch,
  applyBotStaleItemsPatch,
  applyBotTidyPatch,
  applyBotWrapUpPatch,
  decodeBotGlobalDefaults,
  decodeBotStaleItemsSettings,
  DEFAULT_BOT_GLOBAL_DEFAULTS,
  DEFAULT_BOT_WRAP_UP,
  pickGlobalPatrol,
  pickGlobalTidy,
  type BotGlobalDefaults,
  type BotOverrideKey,
  type ModelSelection,
} from "@t3tools/contracts";
import { modelSelectionsEqual } from "@t3tools/shared/model";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import type { BotUpdateInput } from "./BotCollabServiceTypes.ts";
import type { BotRecord } from "./types.ts";

const GLOBAL_DEFAULTS_FILENAME = "bot-global-defaults.json";
const decodeJsonText = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));
const encodeJsonText = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
let tempWriteCounter = 0;

/** A missing or unreadable file means the built-in defaults; it never stops a Bot. */
export const readBotGlobalDefaults = Effect.fn("BotGlobalDefaults.read")(function* (
  fs: FileSystem.FileSystem,
  path: Path.Path,
  stateDir: string,
) {
  return yield* fs.readFileString(path.join(stateDir, GLOBAL_DEFAULTS_FILENAME)).pipe(
    Effect.flatMap(decodeJsonText),
    Effect.map(decodeBotGlobalDefaults),
    Effect.orElseSucceed(() => DEFAULT_BOT_GLOBAL_DEFAULTS),
  );
});

export const writeBotGlobalDefaults = Effect.fn("BotGlobalDefaults.write")(function* (
  fs: FileSystem.FileSystem,
  path: Path.Path,
  stateDir: string,
  defaults: BotGlobalDefaults,
) {
  const nowMs = yield* Clock.currentTimeMillis;
  tempWriteCounter += 1;
  const tempPath = path.join(
    stateDir,
    `.${GLOBAL_DEFAULTS_FILENAME}.${process.pid}.${nowMs}.${tempWriteCounter}.tmp`,
  );
  yield* Effect.gen(function* () {
    yield* fs.makeDirectory(stateDir, { recursive: true });
    yield* fs.writeFileString(tempPath, `${encodeJsonText({ version: 1, ...defaults })}\n`);
    yield* fs.rename(tempPath, path.join(stateDir, GLOBAL_DEFAULTS_FILENAME));
  }).pipe(Effect.tapError(() => fs.remove(tempPath).pipe(Effect.ignore)));
});

/**
 * Bots saved before overrides were recorded keep behaving as they did: any setting that differs
 * from the built-in default counts as the Bot's own.
 */
export function inferBotOverrides(
  bot: Pick<
    BotRecord,
    "workerModelSelection" | "patrol" | "tidy" | "staleItems" | "wrapUp" | "workLimitMinutes"
  >,
): ReadonlyArray<BotOverrideKey> {
  const builtIn = DEFAULT_BOT_GLOBAL_DEFAULTS;
  // Decoding the Bot's values the same way as the defaults keeps field order comparable.
  const own = applyBotGlobalDefaultsPatch(builtIn, {
    patrol: bot.patrol,
    tidy: bot.tidy,
    staleItems: bot.staleItems ?? builtIn.staleItems,
    wrapUp: bot.wrapUp ?? builtIn.wrapUp,
  });
  const differs = (key: "patrol" | "tidy" | "staleItems" | "wrapUp") =>
    encodeJsonText(own[key]) !== encodeJsonText(builtIn[key]);
  const keys: Array<BotOverrideKey> = [];
  if (bot.workerModelSelection !== null) keys.push("workerModelSelection");
  if (differs("patrol")) keys.push("patrol");
  if (differs("tidy")) keys.push("tidy");
  if (differs("staleItems")) keys.push("staleItems");
  if (differs("wrapUp")) keys.push("wrapUp");
  if ((bot.workLimitMinutes ?? 0) !== builtIn.workLimitMinutes) keys.push("workLimitMinutes");
  return keys;
}

/** The settings a Bot actually runs with. Never write the result back to its row. */
export function resolveEffectiveBot(bot: BotRecord, defaults: BotGlobalDefaults): BotRecord {
  const own = (key: BotOverrideKey) => bot.overrides.includes(key);
  return {
    ...bot,
    workerModelSelection: own("workerModelSelection")
      ? bot.workerModelSelection
      : defaults.workerModelSelection,
    patrol: own("patrol") ? bot.patrol : { ...bot.patrol, ...defaults.patrol },
    tidy: own("tidy") ? bot.tidy : { ...bot.tidy, ...defaults.tidy },
    staleItems: own("staleItems") ? bot.staleItems : defaults.staleItems,
    staleAfterDays: own("staleItems")
      ? bot.staleAfterDays
      : defaults.staleItems.on
        ? defaults.staleItems.days
        : null,
    wrapUp: own("wrapUp") ? bot.wrapUp : defaults.wrapUp,
    workLimitMinutes: own("workLimitMinutes") ? bot.workLimitMinutes : defaults.workLimitMinutes,
  };
}

const sameModel = (left: ModelSelection | null, right: ModelSelection | null) =>
  left === null || right === null ? left === right : modelSelectionsEqual(left, right);

/**
 * What a Bot edit writes. `bot` holds the effective settings. A setting becomes the Bot's own only
 * when `overrideFields` names it or the edit really changes it, so a client that posts its whole
 * form does not freeze the inherited values.
 */
export function planBotSettingsWrite(bot: BotRecord, input: BotUpdateInput) {
  const addOverrides: Array<BotOverrideKey> = [];
  /** `next` is undefined when the edit does not carry the setting; so is a result not to write. */
  const settle = <A>(
    key: BotOverrideKey,
    current: A,
    next: A | undefined,
    same: (left: A, right: A) => boolean = Equal.equals,
  ): A | undefined => {
    const declared = input.overrideFields?.includes(key) === true;
    const changed = next !== undefined && !same(current, next);
    if (!changed && !declared) return undefined;
    if (next === undefined && bot.overrides.includes(key)) return undefined;
    addOverrides.push(key);
    return next === undefined ? current : next;
  };

  // `focus` is always the Bot's own, so it never decides whether the schedule is.
  const { focus, ...schedulePatch } = input.patrol ?? {};
  const patrol = settle(
    "patrol",
    pickGlobalPatrol(bot.patrol),
    Object.values(schedulePatch).some((value) => value !== undefined)
      ? pickGlobalPatrol(applyBotPatrolPatch(bot.patrol, schedulePatch))
      : undefined,
  );
  const tidy = settle(
    "tidy",
    pickGlobalTidy(bot.tidy),
    input.tidy === undefined ? undefined : pickGlobalTidy(applyBotTidyPatch(bot.tidy, input.tidy)),
    (left, right) =>
      left.on === right.on &&
      left.timeOfDay === right.timeOfDay &&
      Equal.equals(left.days, right.days) &&
      sameModel(left.modelSelection, right.modelSelection),
  );
  const staleNow = bot.staleItems ?? decodeBotStaleItemsSettings(undefined, bot.staleAfterDays);
  const staleItems = settle(
    "staleItems",
    staleNow,
    input.staleItems !== undefined
      ? applyBotStaleItemsPatch(staleNow, input.staleItems)
      : input.staleAfterDays === undefined
        ? undefined
        : input.staleAfterDays === null
          ? { on: false, days: staleNow.days }
          : { on: true, days: input.staleAfterDays },
  );
  const wrapUpNow = bot.wrapUp ?? DEFAULT_BOT_WRAP_UP;

  return {
    patrolPatch: { ...patrol, ...(focus === undefined ? {} : { focus }) },
    tidyPatch: tidy,
    staleItems,
    wrapUp: settle(
      "wrapUp",
      wrapUpNow,
      input.wrapUp === undefined ? undefined : applyBotWrapUpPatch(wrapUpNow, input.wrapUp),
    ),
    workLimitMinutes: settle(
      "workLimitMinutes",
      bot.workLimitMinutes ?? 0,
      input.workLimitMinutes === undefined
        ? undefined
        : Math.min(1440, Math.max(0, input.workLimitMinutes)),
    ),
    workerModelSelection: settle(
      "workerModelSelection",
      bot.workerModelSelection,
      input.workerModelSelection,
      sameModel,
    ),
    addOverrides,
  };
}
