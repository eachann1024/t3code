// @effect-diagnostics nodeBuiltinImport:off - One-time upgrade of data an earlier version wrote; plain files, no layers.
// Carries an owner's earlier automatic behavior into settings. It is the only place that still
// knows what earlier versions did on their own, and it runs once per data folder.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import * as Effect from "effect/Effect";

import type { BotCollabStore } from "./BotCollabStore.ts";
import type { BotRepoSettings } from "./types.ts";

const exists = (file: string) =>
  NodeFSP.access(file).then(
    () => true,
    () => false,
  );

const readScripts = async (repoPath: string): Promise<Record<string, unknown>> => {
  try {
    const parsed: unknown = JSON.parse(
      await NodeFSP.readFile(NodePath.join(repoPath, "package.json"), "utf8"),
    );
    const scripts = (parsed as { scripts?: unknown }).scripts;
    return typeof scripts === "object" && scripts !== null
      ? (scripts as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
};

const PNPM_INSTALL = "pnpm install --frozen-lockfile --prefer-offline";
// Earlier versions fell back to corepack only when pnpm itself was not found.
const SETUP_COMMAND = `if command -v pnpm >/dev/null 2>&1; then ${PNPM_INSTALL}; else corepack ${PNPM_INSTALL}; fi`;
const BUILD_COMMAND = "node fork/fast-build.mjs --target desktop-app";

/** What earlier versions did for this project without being asked, written as settings. */
const legacySettingsFor = async (
  repoPath: string,
  legacyFlag: boolean | undefined,
): Promise<BotRepoSettings> => {
  const [hasLock, hasFastBuild, hasLocalVp, scripts] = await Promise.all([
    exists(NodePath.join(repoPath, "pnpm-lock.yaml")),
    exists(NodePath.join(repoPath, "fork", "fast-build.mjs")),
    exists(NodePath.join(repoPath, "node_modules", ".bin", "vp")),
    readScripts(repoPath),
  ]);
  const postMerge = legacyFlag ?? hasFastBuild;
  const run = (script: string) =>
    hasLocalVp ? `node_modules/.bin/vp run ${script}` : `corepack pnpm run ${script}`;
  let checkCommand = "";
  if (postMerge) {
    if (typeof scripts["check:changed"] === "string") {
      checkCommand = `${run("check:changed")}${hasLocalVp ? " {since}" : ""}`;
    } else {
      checkCommand = ["typecheck", "lint"]
        .filter((name) => typeof scripts[name] === "string")
        .map(run)
        .join(" && ");
    }
  }
  return {
    repoPath,
    autoMerge: true,
    setupCommand: hasLock ? SETUP_COMMAND : "",
    checkCommand,
    installCommand:
      postMerge && hasFastBuild ? "node fork/fast-build.mjs --target desktop-install" : "",
    prebuildCommand:
      postMerge && hasFastBuild && typeof scripts["check:changed"] === "string"
        ? BUILD_COMMAND
        : "",
  };
};

// The keyword list an earlier version replaced on read when the owner's file still held it.
const RETIRED_FIX_KEYWORDS = [
  "修",
  "失败",
  "报错",
  "不消失",
  "仍显示",
  "卡住",
  "误报",
  "不再",
  "fix",
  "bug",
];
const CURRENT_FIX_KEYWORDS = [
  "修",
  "失败",
  "报错",
  "不消失",
  "仍显示",
  "卡住",
  "误报",
  "fix",
  "bug",
];

/** Writes into the owner's model table the keywords earlier versions applied on top of it. */
const materializeRoutingFile = async (stateDir: string, backupDir: string, stamp: string) => {
  const file = NodePath.join(stateDir, "bot-model-routing.json");
  let text: string;
  try {
    text = await NodeFSP.readFile(file, "utf8");
  } catch {
    return { had: false, changed: false };
  }
  await NodeFSP.mkdir(backupDir, { recursive: true });
  await NodeFSP.writeFile(NodePath.join(backupDir, `bot-model-routing.${stamp}.json`), text);
  let table: { rules?: Array<{ kind?: string; keywords?: Array<string> }> };
  try {
    table = JSON.parse(text);
  } catch {
    return { had: true, changed: false };
  }
  let changed = false;
  for (const rule of table.rules ?? []) {
    if (
      rule.kind === "fix" &&
      rule.keywords?.length === RETIRED_FIX_KEYWORDS.length &&
      rule.keywords.every((word, index) => word === RETIRED_FIX_KEYWORDS[index])
    ) {
      rule.keywords = [...CURRENT_FIX_KEYWORDS];
      changed = true;
    }
  }
  if (changed) await NodeFSP.writeFile(file, `${JSON.stringify(table, null, 2)}\n`);
  return { had: true, changed };
};

const backUpRepoFlags = async (
  backupDir: string,
  stamp: string,
  flags: ReadonlyMap<string, boolean>,
) => {
  await NodeFSP.mkdir(backupDir, { recursive: true });
  const before = [...flags].map(([repoPath, enabled]) => ({ repoPath, enabled }));
  await NodeFSP.writeFile(
    NodePath.join(backupDir, `bot-repo-settings.${stamp}.json`),
    JSON.stringify({ before }, null, 2),
  );
};

const backUpRepoSettings = async (
  backupDir: string,
  stamp: string,
  before: ReadonlyArray<BotRepoSettings>,
) => {
  await NodeFSP.mkdir(backupDir, { recursive: true });
  await NodeFSP.writeFile(
    NodePath.join(backupDir, `bot-repo-settings-v2.${stamp}.json`),
    JSON.stringify({ before }, null, 2),
  );
};

const MIGRATION_ID = "legacy-automatic-behavior-v1";
// Settings that came after the first migration: what a project built beside its check, the
// corepack fallback of the setup step, and each Bot's 30-minute worker wake.
const MIGRATION_ID_V2 = "legacy-automatic-behavior-v2";
const WORK_LIMIT_MINUTES = 30;

/**
 * Runs once. Keeps what the owner already had: every project a Bot worked in keeps merging by
 * itself (with the checks and install it ran), and the model table in `bot-model-routing.json`
 * stays as it was behaving. What it replaces is copied to `backups/` first; it only adds settings
 * rows and never removes a column, so an earlier version still reads the same data.
 */
const migrateFirst = (
  store: BotCollabStore["Service"],
  input: { readonly stateDir: string; readonly now: string },
) =>
  store.runMigrationOnce(
    MIGRATION_ID,
    input.now,
    Effect.gen(function* () {
      const flags = new Map(
        (yield* store.listLegacyPostMergeFlags()).map((row) => [row.repoPath, row.enabled]),
      );
      const repos = new Set([...(yield* store.listTaskRepoPaths()), ...flags.keys()]);
      const backupDir = NodePath.join(input.stateDir, "backups");
      const stamp = input.now.replace(/[:.]/g, "-");
      yield* Effect.promise(() => backUpRepoFlags(backupDir, stamp, flags));
      for (const repoPath of repos) {
        const settings = yield* Effect.promise(() =>
          legacySettingsFor(repoPath, flags.get(repoPath)),
        );
        yield* store.setRepoSettings({ settings, now: input.now });
      }
      yield* Effect.promise(() => materializeRoutingFile(input.stateDir, backupDir, stamp));
    }),
  );

/**
 * Fills in what the first migration left out, on data where it already ran: it only sets a
 * value that is still empty or still the first migration's own text, so a second run, or a
 * value the owner has since changed, is left alone.
 */
const migrateSecond = (
  store: BotCollabStore["Service"],
  input: { readonly stateDir: string; readonly now: string },
) =>
  store.runMigrationOnce(
    MIGRATION_ID_V2,
    input.now,
    Effect.gen(function* () {
      yield* store.setWorkLimitWhereUnset(WORK_LIMIT_MINUTES);
      const saved = yield* store.listRepoSettings();
      const changes: Array<{ readonly before: BotRepoSettings; readonly after: BotRepoSettings }> =
        [];
      for (const before of saved) {
        const legacy = yield* Effect.promise(() => legacySettingsFor(before.repoPath, true));
        const postMerge = before.checkCommand !== "" || before.installCommand !== "";
        const after: BotRepoSettings = {
          ...before,
          setupCommand: before.setupCommand === PNPM_INSTALL ? SETUP_COMMAND : before.setupCommand,
          prebuildCommand:
            before.prebuildCommand === "" && before.autoMerge && postMerge
              ? legacy.prebuildCommand
              : before.prebuildCommand,
        };
        if (
          after.setupCommand !== before.setupCommand ||
          after.prebuildCommand !== before.prebuildCommand
        ) {
          changes.push({ before, after });
        }
      }
      if (changes.length === 0) return;
      const backupDir = NodePath.join(input.stateDir, "backups");
      yield* Effect.promise(() =>
        backUpRepoSettings(
          backupDir,
          input.now.replace(/[:.]/g, "-"),
          changes.map((change) => change.before),
        ),
      );
      for (const change of changes) {
        yield* store.setRepoSettings({ settings: change.after, now: input.now });
      }
    }),
  );

export const migrateLegacyBehavior = (
  store: BotCollabStore["Service"],
  input: { readonly stateDir: string; readonly now: string },
) => migrateFirst(store, input).pipe(Effect.andThen(migrateSecond(store, input)));
