// @effect-diagnostics nodeBuiltinImport:off - Vite build plugin runs synchronously outside the Effect runtime.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import type { Plugin } from "vite-plus";
import { FORK_APP_NAME } from "@t3tools/shared/forkBrand";
import {
  WEB_BRAND_REPLACEMENTS,
  applyExactBrandReplacements,
  findBrandRulesForModuleId,
  validateBrandReplacementManifest,
  type BrandReplacementRule,
} from "@t3tools/shared/forkBrandManifest";

import { formatAppDisplayName, resolveWebAppStageLabel } from "../branding.logic";

const GT_REACT_SHIM_PATH = NodePath.resolve(import.meta.dirname, "gtReactBrandShim.tsx");

function createIndexHtmlRules(title: string): ReadonlyArray<BrandReplacementRule> {
  return [
    {
      file: "apps/web/index.html",
      find: "<title>T3 Code</title>",
      replace: `<title>${title}</title>`,
      expectedMatches: 1,
    },
    {
      file: "apps/web/index.html",
      find: 'aria-label="T3 Code splash screen"',
      replace: `aria-label="${FORK_APP_NAME} splash screen"`,
      expectedMatches: 1,
    },
    {
      file: "apps/web/index.html",
      find: 'alt="T3 Code"',
      replace: `alt="${FORK_APP_NAME}"`,
      expectedMatches: 1,
    },
  ];
}

const MANIFEST_RULES: ReadonlyArray<BrandReplacementRule> = [
  {
    file: "apps/web/public/manifest.webmanifest",
    find: '"name": "T3 Code"',
    replace: `"name": "${FORK_APP_NAME}"`,
    expectedMatches: 1,
  },
  {
    file: "apps/web/public/manifest.webmanifest",
    find: '"short_name": "T3 Code"',
    replace: `"short_name": "${FORK_APP_NAME}"`,
    expectedMatches: 1,
  },
];

export function forkBrandVitePlugin(input: {
  readonly repoRoot?: string;
  readonly webRoot?: string;
  readonly hostedAppChannel: string;
}): Plugin {
  const repoRoot = input.repoRoot ?? NodePath.resolve(import.meta.dirname, "../../../..");
  const webRoot = input.webRoot ?? NodePath.resolve(import.meta.dirname, "../..");
  let development = false;
  let outDir = NodePath.resolve(webRoot, "dist");
  let validated = false;

  const getIndexTitle = () => {
    const stageLabel = resolveWebAppStageLabel({
      hostedAppChannel: input.hostedAppChannel,
      development,
    });
    return formatAppDisplayName({ baseName: FORK_APP_NAME, stageLabel });
  };

  return {
    name: "t3code:fork-web-brand",
    enforce: "pre",
    configResolved(config) {
      development = !config.isProduction;
      outDir = NodePath.resolve(config.root, config.build.outDir);
    },
    buildStart() {
      if (validated) {
        return;
      }
      validateBrandReplacementManifest(
        [...WEB_BRAND_REPLACEMENTS, ...createIndexHtmlRules(getIndexTitle()), ...MANIFEST_RULES],
        (relativePath) => NodeFS.readFileSync(NodePath.resolve(repoRoot, relativePath), "utf8"),
      );
      validated = true;
    },
    resolveId(source, importer) {
      if (source !== "gt-react" || !importer) {
        return null;
      }
      const normalizedImporter = importer.replaceAll("\\", "/");
      if (
        normalizedImporter.includes("/src/fork/") ||
        normalizedImporter.includes("/node_modules/")
      ) {
        return null;
      }
      return GT_REACT_SHIM_PATH;
    },
    transform(code, id) {
      const rules = findBrandRulesForModuleId(id, WEB_BRAND_REPLACEMENTS);
      if (rules.length === 0) {
        return null;
      }
      const result = applyExactBrandReplacements(code, rules);
      return result.changed ? { code: result.code, map: null } : null;
    },
    transformIndexHtml: {
      order: "pre",
      handler(html, ctx) {
        const normalizedFilename = ctx.filename.replaceAll("\\", "/");
        if (
          !normalizedFilename.endsWith("/index.html") &&
          ctx.path !== "/" &&
          ctx.path !== "/index.html"
        ) {
          return html;
        }
        return applyExactBrandReplacements(html, createIndexHtmlRules(getIndexTitle())).code;
      },
    },
    configureServer(server) {
      server.middlewares.use("/manifest.webmanifest", (_req, res) => {
        const raw = NodeFS.readFileSync(
          NodePath.resolve(webRoot, "public/manifest.webmanifest"),
          "utf8",
        );
        const transformed = applyExactBrandReplacements(raw, MANIFEST_RULES).code;
        res.setHeader("Content-Type", "application/manifest+json; charset=utf-8");
        res.end(transformed);
      });
    },
    closeBundle() {
      if (development) {
        return;
      }
      if (this.environment && this.environment.name !== "client") {
        return;
      }
      const manifestPath = NodePath.join(outDir, "manifest.webmanifest");
      if (!NodeFS.existsSync(manifestPath)) {
        throw new Error(
          `[fork-brand] Expected emitted web manifest at ${manifestPath} during production build.`,
        );
      }
      const source = NodeFS.readFileSync(manifestPath, "utf8");
      const transformed = applyExactBrandReplacements(source, MANIFEST_RULES).code;
      NodeFS.writeFileSync(manifestPath, transformed, "utf8");
    },
  };
}
