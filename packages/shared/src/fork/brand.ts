import forkBrandConfig from "./brand.json" with { type: "json" };

export const FORK_APP_NAME = forkBrandConfig.appName;
export const FORK_APP_SHORT_NAME = forkBrandConfig.appShortName;
export const FORK_APP_SUFFIX_NAME = forkBrandConfig.appSuffixName;
export const FORK_PACKAGE_NAME = forkBrandConfig.packageName;
export const FORK_APP_ID = forkBrandConfig.appId;
export const FORK_DEV_APP_ID = forkBrandConfig.devAppId;
export const FORK_PROTOCOL_SCHEME = forkBrandConfig.protocolScheme;
export const FORK_DEV_PROTOCOL_SCHEME = forkBrandConfig.devProtocolScheme;
export const FORK_WINDOWS_NSIS_GUID = forkBrandConfig.windowsNsisGuid;
export const FORK_LINUX_WM_CLASS = forkBrandConfig.linuxWmClass;
export const FORK_LINUX_DESKTOP_ENTRY_NAME = forkBrandConfig.linuxDesktopEntryName;
export const FORK_LINUX_DEV_DESKTOP_ENTRY_NAME = forkBrandConfig.linuxDevDesktopEntryName;
export const FORK_DEFAULT_BASE_DIR_NAME = forkBrandConfig.defaultBaseDirName;
export const FORK_USER_DATA_DIR_NAMES = forkBrandConfig.userDataDirNames;
export const FORK_OFFICIAL_HOME_DIR_NAME = forkBrandConfig.officialHomeDirName;

const UPSTREAM_HYPHEN_BRAND_PATTERN = /\bT3-Code\b/g;
const UPSTREAM_POSSESSIVE_SWEDISH_PATTERN = /\bT3 Codes\b/g;
const UPSTREAM_BRAND_PATTERN = /\bT3 Code\b/g;
const INLINE_BACKTICK_SPAN_PATTERN = /(`[^`\n]*`)/g;

/**
 * Copy tied to official t3.codes download / mobile store destinations or upstream peer client
 * prefixes must keep "T3 Code" so link text and instructions match reality.
 */
const OFFICIAL_BRAND_TEMPLATES = new Set([
  "Get T3 Code",
  "Use T3 Code on your phone",
  "T3 Code app for iPhone and Android",
  "Install T3 Code on your phone and sign in to T3 Connect to get push notifications and Live Activities.",
  "Revoke \"T3 Code · …\" in {label}''s Sharing & access to end the session there too.",
]);

const OFFICIAL_BRAND_TRANSLATION_KEYS = new Set([
  "5765f408ae142259",
  "0070a15f6b693068",
  "0f7c08d8284fee68",
  "3260726e13a6882b",
  "34ccbdf619b83be3",
]);

export function getForkExternalProtocolScheme(isDevelopment: boolean): string {
  return isDevelopment ? FORK_DEV_PROTOCOL_SCHEME : FORK_PROTOCOL_SCHEME;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const SUPPORTED_EXTERNAL_APP_PROTOCOL_PATTERN = new RegExp(
  `^(?:t3code|${escapeRegExp(FORK_PROTOCOL_SCHEME)})(?:-[a-z]+)?:$`,
  "i",
);

export function isSupportedExternalAppProtocol(protocolWithColon: string): boolean {
  return SUPPORTED_EXTERNAL_APP_PROTOCOL_PATTERN.test(protocolWithColon);
}

export function mapProtocolSchemeUrl(rawUrl: string, fromScheme: string, toScheme: string): string {
  const fromPrefix = `${fromScheme}:`;
  if (!rawUrl.toLowerCase().startsWith(fromPrefix.toLowerCase())) {
    return rawUrl;
  }
  return `${toScheme}:${rawUrl.slice(fromPrefix.length)}`;
}

export function resolveForkAppDisplayName(input: { readonly stageLabel: string }): string {
  const normalized = input.stageLabel.trim();
  if (normalized.toLowerCase() === "latest") {
    return FORK_APP_NAME;
  }
  return `${FORK_APP_NAME} (${normalized})`;
}

export function isForkPackagedApp(input: {
  readonly isPackaged: boolean;
  readonly appPath: string;
  readonly packageName?: string | null | undefined;
}): boolean {
  if (!input.isPackaged) {
    return false;
  }
  if (input.packageName === FORK_PACKAGE_NAME) {
    return true;
  }
  const normalizedPath = input.appPath.replaceAll("\\", "/");
  return /(?:^|\/)Cooool Agent(?: \([^/]+\))?(?:\.app|\/|$)/i.test(normalizedPath);
}

export interface ForkPathHelpers {
  readonly homeDirectory: string;
  readonly joinPath: (first: string, ...segments: string[]) => string;
  readonly resolvePath: (...segments: string[]) => string;
}

function stripTrailingSeparators(targetPath: string): string {
  if (targetPath === "/" || /^[A-Za-z]:[\\/]?$/.test(targetPath)) {
    return targetPath;
  }
  return targetPath.replace(/[\\/]+$/, "");
}

function normalizeForComparison(targetPath: string): string {
  const cleaned = stripTrailingSeparators(targetPath);
  return /^[A-Za-z]:\\/.test(cleaned) || cleaned.includes("\\") ? cleaned.toLowerCase() : cleaned;
}

export function normalizeForkConfiguredPath(
  rawPath: string | null | undefined,
  helpers: ForkPathHelpers,
): string | null {
  if (typeof rawPath !== "string") {
    return null;
  }
  const trimmed = rawPath.trim();
  if (trimmed.length === 0) {
    return null;
  }
  const expanded =
    trimmed === "~"
      ? helpers.homeDirectory
      : trimmed.startsWith("~/") || trimmed.startsWith("~\\")
        ? helpers.joinPath(helpers.homeDirectory, trimmed.slice(2))
        : trimmed;
  return stripTrailingSeparators(helpers.resolvePath(expanded));
}

function isOfficialT3HomeDirectory(candidatePath: string, helpers: ForkPathHelpers): boolean {
  const normalizedCandidate = normalizeForkConfiguredPath(candidatePath, helpers);
  const normalizedOfficial = normalizeForkConfiguredPath(
    helpers.joinPath(helpers.homeDirectory, FORK_OFFICIAL_HOME_DIR_NAME),
    helpers,
  );
  if (normalizedCandidate === null || normalizedOfficial === null) {
    return false;
  }
  const candidate = normalizeForComparison(normalizedCandidate);
  const official = normalizeForComparison(normalizedOfficial);
  return (
    candidate === official ||
    candidate.startsWith(`${official}/`) ||
    candidate.startsWith(`${official}\\`)
  );
}

export function assertSafeForkBaseDir(candidatePath: string, helpers: ForkPathHelpers): string {
  const normalized = normalizeForkConfiguredPath(candidatePath, helpers);
  if (normalized === null) {
    throw new Error("T3CODE_HOME cannot be empty for Cooool Agent.");
  }
  if (isOfficialT3HomeDirectory(normalized, helpers)) {
    throw new Error(
      `Refusing to use official T3 Code home "${normalized}" from Cooool Agent. Choose an isolated T3CODE_HOME such as ~/.t3-cooool-agent.`,
    );
  }
  return normalized;
}

/**
 * Databases migrated from official T3 Code may still carry the legacy `~/.t3/scratch` project
 * alongside the fork's `~/.t3-cooool-agent/scratch` project.
 */
export function legacyOfficialScratchWorkspaceRoot(scratchWorkspaceRoot: string): string | null {
  const cleaned = stripTrailingSeparators(scratchWorkspaceRoot.trim());
  if (cleaned.length === 0 || FORK_DEFAULT_BASE_DIR_NAME === FORK_OFFICIAL_HOME_DIR_NAME) {
    return null;
  }
  const suffixPattern = new RegExp(
    `([\\\\/])${escapeRegExp(FORK_DEFAULT_BASE_DIR_NAME)}([\\\\/]scratch)$`,
    /^[A-Za-z]:\\/.test(cleaned) || cleaned.includes("\\") ? "i" : "",
  );
  if (!suffixPattern.test(cleaned)) {
    return null;
  }
  return cleaned.replace(suffixPattern, `$1${FORK_OFFICIAL_HOME_DIR_NAME}$2`);
}

function normalizeTemplateWhitespace(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

export function isOfficialBrandTemplate(text: string): boolean {
  return OFFICIAL_BRAND_TEMPLATES.has(normalizeTemplateWhitespace(text));
}

function replaceUpstreamBrandName(text: string): string {
  if (!text.includes("T3")) {
    return text;
  }
  return text
    .replace(UPSTREAM_HYPHEN_BRAND_PATTERN, `${FORK_APP_SHORT_NAME}-${FORK_APP_SUFFIX_NAME}`)
    .replace(UPSTREAM_POSSESSIVE_SWEDISH_PATTERN, `${FORK_APP_NAME}s`)
    .replace(UPSTREAM_BRAND_PATTERN, FORK_APP_NAME);
}

export function replaceUpstreamBrandInTemplate(template: string): string {
  if (!template.includes("T3") || isOfficialBrandTemplate(template)) {
    return template;
  }
  if (!template.includes("`")) {
    return replaceUpstreamBrandName(template);
  }
  const segments = template.split(INLINE_BACKTICK_SPAN_PATTERN);
  let changed = false;
  for (let index = 0; index < segments.length; index += 1) {
    // Odd capture indices are backtick-wrapped inline code spans; leave them untouched.
    if (index % 2 === 1) {
      continue;
    }
    const segment = segments[index]!;
    const updated = replaceUpstreamBrandName(segment);
    if (updated !== segment) {
      segments[index] = updated;
      changed = true;
    }
  }
  return changed ? segments.join("") : template;
}

function replaceUpstreamBrandInCatalogValue(value: unknown): unknown {
  if (typeof value === "string") {
    return replaceUpstreamBrandInTemplate(value);
  }
  if (Array.isArray(value)) {
    let changed = false;
    const mapped = value.map((item) => {
      const next = replaceUpstreamBrandInCatalogValue(item);
      if (next !== item) {
        changed = true;
      }
      return next;
    });
    return changed ? mapped : value;
  }
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    if (record.t === "Var" || record.t === "var") {
      return value;
    }
    if ("c" in record) {
      const nextContent = replaceUpstreamBrandInCatalogValue(record.c);
      if (nextContent !== record.c) {
        return {
          ...record,
          c: nextContent,
        };
      }
    }
  }
  return value;
}

export function replaceUpstreamBrandInCatalog(catalog: unknown): Record<string, unknown> | unknown {
  if (catalog === null || typeof catalog !== "object" || Array.isArray(catalog)) {
    return catalog;
  }
  const sourceCatalog = catalog as Record<string, unknown>;
  let patched: Record<string, unknown> | null = null;
  for (const key in sourceCatalog) {
    if (!Object.prototype.hasOwnProperty.call(sourceCatalog, key)) {
      continue;
    }
    if (OFFICIAL_BRAND_TRANSLATION_KEYS.has(key)) {
      continue;
    }
    const entry = sourceCatalog[key];
    if (typeof entry === "string" && !entry.includes("T3")) {
      continue;
    }
    const replaced = replaceUpstreamBrandInCatalogValue(entry);
    if (replaced !== entry) {
      patched ??= { ...sourceCatalog };
      patched[key] = replaced;
    }
  }
  return patched ?? sourceCatalog;
}
