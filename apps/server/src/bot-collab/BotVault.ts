// @effect-diagnostics nodeBuiltinImport:off - Called from request_secret, which has no FileSystem or process layer for the fork.
// The sudo password an owner gave once is kept in the vault, so no agent asks for it twice.
import * as NodeChildProcess from "node:child_process";

export function runRepoCommand(
  cwd: string,
  command: string,
  args: ReadonlyArray<string>,
  timeoutMs: number,
): Promise<{ readonly ok: boolean; readonly exitCode: number; readonly output: string }> {
  return new Promise((resolve) => {
    NodeChildProcess.execFile(
      command,
      args,
      {
        cwd,
        env: process.env,
        timeout: timeoutMs,
        maxBuffer: 10 * 1024 * 1024,
      },
      (error, stdout, stderr) => {
        const combined = `${stdout ?? ""}${stderr ? `\n${stderr}` : ""}`.trim();
        const trimmed = combined.length > 64_000 ? combined.slice(-64_000) : combined;
        if (!error) {
          resolve({ ok: true, exitCode: 0, output: trimmed });
          return;
        }
        const rawCode = (error as NodeJS.ErrnoException & { readonly code?: unknown }).code;
        const exitCode = typeof rawCode === "number" ? rawCode : -1;
        resolve({
          ok: false,
          exitCode,
          output: trimmed || error.message,
        });
      },
    );
  });
}
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import type { BotPaths } from "./BotHome.ts";

// Set once at server start; `request_secret` reads it without a layer of its own.
let configured: BotPaths | null = null;
let partialCounter = 0;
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

export const looksLikeSudo = (input: { readonly label: string; readonly reason?: string }) =>
  /\bsudo\b/i.test(`${input.label} ${input.reason ?? ""}`);

/** The saved sudo password's file while it still works; the vault drops one that stopped working. */
export async function workingSudoFile(): Promise<string | null> {
  const paths = configured;
  if (paths === null) return null;
  const file = NodePath.join(paths.vaultDir, "sudo");
  const exists = await NodeFSP.stat(file).then(
    () => true,
    () => false,
  );
  if (!exists) return null;
  const works = await new Promise<boolean>((resolve) => {
    NodeChildProcess.execFile(paths.vaultBin, ["sudo", "true"], { timeout: 20_000 }, (error) => {
      resolve(error === null);
    });
  });
  return works ? file : null;
}

export async function rememberSudo(sourceFile: string): Promise<void> {
  const paths = configured;
  if (paths === null) return;
  const target = NodePath.join(paths.vaultDir, "sudo");
  if (NodePath.resolve(sourceFile) === target) return;
  const value = await NodeFSP.readFile(sourceFile, "utf8").catch(() => "");
  if (value.trim() === "") return;
  await NodeFSP.mkdir(paths.vaultDir, { recursive: true, mode: 0o700 });
  partialCounter += 1;
  const partial = `${target}.${process.pid}.${partialCounter}.partial`;
  await NodeFSP.writeFile(partial, value, { mode: 0o600 });
  await NodeFSP.rename(partial, target);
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

/** Reads saved secret values (>= 6 non-whitespace chars) to reject leaks in memory or timeline text. */
export async function listSavedSecretValues(): Promise<ReadonlyArray<string>> {
  const paths = configured;
  if (paths === null) return [];
  const entries = await NodeFSP.readdir(paths.vaultDir).catch(() => [] as Array<string>);
  const values: Array<string> = [];
  for (const name of entries) {
    if (name.startsWith(".")) continue;
    const file = NodePath.join(paths.vaultDir, name);
    const stat = await NodeFSP.lstat(file).catch(() => null);
    if (!stat || !stat.isFile() || stat.size > 16_384) continue;
    const raw = await NodeFSP.readFile(file, "utf8").catch(() => "");
    const trimmed = raw.trim();
    if (trimmed.length >= 6) values.push(trimmed);
  }
  return values;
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
  /\b(?:password|passwd|api[_-]?key|secret[_-]?key|access[_-]?token|auth[_-]?token)\s*[:=]\s*["']?[^\s"']{6,}/i,
];

export function looksLikeSecretText(text: string): boolean {
  return SECRET_TEXT_PATTERNS.some((pattern) => pattern.test(text));
}

/** Builds a function that blanks out saved secrets and secret-looking text before it is stored or shown. */
export async function secretRedactor(): Promise<(text: string) => string> {
  const savedValues = await listSavedSecretValues();
  const patterns = SECRET_TEXT_PATTERNS.map(
    (pattern) => new RegExp(pattern.source, `${pattern.flags.replace("g", "")}g`),
  );
  return (text) => {
    let safe = text;
    for (const secret of savedValues) safe = safe.split(secret).join("[hidden]");
    for (const pattern of patterns) safe = safe.replace(pattern, "[hidden]");
    return safe;
  };
}

export async function containsAnySecret(text: string): Promise<boolean> {
  if (looksLikeSecretText(text)) return true;
  const savedValues = await listSavedSecretValues();
  return savedValues.some((secret) => text.includes(secret));
}
