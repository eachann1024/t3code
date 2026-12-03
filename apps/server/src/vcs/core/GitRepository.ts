import * as Cache from "effect/Cache";
import * as Digest from "effect/crypto/Digest";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Schedule from "effect/Schedule";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import { ChildProcess, type ChildProcessSpawner } from "effect/process";
import { GitCommandError, trimAsciiWhitespace } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveSpawnCommand, runsGitWithoutConsole } from "@t3tools/shared/shell";
import { gitCommandDuration, gitCommandsTotal, withMetrics } from "../../observability/Metrics.ts";
import type * as GitVcsDriver from "../GitVcsDriver.ts";
import { gitConfigEnv, serverGitConfigEnv, unsetInheritedRepositoryEnv } from "../VcsProcess.ts";
import { makeWorktreeCheckoutCache } from "../worktreeCheckoutCache.ts";
import type * as ServerConfig from "../../config.ts";
import {
  classifyGitFailure,
  gitCommandContext,
  gitFailureDetail,
  isNonRepositoryGitStderr,
} from "./GitCommandDiagnostics.ts";
import { collectOutput, createTrace2Monitor, OUTPUT_TRUNCATED_MARKER } from "./GitOutput.ts";
import { branchNameFromHeadRef } from "./GitRefParsing.ts";

const DEFAULT_TIMEOUT_MS = 30_000;

const gitProcesses = Semaphore.makeUnsafe(8);
const backgroundGitProcesses = Semaphore.makeUnsafe(2);

const DEFAULT_MAX_OUTPUT_BYTES = 1_000_000;

const PUSH_HOOKS_START_TIMEOUT = Duration.seconds(10);

export const REPOSITORY_PATHS_CACHE_CAPACITY = 2_048;
const REPOSITORY_PATHS_CACHE_TTL = Duration.minutes(10);
const REPOSITORY_PATHS_REFRESH_COALESCE_TTL = Duration.seconds(5);
const NON_REPOSITORY_PATHS_CACHE_TTL = Duration.seconds(1);

export const STATUS_UPSTREAM_REFRESH_ENV = Object.freeze({
  GCM_INTERACTIVE: "never",
  GIT_ASKPASS: "",
  GIT_TERMINAL_PROMPT: "0",
  SSH_ASKPASS: "",
  SSH_ASKPASS_REQUIRE: "never",
} satisfies NodeJS.ProcessEnv);

interface GitRepositoryPaths {
  readonly gitCommonDir: string;
  readonly worktreeRoot: string | null;
  readonly isAtRepositoryRoot: boolean | undefined;
}

export interface ExecuteGitOptions {
  stdin?: string | undefined;
  timeoutMs?: number | null | undefined;
  allowNonZeroExit?: boolean | undefined;
  fallbackErrorDetail?: string | undefined;
  env?: NodeJS.ProcessEnv | undefined;
  maxOutputBytes?: number | undefined;
  appendTruncationMarker?: boolean | undefined;
  keepLineCallbacksAfterTruncation?: boolean | undefined;
  progress?: GitVcsDriver.ExecuteGitProgress | undefined;
  writesSharedConfig?: boolean | undefined;
  pushes?: boolean | undefined;
}

/** Windows Git needs core.longpaths beyond MAX_PATH (260); OS LongPathsEnabled alone is insufficient. */
export const windowsLongPathConfigEnv = (
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv =>
  platform === "win32" ? gitConfigEnv(env, "core.longpaths", "true", platform) : {};

export const makeGitRepositoryOps = Effect.fnUntraced(function* ({
  commandSpawner,
  digest,
  fileSystem,
  hostPlatform,
  path,
  stateDir,
  worktreeCheckoutCacheDir,
  backgroundGitWork,
  pushHooksUnapprovedError,
  repositoryHooks,
}: {
  readonly commandSpawner: ChildProcessSpawner.ChildProcessSpawner["Service"];
  readonly digest: Digest.Digest["Service"];
  readonly fileSystem: FileSystem.FileSystem;
  readonly hostPlatform: NodeJS.Platform;
  readonly path: Path.Path;
  readonly stateDir: ServerConfig.ServerConfig["Service"]["stateDir"];
  readonly worktreeCheckoutCacheDir: ServerConfig.ServerConfig["Service"]["worktreeCheckoutCacheDir"];
  readonly backgroundGitWork: typeof GitVcsDriver.BackgroundGitWork;
  readonly pushHooksUnapprovedError: typeof GitVcsDriver.PushHooksUnapprovedError;
  readonly repositoryHooks: typeof GitVcsDriver.RepositoryHooks;
}) {
  // Git runs these around a push: `pre-push`, and `reference-transaction` as it records the
  // pushed ref. Server-side hooks run in the remote, and automatic maintenance is off here.
  const PUSH_HOOK_NAMES = ["pre-push", "reference-transaction"] as const;

  // What husky 9 and Vite+ install as every hook: it sources `h` beside it, and that runner
  // starts the script of the hook's name one directory up.
  const SHIM_FOR_SCRIPT_ABOVE = '#!/usr/bin/env sh\n. "$(dirname "$0")/h"';

  /** A `hook.<name>` section of Git's configuration: Git 2.54 and later run these beside the hook files. */
  interface ConfiguredHook {
    readonly name: string;
    readonly command: string;
    /** The points of a push that start it, read so that a doubt counts as one: empty for none. */
    readonly pushEvents: ReadonlyArray<string>;
  }

  /**
   * Every hook Git's configuration defines, from all of its files and whatever they include.
   * Asked with hooks on and not through `execute`, as the hooks directory is below.
   */
  const readConfiguredHooks = Effect.fnUntraced(function* (cwd: string) {
    const args = ["config", "--null", "--get-regexp", "^hook\\..+\\.(command|event|enabled)$"];
    // `git config` alone reads only the file `GIT_CONFIG` names, and a push reads all of them.
    const env = { GIT_CONFIG: undefined };
    const command = { operation: "GitVcsDriver.configuredHooks", cwd, args, env };
    const listed = yield* executeRaw({ ...command, allowNonZeroExit: true }).pipe(
      Effect.provideService(repositoryHooks, { _tag: "all" }),
    );
    // Git exits 1 when no key matches.
    if (listed.exitCode === 1 && listed.stdout === "") return [];
    const unreadable = new GitCommandError({
      ...gitCommandContext(command),
      detail: "Could not read the hooks in Git's configuration.",
      exitCode: listed.exitCode,
    });
    if (listed.exitCode !== 0 || listed.stdoutTruncated) return yield* unreadable;
    const sections = new Map<string, { command: string; events: Array<string>; off: boolean }>();
    // One `key\nvalue` per record, or the key alone for a valueless one. A key holds no newline.
    for (const record of listed.stdout.split("\0")) {
      if (record === "") continue;
      const end = record.indexOf("\n");
      const key = /^hook\.(.+)\.(command|event|enabled)$/.exec(
        end === -1 ? record : record.slice(0, end),
      );
      if (key === null) return yield* unreadable;
      const value = end === -1 ? undefined : record.slice(end + 1);
      const section = sections.get(key[1]!) ?? { command: "", events: [], off: false };
      sections.set(key[1]!, section);
      if (key[2] === "command") section.command = value ?? "";
      // Only the values Git surely reads as false turn a hook off here.
      else if (key[2] === "enabled") section.off = /^(false|no|off|0|)$/i.test(value ?? "true");
      // An empty value clears the events before it; one without a value is taken as any event.
      else if (value === "") section.events = [];
      else section.events.push(value ?? PUSH_HOOK_NAMES[0]);
    }
    const hooks: Array<ConfiguredHook> = [];
    for (const [name, section] of sections) {
      // `hook.<event>.enabled` alone is Git 2.55's switch for an event, not a hook.
      if (section.command === "" && section.events.length === 0) continue;
      const pushEvents = section.off
        ? []
        : PUSH_HOOK_NAMES.filter((event) => section.events.includes(event));
      hooks.push({ name, command: section.command, pushEvents });
    }
    return hooks;
  });

  /**
   * `run` is what a push from `cwd` would run, null for nothing: `hooks` the files Git starts,
   * `commands` the configured hooks, `files` all the digest covers (for the shim above also the
   * runner and script it names, and nothing those go on to run). A file or setting that cannot
   * be read fails this rather than counting as no hook.
   */
  const readPushHooks = Effect.fn("readPushHooks")(function* (cwd: string) {
    // Without --path-format, which Git before 2.31 echoes: the path is absolute or from `cwd`.
    const args = ["rev-parse", "--git-path", "hooks"];
    const command = { operation: "GitVcsDriver.pushHooks", cwd, args };
    const context = gitCommandContext(command);
    const located = yield* executeRaw(command).pipe(
      Effect.provideService(repositoryHooks, { _tag: "all" }),
    );
    const answer = located.stdout.replace(/\r?\n$/, "");
    if (answer === "" || located.stdoutTruncated) {
      return yield* new GitCommandError({
        ...context,
        detail: "Could not find the repository's hooks directory.",
      });
    }
    const hooksDir = path.resolve(cwd, answer);
    const unreadable = (file: string) => (cause: PlatformError.PlatformError) =>
      new GitCommandError({ ...context, detail: `Could not read the hook ${file}.`, cause });
    /** The file's contents; null when there is no such file, or `runnable` and Git would skip it. */
    const read = Effect.fnUntraced(function* (file: string, runnable: boolean) {
      const info = yield* fileSystem.stat(file).pipe(
        // Absent: no such file, or a hooks path that is not a directory, such as /dev/null.
        Effect.catchIf(
          ({ reason }) =>
            reason._tag === "NotFound" ||
            (reason._tag === "BadResource" &&
              typeof reason.cause === "object" &&
              reason.cause !== null &&
              "code" in reason.cause &&
              reason.cause.code === "ENOTDIR"),
          () => Effect.succeed(null),
        ),
        Effect.mapError(unreadable(file)),
      );
      // Git skips a hook it may not execute; Windows has no such bit, so any file counts.
      if (
        info === null ||
        info.type !== "File" ||
        (runnable && hostPlatform !== "win32" && (info.mode & 0o111) === 0)
      ) {
        return null;
      }
      return yield* fileSystem.readFile(file).pipe(Effect.mapError(unreadable(file)));
    });
    const hooks: Array<{ readonly name: string; readonly file: string }> = [];
    const covered = new Map<string, Uint8Array>();
    for (const name of PUSH_HOOK_NAMES) {
      const file = path.join(hooksDir, name);
      const contents = yield* read(file, true);
      if (contents === null) continue;
      hooks.push({ name, file });
      covered.set(file, contents);
      const text = new TextDecoder().decode(contents).replaceAll("\r\n", "\n").trim();
      if (text !== SHIM_FOR_SCRIPT_ABOVE) continue;
      for (const named of [path.join(hooksDir, "h"), path.join(path.dirname(hooksDir), name)]) {
        const more = yield* read(named, false);
        if (more !== null) covered.set(named, more);
      }
    }
    const configured = yield* readConfiguredHooks(cwd);
    const onPush = configured.filter((hook) => hook.pushEvents.length > 0);
    const commands = onPush.map(({ name, command }) => ({ name, command }));
    if (hooks.length === 0 && commands.length === 0) return { configured, run: null };
    const parts = yield* Effect.forEach([...covered], ([file, contents]) =>
      Effect.map(digest.digest(Digest.sha256, contents), (hash) => `${file}\0${Hex.encode(hash)}`),
    );
    // With the points of the push that start it: the same command moved to another is a change.
    for (const { name, command, pushEvents } of onPush) {
      parts.push(`hook\0${name}\0${command}\0${pushEvents.join(",")}`);
    }
    return {
      configured,
      run: {
        hooks,
        files: [...covered.keys()],
        commands,
        digest: yield* sha256Hex(parts.join("\n")),
      },
    };
  });

  const pushHooks: GitVcsDriver.GitVcsDriver["Service"]["pushHooks"] = (cwd) =>
    Effect.map(readPushHooks(cwd), ({ run }) =>
      run === null ? null : { files: run.files, commands: run.commands, digest: run.digest },
    );

  /**
   * The approved push's hooks directory: one launcher per approved hook, each starting the hook
   * by its own path as husky's `$0` lookups need, in the server's state directory. Git skips a
   * hook it may not execute, so this fails unless a script written here the same way ran.
   */
  const approvedHooksDirectory = Effect.fnUntraced(function* (
    input: GitVcsDriver.ExecuteGitInput,
    hooks: ReadonlyArray<{ readonly name: string; readonly file: string }>,
  ) {
    const writeScript = Effect.fnUntraced(function* (file: string, script: string) {
      yield* fileSystem.writeFileString(file, script);
      yield* fileSystem.chmod(file, 0o755);
    });
    const write = Effect.gen(function* () {
      const parent = path.join(stateDir, "push-hooks");
      yield* fileSystem.makeDirectory(parent, { recursive: true });
      const directory = yield* fileSystem.makeTempDirectoryScoped({
        directory: parent,
        prefix: "push-",
      });
      for (const { name, file } of hooks) {
        // Git for Windows starts hooks with its own sh, which reads forward slashes.
        const target = hostPlatform === "win32" ? file.replaceAll("\\", "/") : file;
        yield* writeScript(
          path.join(directory, name),
          `#!/bin/sh\nexec '${target.replaceAll("'", "'\\''")}' "$@"\n`,
        );
      }
      return directory;
    });
    const directory = yield* write.pipe(
      Effect.mapError(
        (cause) =>
          new GitCommandError({
            ...gitCommandContext(input),
            detail: "Could not prepare the approved push hooks. Nothing was pushed.",
            cause,
          }),
      ),
    );
    // Windows has no such permission: Git's sh starts any file there.
    if (hostPlatform === "win32") return directory;
    // Not a hook's name, so Git would not start it, and gone again before the push.
    const probe = path.join(directory, "started");
    const cannotStart = (cause?: unknown) =>
      new GitCommandError({
        ...gitCommandContext(input),
        detail:
          "Could not start the repository's push hooks from the server's state directory. Nothing was pushed.",
        ...(cause === undefined ? {} : { cause }),
      });
    const started = Effect.gen(function* () {
      yield* writeScript(probe, "#!/bin/sh\nexit 0\n");
      const child = yield* commandSpawner.spawn(
        ChildProcess.make(probe, [], {
          cwd: directory,
          env: {},
          stdin: "ignore",
          stdout: "ignore",
          stderr: "ignore",
        }),
      );
      const exitCode = yield* child.exitCode;
      yield* fileSystem.remove(probe);
      return exitCode;
    }).pipe(
      Effect.scoped,
      Effect.timeoutOption(PUSH_HOOKS_START_TIMEOUT),
      Effect.mapError(cannotStart),
      // Synchronous spawn throws arrive as defects.
      Effect.catchDefect((cause) => Effect.fail(cannotStart(cause))),
    );
    const exitCode = yield* started;
    // Anything but a clean run, a timeout included, counts as hooks that would not start.
    if (Option.isNone(exitCode) || exitCode.value !== 0) return yield* cannotStart();
    return directory;
  });

  /**
   * How this command's hooks are limited; undefined leaves the repository's. `hooksPath` replaces
   * its hooks directory and `off` names the configured hooks it may not start. For an approved
   * push this is the last step before Git is started: the hooks are read again, and anything but
   * the approved ones fails the command instead of running.
   */
  const hookLimits = Effect.fnUntraced(function* (input: GitVcsDriver.ExecuteGitInput) {
    const policy = yield* repositoryHooks;
    if (policy._tag === "all") return undefined;
    const none = (configured: ReadonlyArray<ConfiguredHook>) => ({
      hooksPath: "/dev/null",
      off: configured.map((hook) => hook.name),
    });
    if (policy._tag === "none" || input.pushes !== true) {
      return none(yield* readConfiguredHooks(input.cwd));
    }
    const { configured, run } = yield* readPushHooks(input.cwd);
    if (run === null) return none(configured);
    if (run.digest === policy.digest) {
      const approved = new Set(run.commands.map((hook) => hook.name));
      return {
        hooksPath: yield* approvedHooksDirectory(input, run.hooks),
        off: configured.flatMap((hook) => (approved.has(hook.name) ? [] : [hook.name])),
      };
    }
    return yield* new GitCommandError({
      ...gitCommandContext(input),
      detail: "The repository's push hooks changed before the push started. Nothing was pushed.",
      cause: new pushHooksUnapprovedError({
        files: run.files,
        commands: run.commands,
        digest: run.digest,
      }),
    });
  });

  const executeRaw: GitVcsDriver.GitVcsDriver["Service"]["execute"] = Effect.fnUntraced(
    function* (input) {
      const commandInput = {
        ...input,
        args: [...input.args],
      } as const;
      const timeoutMs = input.timeoutMs === undefined ? DEFAULT_TIMEOUT_MS : input.timeoutMs;
      const maxOutputBytes = input.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
      const appendTruncationMarker = input.appendTruncationMarker ?? false;

      const runGitCommand = Effect.fn("runGitCommand")(function* () {
        const trace2Monitor = yield* createTrace2Monitor(commandInput, input.progress).pipe(
          Effect.provideService(Path.Path, path),
          Effect.provideService(FileSystem.FileSystem, fileSystem),
          Effect.mapError(
            (cause) =>
              new GitCommandError({
                ...gitCommandContext(commandInput),
                detail: "Failed to create Git trace monitor.",
                cause,
              }),
          ),
        );
        const hostEnv = yield* HostProcess.Environment;
        const baseEnv = {
          ...hostEnv,
          ...unsetInheritedRepositoryEnv(hostEnv, hostPlatform),
          // Concurrent status polls must not take index.lock to save refreshed indexes.
          GIT_OPTIONAL_LOCKS: "0",
          ...input.env,
          ...trace2Monitor.env,
        };
        const serverEnv = { ...baseEnv, ...serverGitConfigEnv(baseEnv, hostPlatform) };
        const limits = yield* hookLimits(input);
        // Git reads these from the environment since 2.31, well before it had configured hooks.
        const env = { ...serverEnv };
        for (const name of limits?.off ?? []) {
          Object.assign(env, gitConfigEnv(env, `hook.${name}.enabled`, "false", hostPlatform));
        }
        // On the command line, which every Git reads and which wins over all other configuration.
        const spawnArgs =
          limits === undefined
            ? commandInput.args
            : ["-c", `core.hooksPath=${limits.hooksPath}`, ...commandInput.args];
        const spawnEnv = { ...env, ...windowsLongPathConfigEnv(hostPlatform, env) };
        const resolved = yield* resolveSpawnCommand("git", [], { env: spawnEnv });
        const spawnError = (cause: unknown) =>
          new GitCommandError({
            ...gitCommandContext(commandInput),
            detail: "Failed to spawn Git process.",
            cause,
          });
        // cmd wrappers truncate multiline commits; leave git.cmd handling to Node lookup.
        const executable = resolved.shell ? "git" : resolved.command;
        const child = yield* commandSpawner
          .spawn(
            ChildProcess.make(executable, spawnArgs, {
              cwd: commandInput.cwd,
              env: spawnEnv,
              // SIGTERM first lets git remove its lock files; SIGKILL ends one that ignores it.
              forceKillAfter: "1 second",
              ...(runsGitWithoutConsole(hostPlatform, executable, commandInput.args)
                ? { detached: true, windowsHide: true }
                : {}),
            }),
          )
          .pipe(
            Effect.mapError(spawnError),
            // Synchronous spawn throws (such as E2BIG) arrive as defects.
            Effect.catchDefect((cause) => Effect.fail(spawnError(cause))),
          );

        const [stdout, stderr, exitCode] = yield* Effect.all(
          [
            collectOutput(
              commandInput,
              child.stdout,
              maxOutputBytes,
              appendTruncationMarker,
              input.progress?.onStdoutLine,
              input.keepLineCallbacksAfterTruncation,
            ),
            collectOutput(
              commandInput,
              child.stderr,
              maxOutputBytes,
              appendTruncationMarker,
              input.progress?.onStderrLine,
              input.keepLineCallbacksAfterTruncation,
            ),
            child.exitCode.pipe(
              Effect.mapError(
                (cause) =>
                  new GitCommandError({
                    ...gitCommandContext(commandInput),
                    detail: "Failed to read Git process exit code.",
                    cause,
                  }),
              ),
            ),
            input.stdin === undefined
              ? Effect.void
              : Stream.run(Stream.encodeText(Stream.make(input.stdin)), child.stdin).pipe(
                  Effect.mapError(
                    (cause) =>
                      new GitCommandError({
                        ...gitCommandContext(commandInput),
                        detail: "Failed to write Git process input.",
                        cause,
                      }),
                  ),
                ),
          ],
          { concurrency: "unbounded" },
        ).pipe(Effect.map(([stdout, stderr, exitCode]) => [stdout, stderr, exitCode] as const));
        yield* trace2Monitor.flush;

        if (!input.allowNonZeroExit && exitCode !== 0) {
          const reason = classifyGitFailure(stderr.text);
          return yield* new GitCommandError({
            ...gitCommandContext(commandInput),
            ...(reason === null ? {} : { reason }),
            detail: gitFailureDetail(reason),
            exitCode,
            stdoutLength: stdout.text.length,
            stderrLength: stderr.text.length,
          });
        }

        return {
          exitCode,
          stdout: stdout.text,
          stderr: stderr.text,
          stdoutTruncated: stdout.truncated,
          stderrTruncated: stderr.truncated,
        } satisfies GitVcsDriver.ExecuteGitResult;
      });

      const execution = runGitCommand().pipe(Effect.scoped);
      if (timeoutMs === null) {
        return yield* execution;
      }

      return yield* execution.pipe(
        Effect.timeoutOption(timeoutMs),
        Effect.flatMap((result) =>
          Effect.fromOption(
            result,
            () =>
              new GitCommandError({
                ...gitCommandContext(commandInput),
                detail: "Git command timed out.",
              }),
          ),
        ),
      );
    },
  );

  const sharedConfigLocks = new Map<string, Semaphore.Semaphore>();
  const withSharedConfigLock = <A, E>(cwd: string, effect: Effect.Effect<A, E>) =>
    resolveRepositoryPaths(cwd).pipe(
      Effect.orElseSucceed(() => null),
      Effect.flatMap((repositoryPaths) => {
        if (repositoryPaths === null) return effect;
        let lock = sharedConfigLocks.get(repositoryPaths.gitCommonDir);
        if (lock === undefined) {
          lock = Semaphore.makeUnsafe(1);
          sharedConfigLocks.set(repositoryPaths.gitCommonDir, lock);
        }
        return lock.withPermit(effect);
      }),
    );

  const execute: GitVcsDriver.GitVcsDriver["Service"]["execute"] = (input) =>
    executeRaw(input).pipe(
      withMetrics({
        counter: gitCommandsTotal,
        timer: gitCommandDuration,
        attributes: {
          operation: input.operation,
        },
      }),
      (execution) =>
        input.timeoutMs === null || (input.timeoutMs ?? DEFAULT_TIMEOUT_MS) > DEFAULT_TIMEOUT_MS
          ? execution
          : Effect.gen(function* () {
              const lane = (yield* backgroundGitWork) ? backgroundGitProcesses : gitProcesses;
              return yield* lane.withPermits(1)(execution);
            }),
      Effect.withSpan(input.operation, {
        kind: "client",
        attributes: {
          "git.operation": input.operation,
          "git.cwd": input.cwd,
          "git.args_count": input.args.length,
        },
      }),
      // Outside the process permit: resolving the repository may itself need one.
      (execution) =>
        input.writesSharedConfig ? withSharedConfigLock(input.cwd, execution) : execution,
    );

  const checkoutCache = yield* makeWorktreeCheckoutCache({
    cacheDir: worktreeCheckoutCacheDir,
    execute,
  });

  const executeGit = (
    operation: string,
    cwd: string,
    args: readonly string[],
    options: ExecuteGitOptions = {},
  ): Effect.Effect<GitVcsDriver.ExecuteGitResult, GitCommandError> =>
    execute({
      operation,
      cwd,
      args,
      ...(options.stdin !== undefined ? { stdin: options.stdin } : {}),
      ...(options.env !== undefined ? { env: options.env } : {}),
      allowNonZeroExit: true,
      ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
      ...(options.maxOutputBytes !== undefined ? { maxOutputBytes: options.maxOutputBytes } : {}),
      ...(options.appendTruncationMarker !== undefined
        ? { appendTruncationMarker: options.appendTruncationMarker }
        : {}),
      ...(options.keepLineCallbacksAfterTruncation
        ? { keepLineCallbacksAfterTruncation: true }
        : {}),
      ...(options.progress ? { progress: options.progress } : {}),
      ...(options.writesSharedConfig ? { writesSharedConfig: true } : {}),
      ...(options.pushes ? { pushes: true } : {}),
    }).pipe(
      Effect.flatMap((result) => {
        if (options.allowNonZeroExit || result.exitCode === 0) {
          return Effect.succeed(result);
        }
        const reason = classifyGitFailure(result.stderr);
        return Effect.fail(
          new GitCommandError({
            ...gitCommandContext({ operation, cwd, args }),
            ...(reason === null ? {} : { reason }),
            detail: options.fallbackErrorDetail ?? gitFailureDetail(reason),
            ...(result.exitCode === null ? {} : { exitCode: result.exitCode }),
            stdoutLength: result.stdout.length,
            stderrLength: result.stderr.length,
          }),
        );
      }),
    );

  const executeGitWithStableDiagnostics = (
    operation: string,
    cwd: string,
    args: readonly string[],
    options: ExecuteGitOptions = {},
  ): Effect.Effect<GitVcsDriver.ExecuteGitResult, GitCommandError> =>
    executeGit(operation, cwd, args, {
      ...options,
      env: {
        ...options.env,
        // English diagnostics without overriding LC_CTYPE, which hooks inherit.
        LANGUAGE: "C",
      },
    });

  const runGit = (
    operation: string,
    cwd: string,
    args: readonly string[],
    options: ExecuteGitOptions = {},
  ): Effect.Effect<void, GitCommandError> =>
    executeGit(operation, cwd, args, options).pipe(Effect.asVoid);

  const runGitStdout = (
    operation: string,
    cwd: string,
    args: readonly string[],
    allowNonZeroExit = false,
  ): Effect.Effect<string, GitCommandError> =>
    executeGit(operation, cwd, args, { allowNonZeroExit }).pipe(
      Effect.map((result) => result.stdout),
    );

  // Pre-2.36 Git rejects worktree list -z; normalize its line fallback to NUL records.
  const executeWorktreeList = Effect.fn("executeWorktreeList")(function* (
    operation: string,
    cwd: string,
    gitArgs: readonly string[],
    options: ExecuteGitOptions = {},
  ) {
    const args = [...gitArgs, "worktree", "list", "--porcelain"];
    const result = yield* executeGit(operation, cwd, [...args, "-z"], {
      ...options,
      allowNonZeroExit: true,
    });
    if (result.exitCode === 0) return result;
    const lineResult = yield* executeGit(operation, cwd, args, options);
    return { ...lineResult, stdout: lineResult.stdout.replaceAll("\n", "\0") };
  });

  const runGitStdoutWithOptions = (
    operation: string,
    cwd: string,
    args: readonly string[],
    options: ExecuteGitOptions = {},
  ): Effect.Effect<string, GitCommandError> =>
    executeGit(operation, cwd, args, options).pipe(
      Effect.map((result) =>
        result.stdoutTruncated ? `${result.stdout}${OUTPUT_TRUNCATED_MARKER}` : result.stdout,
      ),
    );

  const branchExists = (cwd: string, refName: string): Effect.Effect<boolean, GitCommandError> =>
    executeGit(
      "GitVcsDriver.branchExists",
      cwd,
      ["show-ref", "--verify", "--quiet", `refs/heads/${refName}`],
      {
        allowNonZeroExit: true,
        timeoutMs: 5_000,
      },
    ).pipe(Effect.map((result) => result.exitCode === 0));

  // Makes Git write new objects to `privateObjects` and read the repository's. Lists every object
  // directory Git resolved (`count-objects -v` output) flat, since nesting the repository's objects
  // one level deeper can pass Git's depth limit.
  const privateObjectDirectoryEnv = (
    privateObjects: string,
    repositoryObjects: string,
    countObjects: string,
  ) => {
    // Git prints an entry C-quoted when it needs quoting; quote the rest the same way, so a
    // path holding the list separator stays one entry (Git 2.11.1+).
    const quoted = (entry: string) =>
      entry.startsWith('"') ? entry : `"${entry.replace(/[\\"]/g, "\\$&")}"`;
    const alternates = [
      repositoryObjects,
      ...countObjects
        .split("\n")
        .flatMap((line) =>
          line.startsWith("alternate: ") ? [line.slice("alternate: ".length)] : [],
        ),
    ];
    return {
      GIT_OBJECT_DIRECTORY: privateObjects,
      GIT_ALTERNATE_OBJECT_DIRECTORIES: alternates
        .map(quoted)
        .join(hostPlatform === "win32" ? ";" : ":"),
    } satisfies NodeJS.ProcessEnv;
  };

  const resolveGitCommonDirOutput = Effect.fn("resolveGitCommonDirOutput")(function* (
    cwd: string,
    commonDirOutput: string,
  ) {
    // Git reports relative paths from the physical cwd, which can differ from a symlink.
    const physicalCwd = yield* fileSystem.realPath(cwd).pipe(Effect.orElseSucceed(() => cwd));
    const resolvedGitCommonDir = path.isAbsolute(commonDirOutput)
      ? path.normalize(commonDirOutput)
      : path.resolve(physicalCwd, commonDirOutput);
    return yield* fileSystem
      .realPath(resolvedGitCommonDir)
      .pipe(Effect.orElseSucceed(() => resolvedGitCommonDir));
  });

  const readGitCommonDir = Effect.fn("readGitCommonDir")(function* (cwd: string) {
    const commonDirResult = yield* executeGitWithStableDiagnostics(
      "GitVcsDriver.resolveRepositoryPaths.commonDir",
      cwd,
      ["rev-parse", "--git-common-dir"],
      {
        timeoutMs: 5_000,
        allowNonZeroExit: true,
      },
    );
    if (commonDirResult.exitCode !== 0) {
      const stderr = commonDirResult.stderr.trim();
      if (isNonRepositoryGitStderr(stderr)) {
        return null;
      }
      return yield* new GitCommandError({
        ...gitCommandContext({
          operation: "GitVcsDriver.resolveRepositoryPaths.commonDir",
          cwd,
          args: ["rev-parse", "--git-common-dir"],
        }),
        detail: "Failed to resolve the Git common directory.",
        exitCode: commonDirResult.exitCode,
        stdoutLength: commonDirResult.stdout.length,
        stderrLength: commonDirResult.stderr.length,
      });
    }

    return yield* resolveGitCommonDirOutput(cwd, commonDirResult.stdout.replace(/\n$/, ""));
  });

  const normalizeWorktreeRootOutput = (cwd: string, output: string) =>
    output.length > 0
      ? path.normalize(path.isAbsolute(output) ? output : path.resolve(cwd, output))
      : null;

  const readWorktreeRoot = Effect.fn("readWorktreeRoot")(function* (cwd: string) {
    const result = yield* executeGit(
      "GitVcsDriver.resolveRepositoryPaths.worktreeRoot",
      cwd,
      ["rev-parse", "--show-toplevel"],
      {
        timeoutMs: 5_000,
        allowNonZeroExit: true,
      },
    );
    // Git terminates --show-toplevel with exactly one "\n" on every platform (stdout is
    // binary mode on Windows). Whitespace before it belongs to the path and must survive,
    // because this root becomes the editor target for every repository-relative status path.
    const output = result.stdout.endsWith("\n") ? result.stdout.slice(0, -1) : result.stdout;
    return result.exitCode === 0 ? normalizeWorktreeRootOutput(cwd, output) : null;
  });

  const readCurrentBranch = (operation: string, cwd: string) =>
    executeGit(operation, cwd, ["symbolic-ref", "--quiet", "HEAD"], {
      timeoutMs: 5_000,
      allowNonZeroExit: true,
    }).pipe(
      Effect.map((result) => (result.exitCode === 0 ? branchNameFromHeadRef(result.stdout) : null)),
    );

  const resolveRepositoryPathsUncached = Effect.fn("resolveRepositoryPathsUncached")(function* (
    cwd: string,
  ) {
    const layout = yield* executeGitWithStableDiagnostics(
      "GitVcsDriver.resolveRepositoryPaths.layout",
      cwd,
      ["rev-parse", "--git-common-dir", "--show-toplevel"],
      { timeoutMs: 5_000, allowNonZeroExit: true },
    );
    // --show-toplevel fails outside a work tree (a bare repository), and a newline in either
    // path splits the output further; both fall back to separate reads.
    const fields = layout.stdout.replace(/\n$/, "").split("\n");
    const [commonDirOutput, worktreeRootOutput] =
      layout.exitCode === 0 && fields.length === 2 && fields.every((field) => field.length > 0)
        ? fields
        : [];
    const gitCommonDir =
      commonDirOutput === undefined
        ? yield* readGitCommonDir(cwd)
        : yield* resolveGitCommonDirOutput(cwd, commonDirOutput);
    if (gitCommonDir === null) return null;
    const worktreeRoot =
      worktreeRootOutput !== undefined
        ? normalizeWorktreeRootOutput(cwd, worktreeRootOutput)
        : layout.exitCode === 0
          ? yield* readWorktreeRoot(cwd)
          : null;
    // Git reports physical roots, so resolve project aliases before comparing.
    const isAtRepositoryRoot =
      worktreeRoot === null
        ? undefined
        : yield* fileSystem.realPath(cwd).pipe(
            Effect.map((physicalCwd) => path.relative(worktreeRoot, physicalCwd) === ""),
            Effect.orElseSucceed(() => undefined),
          );

    return {
      gitCommonDir,
      worktreeRoot,
      isAtRepositoryRoot,
    } satisfies GitRepositoryPaths;
  });

  const repositoryPathsCache = yield* Cache.makeWith(
    (cwd: string) => resolveRepositoryPathsUncached(cwd),
    {
      capacity: REPOSITORY_PATHS_CACHE_CAPACITY,
      timeToLive: Exit.match({
        onSuccess: (repositoryPaths) =>
          repositoryPaths === null ? NON_REPOSITORY_PATHS_CACHE_TTL : REPOSITORY_PATHS_CACHE_TTL,
        onFailure: () => Duration.zero,
      }),
    },
  );
  const repositoryPathsRefreshCache = yield* Cache.makeWith(
    (cwd: string) =>
      Cache.invalidate(repositoryPathsCache, cwd).pipe(
        Effect.andThen(Cache.get(repositoryPathsCache, cwd)),
      ),
    {
      capacity: REPOSITORY_PATHS_CACHE_CAPACITY,
      timeToLive: Exit.match({
        onSuccess: (repositoryPaths) =>
          repositoryPaths === null
            ? NON_REPOSITORY_PATHS_CACHE_TTL
            : REPOSITORY_PATHS_REFRESH_COALESCE_TTL,
        onFailure: () => Duration.zero,
      }),
    },
  );
  const normalizeRepositoryPathsCacheKey = (cwd: string) => path.normalize(path.resolve(cwd));
  const resolveRepositoryPaths = (cwd: string, refresh = false) => {
    const cacheKey = normalizeRepositoryPathsCacheKey(cwd);
    return Cache.get(refresh ? repositoryPathsRefreshCache : repositoryPathsCache, cacheKey);
  };

  const resolveGitCommonDir = Effect.fn("resolveGitCommonDir")(function* (cwd: string) {
    const repositoryPaths = yield* resolveRepositoryPaths(cwd);
    if (repositoryPaths !== null) {
      return repositoryPaths.gitCommonDir;
    }
    return yield* new GitCommandError({
      ...gitCommandContext({
        operation: "GitVcsDriver.resolveGitCommonDir",
        cwd,
        args: ["rev-parse", "--git-common-dir"],
      }),
      detail: "Cannot resolve a Git common directory outside a repository.",
    });
  });

  const sha256Hex = (text: string) =>
    Effect.map(digest.digest(Digest.sha256, new TextEncoder().encode(text)), Hex.encode);

  const readEmptyTreeHash = Effect.fn("readEmptyTreeHash")(function* (cwd: string) {
    const stdout = yield* runGitStdout("GitVcsDriver.review.emptyTree", cwd, [
      "hash-object",
      "-t",
      "tree",
      (yield* HostProcess.Platform) === "win32" ? "NUL" : "/dev/null",
    ]);
    return stdout.trim();
  });

  const readConfigValue: GitVcsDriver.GitVcsDriver["Service"]["readConfigValue"] = (cwd, key) =>
    runGitStdout("GitVcsDriver.readConfigValue", cwd, ["config", "--get", key], true).pipe(
      Effect.map(trimAsciiWhitespace),
      Effect.map((trimmed) => (trimmed.length > 0 ? trimmed : null)),
    );

  // Git never waits for .git/config.lock, and git run outside T3, such as an agent's, can hold it.
  // Only writes that are safe to repeat retry.
  const retryWhileConfigLocked = <A>(effect: Effect.Effect<A, GitCommandError>) =>
    effect.pipe(
      Effect.retry({
        while: (error) => error.reason === "config_locked",
        times: 10,
        schedule: Schedule.spaced("50 millis"),
      }),
    );

  const writeConfigValue: GitVcsDriver.GitVcsDriver["Service"]["writeConfigValue"] = Effect.fn(
    "writeConfigValue",
  )(function* (input) {
    yield* executeGitWithStableDiagnostics(
      "GitVcsDriver.writeConfigValue",
      input.cwd,
      ["config", input.key, input.value],
      { writesSharedConfig: true },
    ).pipe(retryWhileConfigLocked);
  });

  const initRepo: GitVcsDriver.GitVcsDriver["Service"]["initRepo"] = (input) =>
    executeGit("GitVcsDriver.initRepo", input.cwd, ["init"], {
      timeoutMs: 10_000,
      fallbackErrorDetail: "git init failed",
    }).pipe(Effect.asVoid);

  return {
    pushHooks,
    withSharedConfigLock,
    execute,
    checkoutCache,
    executeGit,
    executeGitWithStableDiagnostics,
    runGit,
    runGitStdout,
    executeWorktreeList,
    runGitStdoutWithOptions,
    branchExists,
    privateObjectDirectoryEnv,
    readGitCommonDir,
    readWorktreeRoot,
    readCurrentBranch,
    repositoryPathsCache,
    repositoryPathsRefreshCache,
    normalizeRepositoryPathsCacheKey,
    resolveRepositoryPaths,
    resolveGitCommonDir,
    sha256Hex,
    readEmptyTreeHash,
    readConfigValue,
    retryWhileConfigLocked,
    writeConfigValue,
    initRepo,
  };
});

export type GitRepositoryOps = Effect.Success<ReturnType<typeof makeGitRepositoryOps>>;
