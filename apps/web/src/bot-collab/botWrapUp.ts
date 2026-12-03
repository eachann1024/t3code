export interface BotWrapUpCardSummary {
  readonly itemId: string;
  readonly number: number;
  readonly title: string;
  readonly state: "done" | "dropped";
}

export interface BotWrapUpCardView extends BotWrapUpCardSummary {
  readonly conclusion: string;
  readonly commits: ReadonlyArray<string>;
  readonly changedFiles: ReadonlyArray<string>;
  readonly leftovers: string | null;
  readonly keyResults: ReadonlyArray<string>;
  readonly runIds: ReadonlyArray<string>;
  readonly fromOrdinal: number | null;
  readonly toOrdinal: number | null;
  readonly foldedTokens: number;
}

export interface BotWrapUpDetail {
  readonly summary: string | null;
  readonly cards: ReadonlyArray<BotWrapUpCardView>;
  readonly looseRunIds: ReadonlyArray<string>;
  readonly throughOrdinal: number | null;
  readonly commits: number;
  readonly beforeTokens: number | null;
  readonly afterTokens: number | null;
  readonly estimatedAfterTokens: number | null;
}

function parseCard(raw: unknown): BotWrapUpCardView | null {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return null;
  const candidate = raw as Record<string, unknown>;
  if (
    typeof candidate.itemId !== "string" ||
    typeof candidate.number !== "number" ||
    typeof candidate.title !== "string"
  ) {
    return null;
  }
  const stringArray = (value: unknown): ReadonlyArray<string> =>
    Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
  return {
    itemId: candidate.itemId,
    number: candidate.number,
    title: candidate.title,
    state: candidate.state === "dropped" ? "dropped" : "done",
    conclusion: typeof candidate.conclusion === "string" ? candidate.conclusion : "",
    commits: stringArray(candidate.commits),
    changedFiles: stringArray(candidate.changedFiles),
    leftovers: typeof candidate.leftovers === "string" ? candidate.leftovers : null,
    keyResults: stringArray(candidate.keyResults),
    runIds: stringArray(candidate.runIds),
    fromOrdinal: typeof candidate.fromOrdinal === "number" ? candidate.fromOrdinal : null,
    toOrdinal: typeof candidate.toOrdinal === "number" ? candidate.toOrdinal : null,
    foldedTokens: typeof candidate.foldedTokens === "number" ? candidate.foldedTokens : 0,
  };
}

export function parseBotWrapUpDetail(detail: string | null): BotWrapUpDetail {
  const empty: BotWrapUpDetail = {
    summary: null,
    cards: [],
    looseRunIds: [],
    throughOrdinal: null,
    commits: 0,
    beforeTokens: null,
    afterTokens: null,
    estimatedAfterTokens: null,
  };
  if (!detail) return empty;
  try {
    const parsed = JSON.parse(detail) as {
      readonly summary?: unknown;
      readonly cards?: unknown;
      readonly looseRuns?: { readonly runIds?: unknown } | null;
      readonly throughOrdinal?: unknown;
      readonly commits?: unknown;
      readonly beforeTokens?: unknown;
      readonly afterTokens?: unknown;
      readonly estimatedAfterTokens?: unknown;
    };
    const cards = Array.isArray(parsed.cards)
      ? parsed.cards.map(parseCard).filter((card): card is BotWrapUpCardView => card !== null)
      : [];
    const beforeTokens = typeof parsed.beforeTokens === "number" ? parsed.beforeTokens : null;
    const afterTokens = typeof parsed.afterTokens === "number" ? parsed.afterTokens : null;
    const foldedTokens = cards.reduce((sum, card) => sum + card.foldedTokens, 0);
    const estimatedAfterTokens =
      typeof parsed.estimatedAfterTokens === "number"
        ? parsed.estimatedAfterTokens
        : beforeTokens !== null && foldedTokens > 0
          ? Math.max(0, beforeTokens - foldedTokens)
          : null;
    return {
      summary:
        typeof parsed.summary === "string" && parsed.summary.trim() ? parsed.summary.trim() : null,
      cards,
      looseRunIds: Array.isArray(parsed.looseRuns?.runIds)
        ? parsed.looseRuns.runIds.filter((id): id is string => typeof id === "string")
        : [],
      throughOrdinal: typeof parsed.throughOrdinal === "number" ? parsed.throughOrdinal : null,
      commits: Array.isArray(parsed.commits) ? parsed.commits.length : 0,
      beforeTokens,
      afterTokens,
      estimatedAfterTokens,
    };
  } catch {
    return empty;
  }
}
