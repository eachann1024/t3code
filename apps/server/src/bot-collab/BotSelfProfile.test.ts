// @effect-diagnostics nodeBuiltinImport:off - Tests spin up a local HTTP server to exercise URL avatar downloads.
import * as NodeHttp from "node:http";
import * as NodeZlib from "node:zlib";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import { McpSchema, McpServer } from "effect/ai";

import * as ServerConfig from "../config.ts";
import * as McpHttpServer from "../mcp/McpHttpServer.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import { liveThreadShell } from "../mcp/McpToolAccess.testkit.ts";
import * as McpToolExposure from "../mcp/McpToolExposure.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { runMigrations } from "../persistence/Migrations.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as TaskFolders from "../workspace/TaskFolders.ts";
import * as BotAvatarImage from "./BotAvatarImage.ts";
import * as BotCollabMcp from "./BotCollabMcp.ts";
import * as BotCollabService from "./BotCollabService.ts";
import * as BotCollabStore from "./BotCollabStore.ts";
import { BOT_DESCRIPTION_MAX_LENGTH, BOT_NAME_MAX_LENGTH } from "./types.ts";

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (const b of bytes) {
    c ^= b;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makeChunk(type: string, data: Uint8Array): Buffer {
  const out = Buffer.allocUnsafe(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, "ascii");
  Buffer.from(data.buffer, data.byteOffset, data.byteLength).copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
  return out;
}

function makeCircleAvatarPng(size = 256): Buffer {
  const ihdr = Buffer.allocUnsafe(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  const stride = size * 4;
  const raw = Buffer.allocUnsafe(size * (1 + stride));
  const c = (size - 1) / 2;
  const r = size * 0.44;
  for (let y = 0; y < size; y += 1) {
    const row = y * (1 + stride);
    raw[row] = 0;
    for (let x = 0; x < size; x += 1) {
      const px = row + 1 + x * 4;
      raw[px] = 240;
      raw[px + 1] = 244;
      raw[px + 2] = 250;
      raw[px + 3] = Math.hypot(x - c, y - c) <= r ? 255 : 0;
    }
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    makeChunk("IHDR", ihdr),
    makeChunk("IDAT", NodeZlib.deflateSync(raw)),
    makeChunk("IEND", Buffer.alloc(0)),
  ]);
}

function acquireAvatarHttpServer(pngBytes: Buffer) {
  return Effect.acquireRelease(
    Effect.tryPromise({
      try: async () => {
        const server = NodeHttp.createServer((req, res) => {
          if (req.url === "/owl.png") {
            res.writeHead(200, { "content-type": "image/png" });
            res.end(pngBytes);
            return;
          }
          res.writeHead(404);
          res.end("not found");
        });
        await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
        const address = server.address();
        if (!address || typeof address === "string") {
          server.close();
          throw new Error("Expected numeric port");
        }
        return { server, baseUrl: `http://127.0.0.1:${address.port}` };
      },
      catch: (cause) => cause as never,
    }),
    ({ server }) =>
      Effect.promise(() => new Promise<void>((resolve) => server.close(() => resolve()))),
  );
}

const dispatchedCommands: Array<unknown> = [];
const downloadResolvers = new Map<string, (resolve: (value: string) => void) => void>();

function makeTestLayer(serviceOptions?: BotCollabService.BotCollabServiceTestOptions) {
  dispatchedCommands.length = 0;
  const subagentThread = ThreadId.make("thread-subagent-of-bot1");
  const bot1Home = ThreadId.make("thread-bot-1");
  const db = NodeSqliteClient.layer({ filename: ":memory:" });
  const baseDeps = Layer.mergeAll(
    db,
    ServerConfig.layerTest(process.cwd(), { prefix: "t3-bot-self-profile-test-" }),
    Layer.mock(ProjectService.ProjectService)({
      getShell: () => Effect.succeedNone,
      listShells: () => Effect.succeed([]),
    }),
    Layer.mock(ProviderRegistry.ProviderRegistry)({
      getProviders: Effect.succeed([]),
    }),
    Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
      list: () => Effect.succeed([]),
    }),
    Layer.mock(ThreadManagementService.ThreadManagementService)({
      getThreadShell: (id: ThreadId) => {
        const base = liveThreadShell(id);
        return Effect.succeed(
          id === subagentThread
            ? {
                ...base,
                lineage: {
                  ...base.lineage,
                  relationshipToParent: "subagent",
                  parentThreadId: bot1Home,
                },
              }
            : base,
        );
      },
      listActiveShellIndex: () => Effect.succeed([]),
      getThreadRecords: ((id: ThreadId) =>
        Effect.succeed({
          thread: liveThreadShell(id),
          runs: [],
          messages: [],
          turnItems: [],
          providerTurns: [],
        })) as never,
      dispatch: ((cmd: unknown) =>
        Effect.sync(() => {
          dispatchedCommands.push(cmd);
        }).pipe(Effect.as({ sequence: dispatchedCommands.length }))) as never,
    }),
    Layer.mock(ThreadLaunchService.ThreadLaunchService)({
      launch: ((launchInput: { readonly title?: string }) =>
        Effect.succeed({
          threadId: ThreadId.make(`thread-reset-${dispatchedCommands.length}`),
          title: launchInput.title ?? "Bot",
        })) as never,
    }),
    Layer.mock(GitVcsDriver.GitVcsDriver)({}),
    Layer.mock(TaskFolders.TaskFolders)({}),
    Layer.mock(EventSink.EventSinkV2)({
      latestSequence: () => Effect.succeed(0),
      stream: () => Stream.empty,
    }),
    Layer.mock(ScheduledTaskService.ScheduledTaskService)({
      list: () => Effect.succeed({ tasks: [] }),
      upsert: ((input: unknown) => Effect.succeed({ task: input })) as never,
      delete: ((input: { id: string }) => Effect.succeed({ id: input.id })) as never,
      registerPromptResolver: () => Effect.void,
      registerBotEventRouter: () => Effect.void,
      registerGateModelResolver: () => Effect.void,
    }),
  ).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));

  const botServiceLayer = BotCollabService.layerForTest(
    serviceOptions ?? {
      downloadAvatarImage: (url, opts) =>
        BotAvatarImage.downloadAndShrinkAvatarImage(url, {
          ...opts,
          allowPrivateNetwork: true,
        }),
    },
  ).pipe(Layer.provideMerge(baseDeps));
  const mcpServerLayer = McpHttpServer.toolkitRegistration(
    BotCollabMcp.BotCollabToolkit,
    BotCollabMcp.handlersLayer,
  ).pipe(
    Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
    Layer.provideMerge(botServiceLayer),
  );
  return mcpServerLayer;
}

const callerScope = (threadId: ThreadId): McpInvocationContext.McpInvocationScope => ({
  environmentId: "env_test" as never,
  requestNamespace: "ns-test",
  thread: {
    threadId,
    providerSessionId: "sess-test",
    providerInstanceId: ProviderInstanceId.make("codex"),
  },
  client: undefined,
  capabilities: new Set(),
  issuedAt: 1,
});

const testMcpClient = McpSchema.McpServerClient.of({
  clientId: 1,
  clientCapabilities: {},
  clientInfo: { name: "bot-self-profile-test", version: "1.0.0" },
  protocolVersion: "2025-06-18",
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "bot-self-profile-test", version: "1.0.0" },
  },
  getClient: Effect.die("unused"),
});

const decodeToolResult = (raw: unknown) => {
  const result = raw as {
    structuredContent?: unknown;
    isError?: boolean;
    content?: ReadonlyArray<{ type?: string; text?: string }>;
  };
  let payload = result.structuredContent;
  if (payload === undefined && Array.isArray(result.content)) {
    const text = result.content
      .map((part) => (part.type === "text" ? (part.text ?? "") : ""))
      .join("");
    if (text.trim().length > 0) {
      payload = JSON.parse(text) as unknown;
    }
  }
  return {
    ...result,
    payload,
  };
};

it.effect(
  "bot_profile updates only the calling Bot from an avatar URL, rejects non-home callers and foreign arguments",
  () =>
    Effect.gen(function* () {
      yield* runMigrations();
      const store = yield* BotCollabStore.BotCollabStore;
      const service = yield* BotCollabService.BotCollabService;
      const mcp = yield* McpServer.McpServer;

      const bot1Home = ThreadId.make("thread-bot-1");
      const bot2Home = ThreadId.make("thread-bot-2");
      const workerThread = ThreadId.make("thread-worker-1");
      const subagentThread = ThreadId.make("thread-subagent-of-bot1");
      const plainThread = ThreadId.make("thread-plain-user");

      const baseBot = (id: string, name: string, homeThreadId: ThreadId) => ({
        id,
        name,
        avatar: { color: "indigo" as const },
        description: `${name} description`,
        instructions: "",
        projectId: "proj_1",
        homeThreadId,
        homeDir: "",
        tidy: {
          on: false,
          timeOfDay: "03:00",
          days: [0, 1, 2, 3, 4, 5, 6],
          modelSelection: null,
          taskId: null,
        },
        patrol: {
          on: false,
          mode: "interval" as const,
          intervalHours: 4,
          from: "08:00",
          to: "20:00",
          times: ["09:00", "13:30", "18:00"],
          days: [0, 1, 2, 3, 4, 5, 6],
          focus: "",
          taskId: null,
          lastPatrolAt: null,
          lastPatrolLookedAt: null,
          lastPatrolFound: null,
          lastPatrolSummary: null,
          parked: false,
        },
        workerModelSelection: null,
        staleAfterDays: 5 as const,
        nextItemNumber: 1,
        paused: false,
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
        deletedAt: null,
      });

      yield* store.insertBot(baseBot("bot_1", "专业团队", bot1Home));
      yield* store.insertBot(baseBot("bot_2", "其他团队", bot2Home));

      // Register a worker thread under bot_1 to verify workers cannot edit their Bot's profile.
      yield* store.createDispatchBatch({
        createRun: {
          id: "run_1",
          projectId: "proj_1",
          coordinatorThreadId: bot1Home,
          objective: "test",
          status: "active",
          createdAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-01-01T00:00:00.000Z",
        },
        gates: [],
        tasks: [
          {
            id: "task_1",
            runId: "run_1",
            title: "worker",
            spec: "work",
            dependsOn: [],
            gateId: null,
            target: null,
            runtimeMode: null,
            interactionMode: null,
            linkOrigin: null,
            status: "running",
            dispatchId: "disp_1",
            workerThreadId: workerThread,
            providerInstanceId: "codex",
            model: "gpt-5",
            worktreePath: null,
            branch: null,
            worktreeCleanedAt: null,
            resultStatus: null,
            summary: null,
            result: null,
            changedFiles: [],
            workerDoneSubmittedAt: null,
            errorMessage: null,
            lastActivityAt: null,
            stuckNotifiedAt: null,
            repoPath: null,
            targetBranch: null,
            scope: [],
            mergeState: null,
            mergeNote: null,
            mergeAttempts: 0,
            queue: null,
            createdAt: "2026-01-01T00:00:00.000Z",
            updatedAt: "2026-01-01T00:00:00.000Z",
          },
        ],
        now: "2026-01-01T00:00:00.000Z",
      });

      const snapBefore = yield* service.getSnapshot();
      const beforeJsonBytes = Buffer.byteLength(JSON.stringify(snapBefore), "utf8");

      const pngBytes = makeCircleAvatarPng(256);
      const { callRes, foreignArgExit } = yield* Effect.scoped(
        Effect.gen(function* () {
          const { baseUrl } = yield* acquireAvatarHttpServer(pngBytes);
          const ok = yield* mcp
            .callTool({
              name: "bot_profile",
              arguments: {
                avatarUrl: `${baseUrl}/owl.png`,
                avatarColor: "emerald",
                name: "雪鸮团队",
                description: "雪鸮守护者",
              },
            })
            .pipe(
              Effect.provideService(
                McpInvocationContext.McpInvocationContext,
                callerScope(bot1Home),
              ),
              Effect.provideService(McpSchema.McpServerClient, testMcpClient),
            );

          // Foreign parameter `botId` must be rejected by advertised schema validation.
          const foreign = yield* Effect.exit(
            mcp
              .callTool({
                name: "bot_profile",
                arguments: {
                  botId: "bot_2",
                  name: "Hacked",
                },
              })
              .pipe(
                Effect.provideService(
                  McpInvocationContext.McpInvocationContext,
                  callerScope(bot1Home),
                ),
                Effect.provideService(McpSchema.McpServerClient, testMcpClient),
              ),
          );

          return { callRes: ok, foreignArgExit: foreign };
        }),
      );

      const parsedOk = decodeToolResult(callRes);
      assert.isFalse(Boolean(parsedOk.isError), JSON.stringify(parsedOk));
      assert.deepEqual(parsedOk.structuredContent, {
        botId: "bot_1",
        name: "雪鸮团队",
        description: "雪鸮守护者",
        avatarColor: "emerald",
        hasCustomAvatarImage: true,
      });

      // Unknown parameter `botId` failed schema validation rather than mutating bot_2 or silently proceeding.
      assert.equal(foreignArgExit._tag, "Failure");

      const snapAfter = yield* service.getSnapshot();
      const updatedBot1 = snapAfter.bots.find((b) => b.id === "bot_1")!;
      const untouchedBot2 = snapAfter.bots.find((b) => b.id === "bot_2")!;

      assert.equal(updatedBot1.name, "雪鸮团队");
      assert.equal(updatedBot1.description, "雪鸮守护者");
      assert.equal(updatedBot1.avatar.color, "emerald");
      assert.isTrue(updatedBot1.avatar.image?.startsWith("data:image/png;base64,") ?? false);
      assert.isBelow(updatedBot1.avatar.image!.length, 96_000);

      // Other bot remains completely unchanged.
      assert.equal(untouchedBot2.name, "其他团队");
      assert.equal(untouchedBot2.avatar.color, "indigo");
      assert.isUndefined(untouchedBot2.avatar.image);

      // Snapshot size delta is purely the avatar image payload + updated string fields.
      // The rename status row is expected growth; exclude it from the avatar-size check.
      const afterJsonBytes = Buffer.byteLength(
        JSON.stringify({
          ...snapAfter,
          timelineRecords: snapAfter.timelineRecords.filter((r) => r.kind !== "renamed"),
        }),
        "utf8",
      );
      assert.isTrue(
        snapAfter.timelineRecords.some(
          (r) =>
            r.kind === "renamed" && r.detail === "专业团队" && r.secondaryDetail === "雪鸮团队",
        ),
      );
      const imageFieldBytes = Buffer.byteLength(updatedBot1.avatar.image!, "utf8");
      assert.isBelow(Math.abs(afterJsonBytes - beforeJsonBytes - imageFieldBytes), 128);

      // Home thread metadata rename command was dispatched for bot_1.
      assert.isTrue(
        dispatchedCommands.some(
          (cmd) =>
            typeof cmd === "object" &&
            cmd !== null &&
            (cmd as { type?: string }).type === "thread.metadata.update" &&
            (cmd as { title?: string }).title === "雪鸮团队",
        ),
      );

      // Worker, subagent, and plain user threads are all denied.
      for (const unauthorizedThread of [workerThread, subagentThread, plainThread]) {
        const res = yield* mcp
          .callTool({
            name: "bot_profile",
            arguments: { name: "Unauthorized" },
          })
          .pipe(
            Effect.provideService(
              McpInvocationContext.McpInvocationContext,
              callerScope(unauthorizedThread),
            ),
            Effect.provideService(McpSchema.McpServerClient, testMcpClient),
          );
        const decoded = decodeToolResult(res);
        assert.isTrue(Boolean(decoded.isError), JSON.stringify(decoded));
        assert.deepEqual(decoded.payload, {
          _tag: "OrchestratorMcpFailure",
          code: "capability_denied",
          message: "Only a Bot conversation may update its own profile.",
        });
      }

      // Clearing avatar image removes `image` while preserving color.
      const cleared = yield* service.updateSelfProfile({
        callerThreadId: bot1Home,
        clearAvatarImage: true,
      });
      assert.equal(cleared.hasCustomAvatarImage, false);
      assert.equal(cleared.avatarColor, "emerald");
      const afterClear = yield* store.getBot("bot_1");
      assert.isUndefined(afterClear?.avatar.image);
      assert.equal(afterClear?.avatar.color, "emerald");

      // Tool search discovers bot_profile via "avatar" and "profile".
      const exposure = McpToolExposure.make(
        () =>
          mcp.tools.map(({ tool }) => ({
            name: tool.name,
            description: tool.description ?? "",
            inputSchema: tool.inputSchema,
          })),
        () => Effect.void,
      );
      const hits = yield* exposure.search("sess-test", "change bot avatar profile", {
        mode: "deferred-proxy",
      });
      assert.isTrue(hits.some((tool) => tool.name === "bot_profile"));

      // Name and description length caps apply to both bot_profile and updateBot.
      const overlongName = "N".repeat(BOT_NAME_MAX_LENGTH + 1);
      const overlongDesc = "D".repeat(BOT_DESCRIPTION_MAX_LENGTH + 1);
      const nameCapExit = yield* Effect.exit(
        service.updateSelfProfile({ callerThreadId: bot1Home, name: overlongName }),
      );
      assert.equal(nameCapExit._tag, "Failure");
      const descCapExit = yield* Effect.exit(
        service.updateBot({ botId: "bot_1", description: overlongDesc }),
      );
      assert.equal(descCapExit._tag, "Failure");
    }).pipe(Effect.provide(makeTestLayer())),
);

it.effect(
  "updateSelfProfile rejects stale writes after home chat reset and preserves concurrent manual color edits",
  () =>
    Effect.gen(function* () {
      yield* runMigrations();
      const store = yield* BotCollabStore.BotCollabStore;
      const service = yield* BotCollabService.BotCollabService;
      const homeA = ThreadId.make("thread-race-a");
      const homeB = ThreadId.make("thread-race-b");

      const makeBot = (id: string, name: string, homeThreadId: ThreadId) => ({
        id,
        name,
        avatar: { color: "indigo" as const },
        description: "Initial desc",
        instructions: "",
        projectId: "proj_1",
        homeThreadId,
        homeDir: "",
        tidy: {
          on: false,
          timeOfDay: "03:00",
          days: [0, 1, 2, 3, 4, 5, 6],
          modelSelection: null,
          taskId: null,
        },
        patrol: {
          on: false,
          mode: "interval" as const,
          intervalHours: 4,
          from: "08:00",
          to: "20:00",
          times: ["09:00", "13:30", "18:00"],
          days: [0, 1, 2, 3, 4, 5, 6],
          focus: "",
          taskId: null,
          lastPatrolAt: null,
          lastPatrolLookedAt: null,
          lastPatrolFound: null,
          lastPatrolSummary: null,
          parked: false,
        },
        workerModelSelection: null,
        staleAfterDays: 5 as const,
        nextItemNumber: 1,
        paused: false,
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
        deletedAt: null,
      });

      yield* store.insertBot(makeBot("bot_a", "Alpha", homeA));
      yield* store.insertBot(makeBot("bot_b", "Beta", homeB));

      let resolveDownloadA!: (value: string) => void;
      let resolveDownloadB!: (value: string) => void;
      downloadResolvers.set("https://example.com/a.png", (r) => {
        resolveDownloadA = r;
      });
      downloadResolvers.set("https://example.com/b.png", (r) => {
        resolveDownloadB = r;
      });

      // 1. Race against home chat reset: old thread's in-flight update must be rejected.
      const pendingA = yield* Effect.forkChild(
        Effect.exit(
          service.updateSelfProfile({
            callerThreadId: homeA,
            name: "Stale Name",
            avatarUrl: "https://example.com/a.png",
          }),
        ),
      );
      yield* Effect.yieldNow;
      yield* store.updateBot({
        botId: "bot_a",
        homeThreadId: ThreadId.make("thread_home_a_new"),
        updatedAt: "2026-10-01T00:01:00.000Z",
      });
      resolveDownloadA("data:image/png;base64,AAAA");
      const exitA = yield* Fiber.join(pendingA);
      assert.equal(exitA._tag, "Failure");
      const afterReset = yield* store.getBot("bot_a");
      assert.equal(afterReset?.name, "Alpha");
      assert.isUndefined(afterReset?.avatar.image);

      // 2. Race against manual avatar color edit: downloaded image must keep the newer color.
      const pendingB = yield* Effect.forkChild(
        service.updateSelfProfile({
          callerThreadId: homeB,
          avatarUrl: "https://example.com/b.png",
        }),
      );
      yield* Effect.yieldNow;
      yield* service.updateBot({ botId: "bot_b", avatar: { color: "rose" } });
      resolveDownloadB("data:image/png;base64,BBBB");
      const resB = yield* Fiber.await(pendingB);
      assert.equal(resB._tag, "Success");
      const afterColorRace = yield* store.getBot("bot_b");
      assert.equal(afterColorRace?.avatar.color, "rose");
      assert.equal(afterColorRace?.avatar.image, "data:image/png;base64,BBBB");
    }).pipe(
      Effect.provide(
        makeTestLayer({
          downloadAvatarImage: (url) =>
            new Promise<string>((resolve) => {
              const register = downloadResolvers.get(url);
              if (!register) throw new Error(`Unexpected URL ${url}`);
              register(resolve);
            }),
        }),
      ),
    ),
);
