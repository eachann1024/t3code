// @effect-diagnostics nodeBuiltinImport:off globalTimers:off - Called from request_secret, which has no FileSystem or process layer. The spawn timer has to fire even if the Effect fiber is gone.
// The sudo password an owner gave once is kept in the vault, so no agent asks for it twice.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import { atomicWriteFile, type BotPaths } from "./BotHome.ts";

export interface StartedRepoCommand {
  readonly pid: number | null;
  readonly cancel: () => void;
  readonly result: Promise<{
    readonly ok: boolean;
    readonly exitCode: number;
    readonly output: string;
  }>;
}

/** Spawns a repo command and returns its pid before it exits, so a restart can see whether it is still there. */
export function startRepoCommand(
  cwd: string,
  command: string,
  args: ReadonlyArray<string>,
  timeoutMs: number,
  ownsProcessGroup: boolean,
): StartedRepoCommand {
  const child = NodeChildProcess.spawn(command, [...args], {
    cwd,
    env: process.env,
    detached: ownsProcessGroup,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let settled = false;
  const cancel = () => {
    if (settled || child.pid === undefined) return;
    try {
      if (ownsProcessGroup) process.kill(-child.pid, "SIGKILL");
      else child.kill("SIGKILL");
    } catch {
      // The process group can disappear during cancellation.
    }
  };
  const cap = 10 * 1024 * 1024;
  let stdout = "";
  let stderr = "";
  let exceededOutputLimit = false;
  const append = (current: string, chunk: string) => {
    if (exceededOutputLimit) return current;
    const next = current + chunk;
    if (next.length <= cap) return next;
    exceededOutputLimit = true;
    cancel();
    return current;
  };
  child.stdout?.setEncoding("utf8").on("data", (chunk: string) => {
    stdout = append(stdout, chunk);
  });
  child.stderr?.setEncoding("utf8").on("data", (chunk: string) => {
    stderr = append(stderr, chunk);
  });
  const result = new Promise<{
    readonly ok: boolean;
    readonly exitCode: number;
    readonly output: string;
  }>((resolve) => {
    const finish = (ok: boolean, exitCode: number, extra?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const combined = `${stdout}${stderr ? `\n${stderr}` : ""}`.trim();
      const withExtra =
        extra && !combined.includes(extra) ? `${combined}\n${extra}`.trim() : combined;
      if (exceededOutputLimit) {
        resolve({ ok: false, exitCode, output: "Command exceeded the output limit." });
        return;
      }
      void secretRedactor().then(
        (redact) => resolve({ ok, exitCode, output: redact(withExtra).slice(-64_000) }),
        () => resolve({ ok, exitCode, output: "Command output could not be prepared." }),
      );
    };
    const timer = setTimeout(() => {
      cancel();
      finish(false, -1, `command timed out after ${timeoutMs}ms`);
    }, timeoutMs);
    child.on("error", (error) => {
      finish(false, -1, error.message);
    });
    child.on("close", (code) => {
      finish(code === 0, typeof code === "number" ? code : -1);
    });
  });
  return { pid: child.pid ?? null, cancel, result };
}

function parseEtimeSeconds(raw: string): number | null {
  const text = raw.trim();
  const daySplit = text.split("-");
  const days = daySplit.length === 2 ? Number(daySplit[0]) : 0;
  const clock = daySplit.length === 2 ? (daySplit[1] ?? "") : text;
  if (!Number.isInteger(days) || days < 0) return null;
  const parts = clock.split(":").map((part) => Number(part));
  if (parts.some((part) => !Number.isInteger(part) || part < 0)) return null;
  if (parts.length === 2) return days * 86_400 + parts[0]! * 60 + parts[1]!;
  if (parts.length === 3) return days * 86_400 + parts[0]! * 3600 + parts[1]! * 60 + parts[2]!;
  return null;
}

function commandMarker(command: string): string {
  const parts = command.split(" ").filter((part) => part.length > 0 && !part.startsWith("-"));
  const last = parts[parts.length - 1];
  if (!last) return "";
  const base = last.split("/").pop() ?? last;
  return base.length >= 3 ? base : "";
}

/**
 * True when this pid is still the command we spawned. A recycled pid is younger than
 * `startedAtMs`, and a different command line does not count.
 */
export function repoCommandStillRuns(input: {
  readonly pid: number;
  readonly command: string;
  readonly startedAtMs: number;
  readonly nowMs: number;
}): boolean {
  if (!Number.isInteger(input.pid) || input.pid <= 1) return false;
  try {
    process.kill(input.pid, 0);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "EPERM") return false;
  }
  let etime: string | null = null;
  let args: string | null = null;
  try {
    const out = NodeChildProcess.execFileSync(
      "ps",
      ["-p", String(input.pid), "-o", "etime=,args="],
      {
        encoding: "utf8",
        timeout: 2_000,
        env: { ...process.env, LC_ALL: "C" },
      },
    );
    const line = out.trim();
    const match = /^(\S+)\s+([\s\S]+)$/.exec(line);
    if (match) {
      etime = match[1] ?? null;
      args = match[2] ?? null;
    }
  } catch {
    return true;
  }
  const marker = commandMarker(input.command);
  if (marker && args && !args.includes(marker)) return false;
  const elapsed = etime ? parseEtimeSeconds(etime) : null;
  if (elapsed === null) return true;
  const expected = Math.max(0, (input.nowMs - input.startedAtMs) / 1000);
  if (expected > 20 && elapsed + 15 < expected * 0.5) return false;
  return true;
}
// Set once at server start; `request_secret` reads it without a layer of its own.
let configured: BotPaths | null = null;
let ownedByBot: (threadId: string) => Promise<boolean> = async () => false;
let secretUsedListener:
  | ((event: { readonly threadId: string; readonly secretName: string }) => void)
  | null = null;

export const configure = (
  paths: BotPaths,
  isBotThread: (threadId: string) => Promise<boolean>,
  onSecretUsed?: (event: { readonly threadId: string; readonly secretName: string }) => void,
) => {
  configured = paths;
  ownedByBot = isBotThread;
  secretUsedListener = onSecretUsed ?? null;
};

/** True for a Bot's own conversation and the workers it sent out; only they share the vault. */
export const isBotThread = (threadId: string) => ownedByBot(threadId).catch(() => false);

export const configuredPaths = () => configured;

export const notifySecretUsed = (threadId: string, secretName: string) => {
  try {
    secretUsedListener?.({ threadId, secretName });
  } catch {
    // Timeline logging is best-effort and must never fail secret retrieval.
  }
};

/** Only the label counts: a reason that mentions sudo is about another secret. */
export const looksLikeSudo = (input: { readonly label: string }) => /\bsudo\b/i.test(input.label);

/** Verifies the saved sudo credential using stdin and without changing the vault file. */
export async function workingSudoFile(): Promise<string | null> {
  const paths = configured;
  if (paths === null) return null;
  const file = NodePath.join(paths.vaultDir, "sudo");
  const value = await readVaultFile(file);
  return value !== null && (await sudoAcceptsPassword(value)) === "yes" ? file : null;
}

const SUDO_CHECK_TIMEOUT_MS = 20_000;

// `-k` ignores cached authorization. The credential goes to stdin only.
function sudoAcceptsPassword(password: Buffer): Promise<"yes" | "no" | "absent"> {
  const payload =
    password.length === 0 || password[password.length - 1] === 0x0a
      ? password
      : Buffer.concat([password, Buffer.from("\n")]);
  const env = { ...process.env };
  delete env.SUDO_ASKPASS;
  return new Promise((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (result: "yes" | "no" | "absent") => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      resolve(result);
    };
    const child = NodeChildProcess.spawn("sudo", ["-k", "-S", "-p", "", "--", "true"], {
      env,
      stdio: ["pipe", "ignore", "ignore"],
      windowsHide: true,
    });
    timer = setTimeout(() => {
      child.kill("SIGKILL");
      finish("no");
    }, SUDO_CHECK_TIMEOUT_MS);
    child.on("error", (error: NodeJS.ErrnoException) => {
      finish(error.code === "ENOENT" ? "absent" : "no");
    });
    child.on("close", (code) => {
      finish(code === 0 ? "yes" : "no");
    });
    child.stdin?.on("error", () => {
      // sudo can exit before it reads; the close handler decides.
    });
    child.stdin?.end(payload);
  });
}

export async function rememberSudo(sourceFile: string): Promise<void> {
  const paths = configured;
  if (paths === null) return;
  const target = NodePath.join(paths.vaultDir, "sudo");
  if (NodePath.resolve(sourceFile) === target) return;
  const value = await readVaultFile(sourceFile);
  if (value === null || value.toString("utf8").trim() === "") return;
  if ((await sudoAcceptsPassword(value)) !== "yes") return;
  await NodeFSP.mkdir(paths.vaultDir, { recursive: true, mode: 0o700 });
  await atomicWriteFile(target, value, 0o600);
}

/** Reads and clears shell vault usage entries written by the generated `vault` helper script. */
export async function drainUsageLog(
  fallbackNowMs = 0,
): Promise<
  ReadonlyArray<{ readonly tsMs: number; readonly secretName: string; readonly pwd: string }>
> {
  const paths = configured;
  if (paths === null) return [];
  const logFile = paths.vaultUsageLog;
  const raw = await NodeFSP.readFile(logFile, "utf8").catch(() => "");
  if (raw.trim() === "") return [];
  await NodeFSP.writeFile(logFile, "", { mode: 0o600 }).catch(() => {});
  const out: Array<{ readonly tsMs: number; readonly secretName: string; readonly pwd: string }> =
    [];
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    const [tsStr, secretName, ...pwdParts] = line.split("\t");
    const tsSec = Number(tsStr);
    const name = secretName?.trim() ?? "";
    if (!name) continue;
    out.push({
      tsMs: Number.isFinite(tsSec) && tsSec > 0 ? tsSec * 1000 : fallbackNowMs,
      secretName: name,
      pwd: pwdParts.join("\t").trim(),
    });
  }
  return out;
}

const MAX_VAULT_VALUE_BYTES = 1024 * 1024;

async function readVaultFile(file: string): Promise<Buffer | null> {
  const handle = await NodeFSP.open(
    file,
    NodeFS.constants.O_RDONLY | NodeFS.constants.O_NOFOLLOW | NodeFS.constants.O_NONBLOCK,
  ).catch(() => null);
  if (handle === null) return null;
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > MAX_VAULT_VALUE_BYTES) return null;
    const value = Buffer.alloc(stat.size);
    const { bytesRead } = await handle.read(value, 0, value.length, 0);
    return value.subarray(0, bytesRead);
  } catch {
    return null;
  } finally {
    await handle.close();
  }
}

/** Reads saved secret values (>= 6 non-whitespace chars) to reject leaks in memory or timeline text. */
export async function listSavedSecretValues(): Promise<ReadonlyArray<string>> {
  const paths = configured;
  if (paths === null) return [];
  const entries = await NodeFSP.readdir(paths.vaultDir).catch(() => [] as Array<string>);
  const values: Array<string> = [];
  for (const name of entries) {
    if (name.startsWith(".")) continue;
    const raw = await readVaultFile(NodePath.join(paths.vaultDir, name));
    const trimmed = raw?.toString("utf8").trim() ?? "";
    if (trimmed.length >= 6) values.push(trimmed);
  }
  return values.sort((a, b) => b.length - a.length);
}

const SECRET_TEXT_PATTERNS: ReadonlyArray<RegExp> = [
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/,
  /\bsk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{16,}\b/,
  /\bgh[pousr]_[A-Za-z0-9_]{20,}\b/,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/,
  /\bxox[baprs]-[A-Za-z0-9-]{12,}\b/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bAIza[0-9A-Za-z_-]{25,}\b/,
  /\bBearer\s+[A-Za-z0-9._~+/-]{16,}\b/i,
  /\b(?:password|passwd|api[_-]?key|secret[_-]?key|access[_-]?token|auth[_-]?token)["']?\s*[:=]\s*(?:"(?:\\.|[^"\\\r\n]){6,}"|'[^'\r\n]{6,}'|[^\s"']{6,})/i,
];

export function looksLikeSecretText(text: string): boolean {
  return SECRET_TEXT_PATTERNS.some((pattern) => pattern.test(text));
}

/** From a BEGIN line through its matching END, or through the end of the text when END was cut off. */
function redactPrivateKeys(text: string): string {
  const begin = /-----BEGIN ([A-Z0-9 ]*PRIVATE KEY)-----/g;
  let out = "";
  let cursor = 0;
  for (const match of text.matchAll(begin)) {
    const start = match.index;
    const type = match[1];
    if (start < cursor || type === undefined) continue;
    out += text.slice(cursor, start);
    const endToken = `-----END ${type}-----`;
    const endAt = text.indexOf(endToken, start + match[0].length);
    out += "[hidden]";
    if (endAt === -1) {
      cursor = text.length;
      break;
    }
    cursor = endAt + endToken.length;
  }
  out += text.slice(cursor);
  return out;
}

/** Builds a function that blanks out saved secrets and secret-looking text before it is stored or shown. */
export async function secretRedactor(): Promise<(text: string) => string> {
  const savedValues = await listSavedSecretValues();
  const patterns = SECRET_TEXT_PATTERNS.map(
    (pattern) => new RegExp(pattern.source, `${pattern.flags.replace("g", "")}g`),
  );
  return (text) => {
    // Whole keys before saved values: a saved value that is part of a BEGIN/END line would
    // split the marker and leave the key body in place.
    let safe = redactPrivateKeys(text);
    for (const secret of savedValues) {
      if (secret === "") continue;
      safe = safe.split(secret).join("[hidden]");
    }
    for (const pattern of patterns) safe = safe.replace(pattern, "[hidden]");
    return safe;
  };
}

export async function containsAnySecret(text: string): Promise<boolean> {
  if (looksLikeSecretText(text)) return true;
  const savedValues = await listSavedSecretValues();
  return savedValues.some((secret) => text.includes(secret));
}
