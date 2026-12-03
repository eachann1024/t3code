import type * as Path from "effect/Path";
import * as Option from "effect/Option";
import * as Shell from "@opencode/schema/shell";
import { PROVIDER_SEND_TURN_MAX_IMAGE_BYTES } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import type * as Semaphore from "effect/Semaphore";
import * as OpenCode2Client from "../OpenCode2Client.ts";
import type * as OpenCode2Server from "../OpenCode2Server.ts";
import { compareSemverVersions } from "@t3tools/shared/semver";
import type * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { type OPENCODE_PROVIDER } from "../../adapter.ts";
import { type ThreadState, type ShellTask } from "./sessionTypes.ts";
import { ref, stringField, INVENTORY_TIMEOUT } from "./protocol.ts";
import { type makeSessionRoster } from "./sessionRoster.ts";
import { type makeTurnProjection } from "./turnProjection.ts";

export const makeBackgroundTasks = ({
  idAllocator,
  fileSystem,
  paths,
  driver,
  input,
  getConnection,
  getClient,
  threads,
  lock,
  emit,
  ownerOf,
  sessionsOf,
  requestTurn,
  shellInfo,
  shells,
  wakeLaunchingShell,
  hasBackground,
  emitTool,
  syncRosterAncestors,
}: {
  readonly idAllocator: IdAllocator.IdAllocatorV2["Service"];
  readonly fileSystem: FileSystem.FileSystem;
  readonly paths: Path.Path;
  readonly driver: typeof OPENCODE_PROVIDER;
  readonly input: Parameters<ProviderAdapter.ProviderAdapterV2["Service"]["openSession"]>[0];
  readonly getConnection: () => OpenCode2Server.OpenCode2Connection;
  readonly getClient: () => OpenCode2Server.OpenCode2Connection["client"];
  readonly threads: Map<string, ThreadState>;
  readonly lock: Semaphore.Semaphore;
  readonly emit: (event: ProviderAdapter.ProviderAdapterV2Event) => Effect.Effect<void>;
  readonly ownerOf: (sessionId: string) => ThreadState | undefined;
  readonly sessionsOf: ReturnType<typeof makeSessionRoster>["sessionsOf"];
  readonly requestTurn: ReturnType<typeof makeSessionRoster>["requestTurn"];
  readonly shellInfo: Map<string, Shell.Info>;
  readonly shells: Map<string, ShellTask>;
  readonly wakeLaunchingShell: ReturnType<typeof makeSessionRoster>["wakeLaunchingShell"];
  readonly hasBackground: ReturnType<typeof makeSessionRoster>["hasBackground"];
  readonly emitTool: ReturnType<typeof makeTurnProjection>["emitTool"];
  readonly syncRosterAncestors: ReturnType<typeof makeSessionRoster>["syncRosterAncestors"];
}) => {
  const fetchShellOutput = Effect.fn("OpenCode2Adapter.fetchShellOutput")(function* (
    id: string,
    snapshot: { directory: string; cursor: number; output: string },
    settled = false,
  ) {
    let { cursor, output } = snapshot;
    // Bound each read and retained UI text; the native byte cursor must never use JS string lengths.
    for (let page = 0; page < (settled ? 5 : 4); page++) {
      const { data } = yield* getClient().shell.output({
        id: Shell.ID.make(id),
        location: { directory: snapshot.directory },
        cursor,
        limit: 65536,
      });
      output = (output + data.output).slice(-262144);
      const previous = cursor;
      cursor = data.cursor;
      if (data.cursor >= data.size || data.cursor <= previous) break;
      if (settled && data.size - data.cursor > 262144) {
        cursor = data.size - 262144;
        output = "";
      }
    }
    return { cursor, output };
  }, Effect.timeout(INVENTORY_TIMEOUT));

  const readShellOutput = Effect.fn("OpenCode2Adapter.readShellOutput")(function* (
    id: string,
    settled = false,
  ) {
    const shell = shells.get(id);
    if (shell === undefined) return;
    const output = yield* fetchShellOutput(
      id,
      {
        directory: shell.state.directory,
        cursor: shell.cursor,
        output: shell.output,
      },
      settled,
    );
    Object.assign(shell, output);
  });

  const emitShell = Effect.fnUntraced(function* (
    id: string,
    status: "running" | "completed" | "failed" | "interrupted",
    exit?: number,
  ) {
    const shell = shells.get(id);
    if (shell === undefined) return;
    if (shell.turn === undefined || shell.toolId === undefined || shell.tool === undefined) {
      const updatedAt = yield* DateTime.now;
      yield* emit({
        type: "turn_item.updated",
        driver,
        sessionScoped: true,
        turnItem: {
          id: idAllocator.derive.turnItemFromProviderItem({ driver, nativeItemId: id }),
          threadId: shell.state.providerThread.appThreadId ?? input.threadId,
          runId: shell.recoveredRunId ?? null,
          nodeId: null,
          providerThreadId: shell.state.providerThread.id,
          providerTurnId: null,
          nativeItemRef: ref(id),
          parentItemId: null,
          ordinal: 0,
          status,
          title: null,
          startedAt: shell.startedAt ?? updatedAt,
          completedAt: status === "running" ? null : updatedAt,
          updatedAt,
          type: "command_execution",
          input: shell.command,
          output: shell.output,
          ...(exit === undefined ? {} : { exitCode: exit }),
        },
      });
      shell.published = true;
      return;
    }
    shell.turn.tools.set(shell.toolId, shell.tool);
    yield* emitTool(shell.state, shell.turn, shell.toolId, status, {
      output: shell.output,
      nativeTaskId: id,
      metadata: { shellID: id, exit },
    });
    shell.turn.tools.delete(shell.toolId);
    shell.published = true;
  });

  const stopShell = Effect.fn("OpenCode2Adapter.stopShell")(function* (id: string) {
    const shell = shells.get(id);
    if (shell === undefined || !shell.running) return;
    yield* readShellOutput(id, true).pipe(Effect.ignore({ log: true }));
    shell.stopping = true;
    yield* getClient()
      .shell.remove({
        id: Shell.ID.make(id),
        location: { directory: shell.state.directory },
      })
      .pipe(
        Effect.timeout(INVENTORY_TIMEOUT),
        Effect.onError(() =>
          Effect.sync(() => {
            shell.stopping = false;
          }),
        ),
      );
    shell.stopping = false;
    shell.running = false;
    shell.state.stoppedChildren.add(id);
    yield* emitShell(id, "interrupted");
    shells.delete(id);
    shellInfo.delete(id);
    yield* syncRosterAncestors(shell.state);
  });

  const recoverShells = Effect.fn("OpenCode2Adapter.recoverShells")(
    function* (state: ThreadState) {
      const connection = getConnection();
      if (compareSemverVersions(connection.version, "2.2.1") < 0) return;
      const jobs =
        compareSemverVersions(connection.version, "2.2.6") >= 0 &&
        connection.shellJobs !== undefined
          ? yield* connection.shellJobs(state.sessionId).pipe(Effect.option)
          : undefined;
      const data =
        jobs?._tag === "Some"
          ? jobs.value.data.map((job) => ({
              id: Shell.ID.make(job.shellID),
              command: job.command,
              metadata: { sessionID: job.sessionID },
            }))
          : (yield* getClient().shell.list({ location: { directory: state.directory } })).data;
      for (const info of data) {
        const sessionId = stringField(info.metadata, "sessionID");
        const owner =
          sessionId === undefined
            ? undefined
            : (threads.get(sessionId) ??
              ownerOf(sessionId) ??
              (jobs?._tag === "Some" ? state : undefined));
        if (owner === undefined || !sessionsOf(state).includes(owner)) continue;
        if (!shells.has(info.id)) {
          if (state.active === undefined && !hasBackground(state)) {
            state.sessionScopedBackground = true;
            delete state.publishedBackgroundWork;
          }
          const target = requestTurn(owner.sessionId);
          shells.set(info.id, {
            state: owner,
            ...(target === undefined
              ? {
                  recoveredRunId:
                    owner.providerThread.lastRunOrdinal === null
                      ? null
                      : idAllocator.derive.run({
                          threadId: owner.providerThread.appThreadId ?? input.threadId,
                          ordinal: owner.providerThread.lastRunOrdinal,
                        }),
                }
              : {
                  turn: target.turn,
                  toolId: info.id,
                  tool: { name: "shell", input: { command: info.command } },
                }),
            command: info.command,
            awaited:
              state.providerThread.pendingBackgroundTasks?.some(
                (task) => task.taskId === info.id && task.awaited === true,
              ) === true || wakeLaunchingShell(state, info.id)?.awaited.has(info.id) === true,
            running: true,
            output: "",
            cursor: 0,
          });
        }
      }
      for (const [id, shell] of shells) {
        if (!shell.running || !sessionsOf(state).includes(shell.state)) continue;
        yield* Effect.gen(function* () {
          const found = yield* getClient()
            .shell.get({ id: Shell.ID.make(id), location: { directory: shell.state.directory } })
            .pipe(
              Effect.timeout(INVENTORY_TIMEOUT),
              Effect.catchTags({ ShellNotFoundError: () => Effect.undefined }),
            );
          if (found === undefined) {
            shell.running = false;
            yield* emitShell(id, "interrupted");
            shells.delete(id);
            return;
          }
          const info = found.data;
          shell.startedAt = DateTime.makeUnsafe(info.time.started);
          yield* readShellOutput(id, info.status !== "running").pipe(Effect.ignore({ log: true }));
          shell.running = info.status === "running";
          yield* emitShell(
            id,
            shell.running
              ? "running"
              : info.status === "killed"
                ? "interrupted"
                : info.exit === 0
                  ? "completed"
                  : "failed",
            info.exit,
          );
          if (!shell.running) shells.delete(id);
        }).pipe(
          Effect.catch((cause) =>
            Effect.logWarning("Could not recover an OpenCode shell.", cause).pipe(
              Effect.andThen(emitShell(id, "running")),
            ),
          ),
        );
      }
    },
    (effect, state) =>
      lock.withPermit(
        effect.pipe(
          Effect.timeout(INVENTORY_TIMEOUT),
          Effect.ensuring(
            Effect.gen(function* () {
              for (const [id, shell] of shells) {
                if (
                  shell.running &&
                  shell.published !== true &&
                  sessionsOf(state).includes(shell.state)
                )
                  yield* emitShell(id, "running");
              }
              yield* syncRosterAncestors(state);
            }),
          ),
        ),
      ),
  );

  const imageReport = Effect.fn("OpenCode2Adapter.imageReport")(function* (
    state: ThreadState,
    payload: {
      readonly text: string;
      readonly metadata?: Readonly<Record<string, unknown>> | undefined;
    },
  ) {
    const jobID = stringField(payload.metadata, "jobID");
    const job = jobID === undefined ? undefined : state.imageJobs.get(jobID);
    const outcome = stringField(payload.metadata, "state");
    if (
      job === undefined ||
      (outcome !== "completed" && outcome !== "error" && outcome !== "cancelled")
    )
      return;
    // Native job inventory exposes the stem, while a completion notice names the saved file.
    const saved = /Saved image: (.+) \([^\n]+\)\./.exec(payload.text)?.[1];
    const previewPath = saved !== undefined && saved.startsWith(job.path + ".") ? saved : undefined;
    if (
      job.status !== "running" &&
      !(
        job.status === "completed" &&
        outcome === "completed" &&
        !job.previewed &&
        previewPath !== undefined
      )
    )
      return;
    const files: Array<{ uri: string; mime: string }> = [];
    yield* Effect.gen(function* () {
      if (outcome !== "completed" || previewPath === undefined) return;
      const image = yield* (
        getConnection().external
          ? getConnection().readImage(previewPath, state.directory)
          : Effect.gen(function* () {
              const mime = OpenCode2Client.imagePreviewMime(paths.extname(previewPath));
              const info = yield* fileSystem.stat(previewPath);
              if (mime === undefined || info.size > PROVIDER_SEND_TURN_MAX_IMAGE_BYTES)
                return yield* new OpenCode2Client.OpenCode2ImageError({
                  cause: "Unsupported image preview",
                });
              const bytes = yield* fileSystem.readFile(previewPath);
              if (bytes.byteLength > PROVIDER_SEND_TURN_MAX_IMAGE_BYTES)
                return yield* new OpenCode2Client.OpenCode2ImageError({
                  cause: "Image exceeds preview limit",
                });
              return {
                uri: `data:${mime};base64,${Buffer.from(bytes).toString("base64")}`,
                mime,
              };
            })
      ).pipe(Effect.timeout(INVENTORY_TIMEOUT), Effect.option);
      if (Option.isSome(image)) files.push(image.value);
    }).pipe(
      Effect.ensuring(
        Effect.gen(function* () {
          // A known outcome must still settle its tool if preview I/O is interrupted.
          job.status = outcome;
          job.previewed ||= files.length > 0;
          job.turn.tools.set(job.toolId, job.tool);
          yield* emitTool(
            state,
            job.turn,
            job.toolId,
            outcome === "completed" ? "completed" : outcome === "error" ? "failed" : "interrupted",
            { output: payload.text, metadata: undefined, files },
          );
          job.turn.tools.delete(job.toolId);
          yield* syncRosterAncestors(state);
        }),
      ),
    );
  });

  return { fetchShellOutput, readShellOutput, emitShell, stopShell, recoverShells, imageReport };
};
