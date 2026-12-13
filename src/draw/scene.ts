import { bindNativeMethod } from '../native-object';
import { type RuntimeValue } from '../types';
import {
  choice, constants, drawObject, number, options, rect, rgbaBytes, rgbaCss, string, type Rect, type Rgba,
} from './values';

const { NO_PAINT, FILL_EVEN_ODD, FILL_NONZERO } = constants;

interface Gradient {
  coordinates: number[];
  stops: { offset: number; color: Rgba }[];
}

const gradients = new WeakMap<object, Gradient>();
export type Paint = string | Gradient;

export function paint(value: RuntimeValue): Paint {
  if (typeof value === 'object' && value !== null) {
    const gradient = gradients.get(value);
    if (gradient) return gradient;
  }
  const color = string(value, 'paint');
  return color === NO_PAINT ? color : rgbaCss(rgbaBytes(color));
}

export function linearGradient(x1: RuntimeValue, y1: RuntimeValue, x2: RuntimeValue, y2: RuntimeValue, stops: RuntimeValue): RuntimeValue {
  const coordinates = [x1, y1, x2, y2].map(value => number(value, 'linear_gradient coordinates'));
  if (!Array.isArray(stops) || stops.length < 2) throw new Error('linear_gradient expects at least two stops');
  let previous = 0;
  const normalized = stops.map(stop => {
    const { offset, color } = options(stop, 'gradient stop');
    const position = number(offset, 'gradient offset', previous, 1);
    previous = position;
    return { offset: position, color: rgbaBytes(string(color, 'gradient color')) };
  });
  const handle = drawObject('DrawGradient', {});
  gradients.set(handle, { coordinates, stops: normalized });
  return handle;
}

export type SceneNode = (svg: Svg) => string;

export class Svg {
  private readonly defs: string[] = [];
  private readonly gradientIds = new Map<Gradient, string>();

  define(name: string, definition: (id: string) => string): string {
    const id = `sesi-${name}-${this.defs.length}`;
    this.defs.push(definition(id));
    return id;
  }

  paint(value: Paint): string {
    if (typeof value === 'string') return value;
    let id = this.gradientIds.get(value);
    if (!id) {
      const [x1, y1, x2, y2] = value.coordinates;
      const stops = value.stops.map(({ offset, color: [r, g, b, a] }) =>
        `<stop offset="${offset}" stop-color="rgb(${r},${g},${b})" stop-opacity="${a / 255}"/>`).join('');
      id = this.define('gradient', key => `<linearGradient id="${key}" gradientUnits="userSpaceOnUse" x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}">${stops}</linearGradient>`);
      this.gradientIds.set(value, id);
    }
    return `url(#${id})`;
  }

  document(width: number, height: number, nodes: readonly SceneNode[], viewX = 0, viewY = 0): string {
    const body = nodes.map(node => node(this)).join('');
    return `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="${width}" height="${height}" viewBox="${viewX} ${viewY} ${width} ${height}"><defs>${this.defs.join('')}</defs>${body}</svg>`;
  }
}

export function svgRect({ x, y, w, h }: Rect): string {
  return `x="${x}" y="${y}" width="${w}" height="${h}"`;
}

const paths = new WeakMap<object, string[]>();

function pathHandle(commands: string[]): RuntimeValue {
  let subpathOpen = commands.length > 0 && commands[commands.length - 1] !== 'Z';
  const handle = drawObject('DrawPath', {
    move_to: bindNativeMethod('move_to', ['x', 'y'], (x, y) => {
      commands.push(`M${number(x, 'move_to')} ${number(y, 'move_to')}`);
      subpathOpen = true;
      return handle;
    }),
    line_to: bindNativeMethod('line_to', ['x', 'y'], (x, y) => {
      if (!subpathOpen) throw new Error('line_to requires an open subpath from move_to');
      commands.push(`L${number(x, 'line_to')} ${number(y, 'line_to')}`);
      return handle;
    }),
    cubic_to: bindNativeMethod('cubic_to', ['cx1', 'cy1', 'cx2', 'cy2', 'x', 'y'], (...coords) => {
      if (!subpathOpen) throw new Error('cubic_to requires an open subpath from move_to');
      const values = Array.from({ length: 6 }, (_, index) => number(coords[index], 'cubic_to'));
      commands.push(`C${values.join(' ')}`);
      return handle;
    }),
    close: bindNativeMethod('close', [], () => {
      if (subpathOpen) commands.push('Z');
      subpathOpen = false;
      return handle;
    }),
  });
  paths.set(handle, commands);
  return handle;
}

export function beginPath(): RuntimeValue {
  return pathHandle([]);
}

export function pathData(value: RuntimeValue): string | undefined {
  return typeof value === 'object' && value !== null ? paths.get(value)?.join(' ') : undefined;
}

export function roundedRectPath(x: RuntimeValue, y: RuntimeValue, w: RuntimeValue, h: RuntimeValue, radius: RuntimeValue): RuntimeValue {
  const bounds = rect(x, y, w, h, 'rounded_rect_path');
  const left = bounds.x, top = bounds.y, right = left + bounds.w, bottom = top + bounds.h;
  const r = Math.min(bounds.w / 2, bounds.h / 2, Math.max(0, number(radius, 'radius')));
  if (r === 0) return pathHandle([`M${left} ${top}H${right}V${bottom}H${left}`, 'Z']);
  return pathHandle([
    `M${left + r} ${top}H${right - r}A${r} ${r} 0 0 1 ${right} ${top + r}`,
    `V${bottom - r}A${r} ${r} 0 0 1 ${right - r} ${bottom}`,
    `H${left + r}A${r} ${r} 0 0 1 ${left} ${bottom - r}`,
    `V${top + r}A${r} ${r} 0 0 1 ${left + r} ${top}`,
    'Z',
  ]);
}

export function polylinePath(points: RuntimeValue, closed: RuntimeValue = false): RuntimeValue {
  if (!Array.isArray(points)) throw new Error('polyline_path expects an array of [x, y] points');
  if (typeof closed !== 'boolean') throw new Error('polyline_path expects a boolean closed value');
  const commands = points.map((point, index) => {
    if (!Array.isArray(point) || point.length !== 2) throw new Error('polyline_path expects [x, y] points');
    return `${index === 0 ? 'M' : 'L'}${number(point[0], 'point x')} ${number(point[1], 'point y')}`;
  });
  if (closed && commands.length) commands.push('Z');
  return pathHandle(commands);
}

export function fillRule(value: RuntimeValue | undefined): string {
  return choice(value ?? FILL_NONZERO, 'fill_rule', FILL_NONZERO, FILL_EVEN_ODD);
}

export function drawPath(value: RuntimeValue, input: RuntimeValue | undefined): SceneNode {
  const d = pathData(value);
  if (d === undefined) throw new Error('draw_path expects a DrawPath');
  const opts = options(input, 'draw_path options');
  const fill = paint(opts.fill ?? 'black');
  const stroke = paint(opts.stroke ?? NO_PAINT);
  const width = number(opts.stroke_width ?? 1, 'stroke_width', 0);
  const cap = choice(opts.line_cap ?? 'butt', 'line_cap', 'butt', 'round', 'square');
  const join = choice(opts.line_join ?? 'miter', 'line_join', 'miter', 'round', 'bevel');
  const rule = fillRule(opts.fill_rule);
  const offset = number(opts.dash_offset ?? 0, 'dash_offset');
  const dash = opts.dash ?? [];
  if (!Array.isArray(dash)) throw new Error('dash expects an array of lengths');
  const lengths = dash.map(value => number(value, 'dash length', 0));
  const dashAttribute = lengths.some(length => length > 0) ? ` stroke-dasharray="${lengths.join(' ')}"` : '';
  return svg => `<path d="${d}" fill="${svg.paint(fill)}" fill-rule="${rule}" stroke="${svg.paint(stroke)}" stroke-width="${width}" stroke-linecap="${cap}" stroke-linejoin="${join}" stroke-dashoffset="${offset}"${dashAttribute}/>`;
}
