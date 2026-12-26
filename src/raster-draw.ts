import type { RuntimeValue } from './types';

export type PixelColor = [number, number, number, number];
export type PixelBuffer = Map<string, PixelColor>;
export type Point = [number, number];
type ColorParser = (value: RuntimeValue) => PixelColor;
type Composite = (source: PixelColor, destination: PixelColor) => PixelColor;
type Options = Record<string, RuntimeValue>;

export function rasterOptions(value: RuntimeValue, name: string): Options {
  if (value == null) return {};
  if (typeof value !== 'object' || Array.isArray(value)) throw new Error(`${name} expects an options object`);
  return value as Options;
}

export function rasterNumber(value: RuntimeValue, name: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new Error(`${name} expects a finite number`);
  return value;
}

const unit = (value: number) => Math.max(0, Math.min(1, value));
const byte = (value: number) => Math.round(Math.max(0, Math.min(255, value)));
export const withOpacity = (color: PixelColor, opacity: number): PixelColor =>
  [color[0], color[1], color[2], byte(color[3] * opacity)];

// Eight regular samples per axis. Two 32-bit words retain their exact coverage.
// Pixel (x, y) spans [x, x + 1) × [y, y + 1) for every sampled primitive.
export const subpixelOffsets = Array.from({ length: 8 }, (_, i) => (i + 0.5) / 8);
export type SubpixelMask = [number, number];
export const fullSubpixelMask = (mask: SubpixelMask) => mask[0] === -1 && mask[1] === -1;

interface SampledPixel {
  resolved: PixelColor;
  samples: PixelColor[];
}

export class RasterAntialias {
  private readonly edges = new WeakMap<PixelBuffer, Map<string, SampledPixel>>();

  // Composite shared edges before averaging, so complementary opaque shapes
  // cover the entire pixel instead of leaving a translucent seam.
  paint(target: PixelBuffer, source: PixelBuffer, coverage: Map<string, SubpixelMask>, composite: Composite) {
    let edges = this.edges.get(target);
    if (!edges) {
      edges = new Map();
      this.edges.set(target, edges);
    }
    const transparent: PixelColor = [0, 0, 0, 0];
    for (const [key, color] of source) {
      if (!color[3]) continue;
      const previous = target.get(key);
      const mask = coverage.get(key);
      const saved = edges.get(key);
      // Direct pixel writes, text and bump mapping replace the resolved value.
      // When they do, its former subpixel history is no longer applicable.
      const existing = saved?.resolved === previous ? saved : undefined;
      if (!mask && (!existing || color[3] === 255)) {
        target.set(key, previous ? composite(color, previous) : color);
        if (saved) edges.delete(key);
        continue;
      }
      const samples = existing?.samples ?? Array<PixelColor>(64).fill(previous ?? transparent);
      let red = 0, green = 0, blue = 0, alpha = 0;
      for (let i = 0; i < 64; i++) {
        if (!mask || (mask[i >>> 5] & (1 << (i & 31)))) samples[i] = composite(color, samples[i]);
        const sample = samples[i];
        red += sample[0] * sample[3];
        green += sample[1] * sample[3];
        blue += sample[2] * sample[3];
        alpha += sample[3];
      }
      const resolved: PixelColor = alpha ? [byte(red / alpha), byte(green / alpha), byte(blue / alpha), byte(alpha / 64)] : transparent;
      target.set(key, resolved);
      if (samples.every(sample => sample === samples[0])) edges.delete(key);
      else edges.set(key, { resolved, samples });
    }
  }
}

interface GradientStop { offset: number; color: PixelColor }
type Gradient = (x: number, y: number) => PixelColor;

export class RasterGradients {
  private readonly definitions = new Map<string, Gradient>();
  constructor(private readonly parseColor: ColorParser) {}

  clear() { this.definitions.clear(); }

  resolve(value: RuntimeValue): Gradient | undefined {
    const match = typeof value === 'string' && /^url\(#([^)]*)\)$/.exec(value.trim());
    if (!match) return undefined;
    const gradient = this.definitions.get(match[1]);
    if (!gradient) throw new Error(`Unknown pixel gradient: ${match[1]}`);
    return gradient;
  }

  define(type: RuntimeValue, id: RuntimeValue, stops: RuntimeValue, options: RuntimeValue) {
    if (type !== 'linear' && type !== 'radial') throw new Error('pixel_gradient expects linear or radial');
    if (typeof id !== 'string' || !id.trim() || /[()]/.test(id)) throw new Error('pixel_gradient expects a valid id');
    if (!Array.isArray(stops) || stops.length === 0) throw new Error('pixel_gradient expects at least one color stop');
    const parsed: GradientStop[] = stops.map(value => {
      const stop = rasterOptions(value, 'pixel_gradient stop');
      const offset = typeof stop.offset === 'string' && /^\s*\d+(?:\.\d+)?%\s*$/.test(stop.offset)
        ? Number.parseFloat(stop.offset) / 100 : rasterNumber(stop.offset, 'pixel_gradient offset');
      if (offset < 0 || offset > 1) throw new Error('pixel_gradient offset must be between 0 and 1');
      const opacity = rasterNumber(stop.opacity ?? 1, 'pixel_gradient opacity');
      if (opacity < 0 || opacity > 1) throw new Error('pixel_gradient opacity must be between 0 and 1');
      return { offset, color: withOpacity(this.parseColor(stop.color), opacity) };
    }).sort((a, b) => a.offset - b.offset);
    const opts = rasterOptions(options, 'pixel_gradient');
    const number = (key: string, fallback: number) => rasterNumber(opts[key] ?? fallback, `pixel_gradient ${key}`);
    let position: (x: number, y: number) => number;
    if (type === 'linear') {
      const x1 = number('x1', 0), y1 = number('y1', 0);
      const dx = number('x2', 1) - x1, dy = number('y2', 0) - y1;
      const length = dx * dx + dy * dy;
      position = (x, y) => length ? ((x - x1) * dx + (y - y1) * dy) / length : 1;
    } else {
      const cx = number('cx', 0.5), cy = number('cy', 0.5), radius = number('r', 0.5);
      if (radius <= 0) throw new Error('pixel_gradient radial radius must be positive');
      position = (x, y) => Math.hypot(x - cx, y - cy) / radius;
    }
    this.definitions.set(id, (x, y) => {
      const t = unit(position(x, y));
      if (t < parsed[0].offset) return parsed[0].color;
      for (let i = 1; i < parsed.length; i++) {
        const a = parsed[i - 1], b = parsed[i];
        if (t >= b.offset) continue;
        const weight = (t - a.offset) / (b.offset - a.offset);
        return a.color.map((channel, index) => byte(channel + (b.color[index] - channel) * weight)) as PixelColor;
      }
      return parsed[parsed.length - 1].color;
    });
  }

  colorAt(value: RuntimeValue, x: number, y: number): PixelColor {
    return this.resolve(value)?.(x, y) ?? this.parseColor(value);
  }

  // Fit a gradient to the actual raster footprint, including partial edge pixels.
  apply(mask: PixelBuffer, gradient: Gradient): PixelBuffer {
    if (!mask.size) return mask;
    let left = Infinity, top = Infinity, right = -Infinity, bottom = -Infinity;
    for (const key of mask.keys()) {
      const [x, y] = key.split(',').map(Number);
      left = Math.min(left, x); right = Math.max(right, x);
      top = Math.min(top, y); bottom = Math.max(bottom, y);
    }
    for (const [key, color] of mask) {
      const [x, y] = key.split(',').map(Number);
      const u = right === left ? 0.5 : (x - left) / (right - left);
      const v = bottom === top ? 0.5 : (y - top) / (bottom - top);
      mask.set(key, withOpacity(gradient(u, v), color[3] / 255));
    }
    return mask;
  }
}

interface Layer { pixels: PixelBuffer; zIndex: number; opacity: number; visible: boolean; order: number; explicit: boolean }

export class RasterLayers {
  private readonly layers = new Map<string, Layer>();
  constructor() { this.clear(); }

  clear(): PixelBuffer {
    this.layers.clear();
    const pixels: PixelBuffer = new Map();
    this.layers.set('default', { pixels, zIndex: 0, opacity: 1, visible: true, order: 0, explicit: false });
    return pixels;
  }

  select(name: RuntimeValue, options: RuntimeValue): PixelBuffer {
    if (typeof name !== 'string' || !name.trim()) throw new Error('layer expects a nonempty name');
    const opts = rasterOptions(options, 'layer');
    const old = this.layers.get(name);
    const order = old?.order ?? this.layers.size;
    const zIndex = rasterNumber(opts.z_index ?? old?.zIndex ?? order, 'layer z_index');
    const opacity = rasterNumber(opts.opacity ?? old?.opacity ?? 1, 'layer opacity');
    const visible = opts.visible ?? old?.visible ?? true;
    if (opacity < 0 || opacity > 1) throw new Error('layer opacity must be between 0 and 1');
    if (typeof visible !== 'boolean') throw new Error('layer visible must be a boolean');
    const pixels = old?.pixels ?? new Map();
    this.layers.set(name, { pixels, zIndex, opacity, visible, order, explicit: true });
    return pixels;
  }

  exportLayers(): Array<{ name: string; pixels: PixelBuffer; opacity: number }> {
    // The implicit, empty default layer is not part of an authored scene.
    return [...this.layers.entries()]
      .filter(([, layer]) => layer.explicit || layer.pixels.size > 0)
      .sort(([, a], [, b]) => a.zIndex - b.zIndex || a.order - b.order)
      .map(([name, layer]) => ({ name, pixels: layer.pixels, opacity: layer.opacity }));
  }

  flatten(composite: Composite): PixelBuffer {
    const visible = [...this.layers.values()].filter(layer => layer.visible && layer.opacity > 0)
      .sort((a, b) => a.zIndex - b.zIndex || a.order - b.order);
    if (visible.length === 1 && visible[0].opacity === 1) return visible[0].pixels;
    const result: PixelBuffer = new Map();
    for (const layer of visible) {
      for (const [key, pixel] of layer.pixels) {
        const color = withOpacity(pixel, layer.opacity);
        const previous = result.get(key);
        result.set(key, previous ? composite(color, previous) : color);
      }
    }
    return result;
  }
}

export function bumpMap(pixels: PixelBuffer, xValue: RuntimeValue, yValue: RuntimeValue, heights: RuntimeValue, options: RuntimeValue) {
  const x = Math.floor(rasterNumber(xValue, 'bump_map x')), y = Math.floor(rasterNumber(yValue, 'bump_map y'));
  if (!Array.isArray(heights) || !heights.length || !Array.isArray(heights[0]) || !heights[0].length) {
    throw new Error('bump_map expects a nonempty rectangular height map');
  }
  const width = heights[0].length;
  const map = heights.map(row => {
    if (!Array.isArray(row) || row.length !== width) throw new Error('bump_map expects a rectangular height map');
    return row.map(height => rasterNumber(height, 'bump_map height'));
  });
  const opts = rasterOptions(options, 'bump_map');
  const strength = rasterNumber(opts.strength ?? 1, 'bump_map strength');
  const angle = rasterNumber(opts.angle ?? 135, 'bump_map angle') * Math.PI / 180;
  const elevation = rasterNumber(opts.elevation ?? 45, 'bump_map elevation') * Math.PI / 180;
  const ambient = rasterNumber(opts.ambient ?? 0.3, 'bump_map ambient');
  if (strength < 0 || ambient < 0 || ambient > 1 || elevation < 0 || elevation > Math.PI / 2) {
    throw new Error('bump_map expects nonnegative strength, ambient 0–1, and elevation 0–90');
  }
  const light = [Math.cos(angle) * Math.cos(elevation), Math.sin(angle) * Math.cos(elevation), Math.sin(elevation)];
  const heightAt = (col: number, row: number) => map[Math.max(0, Math.min(map.length - 1, row))][Math.max(0, Math.min(width - 1, col))];
  for (let row = 0; row < map.length; row++) {
    for (let col = 0; col < width; col++) {
      const key = `${x + col},${y + row}`;
      const color = pixels.get(key);
      if (!color || !color[3]) continue;
      const nx = -(heightAt(col + 1, row) - heightAt(col - 1, row)) * strength / 2;
      const ny = -(heightAt(col, row + 1) - heightAt(col, row - 1)) * strength / 2;
      const diffuse = Math.max(0, (nx * light[0] + ny * light[1] + light[2]) / Math.hypot(nx, ny, 1));
      const illumination = ambient + (1 - ambient) * diffuse;
      pixels.set(key, [byte(color[0] * illumination), byte(color[1] * illumination), byte(color[2] * illumination), color[3]]);
    }
  }
}
