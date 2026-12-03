import type * as PeerClientPairing from "../peer/PeerClientPairing.ts";
import type * as PeerLinkRequests from "../peer/PeerLinkRequests.ts";
import type * as PeerLinks from "../peer/PeerLinks.ts";
import type * as PeerThreadRelay from "../peer/PeerThreadRelay.ts";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import { rpcInitialItems } from "../rpcInitialItems.ts";
import {
  authScopeResponse,
  AuthAccessStreamError,
  type AuthAccessStreamEvent,
  type AuthSessionId,
  WS_METHODS,
} from "@t3tools/contracts";
import type * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import type * as PairingGrantStore from "../auth/PairingGrantStore.ts";
import type * as SessionStore from "../auth/SessionStore.ts";
import type { WsRpcHandlers } from "./rpcHandlers.ts";

function toAuthAccessStreamEvent(
  change: Exclude<
    PairingGrantStore.BootstrapCredentialChange | SessionStore.SessionCredentialChange,
    { readonly type: "connectDevicesChanged" }
  >,
  revision: number,
  currentSessionId: AuthSessionId,
): AuthAccessStreamEvent {
  switch (change.type) {
    case "pairingLinkUpserted":
      return {
        version: 1,
        revision,
        type: "pairingLinkUpserted",
        payload: { ...change.pairingLink, ...authScopeResponse(change.pairingLink.scopes) },
      };
    case "pairingLinkRemoved":
      return {
        version: 1,
        revision,
        type: "pairingLinkRemoved",
        payload: { id: change.id },
      };
    case "clientUpserted":
      return {
        version: 1,
        revision,
        type: "clientUpserted",
        payload: {
          ...change.clientSession,
          ...authScopeResponse(change.clientSession.scopes),
          current: change.clientSession.sessionId === currentSessionId,
        },
      };
    case "clientRemoved":
      return {
        version: 1,
        revision,
        type: "clientRemoved",
        payload: { sessionId: change.sessionId },
      };
  }
}

export const makeAccessHandlers = ({
  currentSession,
  currentSessionId,
  peerLinks,
  peerLinkRequests,
  peerThreadRelay,
  peerClientPairing,
  serverAuth,
  bootstrapCredentials,
  sessions,
}: {
  readonly currentSession: EnvironmentAuth.AuthenticatedSession;
  readonly currentSessionId: AuthSessionId;
  readonly peerLinks: PeerLinks.PeerLinks["Service"];
  readonly peerLinkRequests: PeerLinkRequests.PeerLinkRequests["Service"];
  readonly peerThreadRelay: PeerThreadRelay.PeerThreadRelay["Service"];
  readonly peerClientPairing: PeerClientPairing.PeerClientPairing["Service"];
  readonly serverAuth: EnvironmentAuth.EnvironmentAuth["Service"];
  readonly bootstrapCredentials: PairingGrantStore.PairingGrantStore["Service"];
  readonly sessions: SessionStore.SessionStore["Service"];
}) => {
  const loadAuthAccessSnapshot = () =>
    Effect.all({
      pairingLinks: serverAuth.listPairingLinks(),
      clientSessions: serverAuth.listClientSessions(currentSessionId),
      connectDevices: serverAuth.listConnectDevices(),
    }).pipe(
      Effect.mapError(
        (error) =>
          new AuthAccessStreamError({
            message: error.message,
          }),
      ),
    );

  return {
    [WS_METHODS.peerLinksList]: (_input) => peerLinks.list.pipe(Effect.map((links) => ({ links }))),
    [WS_METHODS.peerLinksNames]: (_input) =>
      peerLinks.names.pipe(Effect.map((links) => ({ links }))),
    [WS_METHODS.peerLinksLink]: (input) => peerLinks.link(input),
    [WS_METHODS.peerLinksUnlink]: ({ environmentId }) => peerLinks.unlink(environmentId),
    [WS_METHODS.peerLinksSubscribeThread]: (input) => peerThreadRelay.subscribe(input),
    [WS_METHODS.peerLinksThreadHistoryPage]: (input) =>
      Effect.annotateCurrentSpan({ "orchestration_v2.thread_id": input.threadId }).pipe(
        Effect.andThen(peerThreadRelay.historyPage(input)),
      ),
    [WS_METHODS.peerLinksThreadItem]: (input) =>
      Effect.annotateCurrentSpan({ "orchestration_v2.thread_id": input.threadId }).pipe(
        Effect.andThen(peerThreadRelay.item(input)),
      ),
    [WS_METHODS.peerLinksPairClient]: (input) => peerClientPairing.request(input, currentSession),
    [WS_METHODS.peerLinksPairLink]: (input) =>
      peerClientPairing.requestForLink(input, currentSession),
    [WS_METHODS.peerLinksAnswerRequest]: (input) =>
      Effect.annotateCurrentSpan({ "orchestration_v2.thread_id": input.threadId }).pipe(
        Effect.andThen(peerLinkRequests.answer(input)),
      ),

    [WS_METHODS.subscribeAuthAccess]: (_input) =>
      Stream.unwrap(
        Effect.gen(function* () {
          const liveBuffer = yield* Queue.unbounded<
            PairingGrantStore.BootstrapCredentialChange | SessionStore.SessionCredentialChange
          >();
          // Each store subscribes only when consumed, so start both before the snapshot read.
          yield* Effect.forkScoped(
            Stream.runForEach(bootstrapCredentials.streamChanges, (change) =>
              Queue.offer(liveBuffer, change),
            ),
            { startImmediately: true },
          );
          yield* Effect.forkScoped(
            Stream.runForEach(sessions.streamChanges, (change) => Queue.offer(liveBuffer, change)),
            { startImmediately: true },
          );
          const initialSnapshot = yield* loadAuthAccessSnapshot();
          const revisionRef = yield* Ref.make(1);

          const liveEvents: Stream.Stream<AuthAccessStreamEvent, AuthAccessStreamError> =
            Stream.fromQueue(liveBuffer).pipe(
              Stream.mapEffect((change) =>
                Ref.updateAndGet(revisionRef, (revision) => revision + 1).pipe(
                  Effect.flatMap((revision) =>
                    // Device trust has no incremental event older clients could decode.
                    change.type === "connectDevicesChanged"
                      ? loadAuthAccessSnapshot().pipe(
                          Effect.map((payload): AuthAccessStreamEvent => ({
                            version: 1,
                            revision,
                            type: "snapshot",
                            payload,
                          })),
                        )
                      : Effect.succeed(toAuthAccessStreamEvent(change, revision, currentSessionId)),
                  ),
                ),
              ),
            );

          return Stream.concat(
            rpcInitialItems([
              {
                version: 1 as const,
                revision: 1,
                type: "snapshot" as const,
                payload: initialSnapshot,
              },
            ]),
            liveEvents,
          );
        }),
      ),
  } satisfies Partial<WsRpcHandlers>;
};
