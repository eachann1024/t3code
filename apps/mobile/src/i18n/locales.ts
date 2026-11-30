import { FORK_FALLBACK_LOCALE, filterForkLocales } from "@t3tools/shared/forkFeatures";

import gtConfig from "../../gt.config.json";

export const DEFAULT_LOCALE = FORK_FALLBACK_LOCALE || gtConfig.defaultLocale;
const filteredLocales = filterForkLocales([DEFAULT_LOCALE, ...gtConfig.locales]);
export const SUPPORTED_LOCALES: ReadonlyArray<string> =
  filteredLocales.length > 0 ? filteredLocales : [DEFAULT_LOCALE];
