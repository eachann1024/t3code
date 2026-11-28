// @effect-diagnostics nodeBuiltinImport:off globalTimers:off globalDate:off - Helpers run in plain Node Promises outside Effect and bundle without extra npm native addons.
import * as NodeChildProcess from "node:child_process";
import * as NodeDnsPromises from "node:dns/promises";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import * as NodeWorkerThreads from "node:worker_threads";
import * as NodeZlib from "node:zlib";
import { GENERIC_MIME_TYPES, imageMimeTypeFromBytes } from "@t3tools/shared/image";
import * as Schema from "effect/Schema";
import { Agent as UndiciAgent, fetch as undiciFetch } from "undici";

const execFileAsync = NodeUtil.promisify(NodeChildProcess.execFile);

export const AVATAR_IMAGE_SIZE = 128;
export const AVATAR_DATA_URL_MAX_LENGTH = 96_000;
const AVATAR_DOWNLOAD_TIMEOUT_MS = 15_000;
const AVATAR_DOWNLOAD_MAX_BYTES = 5 * 1024 * 1024;
const AVATAR_DOWNLOAD_MAX_REDIRECTS = 5;
export const AVATAR_MAX_PIXEL_DIMENSION = 4_096;
const AVATAR_MAX_PIXELS = 4_096 * 4_096;
const AVATAR_MAX_INFLATED_BYTES = AVATAR_MAX_PIXELS * 4 + AVATAR_MAX_PIXEL_DIMENSION;
const SIPS_BIN = "/usr/bin/sips";
const VALID_AVATAR_DATA_URL_PATTERN = /^data:image\/(png|jpeg|webp|gif);base64,[A-Za-z0-9+/=]+$/;

export type AvatarImageErrorCode = "invalid_request" | "orchestration_error";

export class AvatarImageError extends Schema.TaggedError<AvatarImageError>()("AvatarImageError", {
  code: Schema.Literals(["invalid_request", "orchestration_error"]),
  detail: Schema.String,
}) {
  override get message(): string {
    return this.detail;
  }
}

export const isAvatarImageError = Schema.is(AvatarImageError);

function avatarError(code: AvatarImageErrorCode, detail: string): AvatarImageError {
  return new AvatarImageError({ code, detail });
}

export interface AvatarDnsAddress {
  readonly address: string;
  readonly family: 4 | 6;
}

export type AvatarDnsLookup = (hostname: string) => Promise<ReadonlyArray<AvatarDnsAddress>>;

export interface DownloadAvatarOptions {
  readonly fetchImpl?: typeof fetch | undefined;
  readonly lookupImpl?: AvatarDnsLookup | undefined;
  readonly allowPrivateNetwork?: boolean | undefined;
  readonly timeoutMs?: number | undefined;
  readonly maxBytes?: number | undefined;
  readonly allowSips?: boolean | undefined;
  readonly platform?: NodeJS.Platform | undefined;
}

interface PngShrinkConfig {
  readonly imageSize: number;
  readonly maxDataUrlLength: number;
  readonly maxDimension: number;
  readonly maxPixels: number;
  readonly maxInflatedBytes: number;
}

const PNG_SHRINK_CONFIG: PngShrinkConfig = {
  imageSize: AVATAR_IMAGE_SIZE,
  maxDataUrlLength: AVATAR_DATA_URL_MAX_LENGTH,
  maxDimension: AVATAR_MAX_PIXEL_DIMENSION,
  maxPixels: AVATAR_MAX_PIXELS,
  maxInflatedBytes: AVATAR_MAX_INFLATED_BYTES,
};

interface PngShrinkResult {
  readonly ok: true;
  readonly dataUrl: string;
}

interface PngShrinkFailure {
  readonly ok: false;
  readonly detail: string;
}

/**
 * Self-contained pure-JS PNG decode, centered-square crop, resize, and re-encode.
 * Kept free of module-level closures so it can execute identically in-process or in a worker thread.
 */
function processPngAvatarBytes(
  bytes: Uint8Array,
  zlib: typeof NodeZlib,
  config: PngShrinkConfig,
): PngShrinkResult | PngShrinkFailure {
  const fail = (detail: string): PngShrinkFailure => ({ ok: false, detail });
  const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (
    buf.length < 24 ||
    buf[0] !== 0x89 ||
    buf[1] !== 0x50 ||
    buf[2] !== 0x4e ||
    buf[3] !== 0x47 ||
    buf[4] !== 0x0d ||
    buf[5] !== 0x0a ||
    buf[6] !== 0x1a ||
    buf[7] !== 0x0a
  ) {
    return fail("Downloaded file is not a valid PNG image.");
  }

  let offset = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let seenIhdr = false;
  let palette: Uint8Array | null = null;
  let transparency: Uint8Array | null = null;
  const idatChunks: Array<Buffer> = [];

  while (offset + 12 <= buf.length) {
    const length = buf.readUInt32BE(offset);
    const type = buf.subarray(offset + 4, offset + 8).toString("ascii");
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (dataEnd + 4 > buf.length) {
      return fail("PNG image is truncated.");
    }
    const data = buf.subarray(dataStart, dataEnd);
    offset = dataEnd + 4;

    if (type === "IHDR") {
      if (length !== 13) {
        return fail("PNG header is malformed.");
      }
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8]!;
      colorType = data[9]!;
      const compression = data[10]!;
      const filter = data[11]!;
      const interlace = data[12]!;
      if (
        width <= 0 ||
        height <= 0 ||
        width > config.maxDimension ||
        height > config.maxDimension ||
        width * height > config.maxPixels
      ) {
        return fail("Avatar image dimensions exceed the maximum allowed size.");
      }
      if (compression !== 0 || filter !== 0 || interlace !== 0 || bitDepth !== 8) {
        return fail("Unsupported PNG encoding (only non-interlaced 8-bit PNGs are supported).");
      }
      seenIhdr = true;
    } else if (type === "PLTE") {
      palette = data;
    } else if (type === "tRNS") {
      transparency = data;
    } else if (type === "IDAT") {
      idatChunks.push(data);
    } else if (type === "IEND") {
      break;
    }
  }

  if (!seenIhdr || idatChunks.length === 0) {
    return fail("PNG image data is missing.");
  }

  const channels =
    colorType === 0
      ? 1
      : colorType === 2
        ? 3
        : colorType === 3
          ? 1
          : colorType === 4
            ? 2
            : colorType === 6
              ? 4
              : 0;
  if (channels === 0) {
    return fail("Unsupported PNG color type.");
  }
  if (colorType === 3 && palette === null) {
    return fail("Indexed PNG palette is missing.");
  }

  const stride = width * channels;
  const expectedInflatedLength = height * (1 + stride);
  if (expectedInflatedLength > config.maxInflatedBytes) {
    return fail("Avatar image dimensions exceed the maximum allowed size.");
  }

  let inflated: Buffer;
  try {
    inflated = zlib.inflateSync(Buffer.concat(idatChunks), {
      maxOutputLength: expectedInflatedLength,
    });
  } catch {
    return fail("PNG image data could not be decompressed.");
  }

  if (inflated.length < expectedInflatedLength) {
    return fail("PNG pixel data is truncated.");
  }

  const paeth = (a: number, b: number, c: number): number => {
    const p = a + b - c;
    const pa = Math.abs(p - a);
    const pb = Math.abs(p - b);
    const pc = Math.abs(p - c);
    if (pa <= pb && pa <= pc) return a;
    if (pb <= pc) return b;
    return c;
  };

  // Unfilter one scanline at a time directly into RGBA to avoid holding a full-frame raw buffer.
  const rgba = new Uint8ClampedArray(width * height * 4);
  let prevRow = new Uint8Array(stride);
  let currRow = new Uint8Array(stride);
  const trGray =
    colorType === 0 && transparency && transparency.length >= 2 ? transparency[1]! : -1;
  const trR = colorType === 2 && transparency && transparency.length >= 6 ? transparency[1]! : -1;
  const trG = colorType === 2 && transparency && transparency.length >= 6 ? transparency[3]! : -1;
  const trB = colorType === 2 && transparency && transparency.length >= 6 ? transparency[5]! : -1;

  for (let y = 0; y < height; y += 1) {
    const inRow = y * (1 + stride);
    const filterType = inflated[inRow]!;
    for (let x = 0; x < stride; x += 1) {
      const raw = inflated[inRow + 1 + x]!;
      const left = x >= channels ? currRow[x - channels]! : 0;
      const up = y > 0 ? prevRow[x]! : 0;
      const upLeft = y > 0 && x >= channels ? prevRow[x - channels]! : 0;
      let val: number;
      switch (filterType) {
        case 0:
          val = raw;
          break;
        case 1:
          val = (raw + left) & 0xff;
          break;
        case 2:
          val = (raw + up) & 0xff;
          break;
        case 3:
          val = (raw + ((left + up) >> 1)) & 0xff;
          break;
        case 4:
          val = (raw + paeth(left, up, upLeft)) & 0xff;
          break;
        default:
          return fail("PNG scanline filter is invalid.");
      }
      currRow[x] = val;
    }

    const rowBase = y * width * 4;
    for (let x = 0; x < width; x += 1) {
      const src = x * channels;
      const dst = rowBase + x * 4;
      if (colorType === 6) {
        rgba[dst] = currRow[src]!;
        rgba[dst + 1] = currRow[src + 1]!;
        rgba[dst + 2] = currRow[src + 2]!;
        rgba[dst + 3] = currRow[src + 3]!;
      } else if (colorType === 2) {
        const r = currRow[src]!;
        const g = currRow[src + 1]!;
        const b = currRow[src + 2]!;
        rgba[dst] = r;
        rgba[dst + 1] = g;
        rgba[dst + 2] = b;
        rgba[dst + 3] = r === trR && g === trG && b === trB ? 0 : 255;
      } else if (colorType === 0) {
        const g = currRow[src]!;
        rgba[dst] = g;
        rgba[dst + 1] = g;
        rgba[dst + 2] = g;
        rgba[dst + 3] = g === trGray ? 0 : 255;
      } else if (colorType === 4) {
        const g = currRow[src]!;
        rgba[dst] = g;
        rgba[dst + 1] = g;
        rgba[dst + 2] = g;
        rgba[dst + 3] = currRow[src + 1]!;
      } else {
        const idx = currRow[src]!;
        const p = idx * 3;
        if (!palette || p + 2 >= palette.length) {
          return fail("Indexed PNG palette index out of range.");
        }
        rgba[dst] = palette[p]!;
        rgba[dst + 1] = palette[p + 1]!;
        rgba[dst + 2] = palette[p + 2]!;
        rgba[dst + 3] = transparency && idx < transparency.length ? transparency[idx]! : 255;
      }
    }

    const swap = prevRow;
    prevRow = currRow;
    currRow = swap;
  }

  const crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    crcTable[n] = c >>> 0;
  }
  const crc32 = (chunkBytes: Uint8Array): number => {
    let c = 0xffffffff;
    for (const byte of chunkBytes) {
      c = crcTable[(c ^ byte) & 0xff]! ^ (c >>> 8);
    }
    return (c ^ 0xffffffff) >>> 0;
  };
  const pngChunk = (type: string, data: Uint8Array): Buffer => {
    const typeBytes = Buffer.from(type, "ascii");
    const out = Buffer.allocUnsafe(12 + data.length);
    out.writeUInt32BE(data.length, 0);
    typeBytes.copy(out, 4);
    Buffer.from(data.buffer, data.byteOffset, data.byteLength).copy(out, 8);
    out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
    return out;
  };
  const encodeRgbaPng = (pixels: Uint8ClampedArray, w: number, h: number): Buffer => {
    const ihdr = Buffer.allocUnsafe(13);
    ihdr.writeUInt32BE(w, 0);
    ihdr.writeUInt32BE(h, 4);
    ihdr[8] = 8;
    ihdr[9] = 6;
    ihdr[10] = 0;
    ihdr[11] = 0;
    ihdr[12] = 0;
    const rowStride = w * 4;
    const raw = Buffer.allocUnsafe(h * (1 + rowStride));
    for (let y = 0; y < h; y += 1) {
      const rowOut = y * (1 + rowStride);
      const rowIn = y * rowStride;
      raw[rowOut] = 1;
      for (let x = 0; x < rowStride; x += 1) {
        const left = x >= 4 ? pixels[rowIn + x - 4]! : 0;
        raw[rowOut + 1 + x] = (pixels[rowIn + x]! - left) & 0xff;
      }
    }
    const compressed = zlib.deflateSync(raw, { level: 9 });
    return Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      pngChunk("IHDR", ihdr),
      pngChunk("IDAT", compressed),
      pngChunk("IEND", Buffer.alloc(0)),
    ]);
  };
  const resizeSquare = (targetSize: number): Uint8ClampedArray => {
    const side = Math.min(width, height);
    const cropX = Math.floor((width - side) / 2);
    const cropY = Math.floor((height - side) / 2);
    const out = new Uint8ClampedArray(targetSize * targetSize * 4);
    if (side > targetSize) {
      for (let dy = 0; dy < targetSize; dy += 1) {
        const syStart = cropY + Math.floor((dy * side) / targetSize);
        const syEnd = Math.max(syStart + 1, cropY + Math.floor(((dy + 1) * side) / targetSize));
        for (let dx = 0; dx < targetSize; dx += 1) {
          const sxStart = cropX + Math.floor((dx * side) / targetSize);
          const sxEnd = Math.max(sxStart + 1, cropX + Math.floor(((dx + 1) * side) / targetSize));
          let sumR = 0;
          let sumG = 0;
          let sumB = 0;
          let sumA = 0;
          let count = 0;
          for (let sy = syStart; sy < syEnd; sy += 1) {
            for (let sx = sxStart; sx < sxEnd; sx += 1) {
              const p = (sy * width + sx) * 4;
              const a = rgba[p + 3]! / 255;
              sumR += rgba[p]! * a;
              sumG += rgba[p + 1]! * a;
              sumB += rgba[p + 2]! * a;
              sumA += a;
              count += 1;
            }
          }
          const dst = (dy * targetSize + dx) * 4;
          if (sumA > 0) {
            const invA = 1 / sumA;
            out[dst] = Math.round(sumR * invA);
            out[dst + 1] = Math.round(sumG * invA);
            out[dst + 2] = Math.round(sumB * invA);
            out[dst + 3] = Math.round((sumA / count) * 255);
          }
        }
      }
      return out;
    }
    for (let dy = 0; dy < targetSize; dy += 1) {
      const gy = cropY + ((dy + 0.5) * side) / targetSize - 0.5;
      const y0 = Math.max(cropY, Math.min(cropY + side - 1, Math.floor(gy)));
      const y1 = Math.max(cropY, Math.min(cropY + side - 1, y0 + 1));
      const fy = Math.max(0, Math.min(1, gy - y0));
      for (let dx = 0; dx < targetSize; dx += 1) {
        const gx = cropX + ((dx + 0.5) * side) / targetSize - 0.5;
        const x0 = Math.max(cropX, Math.min(cropX + side - 1, Math.floor(gx)));
        const x1 = Math.max(cropX, Math.min(cropX + side - 1, x0 + 1));
        const fx = Math.max(0, Math.min(1, gx - x0));
        const p00 = (y0 * width + x0) * 4;
        const p10 = (y0 * width + x1) * 4;
        const p01 = (y1 * width + x0) * 4;
        const p11 = (y1 * width + x1) * 4;
        const a00 = (rgba[p00 + 3]! / 255) * (1 - fx) * (1 - fy);
        const a10 = (rgba[p10 + 3]! / 255) * fx * (1 - fy);
        const a01 = (rgba[p01 + 3]! / 255) * (1 - fx) * fy;
        const a11 = (rgba[p11 + 3]! / 255) * fx * fy;
        const sumA = a00 + a10 + a01 + a11;
        const dst = (dy * targetSize + dx) * 4;
        if (sumA > 0) {
          const invA = 1 / sumA;
          out[dst] = Math.round(
            (rgba[p00]! * a00 + rgba[p10]! * a10 + rgba[p01]! * a01 + rgba[p11]! * a11) * invA,
          );
          out[dst + 1] = Math.round(
            (rgba[p00 + 1]! * a00 +
              rgba[p10 + 1]! * a10 +
              rgba[p01 + 1]! * a01 +
              rgba[p11 + 1]! * a11) *
              invA,
          );
          out[dst + 2] = Math.round(
            (rgba[p00 + 2]! * a00 +
              rgba[p10 + 2]! * a10 +
              rgba[p01 + 2]! * a01 +
              rgba[p11 + 2]! * a11) *
              invA,
          );
          out[dst + 3] = Math.round(sumA * 255);
        }
      }
    }
    return out;
  };

  const validPattern = /^data:image\/(png|jpeg|webp|gif);base64,[A-Za-z0-9+/=]+$/;
  for (const size of [config.imageSize, 96, 64]) {
    const resized = resizeSquare(size);
    const png = encodeRgbaPng(resized, size, size);
    const dataUrl = `data:image/png;base64,${png.toString("base64")}`;
    if (dataUrl.length <= config.maxDataUrlLength && validPattern.test(dataUrl)) {
      return { ok: true, dataUrl };
    }
  }
  return fail("Shrunk PNG avatar still exceeded the size limit.");
}

/** Pure-JS PNG crop + 128x128 resize used cross-platform when macOS `sips` is unavailable. */
export function shrinkPngBytesPureJs(bytes: Uint8Array): string {
  const result = processPngAvatarBytes(bytes, NodeZlib, PNG_SHRINK_CONFIG);
  if (!result.ok) {
    throw avatarError("invalid_request", result.detail);
  }
  return result.dataUrl;
}

const PNG_WORKER_BOOTSTRAP = `
const { parentPort, workerData } = require("node:worker_threads");
const zlib = require("node:zlib");
try {
  const fn = (0, eval)("(" + workerData.fnSource + ")");
  const result = fn(workerData.bytes, zlib, workerData.config);
  parentPort.postMessage(result);
} catch (error) {
  parentPort.postMessage({
    ok: false,
    detail: error instanceof Error ? error.message : String(error),
  });
}
`;

async function shrinkPngBytesInWorker(bytes: Uint8Array, remainingMs: number): Promise<string> {
  if (remainingMs <= 0) {
    throw avatarError("orchestration_error", "Processing the avatar image timed out.");
  }
  const transferCopy = new Uint8Array(bytes);
  return await new Promise<string>((resolve, reject) => {
    let settled = false;
    const worker = new NodeWorkerThreads.Worker(PNG_WORKER_BOOTSTRAP, {
      eval: true,
      workerData: {
        bytes: transferCopy,
        config: PNG_SHRINK_CONFIG,
        fnSource: processPngAvatarBytes.toString(),
      },
      transferList: [transferCopy.buffer],
    });
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      void worker.terminate().catch(() => undefined);
      reject(avatarError("orchestration_error", "Processing the avatar image timed out."));
    }, remainingMs);

    const finish = (cb: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      cb();
    };

    worker.once("message", (msg: PngShrinkResult | PngShrinkFailure) => {
      void worker.terminate().catch(() => undefined);
      finish(() => {
        if (msg && msg.ok) {
          resolve(msg.dataUrl);
        } else {
          reject(
            avatarError("invalid_request", msg?.detail ?? "PNG image could not be processed."),
          );
        }
      });
    });
    worker.once("error", (error) => {
      void worker.terminate().catch(() => undefined);
      finish(() => {
        reject(
          avatarError(
            "invalid_request",
            `Downloaded image could not be processed: ${error instanceof Error ? error.message : String(error)}`,
          ),
        );
      });
    });
    worker.once("exit", (code) => {
      finish(() => {
        reject(
          avatarError(
            "orchestration_error",
            `Avatar image worker exited unexpectedly (code ${code}).`,
          ),
        );
      });
    });
  });
}

function readUInt16BE(bytes: Uint8Array, offset: number): number {
  return (bytes[offset]! << 8) | bytes[offset + 1]!;
}

function readUInt16LE(bytes: Uint8Array, offset: number): number {
  return bytes[offset]! | (bytes[offset + 1]! << 8);
}

function readUInt32BE(bytes: Uint8Array, offset: number): number {
  return (
    ((bytes[offset]! << 24) |
      (bytes[offset + 1]! << 16) |
      (bytes[offset + 2]! << 8) |
      bytes[offset + 3]!) >>>
    0
  );
}

function readUInt32LE(bytes: Uint8Array, offset: number): number {
  return (
    (bytes[offset]! |
      (bytes[offset + 1]! << 8) |
      (bytes[offset + 2]! << 16) |
      (bytes[offset + 3]! << 24)) >>>
    0
  );
}

function asciiAt(bytes: Uint8Array, start: number, len: number): string {
  let out = "";
  for (let i = 0; i < len; i += 1) {
    out += String.fromCharCode(bytes[start + i]!);
  }
  return out;
}

/**
 * Extracts and validates pixel dimensions from the image header before any decoder allocates
 * pixel buffers or invokes external image tools.
 */
export function readImageDimensionsFromHeader(
  bytes: Uint8Array,
  mime: string,
): { readonly width: number; readonly height: number } {
  let width = 0;
  let height = 0;

  if (mime === "image/png") {
    if (bytes.length < 24 || asciiAt(bytes, 12, 4) !== "IHDR" || readUInt32BE(bytes, 8) !== 13) {
      throw avatarError("invalid_request", "PNG header is malformed.");
    }
    width = readUInt32BE(bytes, 16);
    height = readUInt32BE(bytes, 20);
  } else if (mime === "image/gif") {
    if (bytes.length < 10) {
      throw avatarError("invalid_request", "GIF header is malformed.");
    }
    width = readUInt16LE(bytes, 6);
    height = readUInt16LE(bytes, 8);
  } else if (mime === "image/webp") {
    if (bytes.length < 30 || asciiAt(bytes, 0, 4) !== "RIFF" || asciiAt(bytes, 8, 4) !== "WEBP") {
      throw avatarError("invalid_request", "WebP header is malformed.");
    }
    const chunk = asciiAt(bytes, 12, 4);
    if (chunk === "VP8 ") {
      if (bytes[23] !== 0x9d || bytes[24] !== 0x01 || bytes[25] !== 0x2a) {
        throw avatarError("invalid_request", "WebP VP8 header is malformed.");
      }
      width = readUInt16LE(bytes, 26) & 0x3fff;
      height = readUInt16LE(bytes, 28) & 0x3fff;
    } else if (chunk === "VP8L") {
      if (bytes[20] !== 0x2f) {
        throw avatarError("invalid_request", "WebP VP8L header is malformed.");
      }
      const bits = readUInt32LE(bytes, 21);
      width = (bits & 0x3fff) + 1;
      height = ((bits >>> 14) & 0x3fff) + 1;
    } else if (chunk === "VP8X") {
      width = 1 + (bytes[24]! | (bytes[25]! << 8) | (bytes[26]! << 16));
      height = 1 + (bytes[27]! | (bytes[28]! << 8) | (bytes[29]! << 16));
    } else {
      throw avatarError("invalid_request", "Unsupported WebP image header.");
    }
  } else if (mime === "image/jpeg") {
    if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) {
      throw avatarError("invalid_request", "JPEG header is malformed.");
    }
    let pos = 2;
    while (pos + 1 < bytes.length) {
      if (bytes[pos] !== 0xff) {
        pos += 1;
        continue;
      }
      while (pos < bytes.length && bytes[pos] === 0xff) {
        pos += 1;
      }
      if (pos >= bytes.length) break;
      const marker = bytes[pos]!;
      pos += 1;
      if (marker === 0x00 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
        continue;
      }
      if (marker === 0xd9 || marker === 0xda) {
        break;
      }
      if (pos + 2 > bytes.length) break;
      const segLen = readUInt16BE(bytes, pos);
      if (segLen < 2 || pos + segLen > bytes.length) {
        throw avatarError("invalid_request", "JPEG segment length is invalid.");
      }
      const isSof =
        marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
      if (isSof) {
        if (segLen < 7) {
          throw avatarError("invalid_request", "JPEG frame header is malformed.");
        }
        height = readUInt16BE(bytes, pos + 3);
        width = readUInt16BE(bytes, pos + 5);
        break;
      }
      pos += segLen;
    }
  } else {
    throw avatarError("invalid_request", "Unsupported avatar image format.");
  }

  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
    throw avatarError("invalid_request", "Downloaded image dimensions are invalid.");
  }
  if (
    width > AVATAR_MAX_PIXEL_DIMENSION ||
    height > AVATAR_MAX_PIXEL_DIMENSION ||
    width * height > AVATAR_MAX_PIXELS
  ) {
    throw avatarError(
      "invalid_request",
      `Avatar image dimensions exceed the maximum allowed size (${AVATAR_MAX_PIXEL_DIMENSION}x${AVATAR_MAX_PIXEL_DIMENSION} / ${AVATAR_MAX_PIXELS.toLocaleString("en-US")} pixels).`,
    );
  }
  return { width, height };
}

async function shrinkWithSips(
  bytes: Uint8Array,
  detectedMime: string,
  deadlineMs: number,
): Promise<string> {
  const remainingOrThrow = (): number => {
    const left = deadlineMs - Date.now();
    if (left <= 0) {
      throw avatarError("orchestration_error", "Processing the avatar image timed out.");
    }
    return left;
  };
  const ext =
    detectedMime === "image/png"
      ? "png"
      : detectedMime === "image/jpeg"
        ? "jpg"
        : detectedMime === "image/webp"
          ? "webp"
          : "gif";
  const tempDir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-bot-avatar-"));
  try {
    const inputPath = NodePath.join(tempDir, `in.${ext}`);
    await NodeFSP.writeFile(inputPath, bytes);
    const { stdout } = await execFileAsync(
      SIPS_BIN,
      ["-g", "pixelWidth", "-g", "pixelHeight", "-g", "hasAlpha", inputPath],
      { timeout: remainingOrThrow() },
    );
    const widthMatch = /pixelWidth:\s*(\d+)/.exec(stdout);
    const heightMatch = /pixelHeight:\s*(\d+)/.exec(stdout);
    const hasAlphaMatch = /hasAlpha:\s*(yes|no)/i.exec(stdout);
    const width = Number(widthMatch?.[1] ?? 0);
    const height = Number(heightMatch?.[1] ?? 0);
    const hasAlpha = hasAlphaMatch?.[1]?.toLowerCase() === "yes";
    if (
      !Number.isInteger(width) ||
      !Number.isInteger(height) ||
      width <= 0 ||
      height <= 0 ||
      width > AVATAR_MAX_PIXEL_DIMENSION ||
      height > AVATAR_MAX_PIXEL_DIMENSION ||
      width * height > AVATAR_MAX_PIXELS
    ) {
      throw avatarError(
        "invalid_request",
        "Avatar image dimensions exceed the maximum allowed size.",
      );
    }

    const side = Math.min(width, height);
    let squareInputPath = inputPath;
    if (width !== height) {
      // Run crop in its own sips invocation so `-z` always scales a 1:1 square rather than fitting by long edge.
      squareInputPath = NodePath.join(tempDir, `cropped.${ext}`);
      await execFileAsync(
        SIPS_BIN,
        ["--cropToHeightWidth", String(side), String(side), inputPath, "--out", squareInputPath],
        { timeout: remainingOrThrow() },
      );
    }

    // Keep alpha PNG for transparent avatars (like circular cutouts) and compact JPEG for opaque images.
    const candidates: ReadonlyArray<{
      readonly size: number;
      readonly format: "png" | "jpeg";
      readonly mime: "image/png" | "image/jpeg";
      readonly extraArgs: ReadonlyArray<string>;
    }> = hasAlpha
      ? [
          { size: AVATAR_IMAGE_SIZE, format: "png", mime: "image/png", extraArgs: [] },
          { size: 96, format: "png", mime: "image/png", extraArgs: [] },
          {
            size: AVATAR_IMAGE_SIZE,
            format: "jpeg",
            mime: "image/jpeg",
            extraArgs: ["-s", "formatOptions", "85"],
          },
        ]
      : [
          {
            size: AVATAR_IMAGE_SIZE,
            format: "jpeg",
            mime: "image/jpeg",
            extraArgs: ["-s", "formatOptions", "85"],
          },
          {
            size: AVATAR_IMAGE_SIZE,
            format: "jpeg",
            mime: "image/jpeg",
            extraArgs: ["-s", "formatOptions", "72"],
          },
          {
            size: 96,
            format: "jpeg",
            mime: "image/jpeg",
            extraArgs: ["-s", "formatOptions", "72"],
          },
        ];

    for (const [index, candidate] of candidates.entries()) {
      const outPath = NodePath.join(
        tempDir,
        `out-${index}.${candidate.format === "png" ? "png" : "jpg"}`,
      );
      await execFileAsync(
        SIPS_BIN,
        [
          "-z",
          String(candidate.size),
          String(candidate.size),
          "-s",
          "format",
          candidate.format,
          ...candidate.extraArgs,
          squareInputPath,
          "--out",
          outPath,
        ],
        { timeout: remainingOrThrow() },
      );
      const outBytes = await NodeFSP.readFile(outPath);
      const dataUrl = `data:${candidate.mime};base64,${outBytes.toString("base64")}`;
      if (
        dataUrl.length <= AVATAR_DATA_URL_MAX_LENGTH &&
        VALID_AVATAR_DATA_URL_PATTERN.test(dataUrl)
      ) {
        return dataUrl;
      }
    }
    throw avatarError("invalid_request", "Avatar image could not be compressed under 96 KB.");
  } catch (error) {
    if (isAvatarImageError(error)) throw error;
    if (
      error &&
      typeof error === "object" &&
      ((error as { killed?: boolean }).killed === true ||
        (error as { signal?: string }).signal === "SIGTERM")
    ) {
      throw avatarError("orchestration_error", "Processing the avatar image timed out.");
    }
    throw avatarError(
      "invalid_request",
      `Downloaded image could not be processed: ${error instanceof Error ? error.message : String(error)}`,
    );
  } finally {
    await NodeFSP.rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

function parseIpv4Part(part: string): number | null {
  if (part.length === 0) return null;
  if (/^0[xX][0-9a-fA-F]+$/.test(part)) {
    const val = Number.parseInt(part.slice(2), 16);
    return Number.isSafeInteger(val) && val >= 0 && val <= 0xffffffff ? val : null;
  }
  if (/^0[0-7]+$/.test(part)) {
    const val = Number.parseInt(part.slice(1), 8);
    return Number.isSafeInteger(val) && val >= 0 && val <= 0xffffffff ? val : null;
  }
  if (/^(0|[1-9][0-9]*)$/.test(part)) {
    const val = Number.parseInt(part, 10);
    return Number.isSafeInteger(val) && val >= 0 && val <= 0xffffffff ? val : null;
  }
  return null;
}

/** Parses standard dotted-quad and unusual IPv4 forms (decimal, octal, hex, short). */
function parseIpv4Literal(host: string): readonly [number, number, number, number] | null {
  const parts = host.split(".");
  if (parts.length < 1 || parts.length > 4) return null;
  const nums: Array<number> = [];
  for (const part of parts) {
    const parsed = parseIpv4Part(part);
    if (parsed === null) return null;
    nums.push(parsed);
  }
  if (nums.length === 1) {
    const v = nums[0]!;
    return [(v >>> 24) & 0xff, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff];
  }
  if (nums.length === 2) {
    const [a, b] = nums as [number, number];
    if (a > 0xff || b > 0xffffff) return null;
    return [a, (b >>> 16) & 0xff, (b >>> 8) & 0xff, b & 0xff];
  }
  if (nums.length === 3) {
    const [a, b, c] = nums as [number, number, number];
    if (a > 0xff || b > 0xff || c > 0xffff) return null;
    return [a, b, (c >>> 8) & 0xff, c & 0xff];
  }
  const [a, b, c, d] = nums as [number, number, number, number];
  if (a > 0xff || b > 0xff || c > 0xff || d > 0xff) return null;
  return [a, b, c, d];
}

function parseIpv6Hextets(raw: string): ReadonlyArray<number> | null {
  let host = raw.trim();
  if (host.startsWith("[") && host.endsWith("]")) {
    host = host.slice(1, -1);
  }
  if (host.includes("%")) return null;
  const doubleColonParts = host.split("::");
  if (doubleColonParts.length > 2) return null;

  const parseSide = (side: string): Array<number> | null => {
    if (side === "") return [];
    const tokens = side.split(":");
    const out: Array<number> = [];
    for (let i = 0; i < tokens.length; i += 1) {
      const token = tokens[i]!;
      if (token.includes(".")) {
        if (i !== tokens.length - 1) return null;
        const ipv4 = parseIpv4Literal(token);
        if (!ipv4 || token.split(".").length !== 4) return null;
        out.push((ipv4[0] << 8) | ipv4[1], (ipv4[2] << 8) | ipv4[3]);
      } else {
        if (!/^[0-9a-fA-F]{1,4}$/.test(token)) return null;
        out.push(Number.parseInt(token, 16));
      }
    }
    return out;
  };

  if (doubleColonParts.length === 1) {
    const full = parseSide(doubleColonParts[0]!);
    return full && full.length === 8 ? full : null;
  }

  const left = parseSide(doubleColonParts[0]!);
  const right = parseSide(doubleColonParts[1]!);
  if (!left || !right) return null;
  const missing = 8 - (left.length + right.length);
  if (missing < 1) return null;
  return [...left, ...Array<number>(missing).fill(0), ...right];
}

function isPublicIpv4(bytes: readonly [number, number, number, number]): boolean {
  const [a, b, c] = bytes;
  if (a === 0) return false; // 0.0.0.0/8
  if (a === 10) return false; // 10.0.0.0/8
  if (a === 100 && b >= 64 && b <= 127) return false; // 100.64.0.0/10 (CGNAT)
  if (a === 127) return false; // 127.0.0.0/8 (loopback)
  if (a === 169 && b === 254) return false; // 169.254.0.0/16 (link-local & cloud metadata)
  if (a === 172 && b >= 16 && b <= 31) return false; // 172.16.0.0/12
  if (a === 192 && b === 0 && c === 0) return false; // 192.0.0.0/24
  if (a === 192 && b === 0 && c === 2) return false; // 192.0.2.0/24 (TEST-NET-1)
  if (a === 192 && b === 88 && c === 99) return false; // 192.88.99.0/24
  if (a === 192 && b === 168) return false; // 192.168.0.0/16
  if (a === 198 && (b === 18 || b === 19)) return false; // 198.18.0.0/15
  if (a === 198 && b === 51 && c === 100) return false; // 198.51.100.0/24 (TEST-NET-2)
  if (a === 203 && b === 0 && c === 113) return false; // 203.0.113.0/24 (TEST-NET-3)
  if (a >= 224) return false; // 224.0.0.0/4 multicast + 240.0.0.0/4 reserved/broadcast
  return true;
}

function isPublicIpv6(hextets: ReadonlyArray<number>): boolean {
  const [h0, h1, h2, h3, h4, h5, h6, h7] = hextets as [
    number,
    number,
    number,
    number,
    number,
    number,
    number,
    number,
  ];
  if (h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0) {
    return false; // Covers ::, ::1, and deprecated ::/96 IPv4-compatible addresses.
  }
  if (h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0xffff) {
    return isPublicIpv4([(h6 >>> 8) & 0xff, h6 & 0xff, (h7 >>> 8) & 0xff, h7 & 0xff]);
  }
  if (h0 === 0x0064 && h1 === 0xff9b) return false; // 64:ff9b::/96 & 64:ff9b:1::/48 NAT64
  if (h0 === 0x0100 && h1 === 0 && h2 === 0 && h3 === 0) return false; // 100::/64 discard
  if ((h0 & 0xfe00) === 0xfc00) return false; // fc00::/7 ULA
  if ((h0 & 0xffc0) === 0xfe80) return false; // fe80::/10 link-local
  if ((h0 & 0xffc0) === 0xfec0) return false; // fec0::/10 deprecated site-local
  if ((h0 & 0xff00) === 0xff00) return false; // ff00::/8 multicast
  if (h0 === 0x2001 && h1 === 0x0000) return false; // 2001::/32 Teredo
  if (h0 === 0x2001 && h1 === 0x0002 && h2 === 0) return false; // 2001:2::/48 benchmarking
  if (h0 === 0x2001 && h1 === 0x0db8) return false; // 2001:db8::/32 documentation
  if (h0 === 0x2002) return false; // 2002::/16 6to4
  return (h0 & 0xe000) === 0x2000; // Only Global Unicast 2000::/3
}

/** Returns true only for globally routable public IPv4/IPv6 addresses. */
export function isPublicIpAddress(ip: string): boolean {
  const v4 = parseIpv4Literal(ip);
  if (v4 !== null) return isPublicIpv4(v4);
  const v6 = parseIpv6Hextets(ip);
  if (v6 !== null) return isPublicIpv6(v6);
  return false;
}

function unbracketHost(hostname: string): string {
  const trimmed = hostname.replace(/\.+$/, "").toLowerCase();
  return trimmed.startsWith("[") && trimmed.endsWith("]") ? trimmed.slice(1, -1) : trimmed;
}

export function validateAvatarImageUrl(
  rawUrl: string,
  options?: { readonly allowPrivateNetwork?: boolean | undefined },
): URL {
  const trimmed = rawUrl.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw avatarError("invalid_request", "Avatar URL must be a valid http(s) URL.");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw avatarError("invalid_request", "Avatar URL must use http or https.");
  }
  if (parsed.username !== "" || parsed.password !== "") {
    throw avatarError("invalid_request", "Avatar URL must not contain credentials.");
  }
  const host = unbracketHost(parsed.hostname);
  if (host.length === 0) {
    throw avatarError("invalid_request", "Avatar URL must include a valid hostname.");
  }
  if (options?.allowPrivateNetwork !== true) {
    if (
      host === "localhost" ||
      host.endsWith(".localhost") ||
      host.endsWith(".local") ||
      host.endsWith(".internal")
    ) {
      throw avatarError("invalid_request", "Avatar URL must point to a public network host.");
    }
    const isIpLiteral =
      parsed.hostname.startsWith("[") ||
      NodeNet.isIP(host) !== 0 ||
      parseIpv4Literal(host) !== null;
    if (isIpLiteral && !isPublicIpAddress(host)) {
      throw avatarError("invalid_request", "Avatar URL must point to a public IP address.");
    }
  }
  return parsed;
}

async function defaultDnsLookup(hostname: string): Promise<ReadonlyArray<AvatarDnsAddress>> {
  const results = await NodeDnsPromises.lookup(hostname, { all: true, verbatim: true });
  return results.map((entry) => ({
    address: entry.address,
    family: entry.family === 6 ? 6 : 4,
  }));
}

async function resolveAndVetHost(
  url: URL,
  options: {
    readonly allowPrivateNetwork: boolean;
    readonly lookupImpl: AvatarDnsLookup;
  },
): Promise<{
  readonly hostname: string;
  readonly addresses: ReadonlyArray<AvatarDnsAddress>;
}> {
  const hostname = unbracketHost(url.hostname);
  const v4 = parseIpv4Literal(hostname);
  if (v4 !== null) {
    const normalized = v4.join(".");
    if (!options.allowPrivateNetwork && !isPublicIpv4(v4)) {
      throw avatarError("invalid_request", "Avatar URL must point to a public IP address.");
    }
    return { hostname, addresses: [{ address: normalized, family: 4 }] };
  }
  if (url.hostname.startsWith("[") || NodeNet.isIPv6(hostname)) {
    if (!options.allowPrivateNetwork && !isPublicIpAddress(hostname)) {
      throw avatarError("invalid_request", "Avatar URL must point to a public IP address.");
    }
    return { hostname, addresses: [{ address: hostname, family: 6 }] };
  }

  let resolved: ReadonlyArray<AvatarDnsAddress>;
  try {
    resolved = await options.lookupImpl(hostname);
  } catch (error) {
    throw avatarError(
      "orchestration_error",
      `Failed to resolve avatar host: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (resolved.length === 0) {
    throw avatarError("orchestration_error", "Avatar URL host did not resolve to any address.");
  }
  if (!options.allowPrivateNetwork) {
    for (const entry of resolved) {
      if (!isPublicIpAddress(entry.address)) {
        throw avatarError("invalid_request", "Avatar URL resolved to a non-public IP address.");
      }
    }
  }
  return { hostname, addresses: resolved };
}

interface HttpResponseLike {
  readonly ok: boolean;
  readonly status: number;
  readonly headers: { get(name: string): string | null };
  readonly body: ReadableStream<Uint8Array> | null;
  arrayBuffer(): Promise<ArrayBuffer>;
}

async function readResponseWithLimit(
  response: HttpResponseLike,
  maxBytes: number,
): Promise<Buffer> {
  if (!response.body) {
    const ab = await response.arrayBuffer();
    if (ab.byteLength > maxBytes) {
      throw avatarError("invalid_request", "Avatar image exceeds the 5 MB download limit.");
    }
    return Buffer.from(ab);
  }
  const reader = response.body.getReader();
  const chunks: Array<Buffer> = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value && value.byteLength > 0) {
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => undefined);
          throw avatarError("invalid_request", "Avatar image exceeds the 5 MB download limit.");
        }
        chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
      }
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total);
}

/**
 * Downloads an image from an http(s) URL with strict safety guards and shrinks it into the
 * compact `data:image/...;base64,...` payload stored on `BotAvatarSpec.image`.
 */
export async function downloadAndShrinkAvatarImage(
  rawUrl: string,
  options?: DownloadAvatarOptions,
): Promise<string> {
  const customFetch = options?.fetchImpl;
  const lookupImpl = options?.lookupImpl ?? defaultDnsLookup;
  const allowPrivateNetwork = options?.allowPrivateNetwork ?? false;
  const timeoutMs = options?.timeoutMs ?? AVATAR_DOWNLOAD_TIMEOUT_MS;
  const maxBytes = options?.maxBytes ?? AVATAR_DOWNLOAD_MAX_BYTES;
  const allowSips = options?.allowSips ?? true;
  const deadlineMs = Date.now() + timeoutMs;

  let currentUrl = validateAvatarImageUrl(rawUrl, { allowPrivateNetwork });
  const signal = AbortSignal.timeout(timeoutMs);
  let response: HttpResponseLike | null = null;

  try {
    for (let redirect = 0; redirect <= AVATAR_DOWNLOAD_MAX_REDIRECTS; redirect += 1) {
      const vetted = await resolveAndVetHost(currentUrl, {
        allowPrivateNetwork,
        lookupImpl,
      });

      if (customFetch) {
        response = await customFetch(currentUrl.href, {
          method: "GET",
          redirect: "manual",
          signal,
          headers: {
            accept: "image/png,image/jpeg,image/webp,image/gif,image/*;q=0.8",
          },
        });
      } else {
        // Pin the TCP/TLS connection to the exact vetted IP(s) resolved above to prevent DNS rebinding.
        const agent = new UndiciAgent({
          connect: {
            lookup(hostname, lookupOpts, callback) {
              const normalized = unbracketHost(hostname);
              if (normalized !== vetted.hostname) {
                callback(new Error("Unexpected hostname during pinned avatar lookup."), []);
                return;
              }
              const familyFiltered =
                lookupOpts.family === 4 || lookupOpts.family === 6
                  ? vetted.addresses.filter((entry) => entry.family === lookupOpts.family)
                  : vetted.addresses;
              const candidates = familyFiltered.length > 0 ? familyFiltered : vetted.addresses;
              if (!allowPrivateNetwork) {
                for (const entry of candidates) {
                  if (!isPublicIpAddress(entry.address)) {
                    callback(new Error("Disallowed non-public IP during avatar connect."), []);
                    return;
                  }
                }
              }
              if (lookupOpts.all) {
                callback(
                  null,
                  candidates.map((entry) => ({ address: entry.address, family: entry.family })),
                );
                return;
              }
              const first = candidates[0]!;
              callback(null, first.address, first.family);
            },
          },
        });
        try {
          response = (await undiciFetch(currentUrl.href, {
            method: "GET",
            redirect: "manual",
            signal,
            dispatcher: agent,
            headers: {
              accept: "image/png,image/jpeg,image/webp,image/gif,image/*;q=0.8",
            },
          })) as unknown as HttpResponseLike;
        } finally {
          await agent.close().catch(() => undefined);
        }
      }

      if (response.status >= 300 && response.status < 400) {
        await response.body?.cancel().catch(() => undefined);
        const location = response.headers.get("location");
        if (!location || redirect === AVATAR_DOWNLOAD_MAX_REDIRECTS) {
          throw avatarError(
            "invalid_request",
            "Too many redirects while downloading avatar image.",
          );
        }
        let nextUrl: URL;
        try {
          nextUrl = new URL(location, currentUrl);
        } catch {
          throw avatarError("invalid_request", "Avatar redirect URL is invalid.");
        }
        currentUrl = validateAvatarImageUrl(nextUrl.href, { allowPrivateNetwork });
        continue;
      }
      break;
    }
  } catch (error) {
    if (isAvatarImageError(error)) throw error;
    if (error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")) {
      throw avatarError("orchestration_error", "Downloading the avatar image timed out.");
    }
    throw avatarError(
      "orchestration_error",
      `Failed to download avatar image: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  if (!response) {
    throw avatarError("orchestration_error", "Failed to fetch avatar image.");
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    throw avatarError("invalid_request", `Avatar URL returned HTTP ${response.status}.`);
  }

  const contentType =
    response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  if (contentType === "image/svg+xml") {
    await response.body?.cancel().catch(() => undefined);
    throw avatarError(
      "invalid_request",
      "SVG avatars are not supported; provide a PNG, JPEG, WebP, or GIF image URL.",
    );
  }
  if (
    contentType !== "" &&
    !contentType.startsWith("image/") &&
    !GENERIC_MIME_TYPES.has(contentType)
  ) {
    await response.body?.cancel().catch(() => undefined);
    throw avatarError(
      "invalid_request",
      `Avatar URL did not return an image (content-type: ${contentType}).`,
    );
  }

  const contentLengthRaw = response.headers.get("content-length");
  if (contentLengthRaw !== null) {
    const contentLength = Number(contentLengthRaw);
    if (Number.isFinite(contentLength) && contentLength > maxBytes) {
      await response.body?.cancel().catch(() => undefined);
      throw avatarError("invalid_request", "Avatar image exceeds the 5 MB download limit.");
    }
  }

  let bytes: Buffer;
  try {
    bytes = await readResponseWithLimit(response, maxBytes);
  } catch (error) {
    if (isAvatarImageError(error)) throw error;
    if (error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")) {
      throw avatarError("orchestration_error", "Downloading the avatar image timed out.");
    }
    throw avatarError(
      "orchestration_error",
      `Failed to read avatar image: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  if (bytes.byteLength === 0) {
    throw avatarError("invalid_request", "Avatar URL returned an empty body.");
  }

  const detectedMime = imageMimeTypeFromBytes(bytes);
  if (!detectedMime) {
    throw avatarError(
      "invalid_request",
      "Downloaded file is not a valid PNG, JPEG, WebP, or GIF image.",
    );
  }

  // Enforce dimension and pixel caps from the header before any decompression or external process runs.
  readImageDimensionsFromHeader(bytes, detectedMime);

  if (
    allowSips &&
    (options?.platform === undefined || options.platform === "darwin") &&
    NodeFS.existsSync(SIPS_BIN)
  ) {
    return shrinkWithSips(bytes, detectedMime, deadlineMs);
  }

  if (detectedMime === "image/png") {
    return shrinkPngBytesInWorker(bytes, deadlineMs - Date.now());
  }

  throw avatarError(
    "invalid_request",
    "Only PNG avatar images can be processed on this platform; provide a PNG image URL or upload the picture in Bot Settings.",
  );
}
