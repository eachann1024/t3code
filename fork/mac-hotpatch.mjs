import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";

// When the T3 server runs this under the Electron binary (ELECTRON_RUN_AS_NODE), fs treats
// *.app/Contents/Resources/app.asar as a virtual directory and opening the archive itself fails with
// "ENOENT, <empty> not found in app.asar". These scripts read archives as plain files.
process.noAsar = true;

const BLOCK_SIZE = 4 * 1024 * 1024;
const PRERELEASE_NIGHTLY_PATTERN = /-nightly\.\d{8}\.\d+$/;

const WEB_ICON_TARGETS = {
  production: [
    ["assets/prod/t3-black-web-favicon.ico", "favicon.ico"],
    ["assets/prod/t3-black-web-favicon-16x16.png", "favicon-16x16.png"],
    ["assets/prod/t3-black-web-favicon-32x32.png", "favicon-32x32.png"],
    ["assets/prod/t3-black-web-apple-touch-180.png", "apple-touch-icon.png"],
    ["assets/prod/t3-black-web-icon-192x192.png", "icon-192x192.png"],
    ["assets/prod/t3-black-web-icon-512x512.png", "icon-512x512.png"],
  ],
  nightly: [
    ["assets/nightly/nightly-web-favicon.ico", "favicon.ico"],
    ["assets/nightly/nightly-web-favicon-16x16.png", "favicon-16x16.png"],
    ["assets/nightly/nightly-web-favicon-32x32.png", "favicon-32x32.png"],
    ["assets/nightly/nightly-web-apple-touch-180.png", "apple-touch-icon.png"],
    ["assets/nightly/nightly-web-icon-192x192.png", "icon-192x192.png"],
    ["assets/nightly/nightly-web-icon-512x512.png", "icon-512x512.png"],
  ],
};

function computeBufferIntegrity(buf) {
  const hash = NodeCrypto.createHash("sha256").update(buf).digest("hex");
  const blocks = [];
  for (let offset = 0; offset < buf.length; offset += BLOCK_SIZE) {
    const end = Math.min(offset + BLOCK_SIZE, buf.length);
    blocks.push(NodeCrypto.createHash("sha256").update(buf.subarray(offset, end)).digest("hex"));
  }
  if (buf.length === 0) blocks.push(hash);
  return { algorithm: "SHA256", hash, blockSize: BLOCK_SIZE, blocks };
}

export function readAsarArchiveHeader(archivePath) {
  const fd = NodeFS.openSync(archivePath, "r");
  try {
    const archiveSize = NodeFS.fstatSync(fd).size;
    const sizeBuf = Buffer.allocUnsafe(8);
    if (NodeFS.readSync(fd, sizeBuf, 0, 8, 0) !== 8) {
      throw new Error(`Unable to read ASAR header size: ${archivePath}`);
    }
    const headerSize = sizeBuf.readUInt32LE(4);
    if (headerSize < 8 || headerSize > archiveSize - 8) {
      throw new Error(`Invalid ASAR header size (${headerSize}) in ${archivePath}`);
    }
    const headerBuf = Buffer.allocUnsafe(headerSize);
    if (NodeFS.readSync(fd, headerBuf, 0, headerSize, 8) !== headerSize) {
      throw new Error(`Unable to read ASAR header: ${archivePath}`);
    }
    const strLen = headerBuf.readUInt32LE(4);
    if (8 + strLen > headerBuf.length) {
      throw new Error(`Corrupt ASAR string length (${strLen}) in ${archivePath}`);
    }
    const headerString = headerBuf.toString("utf8", 8, 8 + strLen);
    return {
      headerString,
      header: JSON.parse(headerString),
      headerSize,
      dataStart: 8 + headerSize,
    };
  } finally {
    NodeFS.closeSync(fd);
  }
}

function encodeAsarHeader(headerString) {
  const strBuf = Buffer.from(headerString, "utf8");
  const strAligned = (strBuf.length + 3) & ~3;
  const headerPayloadSize = 4 + strAligned;
  const headerBuf = Buffer.alloc(4 + headerPayloadSize);
  headerBuf.writeUInt32LE(headerPayloadSize, 0);
  headerBuf.writeUInt32LE(strBuf.length, 4);
  strBuf.copy(headerBuf, 8);
  const sizeBuf = Buffer.alloc(8);
  sizeBuf.writeUInt32LE(4, 0);
  sizeBuf.writeUInt32LE(headerBuf.length, 4);
  return { sizeBuf, headerBuf };
}

export function cloneDirectorySync(srcDir, destDir) {
  // oxlint-disable-next-line t3code/no-global-process-runtime -- Standalone hotpatch CLI has no Effect runtime.
  if (process.platform === "darwin") {
    const res = NodeChildProcess.spawnSync("cp", ["-cR", srcDir, destDir], { stdio: "pipe" });
    if (res.status === 0) return;
    NodeFS.rmSync(destDir, { recursive: true, force: true });
  }
  NodeFS.cpSync(srcDir, destDir, {
    recursive: true,
    force: true,
    verbatimSymlinks: true,
  });
}

function validateClientIndexHtml(webDistDir, overrideNames) {
  const indexPath = NodePath.join(webDistDir, "index.html");
  if (!NodeFS.existsSync(indexPath)) {
    throw new Error(`Missing built web index at ${indexPath}`);
  }
  const indexHtml = NodeFS.readFileSync(indexPath, "utf8");
  const missing = [];
  for (const match of indexHtml.matchAll(/\b(?:src|href)=["']([^"']+)["']/g)) {
    const rawRef = match[1];
    if (!rawRef) continue;
    const normalizedRef = rawRef.split("#")[0]?.split("?")[0] ?? "";
    if (
      !normalizedRef ||
      normalizedRef.startsWith("http://") ||
      normalizedRef.startsWith("https://") ||
      normalizedRef.startsWith("data:") ||
      normalizedRef.startsWith("mailto:")
    ) {
      continue;
    }
    if (!NodePath.extname(normalizedRef)) continue;
    const rel = normalizedRef.replace(/^\/+/, "");
    if (overrideNames.has(rel)) continue;
    if (!NodeFS.existsSync(NodePath.join(webDistDir, rel))) {
      missing.push(normalizedRef);
    }
  }
  if (missing.length > 0) {
    throw new Error(
      `Bundled client references missing files in ${indexPath}: ${missing.slice(0, 6).join(", ")}`,
    );
  }
}

function resolveShortCommitHash(repoRoot) {
  const res = NodeChildProcess.spawnSync("git", ["rev-parse", "--short=12", "HEAD"], {
    cwd: repoRoot,
    encoding: "utf8",
  });
  if (res.status === 0) {
    const hash = res.stdout.trim().toLowerCase();
    if (/^[0-9a-f]{7,40}$/.test(hash)) return hash;
  }
  return "unknown";
}

function loadPlistLibrary(repoRoot) {
  const req = NodeModule.createRequire(NodePath.join(repoRoot, "scripts/package.json"));
  return req("plist");
}

function updateInfoPlistAsarIntegrity(repoRoot, infoPlistPath, headerHash) {
  const Plist = loadPlistLibrary(repoRoot);
  const xml = NodeChildProcess.execFileSync(
    "plutil",
    ["-convert", "xml1", "-o", "-", infoPlistPath],
    { encoding: "utf8" },
  );
  const parsed = Plist.parse(xml);
  parsed.ElectronAsarIntegrity = {
    "Resources/app.asar": {
      algorithm: "SHA256",
      hash: headerHash,
    },
  };
  NodeFS.writeFileSync(infoPlistPath, Plist.build(parsed), "utf8");
  NodeChildProcess.execFileSync("plutil", ["-convert", "binary1", infoPlistPath], {
    stdio: "pipe",
  });
}

function loadBrandIconOverrides(repoRoot, appVersion) {
  const channel = PRERELEASE_NIGHTLY_PATTERN.test(appVersion) ? "nightly" : "production";
  const overrides = new Map();
  for (const [srcRel, targetName] of WEB_ICON_TARGETS[channel]) {
    const absPath = NodePath.join(repoRoot, srcRel);
    overrides.set(targetName, NodeFS.readFileSync(absPath));
  }
  return overrides;
}

/**
 * Hot-patch a cached base macOS .app bundle by splicing updated web, server, and desktop
 * bundles into Contents/Resources/app.asar, updating ElectronAsarIntegrity, and ad-hoc signing.
 */
export function hotPatchMacDesktopApp({
  repoRoot,
  baseAppPath,
  baseServerHash,
  serverHash,
  webHash,
  prevAppPath,
  prevWebHash,
  outputAppPath,
  appVersion,
  signBundle,
}) {
  const releaseDir = NodePath.dirname(outputAppPath);
  NodeFS.mkdirSync(releaseDir, { recursive: true });
  const tempAppPath = NodePath.join(
    releaseDir,
    `.${NodePath.basename(outputAppPath)}.${process.pid}.tmp`,
  );
  NodeFS.rmSync(tempAppPath, { recursive: true, force: true });

  try {
    cloneDirectorySync(baseAppPath, tempAppPath);

    const reuseServer = Boolean(serverHash) && serverHash === baseServerHash;
    if (!reuseServer) {
      NodeFS.rmSync(NodePath.join(tempAppPath, "Contents/Resources/server-compile-cache"), {
        recursive: true,
        force: true,
      });
    }

    const baseAsarPath = NodePath.join(baseAppPath, "Contents/Resources/app.asar");
    const baseArchive = readAsarArchiveHeader(baseAsarPath);
    const baseFd = NodeFS.openSync(baseAsarPath, "r");

    let prevArchive = null;
    let prevFd = null;
    const prevAsarPath = prevAppPath
      ? NodePath.join(prevAppPath, "Contents/Resources/app.asar")
      : null;
    const canReusePrevClient =
      Boolean(prevAsarPath) &&
      Boolean(webHash) &&
      prevWebHash === webHash &&
      NodeFS.existsSync(prevAsarPath);
    if (canReusePrevClient) {
      try {
        const parsedPrev = readAsarArchiveHeader(prevAsarPath);
        if (parsedPrev.header?.files?.apps?.files?.server?.files?.dist?.files?.client?.files) {
          prevArchive = parsedPrev;
          prevFd = NodeFS.openSync(prevAsarPath, "r");
        }
      } catch {
        prevArchive = null;
      }
    }

    let headerHash;
    const outAsarPath = NodePath.join(tempAppPath, "Contents/Resources/app.asar");
    try {
      let newOffset = 0n;
      const newRoot = { files: Object.create(null) };
      const writeChunks = [];
      const dedupMap = new Map();

      const addBufferEntry = (targetObj, name, buf, executable) => {
        const integrity = computeBufferIntegrity(buf);
        const existingOffset = dedupMap.get(integrity.hash);
        const entry = {
          size: buf.length,
          offset: existingOffset ?? newOffset.toString(),
          ...(executable ? { executable: true } : {}),
          integrity,
        };
        targetObj.files[name] = entry;
        if (existingOffset === undefined) {
          dedupMap.set(integrity.hash, entry.offset);
          if (buf.length > 0) {
            writeChunks.push({ kind: "buf", buf });
            newOffset += BigInt(buf.length);
          }
        }
      };

      const copyTreeFromArchive = (srcNode, destNode, fd, dataStart) => {
        for (const [name, child] of Object.entries(srcNode.files)) {
          if ("files" in child) {
            const sub = { files: Object.create(null) };
            if (child.unpacked) sub.unpacked = true;
            destNode.files[name] = sub;
            copyTreeFromArchive(child, sub, fd, dataStart);
          } else if (child.unpacked || child.link) {
            destNode.files[name] = structuredClone(child);
          } else {
            const hash = child.integrity?.hash;
            const existingOffset = hash ? dedupMap.get(hash) : undefined;
            const copy = { ...child, offset: existingOffset ?? newOffset.toString() };
            destNode.files[name] = copy;
            if (existingOffset === undefined) {
              if (hash) dedupMap.set(hash, copy.offset);
              if (child.size > 0) {
                writeChunks.push({
                  kind: "fd",
                  fd,
                  offset: dataStart + Number(child.offset),
                  size: child.size,
                });
                newOffset += BigInt(child.size);
              }
            }
          }
        }
      };

      const addDiskDirectory = (absDir, destNode, excludeNames, topOverrides = null) => {
        const entries = NodeFS.readdirSync(absDir, { withFileTypes: true }).sort((a, b) =>
          a.name.localeCompare(b.name),
        );
        const seenOverrides = new Set();
        for (const ent of entries) {
          if (excludeNames?.has(ent.name)) continue;
          if (!ent.isDirectory() && ent.name.endsWith(".map")) continue;
          const absPath = NodePath.join(absDir, ent.name);
          const stat = NodeFS.statSync(absPath);
          if (stat.isDirectory()) {
            const sub = { files: Object.create(null) };
            destNode.files[ent.name] = sub;
            addDiskDirectory(absPath, sub, null, null);
          } else if (stat.isFile()) {
            let buf;
            if (topOverrides?.has(ent.name)) {
              buf = topOverrides.get(ent.name);
              seenOverrides.add(ent.name);
            } else {
              buf = NodeFS.readFileSync(absPath);
            }
            addBufferEntry(destNode, ent.name, buf, (stat.mode & 0o100) !== 0);
          }
        }
        if (topOverrides) {
          for (const [name, buf] of topOverrides) {
            if (!seenOverrides.has(name)) {
              addBufferEntry(destNode, name, buf, false);
            }
          }
        }
      };

      // 1. Copy root static entries from base (node_modules, patches, pnpm-workspace.yaml)
      for (const [name, child] of Object.entries(baseArchive.header.files)) {
        if (name === "apps" || name === "package.json") continue;
        if ("files" in child) {
          const sub = { files: Object.create(null) };
          if (child.unpacked) sub.unpacked = true;
          newRoot.files[name] = sub;
          copyTreeFromArchive(child, sub, baseFd, baseArchive.dataStart);
        } else if (child.unpacked || child.link) {
          newRoot.files[name] = structuredClone(child);
        } else {
          const hash = child.integrity?.hash;
          const existingOffset = hash ? dedupMap.get(hash) : undefined;
          const copy = { ...child, offset: existingOffset ?? newOffset.toString() };
          newRoot.files[name] = copy;
          if (existingOffset === undefined) {
            if (hash) dedupMap.set(hash, copy.offset);
            if (child.size > 0) {
              writeChunks.push({
                kind: "fd",
                fd: baseFd,
                offset: baseArchive.dataStart + Number(child.offset),
                size: child.size,
              });
              newOffset += BigInt(child.size);
            }
          }
        }
      }

      // 2. Update t3codeCommitHash in package.json
      const basePkgEntry = baseArchive.header.files["package.json"];
      const pkgBuf = Buffer.allocUnsafe(basePkgEntry.size);
      NodeFS.readSync(
        baseFd,
        pkgBuf,
        0,
        basePkgEntry.size,
        baseArchive.dataStart + Number(basePkgEntry.offset),
      );
      const pkgJson = JSON.parse(pkgBuf.toString("utf8"));
      pkgJson.t3codeCommitHash = resolveShortCommitHash(repoRoot);
      addBufferEntry(
        newRoot,
        "package.json",
        Buffer.from(`${JSON.stringify(pkgJson)}\n`, "utf8"),
        false,
      );

      // 3. Rebuild apps/ subtree
      const appsNode = { files: Object.create(null) };
      newRoot.files.apps = appsNode;

      // 3a. apps/desktop (keep prod-resources from base, read fresh dist-electron from disk)
      const desktopNode = { files: Object.create(null) };
      appsNode.files.desktop = desktopNode;
      const baseDesktopFiles = baseArchive.header.files.apps.files.desktop.files;
      for (const [name, child] of Object.entries(baseDesktopFiles)) {
        if (name === "dist-electron") continue;
        if ("files" in child) {
          const sub = { files: Object.create(null) };
          if (child.unpacked) sub.unpacked = true;
          desktopNode.files[name] = sub;
          copyTreeFromArchive(child, sub, baseFd, baseArchive.dataStart);
        } else {
          desktopNode.files[name] = structuredClone(child);
        }
      }
      const distElectronNode = { files: Object.create(null) };
      desktopNode.files["dist-electron"] = distElectronNode;
      addDiskDirectory(
        NodePath.join(repoRoot, "apps/desktop/dist-electron"),
        distElectronNode,
        null,
      );

      // 3b. apps/server/dist/*.mjs from disk
      const serverNode = { files: Object.create(null) };
      appsNode.files.server = serverNode;
      const serverDistNode = { files: Object.create(null) };
      serverNode.files.dist = serverDistNode;
      // Keep the exact ASAR server bytes used to generate the base's compile cache.
      if (reuseServer) {
        const baseServerDist = baseArchive.header.files.apps.files.server.files.dist;
        const { client: _client, ...serverFiles } = baseServerDist.files;
        copyTreeFromArchive({ files: serverFiles }, serverDistNode, baseFd, baseArchive.dataStart);
      } else {
        addDiskDirectory(
          NodePath.join(repoRoot, "apps/server/dist"),
          serverDistNode,
          new Set(["client"]),
        );
      }

      // 3c. apps/server/dist/client (splice from prev app if web unchanged, else read apps/web/dist)
      const clientNode = { files: Object.create(null) };
      serverDistNode.files.client = clientNode;
      if (prevArchive && prevFd !== null) {
        copyTreeFromArchive(
          prevArchive.header.files.apps.files.server.files.dist.files.client,
          clientNode,
          prevFd,
          prevArchive.dataStart,
        );
      } else {
        const webDistDir = NodePath.join(repoRoot, "apps/web/dist");
        const iconOverrides = loadBrandIconOverrides(repoRoot, appVersion);
        validateClientIndexHtml(webDistDir, new Set(iconOverrides.keys()));
        addDiskDirectory(webDistDir, clientNode, null, iconOverrides);
      }

      // 4. Write new app.asar to a fresh inode (never mutate APFS clone-linked base app.asar)
      const headerString = JSON.stringify(newRoot);
      headerHash = NodeCrypto.createHash("sha256").update(headerString).digest("hex");
      const { sizeBuf, headerBuf } = encodeAsarHeader(headerString);

      NodeFS.rmSync(outAsarPath, { force: true });
      const outFd = NodeFS.openSync(outAsarPath, "w");
      try {
        NodeFS.writeSync(outFd, sizeBuf);
        NodeFS.writeSync(outFd, headerBuf);
        const copyBuf = Buffer.allocUnsafe(8 * 1024 * 1024);
        let i = 0;
        while (i < writeChunks.length) {
          const chunk = writeChunks[i];
          if (chunk.kind === "buf") {
            NodeFS.writeSync(outFd, chunk.buf);
            i += 1;
            continue;
          }
          const fd = chunk.fd;
          const startOff = chunk.offset;
          let totalLen = chunk.size;
          while (
            i + 1 < writeChunks.length &&
            writeChunks[i + 1].kind === "fd" &&
            writeChunks[i + 1].fd === fd &&
            writeChunks[i + 1].offset === startOff + totalLen
          ) {
            i += 1;
            totalLen += writeChunks[i].size;
          }
          let rem = totalLen;
          let pos = startOff;
          while (rem > 0) {
            const n = Math.min(rem, copyBuf.length);
            NodeFS.readSync(fd, copyBuf, 0, n, pos);
            NodeFS.writeSync(outFd, copyBuf, 0, n);
            pos += n;
            rem -= n;
          }
          i += 1;
        }
      } finally {
        NodeFS.closeSync(outFd);
      }
    } finally {
      NodeFS.closeSync(baseFd);
      if (prevFd !== null) NodeFS.closeSync(prevFd);
    }

    updateInfoPlistAsarIntegrity(
      repoRoot,
      NodePath.join(tempAppPath, "Contents/Info.plist"),
      headerHash,
    );

    const signResult = NodeChildProcess.spawnSync(
      "codesign",
      ["--force", "--sign", "-", tempAppPath],
      {
        encoding: "utf8",
      },
    );
    if (signResult.status !== 0) {
      const detail = `${signResult.stderr ?? ""}${signResult.stdout ?? ""}`.trim();
      throw new Error(`codesign failed for ${tempAppPath}: ${detail}`);
    }
    signBundle?.(tempAppPath);

    const oldPath = NodePath.join(
      releaseDir,
      `.${NodePath.basename(outputAppPath)}.old.${process.pid}`,
    );
    NodeFS.rmSync(oldPath, { recursive: true, force: true });
    if (NodeFS.existsSync(outputAppPath)) {
      NodeFS.renameSync(outputAppPath, oldPath);
    }
    try {
      NodeFS.renameSync(tempAppPath, outputAppPath);
    } catch (error) {
      if (NodeFS.existsSync(oldPath) && !NodeFS.existsSync(outputAppPath)) {
        NodeFS.renameSync(oldPath, outputAppPath);
      }
      throw error;
    }
    NodeFS.rmSync(oldPath, { recursive: true, force: true });
  } catch (error) {
    NodeFS.rmSync(tempAppPath, { recursive: true, force: true });
    throw error;
  }
}
