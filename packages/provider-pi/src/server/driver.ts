// User-wide ~/.pi/agent state makes continuation identity use default instance grouping.
import {
  PROVIDER_WORKSPACE_SNAPSHOT_TTL_MS,
  ProviderDriverKind,
  type ServerProvider,
} from "@t3tools/contracts";
import { PiSettings } from "../settings.ts";
import type * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ProviderLatestVersions from "@t3tools/provider-core/server/ProviderLatestVersions";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import { piUsageReader } from "./usage.ts";
import { makePiTextGeneration } from "./textGeneration.ts";
import { PiAdapterV2Driver, type PiAdapterV2DriverEnv } from "./adapter.ts";
import { ProviderDriverError } from "@t3tools/provider-core/server/errors";
import {
  buildInitialPiProviderSnapshot,
  checkPiProviderStatus,
  discoverPiCommandsForCwd,
  enrichPiSnapshot,
} from "./status.ts";
import type { PiDiscoveredCommands } from "./commands.ts";
import { makeManagedServerProvider } from "@t3tools/provider-core/server/managedProvider";
import {
  defaultProviderContinuationIdentity,
  type ProviderDriver,
  type ProviderInstance,
} from "@t3tools/provider-core/server/driver";
import type { ServerProviderDraft } from "@t3tools/provider-core/server/snapshotProbe";
import { mergeProviderInstanceEnvironment } from "@t3tools/provider-core/server/instanceEnvironment";
import {
  makeCachedProviderMaintenanceResolution,
  makePackageManagedProviderMaintenanceResolver,
  resolveProviderMaintenanceCapabilitiesEffect,
} from "@t3tools/provider-core/server/maintenanceResolver";
import {
  haveProviderSnapshotSettingsChanged,
  makeProviderSnapshotSettingsSource,
  type ProviderSnapshotSettings,
} from "@t3tools/provider-core/server/snapshotSettings";

const decodePiSettings = Schema.decodeSync(PiSettings);

const DRIVER_KIND = ProviderDriverKind.make("pi");
const MAX_COMMAND_CATALOGS = 17;
const UPDATE = makePackageManagedProviderMaintenanceResolver({
  provider: DRIVER_KIND,
  npmPackageName: "@earendil-works/pi-coding-agent",
  mise: { tool: "pi" },
  nativeUpdate: { args: ["update", "--self"] },
});

export type PiDriverEnv =
  | PiAdapterV2DriverEnv
  | ProviderHost.ProviderHost
  | ChildProcessSpawner.ChildProcessSpawner
  | FileSystem.FileSystem
  | HttpClient.HttpClient
  | ProviderLatestVersions.ProviderLatestVersions
  | Path.Path;

const withInstanceIdentity =
  (input: {
    readonly instanceId: ProviderInstance["instanceId"];
    readonly displayName: string | undefined;
    readonly accentColor: string | undefined;
    readonly continuationGroupKey: string;
  }) =>
  (snapshot: ServerProviderDraft): ServerProvider => ({
    ...snapshot,
    instanceId: input.instanceId,
    driver: DRIVER_KIND,
    ...(input.displayName ? { displayName: input.displayName } : {}),
    ...(input.accentColor ? { accentColor: input.accentColor } : {}),
    continuation: { groupKey: input.continuationGroupKey },
  });

export const PiDriver: ProviderDriver<PiSettings, PiDriverEnv, Path.Path> = {
  driverKind: DRIVER_KIND,
  metadata: {
    displayName: "Pi",
    supportsMultipleInstances: true,
  },
  usage: piUsageReader,
  configSchema: PiSettings,
  defaultConfig: (): PiSettings => decodePiSettings({}),
  create: Effect.fn("PiDriver.create")(function* ({
    instanceId,
    displayName,
    accentColor,
    environment,
    enabled,
    config,
  }) {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const fileSystem = yield* FileSystem.FileSystem;
    const pathService = yield* Path.Path;
    const httpClient = yield* HttpClient.HttpClient;
    const latestVersions = yield* ProviderLatestVersions.ProviderLatestVersions;
    const host = yield* ProviderHost.ProviderHost;
    // Pi runs extensions' session_start in its cwd; the server's cwd is $HOME on packaged desktop.
    const probeCwd = pathService.join(host.paths.providerStatusCacheDir, "pi-status-probe");
    const processEnv = yield* mergeProviderInstanceEnvironment(environment);
    const continuationIdentity = defaultProviderContinuationIdentity({
      driverKind: DRIVER_KIND,
      instanceId,
    });
    const stampIdentity = withInstanceIdentity({
      instanceId,
      displayName,
      accentColor,
      continuationGroupKey: continuationIdentity.continuationKey,
    });
    const effectiveConfig = { ...config, enabled } satisfies PiSettings;
    const resolveMaintenance = yield* makeCachedProviderMaintenanceResolution(
      resolveProviderMaintenanceCapabilitiesEffect(UPDATE, {
        binaryPath: effectiveConfig.binaryPath,
        env: processEnv,
        npmCacheDir: pathService.join(host.paths.providerStatusCacheDir, "npm"),
      }).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, pathService),
      ),
    );

    const orchestrationAdapter = yield* PiAdapterV2Driver.create({
      instanceId,
      displayName,
      accentColor,
      environment,
      enabled,
      config,
    }).pipe(
      Effect.mapError(
        (cause) =>
          new ProviderDriverError({
            driver: DRIVER_KIND,
            instanceId,
            detail: "Failed to build Pi orchestration adapter.",
            cause,
          }),
      ),
    );
    const textGeneration = yield* makePiTextGeneration(
      effectiveConfig,
      processEnv,
      host.compatibility,
    );

    const scope = yield* Effect.scope;
    const workspaceRescans = yield* Effect.acquireRelease(
      Queue.unbounded<string, Cause.Done>(),
      Queue.end,
    );
    const commandCatalogs = new Map<
      string,
      { readonly commands: PiDiscoveredCommands; readonly checkedAt: number }
    >();
    const commandScans = new Map<string, Deferred.Deferred<PiDiscoveredCommands | undefined>>();
    const scanCommands = Effect.fn("PiDriver.scanCommands")(function* (cwd: string) {
      const checkedAt = yield* Clock.currentTimeMillis;
      const inFlight = commandScans.get(cwd);
      if (inFlight !== undefined) return inFlight;
      const completion = Deferred.makeUnsafe<PiDiscoveredCommands | undefined>();
      commandScans.set(cwd, completion);
      yield* discoverPiCommandsForCwd(effectiveConfig, processEnv, cwd).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.tap((commands) =>
          Effect.sync(() => {
            commandCatalogs.delete(cwd);
            commandCatalogs.set(cwd, { commands, checkedAt });
            const oldest = commandCatalogs.keys().next().value;
            if (commandCatalogs.size > MAX_COMMAND_CATALOGS && oldest !== undefined) {
              commandCatalogs.delete(oldest);
            }
          }),
        ),
        Effect.catch((error) =>
          Effect.logDebug("Pi command discovery failed", { errorTag: error._tag }).pipe(
            Effect.as(undefined),
          ),
        ),
        Effect.onExit((exit) =>
          Effect.sync(() => commandScans.delete(cwd)).pipe(
            Effect.andThen(Deferred.done(completion, exit)),
          ),
        ),
        Effect.tap((commands) =>
          commands !== undefined && cwd !== probeCwd
            ? Queue.offer(workspaceRescans, cwd)
            : Effect.void,
        ),
        Effect.forkIn(scope),
      );
      return completion;
    }, Effect.uninterruptible);

    const checkProvider = fileSystem.makeDirectory(probeCwd, { recursive: true }).pipe(
      Effect.ignore,
      Effect.andThen(
        checkPiProviderStatus(effectiveConfig, processEnv, probeCwd, host.compatibility),
      ),
      Effect.map((provider) =>
        stampIdentity({
          ...provider,
          ...(provider.installed ? commandCatalogs.get(probeCwd)?.commands : undefined),
        }),
      ),
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
    );

    const snapshotSettings = yield* makeProviderSnapshotSettingsSource(effectiveConfig);
    const snapshot = yield* makeManagedServerProvider<ProviderSnapshotSettings<PiSettings>>({
      resolveMaintenance,
      getSettings: snapshotSettings.getSettings,
      streamSettings: snapshotSettings.streamSettings,
      haveSettingsChanged: haveProviderSnapshotSettingsChanged,
      initialSnapshot: (settings) =>
        buildInitialPiProviderSnapshot(settings.provider).pipe(Effect.map(stampIdentity)),
      checkProvider,
      enrichSnapshot: Effect.fn("PiDriver.enrichSnapshot")(function* ({
        settings,
        snapshot: currentSnapshot,
        getSnapshot,
        publishSnapshot,
      }) {
        const commandScan =
          currentSnapshot.installed && currentSnapshot.auth.status !== "unknown"
            ? yield* scanCommands(probeCwd)
            : undefined;
        yield* resolveMaintenance().pipe(
          Effect.flatMap((maintenanceCapabilities) =>
            enrichPiSnapshot({
              snapshot: currentSnapshot,
              maintenanceCapabilities,
              enableProviderUpdateChecks: settings.enableProviderUpdateChecks,
              publishSnapshot,
            }),
          ),
          Effect.provideService(HttpClient.HttpClient, httpClient),
          Effect.provideService(ProviderLatestVersions.ProviderLatestVersions, latestVersions),
        );
        if (commandScan !== undefined) {
          const commands = yield* Deferred.await(commandScan);
          if (commands !== undefined) {
            yield* publishSnapshot({ ...(yield* getSnapshot), ...commands });
          }
        }
      }),
    }).pipe(
      Effect.mapError(
        (cause) =>
          new ProviderDriverError({
            driver: DRIVER_KIND,
            instanceId,
            detail: "Failed to build Pi snapshot.",
            cause,
          }),
      ),
    );

    // Concurrent manual refreshes share a probe. The next request still reads the current models.json.
    const refresh = yield* Effect.cachedWithTTL(snapshot.refresh, 0);
    return {
      instanceId,
      driverKind: DRIVER_KIND,
      continuationIdentity,
      displayName,
      accentColor,
      enabled,
      snapshot: { ...snapshot, refresh },
      snapshotForCwd: Effect.fn("PiDriver.snapshotForCwd")(function* (workspaceCwd) {
        const machineSnapshot = yield* snapshot.getSnapshot;
        if (!effectiveConfig.enabled) return machineSnapshot;
        const cached = commandCatalogs.get(workspaceCwd);
        const now = yield* Clock.currentTimeMillis;
        const stale =
          cached === undefined || now - cached.checkedAt >= PROVIDER_WORKSPACE_SNAPSHOT_TTL_MS;
        if (stale) yield* scanCommands(workspaceCwd);
        // Serve the current fallback so a changed catalog invalidates the client's fetched snapshot.
        return {
          ...machineSnapshot,
          ...cached?.commands,
          slashCommandsPending: false,
        };
      }),
      workspaceRescans: Stream.fromQueue(workspaceRescans),
      invalidateCaches: Effect.sync(() => {
        for (const [cwd, cached] of commandCatalogs) {
          commandCatalogs.set(cwd, { ...cached, checkedAt: -Infinity });
        }
      }),
      orchestrationAdapter,
      textGeneration,
    } satisfies ProviderInstance;
  }),
};
