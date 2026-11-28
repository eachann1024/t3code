import { FORK_APP_NAME } from "./brand.ts";

export interface BrandReplacementRule {
  readonly file: string;
  readonly find: string;
  readonly replace: string;
  readonly expectedMatches?: number;
}

export const WEB_BRAND_REPLACEMENTS: ReadonlyArray<BrandReplacementRule> = [
  {
    file: "apps/web/src/components/chat/TimelineAssistantRows.tsx",
    find: "<MessageAuthorHeading>T3 Code</MessageAuthorHeading>",
    replace: `<MessageAuthorHeading>${FORK_APP_NAME}</MessageAuthorHeading>`,
    expectedMatches: 2,
  },
  {
    file: "apps/web/src/components/chat/turnDetailAnnouncement.ts",
    find: 'const MESSAGE_AUTHOR = "T3 Code";',
    replace: `const MESSAGE_AUTHOR = "${FORK_APP_NAME}";`,
    expectedMatches: 1,
  },
  {
    file: "apps/web/src/components/clerk/MobileClientsUserProfilePage.logic.ts",
    find: '`${platform}${device.appVersion ? ` · T3 Code ${device.appVersion}` : ""}`',
    replace: `\`\${platform}\${device.appVersion ? \` · ${FORK_APP_NAME} \${device.appVersion}\` : ""}\``,
    expectedMatches: 1,
  },
  {
    file: "apps/web/src/components/mcp/UseInAnotherAppDialog.tsx",
    find: 'label ?? "T3 Code"',
    replace: `label ?? "${FORK_APP_NAME}"`,
    expectedMatches: 1,
  },
  {
    file: "apps/web/src/components/settings/IntegrationsSettings.tsx",
    find: '  app: "T3 Code",',
    replace: `  app: "${FORK_APP_NAME}",`,
    expectedMatches: 1,
  },
  {
    file: "apps/web/src/components/settings/ThemePreviewCircles.tsx",
    find: '    id: "default",\n    label: "T3 Code",',
    replace: `    id: "default",\n    label: "${FORK_APP_NAME}",`,
    expectedMatches: 1,
  },
  {
    file: "apps/web/src/components/sidebar/UpdateEverythingDialog.tsx",
    find: 'T3 Code <span className="font-mono text-xs">{version}</span>',
    replace: `${FORK_APP_NAME} <span className="font-mono text-xs">{version}</span>`,
    expectedMatches: 1,
  },
  {
    file: "apps/web/src/components/sidebar/UpdateEverythingDialog.tsx",
    find: '<span role="columnheader">T3 Code</span>',
    replace: `<span role="columnheader">${FORK_APP_NAME}</span>`,
    expectedMatches: 1,
  },
  {
    file: "apps/web/src/connection/clientMetadata.ts",
    find: 'label: "T3 Code Desktop",',
    replace: `label: "${FORK_APP_NAME} Desktop",`,
    expectedMatches: 1,
  },
  {
    file: "apps/web/src/connection/clientMetadata.ts",
    find: 'label: "T3 Code Web",',
    replace: `label: "${FORK_APP_NAME} Web",`,
    expectedMatches: 1,
  },
  {
    file: "apps/web/src/desktopAppActivation.ts",
    find: '"T3 Code could not add the project."',
    replace: `"${FORK_APP_NAME} could not add the project."`,
    expectedMatches: 1,
  },
  {
    file: "apps/web/src/desktopAppActivation.ts",
    find: '"T3 Code could not open a new thread for the project."',
    replace: `"${FORK_APP_NAME} could not open a new thread for the project."`,
    expectedMatches: 2,
  },
  // Preserve `bootError.ts` line 371 ("Download and reinstall T3 Code") because it links to official t3.codes/download.
  {
    file: "apps/web/src/lib/bootError.ts",
    find: 'console.warn("Could not update T3 Code.", error)',
    replace: `console.warn("Could not update ${FORK_APP_NAME}.", error)`,
    expectedMatches: 1,
  },
  {
    file: "apps/web/src/lib/bootError.ts",
    find: 'console.error("T3 Code failed to start.", error);',
    replace: `console.error("${FORK_APP_NAME} failed to start.", error);`,
    expectedMatches: 1,
  },
  {
    file: "apps/web/src/lib/bootError.ts",
    find: 'element("h1", { textContent: "T3 Code failed to start" })',
    replace: `element("h1", { textContent: "${FORK_APP_NAME} failed to start" })`,
    expectedMatches: 1,
  },
  {
    file: "apps/web/src/lib/bootError.ts",
    find: '"Run this on the computer that runs T3 Code. Your agent can check the local logs and help you file a bug report."',
    replace: `"Run this on the computer that runs ${FORK_APP_NAME}. Your agent can check the local logs and help you file a bug report."`,
    expectedMatches: 1,
  },
];

export const DESKTOP_BRAND_REPLACEMENTS: ReadonlyArray<BrandReplacementRule> = [
  {
    file: "apps/desktop/src/backend/DesktopLocalEnvironmentAuth.ts",
    find: 'label: "T3 Code Desktop",',
    replace: `label: "${FORK_APP_NAME} Desktop",`,
    expectedMatches: 1,
  },
  {
    file: "apps/desktop/src/permissions/MacPermissionHelper.ts",
    find: 'draggable="false">T3 Code</button>',
    replace: `draggable="false">${FORK_APP_NAME}</button>`,
    expectedMatches: 1,
  },
  {
    file: "apps/desktop/src/snapShot/SnapShotTransition.ts",
    find: 'title: "T3 Code Snapshot Animation",',
    replace: `title: "${FORK_APP_NAME} Snapshot Animation",`,
    expectedMatches: 1,
  },
  {
    file: "apps/desktop/src/snapShot/DesktopSnapShot.ts",
    find: '"Allow Screen Recording in System Settings, then restart T3 Code."',
    replace: `"Allow Screen Recording in System Settings, then restart ${FORK_APP_NAME}."`,
    expectedMatches: 1,
  },
  {
    file: "apps/desktop/src/snapShot/DesktopSnapShot.ts",
    find: '"Allow Accessibility in System Settings, then restart T3 Code."',
    replace: `"Allow Accessibility in System Settings, then restart ${FORK_APP_NAME}."`,
    expectedMatches: 1,
  },
  {
    file: "apps/desktop/src/snapShot/DesktopSnapShot.ts",
    find: '"Allow Accessibility and Screen Recording in System Settings, then restart T3 Code."',
    replace: `"Allow Accessibility and Screen Recording in System Settings, then restart ${FORK_APP_NAME}."`,
    expectedMatches: 1,
  },
];

function countOccurrences(source: string, target: string): number {
  let count = 0;
  let offset = 0;
  while (true) {
    const index = source.indexOf(target, offset);
    if (index === -1) {
      return count;
    }
    count += 1;
    offset = index + target.length;
  }
}

export function applyExactBrandReplacements(
  source: string,
  rules: ReadonlyArray<BrandReplacementRule>,
): { readonly code: string; readonly changed: boolean } {
  let next = source;
  let changed = false;
  for (const rule of rules) {
    const matches = countOccurrences(next, rule.find);
    const expected = rule.expectedMatches ?? 1;
    if (matches !== expected) {
      throw new Error(
        `[fork-brand] Expected ${expected} match(es) for ${JSON.stringify(rule.find)} in ${rule.file}, found ${matches}.`,
      );
    }
    next = next.replaceAll(rule.find, rule.replace);
    changed = true;
  }
  return { code: next, changed };
}

export function findBrandRulesForModuleId(
  id: string,
  manifest: ReadonlyArray<BrandReplacementRule>,
): ReadonlyArray<BrandReplacementRule> {
  const normalizedId = id.split("?", 1)[0]!.replaceAll("\\", "/");
  return manifest.filter((rule) => normalizedId.endsWith(`/${rule.file}`));
}

export function validateBrandReplacementManifest(
  manifest: ReadonlyArray<BrandReplacementRule>,
  readSourceFile: (relativeFilePath: string) => string,
): void {
  const rulesByFile = new Map<string, BrandReplacementRule[]>();
  for (const rule of manifest) {
    const list = rulesByFile.get(rule.file);
    if (list) {
      list.push(rule);
    } else {
      rulesByFile.set(rule.file, [rule]);
    }
  }
  for (const [file, rules] of rulesByFile) {
    const source = readSourceFile(file);
    applyExactBrandReplacements(source, rules);
  }
}
