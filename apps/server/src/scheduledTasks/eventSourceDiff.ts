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
  readonly usesCursor?: boolean;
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
  readonly hasMore: boolean;
  readonly nextState: EventSourceStateRow;
  readonly snapshotSummary: {
    readonly itemCount: number;
    readonly sampleIds: ReadonlyArray<string>;
  };
  readonly cursor: string | null;
  readonly watermark: string | null;
}

export function pollFilterPayload(
  poll: Pick<
    DiffPollOutput,
    "added" | "updated" | "truncated" | "cursor" | "watermark" | "unchangedCount"
  >,
) {
  const { added, updated, truncated, cursor, watermark, unchangedCount } = poll;
  return {
    event: { added, updated, truncated, cursor, watermark, count: added.length + updated.length },
    diff: { added, updated, unchangedCount, truncated },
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
  const prevSeen = new Map(Object.entries(input.prevState?.seenHashes ?? {}));
  const nextSeen = new Map(prevSeen);

  const currentItems = new Map<string, PolledEventItem>();
  for (const data of items) {
    const hash = computeContentHash(data);
    const id = extractItemId(data, input.idPath, hash);
    currentItems.set(id, { id, hash, data });
  }

  const addedAll: PolledEventItem[] = [];
  const updatedAll: PolledEventItem[] = [];
  let unchangedCount = 0;
  for (const item of currentItems.values()) {
    if (isBaseline || prevSeen.get(item.id) === item.hash) {
      if (!isBaseline) unchangedCount += 1;
      nextSeen.delete(item.id);
      nextSeen.set(item.id, item.hash);
    } else if (prevSeen.has(item.id)) {
      updatedAll.push(item);
    } else {
      addedAll.push(item);
    }
  }

  const localTruncation = addedAll.length + updatedAll.length > maxItems;
  const truncated = remoteHasMore || localTruncation;

  const added = addedAll.slice(0, maxItems);
  const remainingBudget = Math.max(0, maxItems - added.length);
  const updated = updatedAll.slice(0, remainingBudget);
  for (const { id, hash } of [...added, ...updated]) {
    nextSeen.delete(id);
    nextSeen.set(id, hash);
  }

  const snapshotSummary = {
    itemCount: items.length,
    sampleIds: [...currentItems.keys()].slice(0, SAMPLE_IDS_LIMIT),
  };

  const cursor = extractedCursor ?? input.prevState?.cursor ?? null;
  const watermark = extractedWatermark ?? input.prevState?.watermark ?? null;
  // Forget history only after the whole response is acknowledged, and always keep that response.
  const keptHashes = [...nextSeen].slice(
    localTruncation ? 0 : -Math.max(MAX_SEEN_HASHES, currentItems.size),
  );
  const lastSnapshotJson =
    added.length + updated.length === 0
      ? (input.prevState?.lastSnapshotJson ?? JSON.stringify(snapshotSummary))
      : JSON.stringify(
          pollFilterPayload({ added, updated, unchangedCount, truncated, cursor, watermark }),
        );
  const nextState: EventSourceStateRow = {
    sourceId: input.sourceId ?? input.prevState?.sourceId ?? "",
    cursor: localTruncation ? (input.prevState?.cursor ?? null) : cursor,
    watermark: localTruncation ? (input.prevState?.watermark ?? null) : watermark,
    seenHashes: Object.fromEntries(keptHashes),
    lastSnapshotJson,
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
    hasMore:
      localTruncation ||
      (input.usesCursor !== false && remoteHasMore && cursor !== (input.prevState?.cursor ?? null)),
    nextState,
    snapshotSummary,
    cursor,
    watermark,
  };
}
