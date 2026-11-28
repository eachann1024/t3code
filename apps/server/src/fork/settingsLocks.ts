import { isForkAutoUpdateEnabled } from "@t3tools/shared/forkFeatures";

/**
 * Fork-level settings locks, laid over every settings value that leaves the settings service and
 * never persisted. With auto-update off, provider version checks and remote model catalog fetches
 * stay off regardless of the stored preference.
 */
export function applyForkSettingsLocks<T extends { readonly enableProviderUpdateChecks: boolean }>(
  settings: T,
): T {
  if (isForkAutoUpdateEnabled() || !settings.enableProviderUpdateChecks) return settings;
  return { ...settings, enableProviderUpdateChecks: false };
}
