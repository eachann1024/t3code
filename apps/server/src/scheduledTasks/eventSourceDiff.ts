// @effect-diagnostics-next-line nodeBuiltinImport:off
import * as NodeCrypto from "node:crypto";

const MAX_SEEN_HASHES = 5000;
const DEFAULT_MAX_ITEMS = 50;
const SAMPLE_IDS_LIMIT = 10;
const COMMON_LIST_KEYS = ["items", "results", "messages", "events", "data"] as const;
const FALLBACK_ID_KEYS = ["id", "uid", "key", "url", "sha"] as const;

export interface EventSourceStateRow {
  readonly sourceId: string;
  readonly cursor: string | null;
  readonly watermark: string | null;
  readonly seenHashes: Record<string, string>;
  readonly lastSnapshotJson: string | null;
  readonly consecutiveErrors: number;
  readonly lastHealthyAt: string | null;
  readonly truncated: boolean;
  readonly updatedAt: string;
}

export interface PolledEventItem {
  readonly id: string;
  readonly hash: string;
  readonly data: unknown;
}

export interface DiffPollInput {
  readonly sourceId?: string;
  readonly rawData: unknown;
  readonly prevState: EventSourceStateRow | null;
  readonly itemsPath?: string | null;
  readonly idPath?: string | null;
  readonly cursorPath?: string | null;
  readonly hasMorePath?: string | null;
  readonly watermarkPath?: string | null;
  readonly maxItems?: number | null;
  readonly nowIso: string;
}

export interface DiffPollOutput {
  readonly isBaseline: boolean;
  readonly added: ReadonlyArray<PolledEventItem>;
  readonly updated: ReadonlyArray<PolledEventItem>;
  readonly unchangedCount: number;
  readonly truncated: boolean;
  readonly nextState: EventSourceStateRow;
  readonly snapshotSummary: {
    readonly itemCount: number;
    readonly sampleIds: ReadonlyArray<string>;
  };
}

function extractPath(value: unknown, dotPath: string): unknown {
  const trimmed = dotPath.trim();
  if (trimmed.length === 0) return value;
  const segments = trimmed.split(".").filter((segment) => segment.length > 0);
  let current: unknown = value;
  for (const segment of segments) {
    if (current === null || current === undefined) return undefined;
    if (Array.isArray(current)) {
      const index = Number(segment);
      if (!Number.isInteger(index) || index < 0 || index >= current.length) return undefined;
      current = current[index];
    } else if (typeof current === "object") {
      current = (current as Record<string, unknown>)[segment];
    } else {
      return undefined;
    }
  }
  return current;
}

function stableStringify(value: unknown): string {
  if (value === null) return "null";
  if (value === undefined) return "undefined";
  if (typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(",")}]`;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).toSorted();
  const pairs: string[] = [];
  for (const key of keys) {
    const entry = record[key];
    if (entry === undefined) continue;
    pairs.push(`${JSON.stringify(key)}:${stableStringify(entry)}`);
  }
  return `{${pairs.join(",")}}`;
}

function computeContentHash(value: unknown): string {
  return NodeCrypto.createHash("sha256").update(stableStringify(value)).digest("hex").slice(0, 16);
}

const isMcpToolResultShape = (
  value: unknown,
): value is {
  readonly content: ReadonlyArray<{ readonly type?: unknown; readonly text?: unknown }>;
  readonly structuredContent?: unknown;
} => {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return Array.isArray(record.content);
};

function normalizeRawPollPayload(rawData: unknown): unknown {
  if (!isMcpToolResultShape(rawData)) {
    return rawData;
  }
  if (rawData.structuredContent !== undefined) {
    return rawData.structuredContent;
  }
  const firstText = rawData.content.find(
    (item) =>
      item !== null &&
      typeof item === "object" &&
      item.type === "text" &&
      typeof item.text === "string",
  );
  if (firstText === undefined || typeof firstText.text !== "string") {
    return rawData;
  }
  const trimmed = firstText.text.trim();
  if (trimmed.length === 0) {
    return [];
  }
  try {
    return JSON.parse(trimmed) as unknown;
  } catch {
    return { id: "text", text: firstText.text };
  }
}

const extractItems = (
  payload: unknown,
  itemsPath: string | null | undefined,
): ReadonlyArray<unknown> => {
  if (itemsPath !== null && itemsPath !== undefined && itemsPath.trim().length > 0) {
    const extracted = extractPath(payload, itemsPath);
    if (Array.isArray(extracted)) return extracted;
    if (extracted === undefined || extracted === null) return [];
    return [extracted];
  }

  if (Array.isArray(payload)) return payload;
  if (payload === null || payload === undefined) return [];

  if (typeof payload === "object") {
    const record = payload as Record<string, unknown>;
    for (const key of COMMON_LIST_KEYS) {
      if (Array.isArray(record[key])) {
        return record[key];
      }
    }
  }
  return [payload];
};

const toNonEmptyString = (value: unknown): string | null => {
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : null;
  }
  if (typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  return null;
};

const extractItemId = (
  item: unknown,
  idPath: string | null | undefined,
  fallbackHash: string,
): string => {
  if (idPath !== null && idPath !== undefined && idPath.trim().length > 0) {
    const fromPath = toNonEmptyString(extractPath(item, idPath));
    if (fromPath !== null) return fromPath;
  }
  if (item !== null && typeof item === "object" && !Array.isArray(item)) {
    const record = item as Record<string, unknown>;
    for (const key of FALLBACK_ID_KEYS) {
      const candidate = toNonEmptyString(record[key]);
      if (candidate !== null) return candidate;
    }
  }
  return fallbackHash;
};

const pruneSeenHashes = (hashes: Record<string, string>): Record<string, string> => {
  const entries = Object.entries(hashes);
  if (entries.length <= MAX_SEEN_HASHES) return hashes;
  const kept = entries.slice(entries.length - MAX_SEEN_HASHES);
  const pruned: Record<string, string> = {};
  for (const [id, hash] of kept) {
    pruned[id] = hash;
  }
  return pruned;
};

export function diffPollResult(input: DiffPollInput): DiffPollOutput {
  const payload = normalizeRawPollPayload(input.rawData);
  const items = extractItems(payload, input.itemsPath);
  const maxItems =
    input.maxItems !== null && input.maxItems !== undefined && input.maxItems > 0
      ? Math.floor(input.maxItems)
      : DEFAULT_MAX_ITEMS;

  const extractedCursor =
    input.cursorPath !== null &&
    input.cursorPath !== undefined &&
    input.cursorPath.trim().length > 0
      ? toNonEmptyString(extractPath(payload, input.cursorPath))
      : null;
  const extractedWatermark =
    input.watermarkPath !== null &&
    input.watermarkPath !== undefined &&
    input.watermarkPath.trim().length > 0
      ? toNonEmptyString(extractPath(payload, input.watermarkPath))
      : null;
  const remoteHasMore =
    input.hasMorePath !== null &&
    input.hasMorePath !== undefined &&
    input.hasMorePath.trim().length > 0
      ? extractPath(payload, input.hasMorePath) === true
      : false;

  const isBaseline = input.prevState === null;
  const prevSeen = input.prevState?.seenHashes ?? {};
  const nextSeen: Record<string, string> = { ...prevSeen };

  const addedAll: PolledEventItem[] = [];
  const updatedAll: PolledEventItem[] = [];
  let unchangedCount = 0;
  const sampleIds: string[] = [];

  for (const item of items) {
    const hash = computeContentHash(item);
    const id = extractItemId(item, input.idPath, hash);
    if (sampleIds.length < SAMPLE_IDS_LIMIT) {
      sampleIds.push(id);
    }

    if (isBaseline) {
      delete nextSeen[id];
      nextSeen[id] = hash;
      continue;
    }

    const prevHash = prevSeen[id];
    if (prevHash === undefined) {
      addedAll.push({ id, hash, data: item });
    } else if (prevHash !== hash) {
      updatedAll.push({ id, hash, data: item });
    } else {
      unchangedCount += 1;
    }

    delete nextSeen[id];
    nextSeen[id] = hash;
  }

  const totalChanged = addedAll.length + updatedAll.length;
  const truncated = remoteHasMore || totalChanged > maxItems;

  const added = addedAll.slice(0, maxItems);
  const remainingBudget = Math.max(0, maxItems - added.length);
  const updated = updatedAll.slice(0, remainingBudget);

  const snapshotSummary = {
    itemCount: items.length,
    sampleIds,
  };

  const nextState: EventSourceStateRow = {
    sourceId: input.sourceId ?? input.prevState?.sourceId ?? "",
    cursor: extractedCursor ?? input.prevState?.cursor ?? null,
    watermark: extractedWatermark ?? input.prevState?.watermark ?? null,
    seenHashes: pruneSeenHashes(nextSeen),
    lastSnapshotJson: JSON.stringify(snapshotSummary),
    consecutiveErrors: 0,
    lastHealthyAt: input.nowIso,
    truncated,
    updatedAt: input.nowIso,
  };

  return {
    isBaseline,
    added,
    updated,
    unchangedCount,
    truncated,
    nextState,
    snapshotSummary,
  };
}
