import { FORK_APP_NAME, FORK_APP_SHORT_NAME, FORK_APP_SUFFIX_NAME } from "./brand.ts";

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

export const SERVER_BRAND_REPLACEMENTS: ReadonlyArray<BrandReplacementRule> = [
  {
    file: "apps/server/src/binCli.ts",
    find: '"Run T3 Code in this terminal and open it in your browser. To use it from your other devices, run `t3 up`."',
    replace: `"Run ${FORK_APP_NAME} in this terminal and open it in your browser. To use it from your other devices, run \`t3 up\`."`,
    expectedMatches: 1,
  },
  {
    file: "apps/server/src/cli/acpMcpBridge.ts",
    find: `"Bridge T3 Code's MCP endpoint to stdio for ACP agents."`,
    replace: `"Bridge ${FORK_APP_NAME}'s MCP endpoint to stdio for ACP agents."`,
    expectedMatches: 1,
  },
  {
    file: "apps/server/src/cli/acpMcpBridge.ts",
    find: '"Call one T3 Code MCP tool from an ACP agent terminal."',
    replace: `"Call one ${FORK_APP_NAME} MCP tool from an ACP agent terminal."`,
    expectedMatches: 1,
  },
  {
    file: "apps/server/src/cli/app.ts",
    find: '"Could not reach the T3 Code desktop app. Start or update the desktop app on this machine, then run `t3 app` again. A running T3 Code server is not enough."',
    replace: `"Could not reach the ${FORK_APP_NAME} desktop app. Start or update the desktop app on this machine, then run \`t3 app\` again. A running ${FORK_APP_NAME} server is not enough."`,
    expectedMatches: 1,
  },
  {
    file: "apps/server/src/cli/app.ts",
    find: "`T3 Code could not open ${this.workspaceRoot} (${this.code}).`",
    replace: `\`${FORK_APP_NAME} could not open \${this.workspaceRoot} (\${this.code}).\``,
    expectedMatches: 1,
  },
  {
    file: "apps/server/src/cli/app.ts",
    find: "`Opened ${workspaceRoot} in T3 Code.`",
    replace: `\`Opened \${workspaceRoot} in ${FORK_APP_NAME}.\``,
    expectedMatches: 1,
  },
  {
    file: "apps/server/src/cli/app.ts",
    find: '"Open a project in the running T3 Code desktop app."',
    replace: `"Open a project in the running ${FORK_APP_NAME} desktop app."`,
    expectedMatches: 1,
  },
  {
    file: "apps/server/src/cli/config.ts",
    find: '"Explicit T3 Code data directory; runtime state is stored under userdata (equivalent to T3CODE_HOME)."',
    replace: `"Explicit ${FORK_APP_NAME} data directory; runtime state is stored under userdata (equivalent to T3CODE_HOME)."`,
    expectedMatches: 1,
  },
  {
    file: "apps/server/src/cli/doctor.ts",
    find: '"Inspect this T3 Code data directory and repair it. Pauses and restarts the background service as needed."',
    replace: `"Inspect this ${FORK_APP_NAME} data directory and repair it. Pauses and restarts the background service as needed."`,
    expectedMatches: 1,
  },
  {
    file: "apps/server/src/cli/environment.ts",
    find: '"Link another T3 Code environment, so agents here can work there. It shows up there under Authorized clients in Settings → Sharing & access, where it can be revoked."',
    replace: `"Link another ${FORK_APP_NAME} environment, so agents here can work there. It shows up there under Authorized clients in Settings → Sharing & access, where it can be revoked."`,
    expectedMatches: 1,
  },
  {
    file: "apps/server/src/cli/environment.ts",
    find: '"Link other T3 Code environments, so agents here can work there."',
    replace: `"Link other ${FORK_APP_NAME} environments, so agents here can work there."`,
    expectedMatches: 1,
  },
  {
    file: "apps/server/src/cli/feedback.ts",
    find: '"Send feedback about T3 Code to the T3 team. Needs Agent feedback set to Automatic in Settings > Labs; to approve a report first, ask your agent in a thread."',
    replace: `"Send feedback about ${FORK_APP_NAME} to the T3 team. Needs Agent feedback set to Automatic in Settings > Labs; to approve a report first, ask your agent in a thread."`,
    expectedMatches: 1,
  },
  {
    file: "apps/server/src/cli/pair.ts",
    find: '"Mint a pairing token for a running T3 Code server and print it as a QR code."',
    replace: `"Mint a pairing token for a running ${FORK_APP_NAME} server and print it as a QR code."`,
    expectedMatches: 1,
  },
  {
    file: "apps/server/src/cli/server.ts",
    find: '"Run T3 Code in this terminal, with no browser."',
    replace: `"Run ${FORK_APP_NAME} in this terminal, with no browser."`,
    expectedMatches: 1,
  },
  {
    file: "apps/server/src/cli/server.ts",
    find: '"Run T3 Code in this terminal without opening a browser, and print pairing details. The background service runs this too, without printing them: pair with `t3 pair`. To set up access from your other devices, run `t3 up`."',
    replace: `"Run ${FORK_APP_NAME} in this terminal without opening a browser, and print pairing details. The background service runs this too, without printing them: pair with \`t3 pair\`. To set up access from your other devices, run \`t3 up\`."`,
    expectedMatches: 1,
  },
  {
    file: "apps/server/src/cli/service.ts",
    find: '"Install T3 Code as a background service for this user. `t3 up` also chooses how your other devices reach it."',
    replace: `"Install ${FORK_APP_NAME} as a background service for this user. \`t3 up\` also chooses how your other devices reach it."`,
    expectedMatches: 1,
  },
  {
    file: "apps/server/src/cli/service.ts",
    find: '"Stop and remove the T3 Code background service."',
    replace: `"Stop and remove the ${FORK_APP_NAME} background service."`,
    expectedMatches: 1,
  },
  {
    file: "apps/server/src/cli/service.ts",
    find: '"Show whether the T3 Code background service is installed."',
    replace: `"Show whether the ${FORK_APP_NAME} background service is installed."`,
    expectedMatches: 1,
  },
  {
    file: "apps/server/src/cli/service.ts",
    find: '"Protect the T3 Code server from agents under memory pressure (Linux with systemd). Asks for sudo."',
    replace: `"Protect the ${FORK_APP_NAME} server from agents under memory pressure (Linux with systemd). Asks for sudo."`,
    expectedMatches: 1,
  },
  {
    file: "apps/server/src/cli/service.ts",
    find: '"Manage the T3 Code background service."',
    replace: `"Manage the ${FORK_APP_NAME} background service."`,
    expectedMatches: 1,
  },
  {
    file: "apps/server/src/cli/triage.ts",
    find: '"Investigate a T3 Code problem on this machine with Claude Code, Codex, or Antigravity, and help file a good issue."',
    replace: `"Investigate a ${FORK_APP_NAME} problem on this machine with Claude Code, Codex, or Antigravity, and help file a good issue."`,
    expectedMatches: 1,
  },
  {
    file: "apps/server/src/cli/up.ts",
    find: '"Set up remote access and the T3 Code background service."',
    replace: `"Set up remote access and the ${FORK_APP_NAME} background service."`,
    expectedMatches: 1,
  },
  {
    file: "apps/server/src/cli/up.ts",
    find: '"Set up remote access and the T3 Code background service. Access flags skip the question, and routes not named keep their settings. Without a terminal, a needed restart runs without asking and stops running agent turns."',
    replace: `"Set up remote access and the ${FORK_APP_NAME} background service. Access flags skip the question, and routes not named keep their settings. Without a terminal, a needed restart runs without asking and stops running agent turns."`,
    expectedMatches: 1,
  },
  {
    file: "apps/server/src/provider/CodexAuthCallbackPage.ts",
    find: `"Returning to T3 Code. You're ready to continue."`,
    replace: `"Returning to ${FORK_APP_NAME}. You're ready to continue."`,
    expectedMatches: 1,
  },
  {
    file: "apps/server/src/provider/CodexAuthCallbackPage.ts",
    find: '"Return to T3 Code to continue. You can close this tab."',
    replace: `"Return to ${FORK_APP_NAME} to continue. You can close this tab."`,
    expectedMatches: 1,
  },
  {
    file: "apps/server/src/provider/CodexAuthCallbackPage.ts",
    find: '"Return to T3 Code and try signing in again."',
    replace: `"Return to ${FORK_APP_NAME} and try signing in again."`,
    expectedMatches: 1,
  },
  {
    file: "apps/server/src/provider/CodexAuthCallbackPage.ts",
    find: "<title>${escapeHtml(title)} · T3 Code</title>",
    replace: `<title>\${escapeHtml(title)} · ${FORK_APP_NAME}</title>`,
    expectedMatches: 1,
  },
  {
    file: "apps/server/src/provider/CodexAuthCallbackPage.ts",
    find: '<div class="brand"><strong>T3</strong> Code</div>',
    replace: `<div class="brand"><strong>${FORK_APP_SHORT_NAME}</strong> ${FORK_APP_SUFFIX_NAME}</div>`,
    expectedMatches: 1,
  },
  {
    file: "apps/server/src/provider/CodexAuthCallbackPage.ts",
    find: "Return to T3 Code</a>",
    replace: `Return to ${FORK_APP_NAME}</a>`,
    expectedMatches: 1,
  },
  {
    file: "apps/server/src/startupAccess.ts",
    find: '"T3 Code server is ready.",',
    replace: `"${FORK_APP_NAME} server is ready.",`,
    expectedMatches: 2,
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

export function createExactBrandTransformHandlers(input: {
  readonly manifest: ReadonlyArray<BrandReplacementRule>;
  readonly readSourceFile: (relativeFilePath: string) => string;
}) {
  let validated = false;

  return {
    buildStart() {
      if (validated) {
        return;
      }
      validateBrandReplacementManifest(input.manifest, input.readSourceFile);
      validated = true;
    },
    transform: {
      order: "pre" as const,
      handler(code: string, id: string) {
        const rules = findBrandRulesForModuleId(id, input.manifest);
        if (rules.length === 0) {
          return null;
        }
        const result = applyExactBrandReplacements(code, rules);
        return result.changed ? { code: result.code, map: null } : null;
      },
    },
  };
}
