import assert from 'node:assert/strict';
import { deflateSync } from 'node:zlib';
import { describe, it } from 'node:test';
import { compareImages, decodePng, encodePng, percent, PngError, type Image } from './visual.js';

const solid = (width: number, height: number, rgba: [number, number, number, number]): Image => {
  const data = new Uint8Array(width * height * 4);
  for (let i = 0; i < width * height; i++) data.set(rgba, i * 4);
  return { width, height, data };
};

describe('PNG images', () => {
  it('reads back what it writes', () => {
    const image = solid(7, 5, [10, 200, 30, 255]);
    image.data.set([1, 2, 3, 4], 4 * 12);
    const back = decodePng(encodePng(image));
    assert.deepEqual({ ...back, data: [...back.data] }, { ...image, data: [...image.data] });
  });

  it('reads RGB images with every row filter', () => {
    // 3×5 RGB, one row per filter (None, Sub, Up, Average, Paeth), all decoding to the same grey ramp.
    const rows = [0, 1, 2, 3, 4];
    const width = 3;
    const pixel = (x: number, y: number) => [x * 40 + y, x * 40 + y, x * 40 + y];
    const raw: number[] = [];
    for (const y of rows) {
      const filter = y;
      raw.push(filter);
      for (let x = 0; x < width; x++) {
        for (let k = 0; k < 3; k++) {
          const v = pixel(x, y)[k] as number;
          const a = x > 0 ? (pixel(x - 1, y)[k] as number) : 0;
          const b = y > 0 ? (pixel(x, y - 1)[k] as number) : 0;
          const c = x > 0 && y > 0 ? (pixel(x - 1, y - 1)[k] as number) : 0;
          const pa = Math.abs(b - c), pb = Math.abs(a - c), pc = Math.abs(a + b - 2 * c);
          const pred = [0, a, b, (a + b) >> 1, pa <= pb && pa <= pc ? a : pb <= pc ? b : c][filter] as number;
          raw.push((v - pred + 256) & 0xff);
        }
      }
    }
    const png = encodePng(solid(1, 1, [0, 0, 0, 255]));
    // Swap in a hand-made header and data: colour type 2 (RGB).
    const chunks = (type: string, body: Buffer) => {
      const head = Buffer.alloc(8);
      head.writeUInt32BE(body.length);
      head.write(type, 4, 'latin1');
      return Buffer.concat([head, body, Buffer.alloc(4)]);
    };
    const ihdr = Buffer.from([0, 0, 0, width, 0, 0, 0, rows.length, 8, 2, 0, 0, 0]);
    const file = Buffer.concat([png.subarray(0, 8), chunks('IHDR', ihdr), chunks('IDAT', deflateSync(Buffer.from(raw))), chunks('IEND', Buffer.alloc(0))]);
    const image = decodePng(file);
    for (const y of rows) for (let x = 0; x < width; x++) assert.deepEqual([...image.data.subarray((y * width + x) * 4, (y * width + x) * 4 + 4)], [...pixel(x, y), 255]);
  });

  it('explains files it cannot read', () => {
    assert.throws(() => decodePng(Buffer.from('not a png')), (e: unknown) => e instanceof PngError && /not a PNG/.test(e.message));
  });
});

describe('Comparing screenshots', () => {
  it('passes the same image, and small smoothing differences', () => {
    const a = solid(20, 10, [200, 200, 200, 255]);
    const b = solid(20, 10, [210, 195, 200, 255]);
    assert.deepEqual(compareImages(a, a), { pass: true, differentPixels: 0, ratio: 0 });
    assert.equal(compareImages(a, b).pass, true);
  });

  it('fails a changed colour with a difference image, unless within the tolerance', () => {
    const a = solid(20, 10, [255, 255, 255, 255]);
    const b = solid(20, 10, [255, 255, 255, 255]);
    for (let x = 0; x < 4; x++) b.data.set([0, 0, 255, 255], x * 4);
    const r = compareImages(a, b);
    assert.equal(r.pass, false);
    assert.equal(r.differentPixels, 4);
    assert.equal(percent(r.ratio), '2%');
    assert.deepEqual([...(r.diff?.data.subarray(0, 4) ?? [])], [255, 0, 0, 255], 'changed pixels are red');
    assert.deepEqual([...(r.diff?.data.subarray(16, 20) ?? [])], [255, 255, 255, 255], 'the rest is the faded baseline');
    assert.equal(compareImages(a, b, 0.02).pass, true);
  });

  it('fails images of another size', () => {
    const r = compareImages(solid(10, 10, [0, 0, 0, 255]), solid(10, 12, [0, 0, 0, 255]), 1);
    assert.equal(r.pass, false);
    assert.deepEqual(r.sizes, { expected: '10×10', actual: '10×12' });
    assert.equal(r.differentPixels, 20);
  });

  it('writes shares as percentages', () => {
    assert.deepEqual([percent(0), percent(0.5), percent(0.0123), percent(0.00004)], ['0%', '50%', '1.23%', '0.004%']);
  });
});
