// @effect-diagnostics nodeBuiltinImport:off - hashes inputs with node:crypto and sizes the budget with node:os.
// @effect-diagnostics globalJsonInEffect:off - stringifies plain string/number arrays for cache keys; cannot throw.
// Runs CI's fast checks for this branch's changes: format and lint of the
// changed files, knip, generated GraphQL operations, typecheck of the affected
// packages and their dependents, and React Compiler coverage of the changed
// client files (tests skipped).
// A dependency change also gets the unused-patch install check below. CI still
// runs the full test suites and the jobs listed in the summary.
//
//   vp run check:changed                  compare against the closest merge base with any remote main
//   vp run check:changed <ref>            compare against the merge base with <ref>
//   vp run check:changed --committed      check only files in HEAD
//   vp run check:changed --from-commit <ref>  check only files in that commit
//   vp run check:changed --concurrency 1  run the steps one at a time
//
// Uncommitted and untracked files count. Affected packages come from
// .github/scripts/ci-changes.cjs, the same mapping CI uses to gate its jobs.
// The steps run side by side within a budget derived from the machine's cores
// and available memory, and each prints its output when it finishes. A step
// running past the timeout is killed with its process group and reported as
// TIMEOUT. A rerun on exactly the files of the last passing run prints that
// run's summary.
import * as NodeCrypto from "node:crypto";
import * as NodeOS from "node:os";

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Config from "effect/Config";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import { Argument, Command, Flag } from "effect/cli";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { decide, readWorkspace } from "../.github/scripts/ci-changes.cjs";
import { vitePlusCommand } from "./check-changed-command.ts";
import { exportCommittedSource, linkInstalledDependencies } from "./lib/committed-source.ts";

const GiB = 1024 ** 3;

// A typecheck or test step can take several cores and gigabytes of memory, so
// allow one step per two cores and per 6 GiB of available memory.
export const defaultConcurrency = (cores: number, availableBytes: number) =>
  Math.max(1, Math.min(Math.floor(cores / 2), Math.floor(availableBytes / (6 * GiB))));

export type Outcome = "pass" | "FAIL" | "TIMEOUT";

export interface Step<R> {
  readonly name: string;
  readonly run: Effect.Effect<{ readonly ok: boolean; readonly output: string }, never, R>;
  // Budget slots the step holds: one per worker it runs in parallel.
  readonly weight?: number;
  // Vitest runs started together race to rebuild node_modules/.vitest-cache (ENOTEMPTY).
  readonly serial?: boolean;
}

// Interrupting a step at its timeout closes the scopes of the processes it
// spawned, which kills each one's process group.
export const runSteps = Effect.fn("checkChanged.runSteps")(function* <R>(
  steps: ReadonlyArray<Step<R>>,
  options: { readonly concurrency: number; readonly timeoutSeconds: number },
) {
  const budget = yield* Semaphore.make(options.concurrency);
  // Steps claim budget one at a time, in order: Semaphore lets a light request
  // take free slots ahead of a waiting heavier one, which would delay typecheck.
  const admission = yield* Semaphore.make(1);
  const serial = yield* Semaphore.make(1);
  return yield* Effect.forEach(
    steps,
    (step) => {
      const timed = Effect.gen(function* () {
        const started = yield* Clock.currentTimeMillis;
        const result = yield* Effect.timeoutOption(step.run, `${options.timeoutSeconds} seconds`);
        const seconds = ((yield* Clock.currentTimeMillis) - started) / 1000;
        const outcome: Outcome = Option.match(result, {
          onNone: () => "TIMEOUT",
          onSome: ({ ok }) => (ok ? "pass" : "FAIL"),
        });
        const time =
          outcome === "TIMEOUT"
            ? `killed after ${options.timeoutSeconds}s`
            : `${seconds.toFixed(1)}s`;
        yield* Console.log(`\n> vp ${step.name}  ${outcome}  ${time}`);
        const output = Option.getOrUndefined(result)?.output.trimEnd();
        if (output) yield* Console.log(output);
        return { name: step.name, outcome, time };
      });
      const slots = Math.min(step.weight ?? 1, options.concurrency);
      const limited = Effect.acquireUseRelease(
        admission.withPermit(budget.take(slots)),
        () => timed,
        () => budget.release(slots),
      );
      return step.serial ? serial.withPermit(limited) : limited;
    },
    { concurrency: "unbounded" },
  );
});

const CacheEntry = Schema.fromJsonString(
  Schema.Struct({ key: Schema.String, summary: Schema.Array(Schema.String) }),
);
const decodeCacheEntry = Schema.decodeEffect(CacheEntry);
const encodeCacheEntry = Schema.encodeEffect(CacheEntry);
const decodeRootPackageJson = Schema.decodeEffect(
  Schema.fromJsonString(
    Schema.Struct({
      scripts: Schema.Struct({
        "knip:check:files": Schema.String,
        "knip:check:exports": Schema.String,
      }),
    }),
  ),
);

const collectBytes = (stream: Stream.Stream<Uint8Array, PlatformError.PlatformError>) =>
  Stream.runCollect(stream).pipe(Effect.map((chunks) => Buffer.concat(chunks)));

// Fails on a nonzero exit: an empty file list from a broken index would
// otherwise pass as "no changes". quotePath=false keeps non-ASCII paths as real
// paths instead of quoted escapes.
export const git = Effect.fn("checkChanged.git")(function* (
  cwd: string,
  args: ReadonlyArray<string>,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const handle = yield* spawner.spawn(
        ChildProcess.make("git", ["-c", "core.quotePath=false", ...args], { cwd }),
      );
      const [stdout, stderr, exitCode] = yield* Effect.all(
        [collectBytes(handle.stdout), collectBytes(handle.stderr), handle.exitCode],
        { concurrency: "unbounded" },
      );
      if (exitCode !== 0) {
        return yield* Effect.fail(
          `check:changed: git ${args.join(" ")} exited with ${exitCode}: ${stderr.toString().trim()}`,
        );
      }
      return stdout;
    }),
  );
});
export const gitLines = (cwd: string, args: ReadonlyArray<string>) =>
  git(cwd, args).pipe(Effect.map((stdout) => stdout.toString().split("\n").filter(Boolean)));

// Ignored files that checks read: generated sources, declarations, and env files.
const checkInput = /(^|\/)\.(generated|astro)\/|\.d\.ts$|(^|\/)\.env[^/]*$/;
const inNodeModules = /(^|\/)node_modules\//;

// Pathspecs don't stop git from walking an ignored directory, and on Windows it follows pnpm's
// junctions in node_modules until MAX_PATH. `--directory` lists one without entering it.
export const ignoredCheckInputs = Effect.fn("checkChanged.ignoredCheckInputs")(function* (
  root: string,
) {
  const list = (args: ReadonlyArray<string>) =>
    git(root, ["ls-files", "-z", ...args]).pipe(
      Effect.map((stdout) => stdout.toString().split("\0").filter(Boolean)),
    );
  const ignored = ["--others", "--ignored", "--exclude-standard"];
  // `--directory` hides a directory where the index has a file; `-k` lists those.
  const [listed, replaced] = yield* Effect.all(
    [list([...ignored, "--directory"]), list(["-k", "--directory"])],
    { concurrency: 2 },
  );
  const entries = [...new Set([...listed, ...replaced])].sort();
  // git lists an untracked directory whose contents are all ignored together with them;
  // listing it again would walk its node_modules.
  const directories = entries.filter(
    (entry, index) =>
      entry.endsWith("/") && !inNodeModules.test(entry) && !entries[index + 1]?.startsWith(entry),
  );
  const files = entries.filter((entry) => !entry.endsWith("/"));
  // Calls fit Windows' 32,767-character command line: 16 covers `:(literal)`, quotes, a space.
  // `.git/` matches nothing; it stops git starting its walk inside a nested repository.
  const longest = directories.reduce((max, dir) => Math.max(max, dir.length), 0);
  const size = Math.max(1, Math.floor(30_000 / (longest + 16)));
  for (let start = 0; start < directories.length; start += size) {
    const batch = directories.slice(start, start + size).map((dir) => `:(literal)${dir}`);
    files.push(...(yield* list([...ignored, "--", ":(literal).git/", ...batch])));
  }
  // A nested repository is listed by its directory, as the old pathspecs listed it.
  return files
    .filter((file) => !inNodeModules.test(file) && (file.endsWith("/") || checkInput.test(file)))
    .sort();
});

export const comparisonBase = Effect.fn("checkChanged.comparisonBase")(function* (
  root: string,
  explicitRef: Option.Option<string>,
  revision = "HEAD",
) {
  const candidates = Option.isSome(explicitRef)
    ? [{ ref: explicitRef.value, rev: explicitRef.value }]
    : (yield* gitLines(root, ["remote"])).map((name) => ({
        ref: name + "/main",
        rev: "refs/remotes/" + name + "/main",
      }));
  let closest: { ref: string; base: string; ahead: number } | undefined;
  for (const { ref, rev } of candidates) {
    const base = yield* git(root, ["merge-base", revision, "--", rev]).pipe(
      Effect.map((stdout) => stdout.toString().trim()),
      Effect.orElseSucceed(() => undefined),
    );
    if (!base) continue;
    const ahead = Number(
      (yield* git(root, ["rev-list", "--count", `${base}..${revision}`])).toString(),
    );
    if (!closest || ahead < closest.ahead) closest = { ref, base, ahead };
  }
  if (!closest) {
    const tried = candidates.map(({ ref }) => ref).join(", ") || "a remote main";
    return yield* Effect.fail(
      "check:changed: no merge base with " + tried + ". Run git fetch or pass a ref.",
    );
  }
  return closest;
});

// CI's lint and knip also read Astro components' frontmatter.
const CODE = /\.(?:[cm]?[jt]sx?|astro)$/;
// CI runs the .github/scripts tests with `node --test`; vitest passes a failing node:test file.
const NODE_TEST = /^\.github[/\\]scripts[/\\]/;
export const splitTests = (tests: Iterable<string>) => {
  const all = [...tests];
  return {
    vitestTests: all.filter((file) => !NODE_TEST.test(file)),
    nodeTests: all.filter((file) => NODE_TEST.test(file)),
  };
};
const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const CHECK_CONFIG =
  /(?:^|\/)(?:tsconfig(?:\.[^/]+)?\.json|\.(?:gitignore|gitattributes|gitmodules|npmrc|editorconfig|ignore|prettierignore|eslintignore|oxlintignore|oxfmtignore)|(?:\.(?:prettier|eslint|oxlint|oxfmt)rc|knip)(?:\.[^/]+)?|(?:vite|vitest|prettier|eslint|oxlint|oxfmt)\.config\.[^/]+)$/;
const GRAPHQL_DIRS = ["apps/server", "packages/source-control-github"];
const GRAPHQL_INPUT = /(?:\.graphql(?:\.[cm]?[jt]s)?$|(?:^|\/)graphql\.config\.[^/]+$)/;
const GRAPHQL_GENERATOR = "@effect/graphql-generator";
const readGraphqlManifest = Schema.decodeOption(
  Schema.fromJsonString(
    Schema.Struct({
      scripts: Schema.optional(Schema.Record(Schema.String, Schema.String)),
      dependencies: Schema.optional(Schema.Record(Schema.String, Schema.String)),
      devDependencies: Schema.optional(Schema.Record(Schema.String, Schema.String)),
    }),
  ),
);
const graphqlManifestInputs = (source: string) => {
  const manifest = Option.getOrUndefined(readGraphqlManifest(source));
  return manifest
    ? JSON.stringify([
        manifest.scripts?.generate,
        manifest.scripts?.pregenerate,
        manifest.scripts?.postgenerate,
        manifest.dependencies?.[GRAPHQL_GENERATOR],
        manifest.devDependencies?.[GRAPHQL_GENERATOR],
      ])
    : source;
};

// Compare just the generator's catalog, resolution, and lock entries, including their values.
const graphqlGeneratorEntries = (source: string) =>
  (
    source.match(
      /^([ \t]*)["']?@effect\/graphql-generator(?=[:'"@])[^\r\n]*(?:\r?\n\1[ \t]+[^\r\n]*)*/gm,
    ) ?? []
  ).join("\n");

// A flag wins over its environment variable; either must be a positive integer.
const override = Effect.fn("checkChanged.override")(function* (
  flagName: string,
  flag: Option.Option<number>,
  envName: string,
) {
  const [name, value] = Option.isSome(flag)
    ? [`--${flagName}`, flag]
    : [envName, yield* Config.option(Config.Int(envName))];
  if (Option.isSome(value) && value.value < 1) {
    return yield* Effect.fail(`check:changed: ${name} must be a positive integer.`);
  }
  return value;
});

// Tests that read a doc; a changed doc has no test beside it to select them.
export const docReaderTests = (files: ReadonlyArray<string>) =>
  files.includes("docs/user/t3-connect-troubleshooting.md")
    ? ["apps/server/src/cloud/ConnectReachability.test.ts"]
    : [];

const checkChanged = Effect.fn("checkChanged")(function* (input: {
  readonly ref: Option.Option<string>;
  readonly committed: boolean;
  readonly fromCommit: Option.Option<string>;
  readonly concurrency: Option.Option<number>;
  readonly timeout: Option.Option<number>;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const repoRoot = yield* path.fromFileUrl(new URL("..", import.meta.url));

  // macOS counts its file cache as used, so available memory there would
  // starve a large Mac. Elsewhere availableMemory() honors a cgroup limit.
  const platform = yield* HostProcess.Platform;
  const concurrency = Option.getOrElse(
    yield* override("concurrency", input.concurrency, "CHECK_CHANGED_CONCURRENCY"),
    () =>
      defaultConcurrency(
        NodeOS.availableParallelism(),
        platform === "darwin" ? NodeOS.totalmem() : process.availableMemory(),
      ),
  );
  const timeoutSeconds = Option.getOrElse(
    yield* override("timeout", input.timeout, "CHECK_CHANGED_TIMEOUT"),
    () => 900,
  );

  const wantedCommit = Option.getOrElse(input.fromCommit, () => "HEAD");
  const commit =
    input.committed || Option.isSome(input.fromCommit)
      ? (yield* git(repoRoot, [
          "rev-parse",
          "--verify",
          "--end-of-options",
          `${wantedCommit}^{commit}`,
        ]))
          .toString()
          .trim()
      : undefined;
  const { ref, base } = yield* comparisonBase(repoRoot, input.ref, commit);
  const listPaths = (...args: ReadonlyArray<string>) =>
    git(repoRoot, [...args]).pipe(
      Effect.map((stdout) => stdout.toString().split("\0").filter(Boolean)),
    );
  // --no-renames lists a rename as its old and new path, as CI does.
  const changedFiles = listPaths(
    "diff",
    "--name-only",
    "--no-renames",
    "-z",
    base,
    ...(commit ? [commit] : []),
    "--",
  );
  const untrackedFiles = commit
    ? Effect.succeed([])
    : listPaths("ls-files", "-z", "--others", "--exclude-standard");
  const listChanges = Effect.all([changedFiles, untrackedFiles], { concurrency: 2 }).pipe(
    Effect.map(([changed, untracked]) => [...new Set([...changed, ...untracked])].sort()),
  );
  const files = yield* listChanges;
  const source = commit ? ` for commit ${commit.slice(0, 12)}` : "";
  if (files.length === 0) {
    yield* Console.log(`check:changed: no changes${source} since ${base.slice(0, 12)} (${ref}).`);
    return true;
  }
  yield* Console.log(
    `check:changed: ${files.length} files${source} since ${base.slice(0, 12)} (${ref})`,
  );

  const root = commit ? yield* exportCommittedSource(repoRoot, commit) : repoRoot;
  const inRoot = (file: string) => path.join(root, file);
  const workspace = commit
    ? yield* Effect.gen(function* () {
        const url = yield* path.toFileUrl(inRoot(".github/scripts/ci-changes.cjs"));
        return yield* Effect.tryPromise({
          try: async (): Promise<typeof import("../.github/scripts/ci-changes.cjs")> =>
            import(url.href),
          catch: String,
        });
      })
    : { readWorkspace, decide };
  const packages = yield* Effect.try({ try: workspace.readWorkspace, catch: String });
  if (commit)
    yield* linkInstalledDependencies(
      repoRoot,
      root,
      packages.map((pkg) => pkg.dir),
    );
  const { affected, outputs } = workspace.decide(files, packages, false);
  const present = yield* Effect.filter(files, (file) => fs.exists(inRoot(file)));
  const code = present.filter((file) => CODE.test(file));

  // The fork removed the coverage tests, but check them when available.
  const coverageTest = "apps/web/src/reactCompilerCoverage.test.ts";
  const compilerCases = (yield* fs.exists(inRoot(coverageTest)))
    ? code.filter(
        (file) =>
          file.startsWith("apps/web/src/") &&
          /\.tsx?$/.test(file) &&
          !/\.(test|browser)\.tsx?$/.test(file) &&
          !file.endsWith(".gen.ts"),
      )
    : [];

  const isKnipFile = (file: string) =>
    CODE.test(file) || CHECK_CONFIG.test(file) || path.basename(file) === "package.json";
  const isPatchFile = (file: string) =>
    file === "pnpm-workspace.yaml" ||
    file === "pnpm-lock.yaml" ||
    file === ".pnpmfile.cjs" ||
    file.startsWith("patches/") ||
    file.startsWith("apps/web/deps/") ||
    path.basename(file) === "package.json";

  // Removing the last import can leave a file, export, or dependency unused in another package.
  const runKnip = files.some(
    (file) => isKnipFile(file) || file === "pnpm-lock.yaml" || file === "pnpm-workspace.yaml",
  );
  // A version bump can leave a patch unused, causing pnpm to reject the install
  // with ERR_PNPM_UNUSED_PATCH. Check it here as Release Smoke does in CI.
  const runPatchCheck = files.some(isPatchFile);
  // Unrelated server and GitHub work does not change generated GraphQL operations.
  const graphqlChanged = Effect.fn("checkChanged.graphqlChanged")(function* (
    file: string,
    select: (source: string) => string,
  ) {
    if (!files.includes(file)) return false;
    const [oldSource, newSource] = yield* Effect.all(
      [
        git(repoRoot, ["show", `${base}:${file}`]).pipe(
          Effect.map((stdout) => stdout.toString()),
          Effect.orElseSucceed(() => ""),
        ),
        fs.readFileString(inRoot(file)).pipe(Effect.orElseSucceed(() => "")),
      ],
      { concurrency: 2 },
    );
    return select(oldSource) !== select(newSource);
  });
  const generatorChanged =
    files.some((file) => /^patches\/.*graphql-generator/.test(file)) ||
    (yield* graphqlChanged("pnpm-workspace.yaml", graphqlGeneratorEntries)) ||
    (yield* graphqlChanged("pnpm-lock.yaml", graphqlGeneratorEntries));
  const graphql = yield* Effect.filter(GRAPHQL_DIRS, (dir) =>
    Effect.gen(function* () {
      if (
        generatorChanged ||
        files.some((file) => file.startsWith(`${dir}/`) && GRAPHQL_INPUT.test(file))
      ) {
        return true;
      }
      return yield* graphqlChanged(`${dir}/package.json`, graphqlManifestInputs);
    }),
  );

  const affectedDirs = packages
    .filter((pkg) => affected.includes(pkg.name))
    .map((pkg) => `${pkg.dir}/`);
  const checkedFiles = new Set([
    ...present,
    ...files.filter(
      (file) =>
        isKnipFile(file) ||
        isPatchFile(file) ||
        GRAPHQL_INPUT.test(file) ||
        affectedDirs.some((dir) => file.startsWith(dir)),
    ),
  ]);

  const ci = Option.getOrElse(yield* Config.option(Config.String("CI")), () => "");
  const inputKey = Effect.gen(function* () {
    const hash = NodeCrypto.createHash("sha256");
    hash.update(
      JSON.stringify([
        "no-tests-v3",
        process.version,
        commit,
        base,
        ref,
        ci,
        affected,
        runKnip,
        runPatchCheck,
        graphql,
      ]),
    );
    const ignored = commit ? [] : yield* ignoredCheckInputs(repoRoot);
    const fileListFromDisk = [
      ...new Set([
        ...checkedFiles,
        ...ignored,
        "node_modules/.modules.yaml",
        "node_modules/.pnpm/lock.yaml",
      ]),
    ].sort();
    for (const file of fileListFromDisk) {
      const info = yield* fs.stat(inRoot(file)).pipe(
        Effect.catchTags({
          PlatformError: (error) =>
            error.reason._tag === "NotFound" ? Effect.undefined : Effect.fail(error),
        }),
      );
      hash.update(JSON.stringify([file, info?.type ?? "missing", info?.mode]));
      if (info?.type === "File") {
        const bytes = yield* fs.readFile(inRoot(file));
        hash.update(NodeCrypto.createHash("sha256").update(bytes).digest());
      }
    }
    return hash.digest("hex");
  });
  const key = yield* inputKey;
  const cachePath = path.join(
    repoRoot,
    "node_modules/.cache",
    commit ? "check-changed-committed.json" : "check-changed.json",
  );
  // A missing or unreadable cache is a miss, never a failure.
  const cached = yield* fs
    .readFileString(cachePath)
    .pipe(Effect.flatMap(decodeCacheEntry), Effect.option);
  if (Option.isSome(cached) && cached.value.key === key) {
    yield* Console.log("Nothing changed since the last passing run.\n");
    for (const line of cached.value.summary) yield* Console.log(line);
    return true;
  }

  // CI runs knip:check as a task that depends on one script per pass. The passes
  // do not depend on each other, so they run side by side here.
  const rootPackage = yield* fs
    .readFileString(inRoot("package.json"))
    .pipe(Effect.flatMap(decodeRootPackageJson), Effect.orDie);
  const knipPasses: Array<Array<string>> = [];
  for (const command of [
    rootPackage.scripts["knip:check:files"],
    rootPackage.scripts["knip:check:exports"],
  ]) {
    const [bin, ...args] = command.trim().split(/\s+/);
    if (bin !== "knip" || /["'$\\|;&<>]/.test(command)) {
      return yield* Effect.fail(`check:changed cannot split knip:check: ${command}`);
    }
    // Only the exports pass is cached: with --cache the files pass reports vitest setup files and
    // dependencies as unused.
    const exportsPass = knipPasses.length === 1;
    knipPasses.push([
      "exec",
      "knip",
      ...args,
      ...(exportsPass ? ["--cache", "--cache-location", "node_modules/.cache/knip-exports"] : []),
    ]);
  }

  // Output is piped, so keep the colors a terminal would get.
  const env = process.stdout.isTTY ? { FORCE_COLOR: "1" } : {};
  const vp = (args: ReadonlyArray<string>, cwd = root) =>
    Effect.scoped(
      Effect.gen(function* () {
        const [command, commandArgs] = vitePlusCommand(
          args,
          platform,
          inRoot("node_modules/.bin/vp"),
        );
        const handle = yield* spawner.spawn(
          ChildProcess.make(command, commandArgs, {
            cwd,
            env,
            extendEnv: true,
            forceKillAfter: "5 seconds",
          }),
        );
        const [output, exitCode] = yield* Effect.all(
          [Stream.mkString(Stream.decodeText(handle.all)), handle.exitCode],
          { concurrency: 2 },
        );
        return { ok: exitCode === 0, output };
      }),
    ).pipe(Effect.catch((error) => Effect.succeed({ ok: false, output: error.message })));

  // Resolve without the lockfile in a temp copy to preserve the working tree and lockfile.
  // Copy mobile modules too: they are file: dependencies, not workspace packages.
  // Cached registry metadata limits this to patches stranded by local changes, not registry drift.
  const checkPatches = Effect.scoped(
    Effect.gen(function* () {
      const temp = yield* fs.makeTempDirectoryScoped({ prefix: "t3-patch-check-" });
      const copy = Effect.fnUntraced(function* (relative: string) {
        const dest = path.join(temp, relative);
        yield* fs.makeDirectory(path.dirname(dest), { recursive: true });
        yield* fs.copy(inRoot(relative), dest);
      });
      yield* copy("package.json");
      yield* copy("pnpm-workspace.yaml");
      for (const pkg of packages) yield* copy(`${pkg.dir}/package.json`);
      for (const extra of ["apps/web/deps", "patches", ".pnpmfile.cjs"]) {
        if (yield* fs.exists(inRoot(extra))) yield* copy(extra);
      }
      const result = yield* vp(["install", "--lockfile-only", "--ignore-scripts"], temp);
      if (result.ok || !result.output.includes("ERR_PNPM_UNUSED_PATCH")) return result;
      return {
        ok: false,
        output:
          `${result.output}\nUnused dependency patches: remove each patch named above from ` +
          "patchedDependencies in pnpm-workspace.yaml and from patches/, " +
          "update it to the version the install resolves, " +
          "or pin the dependency that pulls it in to the patched version.",
      };
    }),
  ).pipe(Effect.catch((error) => Effect.succeed({ ok: false, output: error.message })));

  const filters = (names: ReadonlyArray<string>) => names.flatMap((name) => ["--filter", name]);
  const command = (name: string, args: ReadonlyArray<string>) => ({ name, run: vp(args) });

  const fastSteps: Array<Step<never>> = [
    ...(present.length > 0
      ? [command("format", ["fmt", "--check", "--no-error-on-unmatched-pattern", ...present])]
      : []),
    ...(code.length > 0
      ? [command("lint", ["lint", "--no-error-on-unmatched-pattern", ...code])]
      : []),
  ];

  const heavySteps: Array<Step<never>> = [
    ...(runPatchCheck ? [{ name: "unused patches", run: checkPatches }] : []),
    ...(runKnip
      ? knipPasses.map((args, index) => command(`knip ${index + 1}/${knipPasses.length}`, args))
      : []),
    ...graphql.map((dir) =>
      command(`graphql (${dir})`, ["run", "--filter", `./${dir}`, "generate", "--check"]),
    ),
    ...(compilerCases.length > 0
      ? [
          {
            ...command(`react compiler (${compilerCases.length} files)`, [
              "test",
              "run",
              coverageTest,
              "-t",
              compilerCases.map((file) => `compiles ${escapeRegExp(file)}$`).join("|"),
            ]),
            serial: true,
          },
        ]
      : []),
  ];
  if (affected.length > 0) {
    const typecheckWorkers = Math.min(
      affected.length,
      Math.max(1, concurrency - heavySteps.length),
    );
    heavySteps.unshift({
      ...command(`typecheck (${affected.length} packages)`, [
        "run",
        "--cache",
        "--parallel",
        "--concurrency-limit",
        String(typecheckWorkers),
        ...filters(affected),
        "typecheck",
      ]),
      weight: typecheckWorkers,
    });
  }

  const buildSummary = (
    stepResults: ReadonlyArray<{
      readonly name: string;
      readonly outcome: Outcome;
      readonly time: string;
    }>,
    skippedHeavy: boolean,
  ) => {
    const linesOut = ["check:changed summary"];
    for (const result of stepResults) {
      linesOut.push(`  ${result.outcome}  ${result.name}  ${result.time}`);
    }
    if (skippedHeavy && heavySteps.length > 0) {
      linesOut.push(
        `  skipped after fast-check failure: ${heavySteps.map((step) => step.name).join(", ")}`,
      );
    }
    if (stepResults.some((result) => result.outcome === "TIMEOUT")) {
      linesOut.push(
        `  TIMEOUT: ran past ${timeoutSeconds}s and was killed; this is not a check failure. ` +
          "Raise --timeout or lower --concurrency.",
      );
    }
    const ciOnly = Object.entries({
      "full test suites": outputs.test || outputs.test_web || outputs.test_server,
      build: outputs.build,
      rust: outputs.rust,
      "mobile native lint": outputs.mobile_native,
      "release smoke": outputs.release_smoke,
    }).flatMap(([job, runs]) => (runs ? [job] : []));
    if (ciOnly.length > 0) linesOut.push(`  CI also runs: ${ciOnly.join(", ")}`);
    linesOut.push("  tests skipped: local check:changed skips vitest and node --test");
    if (!runPatchCheck) linesOut.push("  unused patch check skipped: no dependency files changed");
    if (!runKnip)
      linesOut.push("  knip skipped: no code, dependency, or check configuration changed");
    return linesOut;
  };

  const fastResults =
    fastSteps.length > 0 ? yield* runSteps(fastSteps, { concurrency, timeoutSeconds }) : [];
  if (fastResults.some((result) => result.outcome !== "pass")) {
    const summary = buildSummary(fastResults, true);
    yield* Console.log(`\n${summary.join("\n")}`);
    return false;
  }

  const heavyResults =
    heavySteps.length > 0 ? yield* runSteps(heavySteps, { concurrency, timeoutSeconds }) : [];
  const results = [...fastResults, ...heavyResults];
  const summary = buildSummary(results, false);
  yield* Console.log(`\n${summary.join("\n")}`);

  if (results.some((result) => result.outcome !== "pass")) return false;
  const finalFiles = yield* listChanges;
  if (JSON.stringify(finalFiles) !== JSON.stringify(files) || (yield* inputKey) !== key) {
    yield* Console.log("  pass not cached: files changed during the run");
    return true;
  }
  // Write then rename, so a concurrent run never reads half a file.
  const temp = `${cachePath}.${process.pid}`;
  yield* Effect.gen(function* () {
    yield* fs.makeDirectory(path.dirname(cachePath), { recursive: true });
    yield* fs.writeFileString(temp, yield* encodeCacheEntry({ key, summary }));
    yield* fs.rename(temp, cachePath);
  }).pipe(Effect.catch((error) => Console.warn(`  pass not cached: ${error.message}`)));
  return true;
});

export const checkChangedCommand = Command.make(
  "check-changed",
  {
    ref: Argument.String("ref").pipe(
      Argument.withDescription("Compare against the merge base with this ref."),
      Argument.optional,
    ),
    committed: Flag.Boolean("committed").pipe(
      Flag.withDescription("Check an isolated export of HEAD using the installed dependencies."),
      Flag.withDefault(false),
    ),
    fromCommit: Flag.String("from-commit").pipe(
      Flag.withDescription(
        "Check an isolated export of this commit using the installed dependencies.",
      ),
      Flag.optional,
    ),
    concurrency: Flag.Int("concurrency").pipe(
      Flag.withDescription(
        "Budget of parallel steps and typecheck workers; also CHECK_CHANGED_CONCURRENCY. Defaults to one per two cores and per 6 GiB of available memory.",
      ),
      Flag.optional,
    ),
    timeout: Flag.Int("timeout").pipe(
      Flag.withDescription(
        "Seconds before a step is killed; also CHECK_CHANGED_TIMEOUT. Defaults to 900.",
      ),
      Flag.optional,
    ),
  },
  (input) =>
    checkChanged(input).pipe(
      Effect.scoped,
      Effect.catch((error) => Console.error(error).pipe(Effect.as(false))),
      // exitCode, not a failed exit: runMain calls process.exit() on failure, and
      // piped stdout is asynchronous on macOS, so it would cut off step output.
      Effect.flatMap((ok) =>
        Effect.sync(() => {
          if (!ok) process.exitCode = 1;
        }),
      ),
    ),
).pipe(Command.withDescription("Run CI's fast checks for this branch's changes."));

if (import.meta.main) {
  Command.run(checkChangedCommand, { version: "0.0.0" }).pipe(
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}
