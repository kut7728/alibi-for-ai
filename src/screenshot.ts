import { open } from "node:fs/promises";

export function imageViewport(data: Buffer): string | undefined {
  let width = 0;
  let height = 0;
  if (data.length >= 24 && data.subarray(0, 8).toString("hex") === "89504e470d0a1a0a" &&
      data.toString("ascii", 12, 16) === "IHDR") {
    width = data.readUInt32BE(16);
    height = data.readUInt32BE(20);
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
  return width && height ? `${width}x${height}` : undefined;
}

export async function screenshotViewport(path: string): Promise<string | undefined> {
  try {
    const file = await open(path, "r");
    try {
      // shortcut: inspect only the first 256 KiB, stream JPEG segments if capture metadata grows beyond that.
      const buffer = Buffer.alloc(256 * 1024);
      const { bytesRead } = await file.read(buffer);
      return imageViewport(buffer.subarray(0, bytesRead));
    } finally {
      await file.close();
    }
  } catch {
    // Dimension inference is optional.
    return;
  }
}
