// @effect-diagnostics nodeBuiltinImport:off -- quits the app from a detached process and reads the installer's own files
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

// Mirrors fork/desktop-install.mjs: a build staged while the app runs waits in a pending folder
// beside the app, and a watcher swaps it in after the app quits (and reopens it if asked to).
const PENDING_PREFIX = ".cooool-agent-pending.";

export interface StagedDesktopInstall {
  readonly destAppPath: string;
  readonly pendingJsonPath: string;
  readonly stagedSha: string | null;
}

function receiptPath(): string {
  const override = process.env["T3CODE_INSTALL_RECEIPT_PATH"]?.trim();
  return (
    override || NodePath.join(NodeOS.homedir(), ".t3-cooool-agent", "desktop-install-receipt.json")
  );
}

function readJson(filePath: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(NodeFS.readFileSync(filePath, "utf8"));
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/** The new build waiting for the app to quit, or null when nothing is waiting. */
export function readStagedDesktopInstall(): StagedDesktopInstall | null {
  const receipt = readJson(receiptPath());
  const staged = receipt?.["staged"];
  const destAppPath = receipt?.["destAppPath"];
  if (typeof destAppPath !== "string" || typeof staged !== "object" || staged === null) return null;
  const resolvedDest = NodePath.resolve(destAppPath);
  const key = NodeCrypto.createHash("sha256").update(resolvedDest).digest("hex").slice(0, 12);
  const pendingDir = NodePath.join(NodePath.dirname(resolvedDest), `${PENDING_PREFIX}${key}`);
  const pendingJsonPath = NodePath.join(pendingDir, "pending.json");
  if (
    !NodeFS.existsSync(pendingJsonPath) ||
    !NodeFS.existsSync(NodePath.join(pendingDir, "staged-bundle"))
  ) {
    return null;
  }
  const sha = (staged as Record<string, unknown>)["sourceSha"];
  return {
    destAppPath: resolvedDest,
    pendingJsonPath,
    stagedSha: typeof sha === "string" ? sha : null,
  };
}

function isWatcherAlive(pidPath: string): boolean {
  try {
    const pid = Number.parseInt(NodeFS.readFileSync(pidPath, "utf8").trim(), 10);
    if (!Number.isInteger(pid) || pid <= 0) return false;
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * Asks the swap watcher to reopen the app, then quits the app a moment later so this reply
 * still goes out. The quit runs from its own process: it outlives the server that started it.
 */
export function quitDesktopToApplyInstall(install: StagedDesktopInstall): void {
  if (!NodeFS.existsSync("/usr/bin/osascript"))
    throw new Error("Restarting to apply is only available on macOS.");
  // Without the watcher nothing swaps the build in or reopens the app, so quitting would only close it.
  if (!isWatcherAlive(NodePath.join(NodePath.dirname(install.pendingJsonPath), "watcher.pid")))
    throw new Error("The update helper is not running. Quit and reopen the app yourself.");
  const pending = readJson(install.pendingJsonPath);
  const bundleId = pending?.["bundleId"];
  if (!pending || typeof bundleId !== "string")
    throw new Error("The waiting update could not be read.");
  const next = `${install.pendingJsonPath}.${process.pid}.tmp`;
  NodeFS.writeFileSync(
    next,
    `${JSON.stringify({ ...pending, relaunch: true }, null, 2)}\n`,
    "utf8",
  );
  NodeFS.renameSync(next, install.pendingJsonPath);
  const child = NodeChildProcess.spawn(
    "/bin/sh",
    [
      "-c",
      'sleep 1; exec /usr/bin/osascript -e "tell application id \\"$1\\" to quit"',
      "sh",
      bundleId,
    ],
    { detached: true, stdio: "ignore" },
  );
  child.on("error", () => {});
  child.unref();
}
