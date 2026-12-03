import {
  type OrchestrationV2ProviderThread,
  type OrchestrationV2ProviderTurn,
  type ProviderInstanceId,
} from "@t3tools/contracts";
import { PiSettings } from "../../settings.ts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Option from "effect/Option";
import type * as Path from "effect/Path";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import type * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import type * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import {
  makePiRpcConnection,
  piRecordField as recordField,
  piRecordNumber as recordNumber,
  piRecordString as recordString,
  type PiRpcConnection,
  type PiRpcError,
  type PiRpcRecord,
  type PiRpcTimeoutError,
} from "../rpc.ts";
import { buildPiRpcLaunch, type PiLaunchArgsResolution } from "../mcpInjection.ts";
import {
  PI_PROVIDER,
  providerRef,
  protocolError,
  PI_REQUEST_TIMEOUT_MS,
  PI_SESSION_TIMEOUT_MS,
} from "./protocol.ts";
import {
  type PiTurnTreeRefs,
  type PiThreadState,
  type PiWake,
  type PiSessionState,
  type PiModelState,
} from "./state.ts";
import { contentText } from "./turnItems.ts";

export const decodeSessionLine = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

interface PiSessionEntry {
  readonly parentId: string | null;
  readonly isUserMessage: boolean;
  readonly isLabel: boolean;
  /** Pi's `timestamp` as epoch milliseconds; null when missing or unparsable. */
  readonly timestamp: number | null;
}

interface PiSessionListing {
  readonly entries: ReadonlyMap<string, PiSessionEntry>;
  readonly leafId: string | null;
}

function piSessionListing(data: unknown): PiSessionListing | null {
  const leafId = recordField(data, "leafId");
  const entries = piSessionEntries(recordField(data, "entries"));
  return entries !== null && (typeof leafId === "string" || leafId === null)
    ? { entries, leafId }
    : null;
}

function piSessionEntries(entries: unknown): ReadonlyMap<string, PiSessionEntry> | null {
  if (!Array.isArray(entries)) return null;
  const byId = new Map<string, PiSessionEntry>();
  for (const raw of entries) {
    const entry = readPiSessionEntry(raw);
    if (entry === null || byId.has(entry[0])) return null;
    byId.set(...entry);
  }
  return byId;
}

function readPiSessionEntry(entry: unknown): [string, PiSessionEntry] | null {
  const id = recordString(entry, "id");
  const parentId = recordField(entry, "parentId");
  if (id === undefined || (parentId !== null && typeof parentId !== "string")) return null;
  const timestamp = recordString(entry, "timestamp");
  return [
    id,
    {
      parentId,
      isUserMessage:
        recordField(entry, "type") === "message" &&
        recordString(recordField(entry, "message"), "role") === "user",
      isLabel: recordField(entry, "type") === "label",
      timestamp:
        timestamp === undefined
          ? null
          : Option.getOrNull(Option.map(DateTime.make(timestamp), DateTime.toEpochMillis)),
    },
  ];
}

function piUserEntryInWindow(entry: PiSessionEntry | undefined, from: number, to: number): boolean {
  return (
    entry?.isUserMessage === true &&
    entry.timestamp !== null &&
    entry.timestamp >= from &&
    entry.timestamp <= to
  );
}

function piTurnEntryId(turn: OrchestrationV2ProviderTurn | null | undefined): string | undefined {
  const ref = turn?.nativeTurnRef;
  return ref?.strength === "strong" ? (ref.nativeId ?? undefined) : undefined;
}

function walkPiBranch(
  entries: ReadonlyMap<string, PiSessionEntry>,
  leafId: string | null,
  stopAt: string | null,
): {
  readonly entryCount: number;
  readonly userEntryIds: ReadonlyArray<string>;
  readonly reachedStop: boolean;
} | null {
  const visited = new Set<string>();
  const userEntryIds: Array<string> = [];
  let current = leafId;
  while (current !== null && current !== stopAt) {
    const entry = entries.get(current);
    if (entry === undefined) break;
    if (visited.has(current)) return null;
    visited.add(current);
    if (entry.isUserMessage) userEntryIds.push(current);
    current = entry.parentId;
  }
  return { entryCount: visited.size, userEntryIds, reachedStop: current === stopAt };
}

interface PiRetainedCheckpoint {
  readonly headId: string;
  readonly forkEntryId?: string;
}

interface PiHistoricalCheckpoint {
  readonly file: string;
  readonly listing: PiSessionListing;
  readonly retained: PiRetainedCheckpoint;
}

function piRetainedCheckpoint(
  listing: PiSessionListing,
  targetId: string,
  completedAt: number | undefined,
): PiRetainedCheckpoint | undefined {
  const walk = walkPiBranch(listing.entries, listing.leafId, targetId);
  if (listing.leafId === null || walk?.reachedStop !== true || !listing.entries.has(targetId))
    return undefined;
  // An extension can leave later prompts in the source. Keep steers within the retained turn.
  for (const id of [...walk.userEntryIds].reverse()) {
    const entry = listing.entries.get(id);
    if (entry?.timestamp == null || completedAt === undefined) return undefined;
    if (entry.timestamp >= completedAt)
      return entry.parentId === null ? undefined : { headId: entry.parentId, forkEntryId: id };
  }
  return { headId: listing.leafId };
}

// Pi's fork drops label entries from the copied path and re-adds them with new ids at the leaf.
function piSameHistory(
  a: PiSessionListing,
  aHead: string | null,
  b: PiSessionListing,
  bHead: string | null,
): boolean {
  const aPath = piContentPath(a, aHead);
  const bPath = piContentPath(b, bHead);
  return (
    aPath !== null &&
    bPath !== null &&
    aPath.length === bPath.length &&
    aPath.every((id, index) => id === bPath[index])
  );
}

function piContentPath(listing: PiSessionListing, headId: string | null): Array<string> | null {
  const path: Array<string> = [];
  const visited = new Set<string>();
  for (let id = headId; id !== null;) {
    const entry = listing.entries.get(id);
    if (entry === undefined || visited.has(id)) return null;
    visited.add(id);
    if (!entry.isLabel) path.push(id);
    id = entry.parentId;
  }
  return path;
}

type PiForkBoundary =
  | {
      readonly type: "entry";
      readonly entryId: string;
      readonly turn: OrchestrationV2ProviderTurn;
      readonly target: OrchestrationV2ProviderTurn | null;
    }
  | { readonly type: "nothing" }
  | {
      readonly type: "uncaptured";
      readonly turn: OrchestrationV2ProviderTurn;
      readonly target: OrchestrationV2ProviderTurn | null;
    };

/**
 * Turns without a ref left nothing on the active branch, so the boundary is the first discarded
 * turn that has one. `uncaptured` is a boundary turn still carrying its synthetic ref (only
 * `captureTurnTreeRefs` records strong ones); `piForkEntry` locates it in the session tree.
 */
function piForkBoundary(input: {
  readonly target:
    | { readonly type: "thread_start" }
    | { readonly type: "provider_turn"; readonly providerTurn: OrchestrationV2ProviderTurn };
  readonly providerThreadTurns: ReadonlyArray<OrchestrationV2ProviderTurn>;
  /** Only turns recorded in this session can bound a fork from it. */
  readonly sessionFile?: string | undefined;
}): PiForkBoundary {
  const target = input.target.type === "thread_start" ? null : input.target.providerTurn;
  const boundary = input.providerThreadTurns
    .filter(
      (turn) =>
        turn.ordinal > (target?.ordinal ?? 0) &&
        turn.nativeTurnRef !== null &&
        (input.sessionFile === undefined || turn.nativeThreadRef?.nativeId === input.sessionFile),
    )
    .sort((a, b) => a.ordinal - b.ordinal)[0];
  const ref = boundary?.nativeTurnRef;
  if (boundary === undefined || ref == null) return { type: "nothing" };
  return ref.strength === "strong" && ref.nativeId !== null
    ? { type: "entry", entryId: ref.nativeId, turn: boundary, target }
    : { type: "uncaptured", turn: boundary, target };
}

/** Reads the session tree only for an uncaptured boundary. */
function piForkEntry<E>(
  boundary: Exclude<PiForkBoundary, { type: "nothing" }>,
  providerThreadCreatedAt: DateTime.Utc,
  readEntries: Effect.Effect<unknown, E>,
): Effect.Effect<string, E | ProviderAdapter.ProviderAdapterProtocolError> {
  if (boundary.type === "entry") return Effect.succeed(boundary.entryId);
  return readEntries.pipe(
    Effect.flatMap((data) => {
      const listing = piSessionListing(data);
      const entryId =
        listing === null
          ? undefined
          : piUncapturedForkEntry(listing, boundary, providerThreadCreatedAt);
      return entryId === undefined
        ? Effect.fail(
            new ProviderAdapter.ProviderAdapterProtocolError({
              driver: PI_PROVIDER,
              detail: `Pi turn ${boundary.turn.ordinal} has no captured session-tree entry and none was found in the session tree`,
            }),
          )
        : Effect.succeed(entryId);
    }),
  );
}

/**
 * Pi shares the server clock. An adopted wake can precede its T3 turn, so search from the target
 * turn's end through the boundary turn's end. A boundary turn still running has no end yet, so
 * the window stays open through the tree read. At thread start, use the earlier of thread
 * creation and turn start to include adopted wakes while preserving inherited session history.
 */
function piUncapturedForkEntry(
  listing: PiSessionListing,
  boundary: Extract<PiForkBoundary, { type: "uncaptured" }>,
  providerThreadCreatedAt: DateTime.Utc,
): string | undefined {
  const { startedAt, completedAt } = boundary.turn;
  if (startedAt === null) return undefined;
  const from =
    boundary.target === null
      ? Math.min(DateTime.toEpochMillis(providerThreadCreatedAt), DateTime.toEpochMillis(startedAt))
      : DateTime.toEpochMillis(boundary.target.completedAt ?? startedAt);
  const to = completedAt === null ? Infinity : DateTime.toEpochMillis(completedAt);
  const targetRef = boundary.target?.nativeTurnRef;
  const stopAt = targetRef?.strength === "strong" ? targetRef.nativeId : null;
  if (stopAt !== null && !listing.entries.has(stopAt)) return undefined;
  const walk = walkPiBranch(listing.entries, listing.leafId, stopAt);
  if (walk === null || !walk.reachedStop) return undefined;
  let earliest: string | undefined;
  for (const id of walk.userEntryIds) {
    const timestamp = listing.entries.get(id)?.timestamp;
    if (timestamp == null) return undefined;
    if (timestamp >= from && timestamp <= to) earliest = id;
  }
  return earliest;
}

function piThreadSnapshot(
  providerThread: OrchestrationV2ProviderThread,
): ProviderAdapter.ProviderAdapterV2ThreadSnapshot {
  return { providerThread, messages: [], runtimeRequests: [] };
}

interface SessionHistoryDependencies {
  readonly session: PiSessionState;
  readonly modelState: PiModelState;
  readonly cwd: string;
  readonly input: ProviderAdapter.ProviderAdapterV2OpenSessionInput;
  readonly instanceId: ProviderInstanceId;
  readonly settings: PiSettings;
  readonly environment: NodeJS.ProcessEnv;
  readonly resolvedLaunchArgs: Extract<PiLaunchArgsResolution, { ok: true }>;
  readonly initialSessionPath: string | undefined;
  readonly fileSystem: FileSystem.FileSystem;
  readonly path: Path.Path;
  readonly spawner: ChildProcessSpawner.ChildProcessSpawner["Service"];
  readonly idAllocator: IdAllocator.IdAllocatorV2["Service"];
  readonly sessionEventPermit: Semaphore.Semaphore;
  readonly request: PiRpcConnection["request"];
  readonly lifecycleRequest: (
    record: PiRpcRecord,
  ) => Effect.Effect<
    unknown,
    ProviderAdapter.ProviderAdapterProtocolError | PiRpcError | PiRpcTimeoutError
  >;
  readonly reportingResume: <A, E, R>(resume: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
  readonly stopPendingWake: (wake: PiWake) => Effect.Effect<void>;
  readonly sessionHeaderNamesCwd: (sessionFile: string) => Effect.Effect<boolean>;
  readonly emit: (event: ProviderAdapter.ProviderAdapterV2Event) => Effect.Effect<void>;
  readonly updateProviderThread: (
    state: PiThreadState,
    patch: Partial<OrchestrationV2ProviderThread>,
    retainedNativeTurnIds?: ReadonlyArray<string>,
  ) => Effect.Effect<void>;
  readonly discoverModels: () => Effect.Effect<void>;
  readonly rememberModelContextWindow: (model: unknown) => number | null;
}

export function makeSessionHistory({
  session,
  modelState,
  cwd,
  input,
  instanceId,
  settings,
  environment,
  resolvedLaunchArgs,
  initialSessionPath,
  fileSystem,
  path,
  spawner,
  idAllocator,
  sessionEventPermit,
  request,
  lifecycleRequest,
  reportingResume,
  stopPendingWake,
  sessionHeaderNamesCwd,
  emit,
  updateProviderThread,
  discoverModels,
  rememberModelContextWindow,
}: SessionHistoryDependencies) {
  let registrationAttempted = initialSessionPath !== undefined;

  let lastNativeThreadId: string | null = initialSessionPath ?? null;

  let lastKnownLeaf: string | null = null;
  // Failed get_entries leaves an untrustworthy turn boundary; re-sync the cursor on next capture.
  let leafCursorStale = false;

  const listSessionEntries = (since: string | null, timeoutMs: number) =>
    request({ type: "get_entries", ...(since === null ? {} : { since }) }, timeoutMs).pipe(
      Effect.map(piSessionListing),
      Effect.orElseSucceed(() => null),
    );

  // get_entries includes abandoned branches in append order; follow leaf parentId ancestry instead.
  const captureTurnTreeRefs = Effect.fnUntraced(function* (
    timeoutMs = PI_REQUEST_TIMEOUT_MS,
  ): Effect.fn.Return<PiTurnTreeRefs | null> {
    const cursorWasStale = leafCursorStale;
    const previousLeaf = lastKnownLeaf;
    const fullListing = cursorWasStale || previousLeaf === null;
    const listing = yield* listSessionEntries(fullListing ? null : previousLeaf, timeoutMs);
    const turnWalk =
      listing === null ? null : walkPiBranch(listing.entries, listing.leafId, previousLeaf);
    const rewound = turnWalk !== null && previousLeaf !== null && !turnWalk.reachedStop;
    // since ends at the previous leaf; rewound ancestry requires the whole tree.
    const tree = rewound && !fullListing ? yield* listSessionEntries(null, timeoutMs) : listing;
    if (listing === null || turnWalk === null || tree === null) {
      leafCursorStale = true;
      return null;
    }
    lastKnownLeaf = listing.leafId;
    leafCursorStale = false;
    const turnStartEntryId = turnWalk.userEntryIds.at(-1);
    // Only a complete acyclic root walk proves all survivors.
    // The old leaf must remain in this tree to prove rewind rather than session replacement.
    const branch =
      rewound && previousLeaf !== null && tree.entries.has(previousLeaf)
        ? walkPiBranch(tree.entries, listing.leafId, null)
        : undefined;
    return {
      // Stale cursors span earlier turns; keep a synthetic ref to avoid rolling back too far.
      nativeTurnRef: cursorWasStale
        ? undefined
        : turnStartEntryId !== undefined
          ? providerRef(turnStartEntryId)
          : turnWalk.entryCount === 0
            ? null
            : undefined,
      leafId: listing.leafId,
      retainedNativeTurnIds: branch?.reachedStop === true ? branch.userEntryIds : undefined,
    };
  });

  // Extensions can move Pi to another session file (ctx.newSession); resume that one.
  const adoptLiveSessionFile = (state: PiThreadState, stateData: unknown) => {
    const sessionFile = recordString(stateData, "sessionFile");
    const previousFile = state.providerThread.nativeThreadRef?.nativeId;
    if (sessionFile === undefined || sessionFile === previousFile) return;
    if (previousFile != null) state.supersededSessionFiles.add(previousFile);
    state.supersededSessionFiles.delete(sessionFile);
    state.providerThread = {
      ...state.providerThread,
      nativeThreadRef: providerRef(sessionFile),
    };
    lastNativeThreadId = sessionFile;
  };

  // CLI --fork uses Pi's own session format and sets the destination cwd. RPC
  // switch_session/clone alone would retain the source cwd.
  const forkSessionIntoCwd = Effect.fnUntraced(function* (
    sourceFile: string,
    boundary: PiForkBoundary,
    providerThreadCreatedAt: DateTime.Utc,
  ) {
    const forkLaunch = buildPiRpcLaunch({
      launchArgs: resolvedLaunchArgs.args,
      environment: environment,
      mcpSession: undefined,
      extensionPath: undefined,
      shortLived: true,
      disableExtensions: true,
      disableTools: true,
    });
    return yield* Effect.scoped(
      Effect.gen(function* () {
        const forkConnection = yield* makePiRpcConnection({
          command: settings.binaryPath || "pi",
          args: [...forkLaunch.args, "--fork", sourceFile],
          cwd,
          env: forkLaunch.env,
        });
        yield* Stream.fromQueue(forkConnection.events).pipe(
          Stream.runDrain,
          Effect.ignore,
          Effect.forkScoped,
        );
        const beforeEntry =
          boundary.type === "nothing"
            ? null
            : yield* piForkEntry(
                boundary,
                providerThreadCreatedAt,
                forkConnection.request({ type: "get_entries" }),
              );
        if (beforeEntry !== null) {
          const result = yield* forkConnection.request({
            type: "fork",
            entryId: beforeEntry,
          });
          if (recordField(result, "cancelled") === true) {
            return yield* protocolError("A Pi extension cancelled the session fork");
          }
        }
        const state = yield* forkConnection.request({ type: "get_state" });
        const file = recordString(state, "sessionFile");
        if (file === undefined || file === sourceFile) {
          return yield* protocolError("Pi fork did not create a distinct session file");
        }
        return file;
      }),
    ).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));
  });

  const readSessionFile = Effect.fnUntraced(function* (file: string) {
    const entries = new Map<string, PiSessionEntry>();
    let leafId: string | null = null;
    const readable = yield* fileSystem.stream(file).pipe(
      Stream.decodeText(),
      Stream.splitLines,
      Stream.runForEach((line) =>
        Effect.sync(() => {
          const entry = readPiSessionEntry(Option.getOrUndefined(decodeSessionLine(line)));
          if (entry === null) return;
          const [id, value] = entry;
          entries.set(id, value);
          leafId = id;
        }),
      ),
      Effect.as(true),
      Effect.orElseSucceed(() => false),
    );
    return readable ? { entries, leafId } : null;
  });

  const historicalSessionFiles = Effect.fnUntraced(function* (sessionFile: string) {
    const dir = path.dirname(sessionFile);
    const siblings = yield* fileSystem
      .readDirectoryEntries(dir)
      .pipe(Effect.orElseSucceed(() => []));
    return siblings
      .filter((entry) => entry.type === "File" && entry.name.endsWith(".jsonl"))
      .map((entry) => path.join(dir, entry.name))
      .sort()
      .reverse();
  });

  // Old records hold entry IDs without a session file. Recover only when both
  // timestamped user entries are on the same branch in a sibling session.
  const findHistoricalForkSession = Effect.fnUntraced(function* (
    currentFile: string,
    boundary: Extract<PiForkBoundary, { type: "entry" }>,
  ) {
    const targetId = piTurnEntryId(boundary.target);
    const startedAt = boundary.target?.startedAt;
    const completedAt = boundary.target?.completedAt;
    const boundaryEnd = boundary.turn.completedAt;
    if (
      targetId === undefined ||
      startedAt == null ||
      completedAt == null ||
      boundaryEnd === null
    ) {
      return undefined;
    }
    const from = DateTime.toEpochMillis(startedAt);
    const between = DateTime.toEpochMillis(completedAt);
    const to = DateTime.toEpochMillis(boundaryEnd);
    const files = yield* historicalSessionFiles(currentFile);
    for (const file of files) {
      if (file === currentFile) continue;
      const listing = yield* readSessionFile(file);
      if (
        listing !== null &&
        piUserEntryInWindow(listing.entries.get(targetId), from, between) &&
        piUserEntryInWindow(listing.entries.get(boundary.entryId), between, to) &&
        walkPiBranch(listing.entries, listing.leafId, boundary.entryId)?.reachedStop === true &&
        walkPiBranch(listing.entries, boundary.entryId, targetId)?.reachedStop === true
      ) {
        return file;
      }
    }
    return undefined;
  });

  const findHistoricalCheckpointSession = Effect.fnUntraced(function* (
    boundaryFile: string,
    targetId: string,
    earliestPromptAt: DateTime.Utc,
    completedAt: DateTime.Utc,
  ) {
    const from = DateTime.toEpochMillis(earliestPromptAt);
    const to = DateTime.toEpochMillis(completedAt);
    let match: PiHistoricalCheckpoint | undefined;
    for (const file of yield* historicalSessionFiles(boundaryFile)) {
      if (file === boundaryFile) continue;
      const listing = yield* readSessionFile(file);
      if (listing === null || !piUserEntryInWindow(listing.entries.get(targetId), from, to))
        continue;
      const retained = piRetainedCheckpoint(listing, targetId, to);
      if (retained === undefined) continue;
      if (
        match !== undefined &&
        !piSameHistory(listing, retained.headId, match.listing, match.retained.headId)
      ) {
        return yield* protocolError("Pi rollback found conflicting histories for the checkpoint");
      }
      if (
        match === undefined ||
        (match.retained.forkEntryId !== undefined && retained.forkEntryId === undefined)
      ) {
        match = { file, listing, retained };
      }
    }
    return match;
  });

  const sessionFileInCwd = Effect.fnUntraced(function* (
    sessionFile: string,
    providerThreadCreatedAt: DateTime.Utc,
  ) {
    if (yield* sessionHeaderNamesCwd(sessionFile)) return sessionFile;
    return yield* forkSessionIntoCwd(sessionFile, { type: "nothing" }, providerThreadCreatedAt);
  });

  const registerThread = Effect.fnUntraced(
    function* (threadInput: ProviderAdapter.ProviderAdapterV2EnsureThreadInput, publish = true) {
      if (session.rollbackBarrier !== null)
        return yield* protocolError("Cannot register a Pi thread during rollback");
      if (session.threadState !== null && session.threadState.activeTurn !== null) {
        return yield* protocolError("Cannot register a Pi thread while a turn is active");
      }
      if (session.pendingWake !== null) {
        const state = session.threadState;
        if (
          state !== null &&
          state === session.pendingWake.state &&
          state.providerThread.appThreadId === threadInput.threadId &&
          (threadInput.existingProviderThread === undefined ||
            threadInput.existingProviderThread.nativeThreadRef?.nativeId ===
              state.providerThread.nativeThreadRef?.nativeId)
        )
          return state.providerThread;
        return yield* protocolError(
          "Cannot switch Pi threads while native work is awaiting a turn",
        );
      }
      const existing = threadInput.existingProviderThread;
      const resumeId = existing?.nativeThreadRef?.nativeId;
      const needsNewSession = resumeId == null && registrationAttempted;
      registrationAttempted = true;
      // This probe replaces switch_session as a resume's first request, so it keeps the lifecycle deadline.
      // It also recovers a failed spawn session before lifecycleRequest offers to its dead queue.
      let stateData =
        resumeId != null || session.initialActivationPending
          ? yield* request({ type: "get_state" }, PI_SESSION_TIMEOUT_MS)
          : undefined;
      const liveSessionFile = recordString(stateData, "sessionFile");
      // Switching replaces the session and reloads extensions, so keep an already attached file.
      const alreadyOnResumeFile =
        resumeId != null &&
        liveSessionFile !== undefined &&
        path.resolve(cwd, liveSessionFile) === path.resolve(cwd, resumeId);
      if (!alreadyOnResumeFile && (resumeId != null || needsNewSession)) {
        if (session.pendingWake !== null) {
          return yield* protocolError(
            "Cannot switch Pi threads while native work is awaiting a turn",
          );
        }
        lastNativeThreadId = resumeId ?? lastNativeThreadId;
        // Failed lifecycle operations can still change native sessions; invalidate bindings and defaults.
        session.threadState = null;
        modelState.appliedModel = null;
        modelState.appliedThinking = null;
        modelState.appliedSessionName = null;
        modelState.baselineModel = null;
        modelState.baselineThinking = null;
        modelState.contextWindow = null;
        const result =
          resumeId != null && existing !== undefined
            ? yield* reportingResume(
                lifecycleRequest({
                  type: "switch_session",
                  sessionPath: yield* sessionFileInCwd(resumeId, existing.createdAt),
                }),
              )
            : yield* lifecycleRequest({ type: "new_session" });
        if (recordField(result, "cancelled") === true) {
          return yield* protocolError("A Pi extension cancelled the session switch");
        }
        stateData = undefined;
      }
      stateData ??= yield* request({ type: "get_state" });
      if (modelState.discoveredModels === null) yield* discoverModels();
      modelState.contextWindow = rememberModelContextWindow(recordField(stateData, "model"));
      // Capture each baseline before applying selections so our own choices cannot become Pi defaults.
      if (modelState.baselineModel === null && modelState.appliedModel === null) {
        const stateModel = recordField(stateData, "model");
        const provider = recordString(stateModel, "provider");
        const modelId = recordString(stateModel, "id");
        if (provider !== undefined && modelId !== undefined) {
          modelState.baselineModel = { provider, modelId };
        }
      }
      if (modelState.baselineThinking === null && modelState.appliedThinking === null) {
        modelState.baselineThinking = recordString(stateData, "thinkingLevel") ?? null;
        modelState.appliedThinking = modelState.baselineThinking;
      }
      // switch_session accepts a file path, not Pi's display session UUID.
      const nativeId = recordString(stateData, "sessionFile");
      if (nativeId === undefined) {
        return yield* protocolError("get_state returned no persisted sessionFile", stateData);
      }
      if (needsNewSession && nativeId === lastNativeThreadId) {
        return yield* protocolError("Pi did not create a distinct session file");
      }
      lastNativeThreadId = nativeId;
      const createdAt = yield* DateTime.now;
      const providerThread: OrchestrationV2ProviderThread =
        existing !== undefined
          ? {
              ...existing,
              providerSessionId: input.providerSessionId,
              nativeThreadRef: providerRef(nativeId),
              ...(needsNewSession ? { nativeConversationHeadRef: null, contextUsage: null } : {}),
              status: "idle",
              updatedAt: createdAt,
            }
          : {
              id: idAllocator.derive.providerThread({
                driver: PI_PROVIDER,
                nativeThreadId: nativeId,
              }),
              driver: PI_PROVIDER,
              providerInstanceId: instanceId,
              providerSessionId: input.providerSessionId,
              appThreadId: threadInput.threadId,
              ownerNodeId: null,
              nativeThreadRef: providerRef(nativeId),
              nativeConversationHeadRef: null,
              status: "idle",
              firstRunOrdinal: null,
              lastRunOrdinal: null,
              handoffIds: [],
              forkedFrom: null,
              pendingBackgroundTasks: [],
              createdAt,
              updatedAt: createdAt,
            };
      if (
        session.threadState !== null &&
        session.threadState.providerThread.id === providerThread.id &&
        session.threadState.providerThread.appThreadId === threadInput.threadId &&
        session.threadState.providerThread.nativeThreadRef?.nativeId === resumeId
      ) {
        // A wake arriving during the reads still owns this same-session binding.
        session.threadState.providerThread = providerThread;
      } else {
        if (session.pendingWake !== null) {
          return yield* protocolError(
            "Cannot switch Pi threads while native work is awaiting a turn",
          );
        }
        session.threadState = {
          providerThread,
          activeTurn: null,
          supersededSessionFiles: new Set(),
        };
      }
      const baselineEntries = yield* request({ type: "get_entries" }).pipe(
        Effect.orElseSucceed(() => undefined),
      );
      lastKnownLeaf = recordString(baselineEntries, "leafId") ?? null;
      leafCursorStale = baselineEntries === undefined;
      if (publish)
        yield* emit({
          type: "provider_thread.updated",
          driver: PI_PROVIDER,
          providerThread,
        });
      return providerThread;
    },
    (effect) =>
      Effect.acquireUseRelease(
        Effect.suspend(() => {
          if (session.registrationInProgress)
            return protocolError("Cannot register a Pi thread during registration");
          session.registrationInProgress = true;
          return Effect.void;
        }),
        () => effect,
        () =>
          Effect.sync(() => {
            session.registrationInProgress = false;
          }),
      ),
  );

  const readThreadSnapshot = Effect.fn("PiAdapter.readThreadSnapshot")(
    function* (snapshotInput: ProviderAdapter.ProviderAdapterV2ReadThreadSnapshotInput) {
      const state = session.threadState;
      const boundNativeId = state?.providerThread.nativeThreadRef?.nativeId;
      const wantedNativeId = snapshotInput.providerThread.nativeThreadRef?.nativeId;
      if (state === null || wantedNativeId == null || boundNativeId !== wantedNativeId) {
        return yield* protocolError(
          "Pi snapshot requested for a thread this session does not host",
        );
      }
      // get_messages contains only the active branch; get_entries would leak abandoned branches into handoffs.
      const messagesData = yield* request({ type: "get_messages" });
      const activeMessages = recordField(messagesData, "messages");
      const threadId = state.providerThread.appThreadId ?? input.threadId;
      const messages = (Array.isArray(activeMessages) ? activeMessages : []).flatMap(
        (message, index) => {
          const role = recordString(message, "role");
          if (role !== "user" && role !== "assistant") return [];
          const text = contentText(recordField(message, "content"));
          if (text.length === 0) return [];
          const timestamp = recordNumber(message, "timestamp");
          const at = Option.getOrElse(
            DateTime.make(timestamp ?? Number.NaN),
            () => state.providerThread.createdAt,
          );
          return [
            {
              id: idAllocator.derive.messageFromProviderItem({
                driver: PI_PROVIDER,
                nativeItemId: `${wantedNativeId}:snapshot-message:${index}`,
              }),
              threadId,
              runId: null,
              nodeId: null,
              role: role as "user" | "assistant",
              text,
              attachments: [],
              streaming: false,
              createdBy: role === "user" ? ("user" as const) : ("agent" as const),
              creationSource: "provider" as const,
              createdAt: at,
              updatedAt: at,
            },
          ];
        },
      );
      return {
        providerThread: state.providerThread,
        messages,
        runtimeRequests: [],
      };
    },
    (effect, snapshotInput) =>
      effect.pipe(
        Effect.mapError(
          (cause) =>
            new ProviderAdapter.ProviderAdapterReadThreadSnapshotError({
              driver: PI_PROVIDER,
              providerThreadId: snapshotInput.providerThread.id,
              cause,
            }),
        ),
      ),
  );

  const rollbackThread = Effect.fn("PiAdapter.rollbackThread")(
    function* (rollbackInput: ProviderAdapter.ProviderAdapterV2RollbackThreadInput) {
      if (session.registrationInProgress)
        return yield* protocolError("Cannot roll back a Pi thread during registration");
      // A fresh runtime (restart or idle release) must load the persisted session before forking.
      // Unpublished: the rollback service persists the returned snapshot.
      if (
        session.threadState === null &&
        rollbackInput.providerThread.nativeThreadRef?.nativeId != null
      ) {
        yield* registerThread(
          {
            threadId: rollbackInput.providerThread.appThreadId ?? input.threadId,
            modelSelection: input.modelSelection,
            runtimePolicy: input.runtimePolicy,
            existingProviderThread: rollbackInput.providerThread,
          },
          false,
        );
      }
      const state = session.threadState;
      if (state === null) {
        return yield* protocolError("Pi session has no registered thread");
      }
      if (state.providerThread.id !== rollbackInput.providerThread.id) {
        return yield* protocolError(
          "Pi rollback requested for a thread this session does not host",
        );
      }
      if (state.activeTurn !== null) {
        return yield* protocolError("Cannot roll back while a Pi turn is active");
      }
      if (session.pendingWake !== null) {
        return yield* protocolError("Cannot roll back while native Pi work awaits a turn");
      }
      const target =
        rollbackInput.target.type === "provider_turn" ? rollbackInput.target.providerTurn : null;
      const targetFile = target?.nativeThreadRef?.nativeId ?? undefined;
      const firstBoundary = piForkBoundary(rollbackInput);
      return yield* Effect.acquireUseRelease(
        sessionEventPermit.withPermits(1)(
          Effect.gen(function* () {
            if (
              session.rollbackBarrier !== null ||
              session.registrationInProgress ||
              session.threadState !== state ||
              state.activeTurn !== null ||
              session.pendingWake !== null ||
              session.closed ||
              session.stopRequested
            )
              return yield* protocolError(
                "Pi rollback ownership changed before its fork could start",
              );
            const barrier = yield* Deferred.make<
              void,
              ProviderAdapter.ProviderAdapterProtocolError
            >();
            session.rollbackBarrier = barrier;
            return barrier;
          }),
        ),
        (barrier) => {
          let switchedSession = false;
          return Effect.gen(function* () {
            const currentFile = state.providerThread.nativeThreadRef?.nativeId;
            const isCurrentFile = (file: string) =>
              currentFile != null && path.resolve(cwd, file) === path.resolve(cwd, currentFile);
            const targetPath = targetFile === undefined ? undefined : path.resolve(cwd, targetFile);
            const isTargetFile = (file: string | null | undefined) =>
              file != null && path.resolve(cwd, file) === targetPath;
            const boundaryFile =
              firstBoundary.type === "nothing"
                ? undefined
                : firstBoundary.turn.nativeThreadRef?.nativeId;
            let boundary = firstBoundary;
            let sourceFile = targetFile ?? boundaryFile;
            let recoveredLegacySource: PiHistoricalCheckpoint | undefined;
            const readEntries = request({ type: "get_entries" });
            const readCurrentEntries = yield* Effect.cached(readEntries);
            const targetId = piTurnEntryId(target);
            if (targetFile !== undefined && boundaryFile != null && !isTargetFile(boundaryFile)) {
              // A previous fork can carry the checkpoint into the session with the discard boundary.
              const listing =
                targetId === undefined
                  ? null
                  : isCurrentFile(boundaryFile)
                    ? piSessionListing(yield* request({ type: "get_entries" }))
                    : yield* readSessionFile(path.resolve(cwd, boundaryFile));
              const boundaryId = firstBoundary.type === "entry" ? firstBoundary.entryId : null;
              if (
                targetId !== undefined &&
                listing !== null &&
                listing.entries.has(targetId) &&
                (boundaryId === null ||
                  (listing.entries.has(boundaryId) &&
                    walkPiBranch(listing.entries, listing.leafId, boundaryId)?.reachedStop ===
                      true)) &&
                walkPiBranch(listing.entries, boundaryId ?? listing.leafId, targetId)
                  ?.reachedStop === true
              ) {
                sourceFile = boundaryFile;
              } else {
                boundary = piForkBoundary({ ...rollbackInput, sessionFile: targetFile });
              }
            }
            if (
              sourceFile == null &&
              currentFile != null &&
              boundary.type === "entry" &&
              piTurnEntryId(boundary.target) !== undefined &&
              boundary.target?.startedAt != null &&
              boundary.target.completedAt !== null &&
              boundary.turn.completedAt !== null
            ) {
              // The persisted file avoids sending the whole tree over RPC before forking.
              const live = yield* readSessionFile(path.resolve(cwd, currentFile));
              if (live !== null && !live.entries.has(boundary.entryId)) {
                sourceFile = yield* findHistoricalForkSession(currentFile, boundary);
              }
            }
            const candidateFile = sourceFile ?? currentFile;
            if (
              targetFile === undefined &&
              candidateFile != null &&
              targetId !== undefined &&
              target?.startedAt != null &&
              target.completedAt !== null
            ) {
              const resolvedCandidate = path.resolve(cwd, candidateFile);
              const listing = isCurrentFile(candidateFile)
                ? piSessionListing(yield* readCurrentEntries)
                : yield* readSessionFile(resolvedCandidate);
              if (listing === null)
                return yield* protocolError(
                  "Pi rollback could not verify the retained session head",
                );
              const boundaryId = boundary.type === "entry" ? boundary.entryId : undefined;
              if (
                !listing.entries.has(targetId) ||
                (boundaryId === undefined
                  ? walkPiBranch(listing.entries, listing.leafId, targetId)?.reachedStop !== true
                  : !listing.entries.has(boundaryId))
              ) {
                const previousTurn = rollbackInput.providerThreadTurns
                  .filter((turn) => turn.ordinal < target.ordinal)
                  .sort((a, b) => b.ordinal - a.ordinal)[0];
                const earliestPromptAt =
                  previousTurn?.completedAt ?? rollbackInput.providerThread.createdAt;
                recoveredLegacySource = yield* findHistoricalCheckpointSession(
                  resolvedCandidate,
                  targetId,
                  DateTime.min(earliestPromptAt, target.startedAt),
                  target.completedAt,
                );
                if (recoveredLegacySource === undefined)
                  return yield* protocolError("Pi rollback entry was not found in a session");
                sourceFile = recoveredLegacySource.file;
                boundary = { type: "nothing" };
              } else if (
                boundaryId !== undefined &&
                (boundaryId === targetId ||
                  walkPiBranch(listing.entries, boundaryId, targetId)?.reachedStop !== true)
              ) {
                return yield* protocolError(
                  "Pi rollback could not verify the retained session head",
                );
              }
            }
            let switchedTo: string | undefined;
            if (sourceFile != null && !isCurrentFile(sourceFile)) {
              switchedTo = yield* sessionFileInCwd(
                sourceFile,
                rollbackInput.providerThread.createdAt,
              );
              // Pi can change files before its switch response arrives.
              switchedSession = true;
              const switched = yield* lifecycleRequest({
                type: "switch_session",
                sessionPath: switchedTo,
              });
              if (recordField(switched, "cancelled") === true) {
                switchedSession = false;
                return yield* protocolError("A Pi extension cancelled the session switch");
              }
              const attached = recordString(yield* request({ type: "get_state" }), "sessionFile");
              if (
                attached === undefined ||
                path.resolve(cwd, attached) !== path.resolve(cwd, switchedTo)
              ) {
                return yield* protocolError("Pi rollback did not attach the source session file");
              }
            }
            const leftTargetFile =
              target !== null &&
              isTargetFile(sourceFile) &&
              rollbackInput.providerThreadTurns.some((turn) => {
                const file = turn.nativeThreadRef?.nativeId;
                return turn.ordinal > target.ordinal && file != null && !isTargetFile(file);
              });
            const verifySource =
              leftTargetFile || (boundary.type === "nothing" && switchedTo !== undefined);
            if (
              boundary.type === "nothing" &&
              !verifySource &&
              recoveredLegacySource === undefined
            ) {
              return piThreadSnapshot(state.providerThread);
            }
            let forkEntryId: string | undefined;
            let sourceEntries = switchedTo === undefined ? readCurrentEntries : readEntries;
            if (recoveredLegacySource !== undefined) {
              const listing = piSessionListing(yield* sourceEntries);
              const completedAt = target?.completedAt;
              const retained =
                listing !== null && targetId !== undefined
                  ? piRetainedCheckpoint(
                      listing,
                      targetId,
                      completedAt == null ? undefined : DateTime.toEpochMillis(completedAt),
                    )
                  : undefined;
              if (
                listing === null ||
                retained === undefined ||
                !piSameHistory(
                  listing,
                  retained.headId,
                  recoveredLegacySource.listing,
                  recoveredLegacySource.retained.headId,
                )
              )
                return yield* protocolError(
                  "Pi rollback could not verify the retained session head",
                );
              forkEntryId = retained.forkEntryId;
            } else if (verifySource) {
              const data = yield* sourceEntries;
              sourceEntries = Effect.succeed(data);
              const listing = piSessionListing(data);
              // Without a captured checkpoint prompt, verify back to an earlier retained
              // prompt in the same file or to the root if none was captured.
              const anchorId =
                targetId ??
                piTurnEntryId(
                  rollbackInput.providerThreadTurns
                    .filter(
                      (turn) =>
                        target !== null &&
                        turn.ordinal < target.ordinal &&
                        isTargetFile(turn.nativeThreadRef?.nativeId) &&
                        piTurnEntryId(turn) !== undefined,
                    )
                    .sort((a, b) => b.ordinal - a.ordinal)[0],
                ) ??
                null;
              const walk =
                listing !== null && (anchorId === null || listing.entries.has(anchorId))
                  ? walkPiBranch(listing.entries, listing.leafId, anchorId)
                  : null;
              if (listing === null || walk?.reachedStop !== true)
                return yield* protocolError(
                  "Pi rollback could not verify the retained session head",
                );
              // A handoff can leave a prompt before the next recorded turn in this file.
              for (const id of [...walk.userEntryIds].reverse()) {
                if (boundary.type === "entry" && id === boundary.entryId) {
                  forkEntryId = id;
                  break;
                }
                const timestamp = listing.entries.get(id)?.timestamp;
                if (timestamp == null || target?.completedAt == null)
                  return yield* protocolError(
                    "Pi rollback could not verify the retained session head",
                  );
                if (timestamp >= DateTime.toEpochMillis(target.completedAt)) {
                  forkEntryId = id;
                  break;
                }
              }
            }
            if (forkEntryId === undefined && boundary.type !== "nothing") {
              forkEntryId = yield* piForkEntry(
                boundary,
                rollbackInput.providerThread.createdAt,
                sourceEntries,
              );
            }
            if (forkEntryId !== undefined) {
              const forkData = yield* lifecycleRequest({
                type: "fork",
                entryId: forkEntryId,
              });
              if (recordField(forkData, "cancelled") === true)
                return yield* protocolError("A Pi extension cancelled the session fork");
            }
            const forkState = yield* request({ type: "get_state" }).pipe(
              Effect.onError(() =>
                Effect.sync(() => {
                  session.threadState = null;
                }),
              ),
            );
            const forkSessionFile = recordString(forkState, "sessionFile");
            if (forkSessionFile === undefined) {
              session.threadState = null;
              return yield* protocolError("Pi fork did not return a persisted session file");
            }
            const entriesData = yield* request({ type: "get_entries" }).pipe(
              Effect.orElseSucceed(() => undefined),
            );
            const leafId = recordString(entriesData, "leafId") ?? null;
            if (recoveredLegacySource !== undefined) {
              const listing = piSessionListing(entriesData);
              if (
                listing === null ||
                !piSameHistory(
                  listing,
                  leafId,
                  recoveredLegacySource.listing,
                  recoveredLegacySource.retained.headId,
                )
              ) {
                session.threadState = null;
                return yield* protocolError(
                  "Pi rollback could not verify the retained session head",
                );
              }
            }
            // RPC responses bypass the pump; drain prior native events before replacing their binding.
            const queued = yield* Queue.offer(session.connection.events, {
              type: "t3.rollback_barrier",
              barrier,
            });
            if (!queued) return yield* protocolError("Pi transport closed during rollback");
            yield* Deferred.await(barrier);
            return yield* sessionEventPermit.withPermits(1)(
              Effect.gen(function* () {
                if (session.pendingWake !== null) {
                  yield* stopPendingWake(session.pendingWake);
                  return yield* protocolError(
                    "Native Pi work started while rollback was changing the session",
                  );
                }
                if (
                  session.threadState !== state ||
                  state.activeTurn !== null ||
                  session.closed ||
                  session.stopRequested
                )
                  return yield* protocolError("Pi rollback ownership changed during its fork");
                lastNativeThreadId = forkSessionFile;
                modelState.appliedModel = null;
                modelState.appliedThinking = null;
                modelState.appliedSessionName = null;
                lastKnownLeaf = leafId;
                leafCursorStale = entriesData === undefined;
                yield* updateProviderThread(state, {
                  nativeThreadRef: providerRef(forkSessionFile),
                  nativeConversationHeadRef: leafId === null ? null : providerRef(leafId),
                });
                session.rollbackBarrier = null;
                return piThreadSnapshot(state.providerThread);
              }),
            );
          }).pipe(
            Effect.onError(() => (switchedSession ? session.connection.terminate : Effect.void)),
            Effect.onInterrupt(() => session.connection.terminate),
          );
        },
        (barrier) =>
          Effect.sync(() => {
            if (session.rollbackBarrier === barrier) session.rollbackBarrier = null;
          }),
      );
    },
    (effect, rollbackInput) =>
      effect.pipe(
        Effect.mapError(
          (cause) =>
            new ProviderAdapter.ProviderAdapterRollbackThreadError({
              driver: PI_PROVIDER,
              providerThreadId: rollbackInput.providerThread.id,
              checkpointId: rollbackInput.target.checkpointId,
              cause,
            }),
        ),
      ),
  );

  const forkThread = Effect.fn("PiAdapter.forkThread")(
    function* (forkInput: ProviderAdapter.ProviderAdapterV2ForkThreadInput) {
      if (session.threadState?.activeTurn != null) {
        return yield* protocolError("Cannot fork while a Pi turn is active");
      }
      const source = forkInput.sourceProviderThread;
      const currentFile = source.nativeThreadRef?.nativeId;
      if (currentFile == null) return yield* protocolError("Pi fork source has no session file");
      const sourceTurns = (forkInput.sourceProviderTurns ?? []).filter(
        (turn) => turn.providerThreadId === source.id,
      );
      const target = sourceTurns.find((turn) => turn.id === forkInput.providerTurnId);
      if (forkInput.providerTurnId !== undefined && target === undefined) {
        return yield* protocolError("Pi fork target turn is missing");
      }
      const targetFile = target?.nativeThreadRef?.nativeId ?? undefined;
      const boundary: PiForkBoundary =
        target === undefined
          ? { type: "nothing" }
          : piForkBoundary({
              target: { type: "provider_turn", providerTurn: target },
              providerThreadTurns: sourceTurns,
              sessionFile: targetFile,
            });
      const boundaryFile =
        boundary.type === "nothing" ? undefined : boundary.turn.nativeThreadRef?.nativeId;
      const sourceFile = targetFile ?? boundaryFile ?? currentFile;
      const nativeId = yield* forkSessionIntoCwd(sourceFile, boundary, source.createdAt).pipe(
        Effect.catchTags({
          PiRpcError: (error) => {
            if (
              boundary.type !== "entry" ||
              boundaryFile != null ||
              error.operation !== "fork" ||
              error.detail !== "Invalid entry ID for forking"
            ) {
              return Effect.fail(error);
            }
            return findHistoricalForkSession(currentFile, boundary).pipe(
              Effect.flatMap((file) =>
                file === undefined
                  ? Effect.fail(error)
                  : forkSessionIntoCwd(file, boundary, source.createdAt),
              ),
            );
          },
        }),
      );
      const now = yield* DateTime.now;
      return yield* registerThread(
        {
          threadId: forkInput.targetThreadId,
          modelSelection: forkInput.modelSelection ?? input.modelSelection,
          runtimePolicy: forkInput.runtimePolicy ?? input.runtimePolicy,
          existingProviderThread: {
            ...source,
            id: idAllocator.derive.providerThread({
              driver: PI_PROVIDER,
              nativeThreadId: nativeId,
            }),
            appThreadId: forkInput.targetThreadId,
            providerSessionId: input.providerSessionId,
            providerInstanceId: instanceId,
            ownerNodeId: forkInput.ownerNodeId ?? null,
            nativeThreadRef: providerRef(nativeId),
            nativeConversationHeadRef: null,
            firstRunOrdinal: null,
            lastRunOrdinal: null,
            handoffIds: [],
            pendingBackgroundTasks: [],
            forkedFrom: {
              providerThreadId: source.id,
              ...(forkInput.providerTurnId === undefined
                ? {}
                : { providerTurnId: forkInput.providerTurnId }),
            },
            createdAt: now,
            updatedAt: now,
          },
        },
        false,
      );
    },
    (effect, forkInput) =>
      effect.pipe(
        Effect.mapError(
          (cause) =>
            new ProviderAdapter.ProviderAdapterForkThreadError({
              driver: PI_PROVIDER,
              providerThreadId: forkInput.sourceProviderThread.id,
              cause,
            }),
        ),
      ),
  );

  return {
    registerThread,
    captureTurnTreeRefs,
    adoptLiveSessionFile,
    readThreadSnapshot,
    rollbackThread,
    forkThread,
  };
}
