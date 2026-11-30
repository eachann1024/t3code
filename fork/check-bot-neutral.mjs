// Fails when the Bot's product code carries one owner's habits: a project's own file or command
// names, a model provider line, a personal path, or a default that is not empty. What earlier
// versions did on their own lives only in BotLegacyMigration.ts.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

const roots = ["apps/server/src/bot-collab", "apps/web/src/bot-collab"];
const allowed = new Set(["BotLegacyMigration.ts"]);
const banned = [
  /fast-build/,
  /check:changed/,
  /desktop-install/,
  /\/Users\//,
  /magpie/i,
  /\bpnpm\b/,
  /\bcorepack\b/,
  /简体中文/,
];

const failures = [];
for (const root of roots) {
  for (const name of NodeFS.readdirSync(root)) {
    if (!/\.(ts|tsx|json)$/.test(name) || /\.test\./.test(name) || allowed.has(name)) continue;
    const lines = NodeFS.readFileSync(NodePath.join(root, name), "utf8").split("\n");
    lines.forEach((line, index) => {
      for (const pattern of banned) {
        if (pattern.test(line)) failures.push(`${root}/${name}:${index + 1} matches ${pattern}`);
      }
    });
  }
}

const table = JSON.parse(
  NodeFS.readFileSync("apps/server/src/bot-collab/botModelRouting.defaults.json", "utf8"),
);
for (const rule of table.rules) {
  if (rule.models.length > 0 || (rule.keywords ?? []).length > 0) {
    failures.push(`botModelRouting.defaults.json: rule "${rule.kind}" is not empty`);
  }
}

const home = NodeFS.readFileSync("apps/server/src/bot-collab/BotHome.ts", "utf8");
if (!/export function defaultRules\([^)]*\): ReadonlyArray<string> \{\s*return \[\];/.test(home)) {
  failures.push("BotHome.ts: defaultRules must return an empty list");
}

if (failures.length > 0) {
  console.error(`Bot product code carries personal habits:\n${failures.join("\n")}`);
  process.exit(1);
}
console.log("bot-neutral: ok");
