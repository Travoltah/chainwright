/**
 * Visual checks (build plan 16.1, ADR 0056): reading and writing PNG images, comparing a screenshot with its baseline
 * and drawing the difference. Written here rather than taken from a package: it needs only 8-bit PNGs without
 * interlacing (what browsers write) and Node's zlib.
 */
import { deflateSync, inflateSync } from 'node:zlib';

/** An image as 8-bit RGBA pixels, row by row. */
export interface Image {
  width: number;
  height: number;
  data: Uint8Array;
}

const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (const b of bytes) c = (CRC_TABLE[(c ^ b) & 0xff] as number) ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** Thrown for a file that is not a PNG this module reads. */
export class PngError extends Error {}

const CHANNELS: Record<number, number> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

/** Reads an 8-bit PNG (grey, RGB, palette, grey with alpha or RGBA; not interlaced) as RGBA pixels. */
export function decodePng(png: Uint8Array): Image {
  const buf = Buffer.from(png.buffer, png.byteOffset, png.byteLength);
  if (buf.length < 8 || !buf.subarray(0, 8).equals(SIGNATURE)) throw new PngError('it is not a PNG image');
  let width = 0;
  let height = 0;
  let colorType = -1;
  let palette: Buffer | undefined;
  let alphas: Buffer | undefined;
  const idat: Buffer[] = [];
  for (let at = 8; at + 8 <= buf.length; ) {
    const length = buf.readUInt32BE(at);
    const type = buf.toString('latin1', at + 4, at + 8);
    const body = buf.subarray(at + 8, at + 8 + length);
    if (body.length !== length) throw new PngError('the PNG file is cut short');
    if (type === 'IHDR') {
      width = body.readUInt32BE(0);
      height = body.readUInt32BE(4);
      const depth = body[8];
      colorType = body[9] ?? -1;
      if (depth !== 8 || CHANNELS[colorType] === undefined) throw new PngError(`it is a PNG with ${depth}-bit colour type ${colorType}; only 8-bit images are read`);
      if (body[12] !== 0) throw new PngError('it is an interlaced PNG, which is not read');
    } else if (type === 'PLTE') palette = body;
    else if (type === 'tRNS') alphas = body;
    else if (type === 'IDAT') idat.push(body);
    else if (type === 'IEND') break;
    at += 12 + length;
  }
  if (!width || !height || idat.length === 0) throw new PngError('the PNG file has no image in it');
  const channels = CHANNELS[colorType] as number;
  const stride = width * channels;
  const raw = inflateSync(Buffer.concat(idat));
  if (raw.length < (stride + 1) * height) throw new PngError('the PNG file is cut short');
  const pixels = new Uint8Array(stride * height);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    const line = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    const out = y * stride;
    for (let x = 0; x < stride; x++) {
      const a = x >= channels ? (pixels[out + x - channels] as number) : 0;
      const b = y > 0 ? (pixels[out - stride + x] as number) : 0;
      const c = x >= channels && y > 0 ? (pixels[out - stride + x - channels] as number) : 0;
      const v = line[x] as number;
      let p: number;
      if (filter === 0) p = v;
      else if (filter === 1) p = v + a;
      else if (filter === 2) p = v + b;
      else if (filter === 3) p = v + ((a + b) >> 1);
      else if (filter === 4) {
        const pa = Math.abs(b - c);
        const pb = Math.abs(a - c);
        const pc = Math.abs(a + b - 2 * c);
        p = v + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c);
      } else throw new PngError(`the PNG file uses an unknown filter ${filter}`);
      pixels[out + x] = p & 0xff;
    }
  }
  const data = new Uint8Array(width * height * 4);
  for (let i = 0, j = 0; i < width * height; i++, j += channels) {
    const o = i * 4;
    if (colorType === 6) data.set(pixels.subarray(j, j + 4), o);
    else if (colorType === 2) {
      data.set(pixels.subarray(j, j + 3), o);
      data[o + 3] = 255;
    } else if (colorType === 0 || colorType === 4) {
      const g = pixels[j] as number;
      data[o] = data[o + 1] = data[o + 2] = g;
      data[o + 3] = colorType === 4 ? (pixels[j + 1] as number) : 255;
    } else {
      const index = pixels[j] as number;
      if (!palette || index * 3 + 2 >= palette.length) throw new PngError('the PNG file has a colour outside its palette');
      data[o] = palette[index * 3] as number;
      data[o + 1] = palette[index * 3 + 1] as number;
      data[o + 2] = palette[index * 3 + 2] as number;
      data[o + 3] = alphas && index < alphas.length ? (alphas[index] as number) : 255;
    }
  }
  return { width, height, data };
}

function chunk(type: string, body: Buffer): Buffer {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(body.length, 0);
  head.write(type, 4, 'latin1');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), body])), 0);
  return Buffer.concat([head, body, crc]);
}

/** Writes RGBA pixels as a PNG. */
export function encodePng(image: Image): Buffer {
  const { width, height, data } = image;
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 6;
  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) raw.set(data.subarray(y * stride, (y + 1) * stride), y * (stride + 1) + 1);
  return Buffer.concat([SIGNATURE, chunk('IHDR', header), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

/** How far apart two pixels' channels may be and still count as the same (out of 255): absorbs smoothing noise. */
export const PIXEL_THRESHOLD = 24;

export interface Comparison {
  /** True when the sizes match and at most `tolerance` of the pixels differ. */
  pass: boolean;
  /** Set when the images are not the same size. */
  sizes?: { expected: string; actual: string };
  differentPixels: number;
  /** The share of pixels that differ, from 0 to 1. */
  ratio: number;
  /** The baseline faded, with the pixels that differ in red. Only when something differs. */
  diff?: Image;
}

/** Compares a screenshot with its baseline. Pixels outside the smaller image count as different. */
export function compareImages(expected: Image, actual: Image, tolerance = 0): Comparison {
  const width = Math.max(expected.width, actual.width);
  const height = Math.max(expected.height, actual.height);
  const diff = new Uint8Array(width * height * 4);
  let different = 0;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const o = (y * width + x) * 4;
      const inE = x < expected.width && y < expected.height;
      const inA = x < actual.width && y < actual.height;
      let same = inE && inA;
      if (same) {
        const e = (y * expected.width + x) * 4;
        const a = (y * actual.width + x) * 4;
        for (let k = 0; k < 4 && same; k++) same = Math.abs((expected.data[e + k] as number) - (actual.data[a + k] as number)) <= PIXEL_THRESHOLD;
      }
      if (!same) {
        different++;
        diff[o] = 255;
        diff[o + 1] = 0;
        diff[o + 2] = 0;
        diff[o + 3] = 255;
        continue;
      }
      const e = (y * expected.width + x) * 4;
      const grey = 0.299 * (expected.data[e] as number) + 0.587 * (expected.data[e + 1] as number) + 0.114 * (expected.data[e + 2] as number);
      const faded = Math.round(255 - (255 - grey) * 0.15);
      diff[o] = diff[o + 1] = diff[o + 2] = faded;
      diff[o + 3] = 255;
    }
  }
  const sizeDiffers = expected.width !== actual.width || expected.height !== actual.height;
  const ratio = different / (width * height);
  return {
    pass: !sizeDiffers && ratio <= tolerance,
    ...(sizeDiffers ? { sizes: { expected: `${expected.width}×${expected.height}`, actual: `${actual.width}×${actual.height}` } } : {}),
    differentPixels: different,
    ratio,
    ...(different > 0 ? { diff: { width, height, data: diff } } : {}),
  };
}

/** A share as a percentage for messages: 0.0123 is "1.23%", tiny shares keep a significant digit. */
export function percent(ratio: number): string {
  const p = ratio * 100;
  if (p === 0) return '0%';
  return `${p >= 1 ? p.toFixed(2).replace(/\.?0+$/, '') : String(Number(p.toPrecision(2)))}%`;
}
