import { createHash } from "node:crypto";
import { IMAGE_LIMITS, type ImageUpload, type UserImage } from "../agent/images.ts";

export interface DecodedImage {
  readonly image: UserImage;
  readonly data: Buffer;
  readonly sha256: string;
}

export class ImageInputError extends Error {
  constructor(readonly code: "INVALID_IMAGE" | "IMAGE_TOO_LARGE" | "TOO_MANY_IMAGES") {
    super(code);
  }
}

/** No remote URLs or SVG/HTML. Inspect raster headers before storing or serving. */
export function decodeImageUploads(value: unknown): DecodedImage[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new ImageInputError("INVALID_IMAGE");
  if (value.length > IMAGE_LIMITS.perMessage) throw new ImageInputError("TOO_MANY_IMAGES");
  const ids = new Set<string>();
  return value.map((item: unknown) => {
    if (!item || typeof item !== "object" || Array.isArray(item))
      throw new ImageInputError("INVALID_IMAGE");
    const x = item as ImageUpload;
    if (
      Object.keys(x).some((k) => !["id", "name", "dataUrl"].includes(k)) ||
      typeof x.id !== "string" ||
      !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(x.id) ||
      ids.has(x.id) ||
      typeof x.name !== "string" ||
      !x.name.trim() ||
      x.name.length > 120 ||
      /[\p{Cc}/\\]/u.test(x.name) ||
      typeof x.dataUrl !== "string"
    )
      throw new ImageInputError("INVALID_IMAGE");
    ids.add(x.id);
    if (x.dataUrl.length > Math.ceil(IMAGE_LIMITS.bytes / 3) * 4 + 32)
      throw new ImageInputError("IMAGE_TOO_LARGE");
    const match = /^data:(image\/(?:jpeg|png));base64,([A-Za-z0-9+/]+={0,2})$/u.exec(x.dataUrl);
    if (!match) throw new ImageInputError("INVALID_IMAGE");
    const data = Buffer.from(match[2]!, "base64");
    if (data.toString("base64") !== match[2]) throw new ImageInputError("INVALID_IMAGE");
    if (data.length > IMAGE_LIMITS.bytes) throw new ImageInputError("IMAGE_TOO_LARGE");
    const mimeType = match[1] as UserImage["mimeType"];
    const [width, height] = dimensions(data, mimeType);
    if (!width || !height) throw new ImageInputError("INVALID_IMAGE");
    if (
      width > IMAGE_LIMITS.dimension ||
      height > IMAGE_LIMITS.dimension ||
      width * height > IMAGE_LIMITS.pixels
    )
      throw new ImageInputError("IMAGE_TOO_LARGE");
    return {
      image: { id: x.id, name: x.name, mimeType },
      data,
      sha256: createHash("sha256").update(data).digest("hex"),
    };
  });
}

function dimensions(data: Buffer, mimeType: UserImage["mimeType"]): [number, number] {
  if (mimeType === "image/png") {
    if (
      data.length < 45 ||
      data.subarray(0, 8).toString("hex") !== "89504e470d0a1a0a" ||
      data.readUInt32BE(8) !== 13 ||
      data.toString("ascii", 12, 16) !== "IHDR" ||
      data.subarray(-12).toString("hex") !== "0000000049454e44ae426082"
    )
      throw new ImageInputError("INVALID_IMAGE");
    return [data.readUInt32BE(16), data.readUInt32BE(20)];
  }
  if (
    data.length < 12 ||
    data.readUInt16BE(0) !== 0xffd8 ||
    data.readUInt16BE(data.length - 2) !== 0xffd9
  )
    throw new ImageInputError("INVALID_IMAGE");
  let offset = 2;
  while (offset + 4 <= data.length) {
    if (data[offset] !== 0xff) break;
    while (data[offset] === 0xff) offset++;
    const marker = data[offset++]!;
    if (marker === 0xda || marker === 0xd9) break;
    if (offset + 2 > data.length) break;
    const length = data.readUInt16BE(offset);
    if (length < 2 || offset + length > data.length) break;
    if ([0xc0, 0xc1, 0xc2].includes(marker) && length >= 8)
      return [data.readUInt16BE(offset + 5), data.readUInt16BE(offset + 3)];
    offset += length;
  }
  throw new ImageInputError("INVALID_IMAGE");
}
