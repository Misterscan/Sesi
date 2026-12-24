import { mkdtempSync, readFileSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { graphemeSegments } from 'unicode-segmenter/grapheme';

const emojiPresentation = /\p{Emoji_Presentation}|\p{Regional_Indicator}|[0-9#*]\uFE0F?\u20E3|\p{Extended_Pictographic}\uFE0F/u;

export function emojiSegments(text: string): Array<{ text: string; emoji: boolean }> {
  // pkg's small-ICU builds cannot safely use Intl.Segmenter, even when present.
  return Array.from(graphemeSegments(text), ({ segment }) => ({
    text: segment,
    emoji: !segment.includes('\uFE0E') && emojiPresentation.test(segment),
  }));
}

export function hasEmoji(text: string): boolean {
  return emojiSegments(text).some(segment => segment.emoji);
}

const escapeMarkup = (text: string) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;')
  .replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');
let fontFile: string | undefined;

function emojiFontFile(): string {
  if (fontFile) return fontFile;
  const asset = resolve(__dirname, '..', 'lib', 'graphics', 'fonts', 'Noto-COLRv1.ttf');
  // Native font libraries need a real file rather than a pkg snapshot path.
  if (!(process as NodeJS.Process & { pkg?: unknown }).pkg) return fontFile = asset;
  const directory = mkdtempSync(join(tmpdir(), 'sesi-emoji-'));
  fontFile = join(directory, 'Noto-COLRv1.ttf');
  writeFileSync(fontFile, readFileSync(asset));
  const extracted = fontFile;
  process.once('exit', () => {
    try { unlinkSync(extracted); rmdirSync(directory); } catch { /* Best-effort temporary asset cleanup. */ }
  });
  return fontFile;
}

type Sharp = typeof import('sharp');
export interface TextBitmap { data: Buffer; width: number; height: number }

const emojiCache = new Map<string, Promise<TextBitmap>>();

export async function emojiBitmap(sharp: Sharp, text: string, size: number): Promise<TextBitmap> {
  const pixels = Math.max(1, Math.round(size));
  const key = `${pixels}:${text}`;
  let result = emojiCache.get(key);
  if (!result) {
    result = (async () => {
      const { data, info } = await sharp({ text: {
        text: escapeMarkup(text), font: `Noto Color Emoji ${pixels}`, fontfile: emojiFontFile(), rgba: true,
      } }).resize(pixels, pixels, { fit: 'contain', background: '#00000000' })
        .ensureAlpha().raw().toBuffer({ resolveWithObject: true });
      return { data, width: info.width, height: info.height };
    })();
    if (emojiCache.size >= 128) emojiCache.delete(emojiCache.keys().next().value!);
    emojiCache.set(key, result);
    result.catch(() => { if (emojiCache.get(key) === result) emojiCache.delete(key); });
  }
  return result;
}

export interface EmojiLineOptions {
  size: number;
  family: string;
  weight: string | number;
  style: string;
  stretch?: string;
  letterSpacing: number;
}

// Two identically shaped passes keep intrinsic emoji colors separate from text paints.
export async function emojiLine(sharp: Sharp, text: string, options: EmojiLineOptions): Promise<{ text: TextBitmap; emoji: TextBitmap }> {
  const segments = emojiSegments(text);
  const render = async (emoji: boolean): Promise<TextBitmap> => {
    const content = segments.map(segment => {
      const family = segment.emoji ? ' font_family="Noto Color Emoji" weight="normal" style="normal" stretch="normal"' : '';
      // Pango accepts 1..65535; 1 rounds to zero in the RGBA output.
      const alpha = segment.emoji === emoji ? 65535 : 1;
      return `<span${family} alpha="${alpha}">${escapeMarkup(segment.text)}</span>`;
    }).join('');
    const markup = `<span font_family="${escapeMarkup(options.family.replace(/['"]/g, ''))}" weight="${escapeMarkup(String(options.weight))}" style="${escapeMarkup(options.style)}" stretch="${escapeMarkup(options.stretch ?? 'normal')}" letter_spacing="${Math.round(options.letterSpacing * 1024)}" foreground="#ffffff">${content}</span>`;
    const { data, info } = await sharp({ text: {
      text: markup, font: `sans ${options.size}`, fontfile: emojiFontFile(), rgba: true,
    } }).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
    return { data, width: info.width, height: info.height };
  };
  const [normal, emoji] = await Promise.all([render(false), render(true)]);
  // Some color-font backends ignore span alpha for intrinsic color glyphs.
  // Remove their coverage from the text mask before text paints are applied.
  for (let offset = 3; offset < normal.data.length; offset += 4) {
    normal.data[offset] = Math.max(0, normal.data[offset] - emoji.data[offset]);
  }
  return { text: normal, emoji };
}
