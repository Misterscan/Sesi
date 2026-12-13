import { writeFile } from 'node:fs/promises';
import { bindNativeMethod } from '../native-object';
import { type RuntimeFunction, type RuntimePromise, type RuntimeValue } from '../types';
import { cropRegion, dimensions, drawImage, embeddedImage, type Sharp } from './raster';
import { drawPath, fillRule, paint, pathData, Svg, svgRect, type SceneNode } from './scene';
import { drawTextLayout } from './text';
import { choice, constants, drawObject, integer, number, options, positive, readRect, string } from './values';

export interface DrawHost {
  sharp(): Sharp;
  safePath(path: string): string;
  callback(fn: RuntimeFunction, args: RuntimeValue[], synchronous?: boolean): Promise<RuntimeValue>;
  skipFileExport(): boolean;
}

export function drawingCallback(value: RuntimeValue, name: string): RuntimeFunction {
  if (!value || typeof value !== 'object' || !('type' in value) || value.type !== 'function') {
    throw new Error(`${name} expects a function`);
  }
  return value as RuntimeFunction;
}

function stateGroup(input: RuntimeValue, children: SceneNode[]): SceneNode {
  const opts = options(input, 'with_state options');
  const matrix = opts.transform;
  let transform = '';
  if (matrix !== undefined) {
    if (!Array.isArray(matrix) || matrix.length !== 6) throw new Error('transform expects [a, b, c, d, e, f]');
    transform = ` transform="matrix(${matrix.map(value => number(value, 'transform')).join(' ')})"`;
  }

  const opacity = number(opts.opacity ?? 1, 'opacity', 0, 1);
  const rule = fillRule(opts.fill_rule);
  const d = opts.clip === undefined ? undefined : pathData(opts.clip);
  const clip = d !== undefined ? `<path d="${d}" clip-rule="${rule}"/>`
    : opts.clip === undefined ? undefined : `<rect ${svgRect(readRect(opts.clip, 'clip'))}/>`;

  return svg => {
    const mask = clip === undefined ? '' : ` clip-path="url(#${svg.define('clip', id => `<clipPath id="${id}">${clip}</clipPath>`)})"`;
    return `<g${transform}${mask} opacity="${opacity}">${children.map(child => child(svg)).join('')}</g>`;
  };
}

export function createCanvas(w: RuntimeValue, h: RuntimeValue, input: RuntimeValue | undefined, host: DrawHost): RuntimeValue {
  const { width, height } = dimensions(w, h, 'canvas');
  const opts = options(input, 'canvas options');
  const { TRANSPARENT, FILTER_NEAREST, FILTER_BILINEAR } = constants;
  const background = paint(opts.background ?? TRANSPARENT);
  const scene: SceneNode[] = [];
  if (opts.background !== undefined) {
    scene.push(svg => `<rect width="${width}" height="${height}" fill="${svg.paint(background)}"/>`);
  }
  const serialize = () => new Svg().document(width, height, scene);
  const encode = (input?: RuntimeValue) => {
    const opts = options(input, 'encode_png options');
    const compressionLevel = integer(opts.compression_level ?? 6, 'compression_level', 0, 9);
    return host.sharp()(Buffer.from(serialize())).png({ compressionLevel }).toBuffer();
  };

  function scopedCanvas(nodes: SceneNode[], active: () => boolean, root: boolean): RuntimeValue {
    const check = () => { if (!active()) throw new Error('with_state canvas is out of scope'); };
    const append = (node: SceneNode) => {
      check();
      nodes.push(node);
      return null;
    };

    const methods = {
      width,
      height,
      with_state: bindNativeMethod('with_state', ['options', 'draw'], async (input, draw) => {
        check();
        const children: SceneNode[] = [];
        const group = stateGroup(input, children);
        const fn = drawingCallback(draw, 'with_state');
        let open = true;
        try {
          let result = await host.callback(fn, [scopedCanvas(children, () => open && active(), false)]);
          if (result && typeof result === 'object' && 'type' in result && result.type === 'promise' && 'promise' in result) {
            result = await (result as RuntimePromise).promise;
          }
          append(group);
          return result;
        } finally {
          open = false;
        }
      }),
      draw_path: bindNativeMethod('draw_path', ['path', 'options'], (path, input) => append(drawPath(path, input))),
      draw_text_layout: bindNativeMethod('draw_text_layout', ['layout', 'x', 'y', 'options'], (layout, x, y, input) =>
        append(drawTextLayout(layout, x, y, input))),
      img: bindNativeMethod('img', ['image', 'x', 'y', 'options'], async (source, x, y, input) => {
        check();
        const image = drawImage(source);
        const opts = options(input, 'img options');
        const crop = cropRegion(image, opts.source, 'img source');
        if (crop.w === 0 || crop.h === 0) throw new Error('img source must have positive width and height');
        const left = number(x, 'img x'), top = number(y, 'img y');
        const suppliedW = opts.width === undefined ? undefined : positive(opts.width, 'img width');
        const suppliedH = opts.height === undefined ? undefined : positive(opts.height, 'img height');
        const w = suppliedW ?? (suppliedH === undefined ? crop.w : suppliedH * (crop.w / crop.h));
        const h = suppliedH ?? (suppliedW === undefined ? crop.h : suppliedW * (crop.h / crop.w));
        const filter = choice(opts.filter ?? FILTER_BILINEAR, 'filter', FILTER_NEAREST, FILTER_BILINEAR);
        const data = await embeddedImage(image, crop, w, h, filter, host.sharp());
        const rendering = filter === FILTER_NEAREST ? ' image-rendering="optimizeSpeed" style="image-rendering:pixelated"' : '';
        return append(() => `<image ${svgRect({ x: left, y: top, w, h })} preserveAspectRatio="none"${rendering} xlink:href="data:image/png;base64,${data}"/>`);
      }),
    };

    if (!root) return drawObject('DrawCanvas', methods);
    return drawObject('DrawCanvas', {
      ...methods,
      encode_png: bindNativeMethod('encode_png', ['options'], async input => Array.from(await encode(input))),
      save_png: bindNativeMethod('save_png', ['path'], async path => {
        if (host.skipFileExport()) return true;
        const filename = host.safePath(string(path, 'save_png path'));
        await writeFile(filename, await encode());
        return true;
      }),
      save_svg: bindNativeMethod('save_svg', ['path'], async path => {
        if (host.skipFileExport()) return true;
        const filename = host.safePath(string(path, 'save_svg path'));
        await writeFile(filename, serialize());
        return true;
      }),
    });
  }

  return scopedCanvas(scene, () => true, true);
}
