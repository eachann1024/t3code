import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import {
  type AuthEnvironmentScope,
  type DiscoveredLocalServerList,
  type EnvironmentAuthorizationError,
  type TerminalMetadataStreamEvent,
  WS_METHODS,
} from "@t3tools/contracts";
import * as TerminalManager from "../terminal/Manager.ts";
import type { makePrepareTerminalLaunch } from "../workspace/restoreMissingWorktree.ts";
import { terminalOutputStream } from "../terminal/OutputProtocol.ts";
import type * as ServerBrowser from "../preview/ServerBrowser.ts";
import * as DeviceService from "../device/DeviceService.ts";
import type * as PreviewManager from "../preview/Manager.ts";
import type * as PortScanner from "../preview/PortScanner.ts";
import { threadWorkspaceRoot } from "../project/threadWorkspaceRoot.ts";
import type * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import { requiredScopeForDeviceList, rpcAuthorizationError } from "../auth/RpcAuthorization.ts";
import type { WsRpcHandlers } from "./rpcHandlers.ts";

export const makeLocalRuntimeHandlers = ({
  currentSession,
  serverBrowser,
  reportProfiles,
  deviceService,
  terminalViewerPrefix,
  terminalManager,
  prepareTerminalLaunch,
  previewManager,
  portDiscovery,
}: {
  readonly currentSession: EnvironmentAuth.AuthenticatedSession;
  readonly serverBrowser: ServerBrowser.ServerBrowser["Service"];
  readonly reportProfiles: ServerBrowser.ProfileReporter;
  readonly deviceService: DeviceService.DeviceService["Service"];
  readonly terminalViewerPrefix: string;
  readonly terminalManager: TerminalManager.TerminalManager["Service"];
  readonly prepareTerminalLaunch: Effect.Success<ReturnType<typeof makePrepareTerminalLaunch>>;
  readonly previewManager: PreviewManager.PreviewManager["Service"];
  readonly portDiscovery: PortScanner.PortDiscovery["Service"];
}) => {
  const terminalViewerId = (metadata: { readonly client: { readonly id: number } }) =>
    `${terminalViewerPrefix}:${metadata.client.id}`;

  const authorizeEffect = <A, E, R>(
    requiredScope: AuthEnvironmentScope,
    effect: Effect.Effect<A, E, R>,
  ): Effect.Effect<A, E | EnvironmentAuthorizationError, R> =>
    currentSession.scopes.includes(requiredScope)
      ? effect
      : Effect.fail(rpcAuthorizationError(requiredScope));

  return {
    [WS_METHODS.terminalOpen]: (input) =>
      prepareTerminalLaunch(input).pipe(
        Effect.flatMap((launch) =>
          terminalManager
            .open(launch.input)
            .pipe(Effect.provideService(TerminalManager.TerminalCwdRecovery, launch.recover)),
        ),
      ),
    [WS_METHODS.terminalAttach]: (input, metadata) =>
      Stream.unwrap(
        prepareTerminalLaunch(input).pipe(
          Effect.map((launch) =>
            terminalManager
              .attachOutputStream(launch.input, terminalViewerId(metadata))
              .pipe(Stream.provideService(TerminalManager.TerminalCwdRecovery, launch.recover)),
          ),
        ),
      ),
    [WS_METHODS.terminalWrite]: (input, metadata) =>
      terminalManager.write(input, terminalViewerId(metadata)),
    [WS_METHODS.terminalResize]: (input, metadata) =>
      terminalManager.resize(input, terminalViewerId(metadata)),
    [WS_METHODS.terminalClear]: (input) => terminalManager.clear(input),
    [WS_METHODS.terminalClose]: (input) => terminalManager.close(input),
    [WS_METHODS.terminalObserve]: (input) =>
      terminalOutputStream(
        (listener, registerCleanup) =>
          terminalManager.observeStream(input, listener, registerCleanup),
        (listener, registerCleanup) =>
          terminalManager.resyncStream(input, listener, registerCleanup),
      ),
    [WS_METHODS.subscribeTerminalMetadata]: (_input) =>
      Stream.callback<TerminalMetadataStreamEvent>((queue) =>
        Effect.acquireRelease(
          terminalManager.subscribeMetadata((event) => Queue.offer(queue, event)),
          (unsubscribe) => Effect.sync(unsubscribe),
        ),
      ),
    [WS_METHODS.previewOpen]: (input) => previewManager.open(input),
    [WS_METHODS.previewResize]: (input) => previewManager.resize(input),
    [WS_METHODS.previewAdjust]: (input) => previewManager.adjust(input),
    [WS_METHODS.previewClose]: (input) => previewManager.close(input),
    [WS_METHODS.previewList]: (input) => previewManager.list(input),
    [WS_METHODS.previewClearProfile]: (input) => serverBrowser.clearProfile(input.profileId),
    [WS_METHODS.previewReportProfiles]: (input) => reportProfiles(input),
    [WS_METHODS.previewReportStatus]: (input) => previewManager.reportStatus(input),
    [WS_METHODS.subscribePreviewEvents]: (_input) => previewManager.events,
    [WS_METHODS.deviceConfigure]: (input) => deviceService.configure(input),
    [WS_METHODS.deviceTestHost]: (input) => deviceService.testHost(input),
    [WS_METHODS.deviceEasAccount]: (input) => deviceService.easAccount(input),
    [WS_METHODS.deviceSimlockIdentity]: (input) => deviceService.simlockIdentity(input),
    [WS_METHODS.deviceList]: (input) =>
      input.inspectOnly && !input.updateTool
        ? deviceService.inspect
        : authorizeEffect(
            requiredScopeForDeviceList(input),
            input.updateTool
              ? deviceService.updateTool(input.updateTool)
              : input.retryHostId
                ? deviceService.retryHost(input.retryHostId)
                : deviceService.list,
          ),
    [WS_METHODS.deviceOpen]: (input) =>
      threadWorkspaceRoot(input.threadId).pipe(
        Effect.flatMap((workspaceRoot) => deviceService.open(input, { workspaceRoot })),
      ),
    [WS_METHODS.deviceClose]: (input) => deviceService.close(input),
    [WS_METHODS.deviceShutdown]: (input) => deviceService.shutdown(input),
    [WS_METHODS.deviceDetail]: (input) => deviceService.detail(input),
    [WS_METHODS.deviceAction]: (input) => deviceService.action(input),
    [WS_METHODS.subscribeDeviceState]: (_input) => DeviceService.stateStream(deviceService),
    [WS_METHODS.previewStopLocalServer]: (input) => portDiscovery.stopServer(input),
    [WS_METHODS.subscribeDiscoveredLocalServers]: (input) =>
      Stream.callback<DiscoveredLocalServerList>((queue) =>
        Effect.gen(function* () {
          const configuredUrls = input.configuredUrls ?? [];
          yield* portDiscovery.retain;
          const initial = yield* portDiscovery.scan(configuredUrls);
          const initialScannedAt = DateTime.formatIso(yield* DateTime.now);
          yield* Queue.offer(queue, {
            servers: initial,
            scannedAt: initialScannedAt,
            configuredUrlProbing: true,
          });
          yield* portDiscovery.subscribe({ configuredUrls, initialSnapshot: initial }, (servers) =>
            Effect.gen(function* () {
              const scannedAt = DateTime.formatIso(yield* DateTime.now);
              yield* Queue.offer(queue, {
                servers,
                scannedAt,
                configuredUrlProbing: true,
              });
            }),
          );
        }),
      ),
  } satisfies Partial<WsRpcHandlers>;
};
