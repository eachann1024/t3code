import * as NodeURL from "node:url";
import { Session } from "@opencode/client/effect";
import { Mcp } from "@opencode/schema/mcp";
import {
  type ChatAttachment,
  type OrchestrationV2ProviderThread,
  type ModelSelection,
  mcpServerVariableRecord,
  type ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import * as Schedule from "effect/Schedule";
import type * as Semaphore from "effect/Semaphore";
import type * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import type * as OpenCode2Server from "../OpenCode2Server.ts";
import type * as McpProviderSession from "@t3tools/provider-core/server/mcpSession";
import type * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import { buildRuntimeInstructions } from "@t3tools/provider-core/server/runtimeInstructions";
import { t3OrchestrationSystemPrompt } from "@t3tools/provider-core/server/orchestrationInstructions";
import { compareSemverVersions } from "@t3tools/shared/semver";
import { modelSelectionsEqual } from "@t3tools/shared/model";
import { causeErrorTag } from "@t3tools/shared/observability";
import {
  isProviderNativeImageAttachment,
  providerMessageTextWithAttachmentPaths,
} from "@t3tools/provider-core/server/attachmentPrompt";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { type ThreadState, type Rule, type RulesPolicy, type ModelRef } from "./sessionTypes.ts";
import { sessionRules, sameRules, agentPaths } from "./sessionPolicy.ts";
import {
  type NativeGoal,
  decodeGoal,
  INSTRUCTIONS_KEY,
  INVENTORY_TIMEOUT,
  MCP_TOOL_RELOAD_SETTLE,
} from "./protocol.ts";
import { type makeSessionRoster } from "./sessionRoster.ts";

export const makeSessionConfig = ({
  instanceId,
  host,
  mcpSessions,
  fileSystem,
  mcpServerNameFor,
  userMcpPrefixFor,
  getConnection,
  supportsNativeGoals,
  getClient,
  contextWindows,
  modelVariants,
  directoryOf,
  threads,
  lock,
  newThreadState,
  rootOf,
  emitProviderThread,
}: {
  readonly instanceId: ProviderInstanceId;
  readonly host: ProviderHost.ProviderHost["Service"];
  readonly mcpSessions: McpProviderSessions.McpProviderSessions["Service"];
  readonly fileSystem: FileSystem.FileSystem;
  readonly mcpServerNameFor: (threadId: string) => Effect.Effect<string>;
  readonly userMcpPrefixFor: (threadId: string) => Effect.Effect<string>;
  readonly getConnection: () => OpenCode2Server.OpenCode2Connection;
  readonly supportsNativeGoals: () => boolean;
  readonly getClient: () => OpenCode2Server.OpenCode2Connection["client"];
  readonly contextWindows: Map<string, Map<string, number>>;
  readonly modelVariants: Map<string, Map<string, ReadonlySet<string>>>;
  readonly directoryOf: (cwd: string | null | undefined) => string;
  readonly threads: Map<string, ThreadState>;
  readonly lock: Semaphore.Semaphore;
  readonly newThreadState: (
    sessionId: string,
    providerThread: OrchestrationV2ProviderThread,
    directory: string,
    subagent: ThreadState["subagent"],
  ) => ThreadState;
  readonly rootOf: ReturnType<typeof makeSessionRoster>["rootOf"];
  readonly emitProviderThread: ReturnType<typeof makeSessionRoster>["emitProviderThread"];
}) => {
  const goalHoldsTurn = (state: ThreadState) =>
    supportsNativeGoals() &&
    (state.goalRefreshing || (state.goalFresh && state.providerThread.goal?.status === "active"));

  // Goal changes share the event stream, so do not create a span per notification.
  const updateGoal = Effect.fnUntraced(function* (
    state: ThreadState,
    goal: typeof NativeGoal.Type,
  ) {
    state.goalRevision += 1;
    state.goalFresh = true;
    state.goalRefreshing = false;
    state.providerThread = {
      ...state.providerThread,
      goal:
        goal === null
          ? null
          : {
              objective: goal.objective,
              status: goal.status,
              checks: goal.rounds,
              ...(goal.reason === undefined ? {} : { lastCheck: goal.reason }),
            },
      updatedAt: yield* DateTime.now,
    };
    yield* emitProviderThread(state);
  });

  const readGoal = Effect.fn("OpenCode2Adapter.readGoal")(function* (state: ThreadState) {
    const revision = state.goalRevision;
    const result = yield* getClient().rpc.call({
      rpcID: "opencode.goal",
      method: "get",
      location: { directory: state.directory },
      input: { sessionID: state.sessionId },
    });
    const goal = yield* decodeGoal(result.output);
    return yield* lock.withPermit(
      Effect.gen(function* () {
        if (state.goalRevision !== revision) return false;
        yield* updateGoal(state, goal);
        return true;
      }),
    );
  });

  const withReportedModel = (
    providerThread: OrchestrationV2ProviderThread,
    model: ModelRef | undefined,
  ): OrchestrationV2ProviderThread => {
    if (model === undefined) return providerThread;
    const modelSelection: ModelSelection = {
      instanceId,
      model: `${model.providerID}/${model.id}`,
      options: model.variant === undefined ? [] : [{ id: "variant", value: model.variant }],
    };
    if (
      providerThread.nativeMetadata?.modelSelection !== undefined &&
      modelSelectionsEqual(providerThread.nativeMetadata.modelSelection, modelSelection)
    )
      return providerThread;
    return {
      ...providerThread,
      nativeMetadata: { ...providerThread.nativeMetadata, modelSelection },
    };
  };

  const readModels = (directory: string) =>
    Effect.suspend(() => {
      const windows = contextWindows.get(directory) ?? new Map<string, number>();
      contextWindows.set(directory, windows);
      const variants = modelVariants.get(directory) ?? new Map<string, ReadonlySet<string>>();
      modelVariants.set(directory, variants);
      return getClient()
        .model.list({ location: { directory } })
        .pipe(
          Effect.timeout("5 seconds"),
          Effect.tap((models) =>
            Effect.sync(() => {
              for (const model of models.data) {
                const slug = `${model.providerID}/${model.id}`;
                windows.set(slug, model.limit.input ?? model.limit.context);
                variants.set(slug, new Set(model.variants.map((variant) => variant.id)));
              }
            }),
          ),
          Effect.ignore({ log: true }),
        );
    });
  const readModelsOnce = (cwd: string | null | undefined) =>
    contextWindows.has(directoryOf(cwd)) ? Effect.void : readModels(directoryOf(cwd));

  const agentRules = new Map<string, ReadonlyMap<string, ReadonlyArray<Rule>>>();
  const pathsFor = Effect.fnUntraced(function* (directory: string, agents: ReadonlyArray<string>) {
    let known = agentRules.get(directory);
    if (known === undefined) {
      // A fresh server lists no agents for its first moments, like its models.
      const listed = yield* getClient()
        .agent.list({ location: { directory } })
        .pipe(
          Effect.repeat({
            until: (list) => list.data.length > 0,
            schedule: Schedule.spaced("250 millis"),
          }),
          Effect.timeout("5 seconds"),
          Effect.tapCause((cause) =>
            Effect.logWarning(
              "Could not list OpenCode agents; their path rules are skipped.",
              cause,
            ).pipe(Effect.annotateLogs({ errorTag: causeErrorTag(cause) })),
          ),
          Effect.option,
        );
      if (listed._tag === "None") return [];
      known = new Map(listed.value.data.map((agent) => [agent.id, agentPaths(agent.permissions)]));
      agentRules.set(directory, known);
    }
    const paths = new Map<string, Rule>();
    for (const agent of agents) {
      for (const entry of known.get(agent) ?? []) {
        paths.set(`${entry.action}\u0000${entry.resource}`, entry);
      }
    }
    return [...paths.values()];
  });

  const rulesFor = Effect.fnUntraced(function* (
    thread: Pick<ThreadState, "directory" | "agent" | "grants">,
    policy: RulesPolicy,
    appThreadId: string | null,
    registered: ReadonlyArray<{ readonly name: string }> = [],
  ) {
    const plan = policy.interactionMode === "plan";
    const paths =
      policy.runtimeMode === "full-access" && !plan
        ? []
        : yield* pathsFor(thread.directory, plan ? [thread.agent, "plan"] : [thread.agent]);
    const tools =
      appThreadId === null
        ? undefined
        : (yield* mcpSessions.read(ThreadId.make(appThreadId)))?.tools;
    const servers = tools?.servers ?? [];
    const prefix =
      appThreadId === null || servers.length === 0
        ? undefined
        : yield* userMcpPrefixFor(appThreadId);
    const mcpServers =
      prefix === undefined ? [] : servers.map((server) => `${prefix}-${server.name}`);
    return sessionRules(
      policy,
      paths,
      policy.runtimeMode === "full-access" ? [] : thread.grants,
      appThreadId === null ? null : yield* mcpServerNameFor(appThreadId),
      {
        mcpServers,
        staleMcpServers: registered
          .map((mcp) => mcp.name)
          .filter((name) => !mcpServers.includes(name)),
        disabledSkills: tools?.disabledSkills ?? [],
      },
    );
  });

  const writeRules = Effect.fnUntraced(function* (state: ThreadState, policy: RulesPolicy) {
    const root = rootOf(state);
    const rules = yield* rulesFor(state, policy, root.providerThread.appThreadId, root.userMcp);
    if (!sameRules(state.rules, rules)) {
      yield* getClient().session.update({
        sessionID: Session.ID.make(state.sessionId),
        permissions: rules,
      });
      state.rules = rules;
    }
    state.policy = policy;
  });

  const writeTitle = Effect.fnUntraced(function* (state: ThreadState, title: string) {
    const next = title.trim();
    // An empty title asks OpenCode to generate one.
    if (next === "" || next === state.title) return;
    yield* getClient().session.update({ sessionID: Session.ID.make(state.sessionId), title: next });
    state.title = next;
  });

  const register = (
    providerThread: OrchestrationV2ProviderThread,
    native: {
      readonly id: string;
      readonly model?: ModelRef | undefined;
      readonly agent?: string | undefined;
      readonly title?: string | undefined;
      readonly permissions?: ReadonlyArray<Rule> | undefined;
    },
    directory: string,
  ) => {
    providerThread = withReportedModel(providerThread, native.model);
    const existing = threads.get(native.id);
    if (existing !== undefined) {
      existing.providerThread = providerThread;
      existing.model = native.model;
      existing.directory = directory;
      existing.agent = native.agent ?? existing.agent;
      existing.title = native.title;
      existing.rules = native.permissions;
      return existing;
    }
    const state = newThreadState(native.id, providerThread, directory, undefined);
    state.model = native.model;
    state.agent = native.agent ?? state.agent;
    state.title = native.title;
    state.rules = native.permissions;
    threads.set(native.id, state);
    return state;
  };

  const promptText = Effect.fnUntraced(function* (
    turnInput: ProviderAdapter.ProviderAdapterV2TurnInput,
  ) {
    return (yield* providerMessageTextWithAttachmentPaths({
      text: turnInput.message.text,
      attachments: turnInput.message.attachments,
      resolveAttachmentPath: host.resolveAttachmentPath,
      resolveExtractedTextPath: host.resolveExtractedTextPath,
    })).trim();
  });

  const promptFiles = Effect.fnUntraced(function* (attachments: ReadonlyArray<ChatAttachment>) {
    const files: Array<{ uri: string; name: string }> = [];
    // An external server may not share T3's attachment directory.
    if (getConnection().external) return files;
    for (const attachment of attachments) {
      if (!isProviderNativeImageAttachment(attachment)) continue;
      const path = host.resolveAttachmentPath(attachment);
      if (path === null) continue;
      // OpenCode rejects the whole prompt if an attached file is missing.
      const exists = yield* fileSystem.exists(path).pipe(Effect.orElseSucceed(() => false));
      if (exists) files.push({ uri: NodeURL.pathToFileURL(path).href, name: attachment.name });
    }
    return files;
  });

  // Gone counts as removed: OpenCode forgets runtime servers when it restarts or evicts a Location.
  const removeMcp = (mcp: { readonly name: string; readonly directory: string }) =>
    Effect.suspend(() =>
      getClient().mcp.remove({ server: mcp.name, location: { directory: mcp.directory } }),
    ).pipe(
      Effect.catchTags({ McpServerNotFoundError: () => Effect.void }),
      Effect.timeout("5 seconds"),
      Effect.as(true),
      Effect.catchCause((cause) =>
        Effect.logWarning("Could not remove an MCP server from OpenCode.", {
          server: mcp.name,
          errorTag: causeErrorTag(cause),
          reasonCount: cause.reasons.length,
        }).pipe(Effect.as(false)),
      ),
    );

  // User servers an unloaded thread failed to remove, retried at shutdown.
  const strandedUserMcp: Array<{ readonly name: string; readonly directory: string }> = [];

  /**
   * Registers the thread's MCP servers every turn, since idle Location
   * eviction drops them, and removes the ones settings no longer give it.
   * Each server is optional: one OpenCode rejects is logged and the turn still runs.
   */
  const prepareUserMcp = Effect.fnUntraced(function* (
    state: ThreadState,
    threadId: ThreadId,
    directory: string,
    mcpSession: McpProviderSession.McpProviderSessionConfig | undefined,
  ) {
    // Unlike T3's own endpoint, the user's servers do not depend on reaching
    // T3, so an external OpenCode server gets them too.
    const servers = mcpSession?.tools?.servers ?? [];
    if (servers.length === 0 && state.userMcp.length === 0) return;
    const prefix = yield* userMcpPrefixFor(threadId);
    const wanted = new Set(servers.map((server) => `${prefix}-${server.name}`));
    // One whose removal fails stays tracked, so the next turn or Stop retries it.
    state.userMcp = yield* Effect.filter(
      state.userMcp,
      (mcp) =>
        mcp.directory === directory && wanted.has(mcp.name)
          ? Effect.succeed(true)
          : removeMcp(mcp).pipe(Effect.map((removed) => !removed)),
      { concurrency: 8 },
    );
    let fresh = false;
    for (const server of servers) {
      const name = `${prefix}-${server.name}`;
      // Tracked before the add, so Stop also removes one an interruption cut short.
      if (!state.userMcp.some((mcp) => mcp.name === name && mcp.directory === directory)) {
        state.userMcp.push({ name, directory });
        fresh = true;
      }
      // Re-adding an unchanged config keeps its existing connection.
      yield* getClient()
        .mcp.add({
          server: name,
          location: { directory },
          config:
            server.transport.type === "stdio"
              ? new Mcp.LocalConfig({
                  type: "local",
                  command: [server.transport.command, ...server.transport.args],
                  environment: mcpServerVariableRecord(server.transport.env),
                })
              : new Mcp.RemoteConfig({
                  type: "remote",
                  url: server.transport.url,
                  headers: mcpServerVariableRecord(server.transport.headers),
                }),
        })
        .pipe(
          Effect.timeout(INVENTORY_TIMEOUT),
          Effect.catchCause((cause) =>
            Effect.logWarning("Could not add an MCP server to OpenCode.", {
              server: server.name,
              errorTag: causeErrorTag(cause),
              reasonCount: cause.reasons.length,
            }),
          ),
        );
    }
    // As for T3's server: before 2.2.6 a new server's tools load 100 ms after it connects.
    if (fresh && compareSemverVersions(getConnection().version, "2.2.6") < 0) {
      yield* Effect.sleep(MCP_TOOL_RELOAD_SETTLE);
    }
  });

  const prepareTurn = Effect.fnUntraced(function* (
    sessionId: string,
    state: ThreadState,
    turnInput: ProviderAdapter.ProviderAdapterV2TurnInput,
  ) {
    const mcpSession = yield* mcpSessions.read(turnInput.threadId);
    const directory = turnInput.runtimePolicy.cwd ?? host.paths.cwd;
    const name = yield* mcpServerNameFor(turnInput.threadId);
    // An external server may not reach T3's MCP endpoint, as with 1.x.
    const wanted =
      mcpSession === undefined || getConnection().external
        ? undefined
        : { name, directory, credential: mcpSession.authorizationHeader };
    if (
      state.mcp !== undefined &&
      (wanted === undefined ||
        state.mcp.directory !== wanted.directory ||
        state.mcp.credential !== wanted.credential)
    ) {
      yield* removeMcp(state.mcp);
      state.mcp = undefined;
    }
    // Idle Location eviction drops runtime MCP servers without clearing T3's cache.
    // Re-adding an unchanged config keeps its existing connection.
    let mcpAvailable = false;
    if (wanted !== undefined) {
      const fresh = state.mcp === undefined;
      mcpAvailable = yield* getClient()
        .mcp.add({
          server: name,
          location: { directory },
          config: new Mcp.RemoteConfig({
            type: "remote",
            url: mcpSession!.endpoint,
            headers: { Authorization: wanted.credential },
            oauth: false,
          }),
        })
        .pipe(
          Effect.timeout(INVENTORY_TIMEOUT),
          Effect.as(true),
          Effect.catchCause((cause) =>
            Effect.logWarning("Could not add T3 Code's MCP server to OpenCode.", cause).pipe(
              Effect.as(false),
            ),
          ),
        );
      if (mcpAvailable) state.mcp = wanted;
      // Before 2.2.6, OpenCode loads a new server's tools 100 ms after it connects, and a prompt sent sooner lacks them.
      if (mcpAvailable && fresh && compareSemverVersions(getConnection().version, "2.2.6") < 0) {
        yield* Effect.sleep(MCP_TOOL_RELOAD_SETTLE);
      }
    }
    yield* prepareUserMcp(state, turnInput.threadId, directory, mcpSession);
    const instructions = [
      buildRuntimeInstructions({
        agentFeedback: mcpAvailable ? (turnInput.agentFeedback ?? "off") : "off",
        harness: "OpenCode",
        model: turnInput.modelSelection.model,
        runtimePolicy: turnInput.runtimePolicy,
      }),
      t3OrchestrationSystemPrompt(mcpAvailable, mcpSession?.capabilities?.has("device") === true),
      mcpAvailable
        ? "To wait for a background shell you started (tests, a build), call `t3_background_wait` with its shell ID before you end your turn. Do not mark work you leave running, or PRs."
        : undefined,
    ]
      .filter((part) => part !== undefined && part.length > 0)
      .join("\n\n");
    if (instructions !== state.instructions) {
      yield* getClient().session.instructions.entry.put({
        sessionID: Session.ID.make(sessionId),
        key: INSTRUCTIONS_KEY,
        value: instructions,
      });
      state.instructions = instructions;
    }
  });

  return {
    goalHoldsTurn,
    updateGoal,
    readGoal,
    withReportedModel,
    readModels,
    readModelsOnce,
    rulesFor,
    writeRules,
    writeTitle,
    register,
    promptText,
    promptFiles,
    removeMcp,
    strandedUserMcp,
    prepareTurn,
  };
};
