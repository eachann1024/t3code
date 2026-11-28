// @effect-diagnostics nodeBuiltinImport:off - Chromium os_crypt migration requires synchronous PBKDF2/AES decryption and Keychain lookup fallback.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";

const CHROMIUM_SALT = "saltysalt";
const CHROMIUM_IV = Buffer.from("                ", "ascii");
const CHROMIUM_KEY_LENGTH = 16;
const MOCK_KEYCHAIN_PASSWORD = "peanuts";
const V10_PREFIX = Buffer.from("v10", "ascii");

// Only inspect legacy Fork-branded macOS Keychain entries; never touch official "t3code Safe Storage"
// to avoid triggering SecurityAgent permission dialogs against an existing official T3 Code install.
const FORK_MAC_KEYCHAIN_SERVICES = [
  "Cooool Agent Safe Storage",
  "Cooool Agent Nightly Safe Storage",
  "Cooool Agent Beta Safe Storage",
  "Cooool Agent Dev Safe Storage",
  "Cooool Agent (Nightly) Safe Storage",
  "Cooool Agent (Beta) Safe Storage",
] as const;

function decryptChromiumV10(
  encrypted: Uint8Array,
  password: string,
  iterations: number,
): string | null {
  if (encrypted.length <= V10_PREFIX.length) {
    return null;
  }
  const header = Buffer.from(encrypted.subarray(0, V10_PREFIX.length));
  if (!header.equals(V10_PREFIX)) {
    return null;
  }
  const ciphertext = encrypted.subarray(V10_PREFIX.length);
  if (ciphertext.length === 0 || ciphertext.length % 16 !== 0) {
    return null;
  }
  try {
    const key = NodeCrypto.pbkdf2Sync(
      password,
      CHROMIUM_SALT,
      iterations,
      CHROMIUM_KEY_LENGTH,
      "sha1",
    );
    const decipher = NodeCrypto.createDecipheriv("aes-128-cbc", key, CHROMIUM_IV);
    const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    return decrypted.toString("utf8");
  } catch {
    return null;
  }
}

function macKeychainEntryExists(serviceName: string): boolean {
  const result = NodeChildProcess.spawnSync(
    "security",
    ["find-generic-password", "-s", serviceName],
    {
      encoding: "utf8",
      stdio: ["ignore", "ignore", "ignore"],
      timeout: 1500,
    },
  );
  return result.status === 0;
}

function readMacKeychainPassword(serviceName: string): string | null {
  if (!macKeychainEntryExists(serviceName)) {
    return null;
  }
  const result = NodeChildProcess.spawnSync(
    "security",
    ["find-generic-password", "-w", "-s", serviceName],
    {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 1500,
    },
  );
  if (result.status !== 0) {
    return null;
  }
  const trimmed = result.stdout.replace(/\r?\n$/, "");
  return trimmed.length > 0 ? trimmed : null;
}

export interface RecoveredLegacyCatalogResult {
  readonly plaintext: string;
  readonly source: string;
}

export function tryRecoverLegacyForkEncryptedCatalog(input: {
  readonly encryptedCatalog: Uint8Array;
  readonly platform: NodeJS.Platform;
  readonly isValidCatalogJson: (candidate: string) => boolean;
}): RecoveredLegacyCatalogResult | null {
  return tryRecoverLegacyForkEncryptedString({
    encrypted: input.encryptedCatalog,
    platform: input.platform,
    isValidPlaintext: input.isValidCatalogJson,
  });
}

function isPlausibleDecryptedSecret(candidate: string): boolean {
  if (candidate.length === 0 || candidate.includes("\uFFFD")) {
    return false;
  }
  for (let index = 0; index < candidate.length; index += 1) {
    const code = candidate.charCodeAt(index);
    if (code < 0x20 || code === 0x7f) {
      return false;
    }
  }
  return true;
}

export function tryRecoverLegacyForkEncryptedSecret(input: {
  readonly encryptedSecret: Uint8Array;
  readonly platform: NodeJS.Platform;
}): RecoveredLegacyCatalogResult | null {
  return tryRecoverLegacyForkEncryptedString({
    encrypted: input.encryptedSecret,
    platform: input.platform,
    isValidPlaintext: isPlausibleDecryptedSecret,
  });
}

function tryRecoverLegacyForkEncryptedString(input: {
  readonly encrypted: Uint8Array;
  readonly platform: NodeJS.Platform;
  readonly isValidPlaintext: (candidate: string) => boolean;
}): RecoveredLegacyCatalogResult | null {
  const candidates: Array<{
    readonly source: string;
    readonly password: string;
    readonly iterations: number;
  }> =
    input.platform === "darwin"
      ? [{ source: "mock-keychain:darwin", password: MOCK_KEYCHAIN_PASSWORD, iterations: 1003 }]
      : input.platform === "linux"
        ? [{ source: "mock-keychain:linux", password: MOCK_KEYCHAIN_PASSWORD, iterations: 1 }]
        : [];

  for (const candidate of candidates) {
    const decrypted = decryptChromiumV10(input.encrypted, candidate.password, candidate.iterations);
    if (decrypted !== null && input.isValidPlaintext(decrypted)) {
      return { plaintext: decrypted, source: candidate.source };
    }
  }

  if (input.platform === "darwin") {
    for (const serviceName of FORK_MAC_KEYCHAIN_SERVICES) {
      const secret = readMacKeychainPassword(serviceName);
      if (secret === null) {
        continue;
      }
      const decrypted = decryptChromiumV10(input.encrypted, secret, 1003);
      if (decrypted !== null && input.isValidPlaintext(decrypted)) {
        return { plaintext: decrypted, source: `keychain:${serviceName}` };
      }
    }
  }

  return null;
}
