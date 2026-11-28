import { resolveLocale } from "@t3tools/client-runtime/locales";
import { FORK_FALLBACK_LOCALE, filterForkLocales } from "@t3tools/shared/forkFeatures";

import gtConfig from "../../gt.config.json";

export const DEFAULT_LOCALE = FORK_FALLBACK_LOCALE || gtConfig.defaultLocale;
const ALL_CONFIGURED_LOCALES: ReadonlyArray<string> = [DEFAULT_LOCALE, ...gtConfig.locales];
const filteredLocales = filterForkLocales(ALL_CONFIGURED_LOCALES);
export const SUPPORTED_LOCALES: ReadonlyArray<string> =
  filteredLocales.length > 0 ? filteredLocales : [DEFAULT_LOCALE];

export function resolveWebLocaleSelection(language: string, browserLocales: ReadonlyArray<string>) {
  const catalogLocale = resolveLocale(language, browserLocales, SUPPORTED_LOCALES, DEFAULT_LOCALE);
  // Undefined formats with the host locale: "system", and English over a regional English browser.
  const keepEnglishRegion =
    language === DEFAULT_LOCALE && /^en(?:-|$)/i.test(browserLocales[0] ?? "");
  const formattingLocale = language === catalogLocale && !keepEnglishRegion ? language : undefined;
  return { catalogLocale, formattingLocale };
}
