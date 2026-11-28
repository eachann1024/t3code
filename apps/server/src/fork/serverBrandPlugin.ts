// @effect-diagnostics nodeBuiltinImport:off - Rolldown build plugin runs synchronously outside the Effect runtime.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import type { Rolldown } from "vite-plus/pack";

import {
  SERVER_BRAND_REPLACEMENTS,
  createExactBrandTransformHandlers,
} from "@t3tools/shared/forkBrandManifest";

export function serverBrandPlugin(
  repoRoot = NodePath.resolve(import.meta.dirname, "../../../.."),
): Rolldown.Plugin {
  return {
    name: "t3code:fork-server-brand",
    ...createExactBrandTransformHandlers({
      manifest: SERVER_BRAND_REPLACEMENTS,
      readSourceFile: (relativePath) =>
        NodeFS.readFileSync(NodePath.resolve(repoRoot, relativePath), "utf8"),
    }),
  };
}
