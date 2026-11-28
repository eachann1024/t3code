// @effect-diagnostics nodeBuiltinImport:off - Tests generate fixture PNG bytes via node:zlib and spin up local HTTP servers.
import * as NodeHttp from "node:http";
import * as NodeZlib from "node:zlib";
import { describe, expect, it } from "@effect/vitest";

import {
  AVATAR_DATA_URL_MAX_LENGTH,
  AVATAR_IMAGE_SIZE,
  AVATAR_MAX_PIXEL_DIMENSION,
  AvatarImageError,
  downloadAndShrinkAvatarImage,
  isPublicIpAddress,
  readImageDimensionsFromHeader,
  shrinkPngBytesPureJs,
  validateAvatarImageUrl,
} from "./BotAvatarImage.ts";

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (const b of bytes) {
    c ^= b;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makeChunk(type: string, data: Uint8Array): Buffer {
  const out = Buffer.allocUnsafe(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, "ascii");
  Buffer.from(data.buffer, data.byteOffset, data.byteLength).copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
  return out;
}

function makeTestRgbaPng(width: number, height: number): Buffer {
  const ihdr = Buffer.allocUnsafe(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const stride = width * 4;
  const raw = Buffer.allocUnsafe(height * (1 + stride));
  const cx = (width - 1) / 2;
  const cy = (height - 1) / 2;
  const radius = Math.min(width, height) * 0.45;
  for (let y = 0; y < height; y += 1) {
    const row = y * (1 + stride);
    raw[row] = 0;
    for (let x = 0; x < width; x += 1) {
      const dist = Math.hypot(x - cx, y - cy);
      const px = row + 1 + x * 4;
      raw[px] = Math.round((x * 255) / Math.max(1, width - 1));
      raw[px + 1] = Math.round((y * 255) / Math.max(1, height - 1));
      raw[px + 2] = 220;
      raw[px + 3] = dist <= radius ? 255 : 0;
    }
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    makeChunk("IHDR", ihdr),
    makeChunk("IDAT", NodeZlib.deflateSync(raw)),
    makeChunk("IEND", Buffer.alloc(0)),
  ]);
}

function makePngHeaderOnly(
  width: number,
  height: number,
  idatPayload = Buffer.from([0x78, 0x9c, 0x03, 0x00, 0x00, 0x00, 0x00, 0x01]),
): Buffer {
  const ihdr = Buffer.allocUnsafe(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    makeChunk("IHDR", ihdr),
    makeChunk("IDAT", idatPayload),
    makeChunk("IEND", Buffer.alloc(0)),
  ]);
}

function makeMinimalJpeg(width: number, height: number): Buffer {
  // SOI + SOF0(17 bytes) + EOI
  const buf = Buffer.allocUnsafe(2 + 2 + 17 + 2);
  let pos = 0;
  buf[pos++] = 0xff;
  buf[pos++] = 0xd8;
  buf[pos++] = 0xff;
  buf[pos++] = 0xc0; // SOF0
  buf.writeUInt16BE(17, pos);
  pos += 2;
  buf[pos++] = 8; // precision
  buf.writeUInt16BE(height, pos);
  pos += 2;
  buf.writeUInt16BE(width, pos);
  pos += 2;
  buf[pos++] = 3; // components
  for (let i = 1; i <= 3; i += 1) {
    buf[pos++] = i;
    buf[pos++] = 0x11;
    buf[pos++] = 0;
  }
  buf[pos++] = 0xff;
  buf[pos++] = 0xd9;
  return buf;
}

function makeMinimalGif(width: number, height: number): Buffer {
  const buf = Buffer.alloc(14);
  buf.write("GIF89a", 0, "ascii");
  buf.writeUInt16LE(width, 6);
  buf.writeUInt16LE(height, 8);
  buf[13] = 0x3b;
  return buf;
}

function makeMinimalWebpVp8x(width: number, height: number): Buffer {
  const buf = Buffer.alloc(30);
  buf.write("RIFF", 0, "ascii");
  buf.writeUInt32LE(22, 4);
  buf.write("WEBP", 8, "ascii");
  buf.write("VP8X", 12, "ascii");
  buf.writeUInt32LE(10, 16);
  const wMinus1 = width - 1;
  const hMinus1 = height - 1;
  buf[24] = wMinus1 & 0xff;
  buf[25] = (wMinus1 >> 8) & 0xff;
  buf[26] = (wMinus1 >> 16) & 0xff;
  buf[27] = hMinus1 & 0xff;
  buf[28] = (hMinus1 >> 8) & 0xff;
  buf[29] = (hMinus1 >> 16) & 0xff;
  return buf;
}

function readPngDimensions(dataUrl: string): { width: number; height: number; colorType: number } {
  const base64 = dataUrl.replace(/^data:image\/png;base64,/, "");
  const buf = Buffer.from(base64, "base64");
  expect(buf.subarray(0, 8)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  return {
    width: buf.readUInt32BE(16),
    height: buf.readUInt32BE(20),
    colorType: buf[25]!,
  };
}

const publicLookup = async () => [{ address: "93.184.216.34", family: 4 as const }];

describe("BotAvatarImage", () => {
  it("accepts public http(s) URLs and rejects unsafe schemes, credentials, and non-public hosts/IPs", () => {
    expect(validateAvatarImageUrl("https://avatar.example.com/a.png").protocol).toBe("https:");
    expect(validateAvatarImageUrl("https://93.184.216.34/a.png").hostname).toBe("93.184.216.34");
    expect(
      validateAvatarImageUrl("http://localhost:3000/icon.png", { allowPrivateNetwork: true })
        .protocol,
    ).toBe("http:");

    for (const badUrl of [
      "file:///etc/passwd",
      "ftp://example.com/a.png",
      "data:image/png;base64,AAAA",
      "https://user:pass@example.com/a.png",
      "http://localhost:3000/icon.png",
      "http://sub.localhost/icon.png",
      "http://metadata.google.internal/computeMetadata/v1/",
      "http://printer.local/icon.png",
      "http://127.0.0.1/icon.png",
      "http://127.1/icon.png",
      "http://0177.0.0.1/icon.png",
      "http://0x7f000001/icon.png",
      "http://2130706433/icon.png",
      "http://0.0.0.0/icon.png",
      "http://10.0.0.1/icon.png",
      "http://172.16.5.4/icon.png",
      "http://192.168.1.10/icon.png",
      "http://100.64.0.1/icon.png",
      "http://169.254.169.254/latest/meta-data/",
      "http://224.0.0.1/icon.png",
      "http://[::1]/icon.png",
      "http://[::]/icon.png",
      "http://[fc00::1]/icon.png",
      "http://[fd12:3456::1]/icon.png",
      "http://[fe80::1]/icon.png",
      "http://[ff02::1]/icon.png",
      "http://[::ffff:127.0.0.1]/icon.png",
      "http://[::ffff:169.254.169.254]/icon.png",
      "http://[::ffff:7f00:1]/icon.png",
    ]) {
      expect(() => validateAvatarImageUrl(badUrl), badUrl).toThrow(AvatarImageError);
    }

    expect(isPublicIpAddress("93.184.216.34")).toBe(true);
    expect(isPublicIpAddress("2606:4700:4700::1111")).toBe(true);
    expect(isPublicIpAddress("100.64.0.1")).toBe(false);
    expect(isPublicIpAddress("169.254.169.254")).toBe(false);
    expect(isPublicIpAddress("0177.0.0.1")).toBe(false);
    expect(isPublicIpAddress("0x7f000001")).toBe(false);
    expect(isPublicIpAddress("2130706433")).toBe(false);
    expect(isPublicIpAddress("127.1")).toBe(false);
    expect(isPublicIpAddress("::1")).toBe(false);
    expect(isPublicIpAddress("fc00::1")).toBe(false);
    expect(isPublicIpAddress("fe80::1")).toBe(false);
    expect(isPublicIpAddress("::ffff:127.0.0.1")).toBe(false);
    expect(isPublicIpAddress("::ffff:10.0.0.1")).toBe(false);
  });

  it("blocks DNS resolution and redirects to private/link-local/CGNAT addresses before requesting bytes", async () => {
    for (const resolvedIp of [
      "127.0.0.1",
      "10.0.0.5",
      "169.254.169.254",
      "100.64.1.2",
      "::1",
      "fe80::1",
      "::ffff:127.0.0.1",
    ]) {
      let fetchCalled = false;
      await expect(
        downloadAndShrinkAvatarImage("https://rebind.example.com/owl.png", {
          lookupImpl: async () => [
            { address: resolvedIp, family: resolvedIp.includes(":") ? 6 : 4 },
          ],
          fetchImpl: async () => {
            fetchCalled = true;
            return new Response(makeTestRgbaPng(64, 64), { status: 200 });
          },
        }),
      ).rejects.toMatchObject({ code: "invalid_request" });
      expect(fetchCalled).toBe(false);
    }

    // Redirect hop targeting a domain that resolves to metadata IP must be blocked before fetching hop 2.
    let hop2Called = false;
    await expect(
      downloadAndShrinkAvatarImage("https://public.example.com/redirect", {
        lookupImpl: async (hostname) =>
          hostname === "public.example.com"
            ? [{ address: "93.184.216.34", family: 4 }]
            : [{ address: "169.254.169.254", family: 4 }],
        fetchImpl: async (input) => {
          const url = String(input);
          if (url.startsWith("https://public.example.com/")) {
            return new Response(null, {
              status: 302,
              headers: { location: "http://internal-hop.example.com/secret.png" },
            });
          }
          hop2Called = true;
          return new Response(makeTestRgbaPng(64, 64), { status: 200 });
        },
      }),
    ).rejects.toMatchObject({ code: "invalid_request" });
    expect(hop2Called).toBe(false);
  });

  it("pins live network connections to the vetted IP and blocks disallowed resolutions before connecting", async () => {
    const png = makeTestRgbaPng(160, 120);
    let requestsSeen = 0;
    const server = NodeHttp.createServer((_req, res) => {
      requestsSeen += 1;
      res.writeHead(200, { "content-type": "image/png" });
      res.end(png);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    if (!addr || typeof addr === "string") {
      server.close();
      throw new Error("Expected numeric port");
    }
    try {
      await expect(
        downloadAndShrinkAvatarImage(`http://rebind.example.com:${addr.port}/owl.png`, {
          lookupImpl: async () => [{ address: "127.0.0.1", family: 4 }],
        }),
      ).rejects.toMatchObject({ code: "invalid_request" });
      expect(requestsSeen).toBe(0);

      // When allowPrivateNetwork is explicitly enabled (test server), the connection pins directly to the lookup IP.
      const dataUrl = await downloadAndShrinkAvatarImage(
        `http://pinned.example.com:${addr.port}/owl.png`,
        {
          allowPrivateNetwork: true,
          lookupImpl: async () => [{ address: "127.0.0.1", family: 4 }],
        },
      );
      expect(requestsSeen).toBe(1);
      expect(readPngDimensions(dataUrl).width).toBe(AVATAR_IMAGE_SIZE);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("shrinks rectangular alpha PNGs to 128x128 preserving RGBA in both sips and worker pure-JS modes", async () => {
    const png = makeTestRgbaPng(320, 200);
    const pureJsDataUrl = shrinkPngBytesPureJs(png);
    expect(pureJsDataUrl.length).toBeLessThanOrEqual(AVATAR_DATA_URL_MAX_LENGTH);
    expect(readPngDimensions(pureJsDataUrl)).toEqual({
      width: AVATAR_IMAGE_SIZE,
      height: AVATAR_IMAGE_SIZE,
      colorType: 6,
    });

    const fetched = await downloadAndShrinkAvatarImage("https://avatar.example.com/owl.png", {
      lookupImpl: publicLookup,
      fetchImpl: async () =>
        new Response(png, {
          status: 200,
          headers: { "content-type": "image/png" },
        }),
    });
    expect(fetched.startsWith("data:image/png;base64,")).toBe(true);
    expect(fetched.length).toBeLessThanOrEqual(AVATAR_DATA_URL_MAX_LENGTH);
    expect(readPngDimensions(fetched).width).toBe(AVATAR_IMAGE_SIZE);
    expect(readPngDimensions(fetched).height).toBe(AVATAR_IMAGE_SIZE);

    const fetchedPureJs = await downloadAndShrinkAvatarImage("https://avatar.example.com/owl.png", {
      allowSips: false,
      lookupImpl: publicLookup,
      fetchImpl: async () =>
        new Response(png, {
          status: 200,
          headers: { "content-type": "image/png" },
        }),
    });
    expect(readPngDimensions(fetchedPureJs)).toEqual({
      width: AVATAR_IMAGE_SIZE,
      height: AVATAR_IMAGE_SIZE,
      colorType: 6,
    });
  });

  it("rejects oversized dimensions and decompression bombs before decoding or invoking sips", async () => {
    const oversizedPng = makePngHeaderOnly(AVATAR_MAX_PIXEL_DIMENSION + 1, 100);
    expect(() => readImageDimensionsFromHeader(oversizedPng, "image/png")).toThrow(
      AvatarImageError,
    );
    expect(() => shrinkPngBytesPureJs(oversizedPng)).toThrow(AvatarImageError);

    for (const allowSips of [true, false]) {
      await expect(
        downloadAndShrinkAvatarImage("https://avatar.example.com/bomb.png", {
          allowSips,
          lookupImpl: publicLookup,
          fetchImpl: async () =>
            new Response(oversizedPng, {
              status: 200,
              headers: { "content-type": "image/png" },
            }),
        }),
      ).rejects.toMatchObject({ code: "invalid_request" });
    }

    const oversizedJpeg = makeMinimalJpeg(5000, 5000);
    const oversizedGif = makeMinimalGif(5000, 5000);
    const oversizedWebp = makeMinimalWebpVp8x(5000, 5000);
    expect(() => readImageDimensionsFromHeader(oversizedJpeg, "image/jpeg")).toThrow(
      AvatarImageError,
    );
    expect(() => readImageDimensionsFromHeader(oversizedGif, "image/gif")).toThrow(
      AvatarImageError,
    );
    expect(() => readImageDimensionsFromHeader(oversizedWebp, "image/webp")).toThrow(
      AvatarImageError,
    );

    await expect(
      downloadAndShrinkAvatarImage("https://avatar.example.com/huge.jpg", {
        lookupImpl: publicLookup,
        fetchImpl: async () =>
          new Response(oversizedJpeg, {
            status: 200,
            headers: { "content-type": "image/jpeg" },
          }),
      }),
    ).rejects.toMatchObject({ code: "invalid_request" });

    // PNG decompression bomb: 10x10 header (410 bytes expected) carrying 50 KB of inflated zeros.
    const bombIdat = NodeZlib.deflateSync(Buffer.alloc(50_000, 0));
    const pngBomb = makePngHeaderOnly(10, 10, bombIdat);
    expect(() => shrinkPngBytesPureJs(pngBomb)).toThrow(AvatarImageError);
    await expect(
      downloadAndShrinkAvatarImage("https://avatar.example.com/zipbomb.png", {
        allowSips: false,
        lookupImpl: publicLookup,
        fetchImpl: async () =>
          new Response(pngBomb, {
            status: 200,
            headers: { "content-type": "image/png" },
          }),
      }),
    ).rejects.toMatchObject({ code: "invalid_request" });
  });

  it("refuses non-PNG images on platforms without sips rather than storing raw uncropped bytes", async () => {
    const smallJpeg = makeMinimalJpeg(64, 64);
    const smallGif = makeMinimalGif(64, 64);
    const smallWebp = makeMinimalWebpVp8x(64, 64);

    for (const [mime, body] of [
      ["image/jpeg", smallJpeg],
      ["image/gif", smallGif],
      ["image/webp", smallWebp],
    ] as const) {
      await expect(
        downloadAndShrinkAvatarImage("https://avatar.example.com/avatar", {
          allowSips: false,
          platform: "linux",
          lookupImpl: publicLookup,
          fetchImpl: async () =>
            new Response(body, {
              status: 200,
              headers: { "content-type": mime },
            }),
        }),
      ).rejects.toMatchObject({ code: "invalid_request" });
    }
  });

  it("rejects non-image content-types, SVGs, and disguised bodies", async () => {
    await expect(
      downloadAndShrinkAvatarImage("https://example.com/not-image", {
        lookupImpl: publicLookup,
        fetchImpl: async () =>
          new Response("<html>not an image</html>", {
            status: 200,
            headers: { "content-type": "text/html" },
          }),
      }),
    ).rejects.toMatchObject({ code: "invalid_request" });

    await expect(
      downloadAndShrinkAvatarImage("https://example.com/icon.svg", {
        lookupImpl: publicLookup,
        fetchImpl: async () =>
          new Response("<svg></svg>", {
            status: 200,
            headers: { "content-type": "image/svg+xml" },
          }),
      }),
    ).rejects.toMatchObject({ code: "invalid_request" });

    await expect(
      downloadAndShrinkAvatarImage("https://example.com/spoof.png", {
        lookupImpl: publicLookup,
        fetchImpl: async () =>
          new Response("actually plain text", {
            status: 200,
            headers: { "content-type": "image/png" },
          }),
      }),
    ).rejects.toMatchObject({ code: "invalid_request" });
  });

  it("enforces redirect safety, download byte limit, and timeout", async () => {
    await expect(
      downloadAndShrinkAvatarImage("https://example.com/redirect", {
        lookupImpl: publicLookup,
        fetchImpl: async () =>
          new Response(null, {
            status: 302,
            headers: { location: "file:///etc/passwd" },
          }),
      }),
    ).rejects.toMatchObject({ code: "invalid_request" });

    const oversizedChunk = Buffer.alloc(1024, 0x89);
    await expect(
      downloadAndShrinkAvatarImage("https://example.com/huge.png", {
        maxBytes: 512,
        lookupImpl: publicLookup,
        fetchImpl: async () =>
          new Response(oversizedChunk, {
            status: 200,
            headers: { "content-type": "image/png" },
          }),
      }),
    ).rejects.toMatchObject({ code: "invalid_request" });

    await expect(
      downloadAndShrinkAvatarImage("https://example.com/hang.png", {
        timeoutMs: 30,
        lookupImpl: publicLookup,
        fetchImpl: (_input, init) =>
          new Promise((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => {
              reject(
                Object.assign(new Error("The operation was aborted"), { name: "TimeoutError" }),
              );
            });
          }),
      }),
    ).rejects.toMatchObject({ code: "orchestration_error" });
  });
});
