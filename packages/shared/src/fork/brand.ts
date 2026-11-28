export const FORK_APP_NAME = "Cooool Agent";
export const FORK_APP_SHORT_NAME = "Cooool";
export const FORK_APP_SUFFIX_NAME = "Agent";

const UPSTREAM_BRAND_PATTERN = /\bT3 Code\b/g;

export function resolveForkAppDisplayName(input: { readonly stageLabel: string }): string {
  const normalized = input.stageLabel.trim().toLowerCase();
  if (normalized === "nightly") {
    return `${FORK_APP_NAME} (Nightly)`;
  }
  if (normalized === "dev") {
    return `${FORK_APP_NAME} (Dev)`;
  }
  return FORK_APP_NAME;
}

export function resolveForkElectronAppName(input: { readonly stageLabel: string }): string {
  const normalized = input.stageLabel.trim().toLowerCase();
  if (normalized === "nightly") {
    return `${FORK_APP_NAME} Nightly`;
  }
  if (normalized === "dev") {
    return `${FORK_APP_NAME} Dev`;
  }
  return FORK_APP_NAME;
}

export function replaceUpstreamBrandName(text: string): string {
  if (!text.includes("T3 Code")) {
    return text;
  }
  return text.replace(UPSTREAM_BRAND_PATTERN, FORK_APP_NAME);
}

function replaceUpstreamBrandInCatalogValue(value: unknown): unknown {
  if (typeof value === "string") {
    return replaceUpstreamBrandName(value);
  }
  if (Array.isArray(value)) {
    return value.map(replaceUpstreamBrandInCatalogValue);
  }
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    if (record.t === "Var" || record.t === "var") {
      return value;
    }
    if ("c" in record) {
      return {
        ...record,
        c: replaceUpstreamBrandInCatalogValue(record.c),
      };
    }
  }
  return value;
}

export function replaceUpstreamBrandInCatalog(catalog: unknown): Record<string, unknown> | unknown {
  if (catalog === null || typeof catalog !== "object" || Array.isArray(catalog)) {
    return catalog;
  }
  const output: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(catalog)) {
    output[key] = replaceUpstreamBrandInCatalogValue(entry);
  }
  return output;
}
