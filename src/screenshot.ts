import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { extname } from "node:path";

export type ImageFile = { bytes: Buffer; extension: ".png" | ".jpg" | ".jpeg" | ".webp" };
export type ImageDimensions = { width: number; height: number; dpr?: number };
export type ParsedViewport =
  | { kind: "dimensions"; width: number; height: number }
  | { kind: "width"; width: number };

const validDprs = [1, 1.25, 1.5, 2, 2.5, 2.625, 2.75, 3, 3.5, 4] as const;
const dimensionTolerance = 2;

export async function readEvidenceImage(path: string): Promise<ImageFile> {
  const extension = extname(path).toLowerCase();
  if (extension !== ".png" && extension !== ".jpg" && extension !== ".jpeg" && extension !== ".webp") {
    throw new Error("Evidence image must be a local PNG, JPEG, or WebP file.");
  }
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size > 32 * 1024 * 1024) throw new Error("Evidence image must be a regular file up to 32 MiB.");
    const bytes = Buffer.alloc(info.size);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    const stored = await file.stat();
    const png = bytes.subarray(0, 8).toString("hex") === "89504e470d0a1a0a" && bytes.subarray(-8, -4).toString("ascii") === "IEND";
    const jpeg = bytes[0] === 0xff && bytes[1] === 0xd8 && bytes.at(-2) === 0xff && bytes.at(-1) === 0xd9;
    const webp = bytes.length >= 12 && bytes.toString("ascii", 0, 4) === "RIFF" &&
      bytes.toString("ascii", 8, 12) === "WEBP" && bytes.readUInt32LE(4) + 8 === bytes.length;
    const expectedType = extension === ".png" ? png : extension === ".webp" ? webp : jpeg;
    if (offset !== info.size || info.size !== stored.size || info.mtimeMs !== stored.mtimeMs ||
        !expectedType || !imageViewport(bytes)) throw new Error("Evidence image is invalid or does not match its file extension.");
    return { bytes, extension };
  } finally {
    await file.close();
  }
}

function pngPhysDpr(data: Buffer): number | undefined {
  let offset = 8;
  while (offset + 12 <= data.length) {
    const length = data.readUInt32BE(offset);
    const type = data.toString("ascii", offset + 4, offset + 8);
    const start = offset + 8;
    if (start + length + 4 > data.length) break;
    if (type === "pHYs" && length === 9) {
      const ppuX = data.readUInt32BE(start);
      const ppuY = data.readUInt32BE(start + 4);
      const unit = data[start + 8];
      if (unit === 1 && ppuX > 0 && ppuY > 0 && Math.abs(ppuX - ppuY) / Math.max(ppuX, ppuY) <= 0.02) {
        const dpi = ppuX * 0.0254;
        if (Math.abs(dpi - 108) <= 2) return 1.5;
        if (Math.abs(dpi - 144) <= 2 || Math.abs(dpi - 192) <= 2) return 2;
        if (Math.abs(dpi - 216) <= 2 || Math.abs(dpi - 288) <= 2) return 3;
        if (Math.abs(dpi - 384) <= 2) return 4;
      }
      return undefined;
    }
    if (type === "IDAT" || type === "IEND") break;
    offset = start + length + 4;
  }
}

export function imageDimensions(data: Buffer): ImageDimensions | undefined {
  let width = 0;
  let height = 0;
  let dpr: number | undefined;
  if (data.length >= 24 && data.subarray(0, 8).toString("hex") === "89504e470d0a1a0a" &&
      data.toString("ascii", 12, 16) === "IHDR") {
    width = data.readUInt32BE(16);
    height = data.readUInt32BE(20);
    dpr = pngPhysDpr(data);
  } else if (data.length >= 30 && data.toString("ascii", 0, 4) === "RIFF" &&
             data.toString("ascii", 8, 12) === "WEBP") {
    const chunk = data.toString("ascii", 12, 16);
    if (chunk === "VP8X") {
      width = data.readUIntLE(24, 3) + 1;
      height = data.readUIntLE(27, 3) + 1;
    } else if (chunk === "VP8L" && data[20] === 0x2f) {
      const packed = data.readUInt32LE(21);
      width = (packed & 0x3fff) + 1;
      height = ((packed >>> 14) & 0x3fff) + 1;
    } else if (chunk === "VP8 " && data.subarray(23, 26).toString("hex") === "9d012a") {
      width = data.readUInt16LE(26) & 0x3fff;
      height = data.readUInt16LE(28) & 0x3fff;
    }
  } else if (data[0] === 0xff && data[1] === 0xd8) {
    for (let offset = 2; offset + 3 < data.length && data[offset] === 0xff;) {
      while (data[offset] === 0xff) offset++;
      const marker = data[offset++];
      if (marker === 0xda || marker === 0xd9 || offset + 2 > data.length) break;
      const length = data.readUInt16BE(offset);
      if (length < 2 || offset + length > data.length) break;
      if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker) && length >= 8) {
        height = data.readUInt16BE(offset + 3);
        width = data.readUInt16BE(offset + 5);
        break;
      }
      offset += length;
    }
  }
  return width && height ? { width, height, ...(dpr ? { dpr } : {}) } : undefined;
}

export function imageViewport(data: Buffer): string | undefined {
  const dimensions = imageDimensions(data);
  return dimensions ? `${dimensions.width}x${dimensions.height}` : undefined;
}

export async function screenshotDimensions(path: string): Promise<ImageDimensions | undefined> {
  try {
    const file = await open(path, "r");
    try {
      // shortcut: inspect only the first 256 KiB, stream JPEG segments if capture metadata grows beyond that.
      const buffer = Buffer.alloc(256 * 1024);
      const { bytesRead } = await file.read(buffer);
      return imageDimensions(buffer.subarray(0, bytesRead));
    } finally {
      await file.close();
    }
  } catch {
    // Dimension inference is optional.
    return;
  }
}

export async function screenshotViewport(path: string): Promise<string | undefined> {
  const dimensions = await screenshotDimensions(path);
  return dimensions ? `${dimensions.width}x${dimensions.height}` : undefined;
}

export function parseViewportSpec(viewport: string): ParsedViewport | undefined {
  const trimmed = viewport.trim();
  const dimensions = /^(\d+)\s*[x×]\s*(\d+)$/i.exec(trimmed);
  if (dimensions) {
    const width = Number(dimensions[1]);
    const height = Number(dimensions[2]);
    if (Number.isSafeInteger(width) && width > 0 && Number.isSafeInteger(height) && height > 0) {
      return { kind: "dimensions", width, height };
    }
    return undefined;
  }
  const pixelWidth = /^(\d+)\s*px$/i.exec(trimmed);
  if (pixelWidth) {
    const width = Number(pixelWidth[1]);
    if (Number.isSafeInteger(width) && width > 0) return { kind: "width", width };
  }
  return undefined;
}

function matchesScale(actual: ImageDimensions, spec: ParsedViewport, scale: number): boolean {
  if (Math.abs(actual.width - spec.width * scale) > dimensionTolerance) return false;
  if (spec.kind === "dimensions" && actual.height < spec.height * scale - dimensionTolerance) return false;
  return true;
}

function matchingViewportScales(actual: ImageDimensions, spec: ParsedViewport, dpr?: number): number[] {
  const effectiveDpr = dpr ?? actual.dpr;
  const scales: readonly number[] = effectiveDpr !== undefined ? [effectiveDpr] : validDprs;
  return scales.filter((scale) => matchesScale(actual, spec, scale));
}

export function matchesViewportDimensions(actual: ImageDimensions, viewport: string, dpr?: number): boolean {
  const spec = parseViewportSpec(viewport);
  if (!spec) return true;
  return matchingViewportScales(actual, spec, dpr).length > 0;
}

function logicalDimensionsMatch(a: ImageDimensions, scaleA: number, b: ImageDimensions, scaleB: number): boolean {
  return Math.abs(a.width / scaleA - b.width / scaleB) <= dimensionTolerance &&
    Math.abs(a.height / scaleA - b.height / scaleB) <= dimensionTolerance;
}

export function dimensionsMatch(a: ImageDimensions, b: ImageDimensions, viewport?: string, dpr?: number): boolean {
  const effectiveA = dpr ?? a.dpr;
  const effectiveB = dpr ?? b.dpr;
  if (effectiveA !== undefined && effectiveB !== undefined) {
    return logicalDimensionsMatch(a, effectiveA, b, effectiveB);
  }
  const spec = viewport !== undefined ? parseViewportSpec(viewport) : undefined;
  if (spec) {
    const scalesA = matchingViewportScales(a, spec, dpr);
    const scalesB = matchingViewportScales(b, spec, dpr);
    if (scalesA.length > 0 && scalesB.length > 0) {
      return scalesA.some((scaleA) => scalesB.some((scaleB) => logicalDimensionsMatch(a, scaleA, b, scaleB)));
    }
    if (scalesA.length === 0 && scalesB.length === 0 && effectiveA === undefined && effectiveB === undefined) {
      return logicalDimensionsMatch(a, 1, b, 1);
    }
    return false;
  }
  if (effectiveA !== undefined) {
    return validDprs.some((scaleB) => logicalDimensionsMatch(a, effectiveA, b, scaleB));
  }
  if (effectiveB !== undefined) {
    return validDprs.some((scaleA) => logicalDimensionsMatch(a, scaleA, b, effectiveB));
  }
  const [smaller, larger] = a.width <= b.width ? [a, b] : [b, a];
  return validDprs.some((scale) =>
    Math.abs(larger.width - smaller.width * scale) <= dimensionTolerance &&
    Math.abs(larger.height - smaller.height * scale) <= dimensionTolerance);
}

export function logicalViewport(actual: ImageDimensions, dpr?: number): { viewport: string; scaled: boolean } {
  const scale = dpr ?? actual.dpr;
  if (scale && scale !== 1) {
    const width = Math.max(1, Math.round(actual.width / scale));
    const height = Math.max(1, Math.round(actual.height / scale));
    return { viewport: `${width}x${height}`, scaled: true };
  }
  return { viewport: `${actual.width}x${actual.height}`, scaled: false };
}
