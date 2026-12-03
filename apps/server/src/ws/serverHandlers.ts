import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import { rpcInitialItems } from "../rpcInitialItems.ts";
import {
  type AuthSessionId,
  RelayClientInstallFailedError,
  type RelayClientInstallProgressEvent,
  type ServerLifecycleStreamEvent,
  RpcClientId,
  WS_METHODS,
} from "@t3tools/contracts";
import type * as ServerConfig from "../config.ts";
import type * as SecretCheck from "../secrets/SecretCheck.ts";
import * as ServerSelfUpdate from "../cloud/selfUpdate.ts";
import type * as NpmRelease from "../cloud/npmRelease.ts";
import type * as ServerLifecycleEvents from "../serverLifecycleEvents.ts";
import type * as DatabaseStorage from "../persistence/DatabaseStorage.ts";
import type * as StorageCleanup from "../storageCleanup.ts";
import type * as BackgroundPolicy from "../background/BackgroundPolicy.ts";
import type * as ProcessDiagnostics from "../diagnostics/ProcessDiagnostics.ts";
import type * as ProcessResourceMonitor from "../diagnostics/ProcessResourceMonitor.ts";
import type * as ResourceTelemetry from "../resourceTelemetry/ResourceTelemetry.ts";
import type * as HostResources from "../resourceTelemetry/HostResources.ts";
import type * as UsageService from "../usage/UsageService.ts";
import * as TraceDiagnostics from "../diagnostics/TraceDiagnostics.ts";
import type * as TriageService from "../triage/TriageService.ts";
import type * as SourceControlDiscovery from "../sourceControl/SourceControlDiscovery.ts";
import type * as OtlpEndpointCheck from "../observability/OtlpEndpointCheck.ts";
import type * as TextGenerators from "../textGeneration/TextGenerators.ts";
import type * as RelayClient from "@t3tools/shared/relayClient";
import type { WsRpcHandlers } from "./rpcHandlers.ts";

export const makeServerHandlers = ({
  currentSessionId,
  usage,
  serverSelfUpdate,
  npmRelease,
  config,
  lifecycleEvents,
  storageCleanup,
  databaseStorage,
  backgroundPolicy,
  rpcClientIds,
  sourceControlDiscovery,
  secretCheck,
  otlpEndpointCheck,
  textGenerators,
  processDiagnostics,
  triage,
  hostResources,
  processResourceMonitor,
  resourceTelemetry,
  relayClient,
}: {
  readonly currentSessionId: AuthSessionId;
  readonly usage: UsageService.UsageService["Service"];
  readonly serverSelfUpdate: ServerSelfUpdate.ServerSelfUpdate["Service"];
  readonly npmRelease: NpmRelease.NpmRelease["Service"];
  readonly config: ServerConfig.ServerConfig["Service"];
  readonly lifecycleEvents: ServerLifecycleEvents.ServerLifecycleEvents["Service"];
  readonly storageCleanup: StorageCleanup.StorageCleanup["Service"];
  readonly databaseStorage: DatabaseStorage.DatabaseStorage["Service"];
  readonly backgroundPolicy: BackgroundPolicy.BackgroundPolicy["Service"];
  readonly rpcClientIds: Ref.Ref<Set<RpcClientId>>;
  readonly sourceControlDiscovery: SourceControlDiscovery.SourceControlDiscovery["Service"];
  readonly secretCheck: SecretCheck.SecretCheck["Service"];
  readonly otlpEndpointCheck: OtlpEndpointCheck.OtlpEndpointCheck["Service"];
  readonly textGenerators: TextGenerators.TextGenerators["Service"];
  readonly processDiagnostics: ProcessDiagnostics.ProcessDiagnostics["Service"];
  readonly triage: TriageService.TriageService["Service"];
  readonly hostResources: HostResources.HostResources["Service"];
  readonly processResourceMonitor: ProcessResourceMonitor.ProcessResourceMonitor["Service"];
  readonly resourceTelemetry: ResourceTelemetry.ResourceTelemetry["Service"];
  readonly relayClient: RelayClient.RelayClient["Service"];
}) => {
  return {
    [WS_METHODS.serverProbe]: (_input) =>
      Effect.map(DateTime.now, (now) => ({ serverTime: DateTime.formatIso(now) })),

    [WS_METHODS.serverUpdateServer]: (input) => serverSelfUpdate.update(input),
    [WS_METHODS.serverGetNpmRelease]: (input) => npmRelease.get(input),
    [WS_METHODS.serverUpdateServerWithProgress]: (input) =>
      ServerSelfUpdate.updateProgressStream(serverSelfUpdate, input),
    [WS_METHODS.serverCommitDesktopUpdate]: (input) =>
      serverSelfUpdate.commitDesktopUpdate(input.requestId),

    [WS_METHODS.serverRunStorageCleanup]: () => storageCleanup.runNow,
    [WS_METHODS.serverGetStorageCleanupReport]: () => storageCleanup.reports,
    [WS_METHODS.serverGetDatabaseStorage]: () => databaseStorage.status,
    [WS_METHODS.serverReclaimDatabaseSpace]: () => databaseStorage.requestReclaim,

    [WS_METHODS.serverDiscoverSourceControl]: (_input) => sourceControlDiscovery.discover,
    [WS_METHODS.serverCheckSecretSource]: (input) => secretCheck.check(input.source),
    [WS_METHODS.serverGetTraceDiagnostics]: (_input) =>
      TraceDiagnostics.readTraceDiagnostics({
        traceFilePath: config.serverTracePath,
        maxFiles: config.traceMaxFiles,
      }),
    [WS_METHODS.serverGetProcessDiagnostics]: (_input) => processDiagnostics.read,
    [WS_METHODS.serverGetHostResources]: (_input) => hostResources.read,
    [WS_METHODS.serverGetProcessResourceHistory]: (input) =>
      processResourceMonitor.readHistory(input),
    [WS_METHODS.serverGetResourceTelemetryHistory]: (input) => resourceTelemetry.readHistory(input),
    [WS_METHODS.serverGetUsageSummary]: (input) => usage.readSummary(input),
    [WS_METHODS.serverRefreshUsageRates]: (_input) => usage.refreshRates,
    [WS_METHODS.serverRetryResourceTelemetry]: (_input) => resourceTelemetry.retry,
    [WS_METHODS.serverCheckOtlpEndpoint]: (input) => otlpEndpointCheck.check(input),
    [WS_METHODS.serverListTextGeneratorModels]: (input) => textGenerators.listModels(input),
    [WS_METHODS.serverPrepareTriage]: (input) => triage.prepare(input),
    [WS_METHODS.serverSignalProcess]: (input) => processDiagnostics.signal(input),
    [WS_METHODS.serverReportClientActivity]: (input, metadata) =>
      Ref.update(rpcClientIds, (clientIds) => {
        const next = new Set(clientIds);
        next.add(RpcClientId.make(metadata.client.id));
        return next;
      }).pipe(
        Effect.andThen(
          backgroundPolicy.reportClientActivity(
            currentSessionId,
            RpcClientId.make(metadata.client.id),
            input,
          ),
        ),
      ),
    [WS_METHODS.cloudGetRelayClientStatus]: (_input) => relayClient.resolve,
    [WS_METHODS.cloudInstallRelayClient]: (_input) =>
      Stream.callback<RelayClientInstallProgressEvent, RelayClientInstallFailedError>((queue) =>
        relayClient
          .installWithProgress((event) => Queue.offer(queue, event).pipe(Effect.asVoid))
          .pipe(
            Effect.flatMap((status) =>
              Queue.offer(queue, {
                type: "complete",
                status,
              }),
            ),
            Effect.catchTags({
              RelayClientInstallError: (error) =>
                Queue.fail(
                  queue,
                  new RelayClientInstallFailedError({
                    reason: error.reason,
                    message: error.message,
                  }),
                ),
            }),
            Effect.andThen(Queue.end(queue)),
            Effect.forkScoped,
          ),
      ),

    [WS_METHODS.subscribeServerLifecycle]: (_input) =>
      Stream.unwrap(
        Effect.gen(function* () {
          const liveBuffer = yield* Queue.unbounded<ServerLifecycleStreamEvent>();
          yield* Effect.forkScoped(
            lifecycleEvents.stream.pipe(
              Stream.runForEach((event) => Queue.offer(liveBuffer, event)),
            ),
            { startImmediately: true },
          );
          const snapshot = yield* lifecycleEvents.snapshot;
          const snapshotEvents = Array.from(snapshot.events).toSorted(
            (left, right) => left.sequence - right.sequence,
          );
          const liveEvents = Stream.fromQueue(liveBuffer).pipe(
            Stream.filter((event) => event.sequence > snapshot.sequence),
          );
          return Stream.concat(rpcInitialItems(snapshotEvents), liveEvents);
        }),
      ),

    [WS_METHODS.subscribeResourceTelemetry]: (_input) =>
      Stream.unwrap(
        Effect.map(resourceTelemetry.subscribe, ({ latest, changes }) =>
          Stream.concat(Stream.make(latest), changes),
        ),
      ),
  } satisfies Partial<WsRpcHandlers>;
};
