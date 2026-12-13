import { constants as bufferLimits } from 'node:buffer';
import { readFile } from 'node:fs/promises';
import { bindNativeMethod } from '../native-object';
import { type RuntimeValue } from '../types';
import {
  choice, constants, drawObject, integer, options, readRect, rgbaBytes, sourceOver, string,
  type Rect, type Rgba,
} from './values';

export type Sharp = typeof import('sharp');

export interface Bitmap {
  width: number;
  height: number;
  data: Buffer;
}

interface Image extends Bitmap {
  embedded?: Promise<string>;
}

const images = new WeakMap<object, Image>();
const surfaces = new WeakMap<object, Bitmap>();
const pngSignature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const { FILTER_NEAREST, FILTER_BILINEAR, SOURCE_OVER, REPLACE, TRANSPARENT } = constants;

export function dimensions(w: RuntimeValue, h: RuntimeValue, name: string): { width: number; height: number } {
  const width = integer(w, `${name} width`, 1, 0x7fffffff);
  const height = integer(h, `${name} height`, 1, 0x7fffffff);
  if (width * height > Math.floor(bufferLimits.MAX_LENGTH / 4)) throw new Error(`${name} dimensions exceed the pixel buffer limit`);
  return { width, height };
}

function region(bitmap: Bitmap, x: RuntimeValue, y: RuntimeValue, w: RuntimeValue, h: RuntimeValue, name: string): Rect {
  const left = integer(x, `${name} x`, 0, bitmap.width);
  const top = integer(y, `${name} y`, 0, bitmap.height);
  return {
    x: left,
    y: top,
    w: integer(w, `${name} width`, 0, bitmap.width - left),
    h: integer(h, `${name} height`, 0, bitmap.height - top),
  };
}

export function cropRegion(bitmap: Bitmap, value: RuntimeValue | undefined, name: string): Rect {
  if (value === undefined) return { x: 0, y: 0, w: bitmap.width, h: bitmap.height };
  const { x, y, w, h } = readRect(value, name);
  return region(bitmap, x, y, w, h, name);
}

function copyRegion(bitmap: Bitmap, { x, y, w, h }: Rect): Buffer {
  const data = Buffer.alloc(w * h * 4);
  for (let row = 0; row < h; row++) {
    const start = ((y + row) * bitmap.width + x) * 4;
    bitmap.data.copy(data, row * w * 4, start, start + w * 4);
  }
  return data;
}

function putRegion(bitmap: Bitmap, { x, y, w, h }: Rect, data: Buffer): void {
  for (let row = 0; row < h; row++) {
    const start = row * w * 4;
    data.copy(bitmap.data, ((y + row) * bitmap.width + x) * 4, start, start + w * 4);
  }
}

function pixel(data: Buffer, i: number): Rgba {
  return [data[i], data[i + 1], data[i + 2], data[i + 3]];
}

function blit(destination: Bitmap, sourceValue: RuntimeValue, x: RuntimeValue, y: RuntimeValue, input: RuntimeValue | undefined): null {
  const source = typeof sourceValue === 'object' && sourceValue !== null
    ? surfaces.get(sourceValue) ?? images.get(sourceValue) : undefined;
  if (!source) throw new Error('blit expects a DrawSurface or DrawImage');

  const left = integer(x, 'blit x');
  const top = integer(y, 'blit y');
  const opts = options(input, 'blit options');
  const mode = choice(opts.mode ?? SOURCE_OVER, 'blit mode', SOURCE_OVER, REPLACE);
  const from = cropRegion(source, opts.source_rect, 'blit source_rect');
  const x1 = Math.max(0, left), y1 = Math.max(0, top);
  const w = Math.min(destination.width, left + from.w) - x1;
  const h = Math.min(destination.height, top + from.h) - y1;
  if (w <= 0 || h <= 0) return null;

  const sourceX = from.x + x1 - left, sourceY = from.y + y1 - top;
  const snapshot = source === destination;
  const bytes = snapshot ? copyRegion(source, { x: sourceX, y: sourceY, w, h }) : source.data;
  const stride = (snapshot ? w : source.width) * 4;
  const firstPixel = snapshot ? 0 : (sourceY * source.width + sourceX) * 4;
  for (let row = 0; row < h; row++) {
    const si = firstPixel + row * stride;
    const di = ((y1 + row) * destination.width + x1) * 4;
    if (mode === REPLACE) {
      bytes.copy(destination.data, di, si, si + w * 4);
      continue;
    }
    for (let column = 0; column < w * 4; column += 4) {
      const offset = si + column;
      const output = di + column;
      const alpha = bytes[offset + 3];
      if (alpha === 0) continue;
      const foreground = pixel(bytes, offset);
      destination.data.set(sourceOver(foreground, pixel(destination.data, output)), output);
    }
  }
  return null;
}

export function createSurface(w: RuntimeValue, h: RuntimeValue, input: RuntimeValue | undefined): RuntimeValue {
  const { width, height } = dimensions(w, h, 'surface');
  const opts = options(input, 'surface options');
  const background = rgbaBytes(string(opts.background ?? TRANSPARENT, 'surface background'));
  const data = Buffer.alloc(width * height * 4, Buffer.from(background));
  const bitmap = { width, height, data };

  const handle = drawObject('DrawSurface', {
    width,
    height,
    write_pixels: bindNativeMethod('write_pixels', ['x', 'y', 'w', 'h', 'rgba_bytes'], (x, y, rw, rh, rgba) => {
      const area = region(bitmap, x, y, rw, rh, 'write_pixels');
      const length = area.w * area.h * 4;
      if (!Array.isArray(rgba) || rgba.length !== length) throw new Error(`write_pixels expects exactly ${length} RGBA bytes`);
      const bytes = Buffer.allocUnsafe(length);
      for (let i = 0; i < length; i++) bytes[i] = integer(rgba[i], 'RGBA byte', 0, 255);
      putRegion(bitmap, area, bytes);
      return null;
    }),
    read_pixels: bindNativeMethod('read_pixels', ['x', 'y', 'w', 'h'], (x, y, rw, rh) =>
      Array.from(copyRegion(bitmap, region(bitmap, x, y, rw, rh, 'read_pixels')))),
    get_pixel: bindNativeMethod('get_pixel', ['x', 'y'], (x, y) => {
      const point = region(bitmap, x, y, 1, 1, 'get_pixel');
      return pixel(data, (point.y * width + point.x) * 4);
    }),
    blit: bindNativeMethod('blit', ['source', 'x', 'y', 'options'], (source, x, y, opts) => blit(bitmap, source, x, y, opts)),
  });
  surfaces.set(handle, bitmap);
  return handle;
}

export async function loadImage(path: string, sharp: Sharp): Promise<RuntimeValue> {
  const bytes = await readFile(path);
  if (!bytes.subarray(0, pngSignature.length).equals(pngSignature)) throw new Error('load_image expects a PNG file');
  const { data, info } = await sharp(bytes).toColourspace('srgb').ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  const { width, height } = info;
  const handle = drawObject('DrawImage', { width, height });
  images.set(handle, { width, height, data });
  return handle;
}

export function drawImage(value: RuntimeValue): Image {
  if (typeof value === 'object' && value !== null) {
    const image = images.get(value);
    if (image) return image;
    const surface = surfaces.get(value);
    if (surface) return { ...surface, data: Buffer.from(surface.data) };
  }
  throw new Error('img expects a DrawImage or a DrawSurface');
}

function bilinear(data: Buffer, i00: number, i10: number, i01: number, i11: number, fx: number, fy: number): Rgba {
  const a = data[i00 + 3] * (1 - fx) * (1 - fy);
  const b = data[i10 + 3] * fx * (1 - fy);
  const c = data[i01 + 3] * (1 - fx) * fy;
  const d = data[i11 + 3] * fx * fy;
  const alpha = a + b + c + d;
  if (Math.round(alpha) === 0) return [0, 0, 0, 0];
  const channel = (i: number) => Math.round((data[i00 + i] * a + data[i10 + i] * b + data[i01 + i] * c + data[i11 + i] * d) / alpha);
  return [channel(0), channel(1), channel(2), Math.round(alpha)];
}

function resample(image: Bitmap, crop: Rect, width: number, height: number, filter: string): Buffer {
  if (width === crop.w && height === crop.h) return copyRegion(image, crop);
  const output = Buffer.alloc(width * height * 4);
  for (let y = 0; y < height; y++) {
    const sy = (y + 0.5) * crop.h / height;
    for (let x = 0; x < width; x++) {
      const sx = (x + 0.5) * crop.w / width;
      const outputIndex = (y * width + x) * 4;
      if (filter === FILTER_NEAREST) {
        const sourceIndex = ((crop.y + Math.floor(sy)) * image.width + crop.x + Math.floor(sx)) * 4;
        image.data.copy(output, outputIndex, sourceIndex, sourceIndex + 4);
        continue;
      }
      const px = Math.min(crop.w - 1, Math.max(0, sx - 0.5));
      const py = Math.min(crop.h - 1, Math.max(0, sy - 0.5));
      const x0 = Math.floor(px), y0 = Math.floor(py);
      const x1 = Math.min(x0 + 1, crop.w - 1), y1 = Math.min(y0 + 1, crop.h - 1);
      const row0 = (crop.y + y0) * image.width + crop.x;
      const row1 = (crop.y + y1) * image.width + crop.x;
      const color = bilinear(image.data, (row0 + x0) * 4, (row0 + x1) * 4, (row1 + x0) * 4, (row1 + x1) * 4, px - x0, py - y0);
      output.set(color, outputIndex);
    }
  }
  return output;
}

export async function embeddedImage(image: Image, crop: Rect, w: number, h: number, filter: string, sharp: Sharp): Promise<string> {
  const { width, height } = dimensions(Math.max(1, Math.round(w)), Math.max(1, Math.round(h)), 'img');
  const encode = (data: Buffer) =>
    sharp(data, { raw: { width, height, channels: 4 } }).png().toBuffer().then(bytes => bytes.toString('base64'));
  if (crop.x === 0 && crop.y === 0 && crop.w === image.width && crop.h === image.height
    && width === image.width && height === image.height) {
    return image.embedded ??= encode(image.data).catch(error => {
      image.embedded = undefined;
      throw error;
    });
  }
  return encode(resample(image, crop, width, height, filter));
}
