import type {
  ScheduledTask,
  ScheduledTaskFilterCombinator,
  ScheduledTaskWebhookFilter,
} from "@t3tools/contracts";

import {
  parseWebhookBody,
  webhookExpressionResolver,
  type WebhookRequest,
} from "./webhookTemplate.ts";

export interface EventFilterPayload {
  readonly body?: unknown;
  readonly headers?: Readonly<Record<string, string>>;
  readonly query?: Readonly<Record<string, string>> | string;
  readonly event?: unknown;
  readonly diff?: unknown;
  readonly prev?: unknown;
}

export type FilterableEventInput = WebhookRequest | EventFilterPayload;

export interface FailedWebhookFilter {
  readonly index: number;
  readonly path: string;
}

const MAX_REGEX_INPUT_CHARS = 16_384;
const WILDCARD = /^(.*)\[\]$/;

function lookup(root: unknown, segments: ReadonlyArray<string>): unknown {
  let current = root;
  for (const [index, segment] of segments.entries()) {
    if (current === null || typeof current !== "object") return undefined;
    const wildcard = WILDCARD.exec(segment);
    const key = wildcard ? wildcard[1]! : segment;
    if (!Object.hasOwn(current, key)) return undefined;
    current = (current as Record<string, unknown>)[key];
    if (!wildcard) continue;
    if (current === null) return [];
    if (!Array.isArray(current)) return undefined;
    const rest = segments.slice(index + 1);
    return current.flatMap((element) => {
      const value = rest.length === 0 ? element : lookup(element, rest);
      if (value === undefined) return [];
      return rest.some((part) => WILDCARD.test(part)) && Array.isArray(value) ? value : [value];
    });
  }
  return current;
}

function isWebhookRequest(input: FilterableEventInput): input is WebhookRequest {
  return (
    "bodyText" in input &&
    typeof input.bodyText === "string" &&
    "method" in input &&
    typeof input.method === "string"
  );
}

function createFilterExpressionResolver(
  input: FilterableEventInput,
): (expression: string) => unknown {
  const request = isWebhookRequest(input) ? input : null;
  const webhookResolve = request === null ? null : webhookExpressionResolver(request);
  const payload = input as EventFilterPayload;
  let webhookEvent: { readonly body: unknown } | undefined;

  return (expression) => {
    const [root, ...segments] = expression.split(".");
    if (root === "event" && request !== null) {
      const body = (webhookEvent ??= { body: parseWebhookBody(request) }).body;
      return segments.length === 0
        ? body === undefined
          ? request.bodyText
          : body
        : lookup(body, segments);
    }
    if (root === "event" || root === "diff" || root === "prev") {
      const rootValue = payload[root];
      return segments.length === 0 ? rootValue : lookup(rootValue, segments);
    }
    if (webhookResolve !== null) {
      return webhookResolve(expression);
    }
    switch (root) {
      case "body":
        return segments.length === 0 ? payload.body : lookup(payload.body, segments);
      case "headers": {
        const headers = payload.headers;
        if (!headers) return undefined;
        if (segments.length === 0) return headers;
        const name = segments.join(".").toLowerCase();
        if (Object.hasOwn(headers, name)) return headers[name];
        for (const [k, v] of Object.entries(headers)) {
          if (k.toLowerCase() === name) return v;
        }
        return undefined;
      }
      case "query": {
        const query = payload.query;
        if (query === undefined) return undefined;
        if (typeof query === "string") {
          const params = new URLSearchParams(query);
          if (segments.length === 0) return Object.fromEntries(params);
          return params.get(segments.join(".")) ?? undefined;
        }
        if (segments.length === 0) return query;
        const key = segments.join(".");
        return Object.hasOwn(query, key) ? query[key] : undefined;
      }
      default:
        return undefined;
    }
  };
}

function scalarText(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return undefined;
}

function toFiniteNumber(text: string): number | undefined {
  const trimmed = text.trim();
  if (trimmed === "") return undefined;
  const num = Number(trimmed);
  return Number.isFinite(num) ? num : undefined;
}

function matchesRegex(pattern: string, text: string): boolean {
  try {
    const re = new RegExp(pattern);
    const bounded =
      text.length > MAX_REGEX_INPUT_CHARS ? text.slice(0, MAX_REGEX_INPUT_CHARS) : text;
    return re.test(bounded);
  } catch {
    return false;
  }
}

function matchesScalar(filter: ScheduledTaskWebhookFilter, text: string): boolean {
  switch (filter.op) {
    case "equals":
      return text === filter.value;
    case "notEquals":
      return text !== filter.value;
    case "in":
      return filter.value.includes(text);
    case "startsWith":
      return text.startsWith(filter.value);
    case "endsWith":
      return text.endsWith(filter.value);
    case "contains":
      return text.includes(filter.value);
    case "notContains":
      return !text.includes(filter.value);
    case "regex":
      return matchesRegex(filter.value, text);
    case "gt": {
      const num = toFiniteNumber(text);
      return num !== undefined && num > filter.value;
    }
    case "gte": {
      const num = toFiniteNumber(text);
      return num !== undefined && num >= filter.value;
    }
    case "lt": {
      const num = toFiniteNumber(text);
      return num !== undefined && num < filter.value;
    }
    case "lte": {
      const num = toFiniteNumber(text);
      return num !== undefined && num <= filter.value;
    }
    case "exists":
      return true;
  }
}

/**
 * Placeholders render null as missing, so filters treat it the same way. A
 * path with a `[]` wildcard resolves to a list: positive operators match when
 * any element does, `notEquals`/`notContains` only when none matches, and
 * `exists` when the list has an element.
 */
function matchesWebhookFilter(filter: ScheduledTaskWebhookFilter, value: unknown): boolean {
  if (Array.isArray(value) && /\[\]/.test(filter.path)) {
    if (filter.op === "exists")
      return value.some((element) => element !== null && element !== undefined);
    const texts = value.map(scalarText).filter((text): text is string => text !== undefined);
    if (filter.op === "notEquals") return texts.every((text) => text !== filter.value);
    if (filter.op === "notContains") return texts.every((text) => !text.includes(filter.value));
    return texts.some((text) => matchesScalar(filter, text));
  }
  if (filter.op === "exists") return value !== undefined && value !== null;
  const text = scalarText(value);
  if (text === undefined) return false;
  return matchesScalar(filter, text);
}

/** The first filter the request fails, or null when the filter set passes. */
export function findFailedWebhookFilter(
  filters: ReadonlyArray<ScheduledTaskWebhookFilter>,
  request: FilterableEventInput,
  combinator: ScheduledTaskFilterCombinator = "and",
): FailedWebhookFilter | null {
  if (filters.length === 0) return null;
  const resolve = createFilterExpressionResolver(request);
  if (combinator === "or") {
    for (const filter of filters) {
      if (matchesWebhookFilter(filter, resolve(filter.path))) return null;
    }
    return { index: 0, path: filters[0]!.path };
  }
  for (const [index, filter] of filters.entries()) {
    if (!matchesWebhookFilter(filter, resolve(filter.path))) return { index, path: filter.path };
  }
  return null;
}

export function findFailedTaskEventFilter(
  task: ScheduledTask,
  input: FilterableEventInput,
): FailedWebhookFilter | null {
  const scheduleFilters = task.schedule.type === "webhook" ? (task.schedule.filters ?? []) : [];
  const failedScheduleFilter = findFailedWebhookFilter(
    scheduleFilters,
    input,
    task.eventFilterCombinator,
  );
  if (failedScheduleFilter !== null) return failedScheduleFilter;
  const failedEventFilter = findFailedWebhookFilter(
    task.eventFilters ?? [],
    input,
    task.eventFilterCombinator,
  );
  return failedEventFilter === null
    ? null
    : { ...failedEventFilter, index: scheduleFilters.length + failedEventFilter.index };
}

/** Filters are numbered from 1, in the order the settings form lists them. */
export function describeFailedWebhookFilter(failed: FailedWebhookFilter): string {
  return `Filter ${failed.index + 1} (${failed.path}) did not match.`;
}
