#!/usr/bin/env node
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import * as NodeUtil from "node:util";

// When the T3 server runs this under the Electron binary (ELECTRON_RUN_AS_NODE), fs treats
// *.app/Contents/Resources/app.asar as a virtual directory and opening the archive itself fails with
// "ENOENT, <empty> not found in app.asar". These scripts read archives as plain files.
process.noAsar = true;

// oxlint-disable-next-line t3code/no-global-process-runtime -- Standalone install CLI has no Effect runtime.
const HOST_PLATFORM = NodeOS.platform();
// oxlint-disable-next-line t3code/no-global-process-runtime -- Standalone install CLI has no Effect runtime.
const HOST_ARCH = NodeOS.arch();
const LSREGISTER_PATH =
  "/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister";
const DEFAULT_QUIT_WAIT_MS = 20_000;
const DEFAULT_LAUNCH_WAIT_MS = 12_000;
const DEFAULT_LOCK_WAIT_MS = 30_000;
const DEFAULT_WATCHER_READY_WAIT_MS = 8_000;
const DEFAULT_WATCH_HEARTBEAT_SEC = 15;
const STAGING_PREFIX = ".cooool-agent-install.";
const PENDING_PREFIX = ".cooool-agent-pending.";

const STRIPPED_LAUNCH_ENV_EXACT = new Set([
  "ELECTRON_RUN_AS_NODE",
  "ELECTRON_NO_ASAR",
  "NODE_OPTIONS",
  "T3CODE_DESKTOP_HOST_SCOPE",
  "__CFBundleIdentifier",
  "VITE_DEV_SERVER_URL",
  "T3_ACP_MCP_NODE",
  "T3_ACP_MCP_ENTRYPOINT",
  "T3_ACP_MCP_CALL",
]);

const STRIPPED_LAUNCH_ENV_PREFIXES = ["HC_", "HERDR_", "CLAUDE", "ANTIGRAVITY_"];
const sleepBuffer = new Int32Array(new SharedArrayBuffer(4));

function sleepSync(ms) {
  Atomics.wait(sleepBuffer, 0, 0, ms);
}

function sleepAsync(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function pathExists(targetPath) {
  try {
    NodeFS.lstatSync(targetPath);
    return true;
  } catch (error) {
    if (error?.code === "ENOENT") return false;
    throw error;
  }
}

function tryRealpath(targetPath) {
  const abs = NodePath.resolve(targetPath);
  try {
    return NodeFS.realpathSync.native(abs);
  } catch {
    return abs;
  }
}

function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

function runChecked(command, args, options = {}) {
  const result = NodeChildProcess.spawnSync(command, args, {
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
    ...options,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    const detail = `${result.stderr ?? ""}${result.stdout ?? ""}`.trim();
    throw new Error(detail || `${command} ${args.join(" ")} exited ${result.status}`);
  }
  return result.stdout ?? "";
}

/**
 * Mark a directory as excluded from Spotlight indexing.
 */
export function markNeverIndex(dir) {
  try {
    NodeFS.mkdirSync(dir, { recursive: true });
    NodeFS.writeFileSync(NodePath.join(dir, ".metadata_never_index"), "");
  } catch {}
}

/**
 * Build an environment map stripped of Electron/agent host variables for launching the .app cleanly.
 */
export function detachedLaunchEnv(extraEnv = {}) {
  const env = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue;
    if (STRIPPED_LAUNCH_ENV_EXACT.has(key)) continue;
    if (STRIPPED_LAUNCH_ENV_PREFIXES.some((prefix) => key.startsWith(prefix))) continue;
    env[key] = value;
  }
  for (const [key, value] of Object.entries(extraEnv)) {
    if (value === undefined) {
      delete env[key];
    } else {
      env[key] = value;
    }
  }
  return env;
}

function readInfoPlistJson(infoPlistPath) {
  const raw = runChecked("plutil", ["-convert", "json", "-o", "-", infoPlistPath]);
  const parsed = JSON.parse(raw);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error(`Invalid Info.plist JSON structure at ${infoPlistPath}`);
  }
  return parsed;
}

function readPlistRaw(infoPlistPath, key) {
  const parsed = readInfoPlistJson(infoPlistPath);
  const val = parsed[key];
  if (val === undefined || val === null) {
    throw new Error(`Missing ${key} in ${infoPlistPath}`);
  }
  return String(val).trim();
}

function cloneOrCopyBundle(srcBundlePath, destBundlePath) {
  if (HOST_PLATFORM === "darwin") {
    const res = NodeChildProcess.spawnSync("cp", ["-cR", srcBundlePath, destBundlePath], {
      stdio: "pipe",
    });
    if (res.status === 0) return;
    NodeFS.rmSync(destBundlePath, { recursive: true, force: true });
  }
  runChecked("/usr/bin/ditto", [srcBundlePath, destBundlePath]);
}

function verifyBundleAsarSanity(bundlePath, meta) {
  const execHeader = Buffer.allocUnsafe(4);
  const execFd = NodeFS.openSync(meta.executablePath, "r");
  try {
    if (NodeFS.readSync(execFd, execHeader, 0, 4, 0) !== 4) {
      throw new Error(`Empty executable at ${meta.executablePath}`);
    }
    const magic = execHeader.readUInt32BE(0);
    // Mach-O 64/32/universal magics (BE or LE)
    if (
      magic !== 0xcffaedfe &&
      magic !== 0xfeedfacf &&
      magic !== 0xcafebabe &&
      magic !== 0xbebafeca &&
      magic !== 0xcefaedfe &&
      magic !== 0xfeedface
    ) {
      throw new Error(`Executable at ${meta.executablePath} is not a valid Mach-O binary`);
    }
  } finally {
    NodeFS.closeSync(execFd);
  }

  const asarPath = NodePath.join(bundlePath, "Contents", "Resources", "app.asar");
  const fd = NodeFS.openSync(asarPath, "r");
  let headerString;
  let header;
  let dataStart;
  try {
    const archiveSize = NodeFS.fstatSync(fd).size;
    const sizeBuf = Buffer.allocUnsafe(8);
    if (NodeFS.readSync(fd, sizeBuf, 0, 8, 0) !== 8) {
      throw new Error(`Invalid app.asar header in ${asarPath}`);
    }
    const headerSize = sizeBuf.readUInt32LE(4);
    if (headerSize < 8 || headerSize > archiveSize - 8) {
      throw new Error(`Corrupt app.asar header size in ${asarPath}`);
    }
    const headerBuf = Buffer.allocUnsafe(headerSize);
    if (NodeFS.readSync(fd, headerBuf, 0, headerSize, 8) !== headerSize) {
      throw new Error(`Truncated app.asar header in ${asarPath}`);
    }
    const strLen = headerBuf.readUInt32LE(4);
    headerString = headerBuf.toString("utf8", 8, 8 + strLen);
    header = JSON.parse(headerString);
    dataStart = 8 + headerSize;

    const lookup = (relPath) => {
      let node = header;
      for (const seg of relPath.split("/")) {
        if (!node?.files || !(seg in node.files)) return null;
        node = node.files[seg];
      }
      return node;
    };

    const requiredEntries = [
      "package.json",
      "apps/desktop/dist-electron/boot.cjs",
      "apps/desktop/dist-electron/main.cjs",
      "apps/server/dist/bin.mjs",
      "apps/server/dist/client/index.html",
    ];
    for (const rel of requiredEntries) {
      const entry = lookup(rel);
      if (!entry || typeof entry.size !== "number" || entry.size <= 0) {
        throw new Error(`Missing or empty ${rel} inside ${asarPath}`);
      }
    }

    const pkgEntry = lookup("package.json");
    const pkgBuf = Buffer.allocUnsafe(pkgEntry.size);
    NodeFS.readSync(fd, pkgBuf, 0, pkgEntry.size, dataStart + Number(pkgEntry.offset));
    const pkgJson = JSON.parse(pkgBuf.toString("utf8"));
    if (meta.version && pkgJson.version && pkgJson.version !== meta.version) {
      throw new Error(
        `app.asar version (${pkgJson.version}) does not match Info.plist (${meta.version})`,
      );
    }
  } finally {
    NodeFS.closeSync(fd);
  }

  const expectedAsarIntegrity = meta.electronAsarIntegrity?.["Resources/app.asar"]?.hash;
  if (typeof expectedAsarIntegrity === "string" && expectedAsarIntegrity.length > 0) {
    const actualAsarIntegrity = NodeCrypto.createHash("sha256").update(headerString).digest("hex");
    if (actualAsarIntegrity !== expectedAsarIntegrity) {
      throw new Error(
        `ElectronAsarIntegrity mismatch in ${bundlePath}: Info.plist expects ${expectedAsarIntegrity}, app.asar is ${actualAsarIntegrity}`,
      );
    }
  }
}

/**
 * Validate a macOS .app bundle structure and Info.plist metadata.
 */
export function inspectMacBundle(bundlePath, options = {}) {
  const { requireAppExtension = true } = options;
  const resolved = NodePath.resolve(bundlePath);
  const stat = NodeFS.lstatSync(resolved);
  if (
    stat.isSymbolicLink() ||
    !stat.isDirectory() ||
    (requireAppExtension && !resolved.endsWith(".app"))
  ) {
    throw new Error(`Invalid macOS app bundle: ${resolved}`);
  }
  const infoPlistPath = NodePath.join(resolved, "Contents", "Info.plist");
  if (!pathExists(infoPlistPath)) {
    throw new Error(`Missing Info.plist in ${resolved}`);
  }
  const plist = readInfoPlistJson(infoPlistPath);
  const bundleId = String(plist.CFBundleIdentifier ?? "").trim();
  const executableName = String(plist.CFBundleExecutable ?? "").trim();
  const version = String(plist.CFBundleShortVersionString ?? "").trim();
  const displayName = String(plist.CFBundleDisplayName ?? plist.CFBundleName ?? "").trim();
  if (!bundleId || !executableName) {
    throw new Error(`Incomplete Info.plist metadata in ${resolved}`);
  }

  const executablePath = NodePath.join(resolved, "Contents", "MacOS", executableName);
  NodeFS.accessSync(executablePath, NodeFS.constants.X_OK);

  return {
    bundlePath: resolved,
    infoPlistPath,
    bundleId,
    executableName,
    executablePath,
    version,
    displayName,
    electronAsarIntegrity: plist.ElectronAsarIntegrity ?? null,
  };
}

/**
 * Remove com.apple.quarantine extended attributes recursively if present.
 */
export function stripQuarantine(bundlePath) {
  if (HOST_PLATFORM !== "darwin") return;
  const result = NodeChildProcess.spawnSync("xattr", ["-dr", "com.apple.quarantine", bundlePath], {
    encoding: "utf8",
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    const stderr = (result.stderr ?? "").trim();
    if (!stderr || stderr.includes("No such xattr")) return;
    throw new Error(`Failed to clear quarantine attribute on ${bundlePath}: ${stderr}`);
  }
}

// Ad-hoc signatures pin TCC grants and Keychain ACLs to one build's cdhash, so every rebuild
// re-prompts for permissions and the Keychain password. A stable certificate keeps the
// designated requirement (bundle id + certificate) identical across builds.
const PREFERRED_SIGN_IDENTITY = "7072333C15A224D543D368D5C1D815F7A795AE10";

function resolveStableSignIdentity() {
  const result = NodeChildProcess.spawnSync(
    "security",
    ["find-identity", "-v", "-p", "codesigning"],
    {
      encoding: "utf8",
    },
  );
  const identities =
    result.status === 0
      ? [...(result.stdout ?? "").matchAll(/^\s*\d+\)\s+([0-9A-F]{40})\s+"(.+)"\s*$/gm)].map(
          (m) => ({
            hash: m[1],
            name: m[2],
          }),
        )
      : [];
  const override = process.env.COOOOL_AGENT_SIGN_IDENTITY?.trim();
  if (override === "-") return null;
  const wanted = override || PREFERRED_SIGN_IDENTITY;
  return (
    identities.find((identity) => identity.hash === wanted || identity.name === wanted) ??
    (override ? { hash: override, name: override } : identities[0]) ??
    null
  );
}

function bundleSignedBy(bundlePath, identity) {
  const info = NodeChildProcess.spawnSync("codesign", ["-dvv", bundlePath], { encoding: "utf8" });
  if (info.status !== 0) return false;
  const authority = /^Authority=(.+)$/m.exec(info.stderr ?? "")?.[1]?.trim();
  return authority === identity.name;
}

/**
 * Re-sign a macOS .app with a stable local certificate (falls back to the existing ad-hoc signature).
 */
export function signMacBundleStable(bundlePath, { preserveExisting = false } = {}) {
  if (HOST_PLATFORM !== "darwin") return false;
  const identity = resolveStableSignIdentity();
  if (!identity) return false;
  if (bundleSignedBy(bundlePath, identity)) return true;
  const sign = (path) => {
    runChecked("codesign", [
      "--force",
      "--deep",
      "--sign",
      identity.hash,
      "--timestamp=none",
      path,
    ]);
    verifyMacBundleSignature(path);
  };
  if (!preserveExisting) {
    sign(bundlePath);
    return true;
  }

  const staging = NodeFS.mkdtempSync(NodePath.join(NodePath.dirname(bundlePath), ".stable-sign-"));
  const signed = NodePath.join(staging, "signed.app");
  const original = NodePath.join(staging, "original.app");
  try {
    cloneOrCopyBundle(bundlePath, signed);
    sign(signed);
    NodeFS.renameSync(bundlePath, original);
    try {
      NodeFS.renameSync(signed, bundlePath);
    } catch (error) {
      try {
        NodeFS.renameSync(original, bundlePath);
      } catch {
        throw new Error(`Could not restore ${bundlePath}; original bundle is at ${original}`, {
          cause: error,
        });
      }
      throw error;
    }
    NodeFS.rmSync(original, { recursive: true, force: true });
  } finally {
    if (!pathExists(original)) NodeFS.rmSync(staging, { recursive: true, force: true });
  }
  return true;
}

/**
 * Verify code signature across the .app bundle (shallow strict by default; pass { deep: true } for full framework traversal).
 */
export function verifyMacBundleSignature(bundlePath, options = {}) {
  if (HOST_PLATFORM !== "darwin") return;
  const args = options.deep
    ? ["--verify", "--deep", "--strict", "--verbose=2", bundlePath]
    : ["--verify", "--strict", bundlePath];
  runChecked("codesign", args);
}

/**
 * Verify the packaged executable launches with --version and prints the expected version.
 */
export function verifyBundleExecutableVersion(executablePath, expectedVersion) {
  const result = NodeChildProcess.spawnSync(executablePath, ["--version"], {
    encoding: "utf8",
    env: detachedLaunchEnv(),
    timeout: 15_000,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    const detail = `${result.stderr ?? ""}${result.stdout ?? ""}`.trim();
    throw new Error(
      `Version check failed for ${executablePath}: ${detail || `exit ${result.status}`}`,
    );
  }
  const actualVersion = (result.stdout ?? "").trim();
  if (expectedVersion && actualVersion !== expectedVersion) {
    throw new Error(
      `Bundle executable version mismatch at ${executablePath}: expected ${expectedVersion}, got ${actualVersion || "<empty>"}`,
    );
  }
  return actualVersion;
}

export function unregisterMacBundle(bundlePath) {
  if (HOST_PLATFORM !== "darwin" || !bundlePath) return;
  NodeChildProcess.spawnSync(LSREGISTER_PATH, ["-u", bundlePath], { stdio: "ignore" });
}

function isConfirmedStaleMacBundlePath(rawPath, canonicalReal, explicitStaleSet, bundleName) {
  const abs = NodePath.resolve(rawPath);
  const real = tryRealpath(abs);
  if (real === canonicalReal || abs === canonicalReal) return false;
  if (explicitStaleSet.has(abs) || explicitStaleSet.has(real)) return true;
  if (
    abs.includes(`/${STAGING_PREFIX}`) ||
    abs.includes(`/${PENDING_PREFIX}`) ||
    abs.includes("/.Trash/") ||
    abs.includes("/.Trashes/")
  ) {
    return true;
  }
  // Never unregister another coexisting live .app installation on disk unless explicitly marked stale.
  if (pathExists(abs)) return false;
  const volMatch = abs.match(/^\/Volumes\/([^/]+)\//);
  if (volMatch && !pathExists(`/Volumes/${volMatch[1]}`)) {
    return false;
  }
  if (bundleName && abs.endsWith(`/${bundleName}`)) return true;
  return true;
}

/**
 * Remove stale LaunchServices entries for the bundle id and register the canonical install path.
 * Only dumps the full LaunchServices database when requested (e.g. first install or stale cleanup).
 */
export function pruneLaunchServicesRegistrations(
  canonicalPath,
  bundleId,
  explicitStalePaths = [],
  options = {},
) {
  if (HOST_PLATFORM !== "darwin") return;
  const { fullPrune = true } = options;
  const canonical = tryRealpath(canonicalPath);
  const bundleName = NodePath.basename(canonicalPath);
  const targetBundleIds = new Set([
    bundleId,
    `${bundleId}.helper`,
    `${bundleId}.helper.GPU`,
    `${bundleId}.helper.Plugin`,
    `${bundleId}.helper.Renderer`,
  ]);
  const explicitStaleSet = new Set();
  const stale = new Set();

  for (const raw of explicitStalePaths) {
    if (typeof raw !== "string" || raw.trim() === "") continue;
    const abs = NodePath.resolve(raw);
    const real = tryRealpath(abs);
    explicitStaleSet.add(abs);
    explicitStaleSet.add(real);
    if (abs !== canonical && real !== canonical) {
      stale.add(abs);
    }
  }

  if (fullPrune) {
    const dump = NodeChildProcess.spawnSync(LSREGISTER_PATH, ["-dump"], {
      encoding: "utf8",
      maxBuffer: 128 * 1024 * 1024,
    });
    if (dump.status === 0 && typeof dump.stdout === "string") {
      let curPath = "";
      let curId = "";
      const flush = () => {
        if (curPath && targetBundleIds.has(curId)) {
          if (isConfirmedStaleMacBundlePath(curPath, canonical, explicitStaleSet, bundleName)) {
            stale.add(curPath);
          }
        }
        curPath = "";
        curId = "";
      };
      for (const rawLine of dump.stdout.split("\n")) {
        const line = rawLine.replace(/\r$/, "");
        if (
          line.startsWith(
            "--------------------------------------------------------------------------------",
          )
        ) {
          flush();
          continue;
        }
        if (!curPath && line.startsWith("path:")) {
          curPath = line
            .slice(5)
            .replace(/\s+\(0x[0-9a-fA-F]+\)\s*$/, "")
            .trim();
        } else if (!curId && line.startsWith("identifier:")) {
          curId = line
            .slice(11)
            .replace(/\s+\(0x[0-9a-fA-F]+\)\s*$/, "")
            .trim();
        }
      }
      flush();
    }
  }

  for (const stalePath of stale) {
    unregisterMacBundle(stalePath);
  }
  if (pathExists(canonical)) {
    NodeChildProcess.spawnSync(LSREGISTER_PATH, ["-f", canonical], { stdio: "ignore" });
  }
}

function listAllProcesses() {
  const output = runChecked("ps", ["-axww", "-o", "pid=,ppid=,comm="], {
    maxBuffer: 16 * 1024 * 1024,
  });
  const argsOutput = runChecked("ps", ["-axww", "-o", "pid=,args="], {
    maxBuffer: 16 * 1024 * 1024,
  });
  const argsByPid = new Map();
  for (const line of argsOutput.split("\n")) {
    const match = /^\s*(\d+)\s+(.*)$/.exec(line.trimEnd());
    if (!match) continue;
    argsByPid.set(Number(match[1]), match[2]);
  }
  const processes = [];
  for (const line of output.split("\n")) {
    const match = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line.trimEnd());
    if (!match) continue;
    const pid = Number(match[1]);
    const ppid = Number(match[2]);
    if (!Number.isInteger(pid) || !Number.isInteger(ppid)) continue;
    processes.push({
      pid,
      ppid,
      comm: match[3],
      args: argsByPid.get(pid) ?? match[3],
    });
  }
  return processes;
}

function listRunningCocoaAppsForBundle(destAppPath) {
  if (HOST_PLATFORM !== "darwin") return [];
  const rawDest = NodePath.resolve(destAppPath);
  const realDest = tryRealpath(destAppPath);
  const script = [
    'ObjC.import("AppKit");',
    "const apps = $.NSWorkspace.sharedWorkspace.runningApplications;",
    "const out = [];",
    "for (let i = 0; i < apps.count; i++) {",
    "  const app = apps.objectAtIndex(i);",
    '  const path = app.bundleURL ? ObjC.unwrap(app.bundleURL.path) : "";',
    '  const id = app.bundleIdentifier ? ObjC.unwrap(app.bundleIdentifier) : "";',
    "  if (path) out.push({ pid: app.processIdentifier, id, path });",
    "}",
    "JSON.stringify(out);",
  ].join(" ");
  const result = NodeChildProcess.spawnSync("osascript", ["-l", "JavaScript", "-e", script], {
    encoding: "utf8",
    timeout: 5000,
  });
  if (result.status !== 0) return [];
  try {
    const parsed = JSON.parse((result.stdout ?? "").trim());
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((entry) => {
      if (!entry || typeof entry.path !== "string" || !Number.isInteger(entry.pid)) return false;
      const entryRaw = NodePath.resolve(entry.path);
      const entryReal = tryRealpath(entryRaw);
      return (
        entryRaw === rawDest ||
        entryReal === rawDest ||
        entryRaw === realDest ||
        entryReal === realDest
      );
    });
  } catch {
    return [];
  }
}

function isIgnoredBundleHelperArgs(args) {
  if (typeof args !== "string" || args.length === 0) return false;
  return (
    args.includes("acp-mcp-bridge") ||
    args.includes("acp-mcp-call") ||
    args.includes("--watch-pending") ||
    args.includes("--commit-plan") ||
    /(?:^|\s)--version(?:\s|$)/.test(args)
  );
}

/**
 * Collect PIDs belonging to the installed app bundle at destAppPath without catching unrelated
 * external ELECTRON_RUN_AS_NODE callers (e.g. external acp-mcp-bridge tools).
 */
export function resolveBundleProcesses(destAppPath, executableName) {
  if (HOST_PLATFORM !== "darwin") {
    return { guiPids: [], allPids: [] };
  }
  const rawBundle = NodePath.resolve(destAppPath);
  const realBundle = tryRealpath(destAppPath);
  const prefixes = new Set([`${rawBundle}/Contents/`, `${realBundle}/Contents/`]);
  const mainExecs = new Set([
    `${rawBundle}/Contents/MacOS/${executableName}`,
    `${realBundle}/Contents/MacOS/${executableName}`,
  ]);
  const frameworkPrefixes = [
    `${rawBundle}/Contents/Frameworks/`,
    `${realBundle}/Contents/Frameworks/`,
  ];

  const isInBundle = (comm) => {
    for (const prefix of prefixes) {
      if (comm.startsWith(prefix)) return true;
    }
    return false;
  };

  const processes = listAllProcesses();
  const byPid = new Map(processes.map((proc) => [proc.pid, proc]));
  const childrenByPpid = new Map();
  for (const proc of processes) {
    const list = childrenByPpid.get(proc.ppid);
    if (list) list.push(proc.pid);
    else childrenByPpid.set(proc.ppid, [proc.pid]);
  }

  const cocoaApps = listRunningCocoaAppsForBundle(destAppPath);
  const rootPids = new Set(
    cocoaApps
      .map((app) => app.pid)
      .filter((pid) => {
        const proc = byPid.get(pid);
        return proc && pid !== process.pid && !isIgnoredBundleHelperArgs(proc.args);
      }),
  );

  for (const proc of processes) {
    if (proc.pid === process.pid || isIgnoredBundleHelperArgs(proc.args)) continue;
    if (frameworkPrefixes.some((prefix) => proc.comm.startsWith(prefix))) {
      rootPids.add(proc.pid);
      continue;
    }
    if (mainExecs.has(proc.comm) && (proc.ppid === 1 || proc.args.includes("--bootstrap-fd"))) {
      rootPids.add(proc.pid);
    }
  }

  const allPids = new Set();
  const queue = [...rootPids];
  while (queue.length > 0) {
    const pid = queue.shift();
    if (pid === undefined || pid === process.pid || allPids.has(pid)) continue;
    const proc = byPid.get(pid);
    if (!proc || isIgnoredBundleHelperArgs(proc.args)) continue;
    if (isInBundle(proc.comm)) {
      allPids.add(pid);
    }
    for (const childPid of childrenByPpid.get(pid) ?? []) {
      const child = byPid.get(childPid);
      if (!child || child.pid === process.pid || isIgnoredBundleHelperArgs(child.args)) continue;
      if (isInBundle(child.comm)) {
        queue.push(childPid);
      } else {
        // Walk through non-bundle intermediaries (such as an agent process spawned by the app backend)
        // in case a descendant uses the bundle's helper.
        for (const grandChildPid of childrenByPpid.get(childPid) ?? []) {
          const grandChild = byPid.get(grandChildPid);
          if (
            grandChild &&
            grandChild.pid !== process.pid &&
            !isIgnoredBundleHelperArgs(grandChild.args) &&
            isInBundle(grandChild.comm)
          ) {
            queue.push(grandChildPid);
          }
        }
      }
    }
  }

  return {
    guiPids: cocoaApps.map((app) => app.pid),
    allPids: [...allPids],
    processes,
    byPid,
  };
}

function isSelfHostedInBundleTree(destAppPath, executableName) {
  const { allPids, byPid } = resolveBundleProcesses(destAppPath, executableName);
  if (allPids.length === 0) return false;
  const appSet = new Set(allPids);
  let cursor = process.pid;
  const visited = new Set();
  while (cursor > 1 && !visited.has(cursor)) {
    visited.add(cursor);
    if (appSet.has(cursor)) return true;
    const proc = byPid.get(cursor);
    if (!proc) break;
    cursor = proc.ppid;
  }
  return false;
}

function requestGracefulQuit(destAppPath, bundleId) {
  if (HOST_PLATFORM !== "darwin") return false;
  const rawDest = NodePath.resolve(destAppPath);
  const realDest = tryRealpath(destAppPath);

  const jxaTerminate = [
    'ObjC.import("AppKit");',
    "const apps = $.NSWorkspace.sharedWorkspace.runningApplications;",
    "let terminated = 0;",
    "for (let i = 0; i < apps.count; i++) {",
    "  const app = apps.objectAtIndex(i);",
    '  const path = app.bundleURL ? ObjC.unwrap(app.bundleURL.path) : "";',
    `  if (path === ${JSON.stringify(rawDest)} || path === ${JSON.stringify(realDest)}) {`,
    "    if (app.terminate) terminated += 1;",
    "  }",
    "}",
    "String(terminated);",
  ].join(" ");
  const jxaResult = NodeChildProcess.spawnSync(
    "osascript",
    ["-l", "JavaScript", "-e", jxaTerminate],
    {
      encoding: "utf8",
      timeout: 5000,
    },
  );
  if (jxaResult.status === 0 && Number((jxaResult.stdout ?? "").trim()) > 0) {
    return true;
  }

  const appleScriptResult = NodeChildProcess.spawnSync(
    "osascript",
    ["-e", `tell application ${JSON.stringify(realDest)} to quit`],
    { encoding: "utf8", timeout: 5000 },
  );
  if (appleScriptResult.status === 0) return true;

  if (bundleId && isApplicationsPath(destAppPath)) {
    const idResult = NodeChildProcess.spawnSync(
      "osascript",
      ["-e", `tell application id ${JSON.stringify(bundleId)} to quit`],
      { encoding: "utf8", timeout: 5000 },
    );
    if (idResult.status === 0) return true;
  }
  return false;
}

/**
 * Gracefully ask the installed app at destAppPath to quit and wait until all of its processes exit.
 */
export async function quitInstalledAppGracefully({
  destAppPath,
  bundleId,
  executableName,
  timeoutMs = DEFAULT_QUIT_WAIT_MS,
}) {
  const before = resolveBundleProcesses(destAppPath, executableName);
  if (before.allPids.length === 0) return [];

  const asked = requestGracefulQuit(destAppPath, bundleId);
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const remaining = resolveBundleProcesses(destAppPath, executableName);
    if (remaining.allPids.length === 0) return before.allPids;
    await sleepAsync(200);
  }

  const stuck = resolveBundleProcesses(destAppPath, executableName).allPids;
  if (!asked) {
    throw new Error(
      `Could not ask ${destAppPath} (${bundleId}) to quit; still running: ${stuck.join(", ")}`,
    );
  }
  throw new Error(
    `${NodePath.basename(destAppPath)} did not quit within ${timeoutMs}ms (PIDs: ${stuck.join(", ")}); refusing to force-kill unsaved work`,
  );
}

function isApplicationsPath(destAppPath) {
  const normalized = NodePath.resolve(destAppPath);
  const userApplications = NodePath.join(NodeOS.homedir(), "Applications");
  return (
    normalized === `/Applications/${NodePath.basename(normalized)}` ||
    normalized.startsWith("/Applications/") ||
    normalized.startsWith(`${userApplications}/`)
  );
}

function ensureDirWritable(dir) {
  NodeFS.mkdirSync(dir, { recursive: true });
  const probe = NodePath.join(
    dir,
    `.cooool-agent-write-probe-${process.pid}-${NodeCrypto.randomBytes(4).toString("hex")}`,
  );
  NodeFS.writeFileSync(probe, "");
  NodeFS.rmSync(probe, { force: true });
}

function cleanStaleInstallStaging(parentDir, currentStagingDir) {
  let entries = [];
  try {
    entries = NodeFS.readdirSync(parentDir, { withFileTypes: true });
  } catch {
    return 0;
  }
  let removed = 0;
  for (const entry of entries) {
    if (!entry.isDirectory() || !entry.name.startsWith(STAGING_PREFIX)) continue;
    const candidate = NodePath.join(parentDir, entry.name);
    if (candidate === currentStagingDir) continue;
    const parts = entry.name.slice(STAGING_PREFIX.length).split(".");
    const pid = Number.parseInt(parts[0] ?? "", 10);
    if (isProcessAlive(pid)) continue;
    try {
      for (const sub of NodeFS.readdirSync(candidate)) {
        if (sub.endsWith(".app")) unregisterMacBundle(NodePath.join(candidate, sub));
      }
    } catch {}
    NodeFS.rmSync(candidate, { recursive: true, force: true });
    removed += 1;
  }
  return removed;
}

function filesEqualBytes(aPath, bPath) {
  try {
    const aStat = NodeFS.statSync(aPath);
    const bStat = NodeFS.statSync(bPath);
    if (aStat.size !== bStat.size) return false;
    return NodeFS.readFileSync(aPath).equals(NodeFS.readFileSync(bPath));
  } catch {
    return false;
  }
}

function bundlesMatchFast(srcBundlePath, destBundlePath, executableName) {
  try {
    const destStat = NodeFS.lstatSync(destBundlePath);
    if (destStat.isSymbolicLink() || !destStat.isDirectory()) return false;
    if (
      !filesEqualBytes(
        NodePath.join(srcBundlePath, "Contents", "Info.plist"),
        NodePath.join(destBundlePath, "Contents", "Info.plist"),
      )
    ) {
      return false;
    }
    if (
      !filesEqualBytes(
        NodePath.join(srcBundlePath, "Contents", "_CodeSignature", "CodeResources"),
        NodePath.join(destBundlePath, "Contents", "_CodeSignature", "CodeResources"),
      )
    ) {
      return false;
    }
    if (
      !filesEqualBytes(
        NodePath.join(srcBundlePath, "Contents", "MacOS", executableName),
        NodePath.join(destBundlePath, "Contents", "MacOS", executableName),
      )
    ) {
      return false;
    }
    const srcAsar = NodeFS.statSync(
      NodePath.join(srcBundlePath, "Contents", "Resources", "app.asar"),
    );
    const destAsar = NodeFS.statSync(
      NodePath.join(destBundlePath, "Contents", "Resources", "app.asar"),
    );
    if (srcAsar.size !== destAsar.size) return false;
    const srcCompileCache = pathExists(
      NodePath.join(srcBundlePath, "Contents", "Resources", "server-compile-cache"),
    );
    const destCompileCache = pathExists(
      NodePath.join(destBundlePath, "Contents", "Resources", "server-compile-cache"),
    );
    if (srcCompileCache !== destCompileCache) return false;
    return true;
  } catch {
    return false;
  }
}

function acquireInstallLock(destAppPath, fn, timeoutMs = DEFAULT_LOCK_WAIT_MS) {
  const parentDir = NodePath.resolve(NodePath.dirname(destAppPath));
  const key = NodeCrypto.createHash("sha256").update(parentDir).digest("hex").slice(0, 16);
  const lockDir = NodePath.join(NodeOS.tmpdir(), "cooool-agent-install-locks");
  NodeFS.mkdirSync(lockDir, { recursive: true });
  const lockPath = NodePath.join(lockDir, `${key}.lock`);
  const readyPath = `${lockPath}.ready-${process.pid}-${NodeCrypto.randomBytes(4).toString("hex")}`;

  const pyScript = [
    "import fcntl, os, sys, time",
    "lock_path, ready_path, timeout_ms = sys.argv[1], sys.argv[2], int(sys.argv[3])",
    "flags = os.O_CREAT | os.O_RDWR | getattr(os, 'O_NOFOLLOW', 0)",
    "fd = os.open(lock_path, flags, 0o644)",
    "deadline = time.monotonic() + timeout_ms / 1000.0",
    "while True:",
    "    try:",
    "        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)",
    "        break",
    "    except BlockingIOError:",
    "        if time.monotonic() >= deadline:",
    "            os.close(fd)",
    "            sys.exit(2)",
    "        time.sleep(0.025)",
    "with open(ready_path, 'w') as rf:",
    "    rf.write('ok')",
    "try:",
    "    sys.stdin.read()",
    "finally:",
    "    try: fcntl.flock(fd, fcntl.LOCK_UN)",
    "    except OSError: pass",
    "    os.close(fd)",
  ].join("\n");

  const child = NodeChildProcess.spawn(
    "python3",
    ["-c", pyScript, lockPath, readyPath, String(timeoutMs)],
    {
      stdio: ["pipe", "ignore", "ignore"],
    },
  );
  let exited = false;
  let exitCode = null;
  child.once("exit", (code) => {
    exited = true;
    exitCode = code;
  });

  const deadline = Date.now() + timeoutMs;
  try {
    while (!pathExists(readyPath)) {
      if (exited || Date.now() >= deadline) {
        try {
          child.kill();
        } catch {}
        throw new Error(`Timed out waiting for install lock at ${lockPath} (exit=${exitCode})`);
      }
      sleepSync(20);
    }
  } finally {
    try {
      NodeFS.rmSync(readyPath, { force: true });
    } catch {}
  }

  return Promise.resolve()
    .then(fn)
    .finally(() => {
      try {
        child.stdin.end();
      } catch {}
      try {
        child.kill();
      } catch {}
    });
}

function assertDestinationSafe(destAppPath, expectedBundleId) {
  let stat;
  try {
    stat = NodeFS.lstatSync(destAppPath);
  } catch (error) {
    if (error?.code === "ENOENT") return false;
    throw error;
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error(`${destAppPath} exists and is not an .app bundle directory`);
  }
  const infoPlistPath = NodePath.join(destAppPath, "Contents", "Info.plist");
  if (!pathExists(infoPlistPath)) {
    throw new Error(`${destAppPath} exists without Contents/Info.plist`);
  }
  const existingBundleId = readPlistRaw(infoPlistPath, "CFBundleIdentifier");
  if (existingBundleId !== expectedBundleId) {
    throw new Error(
      `Refusing to overwrite ${destAppPath}: existing bundle identifier is ${existingBundleId}, expected ${expectedBundleId}`,
    );
  }
  return true;
}

function readJsonFile(filePath) {
  try {
    const parsed = JSON.parse(NodeFS.readFileSync(filePath, "utf8"));
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function writeJsonAtomic(filePath, value) {
  NodeFS.mkdirSync(NodePath.dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.${process.pid}.${NodeCrypto.randomBytes(4).toString("hex")}.tmp`;
  NodeFS.writeFileSync(tempPath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  NodeFS.renameSync(tempPath, filePath);
}

function resolvePendingStatePaths(destAppPath) {
  const resolvedDest = NodePath.resolve(destAppPath);
  const parentDir = NodePath.dirname(resolvedDest);
  const targetKey = NodeCrypto.createHash("sha256").update(resolvedDest).digest("hex").slice(0, 12);
  const pendingDir = NodePath.join(parentDir, `${PENDING_PREFIX}${targetKey}`);
  const logDir = NodePath.join(NodeOS.tmpdir(), "cooool-agent-install-logs");
  return {
    targetKey,
    pendingDir,
    stagedBundle: NodePath.join(pendingDir, "staged-bundle"),
    backupBundle: NodePath.join(pendingDir, "previous-bundle"),
    pendingJsonPath: NodePath.join(pendingDir, "pending.json"),
    watcherPidPath: NodePath.join(pendingDir, "watcher.pid"),
    logDir,
    logPath: NodePath.join(logDir, `${targetKey}.log`),
  };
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

function resolveWatcherExec(destAppPath) {
  const currentExec = tryRealpath(process.execPath);
  const realDest = tryRealpath(destAppPath);
  const insideDest =
    currentExec.startsWith(`${NodePath.resolve(destAppPath)}/`) ||
    currentExec.startsWith(`${realDest}/`);
  if (!insideDest && !currentExec.includes(".app/Contents/")) {
    return { command: process.execPath, extraEnv: {} };
  }
  const nodeOnPath = findExecutableOnPath("node", process.env.PATH);
  if (nodeOnPath && !tryRealpath(nodeOnPath).startsWith(`${realDest}/`)) {
    return { command: nodeOnPath, extraEnv: {} };
  }
  return { command: process.execPath, extraEnv: { ELECTRON_RUN_AS_NODE: "1" } };
}

function stopVerifiedWatcherProcess(pid, pendingJsonPath) {
  if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid || !isProcessAlive(pid)) return;
  const psRes = NodeChildProcess.spawnSync("ps", ["-p", String(pid), "-o", "args="], {
    encoding: "utf8",
  });
  if (psRes.status !== 0) return;
  const argsLine = (psRes.stdout ?? "").trim();
  if (!argsLine.includes("--watch-pending") || !argsLine.includes(pendingJsonPath)) return;
  try {
    process.kill(pid, "SIGTERM");
  } catch {
    return;
  }
  const deadline = Date.now() + 2000;
  while (Date.now() < deadline && isProcessAlive(pid)) {
    sleepSync(25);
  }
}

function clearPendingSwapForTarget(destAppPath) {
  const paths = resolvePendingStatePaths(destAppPath);
  try {
    const rawPid = NodeFS.readFileSync(paths.watcherPidPath, "utf8").trim();
    const pid = Number.parseInt(rawPid, 10);
    stopVerifiedWatcherProcess(pid, paths.pendingJsonPath);
  } catch {}
  unregisterMacBundle(paths.stagedBundle);
  unregisterMacBundle(paths.backupBundle);
  NodeFS.rmSync(paths.pendingDir, { recursive: true, force: true });
}

export function resolveInstallReceiptPath() {
  const override = process.env.T3CODE_INSTALL_RECEIPT_PATH?.trim();
  if (override) return NodePath.resolve(override);
  return NodePath.join(NodeOS.homedir(), ".t3-cooool-agent", "desktop-install-receipt.json");
}

function resolveGitHeadSha(repoRoot) {
  if (!repoRoot) return null;
  try {
    const res = NodeChildProcess.spawnSync("git", ["-C", repoRoot, "rev-parse", "HEAD"], {
      encoding: "utf8",
      timeout: 5000,
    });
    const sha = (res.stdout ?? "").trim();
    return res.status === 0 && /^[0-9a-f]{7,40}$/i.test(sha) ? sha : null;
  } catch {
    return null;
  }
}

export function computeBundleArtifactDigest(bundlePath, executableName) {
  const hash = NodeCrypto.createHash("sha256");
  const candidates = [
    "Contents/Info.plist",
    "Contents/Resources/app.asar",
    ...(executableName ? [`Contents/MacOS/${executableName}`] : []),
  ];
  let hashedAny = false;
  for (const rel of candidates) {
    const abs = NodePath.join(bundlePath, rel);
    if (!pathExists(abs)) continue;
    hash.update(rel);
    hash.update("\0");
    hash.update(NodeFS.readFileSync(abs));
    hash.update("\0");
    hashedAny = true;
  }
  return hashedAny ? hash.digest("hex") : null;
}

function writeInstallReceipt({
  destAppPath,
  status,
  sourceSha = null,
  repoPath = null,
  artifactDigest = null,
  appVersion = null,
  watcherPid = null,
  generation = null,
  clearStaged = true,
}) {
  const receiptPath = resolveInstallReceiptPath();
  const existing = readJsonFile(receiptPath);
  const nowIso = new Date().toISOString();
  const shortSha =
    typeof sourceSha === "string" && sourceSha.length > 0 ? sourceSha.slice(0, 10) : null;
  const entry = {
    sourceSha: sourceSha ?? null,
    sourceShortSha: shortSha,
    repoPath: repoPath ? NodePath.resolve(repoPath) : null,
    artifactDigest: artifactDigest ?? null,
    appVersion: appVersion ?? null,
  };
  const sameDest = existing && existing.destAppPath === destAppPath;
  let nextActive = sameDest ? (existing.active ?? null) : null;
  let nextStaged = sameDest ? (existing.staged ?? null) : null;
  if (status === "staged") {
    nextStaged = {
      ...entry,
      stagedAt: nowIso,
      watcherPid: watcherPid ?? null,
      generation: generation ?? null,
    };
  } else {
    nextActive = {
      ...entry,
      status,
      installedAt: nowIso,
    };
    if (clearStaged) {
      nextStaged = null;
    }
  }
  const receipt = {
    version: 1,
    updatedAt: nowIso,
    destAppPath,
    active: nextActive,
    staged: nextStaged,
  };
  try {
    NodeFS.mkdirSync(NodePath.dirname(receiptPath), { recursive: true });
    writeJsonAtomic(receiptPath, receipt);
  } catch {}
  if (repoPath) {
    try {
      const releaseDir = NodePath.join(NodePath.resolve(repoPath), "release");
      if (pathExists(releaseDir)) {
        writeJsonAtomic(NodePath.join(releaseDir, "desktop-install-receipt.json"), receipt);
      }
    } catch {}
  }
  return { receiptPath, receipt };
}

/**
 * Stage, strip quarantine, and verify the packaged .app on the same filesystem as destAppPath
 * before touching any running app instance.
 */
export function prepareMacInstall({ srcBundle, destAppPath, verifyLaunch = false }) {
  if (HOST_PLATFORM !== "darwin") {
    throw new Error("macOS desktop installation requires macOS");
  }
  const srcMeta = inspectMacBundle(srcBundle);
  const resolvedDest = NodePath.resolve(destAppPath);
  if (!resolvedDest.endsWith(".app")) {
    throw new Error(`Destination path must end with .app: ${resolvedDest}`);
  }
  const parentDir = NodePath.dirname(resolvedDest);
  ensureDirWritable(parentDir);
  const present = assertDestinationSafe(resolvedDest, srcMeta.bundleId);

  const stagingDir = NodePath.join(
    parentDir,
    `${STAGING_PREFIX}${process.pid}.${NodeCrypto.randomBytes(4).toString("hex")}`,
  );
  NodeFS.mkdirSync(stagingDir);
  markNeverIndex(stagingDir);
  const stagedBundle = NodePath.join(stagingDir, "staged-bundle");

  try {
    cloneOrCopyBundle(srcMeta.bundlePath, stagedBundle);
    stripQuarantine(stagedBundle);
    signMacBundleStable(stagedBundle);
    const stagedMeta = inspectMacBundle(stagedBundle, { requireAppExtension: false });
    verifyMacBundleSignature(stagedBundle);
    verifyBundleAsarSanity(stagedBundle, stagedMeta);
    if (verifyLaunch) {
      verifyBundleExecutableVersion(stagedMeta.executablePath, stagedMeta.version);
    }
    unregisterMacBundle(stagedBundle);
    return {
      stagingDir,
      stagedBundle,
      backupBundle: NodePath.join(stagingDir, "previous-bundle"),
      destAppPath: resolvedDest,
      present,
      srcMeta,
      srcBundle: srcMeta.bundlePath,
      keep: false,
    };
  } catch (error) {
    unregisterMacBundle(stagedBundle);
    NodeFS.rmSync(stagingDir, { recursive: true, force: true });
    throw error;
  }
}

function restoreBackupBundle({ destAppPath, stagedBundle, backupBundle }, originalError) {
  try {
    if (pathExists(destAppPath)) {
      NodeFS.renameSync(destAppPath, stagedBundle);
    }
    NodeFS.renameSync(backupBundle, destAppPath);
  } catch (restoreError) {
    throw new Error(
      `${originalError.message}; restore failed (${restoreError.message}); previous app kept at ${backupBundle}`,
      { cause: restoreError },
    );
  }
}

export async function openInstalledMacApp({
  destAppPath,
  bundleId,
  executableName,
  waitReadyMs = DEFAULT_LAUNCH_WAIT_MS,
  extraEnv = {},
  args = [],
}) {
  const beforePids = new Set(resolveBundleProcesses(destAppPath, executableName).guiPids);
  const env = detachedLaunchEnv(extraEnv);
  const openArgs = [
    ...(Object.keys(extraEnv).length > 0 || args.length > 0 ? ["-n"] : []),
    destAppPath,
    ...(args.length > 0 ? ["--args", ...args] : []),
  ];
  const openResult = NodeChildProcess.spawnSync("open", openArgs, {
    encoding: "utf8",
    env,
  });
  if (openResult.status !== 0) {
    const detail = `${openResult.stderr ?? ""}${openResult.stdout ?? ""}`.trim();
    throw new Error(detail || `open ${destAppPath} exited ${openResult.status}`);
  }

  const deadline = Date.now() + waitReadyMs;
  let startedPids = [];
  while (Date.now() < deadline) {
    const current = resolveBundleProcesses(destAppPath, executableName).guiPids;
    startedPids = current.filter((pid) => !beforePids.has(pid));
    if (startedPids.length > 0) break;
    await sleepAsync(200);
  }
  if (startedPids.length === 0) {
    throw new Error(`open returned but no running GUI process was detected at ${destAppPath}`);
  }

  const realDest = tryRealpath(destAppPath);
  const activateResult = NodeChildProcess.spawnSync(
    "osascript",
    ["-e", `tell application ${JSON.stringify(realDest)} to activate`],
    { encoding: "utf8", timeout: 4000 },
  );
  if (activateResult.status !== 0 && bundleId && isApplicationsPath(destAppPath)) {
    NodeChildProcess.spawnSync(
      "osascript",
      ["-e", `tell application id ${JSON.stringify(bundleId)} to activate`],
      { encoding: "utf8", timeout: 4000 },
    );
  }
  return startedPids;
}

function performAtomicSwapLocked({
  destAppPath,
  stagedBundle,
  backupBundle,
  bundleId,
  expectedVersion,
  register,
  extraStalePaths = [],
  srcBundle = "",
  skipPostSwapVerify = false,
  verifyLaunch = false,
  fullPruneLs = false,
  onKeepChanged = () => {},
}) {
  assertDestinationSafe(destAppPath, bundleId);
  const destCurrentlyExists = pathExists(destAppPath);
  if (destCurrentlyExists) {
    onKeepChanged(true);
    NodeFS.renameSync(destAppPath, backupBundle);
  }
  try {
    NodeFS.renameSync(stagedBundle, destAppPath);
  } catch (error) {
    if (destCurrentlyExists) {
      restoreBackupBundle({ destAppPath, stagedBundle, backupBundle }, error);
      onKeepChanged(false);
    }
    throw error;
  }

  let installedMeta;
  try {
    if (!skipPostSwapVerify) {
      verifyMacBundleSignature(destAppPath);
    }
    installedMeta = inspectMacBundle(destAppPath);
    if (!skipPostSwapVerify) {
      verifyBundleAsarSanity(destAppPath, installedMeta);
    }
    if (verifyLaunch) {
      verifyBundleExecutableVersion(
        installedMeta.executablePath,
        expectedVersion || installedMeta.version,
      );
    }
  } catch (error) {
    if (destCurrentlyExists) {
      restoreBackupBundle({ destAppPath, stagedBundle, backupBundle }, error);
      onKeepChanged(false);
    } else {
      NodeFS.rmSync(destAppPath, { recursive: true, force: true });
    }
    throw error;
  }

  const stalePaths = [stagedBundle, ...extraStalePaths];
  if (destCurrentlyExists) {
    stalePaths.push(backupBundle);
    unregisterMacBundle(backupBundle);
    NodeFS.rmSync(backupBundle, { recursive: true, force: true });
  }
  onKeepChanged(false);

  try {
    const now = new Date();
    NodeFS.utimesSync(destAppPath, now, now);
  } catch {}

  if (register) {
    pruneLaunchServicesRegistrations(
      destAppPath,
      bundleId,
      srcBundle ? [...stalePaths, srcBundle] : stalePaths,
      { fullPrune: !destCurrentlyExists || fullPruneLs },
    );
  }

  return installedMeta;
}

async function stagePendingInstallAndWatch(plan, options) {
  const {
    relaunch = false,
    register = isApplicationsPath(plan.destAppPath),
    extraStalePaths = [],
    waitReadyMs = DEFAULT_LAUNCH_WAIT_MS,
    runningPids = [],
    sourceSha = null,
    repoPath = null,
    artifactDigest = null,
  } = options;

  const paths = resolvePendingStatePaths(plan.destAppPath);
  try {
    const prevPid = Number.parseInt(NodeFS.readFileSync(paths.watcherPidPath, "utf8").trim(), 10);
    stopVerifiedWatcherProcess(prevPid, paths.pendingJsonPath);
  } catch {}

  NodeFS.mkdirSync(paths.pendingDir, { recursive: true });
  markNeverIndex(paths.pendingDir);

  const replacedStaged = `${paths.stagedBundle}.old-${process.pid}`;
  NodeFS.rmSync(replacedStaged, { recursive: true, force: true });
  if (pathExists(paths.stagedBundle)) {
    NodeFS.renameSync(paths.stagedBundle, replacedStaged);
  }
  try {
    NodeFS.renameSync(plan.stagedBundle, paths.stagedBundle);
  } catch (error) {
    if (pathExists(replacedStaged) && !pathExists(paths.stagedBundle)) {
      try {
        NodeFS.renameSync(replacedStaged, paths.stagedBundle);
      } catch {}
    }
    throw error;
  }
  NodeFS.rmSync(replacedStaged, { recursive: true, force: true });
  NodeFS.rmSync(paths.backupBundle, { recursive: true, force: true });
  unregisterMacBundle(paths.stagedBundle);
  if (register) {
    for (const stale of [...extraStalePaths, plan.srcBundle]) {
      if (stale && tryRealpath(stale) !== tryRealpath(plan.destAppPath)) {
        unregisterMacBundle(stale);
      }
    }
  }

  const generation = NodeCrypto.randomBytes(8).toString("hex");
  const pendingRecord = {
    version: 1,
    generation,
    destAppPath: plan.destAppPath,
    pendingDir: paths.pendingDir,
    stagedBundle: paths.stagedBundle,
    backupBundle: paths.backupBundle,
    bundleId: plan.srcMeta.bundleId,
    executableName: plan.srcMeta.executableName,
    appVersion: plan.srcMeta.version,
    register: Boolean(register),
    relaunch: Boolean(relaunch),
    extraStalePaths: [...extraStalePaths],
    srcBundle: plan.srcBundle,
    sourceSha,
    repoPath,
    artifactDigest,
    waitReadyMs,
    createdAt: new Date().toISOString(),
  };

  try {
    writeJsonAtomic(paths.pendingJsonPath, pendingRecord);

    NodeFS.rmSync(plan.stagingDir, { recursive: true, force: true });
    plan.keep = false;

    NodeFS.mkdirSync(paths.logDir, { recursive: true });
    const readyPath = NodePath.join(
      paths.pendingDir,
      `.watcher-ready-${process.pid}-${NodeCrypto.randomBytes(4).toString("hex")}`,
    );
    NodeFS.rmSync(readyPath, { force: true });

    const { command, extraEnv } = resolveWatcherExec(plan.destAppPath);
    const logFd = NodeFS.openSync(paths.logPath, "a");
    let child;
    let childExited = false;
    let childExitCode = null;
    try {
      child = NodeChildProcess.spawn(
        command,
        [
          NodeURL.fileURLToPath(import.meta.url),
          "--watch-pending",
          paths.pendingJsonPath,
          "--generation",
          generation,
          "--ready-file",
          readyPath,
        ],
        {
          detached: true,
          stdio: ["ignore", logFd, logFd],
          env: detachedLaunchEnv(extraEnv),
        },
      );
      child.once("exit", (code) => {
        childExited = true;
        childExitCode = code;
      });
      child.unref();
    } finally {
      NodeFS.closeSync(logFd);
    }

    const deadline = Date.now() + DEFAULT_WATCHER_READY_WAIT_MS;
    try {
      while (!pathExists(readyPath)) {
        if (childExited || Date.now() >= deadline) {
          throw new Error(
            `Pending install watcher failed to initialize (exit=${String(childExitCode)}); check ${paths.logPath}`,
          );
        }
        await sleepAsync(20);
      }
    } finally {
      try {
        NodeFS.rmSync(readyPath, { force: true });
      } catch {}
    }

    const { receiptPath } = writeInstallReceipt({
      destAppPath: plan.destAppPath,
      status: "staged",
      sourceSha,
      repoPath,
      artifactDigest,
      appVersion: plan.srcMeta.version,
      watcherPid: child.pid ?? null,
      generation,
    });

    return {
      status: "staged",
      installedPath: plan.destAppPath,
      destAppPath: plan.destAppPath,
      version: plan.srcMeta.version,
      sourceSha,
      artifactDigest,
      receiptPath,
      pendingDir: paths.pendingDir,
      stagedBundle: paths.stagedBundle,
      pendingJsonPath: paths.pendingJsonPath,
      watcherPid: child.pid ?? null,
      logPath: paths.logPath,
      runningPids,
      quitPids: [],
      relaunchedPids: [],
      handedOff: false,
    };
  } catch (error) {
    unregisterMacBundle(paths.stagedBundle);
    NodeFS.rmSync(paths.pendingDir, { recursive: true, force: true });
    throw error;
  }
}

function waitForAnyPidExitKqueue(pids, timeoutSec, onSpawnChild) {
  if (!Array.isArray(pids) || pids.length === 0) return Promise.resolve("empty");
  const kqueueScript = [
    "import errno, select, sys",
    "timeout_s = float(sys.argv[1])",
    "pids = [int(x) for x in sys.argv[2:] if x]",
    "if not pids:",
    "    sys.exit(0)",
    "kq = select.kqueue()",
    "try:",
    "    for pid in pids:",
    "        ev = select.kevent(",
    "            pid,",
    "            filter=select.KQ_FILTER_PROC,",
    "            flags=select.KQ_EV_ADD | select.KQ_EV_ONESHOT,",
    "            fflags=select.KQ_NOTE_EXIT,",
    "        )",
    "        try:",
    "            kq.control([ev], 0, 0)",
    "        except OSError as exc:",
    "            if exc.errno == errno.ESRCH:",
    "                sys.exit(0)",
    "            raise",
    "    fired = kq.control(None, len(pids), timeout_s)",
    "    sys.exit(0 if fired else 3)",
    "finally:",
    "    kq.close()",
  ].join("\n");

  return new Promise((resolve) => {
    const child = NodeChildProcess.spawn(
      "python3",
      ["-c", kqueueScript, String(timeoutSec), ...pids.map(String)],
      { stdio: ["ignore", "ignore", "pipe"] },
    );
    onSpawnChild(child);
    let stderr = "";
    child.stderr?.on("data", (chunk) => {
      stderr += chunk.toString("utf8");
    });
    child.once("error", () => {
      onSpawnChild(null);
      resolve("fallback");
    });
    child.once("exit", (code, signal) => {
      onSpawnChild(null);
      if (signal) {
        resolve("signaled");
      } else if (code === 0) {
        resolve("exited");
      } else if (code === 3) {
        resolve("timeout");
      } else {
        if (stderr.trim()) {
          process.stderr.write(`[desktop-install] kqueue fallback: ${stderr.trim()}\n`);
        }
        resolve("fallback");
      }
    });
  });
}

async function watchPendingMacInstall({ pendingJsonPath, generation, readyFile }) {
  const initialRecord = readJsonFile(pendingJsonPath);
  if (!initialRecord || (generation && initialRecord.generation !== generation)) {
    if (readyFile) NodeFS.writeFileSync(readyFile, "superseded\n");
    return;
  }

  const paths = resolvePendingStatePaths(initialRecord.destAppPath);
  NodeFS.writeFileSync(paths.watcherPidPath, `${process.pid}\n`, "utf8");
  if (readyFile) {
    NodeFS.writeFileSync(readyFile, `${process.pid}\n`, "utf8");
  }

  let shuttingDown = false;
  let activeWaitChild = null;
  const terminateWaitChild = () => {
    if (!activeWaitChild) return;
    try {
      activeWaitChild.kill("SIGTERM");
    } catch {}
    activeWaitChild = null;
  };

  process.on("SIGHUP", () => {});
  const onShutdown = () => {
    shuttingDown = true;
    terminateWaitChild();
  };
  process.once("SIGINT", onShutdown);
  process.once("SIGTERM", onShutdown);

  const expectedGen = generation || initialRecord.generation;

  try {
    while (!shuttingDown) {
      const pending = readJsonFile(pendingJsonPath);
      if (!pending || pending.generation !== expectedGen || !pathExists(pending.stagedBundle)) {
        return;
      }

      const running = resolveBundleProcesses(pending.destAppPath, pending.executableName);
      if (running.allPids.length === 0) {
        let swapped = false;
        await acquireInstallLock(pending.destAppPath, async () => {
          const lockedPending = readJsonFile(pendingJsonPath);
          if (
            !lockedPending ||
            lockedPending.generation !== expectedGen ||
            !pathExists(lockedPending.stagedBundle)
          ) {
            swapped = true;
            return;
          }
          const lockedRunning = resolveBundleProcesses(
            lockedPending.destAppPath,
            lockedPending.executableName,
          );
          if (lockedRunning.allPids.length > 0) {
            return;
          }

          const installedMeta = performAtomicSwapLocked({
            destAppPath: lockedPending.destAppPath,
            stagedBundle: lockedPending.stagedBundle,
            backupBundle: lockedPending.backupBundle,
            bundleId: lockedPending.bundleId,
            expectedVersion: lockedPending.appVersion,
            register: Boolean(lockedPending.register),
            extraStalePaths: Array.isArray(lockedPending.extraStalePaths)
              ? lockedPending.extraStalePaths
              : [],
            srcBundle: typeof lockedPending.srcBundle === "string" ? lockedPending.srcBundle : "",
          });

          cleanStaleInstallStaging(NodePath.dirname(lockedPending.destAppPath), "");
          NodeFS.rmSync(lockedPending.pendingDir, { recursive: true, force: true });
          writeInstallReceipt({
            destAppPath: lockedPending.destAppPath,
            status: "installed",
            sourceSha: typeof lockedPending.sourceSha === "string" ? lockedPending.sourceSha : null,
            repoPath: typeof lockedPending.repoPath === "string" ? lockedPending.repoPath : null,
            artifactDigest:
              typeof lockedPending.artifactDigest === "string"
                ? lockedPending.artifactDigest
                : computeBundleArtifactDigest(
                    lockedPending.destAppPath,
                    installedMeta.executableName,
                  ),
            appVersion: installedMeta.version,
            clearStaged: true,
          });

          if (lockedPending.relaunch) {
            await openInstalledMacApp({
              destAppPath: lockedPending.destAppPath,
              bundleId: installedMeta.bundleId,
              executableName: installedMeta.executableName,
              waitReadyMs: lockedPending.waitReadyMs ?? DEFAULT_LAUNCH_WAIT_MS,
            });
          }

          process.stdout.write(
            `[desktop-install] applied pending ${lockedPending.destAppPath} (v${installedMeta.version})\n`,
          );
          swapped = true;
        });
        if (swapped) return;
        await sleepAsync(100);
        continue;
      }

      // Wait in kernel kqueue until any tracked PID exits, then drain remaining PIDs quickly.
      let trackedPids = [...running.allPids];
      while (!shuttingDown && trackedPids.length > 0) {
        const waitOutcome = await waitForAnyPidExitKqueue(
          trackedPids,
          DEFAULT_WATCH_HEARTBEAT_SEC,
          (child) => {
            activeWaitChild = child;
          },
        );
        if (shuttingDown) return;
        if (waitOutcome === "fallback") {
          await sleepAsync(250);
        }
        const refreshed = readJsonFile(pendingJsonPath);
        if (!refreshed || refreshed.generation !== expectedGen) return;
        trackedPids = trackedPids.filter((pid) => isProcessAlive(pid));
        if (waitOutcome === "timeout" && trackedPids.length > 0) break;
      }
    }
  } finally {
    terminateWaitChild();
    process.off("SIGINT", onShutdown);
    process.off("SIGTERM", onShutdown);
  }
}

async function executeCommitPlan(plan, options) {
  const {
    quit = false,
    relaunch = false,
    register = isApplicationsPath(plan.destAppPath),
    extraStalePaths = [],
    quitTimeoutMs = DEFAULT_QUIT_WAIT_MS,
    waitReadyMs = DEFAULT_LAUNCH_WAIT_MS,
    verifyLaunch = false,
    fullPruneLs = false,
    sourceSha = null,
    repoPath = null,
    artifactDigest = null,
  } = options;

  const running = resolveBundleProcesses(plan.destAppPath, plan.srcMeta.executableName);
  if (running.allPids.length > 0 && !quit) {
    return stagePendingInstallAndWatch(plan, {
      relaunch,
      register,
      extraStalePaths,
      waitReadyMs,
      runningPids: running.allPids,
      sourceSha,
      repoPath,
      artifactDigest,
    });
  }

  const quitPids =
    quit && running.allPids.length > 0
      ? await quitInstalledAppGracefully({
          destAppPath: plan.destAppPath,
          bundleId: plan.srcMeta.bundleId,
          executableName: plan.srcMeta.executableName,
          timeoutMs: quitTimeoutMs,
        })
      : [];

  const staleRemovedCount = cleanStaleInstallStaging(
    NodePath.dirname(plan.destAppPath),
    plan.stagingDir,
  );
  const installedMeta = performAtomicSwapLocked({
    destAppPath: plan.destAppPath,
    stagedBundle: plan.stagedBundle,
    backupBundle: plan.backupBundle,
    bundleId: plan.srcMeta.bundleId,
    expectedVersion: plan.srcMeta.version,
    register,
    extraStalePaths,
    srcBundle: plan.srcBundle,
    skipPostSwapVerify: !verifyLaunch,
    verifyLaunch,
    fullPruneLs: fullPruneLs || staleRemovedCount > 0,
    onKeepChanged: (keep) => {
      plan.keep = keep;
    },
  });

  clearPendingSwapForTarget(plan.destAppPath);
  NodeFS.rmSync(plan.stagingDir, { recursive: true, force: true });
  plan.keep = false;

  let relaunchedPids = [];
  if (relaunch) {
    relaunchedPids = await openInstalledMacApp({
      destAppPath: plan.destAppPath,
      bundleId: installedMeta.bundleId,
      executableName: installedMeta.executableName,
      waitReadyMs,
    });
  }

  const resolvedArtifactDigest =
    artifactDigest ?? computeBundleArtifactDigest(plan.destAppPath, installedMeta.executableName);
  const { receiptPath } = writeInstallReceipt({
    destAppPath: plan.destAppPath,
    status: "installed",
    sourceSha,
    repoPath,
    artifactDigest: resolvedArtifactDigest,
    appVersion: installedMeta.version,
    clearStaged: true,
  });

  return {
    status: "installed",
    installedPath: plan.destAppPath,
    destAppPath: plan.destAppPath,
    version: installedMeta.version,
    sourceSha,
    artifactDigest: resolvedArtifactDigest,
    receiptPath,
    quitPids,
    relaunchedPids,
    handedOff: false,
  };
}

/**
 * Commit a prepared install plan. By default, never quits or interrupts a running app:
 * - If not running, replaces destAppPath immediately on disk (without relaunching).
 * - If running, stages on the same volume and swaps atomically when the running app exits.
 */
export async function commitMacInstall(plan, options = {}) {
  const quit = options.quit ?? false;
  const isSelfHosted =
    quit && isSelfHostedInBundleTree(plan.destAppPath, plan.srcMeta.executableName);

  if (isSelfHosted && !options.inDetachedCommit) {
    const commitPlanPath = NodePath.join(plan.stagingDir, "commit-plan.json");
    const logPath = NodePath.join(NodeOS.tmpdir(), `cooool-agent-install-${process.pid}.log`);
    NodeFS.writeFileSync(
      commitPlanPath,
      `${JSON.stringify({ plan, options: { ...options, inDetachedCommit: true } })}\n`,
      "utf8",
    );
    const logFd = NodeFS.openSync(logPath, "a");
    try {
      const child = NodeChildProcess.spawn(
        process.execPath,
        [NodeURL.fileURLToPath(import.meta.url), "--commit-plan", commitPlanPath],
        {
          detached: true,
          stdio: ["ignore", logFd, logFd],
          env: detachedLaunchEnv(),
        },
      );
      child.unref();
    } finally {
      NodeFS.closeSync(logFd);
    }
    return {
      status: "handed-off",
      installedPath: plan.destAppPath,
      destAppPath: plan.destAppPath,
      version: plan.srcMeta.version,
      quitPids: [],
      relaunchedPids: [],
      handedOff: true,
      logPath,
    };
  }

  return acquireInstallLock(plan.destAppPath, async () => {
    try {
      return await executeCommitPlan(plan, options);
    } finally {
      if (!plan.keep) {
        unregisterMacBundle(plan.stagedBundle);
        NodeFS.rmSync(plan.stagingDir, { recursive: true, force: true });
      }
    }
  });
}

/**
 * Prepare and install (or stage if running) a packaged macOS .app bundle to destAppPath atomically.
 */
export async function installMacDesktopApp({
  srcBundle,
  destAppPath,
  quit = false,
  relaunch = false,
  register = isApplicationsPath(destAppPath),
  extraStalePaths = [],
  quitTimeoutMs = DEFAULT_QUIT_WAIT_MS,
  waitReadyMs = DEFAULT_LAUNCH_WAIT_MS,
  verifyLaunch = false,
  fullPruneLs = false,
  sourceSha = null,
  repoPath = null,
  artifactDigest = null,
}) {
  if (HOST_PLATFORM !== "darwin") {
    throw new Error("macOS desktop installation requires macOS");
  }
  const srcMeta = inspectMacBundle(srcBundle);
  const resolvedDest = NodePath.resolve(destAppPath);
  const pendingPaths = resolvePendingStatePaths(resolvedDest);
  const resolvedArtifactDigest =
    artifactDigest ?? computeBundleArtifactDigest(srcMeta.bundlePath, srcMeta.executableName);

  if (
    !quit &&
    !relaunch &&
    !verifyLaunch &&
    bundlesMatchFast(srcMeta.bundlePath, resolvedDest, srcMeta.executableName)
  ) {
    let destValid = false;
    try {
      verifyMacBundleSignature(resolvedDest);
      verifyBundleAsarSanity(resolvedDest, srcMeta);
      destValid = true;
    } catch {}
    if (destValid) {
      let clearedPending = !pathExists(pendingPaths.pendingDir);
      if (!clearedPending) {
        await acquireInstallLock(resolvedDest, async () => {
          const running = resolveBundleProcesses(resolvedDest, srcMeta.executableName);
          if (running.allPids.length === 0) {
            clearPendingSwapForTarget(resolvedDest);
            clearedPending = true;
          }
        });
      }
      const { receiptPath } = writeInstallReceipt({
        destAppPath: resolvedDest,
        status: "up-to-date",
        sourceSha,
        repoPath,
        artifactDigest: resolvedArtifactDigest,
        appVersion: srcMeta.version,
        clearStaged: clearedPending,
      });
      return {
        status: "up-to-date",
        installedPath: resolvedDest,
        destAppPath: resolvedDest,
        version: srcMeta.version,
        sourceSha,
        artifactDigest: resolvedArtifactDigest,
        receiptPath,
        quitPids: [],
        relaunchedPids: [],
        handedOff: false,
      };
    }
  }

  if (
    !quit &&
    !verifyLaunch &&
    pathExists(pendingPaths.stagedBundle) &&
    pathExists(pendingPaths.pendingJsonPath)
  ) {
    // Re-check bundle match and signature inside the install lock to avoid racing parallel installs.
    const reused = await acquireInstallLock(resolvedDest, async () => {
      if (
        !pathExists(pendingPaths.stagedBundle) ||
        !pathExists(pendingPaths.pendingJsonPath) ||
        !bundlesMatchFast(srcMeta.bundlePath, pendingPaths.stagedBundle, srcMeta.executableName)
      ) {
        return null;
      }
      try {
        verifyMacBundleSignature(pendingPaths.stagedBundle);
      } catch {
        return null;
      }
      const pending = readJsonFile(pendingPaths.pendingJsonPath);
      let watcherPid = null;
      try {
        watcherPid = Number.parseInt(
          NodeFS.readFileSync(pendingPaths.watcherPidPath, "utf8").trim(),
          10,
        );
      } catch {}
      const running = resolveBundleProcesses(resolvedDest, srcMeta.executableName);
      if (
        pending &&
        running.allPids.length > 0 &&
        Number.isInteger(watcherPid) &&
        isProcessAlive(watcherPid) &&
        Boolean(pending.relaunch) === Boolean(relaunch) &&
        Boolean(pending.register) === Boolean(register)
      ) {
        const effectiveSha =
          sourceSha ?? (typeof pending.sourceSha === "string" ? pending.sourceSha : null);
        const effectiveRepo =
          repoPath ?? (typeof pending.repoPath === "string" ? pending.repoPath : null);
        const { receiptPath } = writeInstallReceipt({
          destAppPath: resolvedDest,
          status: "staged",
          sourceSha: effectiveSha,
          repoPath: effectiveRepo,
          artifactDigest: resolvedArtifactDigest,
          appVersion: srcMeta.version,
          watcherPid,
          generation: typeof pending.generation === "string" ? pending.generation : null,
        });
        return {
          status: "staged",
          installedPath: resolvedDest,
          destAppPath: resolvedDest,
          version: srcMeta.version,
          sourceSha: effectiveSha,
          artifactDigest: resolvedArtifactDigest,
          receiptPath,
          pendingDir: pendingPaths.pendingDir,
          stagedBundle: pendingPaths.stagedBundle,
          pendingJsonPath: pendingPaths.pendingJsonPath,
          watcherPid,
          logPath: pendingPaths.logPath,
          runningPids: running.allPids,
          quitPids: [],
          relaunchedPids: [],
          handedOff: false,
        };
      }
      return null;
    });
    if (reused) return reused;
  }

  const plan = prepareMacInstall({ srcBundle, destAppPath, verifyLaunch });
  try {
    return await commitMacInstall(plan, {
      quit,
      relaunch,
      register,
      extraStalePaths,
      quitTimeoutMs,
      waitReadyMs,
      verifyLaunch,
      fullPruneLs,
      sourceSha,
      repoPath,
      artifactDigest: resolvedArtifactDigest,
    });
  } catch (error) {
    if (!plan.keep) {
      unregisterMacBundle(plan.stagedBundle);
      NodeFS.rmSync(plan.stagingDir, { recursive: true, force: true });
    }
    throw error;
  }
}

function resolveDefaultSourceBundle(repoRoot) {
  const manifestPath = NodePath.join(repoRoot, "release", "desktop-artifact.json");
  if (pathExists(manifestPath)) {
    const manifest = JSON.parse(NodeFS.readFileSync(manifestPath, "utf8"));
    if (typeof manifest?.appBundlePath === "string" && pathExists(manifest.appBundlePath)) {
      return manifest.appBundlePath;
    }
  }
  const archDir = HOST_ARCH === "arm64" ? "mac-arm64" : "mac-x64";
  const candidate = NodePath.join(repoRoot, "release", archDir, "Cooool Agent.app");
  if (pathExists(candidate)) return candidate;
  throw new Error(
    `Packaged Cooool Agent.app not found under ${NodePath.join(repoRoot, "release")}. Run fork/fast-build.mjs --target desktop-app first.`,
  );
}

async function runCli() {
  const { values } = NodeUtil.parseArgs({
    args: process.argv.slice(2),
    options: {
      app: { type: "string" },
      "install-dir": { type: "string" },
      "install-path": { type: "string" },
      quit: { type: "boolean", default: false },
      relaunch: { type: "boolean", default: false },
      "no-quit": { type: "boolean", default: false },
      "no-relaunch": { type: "boolean", default: false },
      "no-register": { type: "boolean", default: false },
      "verify-launch": { type: "boolean", default: false },
      "prune-ls": { type: "boolean", default: false },
      "commit-plan": { type: "string" },
      "watch-pending": { type: "string" },
      generation: { type: "string" },
      "ready-file": { type: "string" },
      help: { type: "boolean", short: "h", default: false },
    },
  });

  if (values.help) {
    process.stdout.write(`Usage: node fork/desktop-install.mjs [options]

Options:
  --app <path>           Source packaged .app bundle (defaults to release/desktop-artifact.json)
  --install-dir <dir>    Destination directory (default: /Applications)
  --install-path <path>  Full destination .app path
  --quit                 Quit running app at destination before replacing (default: never quit)
  --relaunch             Relaunch app after replacing (default: never relaunch)
  --no-quit              No-op (kept for compatibility; never quitting is the default)
  --no-relaunch          No-op (kept for compatibility; never relaunching is the default)
  --no-register          Skip LaunchServices pruning/registration
  --verify-launch        Run Electron --version launch check during install
  --prune-ls             Force full LaunchServices database prune
  -h, --help             Show this help
`);
    return;
  }

  if (values["watch-pending"]) {
    await watchPendingMacInstall({
      pendingJsonPath: NodePath.resolve(values["watch-pending"]),
      generation: values.generation ?? "",
      readyFile: values["ready-file"] ? NodePath.resolve(values["ready-file"]) : "",
    });
    return;
  }

  if (values["commit-plan"]) {
    const raw = JSON.parse(NodeFS.readFileSync(values["commit-plan"], "utf8"));
    const result = await commitMacInstall(raw.plan, raw.options);
    process.stdout.write(
      `[desktop-install] committed ${result.installedPath} (v${result.version})\n`,
    );
    return;
  }

  const repoRoot = NodePath.resolve(NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)), "..");
  const srcBundle = values.app
    ? NodePath.resolve(values.app)
    : resolveDefaultSourceBundle(repoRoot);
  const destAppPath = values["install-path"]
    ? NodePath.resolve(values["install-path"])
    : NodePath.join(
        values["install-dir"] ? NodePath.resolve(values["install-dir"]) : "/Applications",
        NodePath.basename(srcBundle),
      );

  const quit = Boolean(values.quit) && !values["no-quit"];
  const relaunch = Boolean(values.relaunch) && !values["no-relaunch"];
  const sourceSha = resolveGitHeadSha(repoRoot);
  const result = await installMacDesktopApp({
    srcBundle,
    destAppPath,
    quit,
    relaunch,
    register: values["no-register"] ? false : isApplicationsPath(destAppPath),
    verifyLaunch: Boolean(values["verify-launch"]),
    fullPruneLs: Boolean(values["prune-ls"]),
    sourceSha,
    repoPath: repoRoot,
  });
  const receiptTag = [
    result.sourceSha ? `sha=${result.sourceSha.slice(0, 10)}` : null,
    result.artifactDigest ? `digest=${result.artifactDigest.slice(0, 12)}` : null,
    result.receiptPath ? `receipt=${result.receiptPath}` : null,
  ]
    .filter(Boolean)
    .join(" ");
  const suffix = receiptTag ? ` [${receiptTag}]` : "";
  if (result.status === "up-to-date") {
    process.stdout.write(
      `[desktop-install] up-to-date ${result.installedPath} (v${result.version})${suffix}\n`,
    );
    return;
  }
  if (result.status === "staged") {
    process.stdout.write(
      `[desktop-install] staged v${result.version} for ${result.destAppPath} at ${result.stagedBundle} (waiting for exit of PIDs ${result.runningPids.join(", ")}; watcher pid=${result.watcherPid}, log=${result.logPath})${suffix}\n`,
    );
    return;
  }
  process.stdout.write(
    `[desktop-install] ${result.handedOff ? `handed off swap (${result.logPath})` : `installed ${result.installedPath} (v${result.version})`}${suffix}\n`,
  );
}

if (import.meta.main) {
  runCli().catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
