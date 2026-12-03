import type {
  AntigravitySettings,
  ServerProvider,
  ServerProviderUsageLimits,
  ServerProviderUsageWindow,
} from "@t3tools/contracts";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import {
  makeUnavailableUsageLimits,
  makeUsageLimits,
  resolveUsageLimitsAfterProbe,
} from "@t3tools/provider-core/server/usageLimits";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Digest from "effect/crypto/Digest";
import * as Deferred from "effect/Deferred";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";

const DAILY_ENDPOINT = "https://daily-cloudcode-pa.googleapis.com";
const PROD_ENDPOINT = "https://cloudcode-pa.googleapis.com";
const ENDPOINTS = {
  "oauth-personal": [DAILY_ENDPOINT, PROD_ENDPOINT],
  "oauth-business": [PROD_ENDPOINT, DAILY_ENDPOINT],
} as const;
const SUMMARY_WINDOW_MINS = new Map([
  ["5h", 5 * 60],
  ["weekly", 7 * 24 * 60],
]);
const WINDOW_KIND_ORDER: Record<ServerProviderUsageWindow["kind"], number> = {
  session: 0,
  weekly: 1,
  monthly: 2,
  other: 3,
};
const CACHE_TTL_MS = 60_000;
const MANUAL_REDIRECT: RequestInit = { redirect: "manual" };

const TokenFile = Schema.Struct({
  client_id: Schema.NonEmptyString,
  client_secret: Schema.NonEmptyString,
  refresh_token: Schema.NonEmptyString,
  project_id: Schema.optional(Schema.String),
});
const CliToken = Schema.Struct({
  token: Schema.Struct({
    access_token: Schema.NonEmptyString,
    refresh_token: Schema.optional(Schema.String),
    expiry: Schema.optional(Schema.String),
  }),
});
const TokenResponse = Schema.Struct({
  access_token: Schema.NonEmptyString,
  expires_in: Schema.Number.check(Schema.isGreaterThan(0)),
});
const UserInfo = Schema.Struct({ id: Schema.NonEmptyString });
const Quota = Schema.Struct({
  remainingFraction: Schema.optional(Schema.Number),
  resetTime: Schema.optional(Schema.String),
});
const Bucket = Schema.Struct({
  ...Quota.fields,
  bucketId: Schema.NonEmptyString,
  window: Schema.optional(Schema.String),
  displayName: Schema.optional(Schema.String),
  description: Schema.optional(Schema.String),
  disabled: Schema.optional(Schema.Boolean),
});
const Summary = Schema.Struct({
  groups: Schema.optional(
    Schema.Array(
      Schema.Struct({
        displayName: Schema.optional(Schema.String),
        buckets: Schema.optional(Schema.Array(Bucket)),
      }),
    ),
  ),
  buckets: Schema.optional(Schema.Array(Bucket)),
});
const Models = Schema.Struct({
  models: Schema.Record(
    Schema.String,
    Schema.Struct({
      modelProvider: Schema.optional(Schema.String),
      quotaInfo: Schema.optional(Quota),
      weeklyQuotaInfo: Schema.optional(Quota),
    }),
  ),
});

const decodeTokenFile = Schema.decodeEffect(Schema.fromJsonString(TokenFile));
const decodeCliToken = Schema.decodeEffect(Schema.fromJsonString(CliToken));
const decodeTokenResponse = Schema.decodeUnknownEffect(TokenResponse);
const decodeUserInfo = Schema.decodeUnknownEffect(UserInfo);
const decodeSummary = Schema.decodeUnknownEffect(Summary);
const decodeModels = Schema.decodeUnknownEffect(Models);

function antigravityUserAgent(platform: NodeJS.Platform, architecture: NodeJS.Architecture) {
  return `antigravity/hub/2.24.0 (aidev_client; os_type=${platform}; arch=${architecture}; cl=963137146)`;
}

function iso(value: string | undefined): string | undefined {
  const parsed = value ? DateTime.make(value) : Option.none();
  return Option.isSome(parsed) ? DateTime.formatIso(parsed.value) : undefined;
}

function quotaWindow(
  id: string,
  label: string,
  quota: typeof Quota.Type,
  kind: ServerProviderUsageWindow["kind"] = "other",
  windowDurationMins?: number,
): ServerProviderUsageWindow | undefined {
  if (quota.remainingFraction === undefined || !Number.isFinite(quota.remainingFraction)) {
    return undefined;
  }
  const resetsAt = iso(quota.resetTime);
  return {
    id,
    label,
    kind,
    usedPercent: (1 - Math.max(0, Math.min(1, quota.remainingFraction))) * 100,
    ...(resetsAt ? { resetsAt } : {}),
    ...(windowDurationMins === undefined ? {} : { windowDurationMins }),
  };
}

function summaryResetTime(
  bucket: typeof Bucket.Type,
  windowDurationMins: number | undefined,
  requestedAt: number,
): string | undefined {
  const untouched =
    bucket.remainingFraction === 1 &&
    bucket.description === undefined &&
    windowDurationMins !== undefined &&
    Math.abs(Date.parse(bucket.resetTime ?? "") - requestedAt - windowDurationMins * 60_000) <=
      60_000;
  return untouched ? undefined : bucket.resetTime;
}

function sortAntigravityWindows(
  windows: ReadonlyArray<ServerProviderUsageWindow>,
): ReadonlyArray<ServerProviderUsageWindow> {
  return [...windows].toSorted(
    (left, right) =>
      Number(!left.id.startsWith("gemini-")) - Number(!right.id.startsWith("gemini-")) ||
      left.id
        .replace(/-(5h|weekly|quota)$/, "")
        .localeCompare(right.id.replace(/-(5h|weekly|quota)$/, "")) ||
      WINDOW_KIND_ORDER[left.kind] - WINDOW_KIND_ORDER[right.kind],
  );
}

function summaryWindows(summary: typeof Summary.Type, requestedAt: number) {
  const windows = new Map<string, ServerProviderUsageWindow>();
  const groups = summary.groups?.some((group) => group.buckets?.length)
    ? summary.groups
    : [{ buckets: summary.buckets }];
  for (const group of groups ?? []) {
    for (const bucket of group.buckets ?? []) {
      if (bucket.disabled) continue;
      const family = bucket.bucketId.startsWith("gemini-argon-")
        ? group.displayName?.trim() || "Gemini Argon"
        : bucket.bucketId.startsWith("gemini-carbon-")
          ? group.displayName?.trim() || "Gemini Carbon"
          : bucket.bucketId.startsWith("gemini-")
            ? "Gemini"
            : bucket.bucketId.startsWith("3p-")
              ? "Claude & GPT (shared)"
              : group.displayName?.trim() || bucket.bucketId;
      const weekly = bucket.window === "weekly";
      const session = bucket.window === "5h";
      const windowDurationMins = SUMMARY_WINDOW_MINS.get(bucket.window ?? "");
      const window = quotaWindow(
        bucket.bucketId,
        `${family} · ${weekly ? "Weekly" : session ? "5-hour" : bucket.displayName?.trim() || "Quota"}`,
        { ...bucket, resetTime: summaryResetTime(bucket, windowDurationMins, requestedAt) },
        weekly ? "weekly" : session ? "session" : "other",
        windowDurationMins,
      );
      if (window) windows.set(window.id, window);
    }
  }
  return sortAntigravityWindows([...windows.values()]);
}

function modelWindows(models: typeof Models.Type) {
  const windows = new Map<string, ServerProviderUsageWindow>();
  for (const [modelId, model] of Object.entries(models.models)) {
    const family =
      model.modelProvider === "MODEL_PROVIDER_GOOGLE" || modelId.startsWith("gemini-")
        ? "Gemini"
        : model.modelProvider === "MODEL_PROVIDER_ANTHROPIC" || modelId.startsWith("claude-")
          ? "Claude"
          : model.modelProvider === "MODEL_PROVIDER_OPENAI" || modelId.startsWith("gpt-")
            ? "GPT"
            : undefined;
    if (!family) continue;
    for (const [suffix, quota] of [
      ["quota", model.quotaInfo],
      ["weekly", model.weeklyQuotaInfo],
    ] as const) {
      if (!quota) continue;
      const window = quotaWindow(
        `${family.toLowerCase()}-${suffix}`,
        `${family} · ${suffix === "weekly" ? "Weekly" : "Reported quota"}`,
        quota,
        suffix === "weekly" ? "weekly" : "other",
        suffix === "weekly" ? 7 * 24 * 60 : undefined,
      );
      if (!window) continue;
      const previous = windows.get(window.id);
      if (!previous || window.usedPercent > previous.usedPercent) windows.set(window.id, window);
    }
  }
  return sortAntigravityWindows([...windows.values()]);
}

const FAILURE_BACKOFF_MS = 30_000;

const sha256 = Effect.fnUntraced(function* (text: string) {
  const digest = yield* (yield* Digest.Digest).digest(
    Digest.sha256,
    new TextEncoder().encode(text),
  );
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
});

const makeAntigravityQuotaProbe = Effect.fn("AntigravityQuota.makeProbe")(function* (input: {
  readonly profileDirectory: string;
  readonly authMethod: AntigravitySettings["authMethod"];
}) {
  const scope = yield* Scope.Scope;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const crypto = yield* Digest.Digest;
  const platform = yield* HostProcess.Platform;
  const architecture = yield* HostProcess.Architecture;
  const existingHttpClient = yield* Effect.serviceOption(HttpClient.HttpClient);
  const tokenPath = path.join(input.profileDirectory, "antigravity-acp", "acp_token.json");
  const cliTokenPath = path.join(
    input.profileDirectory,
    "antigravity-acp",
    "antigravity-oauth-token",
  );
  let cachedAuth:
    | {
        localFingerprint: string;
        fingerprint: string;
        account: string;
        accessToken: string;
        expiresAt: number;
      }
    | undefined;
  let cachedLimits:
    | {
        generation: number;
        localFingerprint: string;
        limits: ServerProviderUsageLimits;
        expiresAt: number;
      }
    | undefined;
  let lastFailure:
    | {
        generation: number;
        localFingerprint: string | undefined;
        limits: ServerProviderUsageLimits;
        backoffUntil: number;
      }
    | undefined;
  let inFlight:
    | {
        readonly generation: number;
        readonly localFingerprint: string | undefined;
        readonly deferred: Deferred.Deferred<ServerProviderUsageLimits>;
      }
    | undefined;
  let generation = 0;

  const readLocalCredentialFingerprint = Effect.fnUntraced(function* () {
    if (yield* fs.exists(tokenPath)) {
      const raw = yield* fs.readFileString(tokenPath).pipe(Effect.orElseSucceed(() => ""));
      return raw ? yield* sha256(`acp\0${raw}`) : undefined;
    }
    if (yield* fs.exists(cliTokenPath)) {
      const raw = yield* fs.readFileString(cliTokenPath).pipe(Effect.orElseSucceed(() => ""));
      return raw ? yield* sha256(`cli\0${raw}`) : undefined;
    }
    return undefined;
  });

  const runWithHttp = <A, E>(
    effect: (client: HttpClient.HttpClient) => Effect.Effect<A, E>,
  ): Effect.Effect<A, E> =>
    Option.match(existingHttpClient, {
      onSome: (client) => effect(client),
      onNone: () =>
        Effect.flatMap(HttpClient.HttpClient, effect).pipe(Effect.provide(FetchHttpClient.layer)),
    });

  const request = (req: HttpClientRequest.HttpClientRequest) =>
    runWithHttp((client) =>
      client
        .pipe(HttpClient.filterStatusOk)
        .execute(req)
        .pipe(
          Effect.provideService(FetchHttpClient.RequestInit, MANUAL_REDIRECT),
          Effect.flatMap(HttpClientResponse.filterStatusOk),
          Effect.flatMap((response) => response.json),
          Effect.timeout("10 seconds"),
        ),
    );

  const read = Effect.fn("AntigravityQuota.read")(function* (
    force: boolean,
    startedGeneration: number,
    initialLocalFingerprint: string | undefined,
  ) {
    const now = yield* Clock.currentTimeMillis;
    const checkedAt = DateTime.formatIso(yield* DateTime.now);
    if (input.authMethod !== "oauth-personal" && input.authMethod !== "oauth-business") {
      return makeUnavailableUsageLimits({ checkedAt, reason: "unsupported" });
    }
    if (initialLocalFingerprint === undefined) {
      cachedAuth = undefined;
      cachedLimits = undefined;
      return makeUnavailableUsageLimits({
        checkedAt,
        reason: "unsupported",
        message: "Sign in with Google to see Antigravity limits.",
      });
    }
    if (
      !force &&
      cachedLimits !== undefined &&
      cachedLimits.generation === startedGeneration &&
      cachedLimits.localFingerprint === initialLocalFingerprint &&
      cachedLimits.expiresAt > now
    ) {
      return cachedLimits.limits;
    }
    if (
      !force &&
      lastFailure !== undefined &&
      lastFailure.generation === startedGeneration &&
      lastFailure.localFingerprint === initialLocalFingerprint &&
      lastFailure.backoffUntil > now
    ) {
      return lastFailure.limits;
    }

    let accessToken: string;
    let account: string;
    let projectId: string | undefined;
    if (!(yield* fs.exists(tokenPath))) {
      cachedAuth = undefined;
      if (!(yield* fs.exists(cliTokenPath))) {
        return makeUnavailableUsageLimits({
          checkedAt,
          reason: "unsupported",
          message: "Sign in with Google to see Antigravity limits.",
        });
      }
      const stored = yield* fs.readFileString(cliTokenPath);
      const { token } = yield* decodeCliToken(stored);
      if (!(Date.parse(token.expiry ?? "") > now + 60_000)) {
        return makeUnavailableUsageLimits({
          checkedAt,
          reason: "probeFailed",
          message:
            "Antigravity's saved sign-in has expired. Start an Antigravity turn to renew it, then refresh limits.",
        });
      }
      accessToken = token.access_token;
      account = yield* request(
        HttpClientRequest.get("https://www.googleapis.com/oauth2/v2/userinfo").pipe(
          HttpClientRequest.setHeaders({ Authorization: `Bearer ${accessToken}` }),
        ),
      ).pipe(
        Effect.flatMap((info) => decodeUserInfo(info)),
        Effect.flatMap((info) => sha256(`google-account\0${info.id}`)),
        Effect.catch(() => sha256(`antigravity-cli\0${token.refresh_token || accessToken}`)),
      );
    } else {
      const token = yield* fs.readFileString(tokenPath).pipe(Effect.flatMap(decodeTokenFile));
      projectId = token.project_id;
      const fingerprint = yield* sha256(
        `${token.client_id}\0${token.refresh_token}\0${token.project_id ?? ""}`,
      );
      if (
        cachedAuth?.localFingerprint !== initialLocalFingerprint ||
        cachedAuth?.fingerprint !== fingerprint ||
        cachedAuth.expiresAt <= now + 60_000
      ) {
        cachedAuth = undefined;
        const refreshed = yield* request(
          HttpClientRequest.post("https://oauth2.googleapis.com/token").pipe(
            HttpClientRequest.bodyUrlParams({
              client_id: token.client_id,
              client_secret: token.client_secret,
              refresh_token: token.refresh_token,
              grant_type: "refresh_token",
            }),
          ),
        ).pipe(Effect.flatMap(decodeTokenResponse));
        accessToken = refreshed.access_token;
        account = yield* request(
          HttpClientRequest.get("https://www.googleapis.com/oauth2/v2/userinfo").pipe(
            HttpClientRequest.setHeaders({ Authorization: `Bearer ${accessToken}` }),
          ),
        ).pipe(
          Effect.flatMap((info) => decodeUserInfo(info)),
          Effect.flatMap((info) => sha256(`google-account\0${info.id}`)),
          Effect.orElseSucceed(() => fingerprint),
        );
        const midFingerprint = yield* readLocalCredentialFingerprint();
        if (generation === startedGeneration && midFingerprint === initialLocalFingerprint) {
          cachedAuth = {
            localFingerprint: initialLocalFingerprint,
            fingerprint,
            account,
            accessToken,
            expiresAt: now + refreshed.expires_in * 1000,
          };
        }
      } else {
        accessToken = cachedAuth.accessToken;
        account = cachedAuth.account;
      }
    }

    const postAuthFingerprint = yield* readLocalCredentialFingerprint();
    if (generation !== startedGeneration || postAuthFingerprint !== initialLocalFingerprint) {
      return makeUnavailableUsageLimits({
        checkedAt,
        reason: "unsupported",
        message: "Antigravity account changed during quota check.",
      });
    }

    const endpoints = ENDPOINTS[input.authMethod];
    let lastHttpError: string | undefined;
    const fetchWindows = Effect.fn("AntigravityQuota.fetchWindows")(function* <E>(
      operation: string,
      parse: (
        response: unknown,
        requestedAt: number,
      ) => Effect.Effect<ReadonlyArray<ServerProviderUsageWindow>, E>,
    ) {
      const responses = yield* Effect.forEach(
        endpoints,
        (endpoint) =>
          Effect.gen(function* () {
            const requestedAt = yield* Clock.currentTimeMillis;
            return yield* request(
              HttpClientRequest.post(`${endpoint}/v1internal:${operation}`).pipe(
                HttpClientRequest.setHeaders({
                  Authorization: `Bearer ${accessToken}`,
                  "User-Agent": antigravityUserAgent(platform, architecture),
                }),
                HttpClientRequest.bodyJsonUnsafe(projectId ? { project: projectId } : {}),
              ),
            ).pipe(
              Effect.flatMap((response) => parse(response, requestedAt)),
              Effect.catch((error) => {
                lastHttpError = error instanceof Error ? error.message : String(error);
                return Effect.succeed<ReadonlyArray<ServerProviderUsageWindow>>([]);
              }),
            );
          }),
        { concurrency: "unbounded" },
      );
      const windows = new Map<string, ServerProviderUsageWindow>();
      for (const window of responses.flat()) {
        if (!windows.has(window.id)) windows.set(window.id, window);
      }
      return sortAntigravityWindows([...windows.values()]);
    });

    const summary = yield* fetchWindows("retrieveUserQuotaSummary", (response, requestedAt) =>
      decodeSummary(response).pipe(Effect.map((decoded) => summaryWindows(decoded, requestedAt))),
    );
    const windows = summary.length
      ? summary
      : yield* fetchWindows("fetchAvailableModels", (response) =>
          decodeModels(response).pipe(Effect.map(modelWindows)),
        );

    const endFingerprint = yield* readLocalCredentialFingerprint();
    if (generation !== startedGeneration || endFingerprint !== initialLocalFingerprint) {
      return makeUnavailableUsageLimits({
        checkedAt,
        reason: "unsupported",
        message: "Antigravity account changed during quota check.",
      });
    }

    if (windows.length === 0) {
      const detail = lastHttpError
        ? `Antigravity quota endpoint failed (${lastHttpError}). Refresh provider status to retry.`
        : "Antigravity did not return usable quota information.";
      const failedLimits = makeUnavailableUsageLimits({
        checkedAt,
        reason: "probeFailed",
        message: detail,
      });
      lastFailure = {
        generation: startedGeneration,
        localFingerprint: initialLocalFingerprint,
        limits: failedLimits,
        backoffUntil: now + FAILURE_BACKOFF_MS,
      };
      return failedLimits;
    }
    lastFailure = undefined;
    const limits: ServerProviderUsageLimits = {
      ...makeUsageLimits({ checkedAt, windows }),
      credentialFingerprint: account,
    };
    cachedLimits = {
      generation: startedGeneration,
      localFingerprint: initialLocalFingerprint,
      limits,
      expiresAt: now + CACHE_TTL_MS,
    };
    return limits;
  });

  const probe = Effect.fn("AntigravityQuota.probe")(function* (force = false) {
    const startedGeneration = generation;
    const localFingerprint = yield* readLocalCredentialFingerprint().pipe(
      Effect.provideService(Digest.Digest, crypto),
    );
    const now = yield* Clock.currentTimeMillis;

    if (localFingerprint === undefined) {
      cachedAuth = undefined;
      cachedLimits = undefined;
      return makeUnavailableUsageLimits({
        checkedAt: DateTime.formatIso(yield* DateTime.now),
        reason: "unsupported",
        message: "Sign in with Google to see Antigravity limits.",
      });
    }
    if (
      !force &&
      cachedLimits !== undefined &&
      cachedLimits.generation === startedGeneration &&
      cachedLimits.localFingerprint === localFingerprint &&
      cachedLimits.expiresAt > now
    ) {
      return cachedLimits.limits;
    }
    if (
      !force &&
      lastFailure !== undefined &&
      lastFailure.generation === startedGeneration &&
      lastFailure.localFingerprint === localFingerprint &&
      lastFailure.backoffUntil > now
    ) {
      return lastFailure.limits;
    }
    if (
      inFlight !== undefined &&
      inFlight.generation === startedGeneration &&
      inFlight.localFingerprint === localFingerprint
    ) {
      return yield* Deferred.await(inFlight.deferred);
    }

    const deferred = yield* Deferred.make<ServerProviderUsageLimits>();
    inFlight = { generation: startedGeneration, localFingerprint, deferred };

    yield* read(force, startedGeneration, localFingerprint).pipe(
      Effect.provideService(Digest.Digest, crypto),
      Effect.timeout("30 seconds"),
      Effect.catch((cause) =>
        Effect.gen(function* () {
          const detail = cause instanceof Error ? cause.message : String(cause);
          const failedAt = yield* Clock.currentTimeMillis;
          const failedLimits = makeUnavailableUsageLimits({
            checkedAt: DateTime.formatIso(yield* DateTime.now),
            reason: "probeFailed",
            message: `Could not read Antigravity limits (${detail}). Refresh provider status to retry.`,
          });
          if (generation === startedGeneration) {
            lastFailure = {
              generation: startedGeneration,
              localFingerprint,
              limits: failedLimits,
              backoffUntil: failedAt + FAILURE_BACKOFF_MS,
            };
          }
          return failedLimits;
        }),
      ),
      Effect.onExit((exit) =>
        Effect.sync(() => {
          if (inFlight?.deferred === deferred) {
            inFlight = undefined;
          }
        }).pipe(Effect.andThen(Deferred.done(deferred, exit).pipe(Effect.ignore))),
      ),
      Effect.forkIn(scope),
    );

    return yield* Deferred.await(deferred);
  });

  return {
    probe,
    clear: Effect.sync(() => {
      cachedAuth = undefined;
      cachedLimits = undefined;
      lastFailure = undefined;
      inFlight = undefined;
      generation++;
    }),
  };
});

function mergeUsageLimits(
  snapshot: ServerProvider,
  probed: ServerProviderUsageLimits | undefined,
  allowDisabledUsage: boolean,
): ServerProvider {
  if ((!snapshot.enabled && !allowDisabledUsage) || snapshot.auth.status === "unauthenticated") {
    if (snapshot.usageLimits === undefined) return snapshot;
    const { usageLimits: _dropped, ...rest } = snapshot;
    return rest;
  }
  const usageLimits = resolveUsageLimitsAfterProbe({
    published: snapshot.usageLimits,
    probed,
  });
  if (usageLimits === undefined) return snapshot;
  return { ...snapshot, usageLimits };
}

function isAntigravityQuotaEnabled(environment?: NodeJS.ProcessEnv): boolean {
  const flag = environment?.["T3_FORK_AGY_QUOTA"] ?? process.env["T3_FORK_AGY_QUOTA"];
  return flag !== "0" && flag !== "false";
}

function authKeyFor(snapshot: ServerProvider): string {
  return `${snapshot.enabled}\0${snapshot.auth.status}\0${snapshot.auth.type ?? ""}\0${snapshot.auth.label ?? ""}`;
}

export const withAntigravityQuota = Effect.fn("AntigravityQuota.attach")(function* (input: {
  readonly instance: ProviderInstance;
  readonly profileDirectory: string;
  readonly authMethod: AntigravitySettings["authMethod"];
  readonly environment?: NodeJS.ProcessEnv;
  readonly showQuota?: boolean;
  readonly usageAccess?: Effect.Effect<boolean>;
}): Effect.fn.Return<
  ProviderInstance,
  never,
  Scope.Scope | FileSystem.FileSystem | Path.Path | Digest.Digest
> {
  if (input.showQuota === false || !isAntigravityQuotaEnabled(input.environment)) {
    return input.instance;
  }
  const allowDisabledUsage = input.usageAccess ?? Effect.succeed(false);
  const canProbeFor = Effect.fn("AntigravityQuota.canProbeFor")(function* (
    snapshot: ServerProvider,
  ) {
    if (snapshot.auth.status === "unauthenticated") return false;
    return snapshot.enabled || (yield* allowDisabledUsage);
  });
  const quota = yield* makeAntigravityQuotaProbe({
    profileDirectory: input.profileDirectory,
    authMethod: input.authMethod,
  });
  const usageRef = yield* SubscriptionRef.make<ServerProviderUsageLimits | undefined>(undefined);
  const initialSnapshot = yield* input.instance.snapshot.getSnapshot;
  let lastAuthKey: string = authKeyFor(initialSnapshot);
  let authEpoch = 0;

  const probeAndStore = Effect.fn("AntigravityQuota.probeAndStore")(
    function* (force: boolean) {
      const beforeSnapshot = yield* input.instance.snapshot.getSnapshot;
      if (!(yield* canProbeFor(beforeSnapshot))) {
        authEpoch++;
        yield* quota.clear;
        yield* SubscriptionRef.set(usageRef, undefined);
        return;
      }
      const epochBefore = authEpoch;
      const current = yield* SubscriptionRef.get(usageRef);
      const next = yield* quota.probe(force);
      const latestSnapshot = yield* input.instance.snapshot.getSnapshot;
      if (epochBefore !== authEpoch || !(yield* canProbeFor(latestSnapshot))) {
        return;
      }
      if (next.unavailable?.reason === "unsupported") {
        yield* SubscriptionRef.set(usageRef, next);
        return;
      }
      if (
        current?.credentialFingerprint !== undefined &&
        next.credentialFingerprint !== undefined &&
        current.credentialFingerprint !== next.credentialFingerprint
      ) {
        yield* SubscriptionRef.set(usageRef, next);
        return;
      }
      const resolved = resolveUsageLimitsAfterProbe({ published: current, probed: next });
      yield* SubscriptionRef.set(usageRef, resolved);
    },
    Effect.ignoreCause({ log: true }),
  );

  yield* input.instance.snapshot.streamChanges.pipe(
    Stream.runForEach((snapshot) =>
      Effect.gen(function* () {
        const nextKey = authKeyFor(snapshot);
        const authChanged = nextKey !== lastAuthKey;
        lastAuthKey = nextKey;
        if (!(yield* canProbeFor(snapshot))) {
          authEpoch++;
          yield* quota.clear;
          yield* SubscriptionRef.set(usageRef, undefined);
          return;
        }
        if (snapshot.auth.status === "authenticated" || !snapshot.enabled) {
          if (authChanged) {
            authEpoch++;
            yield* quota.clear;
            yield* SubscriptionRef.set(usageRef, undefined);
            yield* probeAndStore(true).pipe(Effect.forkScoped, Effect.asVoid);
            return;
          }
          yield* probeAndStore(false).pipe(Effect.forkScoped, Effect.asVoid);
        }
      }),
    ),
    Effect.ignoreCause({ log: true }),
    Effect.forkScoped,
  );

  if (yield* canProbeFor(initialSnapshot)) {
    yield* probeAndStore(false).pipe(Effect.forkScoped);
  }

  const getSnapshot = Effect.all([
    input.instance.snapshot.getSnapshot,
    SubscriptionRef.get(usageRef),
    allowDisabledUsage,
  ]).pipe(Effect.map(([snapshot, limits, allowed]) => mergeUsageLimits(snapshot, limits, allowed)));

  const streamChanges = Stream.merge(
    input.instance.snapshot.streamChanges,
    SubscriptionRef.changes(usageRef).pipe(
      Stream.mapEffect(() => input.instance.snapshot.getSnapshot),
    ),
  ).pipe(
    Stream.mapEffect((snapshot) =>
      Effect.all([SubscriptionRef.get(usageRef), allowDisabledUsage]).pipe(
        Effect.map(([limits, allowed]) => mergeUsageLimits(snapshot, limits, allowed)),
      ),
    ),
  );

  return {
    ...input.instance,
    snapshot: {
      ...input.instance.snapshot,
      getSnapshot,
      streamChanges,
      refresh: input.instance.snapshot.refresh.pipe(
        Effect.tap(() => probeAndStore(true)),
        Effect.andThen(getSnapshot),
      ),
      refreshUsage: probeAndStore(true),
    },
    ...(input.instance.snapshotForCwd
      ? {
          snapshotForCwd: (cwd: string) =>
            Effect.all([
              input.instance.snapshotForCwd!(cwd),
              SubscriptionRef.get(usageRef),
              allowDisabledUsage,
            ]).pipe(
              Effect.map(([snapshot, limits, allowed]) => ({
                ...mergeUsageLimits(snapshot, limits, allowed),
              })),
            ),
        }
      : {}),
  };
});
