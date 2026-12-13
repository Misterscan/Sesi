import { type RuntimeValue } from '../types';
import { alignX, alignY, choice, constants, number, options, positive, readRect, rect, type Rect } from './values';

export function fitRect(sourceW: RuntimeValue, sourceH: RuntimeValue, x: RuntimeValue, y: RuntimeValue, w: RuntimeValue, h: RuntimeValue, input: RuntimeValue | undefined): Rect {
  const destination = rect(x, y, w, h, 'fit_rect');
  const sourceWidth = positive(sourceW, 'source_w');
  const sourceHeight = positive(sourceH, 'source_h');
  const opts = options(input, 'fit_rect options');
  const { FIT_CONTAIN, FIT_COVER } = constants;
  const fit = choice(opts.fit ?? FIT_CONTAIN, 'fit', FIT_CONTAIN, FIT_COVER);
  const fractionX = alignX(opts.align_x, 'center'), fractionY = alignY(opts.align_y, 'middle');
  const widthRatio = destination.w / sourceWidth, heightRatio = destination.h / sourceHeight;
  const scale = fit === FIT_CONTAIN ? Math.min(widthRatio, heightRatio) : Math.max(widthRatio, heightRatio);
  const width = sourceWidth * scale;
  const height = sourceHeight * scale;
  return rect(destination.x + (destination.w - width) * fractionX, destination.y + (destination.h - height) * fractionY, width, height, 'fitted rectangle');
}

export function insetRect(value: RuntimeValue, insets: RuntimeValue): Rect {
  const area = readRect(value, 'inset_rect');
  const sides = typeof insets === 'number'
    ? { top: insets, right: insets, bottom: insets, left: insets }
    : options(insets, 'insets');
  const top = number(sides.top ?? 0, 'inset top');
  const right = number(sides.right ?? 0, 'inset right');
  const bottom = number(sides.bottom ?? 0, 'inset bottom');
  const left = number(sides.left ?? 0, 'inset left');
  return rect(area.x + left, area.y + top, Math.max(0, area.w - left - right), Math.max(0, area.h - top - bottom), 'inset rectangle');
}
