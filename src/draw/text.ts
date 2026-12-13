import { readFileSync } from 'node:fs';
import { basename, extname, resolve } from 'node:path';
import { type RuntimeValue } from '../types';
import {
  alignX, choice, constants, drawObject, number, options, positive, string, type Rect,
} from './values';
import { paint, type Paint, type SceneNode } from './scene';

interface FontPath {
  bbox: { minX: number; minY: number; maxX: number; maxY: number };
  commands: { command: 'moveTo' | 'lineTo' | 'quadraticCurveTo' | 'bezierCurveTo' | 'closePath'; args: number[] }[];
}

interface FontFace {
  unitsPerEm: number;
  ascent: number;
  descent: number;
  lineGap: number;
  layout(text: string): {
    glyphs: { path: FontPath }[];
    positions: { xAdvance: number; yAdvance: number; xOffset: number; yOffset: number }[];
  };
}

interface Run {
  text: string;
  fill?: Paint;
}

interface Glyph {
  x: number;
  y: number;
  path: FontPath;
}

interface ShapedLine {
  advance: number;
  ink_bounds: Rect | null;
  runs: { glyphs: Glyph[]; fill?: Paint }[];
}

interface TextMetrics {
  advance: number;
  ascent: number;
  descent: number;
  ink_bounds: Rect | null;
}

interface TextLayout extends TextMetrics {
  width: number;
  height: number;
  fill: Paint;
  scale: number;
  lines: (ShapedLine & { x: number; baseline: number })[];
}

const layouts = new WeakMap<object, TextLayout>();
const bundledFaces = new Map<string, FontFace>();
const graphemes = new Intl.Segmenter('und', { granularity: 'grapheme' });
const words = new Intl.Segmenter('und', { granularity: 'word' });

function font(face: string, safePath: (path: string) => string): FontFace {
  const bundled = face === 'sans' || face === 'mono';
  const cached = bundledFaces.get(face);
  if (cached) return cached;

  // Both dist/draw/text.js and the CLI bundle find the same shipped assets.
  const base = resolve(__dirname, basename(__dirname) === 'draw' ? '../..' : '..', 'lib/graphics/fonts');
  const filename = bundled ? resolve(base, face === 'sans' ? 'DejaVuSans.ttf' : 'DejaVuSansMono.ttf') : safePath(face);
  if (!['.ttf', '.otf'].includes(extname(filename).toLowerCase())) {
    throw new Error('font expects "sans", "mono", or a local .ttf or .otf path');
  }
  const fontkit: { create(data: Buffer): FontFace } = require('fontkit');
  const loaded = fontkit.create(readFileSync(filename));
  if (typeof loaded.layout !== 'function' || !(loaded.unitsPerEm > 0)) {
    throw new Error('font expects a single OpenType or TrueType face');
  }
  if (bundled) bundledFaces.set(face, loaded);
  return loaded;
}

function union(a: Rect | null, b: Rect): Rect {
  if (!a) return b;
  const x = Math.min(a.x, b.x), y = Math.min(a.y, b.y);
  return { x, y, w: Math.max(a.x + a.w, b.x + b.w) - x, h: Math.max(a.y + a.h, b.y + b.h) - y };
}

function paragraphs(content: RuntimeValue): Run[][] {
  const spans = typeof content === 'string' ? [{ text: content }] : content;
  if (!Array.isArray(spans)) throw new Error('text content expects a string or an array of {text, fill} spans');
  const result: Run[][] = [[]];
  let pendingCR = false;
  for (const span of spans) {
    const input = options(span, 'text span');
    let text = string(input.text, 'span text');
    const fill = input.fill === undefined ? undefined : paint(input.fill);
    if (!text) continue;
    if (pendingCR && text.startsWith('\n')) text = text.slice(1);
    pendingCR = text.endsWith('\r');
    const lines = text.replace(/\r\n?|\u2028|\u2029/gu, '\n').replace(/\t/g, '    ').split('\n');
    for (const [index, part] of lines.entries()) {
      if (index > 0) result.push([]);
      if (part === '') continue;
      const line = result[result.length - 1];
      const previous = line[line.length - 1];
      if (previous && previous.fill === fill) previous.text += part;
      else line.push({ text: part, fill });
    }
  }
  return result;
}

function sliceRuns(runs: Run[], start: number, end: number): Run[] {
  const sliced: Run[] = [];
  let offset = 0;
  for (const run of runs) {
    const next = offset + run.text.length;
    if (next > start && offset < end) {
      sliced.push({ text: run.text.slice(Math.max(0, start - offset), end - offset), fill: run.fill });
    }
    if (next >= end) break;
    offset = next;
  }
  return sliced;
}

function shapeLine(runs: Run[], face: FontFace, scale: number): ShapedLine {
  let penX = 0, penY = 0;
  let bounds: Rect | null = null;
  const shapedRuns = runs.map(({ text, fill }) => {
    const { glyphs, positions } = face.layout(text);
    const positioned: Glyph[] = [];
    for (const [index, glyph] of glyphs.entries()) {
      const { xAdvance, yAdvance, xOffset, yOffset } = positions[index];
      const x = (penX + xOffset) * scale;
      const y = -(penY + yOffset) * scale;
      penX += xAdvance;
      penY += yAdvance;
      const path = glyph.path;
      if (path.commands.length === 0) continue;
      const { minX, minY, maxX, maxY } = path.bbox;
      positioned.push({ x, y, path });
      bounds = union(bounds, { x: x + minX * scale, y: y - maxY * scale, w: (maxX - minX) * scale, h: (maxY - minY) * scale });
    }
    return { fill, glyphs: positioned };
  });
  return { advance: penX * scale, ink_bounds: bounds, runs: shapedRuns };
}

function breakLines(runs: Run[], face: FontFace, scale: number, width: number, wrap: 'none' | 'word' | 'grapheme'): ShapedLine[] {
  const whole = shapeLine(runs, face, scale);
  if (wrap === 'none' || whole.advance <= width) return [whole];

  const text = runs.map(run => run.text).join('');
  const endOf = ({ index, segment }: { index: number; segment: string }) => index + segment.length;
  const clusters = Array.from(graphemes.segment(text), endOf);
  const wordEnds = wrap === 'word' ? new Set(Array.from(words.segment(text), endOf)) : null;
  const lines: ShapedLine[] = [];
  let startIndex = 0;
  while (startIndex < clusters.length) {
    const start = startIndex === 0 ? 0 : clusters[startIndex - 1];
    let longest: ShapedLine | undefined;
    let bestWord: ShapedLine | undefined;
    let next = startIndex, nextWord = startIndex;
    for (let index = startIndex; index < clusters.length; index++) {
      const end = clusters[index];
      const line = shapeLine(sliceRuns(runs, start, end), face, scale);
      if (line.advance > width && longest) break;
      longest = line;
      next = index + 1;
      if (wordEnds?.has(end)) {
        bestWord = line;
        nextWord = next;
      }
      if (line.advance > width) break;
    }
    if (bestWord && next < clusters.length) {
      lines.push(bestWord);
      startIndex = nextWord;
    } else {
      lines.push(longest!);
      startIndex = next;
    }
  }
  return lines;
}

export function createTextLayout(content: RuntimeValue, fontPx: RuntimeValue, input: RuntimeValue | undefined, safePath: (path: string) => string): TextLayout {
  const opts = options(input, 'text layout options');
  const size = positive(fontPx, 'font_px');
  const face = font(string(opts.font ?? 'sans', 'font'), safePath);
  const scale = size / face.unitsPerEm;
  const ascent = face.ascent * scale, descent = Math.abs(face.descent) * scale;
  const lineHeight = positive(opts.line_height ?? ascent + descent + Math.max(0, face.lineGap) * scale, 'line_height');
  const limit = opts.width === undefined ? Infinity : number(opts.width, 'width', 0);
  const wrap = choice(opts.wrap ?? 'none', 'wrap', 'none', 'word', 'grapheme');
  const alignment = alignX(opts.align_x, 'left');
  const fill = paint(opts.fill ?? 'black');
  const shaped = paragraphs(content).flatMap(runs => breakLines(runs, face, scale, limit, wrap));
  const advance = shaped.reduce((max, line) => Math.max(max, line.advance), 0);
  const width = Number.isFinite(limit) ? limit : advance;
  let bounds: Rect | null = null;
  const lines = shaped.map((line, index) => {
    const x = (width - line.advance) * alignment;
    const baseline = ascent + lineHeight * index;
    const ink = line.ink_bounds;
    const ink_bounds = ink && { ...ink, x: x + ink.x, y: baseline + ink.y };
    if (ink_bounds) bounds = union(bounds, ink_bounds);
    return { ...line, x, baseline, ink_bounds };
  });
  const height = ascent + descent + lineHeight * (lines.length - 1);
  return { width, height, ascent, descent, advance, ink_bounds: bounds, lines, scale, fill };
}

export function textMetrics({ advance, ascent, descent, ink_bounds }: TextMetrics) {
  return { advance, ascent, descent, ink_bounds: ink_bounds && { ...ink_bounds } };
}

export function layoutHandle(layout: TextLayout): RuntimeValue {
  const handle = drawObject('DrawTextLayout', {
    ...textMetrics(layout),
    width: layout.width,
    height: layout.height,
    ink_bounds: () => layout.ink_bounds && { ...layout.ink_bounds },
    lines: () => layout.lines.map(({ x, baseline, advance, ink_bounds }) =>
      ({ x, baseline, advance, ink_bounds: ink_bounds && { ...ink_bounds } })),
  });
  layouts.set(handle, layout);
  return handle;
}

const svgCommands: Record<FontPath['commands'][number]['command'], string> = {
  moveTo: 'M', lineTo: 'L', quadraticCurveTo: 'Q', bezierCurveTo: 'C', closePath: 'Z',
};

export function textNode(layout: TextLayout, x: number, y: number, override?: Paint): SceneNode {
  const runs = layout.lines.flatMap(line => line.runs.map(run => {
    const d = run.glyphs.map(glyph => {
      const ox = x + line.x + glyph.x;
      const oy = y + line.baseline + glyph.y;
      return glyph.path.commands.map(({ command, args }) => {
        const coords = args.map((value, index) => index % 2 === 0 ? ox + value * layout.scale : oy - value * layout.scale);
        return svgCommands[command] + coords.join(' ');
      }).join('');
    }).join('');
    return { d, fill: run.fill ?? override ?? layout.fill };
  })).filter(run => run.d !== '');
  return svg => runs.map(run => `<path d="${run.d}" fill="${svg.paint(run.fill)}"/>`).join('');
}

export function drawTextLayout(handle: RuntimeValue, x: RuntimeValue, y: RuntimeValue, input: RuntimeValue | undefined): SceneNode {
  const layout = typeof handle === 'object' && handle !== null ? layouts.get(handle) : undefined;
  if (!layout) throw new Error('draw_text_layout expects a DrawTextLayout');
  const opts = options(input, 'draw_text_layout options');
  const { TEXT_ANCHOR_TOP, TEXT_ANCHOR_BASELINE } = constants;
  const anchor = choice(opts.anchor ?? TEXT_ANCHOR_TOP, 'anchor', TEXT_ANCHOR_TOP, TEXT_ANCHOR_BASELINE);
  const top = number(y, 'y') - (anchor === TEXT_ANCHOR_BASELINE ? layout.lines[0].baseline : 0);
  return textNode(layout, number(x, 'x'), top, opts.fill === undefined ? undefined : paint(opts.fill));
}
