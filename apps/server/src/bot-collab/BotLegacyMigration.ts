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
    setupCommand: hasLock ? "pnpm install --frozen-lockfile --prefer-offline" : "",
    checkCommand,
    installCommand:
      postMerge && hasFastBuild ? "node fork/fast-build.mjs --target desktop-install" : "",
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

const MIGRATION_ID = "legacy-automatic-behavior-v1";

/**
 * Runs once. Keeps what the owner already had: every project a Bot worked in keeps merging by
 * itself (with the checks and install it ran), and the model table in `bot-model-routing.json`
 * stays as it was behaving. What it replaces is copied to `backups/` first; it only adds settings
 * rows and never removes a column, so an earlier version still reads the same data.
 */
export const migrateLegacyBehavior = (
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
