#!/usr/bin/env node
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import * as NodeUtil from "node:util";
import {
  installMacDesktopApp,
  inspectMacBundle,
  markNeverIndex,
  signMacBundleStable,
  verifyMacBundleSignature,
} from "./desktop-install.mjs";
import { cloneDirectorySync, hotPatchMacDesktopApp } from "./mac-hotpatch.mjs";

// When the T3 server runs this under the Electron binary (ELECTRON_RUN_AS_NODE), fs treats
// *.app/Contents/Resources/app.asar as a virtual directory and opening the archive itself fails with
// "ENOENT, <empty> not found in app.asar". These scripts read archives as plain files.
// oxlint-disable-next-line t3code/no-global-process-runtime -- Standalone fork tooling has no Effect runtime.
process.noAsar = true;

const CACHE_VERSION = 1;
const MAX_SNAPSHOTS_PER_TARGET = 2;
const VALID_TARGETS = new Set([
  "all",
  "desktop",
  "web",
  "server",
  "marketing",
  "desktop-app",
  "desktop-install",
]);

const SKIPPED_WALK_DIRS = new Set([
  ".astro",
  ".git",
  ".turbo",
  ".vite",
  ".vite-plus",
  "build",
  "dist",
  "dist-electron",
  "dist-exe",
  "node_modules",
  "target",
]);

const SKIPPED_INPUT_RELATIVE_PATHS = new Set([
  "apps/desktop/src/preview/AnnotationStyles.generated.ts",
  "apps/marketing/public/install.ps1",
  "apps/marketing/public/install.sh",
  "apps/web/src/routeTree.gen.ts",
]);

const ENV_KEYS_BY_TARGET = {
  web: [
    "APP_VERSION",
    "GITHUB_REPOSITORY",
    "HOST",
    "PORT",
    "T3CODE_BUILT_DEV",
    "T3CODE_DESKTOP_UPDATE_REPOSITORY",
    "T3CODE_SINGLE_ORIGIN_DEV",
    "T3CODE_WEB_SOURCEMAP",
    "VERCEL",
    "VERCEL_ENV",
    "VERCEL_PROJECT_PRODUCTION_URL",
    "VERCEL_URL",
  ],
  "server-pack": [
    "APP_VERSION",
    "T3CODE_CLERK_CLI_OAUTH_CLIENT_ID",
    "T3CODE_CLERK_PUBLISHABLE_KEY",
    "T3CODE_RELAY_CLIENT_OTLP_TRACES_DATASET",
    "T3CODE_RELAY_CLIENT_OTLP_TRACES_TOKEN",
    "T3CODE_RELAY_CLIENT_OTLP_TRACES_URL",
    "T3CODE_RELAY_URL",
    "T3CODE_TELEMETRY_CHANNEL",
  ],
  desktop: ["T3CODE_CLERK_PUBLISHABLE_KEY"],
  marketing: ["NODE_ENV"],
};

const TARGET_OUTPUT_CONFIG = {
  web: {
    outputDir: "apps/web/dist",
    requiredMarkers: ["apps/web/dist/index.html"],
  },
  "server-pack": {
    outputDir: "apps/server/dist",
    requiredMarkers: ["apps/server/dist/bin.mjs", "apps/server/dist/claude-history-worker.mjs"],
    // `client` is assembled separately from `apps/web/dist` so server and web can build in parallel.
    excludeSubdirFromSnapshot: "client",
  },
  desktop: {
    outputDir: "apps/desktop/dist-electron",
    requiredMarkers: [
      "apps/desktop/dist-electron/main.cjs",
      "apps/desktop/dist-electron/boot.cjs",
      "apps/desktop/dist-electron/preload.cjs",
    ],
  },
  marketing: {
    outputDir: "apps/marketing/dist",
    requiredMarkers: ["apps/marketing/dist/index.html"],
  },
};

const PRESET_UNITS = {
  all: ["web", "server-pack", "desktop", "marketing"],
  desktop: ["web", "server-pack", "desktop"],
  web: ["web"],
  server: ["web", "server-pack"],
  marketing: ["marketing"],
};

const DEV_WEB_ICON_OVERRIDES = [
  ["assets/dev/blueprint-web-favicon.ico", "dist/client/favicon.ico"],
  ["assets/dev/blueprint-web-favicon-16x16.png", "dist/client/favicon-16x16.png"],
  ["assets/dev/blueprint-web-favicon-32x32.png", "dist/client/favicon-32x32.png"],
  ["assets/dev/blueprint-web-apple-touch-180.png", "dist/client/apple-touch-icon.png"],
  ["assets/dev/blueprint-web-icon-192x192.png", "dist/client/icon-192x192.png"],
  ["assets/dev/blueprint-web-icon-512x512.png", "dist/client/icon-512x512.png"],
];

function printHelp() {
  process.stdout.write(`Usage: node fork/fast-build.mjs [options]

Incremental, parallel, content-cached build runner for this fork.

Options:
  --target <preset>         all (default), desktop, web, server, marketing, desktop-app, desktop-install
  --fast-web                Skip web sourcemaps for faster local iteration
  --sourcemap               Keep sourcemaps even for desktop-app/desktop-install builds
  -t, --typecheck           Run cached workspace typecheck concurrently with builds
  --no-cache                Bypass build cache skips/restores (still builds in parallel)
  --clean-cache             Clear local build cache before running
  -j, --concurrency <N>     Max parallel build units
  -v, --verbose             Stream subprocess output
  --platform <p>            Platform for --target desktop-app (mac|linux|win)
  --artifact-target <t>     Packaging target for --target desktop-app (e.g. dir|dmg|AppImage|nsis)
  --arch <a>                Arch for --target desktop-app (arm64|x64|universal)
  --install                 Install packaged macOS .app into /Applications (or --install-dir/--install-path)
  --install-dir <dir>       Destination directory for --install (default: /Applications)
  --install-path <path>     Full destination .app path for --install
  --quit                    Quit an existing running app before replacing it (default: never quit)
  --relaunch                Relaunch the installed app after replacing it (default: never relaunch)
  --no-quit                 No-op (kept for compatibility; never quitting is the default)
  --no-relaunch             No-op (kept for compatibility; never relaunching is the default)
  --no-register             Skip LaunchServices registration/pruning after installing
  --verify-launch           Run slow Electron --version launch probe during install
  -h, --help                Show this help
`);
}

function readJsonRecord(filePath) {
  try {
    const parsed = JSON.parse(NodeFS.readFileSync(filePath, "utf8"));
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function saveJsonAtomic(filePath, value) {
  NodeFS.mkdirSync(NodePath.dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.${process.pid}.tmp`;
  NodeFS.writeFileSync(tempPath, `${JSON.stringify(value)}\n`, "utf8");
  NodeFS.renameSync(tempPath, filePath);
}

function discoverWorkspacePackages(repoRoot) {
  const workspaceYaml = NodeFS.readFileSync(NodePath.join(repoRoot, "pnpm-workspace.yaml"), "utf8");
  const patterns = [];
  let inPackages = false;
  for (const line of workspaceYaml.split("\n")) {
    if (/^\S/.test(line)) inPackages = line.startsWith("packages:");
    if (!inPackages) continue;
    const match = line.match(/^\s+-\s+["']?([^"'\s]+)/);
    if (match?.[1]) patterns.push(match[1]);
  }

  const dirs = [];
  for (const pattern of patterns) {
    if (!pattern.endsWith("/*")) {
      dirs.push(pattern);
      continue;
    }
    const parent = pattern.slice(0, -2);
    const parentAbs = NodePath.join(repoRoot, parent);
    if (!NodeFS.existsSync(parentAbs)) continue;
    for (const entry of NodeFS.readdirSync(parentAbs, { withFileTypes: true })) {
      if (entry.isDirectory()) dirs.push(`${parent}/${entry.name}`);
    }
  }

  const packages = new Map();
  for (const dir of dirs) {
    const manifest = readJsonRecord(NodePath.join(repoRoot, dir, "package.json"));
    if (!manifest || typeof manifest.name !== "string") continue;
    const workspaceDeps = [];
    for (const group of [
      manifest.dependencies,
      manifest.devDependencies,
      manifest.peerDependencies,
    ]) {
      if (typeof group !== "object" || group === null) continue;
      for (const [depName, spec] of Object.entries(group)) {
        if (typeof spec === "string" && spec.startsWith("workspace:")) {
          workspaceDeps.push(depName);
        }
      }
    }
    packages.set(manifest.name, { dir, workspaceDeps });
  }
  return packages;
}

function resolveTransitiveDirs(packages, rootPackageName, excludePackages = new Set()) {
  const visited = new Set();
  const dirs = [];
  const visit = (name) => {
    if (visited.has(name) || excludePackages.has(name)) return;
    visited.add(name);
    const pkg = packages.get(name);
    if (!pkg) return;
    dirs.push(pkg.dir);
    for (const dep of pkg.workspaceDeps) visit(dep);
  };
  visit(rootPackageName);
  return dirs.toSorted();
}

function collectFilesFromEntries(repoRoot, entries) {
  const files = new Set();
  const walkDir = (relDir) => {
    const absDir = NodePath.join(repoRoot, relDir);
    let dirents;
    try {
      dirents = NodeFS.readdirSync(absDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const dirent of dirents) {
      const relPath = relDir ? `${relDir}/${dirent.name}` : dirent.name;
      if (dirent.isDirectory()) {
        if (!SKIPPED_WALK_DIRS.has(dirent.name)) walkDir(relPath);
      } else if (dirent.isFile()) {
        if (dirent.name.endsWith(".tsbuildinfo") || dirent.name === ".DS_Store") continue;
        if (!SKIPPED_INPUT_RELATIVE_PATHS.has(relPath)) files.add(relPath);
      }
    }
  };

  for (const entry of entries) {
    const abs = NodePath.join(repoRoot, entry);
    let stat;
    try {
      stat = NodeFS.statSync(abs);
    } catch {
      continue;
    }
    if (stat.isDirectory()) walkDir(entry);
    else if (stat.isFile()) files.add(entry);
  }
  return [...files].toSorted();
}

function hashFileWithStatCache(repoRoot, relPath, statCache) {
  const absPath = NodePath.join(repoRoot, relPath);
  let stat;
  try {
    stat = NodeFS.statSync(absPath);
  } catch {
    return null;
  }
  const cached = statCache.get(relPath);
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
    return cached.sha256;
  }
  const content = NodeFS.readFileSync(absPath);
  const sha256 = NodeCrypto.createHash("sha256").update(content).digest("hex");
  statCache.set(relPath, { mtimeMs: stat.mtimeMs, size: stat.size, sha256 });
  return sha256;
}

function computeTargetInputHash({
  repoRoot,
  target,
  packages,
  statCache,
  fastWeb,
  noSourcemap,
  platform,
  arch,
}) {
  const commonRootEntries = [
    "package.json",
    "pnpm-lock.yaml",
    "pnpm-workspace.yaml",
    "tsconfig.base.json",
    "tsconfig.effect.json",
    "vite.config.ts",
    ".env",
    ".env.local",
    "scripts/lib",
  ];

  let inputEntries;
  switch (target) {
    case "web":
      inputEntries = [
        ...commonRootEntries,
        ...resolveTransitiveDirs(packages, "@t3tools/web"),
        "third-party-licenses.config.json",
        "third-party-licenses",
        "apps/server/package.json",
        "apps/desktop/package.json",
      ];
      break;
    case "server-pack":
      inputEntries = [
        ...commonRootEntries,
        ...resolveTransitiveDirs(packages, "t3", new Set(["@t3tools/web"])),
      ];
      break;
    case "desktop":
      inputEntries = [
        ...commonRootEntries,
        ...resolveTransitiveDirs(packages, "@t3tools/desktop"),
        "native/apple-speech",
        "native/browser-secret",
      ];
      break;
    case "marketing":
      inputEntries = [
        ...commonRootEntries,
        ...resolveTransitiveDirs(packages, "@t3tools/marketing"),
        "scripts/install.sh",
        "scripts/install.ps1",
      ];
      break;
  }

  const hash = NodeCrypto.createHash("sha256");
  hash.update(`target:${target}\n`);
  hash.update(`platform:${platform}:${arch}\n`);
  if (target === "web") hash.update(`fastWeb:${String(fastWeb)}\n`);
  if (target === "server-pack" || target === "desktop") {
    hash.update(`noSourcemap:${String(noSourcemap)}\n`);
  }

  for (const [key, value] of Object.entries(process.env).toSorted(([a], [b]) =>
    a.localeCompare(b),
  )) {
    const isTargetedViteVar = target === "web" && key.startsWith("VITE_");
    if (isTargetedViteVar || ENV_KEYS_BY_TARGET[target].includes(key)) {
      hash.update(`env:${key}=${value ?? ""}\n`);
    }
  }

  for (const relPath of collectFilesFromEntries(repoRoot, inputEntries)) {
    const fileHash = hashFileWithStatCache(repoRoot, relPath, statCache);
    if (fileHash !== null) hash.update(`file:${relPath}:${fileHash}\n`);
  }

  return hash.digest("hex");
}

function readOutputMarkers(repoRoot, markers) {
  const result = {};
  for (const marker of markers) {
    try {
      const stat = NodeFS.statSync(NodePath.join(repoRoot, marker));
      if (!stat.isFile()) return null;
      result[marker] = { mtimeMs: stat.mtimeMs, size: stat.size };
    } catch {
      return null;
    }
  }
  return result;
}

function outputsMatchState(repoRoot, recorded, inputHash, requiredMarkers) {
  if (!recorded || recorded.inputHash !== inputHash) return false;
  const current = readOutputMarkers(repoRoot, requiredMarkers);
  if (!current) return false;
  for (const marker of requiredMarkers) {
    const prev = recorded.outputMarkers[marker];
    const curr = current[marker];
    if (!prev || !curr || prev.mtimeMs !== curr.mtimeMs || prev.size !== curr.size) {
      return false;
    }
  }
  return true;
}

function copyDirectoryFiltered(srcDir, destDir, excludeTopLevelEntry) {
  if (!excludeTopLevelEntry && !NodeFS.existsSync(destDir)) {
    cloneDirectorySync(srcDir, destDir);
    return;
  }
  NodeFS.mkdirSync(destDir, { recursive: true });
  for (const entry of NodeFS.readdirSync(srcDir, { withFileTypes: true })) {
    if (excludeTopLevelEntry && entry.name === excludeTopLevelEntry) continue;
    const srcChild = NodePath.join(srcDir, entry.name);
    const destChild = NodePath.join(destDir, entry.name);
    if (entry.isDirectory()) {
      NodeFS.rmSync(destChild, { recursive: true, force: true });
      cloneDirectorySync(srcChild, destChild);
    } else {
      NodeFS.cpSync(srcChild, destChild, {
        recursive: true,
        force: true,
        verbatimSymlinks: true,
      });
    }
  }
}

function removeDirectoryContentsFiltered(dir, preserveTopLevelEntry) {
  if (!NodeFS.existsSync(dir)) return;
  for (const entry of NodeFS.readdirSync(dir)) {
    if (preserveTopLevelEntry && entry === preserveTopLevelEntry) continue;
    NodeFS.rmSync(NodePath.join(dir, entry), { recursive: true, force: true });
  }
}

function deferRemoveViaTrash(targetPath, cacheRoot, deferredRemovals) {
  if (!NodeFS.existsSync(targetPath)) return;
  const trashDir = NodePath.join(cacheRoot, "trash");
  NodeFS.mkdirSync(trashDir, { recursive: true });
  const victim = NodePath.join(
    trashDir,
    `${NodePath.basename(targetPath)}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 6)}`,
  );
  NodeFS.renameSync(targetPath, victim);
  deferredRemovals.push(NodeFS.promises.rm(victim, { recursive: true, force: true }));
}

function pruneOldSnapshots(targetCacheDir, keepHash, deferredRemovals) {
  if (!NodeFS.existsSync(targetCacheDir)) return;
  const entries = NodeFS.readdirSync(targetCacheDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && !entry.name.includes("."))
    .map((entry) => ({
      name: entry.name,
      mtimeMs: NodeFS.statSync(NodePath.join(targetCacheDir, entry.name)).mtimeMs,
    }))
    .toSorted((a, b) => b.mtimeMs - a.mtimeMs);
  for (const [index, entry] of entries.entries()) {
    if (entry.name === keepHash) continue;
    if (index >= MAX_SNAPSHOTS_PER_TARGET) {
      const victim = NodePath.join(targetCacheDir, entry.name);
      deferredRemovals.push(NodeFS.promises.rm(victim, { recursive: true, force: true }));
    }
  }
}

function saveSnapshot(repoRoot, cacheRoot, target, inputHash, deferredRemovals) {
  const cfg = TARGET_OUTPUT_CONFIG[target];
  const outputAbs = NodePath.join(repoRoot, cfg.outputDir);
  if (!NodeFS.existsSync(outputAbs)) return;
  const targetCacheDir = NodePath.join(cacheRoot, "artifacts", target);
  const snapshotDir = NodePath.join(targetCacheDir, inputHash);
  const tempDir = `${snapshotDir}.${process.pid}.tmp`;
  NodeFS.rmSync(tempDir, { recursive: true, force: true });
  copyDirectoryFiltered(outputAbs, tempDir, cfg.excludeSubdirFromSnapshot);
  deferRemoveViaTrash(snapshotDir, cacheRoot, deferredRemovals);
  NodeFS.renameSync(tempDir, snapshotDir);
  pruneOldSnapshots(targetCacheDir, inputHash, deferredRemovals);
}

function tryRestoreSnapshot(repoRoot, cacheRoot, target, inputHash, deferredRemovals) {
  const cfg = TARGET_OUTPUT_CONFIG[target];
  const snapshotDir = NodePath.join(cacheRoot, "artifacts", target, inputHash);
  if (!NodeFS.existsSync(snapshotDir)) return false;
  const outputAbs = NodePath.join(repoRoot, cfg.outputDir);
  if (cfg.excludeSubdirFromSnapshot) {
    removeDirectoryContentsFiltered(outputAbs, cfg.excludeSubdirFromSnapshot);
  } else {
    deferRemoveViaTrash(outputAbs, cacheRoot, deferredRemovals);
  }
  copyDirectoryFiltered(snapshotDir, outputAbs);
  return readOutputMarkers(repoRoot, cfg.requiredMarkers) !== null;
}

function findExecutableOnPath(command, pathEnv) {
  for (const dir of (pathEnv ?? "").split(NodePath.delimiter)) {
    if (!dir) continue;
    const candidate = NodePath.join(dir, command);
    try {
      const stat = NodeFS.statSync(candidate);
      if (!stat.isFile()) continue;
      NodeFS.accessSync(candidate, NodeFS.constants.X_OK);
      return candidate;
    } catch {}
  }
  return null;
}

function buildRunnerEnv(repoRoot, cacheRoot) {
  const pathParts = [];
  const localBin = NodePath.join(repoRoot, "node_modules/.bin");
  pathParts.push(localBin);
  const currentPath = process.env.PATH ?? "";
  if (!findExecutableOnPath("pnpm", currentPath) && findExecutableOnPath("corepack", currentPath)) {
    const shimDir = NodePath.join(cacheRoot, "bin");
    const pnpmShim = NodePath.join(shimDir, "pnpm");
    const shimBody = '#!/bin/sh\nexec corepack pnpm "$@"\n';
    NodeFS.mkdirSync(shimDir, { recursive: true });
    let needsWrite = true;
    try {
      needsWrite = NodeFS.readFileSync(pnpmShim, "utf8") !== shimBody;
    } catch {}
    if (needsWrite) {
      NodeFS.writeFileSync(pnpmShim, shimBody, { mode: 0o755 });
    } else {
      NodeFS.chmodSync(pnpmShim, 0o755);
    }
    pathParts.unshift(shimDir);
  }
  if (currentPath) pathParts.push(currentPath);
  return { ...process.env, PATH: pathParts.join(NodePath.delimiter) };
}

function readGitMetadata(repoRoot) {
  const head = NodeChildProcess.spawnSync("git", ["rev-parse", "HEAD"], {
    cwd: repoRoot,
    encoding: "utf8",
  });
  const tags = NodeChildProcess.spawnSync("git", ["tag", "--points-at", "HEAD"], {
    cwd: repoRoot,
    encoding: "utf8",
  });
  return {
    head: head.status === 0 ? head.stdout.trim() : "",
    tags: tags.status === 0 ? tags.stdout.trim() : "",
  };
}

function computeDesktopBaseInputHash({
  repoRoot,
  statCache,
  resolvedPlatform,
  resolvedArch,
  artifactTarget,
  rmHash,
}) {
  const packagingEntries = [
    "scripts/build-desktop-artifact.ts",
    "scripts/lib",
    "scripts/apply-web-brand-assets.ts",
    "scripts/prepare-server-compile-cache.cjs",
    "scripts/update-release-package-versions.ts",
    "scripts/sign-macos.ts",
    "native/apple-speech",
    "native/browser-secret",
    "assets",
    "patches",
    "apps/desktop/resources",
    "apps/desktop/scripts",
    "apps/web/package.json",
    "apps/server/package.json",
    "apps/desktop/package.json",
    "packages/contracts/package.json",
    "packages/shared/src/fork/brand.json",
    "pnpm-workspace.yaml",
    "pnpm-lock.yaml",
    "package.json",
  ];
  const hash = NodeCrypto.createHash("sha256");
  hash.update(`desktop-base:${resolvedPlatform}:${resolvedArch}:${artifactTarget}\n`);
  hash.update(`resource-monitor:${rmHash}\n`);

  const git = readGitMetadata(repoRoot);
  hash.update(`git-tags:${git.tags}\n`);

  for (const [key, value] of Object.entries(process.env).toSorted(([a], [b]) =>
    a.localeCompare(b),
  )) {
    if (
      key.startsWith("T3CODE_DESKTOP_") ||
      key.startsWith("T3CODE_APPLE_") ||
      key.startsWith("T3CODE_MACOS_") ||
      key.startsWith("T3CODE_CLERK_") ||
      key.startsWith("CSC_") ||
      key.startsWith("APPLE_") ||
      key === "GITHUB_REPOSITORY"
    ) {
      hash.update(`env:${key}=${value ?? ""}\n`);
    }
  }

  for (const relPath of collectFilesFromEntries(repoRoot, packagingEntries)) {
    const fileHash = hashFileWithStatCache(repoRoot, relPath, statCache);
    if (fileHash !== null) hash.update(`file:${relPath}:${fileHash}\n`);
  }
  return hash.digest("hex");
}

function computeDesktopAppInputHash({ repoRoot, desktopBaseHash, inputHashes }) {
  const hash = NodeCrypto.createHash("sha256");
  hash.update(`base:${desktopBaseHash}\n`);
  hash.update(`web:${inputHashes.get("web") ?? ""}\n`);
  hash.update(`server-pack:${inputHashes.get("server-pack") ?? ""}\n`);
  hash.update(`desktop:${inputHashes.get("desktop") ?? ""}\n`);
  const git = readGitMetadata(repoRoot);
  hash.update(`git-head:${git.head}\n`);
  return hash.digest("hex");
}

function resolveCachedMacBundleMarkers(repoRoot, resolvedPlatform, resolvedArch, artifactTarget) {
  if (resolvedPlatform !== "mac" || artifactTarget !== "dir") return null;
  const manifest = readJsonRecord(NodePath.join(repoRoot, "release", "desktop-artifact.json"));
  if (
    !manifest ||
    manifest.platform !== resolvedPlatform ||
    manifest.arch !== resolvedArch ||
    manifest.target !== artifactTarget ||
    typeof manifest.appBundlePath !== "string"
  ) {
    return null;
  }
  try {
    const meta = inspectMacBundle(manifest.appBundlePath);
    const relBundle = NodePath.relative(repoRoot, meta.bundlePath);
    if (relBundle.startsWith("..") || NodePath.isAbsolute(relBundle)) return null;
    const relExec = NodePath.relative(repoRoot, meta.executablePath);
    const relPlist = NodePath.relative(repoRoot, meta.infoPlistPath);
    const relAsar = NodePath.join(relBundle, "Contents", "Resources", "app.asar");
    return {
      bundlePath: meta.bundlePath,
      markers: ["release/desktop-artifact.json", relPlist, relExec, relAsar],
    };
  } catch {
    return null;
  }
}

function runCommand({ label, command, args, cwd, env, baseEnv, verbose }) {
  return new Promise((resolve, reject) => {
    const mergedEnv = env ? { ...(baseEnv ?? process.env), ...env } : (baseEnv ?? process.env);
    const child = NodeChildProcess.spawn(command, args, {
      cwd,
      env: mergedEnv,
      stdio: verbose ? "inherit" : ["ignore", "pipe", "pipe"],
    });
    const chunks = [];
    if (!verbose) {
      child.stdout?.on("data", (chunk) => chunks.push(chunk));
      child.stderr?.on("data", (chunk) => chunks.push(chunk));
    }
    child.once("error", reject);
    child.once("exit", (code, signal) => {
      if (code === 0) {
        resolve();
        return;
      }
      const outputTail = Buffer.concat(chunks).toString("utf8").trim().slice(-2000);
      const reason = signal ? `signal ${signal}` : `exit ${String(code)}`;
      reject(new Error(`${label} failed (${reason})${outputTail ? `\n${outputTail}` : ""}`));
    });
  });
}

async function runWithConcurrency(items, limit, worker) {
  const queue = [...items];
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (queue.length > 0) {
      const item = queue.shift();
      if (item !== undefined) await worker(item);
    }
  });
  await Promise.all(workers);
}

async function runBuildUnit({
  repoRoot,
  cacheRoot,
  vpBin,
  baseEnv,
  target,
  fastWeb,
  noSourcemap,
  verbose,
  deferredRemovals,
}) {
  switch (target) {
    case "web": {
      const webDist = NodePath.join(repoRoot, "apps/web/dist");
      deferRemoveViaTrash(webDist, cacheRoot, deferredRemovals);
      await runCommand({
        label: "web (vp build)",
        command: vpBin,
        args: ["build"],
        cwd: NodePath.join(repoRoot, "apps/web"),
        env: fastWeb ? { T3CODE_WEB_SOURCEMAP: "0" } : undefined,
        baseEnv,
        verbose,
      });
      return;
    }
    case "server-pack":
      await runCommand({
        label: "server (vp pack)",
        command: vpBin,
        args: noSourcemap ? ["pack", "--no-sourcemap"] : ["pack"],
        cwd: NodePath.join(repoRoot, "apps/server"),
        baseEnv,
        verbose,
      });
      return;
    case "desktop": {
      const desktopDir = NodePath.join(repoRoot, "apps/desktop");
      await Promise.all([
        runCommand({
          label: "desktop (browser-secret)",
          command: process.execPath,
          args: ["scripts/build-browser-secret.mjs"],
          cwd: desktopDir,
          baseEnv,
          verbose,
        }),
        runCommand({
          label: "desktop (apple-speech)",
          command: process.execPath,
          args: ["scripts/build-apple-speech.mjs"],
          cwd: desktopDir,
          baseEnv,
          verbose,
        }),
        runCommand({
          label: "desktop (preview-annotation-css)",
          command: process.execPath,
          args: ["scripts/build-preview-annotation-css.mjs"],
          cwd: desktopDir,
          baseEnv,
          verbose,
        }),
      ]);
      await runCommand({
        label: "desktop (vp pack)",
        command: vpBin,
        args: noSourcemap ? ["pack", "--no-sourcemap"] : ["pack"],
        cwd: desktopDir,
        baseEnv,
        verbose,
      });
      return;
    }
    case "marketing": {
      const marketingDir = NodePath.join(repoRoot, "apps/marketing");
      await runCommand({
        label: "marketing (stage-install-scripts)",
        command: process.execPath,
        args: ["scripts/stage-install-scripts.mjs"],
        cwd: marketingDir,
        baseEnv,
        verbose,
      });
      await runCommand({
        label: "marketing (astro build)",
        command: NodePath.join(marketingDir, "node_modules/.bin/astro"),
        args: ["build"],
        cwd: marketingDir,
        baseEnv,
        verbose,
      });
      return;
    }
  }
}

function syncServerClient({
  repoRoot,
  cacheRoot,
  clientSyncKey,
  state,
  noCache,
  deferredRemovals,
}) {
  const webDist = NodePath.join(repoRoot, "apps/web/dist");
  const clientTarget = NodePath.join(repoRoot, "apps/server/dist/client");
  if (!NodeFS.existsSync(webDist)) return "skipped (no web dist)";

  const clientMarkers = [
    "apps/server/dist/client/index.html",
    "apps/server/dist/client/favicon.ico",
  ];
  if (
    !noCache &&
    outputsMatchState(repoRoot, state.targets["server-client"], clientSyncKey, clientMarkers)
  ) {
    return "cache-hit";
  }

  const started = performance.now();
  deferRemoveViaTrash(clientTarget, cacheRoot, deferredRemovals);
  cloneDirectorySync(webDist, clientTarget);
  for (const [srcRel, destRel] of DEV_WEB_ICON_OVERRIDES) {
    NodeFS.copyFileSync(
      NodePath.join(repoRoot, srcRel),
      NodePath.join(repoRoot, "apps/server", destRel),
    );
  }
  const markers = readOutputMarkers(repoRoot, clientMarkers);
  if (markers) {
    state.targets["server-client"] = { inputHash: clientSyncKey, outputMarkers: markers };
  }
  return `synced (${Math.round(performance.now() - started)}ms)`;
}

function resolveRustTarget(platform, arch) {
  if (platform === "mac") {
    return arch === "arm64" ? "aarch64-apple-darwin" : "x86_64-apple-darwin";
  }
  if (platform === "linux") {
    return arch === "arm64" ? "aarch64-unknown-linux-gnu" : "x86_64-unknown-linux-gnu";
  }
  return arch === "arm64" ? "aarch64-pc-windows-msvc" : "x86_64-pc-windows-msvc";
}

async function main() {
  const { values } = NodeUtil.parseArgs({
    args: process.argv.slice(2),
    options: {
      target: { type: "string", default: "all" },
      "fast-web": { type: "boolean", default: false },
      sourcemap: { type: "boolean", default: false },
      typecheck: { type: "boolean", short: "t", default: false },
      "no-cache": { type: "boolean", default: false },
      "clean-cache": { type: "boolean", default: false },
      concurrency: { type: "string", short: "j" },
      verbose: { type: "boolean", short: "v", default: false },
      platform: { type: "string" },
      "artifact-target": { type: "string" },
      arch: { type: "string" },
      install: { type: "boolean", default: false },
      "install-dir": { type: "string" },
      "install-path": { type: "string" },
      quit: { type: "boolean", default: false },
      relaunch: { type: "boolean", default: false },
      "no-quit": { type: "boolean", default: false },
      "no-relaunch": { type: "boolean", default: false },
      "no-register": { type: "boolean", default: false },
      "verify-launch": { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
    },
  });

  if (values.help) {
    printHelp();
    return;
  }

  const rawTarget = values.target;
  if (!VALID_TARGETS.has(rawTarget)) {
    throw new Error(
      `Invalid --target '${rawTarget}'. Expected one of: ${[...VALID_TARGETS].join(", ")}`,
    );
  }

  const installRequested =
    rawTarget === "desktop-install" ||
    values.install ||
    Boolean(values["install-dir"]) ||
    Boolean(values["install-path"]);
  const target =
    rawTarget === "desktop-install" || (rawTarget === "all" && installRequested)
      ? "desktop-app"
      : rawTarget;

  if (installRequested && target !== "desktop-app") {
    throw new Error(`--install cannot be combined with --target '${rawTarget}'.`);
  }

  const repoRoot = NodePath.resolve(NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)), "..");
  const vpBin = NodePath.join(repoRoot, "node_modules/.bin/vp");
  const cacheRoot = NodePath.join(repoRoot, "node_modules/.cache/fork-build");
  const noCache = values["no-cache"];
  // Desktop packaging excludes all *.map files anyway; skip emitting them unless --sourcemap is passed.
  const noSourcemap = target === "desktop-app" && !values.sourcemap;
  const fastWeb = values["fast-web"] || noSourcemap;
  const verbose = values.verbose;

  if (values["clean-cache"]) {
    NodeFS.rmSync(cacheRoot, { recursive: true, force: true });
  }

  const baseEnv = buildRunnerEnv(repoRoot, cacheRoot);

  const cores = NodeOS.availableParallelism();
  const requestedConcurrency = values.concurrency ? Number(values.concurrency) : undefined;
  if (
    requestedConcurrency !== undefined &&
    (!Number.isSafeInteger(requestedConcurrency) || requestedConcurrency < 1)
  ) {
    throw new Error("--concurrency must be a positive integer.");
  }
  const buildConcurrency = requestedConcurrency ?? Math.max(2, Math.min(4, cores));
  const typecheckConcurrency = Math.max(4, Math.min(8, Math.floor(cores / 2)));

  // oxlint-disable-next-line t3code/no-global-process-runtime -- Standalone build CLI has no Effect runtime.
  const hostPlatform = NodeOS.platform();
  // oxlint-disable-next-line t3code/no-global-process-runtime -- Standalone build CLI has no Effect runtime.
  const hostArch = NodeOS.arch();

  const resolvedPlatform =
    values.platform ??
    (hostPlatform === "darwin" ? "mac" : hostPlatform === "win32" ? "win" : "linux");
  const resolvedArch = values.arch ?? (hostArch === "arm64" ? "arm64" : "x64");
  const artifactTarget =
    values["artifact-target"] ?? (resolvedPlatform === "mac" ? "dir" : undefined);

  if (installRequested) {
    if (hostPlatform !== "darwin" || resolvedPlatform !== "mac") {
      throw new Error("--install is only supported for macOS builds on macOS.");
    }
    if (artifactTarget !== "dir") {
      throw new Error(`--install requires --artifact-target dir (got '${artifactTarget}').`);
    }
  }

  const totalStarted = performance.now();
  const statCachePath = NodePath.join(cacheRoot, "stat-cache.json");
  const statePath = NodePath.join(cacheRoot, "state.json");
  const statCache = new Map(Object.entries(readJsonRecord(statCachePath) ?? {}));
  const loadedState = readJsonRecord(statePath);
  const state =
    loadedState?.version === CACHE_VERSION &&
    typeof loadedState.targets === "object" &&
    loadedState.targets !== null
      ? { version: CACHE_VERSION, targets: { ...loadedState.targets } }
      : { version: CACHE_VERSION, targets: {} };

  const packages = discoverWorkspacePackages(repoRoot);
  const units = PRESET_UNITS[target === "desktop-app" ? "desktop" : target];
  const inputHashes = new Map(
    units.map((unit) => [
      unit,
      computeTargetInputHash({
        repoRoot,
        target: unit,
        packages,
        statCache,
        fastWeb,
        noSourcemap,
        platform: hostPlatform,
        arch: hostArch,
      }),
    ]),
  );

  const deferredRemovals = [];
  const reports = [];
  const buildAllUnits = runWithConcurrency(units, buildConcurrency, async (unit) => {
    const started = performance.now();
    const inputHash = inputHashes.get(unit);
    const cfg = TARGET_OUTPUT_CONFIG[unit];

    if (
      !noCache &&
      outputsMatchState(repoRoot, state.targets[unit], inputHash, cfg.requiredMarkers)
    ) {
      reports.push({
        unit,
        status: "cache-hit (in-place)",
        durationMs: performance.now() - started,
      });
      return;
    }

    if (!noCache && tryRestoreSnapshot(repoRoot, cacheRoot, unit, inputHash, deferredRemovals)) {
      const markers = readOutputMarkers(repoRoot, cfg.requiredMarkers);
      if (markers) state.targets[unit] = { inputHash, outputMarkers: markers };
      reports.push({
        unit,
        status: "cache-hit (snapshot)",
        durationMs: performance.now() - started,
      });
      return;
    }

    await runBuildUnit({
      repoRoot,
      cacheRoot,
      vpBin,
      baseEnv,
      target: unit,
      fastWeb,
      noSourcemap,
      verbose,
      deferredRemovals,
    });
    saveSnapshot(repoRoot, cacheRoot, unit, inputHash, deferredRemovals);
    const markers = readOutputMarkers(repoRoot, cfg.requiredMarkers);
    if (markers) state.targets[unit] = { inputHash, outputMarkers: markers };
    reports.push({ unit, status: "rebuilt", durationMs: performance.now() - started });
  });

  const typecheckPromise = values.typecheck
    ? (async () => {
        const started = performance.now();
        await runCommand({
          label: "typecheck",
          command: vpBin,
          args: [
            "run",
            "-r",
            "--cache",
            "--concurrency-limit",
            String(typecheckConcurrency),
            "typecheck",
          ],
          cwd: repoRoot,
          baseEnv,
          verbose,
        });
        reports.push({
          unit: "typecheck",
          status: "passed",
          durationMs: performance.now() - started,
        });
      })()
    : Promise.resolve();

  await Promise.all([buildAllUnits, typecheckPromise]);

  let packagedBundlePath = null;
  if (target === "desktop-app") {
    const started = performance.now();
    const rustTarget = resolveRustTarget(resolvedPlatform, resolvedArch);
    const rmName = resolvedPlatform === "win" ? "t3-resource-monitor.exe" : "t3-resource-monitor";
    const rmRelPath = NodePath.join(
      "native/resource-monitor/target",
      rustTarget,
      "release",
      rmName,
    );
    const rmHash = NodeCrypto.createHash("sha256")
      .update(`${rustTarget}\n`)
      .update(
        collectFilesFromEntries(repoRoot, ["native/resource-monitor"])
          .map((rel) => `${rel}:${hashFileWithStatCache(repoRoot, rel, statCache) ?? ""}`)
          .join("\n"),
      )
      .digest("hex");
    const reuseRm =
      !noCache &&
      resolvedArch !== "universal" &&
      outputsMatchState(repoRoot, state.targets["resource-monitor"], rmHash, [rmRelPath]);

    const desktopBaseHash = computeDesktopBaseInputHash({
      repoRoot,
      statCache,
      resolvedPlatform,
      resolvedArch,
      artifactTarget: artifactTarget ?? "default",
      rmHash,
    });
    const desktopAppHash = computeDesktopAppInputHash({
      repoRoot,
      desktopBaseHash,
      inputHashes,
    });

    const cachedBundle =
      !noCache && resolvedPlatform === "mac" && artifactTarget === "dir"
        ? resolveCachedMacBundleMarkers(repoRoot, resolvedPlatform, resolvedArch, artifactTarget)
        : null;
    let desktopAppCacheHit = false;
    if (
      cachedBundle &&
      outputsMatchState(
        repoRoot,
        state.targets["desktop-app"],
        desktopAppHash,
        cachedBundle.markers,
      )
    ) {
      try {
        verifyMacBundleSignature(cachedBundle.bundlePath);
        desktopAppCacheHit = true;
        packagedBundlePath = cachedBundle.bundlePath;
      } catch {}
    }

    if (desktopAppCacheHit) {
      if (units.includes("web") && units.includes("server-pack")) {
        reports.push({
          unit: "server-client",
          status: "cache-hit (packaged)",
          durationMs: 0,
        });
      }
      reports.push({
        unit: "desktop-app",
        status: "cache-hit (in-place)",
        durationMs: performance.now() - started,
      });
    } else {
      if (units.includes("web") && units.includes("server-pack")) {
        const syncStarted = performance.now();
        const clientSyncKey = NodeCrypto.createHash("sha256")
          .update(`${inputHashes.get("web")}:${inputHashes.get("server-pack")}`)
          .digest("hex");
        const status = syncServerClient({
          repoRoot,
          cacheRoot,
          clientSyncKey,
          state,
          noCache,
          deferredRemovals,
        });
        reports.push({
          unit: "server-client",
          status,
          durationMs: performance.now() - syncStarted,
        });
      }

      const desktopBaseDir = NodePath.join(
        cacheRoot,
        "desktop-base",
        `${resolvedPlatform}-${resolvedArch}-${artifactTarget ?? "default"}`,
      );
      const desktopBaseMetaPath = NodePath.join(desktopBaseDir, "meta.json");
      const desktopBaseMeta = readJsonRecord(desktopBaseMetaPath);
      const baseBundleName =
        typeof desktopBaseMeta?.bundleName === "string" ? desktopBaseMeta.bundleName : null;
      const baseAppPath = baseBundleName ? NodePath.join(desktopBaseDir, baseBundleName) : null;
      const canHotPatch =
        !noCache &&
        hostPlatform === "darwin" &&
        resolvedPlatform === "mac" &&
        artifactTarget === "dir" &&
        process.env.T3CODE_DESKTOP_SIGNED !== "true" &&
        process.env.T3CODE_DESKTOP_MOCK_UPDATES !== "true" &&
        !process.env.T3CODE_DESKTOP_OUTPUT_DIR &&
        !process.env.CSC_LINK &&
        desktopBaseMeta?.baseHash === desktopBaseHash &&
        Boolean(baseAppPath) &&
        NodeFS.existsSync(NodePath.join(baseAppPath, "Contents/Resources/app.asar")) &&
        NodeFS.existsSync(NodePath.join(baseAppPath, "Contents/Info.plist"));

      if (canHotPatch) {
        const archDir = resolvedArch === "universal" ? "mac-universal" : `mac-${resolvedArch}`;
        const releaseDir = NodePath.join(repoRoot, "release");
        const outputAppPath = NodePath.join(releaseDir, archDir, baseBundleName);
        hotPatchMacDesktopApp({
          repoRoot,
          baseAppPath,
          baseServerHash: desktopBaseMeta.serverHash ?? "",
          serverHash: inputHashes.get("server-pack") ?? "",
          webHash: inputHashes.get("web") ?? "",
          prevAppPath:
            cachedBundle?.bundlePath ?? (NodeFS.existsSync(outputAppPath) ? outputAppPath : null),
          prevWebHash: state.targets["desktop-app"]?.webHash ?? "",
          outputAppPath,
          appVersion: desktopBaseMeta.appVersion ?? "0.1.13",
        });
        const manifestPath = NodePath.join(releaseDir, "desktop-artifact.json");
        if (desktopBaseMeta.artifactManifest) {
          saveJsonAtomic(manifestPath, {
            ...desktopBaseMeta.artifactManifest,
            appBundlePath: outputAppPath,
          });
        }
        markNeverIndex(releaseDir);
        packagedBundlePath = outputAppPath;
        const packaged = resolveCachedMacBundleMarkers(
          repoRoot,
          resolvedPlatform,
          resolvedArch,
          artifactTarget,
        );
        if (packaged) {
          const desktopMarkers = readOutputMarkers(repoRoot, packaged.markers);
          if (desktopMarkers) {
            state.targets["desktop-app"] = {
              inputHash: desktopAppHash,
              webHash: inputHashes.get("web") ?? "",
              outputMarkers: desktopMarkers,
            };
          }
        }
        reports.push({
          unit: "desktop-app",
          status: "hot-patched",
          durationMs: performance.now() - started,
        });
      } else {
        const artifactArgs = [
          "scripts/build-desktop-artifact.ts",
          "--skip-build",
          "--platform",
          resolvedPlatform,
          "--arch",
          resolvedArch,
          ...(artifactTarget ? ["--target", artifactTarget] : []),
          ...(verbose ? ["--verbose"] : []),
        ];

        await runCommand({
          label: "desktop-app (build-desktop-artifact)",
          command: process.execPath,
          args: artifactArgs,
          cwd: repoRoot,
          env: reuseRm ? { T3CODE_DESKTOP_REUSE_RESOURCE_MONITOR: "1" } : undefined,
          baseEnv,
          verbose,
        });

        markNeverIndex(NodePath.join(repoRoot, "release"));
        if (resolvedArch !== "universal") {
          const rmMarkers = readOutputMarkers(repoRoot, [rmRelPath]);
          if (rmMarkers)
            state.targets["resource-monitor"] = { inputHash: rmHash, outputMarkers: rmMarkers };
        }
        const packaged = resolveCachedMacBundleMarkers(
          repoRoot,
          resolvedPlatform,
          resolvedArch,
          artifactTarget,
        );
        if (packaged) {
          packagedBundlePath = packaged.bundlePath;
          const desktopMarkers = readOutputMarkers(repoRoot, packaged.markers);
          if (desktopMarkers) {
            state.targets["desktop-app"] = {
              inputHash: desktopAppHash,
              webHash: inputHashes.get("web") ?? "",
              outputMarkers: desktopMarkers,
            };
          }
          if (
            hostPlatform === "darwin" &&
            resolvedPlatform === "mac" &&
            artifactTarget === "dir" &&
            process.env.T3CODE_DESKTOP_SIGNED !== "true" &&
            process.env.T3CODE_DESKTOP_MOCK_UPDATES !== "true" &&
            !process.env.T3CODE_DESKTOP_OUTPUT_DIR
          ) {
            const manifest = readJsonRecord(
              NodePath.join(repoRoot, "release", "desktop-artifact.json"),
            );
            const bundleName = NodePath.basename(packaged.bundlePath);
            const nextBaseApp = NodePath.join(desktopBaseDir, bundleName);
            const tempBaseApp = `${nextBaseApp}.${process.pid}.tmp`;
            NodeFS.mkdirSync(desktopBaseDir, { recursive: true });
            NodeFS.rmSync(tempBaseApp, { recursive: true, force: true });
            cloneDirectorySync(packaged.bundlePath, tempBaseApp);
            NodeFS.rmSync(nextBaseApp, { recursive: true, force: true });
            NodeFS.renameSync(tempBaseApp, nextBaseApp);
            saveJsonAtomic(desktopBaseMetaPath, {
              baseHash: desktopBaseHash,
              serverHash: inputHashes.get("server-pack") ?? "",
              appVersion: manifest?.version ?? "0.1.13",
              bundleName,
              artifactManifest: manifest,
            });
          }
        }
        reports.push({
          unit: "desktop-app",
          status: reuseRm ? "packaged (reused resource-monitor)" : "packaged",
          durationMs: performance.now() - started,
        });
      }
    }
  } else if (units.includes("web") && units.includes("server-pack")) {
    const syncStarted = performance.now();
    const clientSyncKey = NodeCrypto.createHash("sha256")
      .update(`${inputHashes.get("web")}:${inputHashes.get("server-pack")}`)
      .digest("hex");
    const status = syncServerClient({
      repoRoot,
      cacheRoot,
      clientSyncKey,
      state,
      noCache,
      deferredRemovals,
    });
    reports.push({ unit: "server-client", status, durationMs: performance.now() - syncStarted });
  }

  saveJsonAtomic(statCachePath, Object.fromEntries(statCache));
  saveJsonAtomic(statePath, state);

  if (installRequested) {
    if (!packagedBundlePath) {
      throw new Error(
        "Packaged macOS .app bundle path could not be resolved from release/desktop-artifact.json.",
      );
    }
    const installStarted = performance.now();
    const destAppPath = values["install-path"]
      ? NodePath.resolve(values["install-path"])
      : NodePath.join(
          values["install-dir"] ? NodePath.resolve(values["install-dir"]) : "/Applications",
          NodePath.basename(packagedBundlePath),
        );
    const quitRequested = Boolean(values.quit) && !values["no-quit"];
    const relaunchRequested = Boolean(values.relaunch) && !values["no-relaunch"];
    let sourceSha = null;
    try {
      const shaRes = NodeChildProcess.spawnSync("git", ["-C", repoRoot, "rev-parse", "HEAD"], {
        encoding: "utf8",
        timeout: 5000,
      });
      const candidate = (shaRes.stdout ?? "").trim();
      if (shaRes.status === 0 && /^[0-9a-f]{7,40}$/i.test(candidate)) {
        sourceSha = candidate;
      }
    } catch {}
    // Sign the release bundle itself so the installed copy matches it byte-for-byte.
    signMacBundleStable(packagedBundlePath);
    const installResult = await installMacDesktopApp({
      srcBundle: packagedBundlePath,
      destAppPath,
      quit: quitRequested,
      relaunch: relaunchRequested,
      register: values["no-register"] ? false : undefined,
      extraStalePaths: [packagedBundlePath],
      verifyLaunch: Boolean(values["verify-launch"]),
      sourceSha,
      repoPath: repoRoot,
    });
    const metaTag = [
      installResult.sourceSha ? `sha=${installResult.sourceSha.slice(0, 10)}` : null,
      installResult.artifactDigest ? `digest=${installResult.artifactDigest.slice(0, 12)}` : null,
    ]
      .filter(Boolean)
      .join(" ");
    const baseStatus = installResult.handedOff
      ? `handed-off (${installResult.logPath})`
      : installResult.status === "up-to-date"
        ? `up-to-date -> ${installResult.installedPath}`
        : installResult.status === "staged"
          ? `staged (swap on exit -> ${installResult.destAppPath}, watcher pid=${installResult.watcherPid})`
          : installResult.relaunchedPids.length > 0
            ? `installed & relaunched -> ${installResult.installedPath}`
            : `installed -> ${installResult.installedPath}`;
    const status = metaTag ? `${baseStatus} [${metaTag}]` : baseStatus;
    reports.push({
      unit: "desktop-install",
      status,
      durationMs: performance.now() - installStarted,
    });
  }

  await Promise.allSettled(deferredRemovals);

  const totalSec = ((performance.now() - totalStarted) / 1000).toFixed(2);
  const formattedRows = reports.map(
    (r) => `  ${r.unit.padEnd(15)} ${r.status.padEnd(30)} ${(r.durationMs / 1000).toFixed(2)}s`,
  );
  process.stdout.write(
    `[fast-build] target=${rawTarget} total=${totalSec}s\n${formattedRows.join("\n")}\n`,
  );
}

main().catch((error) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
