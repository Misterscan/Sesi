import { bindNativeMethod } from '../native-object';
import { type RuntimeValue } from '../types';
import { createCanvas, drawingCallback, type DrawHost } from './canvas';
import { fitRect, insetRect } from './geometry';
import { createSurface, dimensions, loadImage } from './raster';
import { beginPath, linearGradient, polylinePath, roundedRectPath, Svg } from './scene';
import { createTextLayout, layoutHandle, textMetrics, textNode } from './text';
import { alignY, choice, constants, number, options, rect, rgbaBytes, string, type Rgba } from './values';

export function registerDrawExtensions(exports: Map<string, RuntimeValue>, host: DrawHost, blendPixel: (x: number, y: number, color: Rgba) => void): void {
  function register(name: string, params: string[], method: (...args: RuntimeValue[]) => RuntimeValue | Promise<RuntimeValue>) {
    exports.set(name, bindNativeMethod(name, params, method));
  }

  register('measure_text', ['content', 'font_px', 'options'], (content, size, opts) =>
    textMetrics(createTextLayout(content, size, opts, host.safePath)));
  register('layout_text', ['content', 'font_px', 'options'], (content, size, opts) =>
    layoutHandle(createTextLayout(content, size, opts, host.safePath)));
  register('text_box', ['x', 'y', 'w', 'h', 'content', 'options'], async (x, y, w, h, content, input) => {
    const box = rect(x, y, w, h, 'text_box');
    const opts = options(input, 'text_box options');
    const align = alignY(opts.align_y, 'top');
    const overflow = choice(opts.overflow ?? 'clip', 'overflow', 'clip', 'visible');
    const layout = createTextLayout(content, opts.font_px ?? 16, { ...opts, width: box.w, wrap: opts.wrap ?? 'word' }, host.safePath);
    if (!layout.ink_bounds || (overflow === 'clip' && (box.w === 0 || box.h === 0))) return null;
    const top = box.y + (box.h - layout.height) * align;
    const ink = layout.ink_bounds;
    const left = Math.floor(overflow === 'clip' ? Math.max(box.x, box.x + ink.x) : box.x + ink.x);
    const upper = Math.floor(overflow === 'clip' ? Math.max(box.y, top + ink.y) : top + ink.y);
    const right = Math.ceil(overflow === 'clip' ? Math.min(box.x + box.w, box.x + ink.x + ink.w) : box.x + ink.x + ink.w);
    const bottom = Math.ceil(overflow === 'clip' ? Math.min(box.y + box.h, top + ink.y + ink.h) : top + ink.y + ink.h);
    if (right <= left || bottom <= upper) return null;
    const { width, height } = dimensions(right - left, bottom - upper, 'text_box raster');
    const glyphs = textNode(layout, box.x, top);
    const svg = new Svg();
    const markup = svg.document(width, height, [scene => {
      if (overflow === 'visible') return glyphs(scene);
      const clip = scene.define('text-clip', id => `<clipPath id="${id}"><rect x="${box.x}" y="${box.y}" width="${box.w}" height="${box.h}"/></clipPath>`);
      return `<g clip-path="url(#${clip})">${glyphs(scene)}</g>`;
    }], left, upper);
    const data = await host.sharp()(Buffer.from(markup)).ensureAlpha().raw().toBuffer();
    for (let row = 0; row < height; row++) {
      for (let column = 0; column < width; column++) {
        const i = (row * width + column) * 4;
        if (data[i + 3]) blendPixel(left + column, upper + row, [data[i], data[i + 1], data[i + 2], data[i + 3]]);
      }
    }
    return null;
  });

  register('canvas', ['width', 'height', 'options'], (w, h, opts) => createCanvas(w, h, opts, host));
  register('load_image', ['path'], path => loadImage(host.safePath(string(path, 'load_image path')), host.sharp()));
  register('surface', ['width', 'height', 'options'], createSurface);

  register('begin_path', [], beginPath);
  register('rounded_rect_path', ['x', 'y', 'w', 'h', 'radius'], roundedRectPath);
  register('polyline_path', ['points', 'closed'], polylinePath);
  register('fit_rect', ['source_w', 'source_h', 'x', 'y', 'w', 'h', 'options'], fitRect);
  register('inset_rect', ['rect', 'insets'], insetRect);

  register('parse_color', ['color'], color => {
    const [r, g, b, a] = rgbaBytes(string(color, 'parse_color'));
    return [r, g, b, a / 255];
  });
  register('linear_gradient', ['x1', 'y1', 'x2', 'y2', 'stops'], linearGradient);
  register('supersample_rgba', ['x', 'y', 'sample'], async (x, y, sample) => {
    const centerX = number(x, 'supersample_rgba x'), centerY = number(y, 'supersample_rgba y');
    const fn = drawingCallback(sample, 'supersample_rgba');
    let red = 0, green = 0, blue = 0, alpha = 0;
    for (const dy of [-0.25, 0.25]) {
      for (const dx of [-0.25, 0.25]) {
        const color = await host.callback(fn, [centerX + dx, centerY + dy], true);
        if (!Array.isArray(color) || color.length !== 4) throw new Error('supersample_rgba expects [r, g, b, a] from sample');
        const weight = number(color[3], 'sample alpha', 0, 1);
        red += number(color[0], 'sample red', 0, 255) * weight;
        green += number(color[1], 'sample green', 0, 255) * weight;
        blue += number(color[2], 'sample blue', 0, 255) * weight;
        alpha += weight;
      }
    }
    return alpha === 0 ? [0, 0, 0, 0] : [red / alpha, green / alpha, blue / alpha, alpha / 4];
  });
  for (const [name, value] of Object.entries(constants)) exports.set(name, value);
}
