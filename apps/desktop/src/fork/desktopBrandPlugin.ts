// @effect-diagnostics nodeBuiltinImport:off - Rolldown build plugin runs synchronously outside the Effect runtime.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import type { Rolldown } from "vite-plus/pack";

import {
  DESKTOP_BRAND_REPLACEMENTS,
  applyExactBrandReplacements,
  findBrandRulesForModuleId,
  validateBrandReplacementManifest,
} from "@t3tools/shared/forkBrandManifest";

export function desktopBrandPlugin(
  repoRoot = NodePath.resolve(import.meta.dirname, "../../../.."),
): Rolldown.Plugin {
  let validated = false;

  return {
    name: "t3code:fork-desktop-brand",
    buildStart() {
      if (validated) {
        return;
      }
      validateBrandReplacementManifest(DESKTOP_BRAND_REPLACEMENTS, (relativePath) =>
        NodeFS.readFileSync(NodePath.resolve(repoRoot, relativePath), "utf8"),
      );
      validated = true;
    },
    transform: {
      order: "pre",
      handler(code, id) {
        const rules = findBrandRulesForModuleId(id, DESKTOP_BRAND_REPLACEMENTS);
        if (rules.length === 0) {
          return null;
        }
        const result = applyExactBrandReplacements(code, rules);
        return result.changed ? { code: result.code, map: null } : null;
      },
    },
  };
}
