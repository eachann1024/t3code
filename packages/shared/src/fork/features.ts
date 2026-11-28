import forkFeaturesConfig from "./features.json" with { type: "json" };

interface ForkFeaturesConfig {
  readonly autoUpdate: boolean;
  readonly telemetry: boolean;
  readonly i18n: {
    readonly allowedLocales: ReadonlyArray<string>;
    readonly fallbackLocale: string;
  };
  readonly providers: {
    readonly allowed: ReadonlyArray<string>;
    readonly showAcpRegistry: boolean;
  };
  readonly sourceControl: {
    readonly allowed: ReadonlyArray<string>;
  };
  readonly issueTrackers: {
    readonly hideStandalone: boolean;
  };
  readonly integrations: {
    readonly hideAccountAndConnect: boolean;
    readonly hideSshRemote: boolean;
    readonly hideTailscale: boolean;
    readonly hideSecretProviders: boolean;
    readonly hideLinuxEntries: boolean;
    readonly hideSimlock: boolean;
    readonly hideEasDeviceHosts: boolean;
  };
}

const FORK_FEATURES: ForkFeaturesConfig = forkFeaturesConfig;

const ALLOWED_LOCALES_SET = new Set<string>(FORK_FEATURES.i18n.allowedLocales);
const ALLOWED_PROVIDERS_SET = new Set<string>(FORK_FEATURES.providers.allowed);
const ALLOWED_SOURCE_CONTROL_SET = new Set<string>(FORK_FEATURES.sourceControl.allowed);

export const FORK_FALLBACK_LOCALE: string = FORK_FEATURES.i18n.fallbackLocale;

export function isForkAutoUpdateEnabled(): boolean {
  return FORK_FEATURES.autoUpdate;
}

export function isForkTelemetryEnabled(): boolean {
  return FORK_FEATURES.telemetry;
}

export function filterForkLocales(locales: ReadonlyArray<string>): ReadonlyArray<string> {
  if (FORK_FEATURES.i18n.allowedLocales.length === 0) return locales;
  return locales.filter((locale) => ALLOWED_LOCALES_SET.has(locale));
}

export function isForkProviderVisible(driverKind: string): boolean {
  if (FORK_FEATURES.providers.allowed.length === 0) return true;
  return ALLOWED_PROVIDERS_SET.has(driverKind);
}

export function isForkAcpRegistryVisible(): boolean {
  return FORK_FEATURES.providers.showAcpRegistry;
}

export function isForkSourceControlProviderVisible(kind: string): boolean {
  if (FORK_FEATURES.sourceControl.allowed.length === 0) return true;
  return ALLOWED_SOURCE_CONTROL_SET.has(kind);
}

export function areForkStandaloneIssueTrackersHidden(): boolean {
  return FORK_FEATURES.issueTrackers.hideStandalone;
}

export function isForkAccountAndConnectHidden(): boolean {
  return FORK_FEATURES.integrations.hideAccountAndConnect;
}

export function isForkSshRemoteHidden(): boolean {
  return FORK_FEATURES.integrations.hideSshRemote;
}

export function isForkTailscaleHidden(): boolean {
  return FORK_FEATURES.integrations.hideTailscale;
}

export function isForkSecretProvidersHidden(): boolean {
  return FORK_FEATURES.integrations.hideSecretProviders;
}

export function isForkLinuxEntriesHidden(): boolean {
  return FORK_FEATURES.integrations.hideLinuxEntries;
}

export function isForkSimlockHidden(): boolean {
  return FORK_FEATURES.integrations.hideSimlock;
}

export function isForkEasDeviceHostsHidden(): boolean {
  return FORK_FEATURES.integrations.hideEasDeviceHosts;
}
