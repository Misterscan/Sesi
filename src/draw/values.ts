import { type RuntimeNativeObject, type RuntimeValue } from '../types';
import { createNativeObject } from '../native-object';

export type Rgba = [number, number, number, number];
export type DrawOptions = Record<string, RuntimeValue>;
export type Rect = { x: number; y: number; w: number; h: number };

export const constants = {
  TRANSPARENT: 'transparent',
  NO_PAINT: 'none',
  SOURCE_OVER: 'source-over',
  REPLACE: 'replace',
  FILL_EVEN_ODD: 'evenodd',
  FILL_NONZERO: 'nonzero',
  FILTER_NEAREST: 'nearest',
  FILTER_BILINEAR: 'bilinear',
  FIT_CONTAIN: 'contain',
  FIT_COVER: 'cover',
  TEXT_ANCHOR_TOP: 'top',
  TEXT_ANCHOR_BASELINE: 'baseline',
} as const;

const namedColors: Readonly<Record<string, Rgba>> = {
  transparent: [0, 0, 0, 0], black: [0, 0, 0, 255], white: [255, 255, 255, 255],
  red: [255, 0, 0, 255], green: [0, 128, 0, 255], blue: [0, 0, 255, 255],
  yellow: [255, 255, 0, 255], cyan: [0, 255, 255, 255], magenta: [255, 0, 255, 255],
  gray: [128, 128, 128, 255], grey: [128, 128, 128, 255], orange: [255, 165, 0, 255],
  purple: [128, 0, 128, 255],
};

export function rgbaBytes(value: string): Rgba {
  const color = value.trim().toLowerCase();
  if (Object.prototype.hasOwnProperty.call(namedColors, color)) return [...namedColors[color]];
  const hex = color.match(/^#([0-9a-f]{3,8})$/i)?.[1];
  if (hex && [3, 4, 6, 8].includes(hex.length)) {
    const expanded = hex.length <= 4 ? hex.split('').map(char => char + char).join('') : hex;
    return [
      parseInt(expanded.slice(0, 2), 16), parseInt(expanded.slice(2, 4), 16),
      parseInt(expanded.slice(4, 6), 16), expanded.length === 8 ? parseInt(expanded.slice(6, 8), 16) : 255,
    ];
  }

  const rgb = color.match(/^rgba?\(\s*(\d+(?:\.\d+)?)\s*,\s*(\d+(?:\.\d+)?)\s*,\s*(\d+(?:\.\d+)?)(?:\s*,\s*(\d+(?:\.\d+)?%?))?\s*\)$/);
  if (rgb) {
    const byte = (value: number) => Math.max(0, Math.min(255, Math.round(value)));
    const alpha = rgb[4] === undefined ? 255
      : rgb[4].endsWith('%') ? Number(rgb[4].slice(0, -1)) * 2.55 : Number(rgb[4]) * 255;
    return [byte(Number(rgb[1])), byte(Number(rgb[2])), byte(Number(rgb[3])), byte(alpha)];
  }
  throw new Error(`Unsupported pixel color: ${color}`);
}

export function sourceOver(source: Rgba, destination: Rgba): Rgba {
  if (source[3] === 0) return destination;
  if (source[3] === 255 || destination[3] === 0) return source;
  const remaining = destination[3] * (1 - source[3] / 255);
  const alpha = source[3] + remaining;
  return [
    Math.round((source[0] * source[3] + destination[0] * remaining) / alpha),
    Math.round((source[1] * source[3] + destination[1] * remaining) / alpha),
    Math.round((source[2] * source[3] + destination[2] * remaining) / alpha),
    Math.round(alpha),
  ];
}

export function drawObject(type: string, properties: Record<string, RuntimeValue | (() => RuntimeValue)>): RuntimeNativeObject {
  return createNativeObject({
    type,
    get(property) {
      if (!Object.prototype.hasOwnProperty.call(properties, property)) return null;
      const entry = properties[property];
      return typeof entry === 'function' ? entry() : entry;
    },
    set(property) { throw new Error(`${type}.${property} is read-only`); },
    keys: () => Object.keys(properties),
  });
}

export function options(value: RuntimeValue | undefined, name: string): DrawOptions {
  if (value === undefined) return {};
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || ![null, Object.prototype].includes(Object.getPrototypeOf(value))) {
    throw new Error(`${name} expects an object`);
  }
  return value as DrawOptions;
}

export function string(value: RuntimeValue | undefined, name: string): string {
  if (typeof value !== 'string') throw new Error(`${name} expects a string`);
  return value;
}

export function number(value: RuntimeValue | undefined, name: string, min = -Infinity, max = Infinity): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) {
    throw new Error(`${name} expects a finite number in [${min}, ${max}]`);
  }
  return value;
}

export function positive(value: RuntimeValue | undefined, name: string): number {
  const result = number(value, name, 0);
  if (result === 0) throw new Error(`${name} must be positive`);
  return result;
}

export function integer(value: RuntimeValue | undefined, name: string, min = -Infinity, max = Infinity): number {
  const result = number(value, name, min, max);
  if (!Number.isSafeInteger(result)) throw new Error(`${name} expects an integer`);
  return result;
}

export function choice<T extends string>(value: RuntimeValue | undefined, name: string, ...choices: T[]): T {
  if (!choices.includes(value as T)) throw new Error(`${name} expects one of ${choices.join(', ')}`);
  return value as T;
}

export function rect(x: RuntimeValue | undefined, y: RuntimeValue | undefined, w: RuntimeValue | undefined, h: RuntimeValue | undefined, name: string): Rect {
  return { x: number(x, name), y: number(y, name), w: number(w, name, 0), h: number(h, name, 0) };
}

export function readRect(value: RuntimeValue, name: string): Rect {
  const { x, y, w, h } = options(value, name);
  return rect(x, y, w, h, name);
}

export function alignX(value: RuntimeValue | undefined, fallback: 'left' | 'center'): number {
  const align = choice(value ?? fallback, 'align_x', 'left', 'center', 'right');
  return align === 'left' ? 0 : align === 'center' ? 0.5 : 1;
}

export function alignY(value: RuntimeValue | undefined, fallback: 'top' | 'middle'): number {
  const align = choice(value ?? fallback, 'align_y', 'top', 'middle', 'bottom');
  return align === 'top' ? 0 : align === 'middle' ? 0.5 : 1;
}

export function rgbaCss([r, g, b, a]: Rgba): string {
  return `rgba(${r},${g},${b},${a / 255})`;
}
