import {
  botSnapshotRecordKey,
  type BotSnapshotDelta,
  type BotSnapshotFieldDelta,
} from "@t3tools/contracts";
import type { BotCollabSnapshot } from "./types.ts";

const fingerprints = new WeakMap<object, string>();

function fingerprint(value: unknown): string | undefined {
  if (typeof value !== "object" || value === null) return JSON.stringify(value);
  const saved = fingerprints.get(value);
  if (saved !== undefined) return saved;
  const encoded = JSON.stringify(value);
  fingerprints.set(value, encoded);
  return encoded;
}

function listDelta(
  previous: ReadonlyArray<unknown>,
  next: ReadonlyArray<unknown>,
): BotSnapshotFieldDelta | undefined {
  const keys = next.map(botSnapshotRecordKey);
  const previousKeys = previous.map(botSnapshotRecordKey);
  if (keys.some((key) => key === null) || new Set(keys).size !== keys.length) {
    return fingerprint(previous) === fingerprint(next) ? undefined : { kind: "value", value: next };
  }
  const old = new Map(previousKeys.map((key, index) => [key, previous[index]]));
  const changes = next.flatMap((record, index) => {
    const key = keys[index]!;
    return fingerprint(record) === fingerprint(old.get(key)) ? [] : [[key, record] as const];
  });
  const order =
    keys.length !== previousKeys.length || keys.some((key, index) => key !== previousKeys[index]);
  if (!order && changes.length === 0) return undefined;
  return {
    kind: "list",
    upsert: Object.fromEntries(changes),
    ...(order ? { order: keys as string[] } : {}),
  };
}

function isMap(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function fieldDelta(previous: unknown, next: unknown): BotSnapshotFieldDelta | undefined {
  if (previous === next) return undefined;
  if (Array.isArray(previous) && Array.isArray(next)) return listDelta(previous, next);
  if (isMap(previous) && isMap(next)) {
    const changes = Object.entries(next).filter(
      ([key, value]) => fingerprint(value) !== fingerprint(previous[key]),
    );
    const remove = Object.keys(previous).filter((key) => !Object.hasOwn(next, key));
    if (changes.length === 0 && remove.length === 0) return undefined;
    return { kind: "map", upsert: Object.fromEntries(changes), remove };
  }
  return { kind: "value", value: next };
}

export function diffBotSnapshots(
  previous: BotCollabSnapshot,
  next: BotCollabSnapshot,
): BotSnapshotDelta {
  const fields = Object.fromEntries(
    (Object.keys(next) as Array<keyof BotCollabSnapshot>).flatMap((key) => {
      if (key === "version") return [];
      const change = fieldDelta(previous[key], next[key]);
      return change === undefined ? [] : [[key, change] as const];
    }),
  );
  return {
    type: "bot_snapshot_delta",
    baseVersion: previous.version,
    version: next.version,
    fields,
  };
}
