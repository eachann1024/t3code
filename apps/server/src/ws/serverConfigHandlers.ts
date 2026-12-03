// @effect-diagnostics-next-line nodeBuiltinImport:off -- A synchronous digest inside the pure provider mapping.
import * as NodeCrypto from "node:crypto";
import type * as FeatureFlags from "@t3tools/shared/FeatureFlags";
import * as HostProcess from "@t3tools/shared/HostProcess";
import type * as Context from "effect/Context";
import { BUILT_IN_SECRET_PROVIDER_DRIVER_LIST } from "../secrets/secretProviderDefinitions.ts";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import { rpcInitialItems } from "../rpcInitialItems.ts";
import {
  type EditorId,
  type FileManagerRevealKind,
  ProviderSetupError,
  type ServerConfig as ClientServerConfig,
  type ServerConfigStreamEvent,
  type ServerProvider,
  serverProviderDeltas,
  WS_METHODS,
} from "@t3tools/contracts";
import type * as ServerConfig from "../config.ts";
import type * as EnvironmentTheme from "../environmentTheme.ts";
import type * as Keybindings from "../keybindings.ts";
import type * as ExternalLauncher from "../process/externalLauncher.ts";
import type * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import type * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as RelayTracing from "../cloud/relayTracing.ts";
import type * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as ServerSettings from "../serverSettings.ts";
import { invalidateSettingsSecrets } from "../sourceControl/sourceControlHostSecrets.ts";
import { remoteSshDeviceHosts } from "../device/localSshDeviceHost.ts";
import type * as ProjectService from "../project/ProjectService.ts";
import type * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import type * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import type * as DirectEndpoints from "../environment/DirectEndpoints.ts";
import type * as RemoteOpenTargets from "../environment/RemoteOpenTargets.ts";
import type * as EventLoopMonitor from "../observability/EventLoopMonitor.ts";
import type * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import type * as HostResources from "../resourceTelemetry/HostResources.ts";
import {
  sameUsageLimitCommandCoverage,
  withUsageLimitsCommands,
} from "@t3tools/shared/usageLimits";
import type * as UsageLimitSources from "../usage/UsageLimitSources.ts";
import type { WsRpcHandlers } from "./rpcHandlers.ts";

const CONFIG_DISCOVERY_TIMEOUT = Duration.seconds(5);

const resolveDiscoveryForConfig = <A, E, R>(
  discovery: Effect.Effect<A, E, R>,
  onTimeout: () => A,
) =>
  discovery.pipe(
    Effect.timeoutOption(CONFIG_DISCOVERY_TIMEOUT),
    Effect.map(Option.getOrElse(onTimeout)),
  );

const resolveAvailableEditorsForConfig = <A, E, R>(
  discovery: Effect.Effect<ReadonlyArray<A>, E, R>,
) => resolveDiscoveryForConfig(discovery, () => []);

const resolveFileManagerRevealKindForConfig = <E, R>(
  discovery: Effect.Effect<FileManagerRevealKind | undefined, E, R>,
) => resolveDiscoveryForConfig(discovery, () => undefined);

type EditorDiscovery = Pick<
  ExternalLauncher.ExternalLauncher["Service"],
  "resolveAvailableEditors" | "resolveFileManagerRevealKind"
>;

const resolveEditorConfig = Effect.fn("ws.resolveEditorConfig")(function* <E, R>(
  availableEditors: ReadonlyArray<EditorId>,
  revealKind: Effect.Effect<FileManagerRevealKind | undefined, E, R>,
) {
  const fileManagerRevealKind = availableEditors.includes("file-manager")
    ? yield* revealKind
    : undefined;
  return {
    availableEditors,
    ...(fileManagerRevealKind === undefined
      ? {}
      : {
          shellRevealInFileManager: true,
          shellRevealInFileManagerKind: fileManagerRevealKind,
        }),
  };
});

export const withLateConfigDiscovery = <E, R>(
  config: ClientServerConfig,
  liveUpdates: Stream.Stream<ServerConfigStreamEvent, E, R>,
  launcher: EditorDiscovery,
  remoteOpenTargets: RemoteOpenTargets.RemoteOpenTargets["Service"],
  directEndpoints: Pick<DirectEndpoints.DirectEndpoints["Service"], "resolve">,
) => {
  const lateEditorConfig = Stream.fromEffect(launcher.resolveAvailableEditors()).pipe(
    Stream.filter(
      (editors) =>
        editors.join() !== config.availableEditors.join() ||
        (editors.includes("file-manager") && config.shellRevealInFileManagerKind === undefined),
    ),
    // Unbounded, unlike the snapshot: this exists to deliver a probe that
    // outlasts the snapshot's timeout.
    Stream.mapEffect((editors) =>
      resolveEditorConfig(editors, launcher.resolveFileManagerRevealKind()),
    ),
    Stream.filter(
      (editorConfig) =>
        editorConfig.availableEditors.join() !== config.availableEditors.join() ||
        editorConfig.shellRevealInFileManagerKind !== config.shellRevealInFileManagerKind,
    ),
    Stream.map((editorConfig) => ({ type: "editorsResolved" as const, editorConfig })),
  );

  const lateRemoteOpenTargets = Stream.fromEffect(remoteOpenTargets.resolveTargets()).pipe(
    Stream.filter(
      (targets) => JSON.stringify(targets) !== JSON.stringify(config.remoteOpenTargets ?? []),
    ),
    Stream.map((targets) => ({ type: "remoteOpenTargetsResolved" as const, targets })),
  );

  const lateDirectEndpoints = Stream.fromEffect(directEndpoints.resolve()).pipe(
    Stream.catchCause(() => Stream.empty),
    Stream.map((endpoints) => ({ type: "directEndpointsResolved" as const, endpoints })),
  );

  return Stream.merge(
    liveUpdates,
    Stream.merge(lateEditorConfig, Stream.merge(lateRemoteOpenTargets, lateDirectEndpoints)),
  ).pipe(
    Stream.mapAccum(
      (): ClientServerConfig => config,
      (current, event): readonly [ClientServerConfig, ReadonlyArray<ServerConfigStreamEvent>] => {
        switch (event.type) {
          case "editorsResolved": {
            const {
              availableEditors: _editors,
              shellRevealInFileManager: _reveal,
              shellRevealInFileManagerKind: _revealKind,
              ...rest
            } = current;
            const next = { ...rest, ...event.editorConfig };
            return [next, [{ version: 1, type: "snapshot", config: next }]];
          }
          case "remoteOpenTargetsResolved": {
            const next = { ...current, remoteOpenTargets: event.targets };
            return [next, [{ version: 1, type: "snapshot", config: next }]];
          }
          case "directEndpointsResolved": {
            if (JSON.stringify(current.directEndpoints ?? []) === JSON.stringify(event.endpoints)) {
              return [current, []];
            }
            const next = { ...current, directEndpoints: event.endpoints };
            return [next, [{ version: 1, type: "snapshot", config: next }]];
          }
          case "keybindingsUpdated":
            return [{ ...current, ...event.payload }, [event]];
          case "providerStatuses":
            return [{ ...current, providers: event.payload.providers }, [event]];
          case "settingsUpdated":
            return [{ ...current, settings: event.payload.settings }, [event]];
          // Themes and usage-limit sources survive snapshots because snapshots never include them.
          default:
            return [current, [event]];
        }
      },
    ),
  );
};

// Discoveries run side by side so the slowest one, not their sum, bounds the
// server config snapshot. Each degrades on timeout rather than failing it.
export const resolveOpenDiscoveryForConfig = <T, D, E1, R1, E2, R2, E3, R3, E4, R4>(discovery: {
  readonly editors: Effect.Effect<ReadonlyArray<EditorId>, E1, R1>;
  readonly fileManagerRevealKind: Effect.Effect<FileManagerRevealKind | undefined, E2, R2>;
  readonly remoteOpenTargets: Effect.Effect<ReadonlyArray<T>, E3, R3>;
  readonly directEndpoints: Effect.Effect<ReadonlyArray<D>, E4, R4>;
}) =>
  Effect.all(
    {
      editorConfig: resolveAvailableEditorsForConfig(discovery.editors).pipe(
        Effect.flatMap((availableEditors) =>
          resolveEditorConfig(
            availableEditors,
            resolveFileManagerRevealKindForConfig(discovery.fileManagerRevealKind),
          ),
        ),
      ),
      // Same discovery-with-timeout treatment as editors: a slow probe must
      // not stall server.getConfig, so it degrades to an empty list.
      remoteOpenTargets: resolveAvailableEditorsForConfig(discovery.remoteOpenTargets),
      directEndpoints: resolveAvailableEditorsForConfig(discovery.directEndpoints),
    },
    { concurrency: "unbounded" },
  ).pipe(Effect.map(({ editorConfig, ...endpoints }) => ({ ...editorConfig, ...endpoints })));
// A failed scan leaves no cwd snapshot, so a client without the machine catalog gets it
// as a pending snapshot, which it shows while it retries the scan.
function workspaceSnapshotOrCatalog(
  provider: ServerProvider,
  cwd: string,
  catalogOnDemand: boolean,
) {
  const snapshots = (provider.workspaceSnapshots ?? []).filter((snapshot) => snapshot.cwd === cwd);
  if (snapshots.length > 0 || !catalogOnDemand) return snapshots;
  return [
    {
      cwd,
      checkedAt: provider.checkedAt,
      slashCommands: provider.slashCommands,
      slashCommandsPending: true,
      skills: provider.skills,
    },
  ];
}

// What an on-demand catalog client keeps of the machine catalog: full entries come from the
// cwd snapshot it fetches, and skill names and labels keep skill links working without one.
function machineCatalogNames(provider: Pick<ServerProvider, "slashCommands" | "skills">) {
  return {
    slashCommands: provider.slashCommands.map(({ name }) => ({ name })),
    skills: provider.skills.map(({ description: _d, shortDescription: _s, ...skill }) => skill),
  };
}

// Stable across restarts, so a client's cached lists stay current until the catalog changes.
// It covers the full entries: a changed description or input hint must reach the client too.
const machineCatalogDigest = (provider: Pick<ServerProvider, "slashCommands" | "skills">) =>
  NodeCrypto.createHash("sha256")
    .update(JSON.stringify([provider.slashCommands, provider.skills]))
    .digest("hex")
    .slice(0, 16);

// Names, or the digest that stands for them, still change the config when the machine catalog
// does, so the client refetches its cwd snapshot.
function withoutWorkspaceSnapshots(
  providers: ReadonlyArray<ServerProvider>,
  catalogsPerCwd: ReadonlySet<string> = new Set(),
  catalogDigests = false,
): ServerProvider[] {
  return providers.map(({ workspaceSnapshots: _workspaceSnapshots, ...provider }) => {
    if (!catalogsPerCwd.has(provider.instanceId)) return provider;
    return catalogDigests
      ? {
          ...provider,
          slashCommands: [],
          skills: [],
          catalogDigest: machineCatalogDigest(provider),
        }
      : { ...provider, ...machineCatalogNames(provider) };
  });
}

// Deltas are taken from the list this client last received, which a late snapshot replaces.
const withProviderStatusDeltas = (sent: ReadonlyArray<ServerProvider>) =>
  Stream.mapAccum(
    () => sent,
    (
      previous,
      event: ServerConfigStreamEvent,
    ): readonly [ReadonlyArray<ServerProvider>, ReadonlyArray<ServerConfigStreamEvent>] => {
      if (event.type === "snapshot") return [event.config.providers, [event]];
      if (event.type !== "providerStatuses") return [previous, [event]];
      const { providers } = event.payload;
      return [
        providers,
        [
          {
            version: 1,
            type: "providerStatusDeltas",
            payload: { providers: serverProviderDeltas(previous, providers) },
          },
        ],
      ];
    },
  );

const PROVIDER_STATUS_DEBOUNCE_MS = 200;

export const makeServerConfigHandlers = ({
  settingsClient,
  projectService,
  managedFolders,
  eventLoopMonitor,
  deviceHostContext,
  usageLimitSources,
  keybindings,
  featureFlags,
  environmentTheme,
  externalLauncher,
  remoteOpenTargets,
  directEndpoints,
  providerRegistry,
  providerInstances,
  config,
  serverSettings,
  hostEnvironment,
  secretResolver,
  serverEnvironment,
  serverAuth,
  hostResources,
}: {
  readonly settingsClient: ServerSettings.SettingsClient;
  readonly projectService: ProjectService.ProjectService["Service"];
  readonly managedFolders: ManagedProjectFolders.ManagedProjectFolders["Service"];
  readonly eventLoopMonitor: Context.Service.Shape<typeof EventLoopMonitor.EventLoopMonitor>;
  readonly deviceHostContext: Context.Context<
    Effect.Services<ReturnType<typeof remoteSshDeviceHosts>>
  >;
  readonly usageLimitSources: UsageLimitSources.UsageLimitSources["Service"];
  readonly keybindings: Keybindings.Keybindings["Service"];
  readonly featureFlags: FeatureFlags.FeatureFlags["Service"];
  readonly environmentTheme: EnvironmentTheme.EnvironmentThemeService["Service"];
  readonly externalLauncher: ExternalLauncher.ExternalLauncher["Service"];
  readonly remoteOpenTargets: RemoteOpenTargets.RemoteOpenTargets["Service"];
  readonly directEndpoints: DirectEndpoints.DirectEndpoints["Service"];
  readonly providerRegistry: ProviderRegistry.ProviderRegistry["Service"];
  readonly providerInstances: ProviderInstanceRegistry.ProviderInstanceRegistry["Service"];
  readonly config: ServerConfig.ServerConfig["Service"];
  readonly serverSettings: ServerSettings.ServerSettingsService["Service"];
  readonly hostEnvironment: Context.Service.Shape<typeof HostProcess.Environment>;
  readonly secretResolver: SecretResolver.SecretResolver["Service"];
  readonly serverEnvironment: ServerEnvironment.ServerEnvironment["Service"];
  readonly serverAuth: EnvironmentAuth.EnvironmentAuth["Service"];
  readonly hostResources: HostResources.HostResources["Service"];
}) => {
  const loadServerConfig = Effect.fn("ws.loadServerConfig")(function* (options: {
    readonly usageLimitsCommand: boolean;
    readonly workspaceSnapshotsOnDemand: boolean;
    readonly deferNetworkDiscovery: boolean;
    readonly catalogsPerCwd?: ReadonlySet<string>;
    readonly catalogDigests?: boolean;
  }) {
    const keybindingsConfig = yield* keybindings.loadConfigState;
    const currentProviders = yield* providerRegistry.getProviders;
    const commandProviders = options.usageLimitsCommand
      ? withUsageLimitsCommands(currentProviders, yield* usageLimitSources.current)
      : currentProviders;
    const providers = options.workspaceSnapshotsOnDemand
      ? withoutWorkspaceSnapshots(commandProviders, options.catalogsPerCwd, options.catalogDigests)
      : commandProviders;
    const settings = ServerSettings.redactServerSettingsForClient(
      yield* serverSettings.getSettings,
      settingsClient,
    );
    const environment = yield* serverEnvironment.getDescriptor;
    const auth = yield* serverAuth.getDescriptor();
    const scratchWorkspaceRoot = yield* managedFolders.scratchRoot;
    const lastEventLoopStall = yield* eventLoopMonitor.latestNoticeableStall;
    const discovery = yield* resolveOpenDiscoveryForConfig({
      editors: externalLauncher.resolveAvailableEditors(),
      fileManagerRevealKind: externalLauncher.resolveFileManagerRevealKind(),
      remoteOpenTargets: options.deferNetworkDiscovery
        ? Effect.succeed([])
        : remoteOpenTargets.resolveTargets(),
      directEndpoints: options.deferNetworkDiscovery
        ? directEndpoints.resolveAvailable()
        : directEndpoints.resolve(),
    });

    return {
      environment,
      auth,
      cwd: config.cwd,
      hostname: yield* HostProcess.Hostname,
      keybindingsConfigPath: config.keybindingsConfigPath,
      keybindings: keybindingsConfig.keybindings,
      issues: keybindingsConfig.issues,
      providers,
      ...discovery,
      observability: {
        logsDirectoryPath: config.logsDir,
        localTracingEnabled: true,
        ...(config.otlpTracesUrl !== undefined
          ? {
              otlpTracesUrl: config.otlpTracesUrl,
              otlpTracesSource: config.otlpTracesSource,
              otlpTracesVariable: config.otlpTracesVariable,
            }
          : {}),
        otlpTracesEnabled: config.otlpTracesUrl !== undefined,
        ...(config.otlpMetricsUrl !== undefined
          ? {
              otlpMetricsUrl: config.otlpMetricsUrl,
              otlpMetricsSource: config.otlpMetricsSource,
              otlpMetricsVariable: config.otlpMetricsVariable,
            }
          : {}),
        otlpMetricsEnabled: config.otlpMetricsUrl !== undefined,
        ...(config.otlpLogsUrl !== undefined
          ? {
              otlpLogsUrl: config.otlpLogsUrl,
              otlpLogsSource: config.otlpLogsSource,
              otlpLogsVariable: config.otlpLogsVariable,
            }
          : {}),
        otlpLogsEnabled: config.otlpLogsUrl !== undefined,
        relayTracingAllowed: RelayTracing.allowedFor(hostEnvironment, serverSettings.managedPolicy),
      },
      settings,
      ...(serverSettings.managedPolicy === undefined
        ? {}
        : { managedPolicy: serverSettings.managedPolicy }),
      shellResumeCompletionMarker: true,
      shellThreadFamilies: true,
      threadLinkMetadata: true,
      shellOlderSettled: true,
      threadResumeCompletionMarker: true,
      threadSnapshotPagination: true,
      threadFind: true,
      threadFindProgressive: true,
      secretProviderSettings: BUILT_IN_SECRET_PROVIDER_DRIVER_LIST.length > 0,
      secretReferences: true,
      secretRequestReferences: true,
      featureFlags: {
        secretProviders: featureFlags.secretProviders,
        tanstackSource: featureFlags.tanstackSource,
      },
      ...Option.match(scratchWorkspaceRoot, {
        onNone: () => ({}),
        onSome: (root) => ({ scratchWorkspaceRoot: root }),
      }),
      newProjectsRoot: managedFolders.namedProjectsRoot,
      ...(lastEventLoopStall === undefined ? {} : { lastEventLoopStall }),
      serverTime: DateTime.formatIso(yield* DateTime.now),
    };
  });

  return {
    [WS_METHODS.serverGetConfig]: (_input) =>
      loadServerConfig({
        usageLimitsCommand: false,
        workspaceSnapshotsOnDemand: false,
        deferNetworkDiscovery: false,
      }),

    [WS_METHODS.serverRefreshProviders]:
      /* Request instrumentation already owns the span; keep this helper in that context. */
      Effect.fnUntraced(function* (input) {
        if (input.modelCatalogOnly === true) {
          yield* providerRegistry.refreshModelCatalog;
          return { providers: [] };
        }
        if (input.limitsOnly === true) {
          yield* Effect.all(
            [
              input.instanceId === undefined ? usageLimitSources.refresh : Effect.void,
              providerRegistry.refreshUsageLimits(input.instanceId),
            ],
            { concurrency: "unbounded", discard: true },
          );
          return { providers: [] };
        }
        if (input.refreshModels) {
          yield* providerRegistry.invalidateModelCaches({
            instanceId: input.instanceId,
            cwd: input.cwd,
            fresh: input.fresh,
          });
        }
        if (input.reloadSecrets === true && input.instanceId === undefined) {
          yield* invalidateSettingsSecrets(secretResolver, serverSettings.getSettings);
        }
        // Await refresh; RPC scope closure would interrupt a fork before the hub answered.
        if (input.instanceId === undefined) {
          yield* usageLimitSources.refresh;
        }
        let providers = yield* input.cwd !== undefined && input.instanceId !== undefined
          ? providerRegistry.refreshWorkspaceSnapshot({
              instanceId: input.instanceId,
              cwd: input.cwd,
              scanCwd: yield* projectService.workspaceScanDirectory(input.cwd),
              fresh: input.fresh === true,
            })
          : input.reloadSecrets === true
            ? providerRegistry.reloadSecretsAndRefresh(input.instanceId)
            : input.instanceId !== undefined
              ? providerRegistry.refreshInstance(input.instanceId)
              : providerRegistry.refresh();
        if (input.refreshModels) {
          const instances = yield* providerInstances.listInstances;
          for (const instance of instances) {
            if (
              !instance.refreshModels ||
              (input.instanceId !== undefined && input.instanceId !== instance.instanceId) ||
              !providers.some(
                (provider) =>
                  provider.instanceId === instance.instanceId &&
                  provider.enabled &&
                  provider.installed,
              )
            )
              continue;
            yield* instance.refreshModels().pipe(
              Effect.mapError(
                (error) =>
                  new ProviderSetupError({
                    instanceId: instance.instanceId,
                    operation: "refresh-models",
                    detail: error.detail,
                  }),
              ),
            );
            providers = yield* providerRegistry.refreshInstance(instance.instanceId);
          }
        }
        const { instanceId, cwd } = input;
        if (input.omitProviders === true && (instanceId === undefined || cwd === undefined)) {
          return { providers: [] };
        }
        if (input.workspaceSnapshotsOnDemand !== true) return { providers };
        const commandProviders =
          input.usageLimitsCommand === true
            ? withUsageLimitsCommands(providers, yield* usageLimitSources.current)
            : providers;
        if (instanceId === undefined || cwd === undefined) {
          return { providers: withoutWorkspaceSnapshots(commandProviders) };
        }
        const catalogOnDemand =
          input.providerCatalogsOnDemand === true &&
          (yield* providerInstances.getInstance(instanceId))?.snapshotForCwd !== undefined;
        return {
          providers: commandProviders
            .filter((provider) => provider.instanceId === instanceId)
            .map((provider) => {
              const catalog =
                catalogOnDemand && input.machineCatalog === true
                  ? machineCatalogNames(provider)
                  : undefined;
              return {
                ...provider,
                // Callers read only the cwd snapshot; the config stream carries the rest.
                models: [],
                slashCommands: catalog?.slashCommands ?? [],
                skills: catalog?.skills ?? [],
                ...(catalog === undefined ? {} : { catalogDigest: machineCatalogDigest(provider) }),
                workspaceSnapshots: workspaceSnapshotOrCatalog(provider, cwd, catalogOnDemand),
              };
            }),
        };
      }),
    [WS_METHODS.serverGetProviderRuntimeModeLimits]: Effect.fnUntraced(function* (input) {
      return {
        limits: yield* providerRegistry.runtimeModeLimits({
          instanceId: input.instanceId,
          scanCwd: yield* projectService.workspaceScanDirectory(input.cwd),
        }),
      };
    }),

    [WS_METHODS.serverUpsertKeybinding]:
      /* Request instrumentation already owns the span; keep this helper in that context. */
      Effect.fnUntraced(function* (rule) {
        return yield* keybindings.upsertKeybindingRule(rule);
      }),
    [WS_METHODS.serverRemoveKeybinding]:
      /* Request instrumentation already owns the span; keep this helper in that context. */
      Effect.fnUntraced(function* (rule) {
        return yield* keybindings.removeKeybindingRule(rule);
      }),

    [WS_METHODS.serverGetSettings]: (_input) =>
      Effect.map(serverSettings.getSettings, (settings) =>
        ServerSettings.redactServerSettingsForClient(settings, settingsClient),
      ),
    [WS_METHODS.serverUpdateSettings]:
      /* Request instrumentation already owns the span; keep this helper in that context. */
      Effect.fnUntraced(function* ({ patch, providerInstanceMutation }) {
        const deviceHosts = patch.deviceHosts
          ? yield* remoteSshDeviceHosts(patch.deviceHosts).pipe(Effect.provide(deviceHostContext))
          : undefined;
        const nextPatch = { ...patch, ...(deviceHosts ? { deviceHosts } : {}) };
        const settings = yield* providerInstanceMutation === undefined
          ? serverSettings.updateSettings(nextPatch)
          : serverSettings.updateProviderInstance(providerInstanceMutation, nextPatch);
        return ServerSettings.redactServerSettingsForClient(settings, settingsClient);
      }),

    [WS_METHODS.subscribeServerConfig]: (input) =>
      Stream.unwrap(
        Effect.gen(function* () {
          const usageLimitsCommand = input.usageLimitsCommand === true;
          const workspaceSnapshotsOnDemand = input.workspaceSnapshotsOnDemand === true;
          // Only providers that can scan a cwd answer the client's on-demand catalog fetch.
          // Read per update, since a replaced instance can change that.
          const currentCatalogsPerCwd =
            workspaceSnapshotsOnDemand && input.providerCatalogsOnDemand === true
              ? providerInstances.listInstances.pipe(
                  Effect.map(
                    (instances) =>
                      new Set(
                        instances
                          .filter((instance) => instance.snapshotForCwd !== undefined)
                          .map((instance) => instance.instanceId),
                      ),
                  ),
                )
              : Effect.succeed(new Set<string>());
          const catalogDigests = input.providerCatalogDigests === true;
          // Buffer changes through discovery and the initial snapshot's send.
          const keybindingsChanges = yield* keybindings.subscribeChanges;
          const settingsChanges = yield* serverSettings.subscribeChanges;
          const remoteTargets = yield* Effect.forkScoped(remoteOpenTargets.resolveTargets(), {
            startImmediately: true,
          });
          const directResult = yield* Effect.forkScoped(
            directEndpoints
              .resolve()
              .pipe(Effect.catchCause(() => directEndpoints.resolveAvailable())),
            { startImmediately: true },
          );
          const config = yield* loadServerConfig({
            usageLimitsCommand,
            workspaceSnapshotsOnDemand,
            deferNetworkDiscovery: true,
            catalogsPerCwd: yield* currentCatalogsPerCwd,
            catalogDigests,
          });
          const keybindingsUpdates = keybindingsChanges.pipe(
            Stream.map((event) => ({
              version: 1 as const,
              type: "keybindingsUpdated" as const,
              payload: {
                keybindings: event.keybindings,
                issues: event.issues,
              },
            })),
          );
          const providerStatuses = Stream.zipLatestWith(
            // Seed the changes-only stream so early source refreshes pair with current providers.
            Stream.concat(
              Stream.fromEffect(providerRegistry.getProviders),
              providerRegistry.streamChanges,
            ),
            usageLimitSources.streamChanges.pipe(
              Stream.changesWith(usageLimitsCommand ? sameUsageLimitCommandCoverage : () => true),
            ),
            (providers, sources) =>
              usageLimitsCommand ? withUsageLimitsCommands(providers, sources) : providers,
          ).pipe(
            // Stripped before the de-dupe below, so snapshot-only changes send nothing.
            Stream.mapEffect((commandProviders) =>
              workspaceSnapshotsOnDemand
                ? currentCatalogsPerCwd.pipe(
                    Effect.map((catalogsPerCwd) =>
                      withoutWorkspaceSnapshots(commandProviders, catalogsPerCwd, catalogDigests),
                    ),
                  )
                : Effect.succeed(commandProviders),
            ),
            // Compare initial paired values with the snapshot; blindly dropping them loses changes between snapshot and subscription.
            (updates) => Stream.concat(rpcInitialItems([config.providers]), updates),
            Stream.changesWith(
              (previous, next) => JSON.stringify(previous) === JSON.stringify(next),
            ),
            Stream.drop(1),
            Stream.map((providers) => ({
              version: 1 as const,
              type: "providerStatuses" as const,
              payload: { providers },
            })),
            Stream.debounce(Duration.millis(PROVIDER_STATUS_DEBOUNCE_MS)),
          );
          // Gate capability-specific events; older clients reject them and lose their config subscription.
          const environmentThemeUpdates =
            input.environmentThemes === true
              ? environmentTheme.streamChanges.pipe(
                  Stream.map((themes) => ({
                    version: 1 as const,
                    type: "environmentThemesUpdated" as const,
                    payload: { themes },
                  })),
                )
              : Stream.empty;
          const usageLimitSourceUpdates =
            input.usageLimitSources === true
              ? usageLimitSources.streamChanges.pipe(
                  Stream.map((sources) => ({
                    version: 1 as const,
                    type: "usageLimitSourcesUpdated" as const,
                    payload: { sources },
                  })),
                )
              : Stream.empty;
          const hostPressureUpdates =
            input.hostPressure === true
              ? hostResources.pressure.pipe(
                  Stream.map((payload) => ({
                    version: 1 as const,
                    type: "hostPressureUpdated" as const,
                    payload,
                  })),
                )
              : Stream.empty;
          const settingsUpdates = settingsChanges.pipe(
            Stream.map((settings) =>
              ServerSettings.redactServerSettingsForClient(settings, settingsClient),
            ),
            Stream.map((settings) => ({
              version: 1 as const,
              type: "settingsUpdated" as const,
              payload: { settings },
            })),
          );

          const liveUpdates = Stream.merge(
            keybindingsUpdates,
            Stream.merge(
              providerStatuses,
              Stream.merge(
                settingsUpdates,
                Stream.merge(
                  environmentThemeUpdates,
                  Stream.merge(usageLimitSourceUpdates, hostPressureUpdates),
                ),
              ),
            ),
          );

          const remoteResult = yield* Effect.sync(() => remoteTargets.pollUnsafe());
          const initialConfig =
            remoteResult?._tag === "Success"
              ? { ...config, remoteOpenTargets: remoteResult.value }
              : config;
          const updates = withLateConfigDiscovery(
            initialConfig,
            liveUpdates,
            externalLauncher,
            {
              resolveTargets: () => Fiber.join(remoteTargets),
            },
            { resolve: () => Fiber.join(directResult) },
          );
          return Stream.concat(
            rpcInitialItems([
              { version: 1 as const, type: "snapshot" as const, config: initialConfig },
            ]),
            input.providerStatusDeltas === true
              ? updates.pipe(withProviderStatusDeltas(initialConfig.providers))
              : updates,
          );
        }),
      ),
  } satisfies Partial<WsRpcHandlers>;
};
