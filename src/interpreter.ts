// Tree-walking interpreter for Sesi
import { createNumericHelpers } from './numeric-helpers';
import {
  type Program,
  type Statement,
  type Expression,
  type RuntimeValue,
  Environment,
  type RuntimeFunction,
  ReturnValue,
  BreakException,
  ContinueException,
  type LetStatement,
  type FunctionStatement,
  type MakeStatement,
  type ExpressionStatement,
  type BlockStatement,
  type IfStatement,
  type WhileStatement,
  type ForStatement,
  type ReturnStatement,
  type TryStatement,
  type MemoryStatement,
  type Literal,
  type Identifier,
  type EnvLookupExpression,
  type BinaryOp,
  type UnaryOp,
  type LogicalOp,
  type Assignment,
  type CallExpression,
  type MemberExpression,
  type IndexExpression,
  type ArrayLiteral,
  type ObjectLiteral,
  type PromptExpression,
  type ModelCallExpression,
  type DrawingCallExpression,
  type StructuredOutputExpression,
  type ToolCallExpression,
  type AIRequest,
  type AIResponse,
  type TypeAnnotation,
  SesiRuntimeError,
} from './types';

import { getBuiltins, isTruthy, isEqual, stringify, compareValues, stripPrototypes, ensureSafePath, normalizeStructuredSchema, structuredResponseSchema, type StructuredSchema } from './builtins';
import { normalizeVideoInputs } from './video-input';
import { aiRuntime } from './ai-runtime';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { execFileSync, execSync } from 'child_process';
import { deflateSync } from 'zlib';
import { convert as htmlToPlainText } from 'html-to-text';
import { imageSize } from 'image-size';
import yaml from 'js-yaml';
import { marked } from 'marked';
import TurndownService from 'turndown';
import { estimateTokenCost } from './token-pricing';
import { resolveImageAudioInput } from './image-options';
import { SesiProfiler, formatProfileReport } from './profiler';
import { getRuntimeProperty, setRuntimeProperty } from './native-object';
import { createGameModule } from './game';
import { createMpcModule } from './mpc';
import type { Chunk } from './chunk';
import { documentationSummary, normalizeDocumentation } from './documentation';
import { desugarMakeStatement } from './make';
import { drawingRepairModel, drawingRequest, drawingSource, validateDrawing } from './drawing';
import { RasterAntialias, RasterGradients, RasterLayers, bumpMap, rasterOptions, rasterNumber, subpixelOffsets, fullSubpixelMask, withOpacity, type PixelBuffer, type PixelColor, type Point, type SubpixelMask } from './raster-draw';
import { emojiBitmap, emojiLine, emojiSegments, hasEmoji, type TextBitmap } from './emoji-text';

function getSharp(): typeof import('sharp') {
  // Core Text can fail to load fallback fonts in headless macOS processes.
  if (process.platform === 'darwin') {
    const env = process.env;
    env.PANGOCAIRO_BACKEND ??= 'fontconfig';
    if (env.PANGOCAIRO_BACKEND === 'fontconfig' && env.FONTCONFIG_FILE === undefined && env.FONTCONFIG_PATH === undefined) {
      // Sharp's bundled Fontconfig and Homebrew can use different cache versions.
      const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'sesi-fontconfig-'));
      process.once('exit', () => fs.rmSync(directory, { recursive: true, force: true }));
      const config = path.join(directory, 'fonts.conf');
      const cache = path.join(directory, 'cache').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
      fs.writeFileSync(config, `<?xml version="1.0"?>
<!DOCTYPE fontconfig SYSTEM "urn:fontconfig:fonts.dtd">
<fontconfig>
  <dir>/System/Library/Fonts</dir>
  <dir>/System/Library/Fonts/Supplemental</dir>
  <dir>/Library/Fonts</dir>
  <dir>~/Library/Fonts</dir>
  <dir>/System/Library/AssetsV2/com_apple_MobileAsset_Font8</dir>
  <cachedir>${cache}</cachedir>
  <alias><family>sans-serif</family><prefer><family>Helvetica</family></prefer></alias>
  <alias><family>serif</family><prefer><family>Times</family></prefer></alias>
  <alias><family>monospace</family><prefer><family>Menlo</family></prefer></alias>
</fontconfig>`);
      env.FONTCONFIG_FILE = config;
    }
  }
  return require('sharp');
}

interface PixelPathSubpath {
  points: Array<[number, number]>;
  closed: boolean;
}

const pathToken = /[AaCcHhLlMmQqSsTtVvZz]|[-+]?(?:\d*\.\d+|\d+\.?\d*)(?:[eE][-+]?\d+)?/g;
const commandToken = /^[AaCcHhLlMmQqSsTtVvZz]$/;

function curveSteps(length: number, segmentLength: number): number {
  return Math.min(Math.ceil(2048 / segmentLength), Math.max(8, Math.ceil(length / segmentLength)));
}

function distance(x1: number, y1: number, x2: number, y2: number): number {
  return Math.hypot(x2 - x1, y2 - y1);
}

function arcPoints(
  x1: number, y1: number, x2: number, y2: number,
  radiusX: number, radiusY: number, rotation: number,
  largeArc: boolean, sweep: boolean, segmentLength: number
): Array<[number, number]> {
  let rx = Math.abs(radiusX);
  let ry = Math.abs(radiusY);
  if (rx === 0 || ry === 0 || (x1 === x2 && y1 === y2)) return [[x2, y2]];

  const phi = rotation * Math.PI / 180;
  const cosPhi = Math.cos(phi);
  const sinPhi = Math.sin(phi);
  const dx = (x1 - x2) / 2;
  const dy = (y1 - y2) / 2;
  const x1p = cosPhi * dx + sinPhi * dy;
  const y1p = -sinPhi * dx + cosPhi * dy;
  const radiusScale = Math.sqrt(x1p * x1p / (rx * rx) + y1p * y1p / (ry * ry));
  if (radiusScale > 1) {
    rx *= radiusScale;
    ry *= radiusScale;
  }

  const rx2 = rx * rx;
  const ry2 = ry * ry;
  const numerator = Math.max(0, rx2 * ry2 - rx2 * y1p * y1p - ry2 * x1p * x1p);
  const denominator = rx2 * y1p * y1p + ry2 * x1p * x1p;
  const sign = largeArc === sweep ? -1 : 1;
  const factor = denominator === 0 ? 0 : sign * Math.sqrt(numerator / denominator);
  const cxp = factor * rx * y1p / ry;
  const cyp = -factor * ry * x1p / rx;
  const cx = cosPhi * cxp - sinPhi * cyp + (x1 + x2) / 2;
  const cy = sinPhi * cxp + cosPhi * cyp + (y1 + y2) / 2;

  const ux = (x1p - cxp) / rx;
  const uy = (y1p - cyp) / ry;
  const vx = (-x1p - cxp) / rx;
  const vy = (-y1p - cyp) / ry;
  const startAngle = Math.atan2(uy, ux);
  let sweepAngle = Math.atan2(ux * vy - uy * vx, ux * vx + uy * vy);
  if (!sweep && sweepAngle > 0) sweepAngle -= 2 * Math.PI;
  if (sweep && sweepAngle < 0) sweepAngle += 2 * Math.PI;

  const steps = curveSteps(Math.abs(sweepAngle) * Math.max(rx, ry), segmentLength);
  const points: Array<[number, number]> = [];
  for (let step = 1; step <= steps; step++) {
    const angle = startAngle + sweepAngle * step / steps;
    const px = rx * Math.cos(angle);
    const py = ry * Math.sin(angle);
    points.push([cosPhi * px - sinPhi * py + cx, sinPhi * px + cosPhi * py + cy]);
  }
  points[points.length - 1] = [x2, y2];
  return points;
}

function parsePixelPath(data: string, segmentLength = 4): PixelPathSubpath[] {
  const tokens = data.match(pathToken) ?? [];
  const leftover = data.replace(pathToken, '').replace(/[\s,]/g, '');
  if (leftover) throw new Error(`pixel_path contains an unsupported path token: ${leftover}`);

  const subpaths: PixelPathSubpath[] = [];
  let points: Array<[number, number]> = [];
  let index = 0;
  let command = '';
  let previousCommand = '';
  let x = 0;
  let y = 0;
  let startX = 0;
  let startY = 0;
  let moved = false;
  let cubicControl: [number, number] | null = null;
  let quadraticControl: [number, number] | null = null;

  const readNumber = (): number => {
    const token = tokens[index++];
    if (token === undefined || commandToken.test(token)) {
      throw new Error('pixel_path has an incomplete path command');
    }
    const value = Number(token);
    if (!Number.isFinite(value)) throw new Error('pixel_path expects finite coordinates');
    return value;
  };
  const append = (nextX: number, nextY: number): void => {
    if (points.length === 0) points.push([x, y]);
    points.push([nextX, nextY]);
    x = nextX;
    y = nextY;
  };
  const finish = (closed: boolean): void => {
    if (points.length > 0) subpaths.push({ points, closed });
    points = [];
  };

  while (index < tokens.length) {
    if (commandToken.test(tokens[index])) command = tokens[index++];
    if (!command) throw new Error('pixel_path must begin with M or m');
    const relative = command === command.toLowerCase();
    const kind = command.toUpperCase();
    if (!moved && kind !== 'M') throw new Error('pixel_path must begin with M or m');

    if (kind === 'Z') {
      finish(true);
      x = startX;
      y = startY;
      command = '';
      previousCommand = 'Z';
      cubicControl = null;
      quadraticControl = null;
      continue;
    }

    if (kind === 'M') {
      const nextX = readNumber() + (relative ? x : 0);
      const nextY = readNumber() + (relative ? y : 0);
      finish(false);
      x = nextX;
      y = nextY;
      startX = x;
      startY = y;
      points.push([x, y]);
      moved = true;
      command = relative ? 'l' : 'L';
      previousCommand = 'M';
      cubicControl = null;
      quadraticControl = null;
      continue;
    }

    const originX = x;
    const originY = y;
    if (kind === 'L') {
      append(readNumber() + (relative ? originX : 0), readNumber() + (relative ? originY : 0));
    } else if (kind === 'H') {
      append(readNumber() + (relative ? originX : 0), originY);
    } else if (kind === 'V') {
      append(originX, readNumber() + (relative ? originY : 0));
    } else if (kind === 'Q' || kind === 'T') {
      let controlX = originX;
      let controlY = originY;
      if (kind === 'Q') {
        controlX = readNumber() + (relative ? originX : 0);
        controlY = readNumber() + (relative ? originY : 0);
      } else if ((previousCommand === 'Q' || previousCommand === 'T') && quadraticControl) {
        controlX = 2 * originX - quadraticControl[0];
        controlY = 2 * originY - quadraticControl[1];
      }
      const endX = readNumber() + (relative ? originX : 0);
      const endY = readNumber() + (relative ? originY : 0);
      const steps = curveSteps(distance(originX, originY, controlX, controlY) + distance(controlX, controlY, endX, endY), segmentLength);
      for (let step = 1; step <= steps; step++) {
        const t = step / steps;
        const oneMinusT = 1 - t;
        append(oneMinusT * oneMinusT * originX + 2 * oneMinusT * t * controlX + t * t * endX,
          oneMinusT * oneMinusT * originY + 2 * oneMinusT * t * controlY + t * t * endY);
      }
      quadraticControl = [controlX, controlY];
    } else if (kind === 'C' || kind === 'S') {
      let control1X = originX;
      let control1Y = originY;
      if (kind === 'C') {
        control1X = readNumber() + (relative ? originX : 0);
        control1Y = readNumber() + (relative ? originY : 0);
      } else if ((previousCommand === 'C' || previousCommand === 'S') && cubicControl) {
        control1X = 2 * originX - cubicControl[0];
        control1Y = 2 * originY - cubicControl[1];
      }
      const control2X = readNumber() + (relative ? originX : 0);
      const control2Y = readNumber() + (relative ? originY : 0);
      const endX = readNumber() + (relative ? originX : 0);
      const endY = readNumber() + (relative ? originY : 0);
      const steps = curveSteps(distance(originX, originY, control1X, control1Y)
        + distance(control1X, control1Y, control2X, control2Y) + distance(control2X, control2Y, endX, endY), segmentLength);
      for (let step = 1; step <= steps; step++) {
        const t = step / steps;
        const oneMinusT = 1 - t;
        append(oneMinusT ** 3 * originX + 3 * oneMinusT ** 2 * t * control1X
          + 3 * oneMinusT * t ** 2 * control2X + t ** 3 * endX,
        oneMinusT ** 3 * originY + 3 * oneMinusT ** 2 * t * control1Y
          + 3 * oneMinusT * t ** 2 * control2Y + t ** 3 * endY);
      }
      cubicControl = [control2X, control2Y];
    } else if (kind === 'A') {
      const radiusX = readNumber();
      const radiusY = readNumber();
      const rotation = readNumber();
      const largeArc = readNumber() !== 0;
      const sweep = readNumber() !== 0;
      const endX = readNumber() + (relative ? originX : 0);
      const endY = readNumber() + (relative ? originY : 0);
      for (const point of arcPoints(originX, originY, endX, endY, radiusX, radiusY, rotation, largeArc, sweep, segmentLength)) {
        append(point[0], point[1]);
      }
    }

    previousCommand = kind;
    if (kind !== 'C' && kind !== 'S') cubicControl = null;
    if (kind !== 'Q' && kind !== 'T') quadraticControl = null;
  }
  finish(false);
  return subpaths;
}

export interface BundledBytecodeModule {
  id: string;
  chunk: Chunk;
  exports: string[];
  runtimeExports?: Map<string, RuntimeValue>;
}

export class Interpreter {
  private globalEnv: Environment;
  private currentEnv: Environment;
  private prompts: Map<string, string> = new Map();
  private memory: Map<string, string> = new Map();
  public modelAliases: Map<string, string> = new Map();
  public customTools: Map<string, { fn: RuntimeFunction; description?: string }> = new Map();
  public customToolParent?: Interpreter;
  public modelUsageState: { lastModelUsage: RuntimeValue };
  private profiler: SesiProfiler;
  private deadlineAt?: number;
  private timeoutMs?: number;
  public exports: Map<string, RuntimeValue> = new Map();
  private scriptDir: string | undefined;
  private bytecodeModules?: Map<string, BundledBytecodeModule>;
  private bytecodeModuleId?: string;

  public safeMode: boolean = true;
  public allowLocalFs: boolean = false;
  public allowedPaths: string[] = [];
  public filesystemRoots?: string[];
  public packagedGame: boolean = false;
  public encrypt: boolean = false;
  public decrypt: boolean = false;
  public password: string = '';
  public raw: boolean = false;
  public args: string[] = [];

  constructor(scriptDir?: string, options?: { safeMode?: boolean; allowLocalFs?: boolean; allowedPaths?: string[]; filesystemRoots?: string[]; packagedGame?: boolean; encrypt?: boolean; decrypt?: boolean; password?: string; raw?: boolean; args?: string[]; profile?: boolean; timeoutMs?: number; deadlineAt?: number; modelUsageState?: { lastModelUsage: RuntimeValue }; bytecodeModules?: Map<string, BundledBytecodeModule>; bytecodeModuleId?: string }) {
    this.modelUsageState = options?.modelUsageState || { lastModelUsage: null };
    this.safeMode = options?.safeMode ?? (process.env.SESI_SAFE_MODE !== 'false');
    this.allowLocalFs = options?.allowLocalFs ?? (process.env.SESI_LOCAL_FS === 'true');
    this.raw = options?.raw ?? false;
    this.allowedPaths = options?.allowedPaths || [process.cwd()];
    this.filesystemRoots = options?.filesystemRoots?.map(root => path.resolve(root));
    this.packagedGame = options?.packagedGame === true;
    this.encrypt = options?.encrypt ?? false;
    this.decrypt = options?.decrypt ?? false;
    this.password = options?.password ?? (process.env.SESI_PASSWORD ?? '');
    this.args = options?.args || [];
    this.timeoutMs = options?.timeoutMs;
    this.deadlineAt = options?.deadlineAt ?? (this.timeoutMs ? Date.now() + this.timeoutMs : undefined);
    this.profiler = new SesiProfiler(options?.profile === true);
    if (scriptDir && !this.allowedPaths.includes(scriptDir)) {
      this.allowedPaths.push(scriptDir);
    }
    if (this.safeMode) {
      this.allowLocalFs = false;
    }

    this.globalEnv = new Environment();
    this.currentEnv = this.globalEnv;
    this.scriptDir = scriptDir;
    this.bytecodeModules = options?.bytecodeModules;
    this.bytecodeModuleId = options?.bytecodeModuleId;

    // Add command-line arguments
    this.globalEnv.define('args', this.args);

    // Add built-in functions
    const builtins = getBuiltins(this);
    for (const [name, fn] of builtins) {
      this.globalEnv.define(name, fn);
    }
  }

  public recordModelUsage(
    model: string,
    usage?: Partial<NonNullable<AIResponse['usage']>>,
    cached: boolean = false,
  ): void {
    const inputTokens = Math.max(0, Math.floor(usage?.inputTokens ?? 0));
    const outputTokens = Math.max(0, Math.floor(usage?.outputTokens ?? 0));
    const thinkingTokens = Math.max(0, Math.floor(usage?.thinkingTokens ?? 0));
    const billableOutputTokens = outputTokens + thinkingTokens;
    const imageOutputTokens = usage?.imageOutputTokens ?? outputTokens;
    const estimate = estimateTokenCost(model, inputTokens, billableOutputTokens, undefined, usage?.imageInputTokens, imageOutputTokens);
    this.modelUsageState.lastModelUsage = {
      model: String(model).replace(/^models\//, ''),
      input_tokens: inputTokens,
      image_input_tokens: Math.min(inputTokens, Math.max(0, Math.floor(usage?.imageInputTokens ?? 0))),
      output_tokens: outputTokens,
      thinking_tokens: thinkingTokens,
      billable_output_tokens: billableOutputTokens,
      total_tokens: inputTokens + billableOutputTokens,
      cached,
      input_rate_per_million: estimate?.inputPerMillion ?? null,
      image_input_rate_per_million: estimate?.imageInputPerMillion ?? null,
      output_rate_per_million: estimate?.outputPerMillion ?? null,
      input_cost_usd: estimate?.inputCostUsd ?? null,
      output_cost_usd: estimate?.outputCostUsd ?? null,
      total_cost_usd: estimate?.totalCostUsd ?? null,
      pricing_source: estimate?.source ?? null,
      pricing_as_of: estimate?.asOf ?? null,
    };
  }

  public recordMediaUsage(
    model: string,
    mediaType: 'image' | 'video',
    usage?: Partial<NonNullable<AIResponse['usage']>>,
    cached: boolean = false,
    imageCount: number = 1,
  ): void {
    if (usage) {
      this.recordModelUsage(model, usage, cached);
    } else {
      this.modelUsageState.lastModelUsage = {
        model: String(model).replace(/^models\//, ''),
        input_tokens: null,
        image_input_tokens: null,
        output_tokens: null,
        thinking_tokens: null,
        billable_output_tokens: null,
        total_tokens: null,
        cached,
        input_rate_per_million: null,
        image_input_rate_per_million: null,
        output_rate_per_million: null,
        input_cost_usd: null,
        output_cost_usd: null,
        total_cost_usd: null,
        pricing_source: null,
        pricing_as_of: null,
      };
    }
    (this.modelUsageState.lastModelUsage as any).media_type = mediaType;
    (this.modelUsageState.lastModelUsage as any).generated_images = mediaType === 'image' ? imageCount : 0;
    (this.modelUsageState.lastModelUsage as any).generated_videos = mediaType === 'video' ? 1 : 0;
  }

  public getScriptDirectory(): string | undefined {
    return this.scriptDir;
  }

  public async invokeNativeCallback(
    fn: RuntimeFunction,
    args: RuntimeValue[],
    synchronous: boolean = false,
  ): Promise<RuntimeValue> {
    if (synchronous && fn.isAsync) {
      throw new SesiRuntimeError(
        'AsyncCallbackError',
        `Callback "${fn.name || '<anonymous>'}" must be synchronous for this event.`,
      );
    }
    const ownerVm = fn.ownerVm as { invokeNativeCallback?: (callback: RuntimeFunction, values: RuntimeValue[], sync: boolean) => Promise<RuntimeValue> } | undefined;
    if (ownerVm?.invokeNativeCallback) return ownerVm.invokeNativeCallback(fn, args, synchronous);
    return this.callSesiFunction(fn, args);
  }

  public getLastModelUsage(): RuntimeValue {
    return this.modelUsageState.lastModelUsage;
  }

  public getProfiler(): SesiProfiler {
    return this.profiler;
  }

  public getDeadlineAt(): number | undefined {
    return this.deadlineAt;
  }

  public getTimeoutMs(): number | undefined {
    return this.timeoutMs;
  }

  public checkTimeout(line?: number): void {
    if (this.deadlineAt !== undefined && Date.now() > this.deadlineAt) {
      throw new SesiRuntimeError(
        'TimeoutError',
        `Execution timed out after ${this.timeoutMs ?? 0}ms`,
        { timeout_ms: this.timeoutMs ?? null },
        line,
        1,
      );
    }
  }

  /**
   * Resolves a local module path by searching in priority order:
   *   1. Relative to the script's own directory (if known)
   *   2. Relative to the current working directory
   *   3. Each directory listed in the SESI_PATH environment variable (colon/semicolon separated)
   *   4. The global Sesi library directory: ~/.sesi/lib
   */
  private resolveModulePath(source: string): string | null {
    const fs = require('fs');
    const path = require('path');
    const os = require('os');

    let filePath = source;
    const hasExtension = filePath.endsWith('.sesi');
    if (!hasExtension) filePath += '.sesi';

    const searchDirs: string[] = [];

    // 1. Script's own directory
    if (this.scriptDir) searchDirs.push(this.scriptDir);

    // 2. Current working directory
    searchDirs.push(process.cwd());

    // 3. Local third-party modules: ./sesi_modules
    searchDirs.push(path.join(process.cwd(), 'sesi_modules'));

    // 4. SESI_PATH environment variable (semicolon or colon separated)
    if (this.safeMode !== true) {
      const sesiPath = process.env.SESI_PATH || '';
      if (sesiPath) {
        const sep = process.platform === 'win32' ? ';' : ':';
        sesiPath.split(sep).filter(Boolean).forEach(p => searchDirs.push(p));
      }
    }

    // 5. Global library: ~/.sesi/lib
    if (this.safeMode !== true) {
      searchDirs.push(path.join(os.homedir(), '.sesi', 'lib'));
    }

    for (const dir of searchDirs) {
      // 1. Try directly as file
      const resolvedFile = path.resolve(dir, filePath);
      if (fs.existsSync(resolvedFile) && !fs.statSync(resolvedFile).isDirectory()) {
        return resolvedFile;
      }

      // 2. If it did not have an extension, try resolving as a directory module
      if (!hasExtension) {
        const dirPath = path.resolve(dir, source);
        if (fs.existsSync(dirPath) && fs.statSync(dirPath).isDirectory()) {
          const indexSesi = path.join(dirPath, 'index.sesi');
          if (fs.existsSync(indexSesi) && !fs.statSync(indexSesi).isDirectory()) {
            return indexSesi;
          }
          const mainSesi = path.join(dirPath, 'main.sesi');
          if (fs.existsSync(mainSesi) && !fs.statSync(mainSesi).isDirectory()) {
            return mainSesi;
          }
        }
      }
    }

    return null;
  }

  private resolveDirectoryPath(source: string): string | null {
    const fs = require('fs');
    const path = require('path');
    const os = require('os');
    const searchDirs: string[] = [];
    if (this.scriptDir) searchDirs.push(this.scriptDir);
    searchDirs.push(process.cwd());
    searchDirs.push(path.join(process.cwd(), 'sesi_modules'));
    if (this.safeMode !== true) {
      const sesiPath = process.env.SESI_PATH || '';
      if (sesiPath) {
        const sep = process.platform === 'win32' ? ';' : ':';
        sesiPath.split(sep).filter(Boolean).forEach((p: string) => searchDirs.push(p));
      }
      searchDirs.push(path.join(os.homedir(), '.sesi', 'lib'));
    }
    for (const dir of searchDirs) {
      const dirPath = path.resolve(dir, source);
      if (fs.existsSync(dirPath) && fs.statSync(dirPath).isDirectory()) {
        return dirPath;
      }
    }
    return null;
  }

  async interpret(program: Program): Promise<void> {
    try {
      for (const statement of program.statements) {
        this.checkTimeout((statement as any).line);
        await this.executeStatement(statement);
      }
    } finally {
      if (this.profiler.enabled && this.profiler.hasData()) {
        console.log(formatProfileReport(this.profiler));
      }
    }
  }

  private rethrowWithContext(error: unknown, line?: number): never {
    if (error instanceof SesiRuntimeError) {
      if (line !== undefined && error.line === undefined) {
        error.line = line;
      }
      if (error.column === undefined) {
        error.column = 1;
      }
      if (line !== undefined) {
        error.stackTrace.push(`line ${line}`);
      }
      throw error;
    }

    if (error instanceof Error) {
      throw new SesiRuntimeError(
        'RuntimeError',
        error.message,
        null,
        line,
        1,
        undefined,
        line !== undefined ? [`line ${line}`] : [],
      );
    }

    throw new SesiRuntimeError(
      'RuntimeError',
      String(error),
      null,
      line,
      1,
      undefined,
      line !== undefined ? [`line ${line}`] : [],
    );
  }

  public setModelAlias(alias: string, modelName: string): void {
    const aliasKey = alias.trim();
    const modelValue = modelName.trim();
    if (!aliasKey) {
      throw new Error('Model alias cannot be empty');
    }
    if (!modelValue) {
      throw new Error('Model name cannot be empty');
    }
    this.modelAliases.set(aliasKey, modelValue);
    this.customToolParent?.setModelAlias(aliasKey, modelValue);
  }

  public getModelAlias(alias: string): string | undefined {
    return this.modelAliases.get(alias) || this.customToolParent?.getModelAlias(alias);
  }

  public hasModelAlias(alias: string): boolean {
    return this.modelAliases.has(alias) || (this.customToolParent?.hasModelAlias(alias) ?? false);
  }

  public resolveModelName(name: string): string {
    let current = name;
    const seen = new Set<string>();

    while (this.hasModelAlias(current)) {
      if (seen.has(current)) {
        throw new Error(`Model alias cycle detected for "${name}"`);
      }
      seen.add(current);
      current = this.getModelAlias(current)!;
    }

    return current;
  }

  public defineCustomTool(name: string, fn: RuntimeFunction, description?: string): void {
    const toolName = name.trim();
    if (!toolName) {
      throw new Error('Tool name cannot be empty');
    }
    this.customTools.set(toolName, { fn, description: description?.trim() || undefined });
    this.customToolParent?.defineCustomTool(toolName, fn, description);
  }

  public getCustomTool(name: string): RuntimeFunction | null {
    return this.customTools.get(name)?.fn || this.customToolParent?.getCustomTool(name) || null;
  }

  public getCustomToolDefinition(name: string): { fn: RuntimeFunction; description?: string } | null {
    return this.customTools.get(name) || this.customToolParent?.getCustomToolDefinition(name) || null;
  }

  public listCustomToolNames(): string[] {
    const names = new Set(this.customTools.keys());
    if (this.customToolParent) {
      for (const n of this.customToolParent.listCustomToolNames()) {
        names.add(n);
      }
    }
    return Array.from(names);
  }

  private typeAnnotationToToolSchema(annotation?: TypeAnnotation): Record<string, any> {
    if (!annotation) return {};

    switch (annotation.type) {
      case 'PrimitiveType':
        if (annotation.name === 'bool') return { type: 'boolean' };
        if (annotation.name === 'any') return {};
        return { type: annotation.name };
      case 'ArrayType':
        return { type: 'array', items: this.typeAnnotationToToolSchema(annotation.elementType) };
      case 'ObjectType':
        return { type: 'object', additionalProperties: this.typeAnnotationToToolSchema(annotation.valueType) };
      case 'UnionType':
        return { anyOf: annotation.types.map(type => this.typeAnnotationToToolSchema(type)) };
      case 'OptionalType':
        return { anyOf: [this.typeAnnotationToToolSchema(annotation.baseType), { type: 'null' }] };
    }
  }

  private customToolDeclaration(name: string, definition: { fn: RuntimeFunction; description?: string }): Record<string, any> {
    const properties: Record<string, any> = Object.create(null);
    const required: string[] = [];

    for (const parameter of definition.fn.params) {
      properties[parameter.name] = this.typeAnnotationToToolSchema(parameter.type);
      if (!parameter.defaultValue && parameter.type?.type !== 'OptionalType') {
        required.push(parameter.name);
      }
    }

    return {
      name,
      description: definition.description || `Call the ${name} Sesi function.`,
      parameters: {
        type: 'object',
        properties,
        ...(required.length > 0 ? { required } : {}),
        additionalProperties: false,
      },
    };
  }

  private modelToolName(tool: any): string | null {
    if (!tool || typeof tool !== 'object') return null;
    if (typeof tool.name === 'string') return tool.name;
    if (tool.function && typeof tool.function.name === 'string') return tool.function.name;
    return null;
  }

  private resolveModelTools(configured: RuntimeValue): {
    schemas: any[];
    executors: Map<string, RuntimeFunction>;
  } {
    const schemas: any[] = [];
    const executors = new Map<string, RuntimeFunction>();
    const selected = configured === true
      ? this.listCustomToolNames()
      : Array.isArray(configured)
        ? configured
        : [];

    for (const entry of selected) {
      if (typeof entry === 'string') {
        const definition = this.getCustomToolDefinition(entry);
        if (!definition) throw new Error(`Tool not found: ${entry}`);
        schemas.push(this.customToolDeclaration(entry, definition));
        executors.set(entry, definition.fn);
        continue;
      }

      if (entry && typeof entry === 'object' && (entry as any).type === 'function' && typeof (entry as any).name === 'string') {
        const fn = entry as RuntimeFunction;
        const registered = Array.from(this.customTools.entries()).find(([, definition]) => definition.fn === fn)
          || (this.customToolParent ? Array.from(this.customToolParent.customTools.entries()).find(([, definition]) => definition.fn === fn) : undefined);
        const toolName = registered?.[0] || fn.name;
        const definition = registered?.[1] || { fn };
        schemas.push(this.customToolDeclaration(toolName, definition));
        executors.set(toolName, fn);
        continue;
      }

      schemas.push(entry);
      const toolName = this.modelToolName(entry);
      if (toolName) {
        const definition = this.getCustomToolDefinition(toolName);
        if (definition) executors.set(toolName, definition.fn);
      }

      const declarations = (entry as any)?.functionDeclarations;
      if (Array.isArray(declarations)) {
        for (const declaration of declarations) {
          const declarationName = this.modelToolName(declaration);
          if (!declarationName) continue;
          const definition = this.getCustomToolDefinition(declarationName);
          if (definition) executors.set(declarationName, definition.fn);
        }
      }
    }

    return { schemas, executors };
  }

  private assertAutomatedToolIsSafe(requestedName: string, fn: RuntimeFunction): void {
    const sensitiveBuiltins = ['exec', 'run', 'spawn', 'python', 'js', 'ffmpeg', 'gif', 'video'];
    const functionName = fn.name || requestedName;
    if (sensitiveBuiltins.includes(requestedName)) {
      throw new Error(`Security Violation: Automated execution of sensitive tool "${requestedName}" is forbidden.`);
    }
    if (sensitiveBuiltins.includes(functionName)) {
      throw new Error(`Security Violation: Automated execution of sensitive tool "${functionName}" is forbidden.`);
    }
  }

  private async executeAutomatedTool(name: string, fn: RuntimeFunction, rawArgs: RuntimeValue): Promise<RuntimeValue> {
    this.assertAutomatedToolIsSafe(name, fn);

    let args: RuntimeValue[];
    if (Array.isArray(rawArgs)) {
      args = rawArgs;
    } else if (rawArgs && typeof rawArgs === 'object') {
      const supplied = rawArgs as Record<string, RuntimeValue>;
      const knownParameters = new Set(fn.params.map(parameter => parameter.name));
      const unknown = Object.keys(supplied).filter(key => !knownParameters.has(key));
      if (unknown.length > 0) {
        throw new Error(`Tool "${name}" received unknown argument${unknown.length === 1 ? '' : 's'}: ${unknown.join(', ')}`);
      }

      args = [];
      for (const parameter of fn.params) {
        if (Object.prototype.hasOwnProperty.call(supplied, parameter.name)) {
          args.push(supplied[parameter.name]);
        } else if (parameter.defaultValue) {
          args.push(await this.evaluateExpression(parameter.defaultValue));
        } else if (parameter.type?.type === 'OptionalType') {
          args.push(null);
        } else {
          throw new Error(`Tool "${name}" is missing required argument: ${parameter.name}`);
        }
      }
    } else if (fn.params.length === 0 && (rawArgs === null || rawArgs === undefined)) {
      args = [];
    } else if (fn.params.length === 1) {
      args = [rawArgs];
    } else {
      throw new Error(`Tool "${name}" arguments must be an object or array`);
    }

    const result = await this.callSesiFunction(fn, args);
    if (result && typeof result === 'object' && (result as any).type === 'promise') {
      return await (result as any).promise;
    }
    return result;
  }

  private parseModelToolCall(response: AIResponse): { name: string; args: RuntimeValue; callId?: string } {
    let parsed: any;
    try {
      parsed = JSON.parse(response.text);
    } catch {
      throw new Error('Model returned an invalid tool call payload');
    }

    if (!parsed || typeof parsed !== 'object' || typeof parsed.name !== 'string' || parsed.name.trim() === '') {
      throw new Error('Model returned a tool call without a valid name');
    }

    return {
      name: parsed.name,
      args: parsed.args ?? parsed.arguments ?? Object.create(null),
      callId: typeof parsed.call_id === 'string' ? parsed.call_id : undefined,
    };
  }

  private toolResultText(value: RuntimeValue): string {
    try {
      const serialized = JSON.stringify(value);
      if (serialized !== undefined) return serialized;
    } catch {
      // Fall back to Sesi's display representation for non-JSON runtime values.
    }
    return stringify(value);
  }

  public async callModelWithOrchestration(
    request: AIRequest,
    configuredTools: RuntimeValue = request.tools as any,
    maxToolCalls: number = 8,
  ): Promise<AIResponse> {
    const { schemas, executors } = this.resolveModelTools(configuredTools);
    const boundedMaxToolCalls = Number.isFinite(maxToolCalls) && maxToolCalls >= 0
      ? Math.floor(maxToolCalls)
      : 8;
    const originalPrompt = request.prompt;
    const transcript: string[] = [];
    let executedToolCalls = 0;
    let inputTokens = 0;
    let outputTokens = 0;
    let thinkingTokens = 0;
    let allCached = true;

    while (true) {
      const response = await aiRuntime.callModel({
        ...request,
        prompt: transcript.length === 0
          ? originalPrompt
          : `${originalPrompt}\n\nSesi executed the requested tools. Use the results below to continue the task. Call another available tool only if needed.\n${transcript.join('\n')}`,
        tools: schemas.length > 0 ? schemas : undefined,
      });

      inputTokens += response.usage?.inputTokens ?? 0;
      outputTokens += response.usage?.outputTokens ?? 0;
      thinkingTokens += response.usage?.thinkingTokens ?? 0;
      allCached = allCached && response.cached === true;

      if (response.finishReason !== 'TOOL_CALL') {
        return {
          ...response,
          cached: allCached,
          usage: { inputTokens, outputTokens, thinkingTokens },
        };
      }

      const toolCall = this.parseModelToolCall(response);
      const fn = executors.get(toolCall.name);
      if (!fn) {
        return {
          ...response,
          cached: allCached,
          usage: { inputTokens, outputTokens, thinkingTokens },
        };
      }
      if (executedToolCalls >= boundedMaxToolCalls) {
        throw new Error(`Automatic tool orchestration exceeded the limit of ${boundedMaxToolCalls} tool calls`);
      }

      const result = await this.executeAutomatedTool(toolCall.name, fn, toolCall.args);
      executedToolCalls++;
      transcript.push(JSON.stringify({
        tool: toolCall.name,
        ...(toolCall.callId ? { call_id: toolCall.callId } : {}),
        result: this.toolResultText(result),
      }));
    }
  }

  public async executeStatement(statement: Statement): Promise<RuntimeValue> {
    this.checkTimeout((statement as any).line);
    const profileName = `statement:${statement.type}`;
    try {
      return await this.profiler.timeAsync(profileName, async () => {
        if (process.env.SESI_DEBUG === '1') {
          const lineInfo = (statement as any).line !== undefined ? ` line ${(statement as any).line}` : '';
          console.log(`[DEBUG] Executing ${statement.type}${lineInfo}`);
        }
        switch (statement.type) {
          case 'LetStatement':
            await this.executeLet(statement);
            return null;
          case 'FunctionStatement':
            this.executeFunction(statement);
            return null;
          case 'MakeStatement':
            this.executeMake(statement);
            return null;
          case 'ExpressionStatement':
            return await this.executeExpression(statement);
          case 'BlockStatement':
            await this.executeBlock(statement, new Environment(this.currentEnv));
            return null;
          case 'IfStatement':
            await this.executeIf(statement);
            return null;
          case 'WhileStatement':
            await this.executeWhile(statement);
            return null;
          case 'ForStatement':
            await this.executeFor(statement);
            return null;
          case 'ReturnStatement':
            throw new ReturnValue(
              (statement).value
                ? await this.evaluateExpression((statement).value)
                : null
            );
          case 'BreakStatement':
            throw new BreakException();
          case 'ContinueStatement':
            throw new ContinueException();
          case 'TryStatement':
            await this.executeTry(statement);
            return null;
          case 'MemoryStatement':
            await this.executeMemory(statement);
            return null;
          case 'ImportStatement':
            await this.executeImport(statement);
            return null;
          case 'AllowStatement':
            await this.executeAllow(statement);
            return null;
          case 'ExportStatement':
            await this.executeExport(statement);
            return null;
        }
        return null;
      });
    } catch (error) {
      if (error instanceof ReturnValue || error instanceof BreakException || error instanceof ContinueException) {
        throw error;
      }
      this.rethrowWithContext(error, (statement as any).line);
    }
  }

  private async executeLet(stmt: LetStatement): Promise<void> {
    const value = stmt.value ? await this.evaluateExpression(stmt.value) : null;
    this.currentEnv.define(stmt.name, value);
  }

  private executeFunction(stmt: FunctionStatement): void {
    const fn: RuntimeFunction = {
      type: 'function',
      name: stmt.name,
      params: stmt.parameters,
      body: stmt.body,
      closure: this.currentEnv,
      documentation: normalizeDocumentation(stmt.leadingComments),
      isAsync: stmt.isAsync,
    };
    this.currentEnv.define(stmt.name, fn);
  }

  private executeMake(stmt: MakeStatement): void {
    this.executeFunction(desugarMakeStatement(stmt));
  }

  private async executeExpression(stmt: ExpressionStatement): Promise<RuntimeValue> {
    return await this.evaluateExpression(stmt.expression);
  }

  private async executeBlock(block: BlockStatement, env: Environment): Promise<void> {
    const previous = this.currentEnv;
    this.currentEnv = env;

    try {
      for (const statement of block.statements) {
        await this.executeStatement(statement);
      }
    } finally {
      this.currentEnv = previous;
    }
  }

  private async executeTry(stmt: TryStatement): Promise<void> {
    try {
      await this.executeBlock(stmt.tryBlock, new Environment(this.currentEnv));
    } catch (e) {
      if (e instanceof BreakException || e instanceof ContinueException || e instanceof ReturnValue) {
        throw e;
      }
      const catchEnv = new Environment(this.currentEnv);
      catchEnv.define(stmt.catchParameter, this.normalizeCaughtError(e));
      await this.executeBlock(stmt.catchBlock, catchEnv);
    } finally {
      if (stmt.finallyBlock) {
        await this.executeBlock(stmt.finallyBlock, new Environment(this.currentEnv));
      }
    }
  }

  private normalizeCaughtError(error: unknown): RuntimeValue {
    if (error instanceof SesiRuntimeError) {
      return error.toRuntimeObject();
    }
    if (error instanceof Error) {
      return error.message;
    }
    return String(error);
  }

  private async executeIf(stmt: IfStatement): Promise<void> {
    const condition = await this.evaluateExpression(stmt.condition);
    if (isTruthy(condition)) {
      await this.executeBlock(stmt.thenBranch, new Environment(this.currentEnv));
    } else if (stmt.elseBranch) {
      if (stmt.elseBranch.type === 'BlockStatement') {
        await this.executeBlock(stmt.elseBranch, new Environment(this.currentEnv));
      } else {
        await this.executeStatement(stmt.elseBranch);
      }
    }
  }

  private async executeWhile(stmt: WhileStatement): Promise<void> {
    while (isTruthy(await this.evaluateExpression(stmt.condition))) {
      this.checkTimeout(stmt.line);
      try {
        await this.executeBlock(stmt.body, new Environment(this.currentEnv));
      } catch (e) {
        if (e instanceof BreakException) {
          break;
        }
        if (e instanceof ContinueException) {
          continue;
        }
        throw e;
      }
    }
  }

  private async executeFor(stmt: ForStatement): Promise<void> {
    const forEnv = new Environment(this.currentEnv);
    const previous = this.currentEnv;
    this.currentEnv = forEnv;

    try {
      if (stmt.iterable) {
        // for x in array
        const iterable = await this.evaluateExpression(stmt.iterable);
        if (Array.isArray(iterable)) {
          for (const item of iterable) {
            this.checkTimeout(stmt.line);
            this.currentEnv.define(stmt.variable, item);
            try {
              await this.executeBlock(stmt.body, new Environment(this.currentEnv));
            } catch (e) {
              if (e instanceof BreakException) {
                break;
              }
              if (e instanceof ContinueException) {
                continue;
              }
              throw e;
            }
          }
        }
      } else if (stmt.start && stmt.end) {
        // for x = 0 to 10
        const start = await this.evaluateExpression(stmt.start);
        const end = await this.evaluateExpression(stmt.end);

        if (typeof start === 'number' && typeof end === 'number') {
          for (let i = start; i < end; i++) {
            this.checkTimeout(stmt.line);
            this.currentEnv.define(stmt.variable, i);
            try {
              await this.executeBlock(stmt.body, new Environment(this.currentEnv));
            } catch (e) {
              if (e instanceof BreakException) {
                break;
              }
              if (e instanceof ContinueException) {
                continue;
              }
              throw e;
            }
          }
        }
      }
    } finally {
      this.currentEnv = previous;
    }
  }

  private async executeMemory(stmt: MemoryStatement): Promise<void> {
    const value = stmt.initialValue ? await this.evaluateExpression(stmt.initialValue) : '';
    const stringValue = stringify(value);
    aiRuntime.initializeMemory(stmt.name, stringValue);
    const compacted = await this.compactMemoryBinding(stmt.name, stringValue, false);
    this.currentEnv.define(stmt.name, compacted);
  }

  private async compactMemoryBinding(name: string, content: string, updateRuntime: boolean = true): Promise<string> {
    if (updateRuntime) aiRuntime.updateMemory(name, content);
    const result = await aiRuntime.autoTrimMemory(name);
    this.memory.set(name, result.text);
    if (result.summarized && result.summaryModel && result.usage) {
      this.recordModelUsage(result.summaryModel, result.usage, false);
    }
    return result.text;
  }

  public async evaluateExpression(expr: Expression): Promise<RuntimeValue> {
    this.checkTimeout((expr as any).line);
    try {
      switch (expr.type) {
        case 'Literal':
          return (expr).value;

        case 'Identifier':
          return this.currentEnv.get((expr).name);

        case 'EnvLookupExpression':
          return process.env[(expr as import('./types').EnvLookupExpression).variableName] ?? null;

        case 'BinaryOp':
          return await this.evaluateBinaryOp(expr);

        case 'UnaryOp':
          return await this.evaluateUnaryOp(expr);

        case 'LogicalOp':
          return await this.evaluateLogicalOp(expr);

        case 'Assignment':
          return await this.evaluateAssignment(expr);

        case 'CallExpression':
          return await this.evaluateCall(expr);

        case 'MemberExpression':
          return await this.evaluateMember(expr);

        case 'IndexExpression':
          return await this.evaluateIndex(expr);

        case 'ArrayLiteral':
          return await this.evaluateArray(expr);

        case 'ObjectLiteral':
          return await this.evaluateObject(expr);

        case 'PromptExpression':
          return await this.evaluatePrompt(expr);

        case 'ImageCallExpression':
          return await this.evaluateImageCall(expr as import('./types').ImageCallExpression);

        case 'VideoCallExpression':
          return await this.evaluateVideoCall(expr as import('./types').VideoCallExpression);

        case 'ModelCallExpression':
          return await this.evaluateModelCall(expr);
        case 'DrawingCallExpression':
          return await this.evaluateDrawingCall(expr);

        case 'StructuredOutputExpression':
          return await this.evaluateStructuredOutput(expr);

        case 'ToolCallExpression':
          return await this.evaluateToolCall(expr);

        case 'ConvertExpression':
          return await this.evaluateConvert(expr as import('./types').ConvertExpression);

        case 'AwaitExpression':
          return await this.evaluateAwait(expr as import('./types').AwaitExpression);

        default:
          return null;
      }
    } catch (error) {
      this.rethrowWithContext(error, (expr as any).line);
    }
  }

  private async evaluateBinaryOp(expr: BinaryOp): Promise<RuntimeValue> {
    const left = await this.evaluateExpression(expr.left);
    const right = await this.evaluateExpression(expr.right);

    switch (expr.operator) {
      case '+':
        if (Array.isArray(left) && Array.isArray(right)) {
          return [...left, ...right];
        }
        if (Array.isArray(left)) {
          return [...left, right];
        }
        if (typeof left === 'string' || typeof right === 'string') {
          return stringify(left) + stringify(right);
        }
        return (left as number) + (right as number);
      case '-':
        return (left as number) - (right as number);
      case '*':
        return (left as number) * (right as number);
      case '/':
        return (left as number) / (right as number);
      case '%':
        return (left as number) % (right as number);
      case '==':
        return isEqual(left, right);
      case '!=':
        return !isEqual(left, right);
      case '<':
        return compareValues(left, right) < 0;
      case '<=':
        return compareValues(left, right) <= 0;
      case '>':
        return compareValues(left, right) > 0;
      case '>=':
        return compareValues(left, right) >= 0;
      default:
        return null;
    }
  }

  private async evaluateUnaryOp(expr: UnaryOp): Promise<RuntimeValue> {
    const operand = await this.evaluateExpression(expr.operand);

    switch (expr.operator) {
      case '-':
        return -(operand as number);
      case '!':
        return !isTruthy(operand);
      default:
        return null;
    }
  }

  private async evaluateLogicalOp(expr: LogicalOp): Promise<RuntimeValue> {
    const left = await this.evaluateExpression(expr.left);

    if (expr.operator === '||') {
      if (isTruthy(left)) return left;
      return await this.evaluateExpression(expr.right);
    } else {
      // &&
      if (!isTruthy(left)) return left;
      return await this.evaluateExpression(expr.right);
    }
  }

  private async evaluateAssignment(expr: Assignment): Promise<RuntimeValue> {
    const value = await this.evaluateExpression(expr.right);

    const isDangerousKey = (key: string): boolean => {
      return key === '__proto__' || key === 'prototype' || key === 'constructor' ||
             key === '__defineGetter__' || key === '__defineSetter__' ||
             key === '__lookupGetter__' || key === '__lookupSetter__';
    };

    if (expr.left.type === 'Identifier') {
      const name = (expr.left).name;
      if (this.memory.has(name)) {
        const stringValue = stringify(value);
        const compacted = await this.compactMemoryBinding(name, stringValue);
        this.currentEnv.set(name, compacted);
        return compacted;
      }
      this.currentEnv.set(name, value);
      return value;
    }

    if (expr.left.type === 'IndexExpression') {
      const indexExpr = expr.left;
      const obj = await this.evaluateExpression(indexExpr.object);
      const index = await this.evaluateExpression(indexExpr.index);

      if (typeof index === 'string' && isDangerousKey(index)) {
        throw new Error(`Prototype pollution attempt blocked: Cannot set property "${index}"`);
      }

      if (Array.isArray(obj) && typeof index === 'number') {
        obj[index] = value;
      } else if (typeof obj === 'object' && obj !== null && typeof index === 'string') {
        setRuntimeProperty(obj, index, value);
      }
      return value;
    }

    if (expr.left.type === 'MemberExpression') {
      const memberExpr = expr.left;
      const obj = await this.evaluateExpression(memberExpr.object);

      if (isDangerousKey(memberExpr.property)) {
        throw new Error(`Prototype pollution attempt blocked: Cannot set property "${memberExpr.property}"`);
      }

      if (typeof obj === 'object' && obj !== null) {
        setRuntimeProperty(obj, memberExpr.property, value);
      }
      return value;
    }

    return value;
  }

  private async evaluateCall(expr: CallExpression): Promise<RuntimeValue> {
    const callee = await this.evaluateExpression(expr.callee);
    if (expr.optional && (callee === null || callee === undefined)) {
      return null;
    }

    if (typeof callee !== 'object' || !callee || (callee as any).type !== 'function') {
      throw new Error(`Not a function: ${stringify(callee)}`);
    }

    const fn = callee as RuntimeFunction;
    const args: RuntimeValue[] = [];

    for (const arg of expr.arguments) {
      args.push(await this.evaluateExpression(arg));
    }

    return await this.callSesiFunction(fn, args);
  }

  private async evaluateMember(expr: MemberExpression): Promise<RuntimeValue> {
    const obj = await this.evaluateExpression(expr.object);
    if (expr.optional && (obj === null || obj === undefined)) {
      return null;
    }

    if (typeof obj === 'object' && obj !== null) {
      return getRuntimeProperty(obj, expr.property);
    }

    return null;
  }

  private async evaluateIndex(expr: IndexExpression): Promise<RuntimeValue> {
    const obj = await this.evaluateExpression(expr.object);
    if (expr.optional && (obj === null || obj === undefined)) {
      return null;
    }
    const index = await this.evaluateExpression(expr.index);

    if (Array.isArray(obj) && typeof index === 'number') {
      return obj[index] ?? null;
    }

    if (typeof obj === 'object' && obj !== null && typeof index === 'string') {
      return getRuntimeProperty(obj, index);
    }

    return null;
  }

  private async evaluateArray(expr: ArrayLiteral): Promise<RuntimeValue> {
    const elements: RuntimeValue[] = [];
    for (const elem of expr.elements) {
      elements.push(await this.evaluateExpression(elem));
    }
    return elements;
  }

  private async evaluateObject(expr: ObjectLiteral): Promise<RuntimeValue> {
    const obj: any = Object.create(null);
    for (const prop of expr.properties) {
      obj[prop.key] = await this.evaluateExpression(prop.value);
    }
    return obj;
  }

  private async evaluatePrompt(expr: PromptExpression): Promise<string> {
    const parts: string[] = [];
    for (const content of expr.content) {
      const value = await this.evaluateExpression(content);
      parts.push(stringify(value));
    }
    const prompt = parts.join('');
    this.prompts.set(expr.name, prompt);
    this.currentEnv.define(expr.name, prompt);
    return prompt;
  }

  private async evaluateImageCall(expr: import('./types').ImageCallExpression): Promise<RuntimeValue> {
    const rawModelName = await this.evaluateExpression(expr.modelName);
    if (typeof rawModelName !== 'string' || rawModelName.trim() === '') {
      throw new Error('image() expects a model name string or string variable');
    }

    let promptText = await this.evaluateExpression(expr.prompt) as string;
    if (typeof promptText !== 'string') {
      promptText = stringify(promptText);
    }

    const resolvedConfig: Record<string, RuntimeValue> = Object.create(null);
    if (expr.config) {
      for (const [key, configExpr] of Object.entries(expr.config)) {
        resolvedConfig[key] = await this.evaluateExpression(configExpr);
      }
    }

    const getConfig = (...keys: string[]): RuntimeValue => {
      for (const k of keys) {
        if (Object.prototype.hasOwnProperty.call(resolvedConfig, k)) {
          return resolvedConfig[k];
        }
      }
      return null;
    };

    let imagePaths: string[] | undefined;
    {
      const raw = getConfig('images', 'imgs', 'imgRefs', 'img_refs');
      if (Array.isArray(raw)) {
        imagePaths = (raw as any[]).map(v => stringify(v));
      } else if (typeof raw === 'string' && raw.trim() !== '') {
        imagePaths = [raw];
      }
    }

    let thinkingLevel: any | undefined;
    {
      const raw = getConfig('thinkingLevel', 'thinking', 'effort', 'reasoning');
      if (typeof raw === 'object' && raw !== null) {
        thinkingLevel = raw as any;
      } else if (typeof raw === 'string') {
        thinkingLevel = raw;
      }
    }

    let cache: boolean | undefined;
    {
      const raw = getConfig('cache', 'cached');
      if (typeof raw === 'boolean') {
        cache = raw;
      }
    }

    const temperatureRaw = getConfig('temperature', 'temp');
    const maxTokensRaw = getConfig('max_tokens', 'maxTokens', 'maxT');
    const topKRaw = getConfig('top_k', 'topK');
    const topPRaw = getConfig('top_p', 'topP');
    const ratioRaw = getConfig('ratio', 'imgRatio', 'imageRatio', 'aspectRatio');
    const sizeRaw = getConfig('size', 'imgSize', 'imageSize');
    const backgroundRaw = getConfig('background');
    const systemPromptRaw = getConfig('system', 'system_prompt', 'systemPrompt');
    const model = this.resolveModelName(rawModelName);
    if (/^claude-/i.test(model)) throw new Error('Claude does not support image() generation. Use drawing() for Sesi drawing source.');
    const response = await aiRuntime.callModel({
      model,
      prompt: promptText,
      temperature: typeof temperatureRaw === 'number' ? temperatureRaw : undefined,
      maxTokens: typeof maxTokensRaw === 'number' ? maxTokensRaw : undefined,
      topK: typeof topKRaw === 'number' ? topKRaw : undefined,
      topP: typeof topPRaw === 'number' ? topPRaw : undefined,
      ratio: typeof ratioRaw === 'string' ? ratioRaw : undefined,
      size: typeof sizeRaw === 'string' ? sizeRaw : undefined,
      background: typeof backgroundRaw === 'string' ? backgroundRaw as AIRequest['background'] : undefined,
      imageTask: (getConfig('task') ?? undefined) as AIRequest['imageTask'],
      outputFormat: (getConfig('output_format', 'outputFormat') ?? undefined) as AIRequest['outputFormat'],
      svg: (getConfig('svg') ?? undefined) as AIRequest['svg'],
      images: imagePaths,
      audio: resolveImageAudioInput(getConfig('audio', 'audio_path', 'audioPath')),
      videos: normalizeVideoInputs(getConfig('videos', 'video'), source => ensureSafePath(source, this)),
      systemPrompt: typeof systemPromptRaw === 'string' ? systemPromptRaw : undefined,
      thinkingLevel,
      cache,
    });

    this.recordMediaUsage(model, 'image', response.usage, response.cached === true, response.images?.length);
    if (getConfig('response') === 'full') {
      return {
        text: response.text,
        ...(response.images ? { images: response.images } : {}),
        ...(response.previewPng ? { preview_png: response.previewPng } : {}),
        ...(this.getLastModelUsage() as Record<string, RuntimeValue>),
        finish_reason: response.finishReason ?? null,
      };
    }
    return response.text;
  }

  private async evaluateVideoCall(expr: import('./types').VideoCallExpression): Promise<RuntimeValue> {
    const rawModelName = await this.evaluateExpression(expr.modelName);
    if (typeof rawModelName !== 'string' || rawModelName.trim() === '') {
      throw new Error('video() expects a model name string or string variable in AI generation form');
    }

    const promptValue = await this.evaluateExpression(expr.prompt);
    const prompt = typeof promptValue === 'string' ? promptValue : stringify(promptValue);
    const config: Record<string, RuntimeValue> = Object.create(null);
    if (expr.config) {
      for (const [key, value] of Object.entries(expr.config)) {
        config[key] = await this.evaluateExpression(value);
      }
    }

    const pick = (...keys: string[]): RuntimeValue => {
      for (const key of keys) {
        if (Object.prototype.hasOwnProperty.call(config, key)) return config[key];
      }
      return null;
    };
    const rawImages = pick('images', 'image', 'imgs', 'imgRefs', 'img_refs');
    const images = Array.isArray(rawImages)
      ? rawImages.map((value) => ensureSafePath(stringify(value), this))
      : typeof rawImages === 'string' && rawImages.trim() !== ''
        ? [ensureSafePath(rawImages, this)]
        : undefined;

    const model = this.resolveModelName(rawModelName);
    return await aiRuntime.callVideo({
      model,
      prompt,
      images,
      ratio: typeof pick('ratio', 'aspectRatio', 'aspect_ratio') === 'string'
        ? pick('ratio', 'aspectRatio', 'aspect_ratio') as string : undefined,
      task: typeof pick('task') === 'string' ? pick('task') as string : undefined,
      onUsage: (usage) => this.recordMediaUsage(model, 'video', usage),
    });
  }

  private async evaluateDrawingCall(expr: DrawingCallExpression): Promise<string> {
    const model = await this.evaluateExpression(expr.modelName);
    const brief = await this.evaluateExpression(expr.prompt);
    const config: Record<string, RuntimeValue> = Object.create(null);
    for (const [key, value] of Object.entries(expr.config ?? {})) {
      config[key] = await this.evaluateExpression(value);
    }
    return this.callDrawing(model, brief, config);
  }

  public async callDrawing(model: RuntimeValue | undefined, brief: RuntimeValue, config: Record<string, RuntimeValue> | null): Promise<string> {
    if (model !== undefined && (typeof model !== 'string' || model.trim() === '')) {
      throw new Error('drawing() expects a hosted model name string or alias.');
    }
    const resolvedModel = model === undefined
      ? (process.env.OPENAI_API_KEY?.trim()
        ? 'gpt-6.2-sol'
        : process.env.ANTHROPIC_API_KEY?.trim() ? 'claude-sonnet-5-6' : 'gemini-helium')
      : this.resolveModelName(model.trim()).trim();
    const libraries = new Map([
      ['Draw', this.loadStdModule('std/draw')!],
      ['Math', this.loadStdModule('std/math')!],
    ]);
    const { request, canvas, retries, validate } = drawingRequest(resolvedModel, brief, config, libraries);
    if (request.images) {
      request.images = request.images.map(image => {
        const source = image.trim();
        return /^(?:https?:\/\/|data:image\/[a-z0-9.+-]+;base64,)/i.test(source)
          ? source : ensureSafePath(image, this);
      });
    }
    let currentRequest = request;
    let source = '';
    const diagnostics: string[] = [];
    const usageAttempts: Record<string, RuntimeValue>[] = [];
    for (let attempt = 0; ; attempt++) {
      let response;
      try {
        response = await aiRuntime.callModel(currentRequest);
      } catch (error) {
        if (attempt === 0) throw error;
        throw new SesiRuntimeError('DrawingError', `drawing() repair request failed: ${(error as Error).message}`, {
          source, diagnostics, attempts: attempt + 1,
        });
      }
      this.recordModelUsage(currentRequest.model, response.usage, response.cached === true);
      usageAttempts.push(this.modelUsageState.lastModelUsage as Record<string, RuntimeValue>);
      if (usageAttempts.length > 1) {
        const total: Record<string, RuntimeValue> = {
          ...usageAttempts[0],
          cached: usageAttempts.every(usage => usage.cached === true),
          attempts: usageAttempts,
          input_rate_per_million: null,
          image_input_rate_per_million: null,
          output_rate_per_million: null,
        };
        for (const field of ['input_tokens', 'image_input_tokens', 'output_tokens', 'thinking_tokens', 'billable_output_tokens', 'total_tokens', 'input_cost_usd', 'output_cost_usd', 'total_cost_usd']) {
          total[field] = usageAttempts.every(usage => typeof usage[field] === 'number')
            ? usageAttempts.reduce((sum, usage) => sum + (usage[field] as number), 0) : null;
        }
        this.modelUsageState.lastModelUsage = total;
      }
      source = drawingSource(response.text);
      if (!validate) return source;
      try {
        if (response.finishReason && !['STOP', 'COMPLETED'].includes(response.finishReason.toUpperCase())) {
          throw new Error(`drawing() generation did not complete (finish reason: ${response.finishReason}).`);
        }
        return validateDrawing(source, canvas, libraries);
      } catch (error) {
        const message = (error as Error).message;
        diagnostics.push(message);
        if (attempt >= retries) {
          throw new SesiRuntimeError('DrawingError', message, {
            source, diagnostics, attempts: attempt + 1,
          });
        }
        currentRequest = {
          ...request,
          model: drawingRepairModel(resolvedModel),
          cache: false,
          prompt: `${request.prompt}\n\nRepair the following generated Sesi program. Preserve the requested image and correct the reported error. Return the complete corrected program only.\nDiagnostic: ${message}\nGenerated source:\n${source}`,
        };
      }
    }
  }

  private async evaluateModelCall(
    expr: import('./types').ModelCallExpression,
    responseSchema?: Record<string, any>,
  ): Promise<RuntimeValue> {
    const rawModelName = await this.evaluateExpression(expr.modelName);
    if (typeof rawModelName !== 'string' || rawModelName.trim() === '') {
      throw new Error('model() expects a model name string or string variable');
    }

    let promptText = await this.evaluateExpression(expr.prompt) as string;
    if (typeof promptText !== 'string') {
      promptText = stringify(promptText);
    }

    const resolvedConfig: Record<string, RuntimeValue> = Object.create(null);
    if (expr.config) {
      for (const [key, configExpr] of Object.entries(expr.config)) {
        resolvedConfig[key] = await this.evaluateExpression(configExpr);
      }
    }

    const getConfig = (...keys: string[]): RuntimeValue => {
      for (const k of keys) {
        if (Object.prototype.hasOwnProperty.call(resolvedConfig, k)) {
          return resolvedConfig[k];
        }
      }
      return null;
    };

    let imagePaths: string[] | undefined;
    const imageConfig = getConfig('images', 'imgs', 'imgRefs', 'img_refs');
    if (imageConfig !== null) {
      const raw = imageConfig;
      if (Array.isArray(raw)) {
        imagePaths = (raw as any[]).map(v => stringify(v));
      } else if (typeof raw === 'string' && raw.trim() !== '') {
        imagePaths = [raw];
      }
    }

    let thinkingLevel: any | undefined;
    {
      const raw = getConfig('thinkingLevel', 'thinking', 'effort', 'reasoning');
      if (typeof raw === 'object' && raw !== null) {
        thinkingLevel = raw as any;
      } else if (typeof raw === 'string') {
        thinkingLevel = raw;
      }
    }

    let cache: boolean | undefined;
    {
      const raw = getConfig('cache', 'cached');
      if (typeof raw === 'boolean') {
        cache = raw;
      }
    }

    let search: boolean | undefined;
    {
      const raw = getConfig('search', 'grounding');
      if (typeof raw === 'boolean') {
        search = raw;
      } else if (typeof raw === 'string') {
        // Backwards compatibility for truthy string values
        search = raw === 'google' || raw === 'true';
      }
    }

    let stream: any | undefined;
    {
      const raw = getConfig('stream', 'onChunk', 'on_chunk');
      if (typeof raw === 'boolean') {
        stream = raw;
      } else if (typeof raw === 'function') {
        stream = raw;
      } else if (typeof raw === 'object' && raw !== null && (raw as any).type === 'function') {
        const sesiFn = raw as RuntimeFunction;
        stream = async (chunk: string) => {
          await this.callSesiFunction(sesiFn, [chunk]);
        };
      }
    }

    let tools: RuntimeValue = null;
    {
      const raw = getConfig('tools', 'toolSchemas', 'tool_schemas', 'tool_config');
      if (Array.isArray(raw) || raw === true) {
        tools = raw;
      }
    }

    const maxToolCallsRaw = getConfig('max_tool_calls', 'maxToolCalls');
    const maxToolCalls = typeof maxToolCallsRaw === 'number' ? maxToolCallsRaw : 8;

    const temperatureRaw = getConfig('temperature', 'temp');
    const maxTokensRaw = getConfig('max_tokens', 'maxTokens', 'maxT');
    const topKRaw = getConfig('top_k', 'topK');
    const topPRaw = getConfig('top_p', 'topP');
    const systemPromptRaw = getConfig('system', 'system_prompt', 'systemPrompt');
    const modelAudioRaw = getConfig('audio', 'audio_path', 'audioPath');
    const modelAudio = typeof modelAudioRaw === 'string'
      ? modelAudioRaw
      : modelAudioRaw && typeof modelAudioRaw === 'object' && !Array.isArray(modelAudioRaw)
        ? modelAudioRaw as any
        : undefined;

    const resolvedModelName = this.resolveModelName(rawModelName);
    const response = await this.callModelWithOrchestration({
      model: resolvedModelName,
      prompt: promptText,
      background: typeof getConfig('background') === 'string' ? getConfig('background') as AIRequest['background'] : undefined,
      temperature: typeof temperatureRaw === 'number' ? temperatureRaw : undefined,
      maxTokens: typeof maxTokensRaw === 'number' ? maxTokensRaw : undefined,
      topK: typeof topKRaw === 'number' ? topKRaw : undefined,
      topP: typeof topPRaw === 'number' ? topPRaw : undefined,
      systemPrompt: typeof systemPromptRaw === 'string' ? systemPromptRaw : undefined,
      responseSchema,
      images: imagePaths,
      audio: modelAudio,
      videos: normalizeVideoInputs(getConfig('videos', 'video'), source => ensureSafePath(source, this)),
      thinkingLevel,
      cache,
      search,
      stream,
    }, tools, maxToolCalls);

    this.recordModelUsage(resolvedModelName, response.usage, response.cached === true);
    const responseMode = getConfig('response');
    if (responseMode === 'full') {
      const usage = response.usage;
      const thinkingTokens = usage?.thinkingTokens ?? 0;
      const billableOutputTokens = (usage?.outputTokens ?? 0) + thinkingTokens;
      return {
        text: response.text,
        model: resolvedModelName,
        finish_reason: response.finishReason ?? null,
        cached: response.cached === true,
        input_tokens: usage?.inputTokens ?? 0,
        output_tokens: usage?.outputTokens ?? 0,
        thinking_tokens: thinkingTokens,
        billable_output_tokens: billableOutputTokens,
        total_tokens: (usage?.inputTokens ?? 0) + billableOutputTokens,
      };
    }
    return response.text;
  }

  private async evaluateStructuredOutput(expr: StructuredOutputExpression): Promise<RuntimeValue> {
    const schemaObj: StructuredSchema = expr.schemaExpression
      ? normalizeStructuredSchema(await this.evaluateExpression(expr.schemaExpression))
      : Object.create(null);

    for (const [key, typeAnnotation] of Object.entries(expr.schema)) {
      schemaObj[key] = (typeAnnotation as any).name || 'string';
    }

    const responseSchema = structuredResponseSchema(schemaObj);
    const inputVal = expr.modelCall.type === 'ModelCallExpression'
      ? await this.evaluateModelCall(expr.modelCall, responseSchema)
      : await this.evaluateExpression(expr.modelCall);

    if (typeof inputVal === 'string') {
      const structured = await aiRuntime.parseStructuredOutput(inputVal, schemaObj);
      return structured;
    }
    return inputVal;
  }

private async evaluateToolCall(expr: ToolCallExpression): Promise<RuntimeValue> {
    let fn: RuntimeValue;
    if (this.currentEnv.exists(expr.functionName)) {
      fn = this.currentEnv.get(expr.functionName);
    } else {
      const custom = this.getCustomTool(expr.functionName);
      if (!custom) {
        throw new Error(`Tool not found: ${expr.functionName}`);
      }
      fn = custom;
    }

    if (typeof fn !== 'object' || !fn || (fn as any).type !== 'function') {
      throw new Error(`Tool not found: ${expr.functionName}`);
    }

    this.assertAutomatedToolIsSafe(expr.functionName, fn as RuntimeFunction);

    const args: RuntimeValue[] = [];
    for (const arg of expr.arguments) {
      args.push(await this.evaluateExpression(arg));
    }

    return await this.callSesiFunction(fn as RuntimeFunction, args);
  }

  public async callSesiFunction(fn: RuntimeFunction, args: RuntimeValue[]): Promise<RuntimeValue> {
    this.checkTimeout();
    if ((fn as any)._proto) {
      const owner = (fn as any).ownerVm;
      if (owner && typeof owner.invokeNativeCallback === 'function') {
        return await owner.invokeNativeCallback(fn, args);
      }
      const { VM } = require('./vm');
      const vm = new VM(this.scriptDir, {
        safeMode: this.safeMode,
        allowLocalFs: this.allowLocalFs,
        allowedPaths: this.allowedPaths,
        filesystemRoots: this.filesystemRoots,
        packagedGame: this.packagedGame,
        args: this.args,
        profile: this.profiler.enabled,
        timeoutMs: this.timeoutMs,
        deadlineAt: this.deadlineAt,
      });
      if ((vm as any).interpreter) {
        (vm as any).interpreter.customToolParent = this;
        for (const [k, v] of this.modelAliases.entries()) {
          (vm as any).interpreter.setModelAlias(k, v);
        }
        for (const [k, v] of this.customTools.entries()) {
          (vm as any).interpreter.defineCustomTool(k, v.fn, v.description);
        }
      }
      for (const [k, v] of this.globalEnv.getValues().entries()) {
        (vm as any).globals.set(k, v);
      }
      (vm as any).prompts = new Map(this.prompts);
      (vm as any).memory = new Map(this.memory);

      const res = await vm.callCompiledFunction(fn, args);

      for (const [k, v] of (vm as any).memory.entries()) {
        this.memory.set(k, v);
      }
      for (const [k, v] of (vm as any).globals.entries()) {
        this.globalEnv.define(k, v);
      }
      if ((vm as any).interpreter) {
        for (const [k, v] of (vm as any).interpreter.customTools.entries()) {
          this.defineCustomTool(k, v.fn, v.description);
        }
      }
      return res;
    }

    if (fn.isBuiltin && fn.builtin) {
      return await fn.builtin(...args);
    }

    if (fn.isAsync) {
      const InterpreterClass = this.constructor as any;
      const subInterpreter = new InterpreterClass(this.scriptDir, {
        safeMode: this.safeMode,
        allowLocalFs: this.allowLocalFs,
        raw: this.raw,
        allowedPaths: [...this.allowedPaths],
        filesystemRoots: this.filesystemRoots,
        packagedGame: this.packagedGame,
        args: [...this.args],
        profile: this.profiler.enabled,
        timeoutMs: this.timeoutMs,
        deadlineAt: this.deadlineAt,
        modelUsageState: this.modelUsageState,
      });
      subInterpreter.customToolParent = this;
      for (const [k, v] of this.globalEnv.getValues().entries()) {
        subInterpreter.globalEnv.define(k, v);
      }
      for (const [k, v] of this.modelAliases.entries()) {
        subInterpreter.setModelAlias(k, v);
      }
      for (const [k, v] of this.customTools.entries()) {
        subInterpreter.defineCustomTool(k, v.fn, v.description);
      }
      subInterpreter.prompts = new Map(this.prompts);
      subInterpreter.memory = new Map(this.memory);

      const promise = subInterpreter.callSesiFunction({
        ...fn,
        isAsync: false
      }, args);

      return {
        type: 'promise',
        promise
      } as any;
    }

    // User-defined function
    const callEnv = new Environment(fn.closure);

    // Bind parameters
    for (let i = 0; i < fn.params.length; i++) {
      const param = fn.params[i];
      const value = i < args.length ? args[i] : (param.defaultValue ? await this.evaluateExpression(param.defaultValue) : null);
      callEnv.define(param.name, value);
    }

    const previous = this.currentEnv;
    this.currentEnv = callEnv;

    try {
      await this.executeBlock(fn.body, callEnv);
      return null;
    } catch (e) {
      if (e instanceof ReturnValue) {
        return e.value;
      }
      throw e;
    } finally {
      this.currentEnv = previous;
    }
  }

  private async executeExport(stmt: import('./types').ExportStatement): Promise<void> {
    await this.executeStatement(stmt.statement);
    const name = (stmt.statement as any).name;
    const val = this.currentEnv.get(name);
    this.exports.set(name, val);
  }

  private async getModuleExports(source: string): Promise<Map<string, RuntimeValue>> {
    let moduleExports: Map<string, RuntimeValue> | null = null;

    if (source.startsWith('std/')) {
      moduleExports = this.loadStdModule(source);
    } else if (this.bytecodeModules) {
      const normalizedSource = source.replace(/\\/g, '/').replace(/^\.\//, '');
      const parent = this.bytecodeModuleId ? path.posix.dirname(this.bytecodeModuleId) : '.';
      const joined = path.posix.normalize(path.posix.join(parent, normalizedSource));
      const candidates = [joined, `${joined}.sesi`, normalizedSource, `${normalizedSource}.sesi`];
      const bundled = candidates.map(candidate => this.bytecodeModules!.get(candidate)).find(Boolean);
      if (!bundled) throw new Error(`Bundled module not found: "${source}"`);
      if (bundled.runtimeExports) return bundled.runtimeExports;
      const { VM } = require('./vm');
      // Bundle IDs resolve imports virtually. The physical runtime/assets root
      // stays fixed even when an imported module has a nested ID.
      const moduleVm = new VM(this.scriptDir ?? process.cwd(), {
        safeMode: this.safeMode,
        allowLocalFs: this.allowLocalFs,
        allowedPaths: this.allowedPaths,
        filesystemRoots: this.filesystemRoots,
        packagedGame: this.packagedGame,
        args: this.args,
        modelUsageState: this.modelUsageState,
        bytecodeModules: this.bytecodeModules,
        bytecodeModuleId: bundled.id,
      });
      await moduleVm.run(bundled.chunk);
      if ((moduleVm as any).interpreter) {
        for (const [k, v] of (moduleVm as any).interpreter.modelAliases.entries()) {
          this.setModelAlias(k, v);
        }
        for (const [k, v] of (moduleVm as any).interpreter.customTools.entries()) {
          this.defineCustomTool(k, v.fn, v.description);
        }
      }
      moduleExports = new Map<string, RuntimeValue>();
      for (const exportName of bundled.exports) {
        if (!moduleVm.hasGlobal(exportName)) throw new Error(`Bundled module "${bundled.id}" did not define export "${exportName}".`);
        moduleExports.set(exportName, moduleVm.getGlobal(exportName));
      }
      bundled.runtimeExports = moduleExports;
    } else if (source.endsWith('/')) {
      const fs = require('fs');
      const path = require('path');
      const resolvedDir = this.resolveDirectoryPath(source);
      if (!resolvedDir) {
        throw new Error(`Directory not found: "${source}"`);
      }
      if (this.safeMode === true) {
        const isSafe = (dir: string) => {
          const relative = path.relative(dir, resolvedDir);
          return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
        };
        const allowed = [process.cwd()];
        if (this.scriptDir) allowed.push(this.scriptDir);
        if (!allowed.some(isSafe)) {
          throw new Error(`Security Violation: Import path "${resolvedDir}" lies outside allowed directories.`);
        }
      }
      moduleExports = new Map<string, RuntimeValue>();
      const files = fs.readdirSync(resolvedDir);
      for (const file of files) {
        if (file.endsWith('.sesi')) {
          const subSource = path.posix.join(source, file);
          const subExports = await this.getModuleExports(subSource);
          for (const [k, v] of subExports.entries()) {
            moduleExports.set(k, v);
          }
        }
      }
    } else {
      const fs = require('fs');
      const resolvedPath = this.resolveModulePath(source);

      if (!resolvedPath) {
        const searchedDirs: string[] = [];
        const os = require('os');
        const path = require('path');
        if (this.scriptDir) searchedDirs.push(this.scriptDir);
        searchedDirs.push(process.cwd());
        if (this.safeMode !== true) {
          const sesiPath = process.env.SESI_PATH || '';
          if (sesiPath) {
            const sep = process.platform === 'win32' ? ';' : ':';
            sesiPath.split(sep).filter(Boolean).forEach(p => searchedDirs.push(p));
          }
          searchedDirs.push(path.join(os.homedir(), '.sesi', 'lib'));
        }
        throw new Error(
          `Module not found: "${source}"\nSearched in:\n  ${searchedDirs.join('\n  ')}\n` +
          `Tip: add a folder to SESI_PATH, or place shared modules in ~/.sesi/lib`
        );
      }

      if (this.safeMode === true) {
        const path = require('path');
        const isSafe = (dir: string) => {
          const relative = path.relative(dir, resolvedPath);
          return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
        };
        const allowed = [process.cwd()];
        if (this.scriptDir) allowed.push(this.scriptDir);
        if (!allowed.some(isSafe)) {
          throw new Error(`Security Violation: Import path "${resolvedPath}" lies outside allowed directories.`);
        }
      }

      const content = fs.readFileSync(resolvedPath, 'utf-8');
      const path = require('path');
      const { Lexer } = require('./lexer');
      const { Parser } = require('./parser');
      const lexer = new Lexer(content);
      const parser = new Parser(lexer.scanTokens());
      const program = parser.parse();

      const subInterpreter = new Interpreter(path.dirname(resolvedPath), {
        safeMode: this.safeMode,
        allowLocalFs: this.allowLocalFs,
        allowedPaths: this.allowedPaths,
        filesystemRoots: this.filesystemRoots,
        packagedGame: this.packagedGame,
        args: this.args,
        modelUsageState: this.modelUsageState,
        bytecodeModules: this.bytecodeModules,
      });
      subInterpreter.customToolParent = this;
      for (const [k, v] of this.modelAliases.entries()) {
        subInterpreter.setModelAlias(k, v);
      }
      await subInterpreter.interpret(program);
      for (const [k, v] of subInterpreter.modelAliases.entries()) {
        this.setModelAlias(k, v);
      }
      for (const [k, v] of subInterpreter.customTools.entries()) {
        this.defineCustomTool(k, v.fn, v.description);
      }
      moduleExports = subInterpreter.exports;
    }

    if (!moduleExports) {
      throw new Error(`Failed to load module: ${source}`);
    }

    return moduleExports;
  }

  private async executeImport(stmt: import('./types').ImportStatement): Promise<void> {
    const moduleExports = await this.getModuleExports(stmt.source);

    if (stmt.names.length === 1 && stmt.names[0] === stmt.names[0].toLowerCase() && !moduleExports.has(stmt.names[0])) {
      const nsObj: any = {};
      for (const [key, val] of moduleExports.entries()) {
        nsObj[key] = val;
      }
      this.currentEnv.define(stmt.names[0], nsObj);
    } else {
      for (const name of stmt.names) {
        if (!moduleExports.has(name)) {
          throw new Error(`Module "${stmt.source}" does not export "${name}"`);
        }
        this.currentEnv.define(name, moduleExports.get(name)!);
      }
    }
  }

  private async executeAllow(stmt: import('./types').AllowStatement): Promise<void> {
    const moduleExports = await this.getModuleExports(stmt.source);

    if (stmt.binding === '*') {
      for (const [key, val] of moduleExports.entries()) {
        this.currentEnv.define(key, val);
      }
    } else if (typeof stmt.binding === 'string') {
      const nsObj: any = {};
      for (const [key, val] of moduleExports.entries()) {
        nsObj[key] = val;
      }
      this.currentEnv.define(stmt.binding, nsObj);
    } else {
      for (const name of stmt.binding) {
        if (!moduleExports.has(name)) {
          throw new Error(`Module "${stmt.source}" does not export "${name}"`);
        }
        this.currentEnv.define(name, moduleExports.get(name)!);
      }
    }
  }

  private async evaluateConvert(expr: import('./types').ConvertExpression): Promise<RuntimeValue> {
    let fileInput = await this.evaluateExpression(expr.file);
    if (typeof fileInput !== 'string') {
      fileInput = stringify(fileInput);
    }

    const conversionType = expr.conversionType.toLowerCase();

    // Evaluate config
    let fileType: string | undefined;
    let outputType: string | undefined;

    if (expr.config) {
      if (expr.config.file_type) {
        const ft = await this.evaluateExpression(expr.config.file_type);
        if (typeof ft === 'string') fileType = ft.toLowerCase();
      }
      if (expr.config.output_type) {
        const ot = await this.evaluateExpression(expr.config.output_type);
        if (typeof ot === 'string') outputType = ot.toLowerCase();
      }
    }

    // Determine if fileInput is a valid local file path
    let isFilePath = false;
    let absoluteInputPath = '';

    try {
      absoluteInputPath = ensureSafePath(fileInput, this, this.scriptDir);
      if (fs.existsSync(absoluteInputPath) && fs.statSync(absoluteInputPath).isFile()) {
        isFilePath = true;
      } else {
        const cwdPath = ensureSafePath(fileInput, this, process.cwd());
        if (fs.existsSync(cwdPath) && fs.statSync(cwdPath).isFile()) {
          isFilePath = true;
          absoluteInputPath = cwdPath;
        }
      }
    } catch (e: any) {
      // Re-throw security violations with a clear message
      if (e.message && e.message.includes('Security Violation')) {
        throw new Error(`${e.message}\n\nHint: Run with -l flag and -a <directory> to allow access to paths outside the workspace.\nExample: sesi -l ${process.argv[2] || 'script.sesi'} -a ${require('path').dirname(require('path').resolve(fileInput))}`);
      }
      // Otherwise the input is just raw text content, not a file path — that's fine
    }

    if (isFilePath && !fileType) {
      fileType = path.extname(absoluteInputPath).slice(1).toLowerCase();
    }

    if (!fileType) {
      // Fallback 1: Infer extension from fileInput string if it looks like a file path or name
      const rawExtMatch = fileInput.trim().split('?')[0].split('#')[0];
      const rawExt = path.extname(rawExtMatch).slice(1).toLowerCase();
      const knownExts = new Set([
        'svg', 'png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp', 'tiff', 'tif', 'avif',
        'md', 'html', 'htm', 'json', 'csv', 'tsv', 'yaml', 'yml', 'txt', 'wav',
        'mp3', 'ogg', 'flac', 'pdf'
      ]);
      if (rawExt && knownExts.has(rawExt)) {
        fileType = rawExt;
      }
    }

    if (!fileType) {
      // Fallback 2: Content inspection if fileInput is inline content
      const trimmed = fileInput.trim();
      if (trimmed.startsWith('<svg') || trimmed.includes('<svg') || (trimmed.startsWith('<?xml') && trimmed.includes('<svg'))) {
        fileType = 'svg';
      } else if (trimmed.toLowerCase().startsWith('<!doctype html') || trimmed.toLowerCase().startsWith('<html')) {
        fileType = 'html';
      } else if ((trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']'))) {
        fileType = 'json';
      } else if (trimmed.startsWith('# ') || trimmed.includes('\n# ')) {
        fileType = 'md';
      } else if (trimmed.includes(',') && trimmed.includes('\n')) {
        fileType = 'csv';
      } else if (trimmed.includes('\t') && trimmed.includes('\n')) {
        fileType = 'tsv';
      }
    }

    if (!fileType) {
      throw new Error(`Conversion file_type is missing or could not be determined.`);
    }
    if (!outputType) {
      throw new Error(`Conversion output_type is required.`);
    }

    const looksLikeFilePath = isFilePath || (!fileInput.includes('\n') && !fileInput.trim().startsWith('<') && !fileInput.trim().startsWith('{') && !fileInput.trim().startsWith('['));

    let absoluteOutputPath = '';
    let relativeOutputPath = '';

    if (looksLikeFilePath) {
      if (!absoluteInputPath) {
        try {
          absoluteInputPath = ensureSafePath(fileInput, this, this.scriptDir);
        } catch {}
      }
      if (absoluteInputPath) {
        const dir = path.dirname(absoluteInputPath);
        const ext = path.extname(absoluteInputPath) || (fileType ? `.${fileType}` : '');
        const name = path.basename(absoluteInputPath, ext);
        absoluteOutputPath = path.join(dir, `${name}.${outputType}`);
        relativeOutputPath = path.join(path.dirname(fileInput), `${name}.${outputType}`);
      }
    }

    let tempInputFile: string | null = null;
    const rasterTypes = new Set(['png', 'jpg', 'jpeg', 'webp', 'bmp', 'tiff', 'tif', 'avif']);

    if (!isFilePath && (conversionType === 'media' || conversionType === 'audio' || rasterTypes.has(outputType))) {
      // If input is raw string content (e.g. inline SVG), write it to a temp file so CLI/rasterizers can process it
      if (fileInput.trim().startsWith('<') || fileInput.includes('\n') || !looksLikeFilePath) {
        const tempName = `sesi_input_${Date.now()}_${Math.random().toString(36).substring(2, 7)}.${fileType}`;
        tempInputFile = path.join(os.tmpdir(), tempName);
        fs.writeFileSync(tempInputFile, fileInput, 'utf8');
        absoluteInputPath = tempInputFile;
        if (!absoluteOutputPath) {
          const outName = `output_${Date.now()}_${Math.random().toString(36).substring(2, 7)}.${outputType}`;
          absoluteOutputPath = path.join(this.scriptDir || process.cwd(), outName);
          relativeOutputPath = outName;
        }
      }
    }

    try {
      const getCommandPath = (cmd: string): string => {
        if (process.platform === 'win32') {
          try {
            const res = execSync(`where ${cmd}`, {
              encoding: 'utf8',
              stdio: ['ignore', 'pipe', 'ignore'],
            }).split(/\r?\n/)[0].trim();
            if (res) return res;
          } catch {}
        } else {
          try {
            const res = execSync(`which ${cmd}`, {
              encoding: 'utf8',
              stdio: ['ignore', 'pipe', 'ignore'],
            }).trim();
            if (res) return res;
          } catch {}
          if (process.platform === 'darwin') {
            const fs = require('fs');
            if (fs.existsSync(`/opt/homebrew/bin/${cmd}`)) return `/opt/homebrew/bin/${cmd}`;
            if (fs.existsSync(`/usr/local/bin/${cmd}`)) return `/usr/local/bin/${cmd}`;
          }
        }
        return cmd; // fallback
      };

      const hasCommand = (cmd: string): boolean => {
        const p = getCommandPath(cmd);
        if (p !== cmd) return true;
        try {
          const checkCmd = process.platform === 'win32' ? `where ${cmd}` : `which ${cmd}`;
          execSync(checkCmd, { stdio: 'ignore' });
          return true;
        } catch {
          return false;
        }
      };

      const isSafe = !this.safeMode;
      const fType = fileType.trim();
      const oType = outputType.trim();

      // Special case: SVG to raster image conversion (or doc request with raster output)
      if (fType === 'svg' && rasterTypes.has(oType)) {
        let lastError = '';
        try {
          await rasterizeSvgWithSharp(absoluteInputPath, absoluteOutputPath, oType);
          return relativeOutputPath || absoluteOutputPath;
        } catch (e: any) { lastError = e?.message || String(e); }

        try {
          await rasterizeSvgWithPlaywright(absoluteInputPath, absoluteOutputPath, oType);
          return relativeOutputPath || absoluteOutputPath;
        } catch (e: any) { lastError = e?.message || String(e); }

        if (hasCommand('magick')) {
          try {
            const magickPath = getCommandPath('magick');
            execSync(`"${magickPath}" "${absoluteInputPath}" "${absoluteOutputPath}"`, { stdio: 'pipe' });
            return relativeOutputPath || absoluteOutputPath;
          } catch (e: any) { lastError = e.stderr?.toString()?.trim() || e.message; }
        } else if (hasCommand('convert')) {
          try {
            const convertPath = getCommandPath('convert');
            execSync(`"${convertPath}" "${absoluteInputPath}" "${absoluteOutputPath}"`, { stdio: 'pipe' });
            return relativeOutputPath || absoluteOutputPath;
          } catch (e: any) { lastError = e.stderr?.toString()?.trim() || e.message; }
        }

        if (hasCommand('ffmpeg')) {
          try {
            const ffmpegPath = getCommandPath('ffmpeg');
            execSync(`"${ffmpegPath}" -y -i "${absoluteInputPath}" -frames:v 1 -update 1 "${absoluteOutputPath}"`, { stdio: 'pipe' });
            return relativeOutputPath || absoluteOutputPath;
          } catch (e: any) { lastError = e.stderr?.toString()?.trim() || e.message; }
        }

        throw new Error(`SVG rasterization failed. ${lastError ? `Reason: ${lastError}` : 'No rasterizer (Sharp, Playwright, ImageMagick, ffmpeg) succeeded.'}`);
      }

      if (conversionType === 'doc') {
        // 1. Text/Document conversion
        let content = '';
        if (isFilePath && fs.existsSync(absoluteInputPath)) {
          content = fs.readFileSync(absoluteInputPath, 'utf8');
        } else {
          content = fileInput;
        }

        // Check for native CLI pandoc if allowed and available
        if (isSafe && hasCommand('pandoc') && isFilePath) {
          try {
            const pandocPath = getCommandPath('pandoc');
            execSync(`"${pandocPath}" "${absoluteInputPath}" -o "${absoluteOutputPath}"`);
            return relativeOutputPath;
          } catch (e: any) {
            // Fallback
          }
        }

        // Pure JS native fallback for common formats
        let converted: string | null = null;

        if (fType === 'md' && oType === 'html') {
          converted = markdownToHtml(content);
        } else if (fType === 'html' && oType === 'md') {
          converted = htmlToMarkdown(content);
        } else if (fType === 'html' && oType === 'txt') {
          converted = htmlToText(content);
        } else if (fType === 'svg' && oType === 'html') {
          converted = svgToHtml(content);
        } else if (fType === 'html' && oType === 'svg') {
          converted = htmlToSvg(content);
        } else if (fType === 'svg' && oType === 'txt') {
          converted = xmlLikeToText(content);
        } else if (fType === 'csv' && oType === 'json') {
          converted = delimitedToJson(content, ',');
        } else if (fType === 'tsv' && oType === 'json') {
          converted = delimitedToJson(content, '\t');
        } else if (fType === 'json' && oType === 'csv') {
          converted = jsonToDelimited(content, ',');
        } else if (fType === 'json' && oType === 'tsv') {
          converted = jsonToDelimited(content, '\t');
        } else if (fType === 'json' && (oType === 'yaml' || oType === 'yml')) {
          converted = jsonToYaml(content);
        } else if ((fType === 'yaml' || fType === 'yml') && oType === 'json') {
          converted = yamlToJson(content);
        }

        if (converted === null) {
          // Use Gemini for general doc conversions
          const promptText = `Convert the following document content from ${fType} format to ${oType} format. Return ONLY the raw converted content. Do NOT include markdown code blocks (e.g. \`\`\`xml or \`\`\`json) or any explanations or extra characters.\n\nContent:\n${content}`;
          try {
            const response = await aiRuntime.callModel({
              model: 'gemini-3.6-flash',
              prompt: promptText
            });
            converted = response.text.trim();
            // Strip leading/trailing code block markers if Gemini returned them
            if (converted.startsWith('```')) {
              const lines = converted.split('\n');
              if (lines[0].startsWith('```') && lines[lines.length - 1] === '```') {
                converted = lines.slice(1, -1).join('\n');
              }
            }
          } catch (err: any) {
            throw new Error(`Document conversion failed: AI converter unavailable and no local converter found. ${err.message}`);
          }
        }

        if (isFilePath || (absoluteOutputPath && tempInputFile)) {
          fs.writeFileSync(absoluteOutputPath, converted, 'utf8');
          return relativeOutputPath || absoluteOutputPath;
        } else {
          return converted;
        }
      }

      if (conversionType === 'media' || conversionType === 'audio') {
        if (!isSafe) {
          throw new Error(`Security Violation: Command line media conversion is disabled in safe mode.`);
        }

        if (conversionType === 'audio' || fileType === 'wav' || fileType === 'mp3' || fileType === 'ogg' || fileType === 'flac' || outputType === 'wav' || outputType === 'mp3' || outputType === 'ogg' || outputType === 'flac') {
          if (!hasCommand('ffmpeg')) {
            throw new Error(`ffmpeg CLI is required for audio/media conversion but was not found in PATH.`);
          }
          try {
            const ffmpegPath = getCommandPath('ffmpeg');
            execSync(`"${ffmpegPath}" -y -i "${absoluteInputPath}" "${absoluteOutputPath}"`, { stdio: 'ignore' });
            return relativeOutputPath;
          } catch (e: any) {
            throw new Error(`ffmpeg conversion failed: ${e.message}`);
          }
        } else {
          // Image/Video media conversion
          let convertedWithImageMagick = false;
          let lastError = '';

          if (outputType === 'svg') {
            try {
              const svgContent = rasterImageFileToSvg(absoluteInputPath, fileType);
              fs.writeFileSync(absoluteOutputPath, svgContent, 'utf8');
              return relativeOutputPath;
            } catch (e: any) {
              lastError = e?.message || String(e);
            }
          }

          if (hasCommand('magick')) {
            try {
              const magickPath = getCommandPath('magick');
              execSync(`"${magickPath}" "${absoluteInputPath}" "${absoluteOutputPath}"`, { stdio: 'pipe' });
              convertedWithImageMagick = true;
            } catch (e: any) { lastError = e.stderr?.toString()?.trim() || e.message; }
          } else if (hasCommand('convert')) {
            try {
              const convertPath = getCommandPath('convert');
              execSync(`"${convertPath}" "${absoluteInputPath}" "${absoluteOutputPath}"`, { stdio: 'pipe' });
              convertedWithImageMagick = true;
            } catch (e: any) { lastError = e.stderr?.toString()?.trim() || e.message; }
          }

          if (convertedWithImageMagick) {
            return relativeOutputPath;
          }

          // Check if ffmpeg can do it
          if (hasCommand('ffmpeg')) {
            try {
              const ffmpegPath = getCommandPath('ffmpeg');
              const extraFlags = rasterTypes.has(outputType ?? '') ? '-frames:v 1 -update 1' : '';
              execSync(`"${ffmpegPath}" -y -i "${absoluteInputPath}" ${extraFlags} "${absoluteOutputPath}"`.trim(), { stdio: 'pipe' });
              return relativeOutputPath;
            } catch (e: any) { lastError = e.stderr?.toString()?.trim() || e.message; }
          }

          const hint = lastError ? `\nReason: ${lastError}` : '';
          throw new Error(`No image/media conversion tool (magick/convert or ffmpeg) found or execution failed.${hint}`);
        }
      }

      throw new Error(`Unsupported conversion type: ${conversionType}`);
    } finally {
      if (tempInputFile && fs.existsSync(tempInputFile)) {
        try { fs.unlinkSync(tempInputFile); } catch {}
      }
    }
  }

  private async evaluateAwait(expr: import('./types').AwaitExpression): Promise<RuntimeValue> {
    const val = await this.evaluateExpression(expr.expression);
    if (typeof val === 'object' && val !== null && (val as any).type === 'promise') {
      return await (val as any).promise;
    }
    return val;
  }

  public loadStdModule(source: string): Map<string, RuntimeValue> | null {
    const exports = new Map<string, RuntimeValue>();
    if (source === 'std/game') {
      return createGameModule(this);
    } else if (source === 'std/mpc') {
      return createMpcModule(this);
    } else if (source === 'std/math') {
      const { mathHelpers } = createNumericHelpers();
      const mathParams: Record<keyof typeof mathHelpers, string[]> = {
        clamp: ['value', 'min', 'max'], lerp: ['a', 'b', 't'], smooth: ['a', 'b', 'v'], hash: ['value', 'seed'],
        sq: ['x'], frac: ['x'], rnd: ['x', 'y', 's'], clamp255: ['v'], gauss: ['v'], mix: ['a', 'b', 't'],
      };
      for (const name of Object.keys(mathParams) as (keyof typeof mathParams)[]) {
        const call: Function = mathHelpers[name];
        exports.set(name, {
          type: 'function', name, params: mathParams[name].map(name => ({ name })),
          body: {} as any, closure: {} as any, isBuiltin: true,
          builtin: (...args: RuntimeValue[]): RuntimeValue => call(...args),
        });
      }
      const mathConstants: Record<string, number> = {
        E: Math.E,
        LN10: Math.LN10,
        LN2: Math.LN2,
        LOG10E: Math.LOG10E,
        LOG2E: Math.LOG2E,
        PI: Math.PI,
        SQRT1_2: Math.SQRT1_2,
        SQRT2: Math.SQRT2,
      };
      for (const [name, value] of Object.entries(mathConstants)) exports.set(name, value);

      const unaryMathFns = [
        'abs', 'acos', 'acosh', 'asin', 'asinh', 'atan', 'atanh', 'cbrt', 'ceil', 'clz32',
        'cos', 'cosh', 'exp', 'expm1', 'floor', 'fround', 'log', 'log1p', 'log2', 'log10',
        'round', 'sign', 'sin', 'sinh', 'sqrt', 'tan', 'tanh', 'trunc',
      ];
      const binaryMathFns = ['atan2', 'imul', 'pow'];
      const variadicMathFns = ['hypot', 'max', 'min'];
      const mathFns = [...unaryMathFns, ...binaryMathFns, ...variadicMathFns, 'random'];

      for (const name of mathFns) {
        const params = name === 'random'
          ? []
          : binaryMathFns.includes(name)
            ? [{ name: 'x' }, { name: 'y' }]
            : variadicMathFns.includes(name)
              ? [{ name: 'values' }]
              : [{ name: 'x' }];
        exports.set(name, {
          type: 'function',
          name,
          params,
          body: {} as any,
          closure: {} as any,
          isBuiltin: true,
          builtin: (...args: RuntimeValue[]): RuntimeValue => {
            if (name === 'random') return Math.random();
            const numericArgs = args.map(value => typeof value === 'number' ? value : 0);
            return (Math as any)[name](...numericArgs);
          }
        });
      }
      return exports;
    } else if (source === 'std/time') {
      exports.set('now', {
        type: 'function',
        name: 'now',
        params: [],
        body: {} as any,
        closure: {} as any,
        isBuiltin: true,
        builtin: (...args: RuntimeValue[]): RuntimeValue => Date.now()
      });
      exports.set('sleep', {
        type: 'function',
        name: 'sleep',
        params: [{ name: 'ms' }],
        body: {} as any,
        closure: {} as any,
        isBuiltin: true,
        builtin: async (...args: RuntimeValue[]): Promise<RuntimeValue> => {
          const [ms] = args;
          const duration = typeof ms === 'number' ? ms : 0;
          await new Promise(resolve => setTimeout(resolve, duration));
          return null;
        }
      });
      exports.set('format', {
        type: 'function',
        name: 'format',
        params: [{ name: 'timestamp' }, { name: 'options' }],
        body: {} as any,
        closure: {} as any,
        isBuiltin: true,
        builtin: (...args: RuntimeValue[]): RuntimeValue => {
          const t = typeof args[0] === 'number' ? args[0] : Date.now();
          const opts = (args[1] && typeof args[1] === 'object' ? args[1] : {}) as any;
          
          const locale = opts.locale || 'en-US';
          const formatOptions: Intl.DateTimeFormatOptions = {};
          
          if (opts.timeZone) formatOptions.timeZone = opts.timeZone;
          if (opts.dateStyle) formatOptions.dateStyle = opts.dateStyle;
          if (opts.timeStyle) formatOptions.timeStyle = opts.timeStyle;
          if (opts.hour12 !== undefined) formatOptions.hour12 = opts.hour12;
          
          if (opts.year) formatOptions.year = opts.year;
          if (opts.month) formatOptions.month = opts.month;
          if (opts.day) formatOptions.day = opts.day;
          if (opts.hour) formatOptions.hour = opts.hour;
          if (opts.minute) formatOptions.minute = opts.minute;
          if (opts.second) formatOptions.second = opts.second;

          try {
            return new Date(t).toLocaleString(locale, formatOptions);
          } catch (e: any) {
            return new Date(t).toLocaleString();
          }
        }
      });
      return exports;
    } else if (source === 'std/base64') {
      const toByteArray = (value: RuntimeValue): number[] | null => {
        if (!Array.isArray(value)) return null;
        const bytes: number[] = [];
        for (const item of value) {
          if (typeof item !== 'number' || !Number.isInteger(item) || item < 0 || item > 255) {
            return null;
          }
          bytes.push(item);
        }
        return bytes;
      };

      exports.set('encode', {
        type: 'function',
        name: 'encode',
        params: [{ name: 'value' }, { name: 'mode', defaultValue: 'text' as any }],
        body: {} as any,
        closure: {} as any,
        isBuiltin: true,
        builtin: (...args: RuntimeValue[]): RuntimeValue => {
          const [value, modeVal] = args;
          const mode = typeof modeVal === 'string' ? modeVal.toLowerCase() : 'text';

          if (mode === 'bytes') {
            const bytes = toByteArray(value);
            if (!bytes) return null;
            return Buffer.from(bytes).toString('base64');
          }

          if (mode === 'text') {
            if (typeof value !== 'string') return null;
            return Buffer.from(value, 'utf8').toString('base64');
          }

          return null;
        }
      });
      exports.set('decode', {
        type: 'function',
        name: 'decode',
        params: [{ name: 'base64_text' }, { name: 'mode', defaultValue: 'text' as any }],
        body: {} as any,
        closure: {} as any,
        isBuiltin: true,
        builtin: (...args: RuntimeValue[]): RuntimeValue => {
          const [base64Text, modeVal] = args;
          if (typeof base64Text !== 'string') return null;
          const mode = typeof modeVal === 'string' ? modeVal.toLowerCase() : 'text';

          const compact = base64Text.replace(/\s+/g, '');
          if (compact === '') {
            if (mode === 'bytes') return [];
            if (mode === 'text') return '';
            return null;
          }

          // Accept standard and URL-safe Base64.
          const normalized = compact.replace(/-/g, '+').replace(/_/g, '/');
          const padded = normalized + '='.repeat((4 - (normalized.length % 4)) % 4);
          if (!/^[A-Za-z0-9+/]+={0,2}$/.test(padded)) {
            return null;
          }

          try {
            const buffer = Buffer.from(padded, 'base64');
            const canonical = buffer.toString('base64').replace(/=+$/g, '');
            const incoming = padded.replace(/=+$/g, '');
            if (canonical !== incoming) {
              return null;
            }

            if (mode === 'bytes') {
              return Array.from(buffer.values());
            }
            if (mode === 'text') {
              return buffer.toString('utf8');
            }
            return null;
          } catch (e) {
            return null;
          }
        }
      });
      return exports;
    } else if (source === 'std/db') {
      exports.set('db_open', {
        type: 'function',
        name: 'db_open',
        params: [{ name: 'filename' }, { name: 'password' }],
        body: {} as any,
        closure: {} as any,
        isBuiltin: true,
        builtin: (...args: RuntimeValue[]): RuntimeValue => {
          const [filenameVal, passwordVal] = args;
          if (typeof filenameVal !== 'string' || filenameVal.trim() === '') {
            throw new Error('db_open expects a non-empty string filename');
          }
          if (passwordVal !== undefined && typeof passwordVal !== 'string') {
            throw new Error('db_open expects a string as the second parameter (password)');
          }
          const password = (passwordVal !== undefined && typeof passwordVal === 'string') ? passwordVal : null;
          const resolvedPath = ensureSafePath(filenameVal, this);

          const dbObj: Record<string, RuntimeValue> = Object.create(null);
          
          dbObj.collection = {
            type: 'function',
            name: 'collection',
            params: [{ name: 'colName' }],
            body: {} as any,
            closure: {} as any,
            isBuiltin: true,
            builtin: (...colArgs: RuntimeValue[]): RuntimeValue => {
              const [colNameVal] = colArgs;
              if (typeof colNameVal !== 'string' || colNameVal.trim() === '') {
                throw new Error('collection expects a non-empty string collection name');
              }
              const colName = colNameVal.trim();

              const helperReadDb = (): Record<string, any[]> => {
                if (!fs.existsSync(resolvedPath)) {
                  return Object.create(null);
                }
                try {
                  let content = fs.readFileSync(resolvedPath, 'utf8');
                  if (password) {
                    const parts = content.split(':');
                    if (parts.length === 2) {
                      const crypto = require('crypto');
                      const iv = Buffer.from(parts[0], 'hex');
                      const key = crypto.createHash('sha256').update(String(password)).digest();
                      const decipher = crypto.createDecipheriv('aes-256-cbc', key, iv);
                      let decrypted = decipher.update(parts[1], 'hex', 'utf8');
                      decrypted += decipher.final('utf8');
                      content = decrypted;
                    } else {
                      throw new Error('Database file is not in encrypted format');
                    }
                  }
                  const parsed = JSON.parse(content);
                  return stripPrototypes(parsed) || Object.create(null);
                } catch (e) {
                  return Object.create(null);
                }
              };

              const helperWriteDb = (data: Record<string, any[]>): void => {
                let content = JSON.stringify(data, null, 2);
                if (password) {
                  const crypto = require('crypto');
                  const key = crypto.createHash('sha256').update(String(password)).digest();
                  const iv = crypto.randomBytes(16);
                  const cipher = crypto.createCipheriv('aes-256-cbc', key, iv);
                  let encrypted = cipher.update(content, 'utf8', 'hex');
                  encrypted += cipher.final('hex');
                  content = iv.toString('hex') + ':' + encrypted;
                }
                fs.writeFileSync(resolvedPath, content, 'utf8');
              };

              const colObj: Record<string, RuntimeValue> = Object.create(null);

              colObj.insert = {
                type: 'function',
                name: 'insert',
                params: [{ name: 'doc' }],
                body: {} as any,
                closure: {} as any,
                isBuiltin: true,
                builtin: (...insertArgs: RuntimeValue[]): RuntimeValue => {
                  const [docVal] = insertArgs;
                  if (typeof docVal !== 'object' || docVal === null || Array.isArray(docVal)) {
                    throw new Error('insert expects a document object');
                  }
                  
                  const doc = stripPrototypes(JSON.parse(JSON.stringify(docVal)));
                  if (!doc._id) {
                    doc._id = Math.random().toString(36).substring(2, 11);
                  }

                  const dbData = helperReadDb();
                  if (!dbData[colName]) {
                    dbData[colName] = [];
                  }
                  dbData[colName].push(doc);
                  helperWriteDb(dbData);
                  return doc;
                }
              };

              const matchesQuery = (doc: Record<string, any>, query: Record<string, any>): boolean => {
                for (const [k, v] of Object.entries(query)) {
                  if (doc[k] !== v) return false;
                }
                return true;
              };

              colObj.find = {
                type: 'function',
                name: 'find',
                params: [{ name: 'query', defaultValue: null as any }],
                body: {} as any,
                closure: {} as any,
                isBuiltin: true,
                builtin: (...findArgs: RuntimeValue[]): RuntimeValue => {
                  const [queryVal] = findArgs;
                  const query = (queryVal && typeof queryVal === 'object' && !Array.isArray(queryVal)) 
                    ? queryVal as Record<string, any> 
                    : null;

                  const dbData = helperReadDb();
                  const docs = dbData[colName] || [];
                  if (!query) {
                    return docs;
                  }
                  return docs.filter(doc => matchesQuery(doc, query));
                }
              };

              colObj.update = {
                type: 'function',
                name: 'update',
                params: [{ name: 'query' }, { name: 'updateObj' }],
                body: {} as any,
                closure: {} as any,
                isBuiltin: true,
                builtin: (...updateArgs: RuntimeValue[]): RuntimeValue => {
                  const [queryVal, updateObjVal] = updateArgs;
                  if (typeof queryVal !== 'object' || queryVal === null || Array.isArray(queryVal)) {
                    throw new Error('update expects a query object as the first argument');
                  }
                  if (typeof updateObjVal !== 'object' || updateObjVal === null || Array.isArray(updateObjVal)) {
                    throw new Error('update expects an update object as the second argument');
                  }

                  const query = queryVal as Record<string, any>;
                  const updateObj = updateObjVal as Record<string, any>;

                  const dbData = helperReadDb();
                  const docs = dbData[colName] || [];
                  let updatedCount = 0;

                  for (const doc of docs) {
                    if (matchesQuery(doc, query)) {
                      for (const [k, v] of Object.entries(updateObj)) {
                        doc[k] = v;
                      }
                      updatedCount++;
                    }
                  }

                  if (updatedCount > 0) {
                    helperWriteDb(dbData);
                  }
                  return updatedCount;
                }
              };

              colObj.delete = {
                type: 'function',
                name: 'delete',
                params: [{ name: 'query' }],
                body: {} as any,
                closure: {} as any,
                isBuiltin: true,
                builtin: (...deleteArgs: RuntimeValue[]): RuntimeValue => {
                  const [queryVal] = deleteArgs;
                  if (typeof queryVal !== 'object' || queryVal === null || Array.isArray(queryVal)) {
                    throw new Error('delete expects a query object');
                  }

                  const query = queryVal as Record<string, any>;
                  const dbData = helperReadDb();
                  const docs = dbData[colName] || [];
                  
                  const remaining = docs.filter(doc => !matchesQuery(doc, query));
                  const deletedCount = docs.length - remaining.length;

                  if (deletedCount > 0) {
                    dbData[colName] = remaining;
                    helperWriteDb(dbData);
                  }
                  return deletedCount;
                }
              };

              return colObj;
            }
          };

          return dbObj;
        }
      });
      return exports;
    } else if (source === 'std/theory') {
      const CHORD_MAP: Record<string, number[]> = {
        'M': [0, 4, 7], 'maj': [0, 4, 7],
        'm': [0, 3, 7], 'min': [0, 3, 7],
        'dim': [0, 3, 6], 'aug': [0, 4, 8],
        '7': [0, 4, 7, 10], 'M7': [0, 4, 7, 11], 'maj7': [0, 4, 7, 11],
        'm7': [0, 3, 7, 10], 'sus2': [0, 2, 7], 'sus4': [0, 5, 7]
      };
      const SCALE_MAP: Record<string, number[]> = {
        'major': [0, 2, 4, 5, 7, 9, 11],
        'minor': [0, 2, 3, 5, 7, 8, 10],
        'dorian': [0, 2, 3, 5, 7, 9, 10],
        'phrygian': [0, 1, 3, 5, 7, 8, 10],
        'lydian': [0, 2, 4, 6, 7, 9, 11],
        'mixolydian': [0, 2, 4, 5, 7, 9, 10],
        'locrian': [0, 1, 3, 5, 6, 8, 10]
      };
      const NOTE_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];

      exports.set('chord', {
        type: 'function',
        name: 'chord',
        params: [{ name: 'root' }, { name: 'type', defaultValue: 'M' }],
        body: {} as any,
        closure: {} as any,
        isBuiltin: true,
        builtin: (...args: RuntimeValue[]): RuntimeValue => {
          const root = args[0];
          const type = args[1];
          const rootNote = stringify(root);
          const chordType = stringify(type);
          const intervals = CHORD_MAP[chordType] || [0];
          
          const match = rootNote.match(/^([A-G]#?)(\d)$/);
          if (!match) return [rootNote];
          const name = match[1];
          const octave = parseInt(match[2]);
          const baseIdx = NOTE_NAMES.indexOf(name);

          return intervals.map(interval => {
            let idx = baseIdx + interval;
            let oct = octave + Math.floor(idx / 12);
            return NOTE_NAMES[idx % 12] + oct;
          });
        }
      } as any);

      exports.set('scale', {
        type: 'function',
        name: 'scale',
        params: [{ name: 'root' }, { name: 'type', defaultValue: 'major' }],
        body: {} as any,
        closure: {} as any,
        isBuiltin: true,
        builtin: (...args: RuntimeValue[]): RuntimeValue => {
          const root = args[0];
          const type = args[1];
          const rootNote = stringify(root);
          const scaleType = stringify(type);
          const intervals = SCALE_MAP[scaleType] || [0];
          
          const match = rootNote.match(/^([A-G]#?)(\d)$/);
          if (!match) return [rootNote];
          const name = match[1];
          const octave = parseInt(match[2]);
          const baseIdx = NOTE_NAMES.indexOf(name);

          return intervals.map(interval => {
            let idx = baseIdx + interval;
            let oct = octave + Math.floor(idx / 12);
            return NOTE_NAMES[idx % 12] + oct;
          });
        }
      } as any);

      exports.set('transpose', {
        type: 'function',
        name: 'transpose',
        params: [{ name: 'notes' }, { name: 'steps' }],
        body: {} as any,
        closure: {} as any,
        isBuiltin: true,
        builtin: (...args: RuntimeValue[]): RuntimeValue => {
          const notes = args[0];
          const steps = args[1];
          const s = typeof steps === 'number' ? steps : 0;
          const noteList = Array.isArray(notes) ? notes : [notes];

          return noteList.map(n => {
            const noteStr = stringify(n);
            const match = noteStr.match(/^([A-G]#?)(\d)$/);
            if (!match) return noteStr;
            const name = match[1];
            const octave = parseInt(match[2]);
            const idx = NOTE_NAMES.indexOf(name) + s;
            const newName = NOTE_NAMES[((idx % 12) + 12) % 12];
            const newOctave = octave + Math.floor(idx / 12);
            return newName + newOctave;
          });
        }
      } as any);

      exports.set('duration', {
        type: 'function',
        name: 'duration',
        params: [{ name: 'minutes' }, { name: 'seconds' }],
        body: {} as any,
        closure: {} as any,
        isBuiltin: true,
        builtin: (...args: RuntimeValue[]): RuntimeValue => {
          const min = typeof args[0] === 'number' ? args[0] : 0;
          const sec = typeof args[1] === 'number' ? args[1] : 0;
          return (min * 60 + sec) * 1000;
        }
      } as any);

      exports.set('bar', {
        type: 'function',
        name: 'bar',
        params: [{ name: 'bars' }, { name: 'bpm' }, { name: 'beatsPerBar', defaultValue: 4 }],
        body: {} as any,
        closure: {} as any,
        isBuiltin: true,
        builtin: (...args: RuntimeValue[]): RuntimeValue => {
          const bars = typeof args[0] === 'number' ? args[0] : 0;
          const bpm = (args.length > 1 && typeof args[1] === 'number') ? args[1] : 120;
          const beatsPerBar = (args.length > 2 && typeof args[2] === 'number') ? args[2] : 4;
          return bars * beatsPerBar * (60000 / bpm);
        }
      } as any);

      return exports;
    } else if (source === 'std/audio') {
      exports.set('beep', {
        type: 'function',
        name: 'beep',
        params: [{ name: 'freq' }, { name: 'ms' }],
        body: {} as any,
        closure: {} as any,
        isBuiltin: true,
        builtin: async (...args: RuntimeValue[]): Promise<RuntimeValue> => {
          const freq = typeof args[0] === 'number' ? args[0] : 440;
          const ms = typeof args[1] === 'number' ? args[1] : 200;
          const wav = generateWav(freq, ms, 'sine', { attack: 10, release: 10 });
          const tmp = path.join(process.cwd(), `.tmp_beep_${Date.now()}.wav`);
          fs.writeFileSync(tmp, wav);
          try {
            if (process.platform === 'darwin') execSync(`afplay "${tmp}"`);
            else if (process.platform === 'win32') execSync(`powershell -c "(New-Object Media.SoundPlayer '${tmp}').PlaySync()"`);
          } catch {} finally { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); }
          return null;
        }
      });
      exports.set('play', {
        type: 'function',
        name: 'play',
        params: [{ name: 'note' }, { name: 'ms' }, { name: 'options', defaultValue: {} as any }],
        body: {} as any,
        closure: {} as any,
        isBuiltin: true,
        builtin: async (...args: RuntimeValue[]): Promise<RuntimeValue> => {
          const note = typeof args[0] === 'string' ? args[0] : 'C4';
          const ms = typeof args[1] === 'number' ? args[1] : 500;
          const opts = (args[2] && typeof args[2] === 'object' ? args[2] : {}) as any;
          const freq = getFrequency(note);
          const wav = generateWav(freq, ms, opts.type || 'sine', opts);
          const tmp = path.join(process.cwd(), `.tmp_play_${Date.now()}.wav`);
          fs.writeFileSync(tmp, wav);
          try {
            if (process.platform === 'darwin') execSync(`afplay "${tmp}"`);
            else if (process.platform === 'win32') execSync(`powershell -c "(New-Object Media.SoundPlayer '${tmp}').PlaySync()"`);
          } catch {} finally { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); }
          return null;
        }
      });
      exports.set('synth', {
        type: 'function',
        name: 'synth',
        params: [{ name: 'freq' }, { name: 'ms' }, { name: 'type' }, { name: 'options', defaultValue: {} as any }],
        body: {} as any,
        closure: {} as any,
        isBuiltin: true,
        builtin: (freq, ms, type, options): RuntimeValue => {
          const f = typeof freq === 'number' ? freq : (typeof freq === 'string' ? getFrequency(freq) : 440);
          const m = typeof ms === 'number' ? ms : 500;
          const t = typeof type === 'string' ? type : 'sine';
          const opts = (options && typeof options === 'object' ? options : {}) as any;
          return generateWav(f, m, t, opts).toString('base64');
        }
      });
      exports.set('save', {
        type: 'function',
        name: 'save',
        params: [{ name: 'path' }, { name: 'freq' }, { name: 'ms' }, { name: 'type' }, { name: 'options', defaultValue: {} as any }],
        body: {} as any,
        closure: {} as any,
        isBuiltin: true,
        builtin: (filePath, freq, ms, type, options): RuntimeValue => {
          // Packaged games receive registered assets from their manifest. Re-running
          // build-time synthesis inside a read-only application bundle is a no-op.
          if (process.env.SESI_GAME_PACKAGED === '1') return true;
          const f = typeof freq === 'number' ? freq : (typeof freq === 'string' ? getFrequency(freq) : 440);
          const m = typeof ms === 'number' ? ms : 500;
          const t = typeof type === 'string' ? type : 'sine';
          const opts = (options && typeof options === 'object' ? options : {}) as any;
          const wav = generateWav(f, m, t, opts);
          const absPath = ensureSafePath(stringify(filePath), this);
          fs.writeFileSync(absPath, wav);
          return true;
        }
      });
      exports.set('load', {
        type: 'function',
        name: 'load',
        params: [{ name: 'path' }],
        body: {} as any,
        closure: {} as any,
        isBuiltin: true,
        builtin: (filePath): RuntimeValue => {
          const absPath = ensureSafePath(stringify(filePath), this);
          if (!fs.existsSync(absPath)) throw new Error(`Audio file not found: ${filePath}`);
          const buffer = fs.readFileSync(absPath);
          // Very simple WAV parser (skips header to find data)
          const dataOffset = buffer.indexOf('data') + 4;
          if (dataOffset < 4) throw new Error('Invalid WAV file: data chunk not found');
          const dataSize = buffer.readUInt32LE(dataOffset);
          const samples = new Int16Array(buffer.buffer, buffer.byteOffset + dataOffset + 4, dataSize / 2);
          
          return {
            type: 'audio_sample',
            samples: Array.from(samples).map(s => s / 32767),
            sampleRate: 44100 // Assume 44.1k for now
          } as any;
        }
      });
      exports.set('kick', {
        type: 'function',
        name: 'kick',
        params: [{ name: 'ms', defaultValue: 300 }, { name: 'vol', defaultValue: 1.0 }],
        body: {} as any,
        closure: {} as any,
        isBuiltin: true,
        builtin: (...args: RuntimeValue[]): RuntimeValue => {
            const ms = typeof args[0] === 'number' ? args[0] : 300;
            const vol = typeof args[1] === 'number' ? args[1] : 1.0;
            return generateWav(60, ms, 'kick', { vol }).toString('base64');
        }
      } as any);

      exports.set('snare', {
        type: 'function',
        name: 'snare',
        params: [{ name: 'ms', defaultValue: 200 }, { name: 'vol', defaultValue: 1.0 }],
        body: {} as any,
        closure: {} as any,
        isBuiltin: true,
        builtin: (...args: RuntimeValue[]): RuntimeValue => {
            const ms = typeof args[0] === 'number' ? args[0] : 200;
            const vol = typeof args[1] === 'number' ? args[1] : 1.0;
            return generateWav(440, ms, 'snare', { vol }).toString('base64');
        }
      } as any);

      exports.set('hat', {
        type: 'function',
        name: 'hat',
        params: [{ name: 'ms', defaultValue: 50 }, { name: 'vol', defaultValue: 1.0 }],
        body: {} as any,
        closure: {} as any,
        isBuiltin: true,
        builtin: (...args: RuntimeValue[]): RuntimeValue => {
            const ms = typeof args[0] === 'number' ? args[0] : 50;
            const vol = typeof args[1] === 'number' ? args[1] : 1.0;
            return generateWav(10000, ms, 'hat', { vol }).toString('base64');
        }
      } as any);

      exports.set('clap', {
        type: 'function',
        name: 'clap',
        params: [{ name: 'ms', defaultValue: 150 }, { name: 'vol', defaultValue: 1.0 }],
        body: {} as any,
        closure: {} as any,
        isBuiltin: true,
        builtin: (...args: RuntimeValue[]): RuntimeValue => {
            const ms = typeof args[0] === 'number' ? args[0] : 150;
            const vol = typeof args[1] === 'number' ? args[1] : 1.0;
            return generateWav(800, ms, 'clap', { vol }).toString('base64');
        }
      } as any);

      exports.set('sf2', {
        type: 'function',
        name: 'sf2',
        params: [{ name: 'path' }, { name: 'options', defaultValue: {} as any }],
        body: {} as any,
        closure: {} as any,
        isBuiltin: true,
        builtin: (...args: RuntimeValue[]): RuntimeValue => {
            const sf2Path = ensureSafePath(stringify(args[0]), this);
            const opts = (args[1] && typeof args[1] === 'object' ? args[1] : {}) as any;
            
            const inst = typeof opts.instrument === 'number' ? opts.instrument : 0;
            const chan = typeof opts.channel === 'number' ? opts.channel : 0;
            const gain = typeof opts.gain === 'number' ? opts.gain : 1.5;

            return {
                type: 'function',
                name: 'sf2_instrument',
                params: [{ name: 'note' }, { name: 'ms' }],
                body: {} as any,
                closure: {} as any,
                isBuiltin: true,
                builtin: (...innerArgs: RuntimeValue[]): RuntimeValue => {
                    return {
                        note: innerArgs[0],
                        ms: typeof innerArgs[1] === 'number' ? innerArgs[1] : 500,
                        is_sf2: true,
                        sf2_path: sf2Path,
                        instrument: inst,
                        channel: chan,
                        gain: gain
                    } as any;
                }
            } as any;
        }
      } as any);

      exports.set('sequence', {
        type: 'function',
        name: 'sequence',
        params: [{ name: 'path' }, { name: 'notes' }, { name: 'type' }, { name: 'options', defaultValue: {} as any }],
        body: {} as any,
        closure: {} as any,
        isBuiltin: true,
        builtin: (...args: RuntimeValue[]): RuntimeValue => {
          const filePath = args[0];
          const notesVal = args[1];
          const type = args[2];
          const options = args[3];
          if (!Array.isArray(notesVal)) throw new Error('sequence expects an array of notes');
          const t = typeof type === 'string' ? type : 'sine';
          const globalOpts = (options && typeof options === 'object' ? options : {}) as any;
          const sampleRate = 44100;
          
          let totalSamples = 0;
          const noteData = notesVal.map(val => {
            const n = val as any;

            if (n && typeof n === 'object' && n.type === 'audio_sample') {
                const samples = n.samples;
                const len = samples.length;
                totalSamples += len;
                return { isSample: true, samples: samples, opts: {} };
            }

            const rawNote = (typeof n === 'object' && n !== null && !Array.isArray(n)) ? (n.note || 'C4') : n;

            if (rawNote && typeof rawNote === 'object' && rawNote.type === 'audio_sample') {
                const samples = rawNote.samples;
                const len = samples.length;
                totalSamples += len;
                return { isSample: true, samples: samples, opts: n };
            }

            const ms = (typeof n === 'object' && n !== null && !Array.isArray(n) && typeof n.ms === 'number') ? n.ms : 500;
            const opts = (typeof n === 'object' && n !== null && !Array.isArray(n)) ? n : {};
            
            const notes = Array.isArray(rawNote) ? rawNote : [rawNote];
            const freqs = notes.map(note => (typeof note === 'number' ? note : getFrequency(stringify(note))));
            
            const samples = Math.floor(sampleRate * (ms / 1000));
            totalSamples += samples;
            return { freqs, samples, opts: { ...globalOpts, ...opts } };
          });

          const masterBufferL = new Float32Array(totalSamples);
          const masterBufferR = new Float32Array(totalSamples);
          let masterOffset = 0;

          for (const nd of noteData) {
            if (nd.isSample) {
                const vol = nd.opts.vol !== undefined ? nd.opts.vol : 1.0;
                const pan = nd.opts.pan !== undefined ? nd.opts.pan : 0.0;
                for (let i = 0; i < nd.samples.length; i++) {
                    const s = nd.samples[i] * vol;
                    masterBufferL[masterOffset + i] = s * (1.0 - Math.max(0, pan));
                    masterBufferR[masterOffset + i] = s * (1.0 - Math.max(0, -pan));
                }
                masterOffset += nd.samples.length;
                continue;
            }

            const attack = nd.opts.attack || 10;
            const release = nd.opts.release || 50;
            const attackSamples = Math.floor(sampleRate * (attack / 1000));
            const releaseSamples = Math.floor(sampleRate * (release / 1000));
            const vol = nd.opts.vol !== undefined ? nd.opts.vol : 1.0;
            const pan = nd.opts.pan !== undefined ? nd.opts.pan : 0.0;
            const cutoff = nd.opts.cutoff !== undefined ? nd.opts.cutoff : 20000;

            let lp_last = 0;
            const alpha = Math.min(1.0, (2 * Math.PI * cutoff) / sampleRate);

            for (let i = 0; i < nd.samples; i++) {
              let combinedSample = 0;
              const time = i / sampleRate;
              
              const freqs = nd.freqs || [];
              for (const freq of freqs) {
                let s = 0;
                const waveType = nd.opts.type || t;
                if (waveType === 'kick') {
                  const pitchEnv = Math.exp(-15.0 * time);
                  const f = 40 + 150 * pitchEnv;
                  s = Math.sin(2 * Math.PI * f * time);
                  if (i < 500) s += (Math.random() * 2 - 1) * Math.exp(-i / 100) * 0.5;
                } else if (waveType === 'snare') {
                  const body = Math.sin(2 * Math.PI * 180 * time) * Math.exp(-10.0 * time);
                  const noise = (Math.random() * 2 - 1) * Math.exp(-15.0 * time) * 0.6;
                  s = body + noise;
                } else if (waveType === 'hat') {
                  s = (Math.random() * 2 - 1) * Math.exp(-40.0 * time) * 0.5;
                } else if (waveType === 'clap') {
                  if (i < 4000) {
                    const offsets = [0, 441, 882, 1323];
                    for (const off of offsets) {
                      if (i >= off) {
                        const local_t = (i - off) / sampleRate;
                        s += (Math.random() * 2 - 1) * Math.exp(-50.0 * local_t) * 0.4;
                      }
                    }
                  }
                } else if (waveType === 'sine') s = Math.sin(2 * Math.PI * freq * time);
                else if (waveType === 'square') s = Math.sin(2 * Math.PI * freq * time) >= 0 ? 0.3 : -0.3;
                else if (waveType === 'saw') s = 0.6 * (2 * (time * freq - Math.floor(time * freq + 0.5)));
                else if (waveType === 'triangle') s = 0.6 * (2 * Math.abs(2 * (time * freq - Math.floor(time * freq + 0.5))) - 1);
                else if (waveType === 'noise') s = (Math.random() * 2 - 1) * 0.4;
                combinedSample += s;
              }
              
              if (freqs.length > 1) combinedSample = combinedSample / Math.sqrt(freqs.length);

              lp_last = lp_last + alpha * (combinedSample - lp_last);
              combinedSample = (cutoff < 19000) ? lp_last : combinedSample;

              let envelope = 1.0;
              if (i < attackSamples) envelope = i / attackSamples;
              else if (i > nd.samples - releaseSamples) envelope = (nd.samples - i) / releaseSamples;
              
              combinedSample = combinedSample * envelope * vol;

              masterBufferL[masterOffset + i] = combinedSample * (1.0 - Math.max(0, pan));
              masterBufferR[masterOffset + i] = combinedSample * (1.0 - Math.max(0, -pan));
            }
            masterOffset += nd.samples;
          }

          let peak = 0;
          for (let i = 0; i < totalSamples; i++) {
              peak = Math.max(peak, Math.abs(masterBufferL[i]), Math.abs(masterBufferR[i]));
          }
          const scale = peak > 0 ? (0.95 / peak) : 1.0;

          const buffer = Buffer.alloc(44 + totalSamples * 4);
          buffer.write('RIFF', 0);
          buffer.writeUInt32LE(36 + totalSamples * 4, 4);
          buffer.write('WAVE', 8);
          buffer.write('fmt ', 12);
          buffer.writeUInt32LE(16, 16);
          buffer.writeUInt16LE(1, 20);
          buffer.writeUInt16LE(2, 22);
          buffer.writeUInt32LE(sampleRate, 24);
          buffer.writeUInt32LE(sampleRate * 4, 28);
          buffer.writeUInt16LE(4, 32);
          buffer.writeUInt16LE(16, 34);
          buffer.write('data', 36);
          buffer.writeUInt32LE(totalSamples * 4, 40);

          for (let i = 0; i < totalSamples; i++) {
            const L = Math.max(-1, Math.min(1, masterBufferL[i] * scale));
            const R = Math.max(-1, Math.min(1, masterBufferR[i] * scale));
            buffer.writeInt16LE(Math.floor(L * 32767), 44 + i * 4);
            buffer.writeInt16LE(Math.floor(R * 32767), 44 + i * 4 + 2);
          }

          const absPath = ensureSafePath(stringify(filePath), this);
          fs.writeFileSync(absPath, buffer);
          return true;
        }
      } as any);
      exports.set('midi', {
        type: 'function',
        name: 'midi',
        params: [{ name: 'path' }, { name: 'tracks' }],
        body: {} as any,
        closure: {} as any,
        isBuiltin: true,
        builtin: (filePath: any, tracksVal: any): RuntimeValue => {
          const outPath = stringify(filePath);
          const absPath = ensureSafePath(outPath, this);
          if (!Array.isArray(tracksVal)) {
            throw new Error('midi expects an array of notes (track) or an array of tracks');
          }
          let tracksArray: any[];
          if (tracksVal.length > 0 && Array.isArray(tracksVal[0])) {
            tracksArray = tracksVal;
          } else {
            tracksArray = [tracksVal];
          }
          const midiBuffer = buildFullMidi(tracksArray);
          fs.writeFileSync(absPath, midiBuffer);
          return true;
        }
      } as any);
      exports.set('render', {
        type: 'function',
        name: 'render',
        params: [{ name: 'sf2_path' }, { name: 'tracks' }, { name: 'output_path' }, { name: 'options', defaultValue: {} as any }],
        body: {} as any,
        closure: {} as any,
        isBuiltin: true,
        builtin: async (...args: RuntimeValue[]): Promise<RuntimeValue> => {
            const sf2Path = ensureSafePath(stringify(args[0]), this);
            const tracksVal = args[1];
            const outPath = stringify(args[2]);
            const opts = (args[3] && typeof args[3] === 'object' ? args[3] : {}) as any;

            if (!Array.isArray(tracksVal)) throw new Error('render expects an array of tracks');
            
            // 1. Build a full MIDI file from tracks
            const midiBuffer = buildFullMidi(tracksVal as any[]);
            const tmpMidi = path.join(process.cwd(), `.tmp_full_${Date.now()}.mid`);
            fs.writeFileSync(tmpMidi, midiBuffer);

            // 2. Render once
            let fluidsynthPath = 'fluidsynth';
            // ... (path detection logic from before, using a helper function for reuse would be better but keeping it here for simplicity)
            const commonPaths = process.platform === 'win32' ? [
                'C:\\Program Files\\fluidsynth\\bin\\fluidsynth.exe',
                'C:\\Program Files (x86)\\fluidsynth\\bin\\fluidsynth.exe'
            ] : ['/usr/local/bin/fluidsynth', '/usr/bin/fluidsynth', '/opt/homebrew/bin/fluidsynth'];
            const found = commonPaths.find(p => fs.existsSync(p));
            if (found) fluidsynthPath = `"${found}"`;
            
            const gain = typeof opts.gain === 'number' ? opts.gain : 1.2;
            const absOutPath = ensureSafePath(outPath, this);

            try {
                execSync(`${fluidsynthPath} -ni -g ${gain} -F "${absOutPath}" -q "${sf2Path}" "${tmpMidi}"`, { stdio: 'inherit' });
                
                // If path is "memory", return the sample instead of writing a file
                if (outPath === 'memory') {
                    const wavBuffer = fs.readFileSync(absOutPath);
                    const dataOffset = wavBuffer.indexOf('data') + 4;
                    const dataSize = wavBuffer.readUInt32LE(dataOffset);
                    const samples = new Int16Array(wavBuffer.buffer, wavBuffer.byteOffset + dataOffset + 4, dataSize / 2);
                    if (fs.existsSync(absOutPath)) fs.unlinkSync(absOutPath);
                    return {
                        type: 'audio_sample',
                        samples: Array.from(samples).map(s => s / 32767),
                        sampleRate: 44100
                    } as any;
                }
                return true;
            } finally {
                if (fs.existsSync(tmpMidi)) fs.unlinkSync(tmpMidi);
            }
        }
      } as any);

      exports.set('comp', {
        type: 'function',
        name: 'comp',
        params: [{ name: 'sf2_path' }, { name: 'track' }, { name: 'options', defaultValue: {} as any }],
        body: {} as any,
        closure: {} as any,
        isBuiltin: true,
        builtin: async (...args: RuntimeValue[]): Promise<RuntimeValue> => {
            const sf2Path = ensureSafePath(stringify(args[0]), this);
            const track = args[1];
            const opts = (args[2] && typeof args[2] === 'object' ? args[2] : {}) as any;

            if (!Array.isArray(track)) throw new Error('comp expects an array of notes');
            
            const midiBuffer = buildFullMidi([track]);
            const tmpMidi = path.join(process.cwd(), `.tmp_comp_${Date.now()}.mid`);
            const tmpWav = path.join(process.cwd(), `.tmp_comp_${Date.now()}.wav`);
            fs.writeFileSync(tmpMidi, midiBuffer);

            let fluidsynthPath = 'fluidsynth';
            const commonPaths = process.platform === 'win32' ? [
                'C:\\Program Files\\fluidsynth\\bin\\fluidsynth.exe',
                'C:\\Program Files (x86)\\fluidsynth\\bin\\fluidsynth.exe'
            ] : ['/usr/local/bin/fluidsynth', '/usr/bin/fluidsynth', '/opt/homebrew/bin/fluidsynth'];
            const found = commonPaths.find(p => fs.existsSync(p));
            if (found) fluidsynthPath = `"${found}"`;
            
            const gain = typeof opts.gain === 'number' ? opts.gain : 2.0;

            try {
                execSync(`${fluidsynthPath} -ni -g ${gain} -F "${tmpWav}" -q "${sf2Path}" "${tmpMidi}"`, { stdio: 'ignore' });
                const wavBuffer = fs.readFileSync(tmpWav);
                const dataOffset = wavBuffer.indexOf('data') + 4;
                const dataSize = wavBuffer.readUInt32LE(dataOffset);
                const samples = new Int16Array(wavBuffer.buffer, wavBuffer.byteOffset + dataOffset + 4, dataSize / 2);
                
                return {
                    type: 'audio_sample',
                    samples: Array.from(samples).map(s => s / 32767),
                    sampleRate: 44100
                } as any;
            } finally {
                if (fs.existsSync(tmpMidi)) fs.unlinkSync(tmpMidi);
                if (fs.existsSync(tmpWav)) fs.unlinkSync(tmpWav);
            }
        }
      } as any);

      exports.set('mix', {
        type: 'function',
        name: 'mix',
        params: [{ name: 'path' }, { name: 'tracks' }, { name: 'type' }, { name: 'options', defaultValue: {} as any }],
        body: {} as any,
        closure: {} as any,
        isBuiltin: true,
        builtin: (filePath, tracksVal, type, options): RuntimeValue => {
          if (!Array.isArray(tracksVal)) throw new Error('mix expects an array of tracks');
          const t = typeof type === 'string' ? type : 'sine';
          const globalOpts = (options && typeof options === 'object' ? options : {}) as any;
          const sampleRate = 44100;

          // SoundFont note objects carry the patch, channel, and source path
          // selected by Audio.sf2(). Render those tracks as MIDI through
          // FluidSynth instead of silently treating them as oscillator notes.
          const flattenedNotes = (tracksVal as any[]).flatMap(track => Array.isArray(track) ? track : [track]);
          const soundFontNotes = flattenedNotes.filter(note => note && typeof note === 'object' && note.is_sf2 === true);
          if (soundFontNotes.length > 0) {
            const soundFontPaths = [...new Set(soundFontNotes.map(note => String(note.sf2_path)))];
            if (soundFontPaths.length !== 1) {
              throw new Error('Audio.mix supports one SoundFont file per render.');
            }

            const outputPath = ensureSafePath(stringify(filePath), this);
            const midiPath = path.join(process.cwd(), `.tmp_sf2_mix_${Date.now()}.mid`);
            fs.writeFileSync(midiPath, buildFullMidi(tracksVal as any[]));

            let fluidSynthPath = 'fluidsynth';
            const commonPaths = process.platform === 'win32' ? [
              'C:\\Program Files\\fluidsynth\\bin\\fluidsynth.exe',
              'C:\\Program Files (x86)\\fluidsynth\\bin\\fluidsynth.exe',
            ] : ['/usr/local/bin/fluidsynth', '/usr/bin/fluidsynth', '/opt/homebrew/bin/fluidsynth'];
            const installedPath = commonPaths.find(candidate => fs.existsSync(candidate));
            if (installedPath) fluidSynthPath = `"${installedPath}"`;

            const gain = typeof globalOpts.gain === 'number'
              ? globalOpts.gain
              : Math.max(...soundFontNotes.map(note => typeof note.gain === 'number' ? note.gain : 1.0));

            try {
              execSync(`${fluidSynthPath} -ni -g ${gain} -F "${outputPath}" -q "${soundFontPaths[0]}" "${midiPath}"`, { stdio: 'ignore' });
              return true;
            } finally {
              if (fs.existsSync(midiPath)) fs.unlinkSync(midiPath);
            }
          }

          // Process all tracks
          const allTracksData = tracksVal.map(track => {
            // Track can be a single pre-rendered sample or an array of notes
            const isSingleSample = (track && typeof track === 'object' && !Array.isArray(track) && track.type === 'audio_sample');
            const trackNotes = isSingleSample ? [track] : track;
            
            if (!Array.isArray(trackNotes)) throw new Error('Each track in mix must be an array of notes or a sample object');
            
            let trackSamples = 0;
            const notes = (trackNotes as any[]).map(val => {
              const n = val as any;
              
              // Support for pre-rendered audio samples
              if (n && typeof n === 'object' && n.type === 'audio_sample') {
                const samples = n.samples;
                const len = samples.length;
                const musicalLen = n.musicalDurationSamples || len;
                trackSamples += musicalLen;
                return { isSample: true, samples: samples, totalSamples: len, musicalDuration: musicalLen, opts: {} };
              }

              const rawNote = (typeof n === 'object' && n !== null && !Array.isArray(n)) ? (n.note || 'C4') : n;
              
              // Nested support for audio samples inside note objects
              if (rawNote && typeof rawNote === 'object' && rawNote.type === 'audio_sample') {
                  const samples = rawNote.samples;
                  const len = samples.length;
                  const musicalLen = rawNote.musicalDurationSamples || len;
                  trackSamples += musicalLen;
                  return { isSample: true, samples: samples, totalSamples: len, musicalDuration: musicalLen, opts: n };
              }

              const ms = (typeof n === 'object' && n !== null && !Array.isArray(n) && typeof n.ms === 'number') ? n.ms : 500;
              const opts = (typeof n === 'object' && n !== null && !Array.isArray(n)) ? n : {};

              const noteList = Array.isArray(rawNote) ? rawNote : [rawNote];
              const freqs = noteList.map(note => (typeof note === 'number' ? note : getFrequency(stringify(note))));

              const samples = Math.floor(sampleRate * (ms / 1000));
              trackSamples += samples;
              return { freqs, samples, opts: { ...globalOpts, ...opts } };
            });
            return { notes, totalSamples: trackSamples };
          });

          const maxSamples = Math.max(...allTracksData.map(d => d.totalSamples));
          const mixBufferL = new Float32Array(maxSamples);
          const mixBufferR = new Float32Array(maxSamples);

          for (const track of allTracksData) {
            let sampleOffset = 0;
            for (const nd of track.notes) {
              if (nd.isSample) {
                  const vol = nd.opts.vol !== undefined ? nd.opts.vol : 1.0;
                  const pan = nd.opts.pan !== undefined ? nd.opts.pan : 0.0;
                  for (let i = 0; i < nd.samples.length; i++) {
                      if (sampleOffset + i >= maxSamples) break;
                      const s = nd.samples[i] * vol;
                      mixBufferL[sampleOffset + i] += s * (1.0 - Math.max(0, pan));
                      mixBufferR[sampleOffset + i] += s * (1.0 - Math.max(0, -pan));
                  }
                  // Advance by musical duration, NOT audio data length (allows overlap)
                  sampleOffset += nd.musicalDuration;
                  continue;
              }

              const attack = nd.opts.attack !== undefined ? Math.max(1, nd.opts.attack) : 10;
              const release = nd.opts.release !== undefined ? Math.max(1, nd.opts.release) : 50;
              const attackSamples = Math.floor(sampleRate * (attack / 1000));
              const releaseSamples = Math.floor(sampleRate * (release / 1000));
              const vol = nd.opts.vol !== undefined ? nd.opts.vol : 1.0;
              const pan = nd.opts.pan !== undefined ? nd.opts.pan : 0.0;
              const cutoff = nd.opts.cutoff !== undefined ? nd.opts.cutoff : 20000;

              let lp_last = 0;
              const alpha = Math.min(1.0, (2 * Math.PI * cutoff) / sampleRate);

              for (let i = 0; i < nd.samples; i++) {
                if (sampleOffset + i >= maxSamples) break;
                if (nd.isSample) break;
                let combinedSample = 0;
                const time = i / sampleRate;

                const freqs = nd.freqs || [];
                for (const freq of freqs) {
                  let s = 0;
                  const waveType = nd.opts.type || t;
                  if (waveType === 'kick') {
                    const pitchEnv = Math.exp(-15.0 * time);
                    const f = 40 + 150 * pitchEnv;
                    s = Math.sin(2 * Math.PI * f * time);
                    if (i < 500) s += (Math.random() * 2 - 1) * Math.exp(-i / 100) * 0.5;
                  } else if (waveType === 'snare') {
                    const body = Math.sin(2 * Math.PI * 180 * time) * Math.exp(-10.0 * time);
                    const noise = (Math.random() * 2 - 1) * Math.exp(-15.0 * time) * 0.6;
                    s = body + noise;
                  } else if (waveType === 'hat') {
                    s = (Math.random() * 2 - 1) * Math.exp(-40.0 * time) * 0.5;
                  } else if (waveType === 'clap') {
                    if (i < 4000) {
                      const offsets = [0, 441, 882, 1323];
                      for (const off of offsets) {
                        if (i >= off) {
                          const local_t = (i - off) / sampleRate;
                          s += (Math.random() * 2 - 1) * Math.exp(-50.0 * local_t) * 0.4;
                        }
                      }
                    }
                  } else if (waveType === 'sine') s = Math.sin(2 * Math.PI * freq * time);
                  else if (waveType === 'square') s = Math.sin(2 * Math.PI * freq * time) >= 0 ? 0.3 : -0.3;
                  else if (waveType === 'saw') s = 0.6 * (2 * (time * freq - Math.floor(time * freq + 0.5)));
                  else if (waveType === 'triangle') s = 0.6 * (2 * Math.abs(2 * (time * freq - Math.floor(time * freq + 0.5))) - 1);
                  else if (waveType === 'noise') s = (Math.random() * 2 - 1) * 0.4;
                  combinedSample += s;
                }

                if (freqs.length > 1) combinedSample = combinedSample / Math.sqrt(freqs.length);

                // Filter
                lp_last = lp_last + alpha * (combinedSample - lp_last);
                combinedSample = (cutoff < 19000) ? lp_last : combinedSample;

                // Linear Envelope (Stable)
                let envelope = 1.0;
                if (i < attackSamples) {
                  envelope = i / attackSamples;
                } else if (i > nd.samples - releaseSamples) {
                  envelope = (nd.samples - i) / releaseSamples;
                }

                combinedSample = combinedSample * envelope * vol;
                
                mixBufferL[sampleOffset + i] += combinedSample * (1.0 - Math.max(0, pan));
                mixBufferR[sampleOffset + i] += combinedSample * (1.0 - Math.max(0, -pan));
              }
              sampleOffset += nd.samples;
            }
          }

          // Normalize and write to Stereo WAV with Hard Clamping
          const buffer = Buffer.alloc(44 + maxSamples * 4);
          buffer.write('RIFF', 0);
          buffer.writeUInt32LE(36 + maxSamples * 4, 4);
          buffer.write('WAVE', 8);
          buffer.write('fmt ', 12);
          buffer.writeUInt32LE(16, 16);
          buffer.writeUInt16LE(1, 20);
          buffer.writeUInt16LE(2, 22);
          buffer.writeUInt32LE(sampleRate, 24);
          buffer.writeUInt32LE(sampleRate * 4, 28);
          buffer.writeUInt16LE(4, 32);
          buffer.writeUInt16LE(16, 34);
          buffer.write('data', 36);
          buffer.writeUInt32LE(maxSamples * 4, 40);

          let peak = 0;
          for (let i = 0; i < maxSamples; i++) {
            peak = Math.max(peak, Math.abs(mixBufferL[i]), Math.abs(mixBufferR[i]));
          }
          const scale = peak > 0 ? (0.95 / peak) : 1.0;

          for (let i = 0; i < maxSamples; i++) {
            let L = mixBufferL[i] * scale;
            let R = mixBufferR[i] * scale;
            
            // Soft-Saturator (tanh approximation for "Hot" sound)
            if (globalOpts.saturate) {
                const s = typeof globalOpts.saturate === 'number' ? globalOpts.saturate : 1.5;
                L = Math.tanh(L * s);
                R = Math.tanh(R * s);
            }

            L = Math.max(-1, Math.min(1, L));
            R = Math.max(-1, Math.min(1, R));
            
            buffer.writeInt16LE(Math.floor(L * 32767), 44 + i * 4);
            buffer.writeInt16LE(Math.floor(R * 32767), 44 + i * 4 + 2);
          }

          const absPath = ensureSafePath(stringify(filePath), this);
          fs.writeFileSync(absPath, buffer);
          return true;
        }
      });
      return exports;
    } else if (source === 'std/draw') {
      const { finite, clamp, lerp, clamp255, colorComponents, noise, fractal } = createNumericHelpers();
      let elements: string[] = [];
      let defs: string[] = [];
      const layers = new RasterLayers();
      const antialiasRenderer = new RasterAntialias();
      let pixels = layers.clear();
      let antialias = false;

      const compositePixel = (source: PixelColor, destination: PixelColor): PixelColor => {
        if (source[3] === 255 || destination[3] === 0) return source;
        if (source[3] === 0) return destination;

        const sourceAlpha = source[3] / 255;
        const remainingAlpha = (destination[3] / 255) * (1 - sourceAlpha);
        const outputAlpha = sourceAlpha + remainingAlpha;
        return [
          Math.round((source[0] * sourceAlpha + destination[0] * remainingAlpha) / outputAlpha),
          Math.round((source[1] * sourceAlpha + destination[1] * remainingAlpha) / outputAlpha),
          Math.round((source[2] * sourceAlpha + destination[2] * remainingAlpha) / outputAlpha),
          Math.round(outputAlpha * 255),
        ];
      };

      const parsePixelColor = (value: RuntimeValue): PixelColor => {
        const color = stringify(value).trim().toLowerCase();
        const named: Record<string, [number, number, number, number]> = {
          transparent: [0, 0, 0, 0], black: [0, 0, 0, 255], white: [255, 255, 255, 255],
          red: [255, 0, 0, 255], green: [0, 128, 0, 255], blue: [0, 0, 255, 255],
          yellow: [255, 255, 0, 255], cyan: [0, 255, 255, 255], magenta: [255, 0, 255, 255],
          gray: [128, 128, 128, 255], grey: [128, 128, 128, 255], orange: [255, 165, 0, 255],
          purple: [128, 0, 128, 255],
        };
        if (Object.prototype.hasOwnProperty.call(named, color)) return named[color];

        const hex = color.match(/^#([0-9a-f]{3,8})$/i)?.[1];
        if (hex && [3, 4, 6, 8].includes(hex.length)) {
          const expanded = hex.length <= 4 ? hex.split('').map(char => char + char).join('') : hex;
          return [
            parseInt(expanded.slice(0, 2), 16),
            parseInt(expanded.slice(2, 4), 16),
            parseInt(expanded.slice(4, 6), 16),
            expanded.length === 8 ? parseInt(expanded.slice(6, 8), 16) : 255,
          ];
        }

        const rgb = color.match(/^rgba?\(\s*(\d+(?:\.\d+)?)\s*,\s*(\d+(?:\.\d+)?)\s*,\s*(\d+(?:\.\d+)?)(?:\s*,\s*(\d+(?:\.\d+)?%?))?\s*\)$/);
        if (rgb) {
          const byte = (component: string) => Math.max(0, Math.min(255, Math.round(Number(component))));
          const alpha = rgb[4] === undefined
            ? 255
            : rgb[4].endsWith('%')
              ? Math.max(0, Math.min(255, Math.round(Number(rgb[4].slice(0, -1)) * 2.55)))
              : Math.max(0, Math.min(255, Math.round(Number(rgb[4]) * 255)));
          return [byte(rgb[1]), byte(rgb[2]), byte(rgb[3]), alpha];
        }

        throw new Error(`Unsupported pixel color: ${color}`);
      };

      const parseColor = (color: RuntimeValue): number[] => {
        const [r, g, b, a] = parsePixelColor(color);
        return [r, g, b, a / 255];
      };
      const gradients = new RasterGradients(parsePixelColor);

      const colorByte = (value: number): number => Math.round(clamp(finite(value, 'color'), 0, 255));
      const rgb = (r: number, g: number, b: number): string => `rgb(${colorByte(r)}, ${colorByte(g)}, ${colorByte(b)})`;
      const rgba = (r: number, g: number, b: number, a = 1): string => `rgba(${colorByte(r)}, ${colorByte(g)}, ${colorByte(b)}, ${clamp(a)})`;
      const blend = (a: RuntimeValue, b: RuntimeValue, t = 0.5): string => {
        const first = parsePixelColor(a), second = parsePixelColor(b);
        const weight = clamp(t);
        const channels = first.map((value, index) => lerp(value, second[index], weight));
        return rgba(channels[0], channels[1], channels[2], channels[3] / 255);
      };
      const paletteRamp = (t: number, stops: RuntimeValue): string => {
        finite(t, 'palette_ramp');
        if (!Array.isArray(stops)) throw new Error('palette_ramp expects an array of [position, color] pairs');
        let previous: { position: number; color: string } | undefined;
        for (const stop of stops) {
          if (!Array.isArray(stop) || stop.length !== 2 || typeof stop[1] !== 'string') {
            throw new Error('palette_ramp expects [position, color] pairs');
          }
          const position = finite(stop[0], 'palette_ramp');
          const color = stop[1];
          if (t <= position) {
            if (!previous) return color;
            return blend(previous.color, color, (t - previous.position) / (position - previous.position));
          }
          previous = { position, color };
        }
        return previous?.color ?? 'transparent';
      };
      const roundedBoxDistance = (x: number, y: number, halfW: number, halfH: number, radius: number): number => {
        [x, y, halfW, halfH, radius].forEach(value => finite(value, 'rounded_box_distance'));
        const r = clamp(radius, 0, Math.min(halfW, halfH));
        const qx = Math.abs(x) - halfW + r;
        const qy = Math.abs(y) - halfH + r;
        return Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - r;
      };
      const capsuleDistance = (x: number, y: number, ax: number, ay: number, bx: number, by: number, radius: number): number => {
        [x, y, ax, ay, bx, by, radius].forEach(value => finite(value, 'capsule_distance'));
        const vx = bx - ax, vy = by - ay;
        const px = x - ax, py = y - ay;
        const length = Math.hypot(vx, vy);
        if (length === 0) return Math.hypot(px, py) - radius;
        const ux = vx / length, uy = vy / length;
        const along = clamp(px * ux + py * uy, 0, length);
        return Math.hypot(px - along * ux, py - along * uy) - radius;
      };
      const edgeCoverage = (distance: number, width: number): number => {
        finite(distance, 'edge_coverage'); finite(width, 'edge_coverage');
        if (width <= 0) return distance <= 0 ? 1 : 0;
        return Math.max(0, Math.min(1, 0.5 - distance / width));
      };
      const rgbaOver = (front: RuntimeValue, back: RuntimeValue): number[] => {
        const [fr, fg, fb, fa] = colorComponents(front, 4, 'rgba_over');
        const [br, bg, bb, ba] = colorComponents(back, 4, 'rgba_over');
        const backWeight = ba * (1 - fa);
        const alpha = fa + backWeight;
        if (alpha <= 0) return [0, 0, 0, 0];
        return [
          (fr * fa + br * backWeight) / alpha,
          (fg * fa + bg * backWeight) / alpha,
          (fb * fa + bb * backWeight) / alpha,
          alpha,
        ];
      };
      const warpedNoise = (x: number, y: number, strength: number, seed: number): number => {
        [x, y, strength, seed].forEach(value => finite(value, 'warped_noise'));
        const dx = noise(x * 0.5 + 17, y * 0.5 - 31, seed) - 0.5;
        const dy = noise(x * 0.5 - 23, y * 0.5 + 47, seed + 1) - 0.5;
        return fractal(x + dx * strength, y + dy * strength, 4, 0.5, 2, seed + 2);
      };
      const projectCamera = (x: number, y: number, z: number, centerX: number, centerY: number, focalPx: number, near: number): number[] | null => {
        [x, y, z, centerX, centerY, focalPx, near].forEach(value => finite(value, 'project_camera'));
        if (z <= Math.max(near, 0.000001)) return null;
        const scale = focalPx / z;
        return [centerX + x * scale, centerY - y * scale, z];
      };
      const distanceHaze = (surface: RuntimeValue, haze: RuntimeValue, distance: number, density: number): string => {
        finite(distance, 'distance_haze'); finite(density, 'distance_haze');
        const weight = 1 - Math.exp(-Math.max(distance, 0) * Math.max(density, 0));
        return blend(surface, haze, weight);
      };
      const supersample = async (x: number, y: number, sample: RuntimeValue, components: 3 | 4): Promise<number[]> => {
        const name = components === 3 ? 'supersample_rgb' : 'supersample_rgba';
        finite(x, name); finite(y, name);
        if (!sample || typeof sample !== 'object' || !('type' in sample) || sample.type !== 'function') {
          throw new Error(`${name} expects a sampling function`);
        }
        let red = 0, green = 0, blue = 0, alpha = 0;
        for (const dy of [-0.25, 0.25]) {
          for (const dx of [-0.25, 0.25]) {
            const value = await this.invokeNativeCallback(sample as RuntimeFunction, [x + dx, y + dy], true);
            const [r, g, b, a = 1] = colorComponents(value, components, name);
            const weight = clamp(a);
            red += r * weight;
            green += g * weight;
            blue += b * weight;
            alpha += weight;
          }
        }
        if (alpha === 0) return [0, 0, 0, 0];
        return [red / alpha, green / alpha, blue / alpha, alpha * 0.25];
      };
      const drawHelpers: Record<string, { params: string[]; call: Function }> = {
        rgb: { params: ['r', 'g', 'b'], call: rgb },
        rgba: { params: ['r', 'g', 'b', 'a'], call: rgba },
        channel: { params: ['n'], call: (n: number) =>
          clamp255(finite(n, 'channel')).toString(16).padStart(2, '0') },
        blend: { params: ['a', 'b', 't'], call: blend },
        noise: { params: ['x', 'y', 'seed'], call: noise },
        fractal: { params: ['x', 'y', 'octaves', 'persistence', 'lacunarity', 'seed'], call: fractal },
        palette_ramp: { params: ['t', 'stops'], call: paletteRamp },
        rounded_box_distance: { params: ['x', 'y', 'half_w', 'half_h', 'radius'], call: roundedBoxDistance },
        capsule_distance: { params: ['x', 'y', 'ax', 'ay', 'bx', 'by', 'radius'], call: capsuleDistance },
        edge_coverage: { params: ['distance', 'width'], call: edgeCoverage },
        rgba_over: { params: ['front', 'back'], call: rgbaOver },
        warped_noise: { params: ['x', 'y', 'strength', 'seed'], call: warpedNoise },
        project_camera: { params: ['x', 'y', 'z', 'center_x', 'center_y', 'focal_px', 'near'], call: projectCamera },
        distance_haze: { params: ['surface', 'haze', 'distance', 'density'], call: distanceHaze },
        supersample_rgb: { params: ['x', 'y', 'sample'], call: async (x: number, y: number, sample: RuntimeValue) => {
          const [r, g, b] = await supersample(x, y, sample, 3);
          return rgb(r, g, b);
        } },
        supersample_rgba: { params: ['x', 'y', 'sample'], call: (x: number, y: number, sample: RuntimeValue) =>
          supersample(x, y, sample, 4) },
        parse_color: { params: ['color'], call: parseColor },
      };
      for (const [name, helper] of Object.entries(drawHelpers)) {
        exports.set(name, {
          type: 'function', name, params: helper.params.map(name => ({ name })),
          body: {} as any, closure: {} as any, isBuiltin: true,
          builtin: (...args: RuntimeValue[]): RuntimeValue | Promise<RuntimeValue> => helper.call(...args),
        });
      }

      const pngChunk = (type: string, data: Buffer): Buffer => {
        const typeBuffer = Buffer.from(type, 'ascii');
        const crcInput = Buffer.concat([typeBuffer, data]);
        let crc = 0xffffffff;
        for (const byte of crcInput) {
          crc ^= byte;
          for (let bit = 0; bit < 8; bit++) {
            crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
          }
        }
        const chunk = Buffer.alloc(12 + data.length);
        chunk.writeUInt32BE(data.length, 0);
        typeBuffer.copy(chunk, 4);
        data.copy(chunk, 8);
        chunk.writeUInt32BE((crc ^ 0xffffffff) >>> 0, 8 + data.length);
        return chunk;
      };

      const renderPng = (widthValue: RuntimeValue, heightValue: RuntimeValue, backgroundValue: RuntimeValue, source: PixelBuffer, opacity = 1): Buffer => {
        const width = Math.floor(Number(widthValue));
        const height = Math.floor(Number(heightValue));
        if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
          throw new Error('save_png expects positive numeric width and height');
        }

        const background = parsePixelColor(backgroundValue ?? 'transparent');
        const scanlines = Buffer.alloc((width * 4 + 1) * height);
        for (let y = 0; y < height; y++) {
          const rowStart = y * (width * 4 + 1);
          scanlines[rowStart] = 0;
          for (let x = 0; x < width; x++) {
            const painted = source.get(`${x},${y}`);
            const rgba = painted ? compositePixel(opacity === 1 ? painted : withOpacity(painted, opacity), background) : background;
            const offset = rowStart + 1 + x * 4;
            scanlines[offset] = rgba[0];
            scanlines[offset + 1] = rgba[1];
            scanlines[offset + 2] = rgba[2];
            scanlines[offset + 3] = rgba[3];
          }
        }

        const header = Buffer.alloc(13);
        header.writeUInt32BE(width, 0);
        header.writeUInt32BE(height, 4);
        header[8] = 8;
        header[9] = 6;
        return Buffer.concat([
          Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
          pngChunk('IHDR', header),
          pngChunk('IDAT', deflateSync(scanlines)),
          pngChunk('IEND', Buffer.alloc(0)),
        ]);
      };

      const formatOptions = (opts: any): string => {
        if (!opts || typeof opts !== 'object') return '';
        return Object.entries(opts)
          .map(([k, v]) => ` ${k}="${stringify(v as any)}"`)
          .join('');
      };

      exports.set('clear', {
        type: 'function',
        name: 'clear',
        params: [],
        body: {} as any,
        closure: {} as any,
        isBuiltin: true,
        builtin: (): RuntimeValue => {
          elements = [];
          defs = [];
          pixels = layers.clear();
          gradients.clear();
          antialias = false;
          return null;
        }
      });
      const rasterFunction = (name: string, params: RuntimeFunction['params'], builtin: (...args: RuntimeValue[]) => RuntimeValue) => {
        exports.set(name, { type: 'function', name, params, body: {} as any, closure: {} as any, isBuiltin: true, builtin });
      };
      rasterFunction('antialiasing', [{ name: 'enabled', defaultValue: true as any }], enabled => {
        enabled = enabled ?? true;
        if (typeof enabled !== 'boolean') throw new Error('antialiasing expects a boolean');
        antialias = enabled;
        return null;
      });
      rasterFunction('pixel_gradient', [{ name: 'type' }, { name: 'id' }, { name: 'stops' }, { name: 'options', defaultValue: {} as any }], (type, id, stops, options) => {
        gradients.define(type, id, stops, options);
        return null;
      });
      rasterFunction('layer', [{ name: 'name', defaultValue: 'default' as any }, { name: 'options', defaultValue: {} as any }], (name, options) => {
        pixels = layers.select(name ?? 'default', options);
        return null;
      });
      rasterFunction('bump_map', [{ name: 'x' }, { name: 'y' }, { name: 'heights' }, { name: 'options', defaultValue: {} as any }], (x, y, heights, options) => {
        bumpMap(pixels, x, y, heights, options);
        return null;
      });
      exports.set('circle', {
        type: 'function',
        name: 'circle',
        params: [{ name: 'x' }, { name: 'y' }, { name: 'r' }, { name: 'fill' }, { name: 'options', defaultValue: {} as any }],
        body: {} as any,
        closure: {} as any,
        isBuiltin: true,
        builtin: (x, y, r, fill, opts): RuntimeValue => {
          elements.push(`<circle cx="${x}" cy="${y}" r="${r}" fill="${stringify(fill) || 'black'}"${formatOptions(opts)} />`);
          return null;
        }
      });
      exports.set('rect', {
        type: 'function',
        name: 'rect',
        params: [{ name: 'x' }, { name: 'y' }, { name: 'w' }, { name: 'h' }, { name: 'fill' }, { name: 'options', defaultValue: {} as any }],
        body: {} as any,
        closure: {} as any,
        isBuiltin: true,
        builtin: (x, y, w, h, fill, opts): RuntimeValue => {
          elements.push(`<rect x="${x}" y="${y}" width="${w}" height="${h}" fill="${stringify(fill) || 'black'}"${formatOptions(opts)} />`);
          return null;
        }
      });
      const drawPixel = (px: any, py: any, colorVal: RuntimeValue) => {
        const pixelX = Math.floor(Number(px));
        const pixelY = Math.floor(Number(py));
        if (Number.isFinite(pixelX) && Number.isFinite(pixelY)) {
          pixels.set(`${pixelX},${pixelY}`, parsePixelColor(colorVal));
        }
      };

      const paintBuffer = (target: PixelBuffer, source: PixelBuffer, blend: boolean) => {
        for (const [key, color] of source) {
          if (!blend) { target.set(key, color); continue; }
          if (!color[3]) continue;
          const previous = target.get(key);
          target.set(key, previous ? compositePixel(color, previous) : color);
        }
      };

      // Capture a single primitive's mask so its gradient spans the whole shape,
      // and overlapping edges of that primitive are composited only once.
      let edgeCoverageMask: Map<string, SubpixelMask> | undefined;
      const paintShape = (color: RuntimeValue, draw: (paint: RuntimeValue) => void) => {
        const gradient = gradients.resolve(color);
        if (!gradient && !antialias) { draw(color); return; }
        const target = pixels;
        const mask: PixelBuffer = new Map();
        const coverage = antialias ? new Map<string, SubpixelMask>() : undefined;
        edgeCoverageMask = coverage;
        pixels = mask;
        try { draw(gradient ? 'white' : color); }
        finally { pixels = target; edgeCoverageMask = undefined; }
        const rendered = gradient ? gradients.apply(mask, gradient) : mask;
        if (coverage) antialiasRenderer.paint(target, rendered, coverage, compositePixel);
        else paintBuffer(target, rendered, false);
      };

      const paintSampledPixel = (key: string, rgba: PixelColor, samples: SubpixelMask) => {
        if (!samples[0] && !samples[1]) return;
        pixels.set(key, rgba);
        if (!fullSubpixelMask(samples)) edgeCoverageMask!.set(key, samples);
      };

      const sampleShape = (left: number, top: number, right: number, bottom: number, color: RuntimeValue, contains: (x: number, y: number) => boolean) => {
        if (![left, top, right, bottom].every(Number.isFinite)) throw new Error('antialiased shape expects finite coordinates');
        const rgba = parsePixelColor(color);
        for (let y = Math.floor(top - 0.5); y <= Math.ceil(bottom + 0.5); y++) {
          for (let x = Math.floor(left - 0.5); x <= Math.ceil(right + 0.5); x++) {
            const samples: SubpixelMask = [0, 0];
            for (let sy = 0; sy < 8; sy++) {
              let row = 0;
              for (let sx = 0; sx < 8; sx++) {
                if (contains(x + subpixelOffsets[sx], y + subpixelOffsets[sy])) row |= 1 << sx;
              }
              samples[sy >>> 2] |= row << ((sy & 3) * 8);
            }
            paintSampledPixel(`${x},${y}`, rgba, samples);
          }
        }
      };

      const sampleContours = (contours: PixelPathSubpath[], color: RuntimeValue, filled: boolean) => {
        const points = contours.flatMap(contour => contour.points);
        if (!points.length) return;
        if (!points.every(point => point.every(Number.isFinite))) throw new Error('antialiased shape expects finite coordinates');
        const rgba = parsePixelColor(color);
        const samples = new Map<string, SubpixelMask>();
        const markRow = (x: number, y: number, sy: number, row: number) => {
          if (!row) return;
          const key = `${x},${y}`;
          let mask = samples.get(key);
          if (!mask) { mask = [0, 0]; samples.set(key, mask); }
          mask[sy >>> 2] |= row << ((sy & 3) * 8);
        };
        const fillContours = filled ? contours.filter(contour => contour.points.length >= 3) : [];
        if (fillContours.length) {
          let top = Infinity, bottom = -Infinity;
          for (const [_, y] of points) { top = Math.min(top, y); bottom = Math.max(bottom, y); }
          for (let y = Math.floor(top - 0.5); y <= Math.ceil(bottom + 0.5); y++) {
            for (let sy = 0; sy < 8; sy++) {
              const py = y + subpixelOffsets[sy];
              const intersections: number[] = [];
              for (const { points: pts } of fillContours) {
                for (let i = 0; i < pts.length; i++) {
                  const [ax, ay] = pts[i], [bx, by] = pts[(i + 1) % pts.length];
                  if ((ay > py) !== (by > py)) intersections.push(ax + (py - ay) * (bx - ax) / (by - ay));
                }
              }
              intersections.sort((a, b) => a - b);
              for (let i = 0; i + 1 < intersections.length; i += 2) {
                // Each span is measured in the same global subpixel grid as
                // the other shapes. Mark its horizontal samples in one step.
                const start = Math.ceil(intersections[i] * 8 - 0.5);
                const end = Math.ceil(intersections[i + 1] * 8 - 0.5);
                for (let x = Math.floor(start / 8); x * 8 < end; x++) {
                  const first = Math.max(0, start - x * 8);
                  const last = Math.min(8, end - x * 8);
                  if (last > first) markRow(x, y, sy, ((1 << (last - first)) - 1) << first);
                }
              }
            }
          }
        }
        for (const contour of contours) {
          const pts = contour.points;
          if (filled && pts.length >= 3) continue;
          const count = contour.closed ? pts.length : pts.length - 1;
          for (let i = 0; i < count; i++) {
            const [ax, ay] = pts[i], [bx, by] = pts[(i + 1) % pts.length];
            const dx = bx - ax, dy = by - ay, length = dx * dx + dy * dy;
            for (let y = Math.floor(Math.min(ay, by) - 1); y <= Math.ceil(Math.max(ay, by) + 1); y++) {
              for (let x = Math.floor(Math.min(ax, bx) - 1); x <= Math.ceil(Math.max(ax, bx) + 1); x++) {
                const px0 = x - ax, py0 = y - ay;
                const centerT = length ? clamp((px0 * dx + py0 * dy) / length) : 0;
                if ((px0 - centerT * dx) ** 2 + (py0 - centerT * dy) ** 2 > 1.5) continue;
                for (let sy = 0; sy < 8; sy++) {
                  let row = 0;
                  for (let sx = 0; sx < 8; sx++) {
                    // Stroke coordinates identify pixel centers, including integer hairlines.
                    const px = px0 + subpixelOffsets[sx] - 0.5, py = py0 + subpixelOffsets[sy] - 0.5;
                    const t = length ? clamp((px * dx + py * dy) / length) : 0;
                    if ((px - t * dx) ** 2 + (py - t * dy) ** 2 <= 0.25) row |= 1 << sx;
                  }
                  markRow(x, y, sy, row);
                }
              }
            }
          }
        }
        for (const [key, mask] of samples) paintSampledPixel(key, rgba, mask);
      };

      const drawPixelRect = (x: any, y: any, w: any, h: any, colorVal: RuntimeValue, filled: boolean = true) => {
        if (antialias) {
          const left = Number(x), top = Number(y);
          const right = left + Number(w), bottom = top + Number(h);
          if (right <= left || bottom <= top) return;
          sampleShape(left, top, right, bottom, colorVal, (px, py) =>
            px >= left && px < right && py >= top && py < bottom &&
            (filled || px < left + 1 || px >= right - 1 || py < top + 1 || py >= bottom - 1));
          return;
        }
        const startX = Math.floor(Number(x));
        const startY = Math.floor(Number(y));
        const width = Math.floor(Number(w));
        const height = Math.floor(Number(h));
        for (let iy = startY; iy < startY + height; iy++) {
          for (let ix = startX; ix < startX + width; ix++) {
            const isEdge = (ix === startX || ix === startX + width - 1 || iy === startY || iy === startY + height - 1);
            if (filled || isEdge) {
              drawPixel(ix, iy, colorVal);
            }
          }
        }
      };

      const drawPixelCircle = (cx: any, cy: any, r: any, colorVal: RuntimeValue, filled: boolean = true) => {
        if (antialias) {
          const x = Number(cx), y = Number(cy), radius = Number(r);
          if (radius < 0) return;
          sampleShape(x - radius, y - radius, x + radius, y + radius, colorVal, (px, py) => {
            const distance = Math.hypot(px - x, py - y);
            return distance <= radius && (filled || distance >= Math.max(0, radius - 1));
          });
          return;
        }
        const centerXV = Math.floor(Number(cx));
        const centerYV = Math.floor(Number(cy));
        const radius = Math.floor(Number(r));
        const minX = centerXV - radius;
        const maxX = centerXV + radius;
        const minY = centerYV - radius;
        const maxY = centerYV + radius;
        const r2 = radius * radius;
        const innerR2 = Math.max(0, radius - 1) * Math.max(0, radius - 1);

        for (let py = minY; py <= maxY; py++) {
          for (let px = minX; px <= maxX; px++) {
            const dx = px - centerXV;
            const dy = py - centerYV;
            const distSq = dx * dx + dy * dy;
            if (filled) {
              if (distSq <= r2) drawPixel(px, py, colorVal);
            } else {
              if (distSq <= r2 && distSq >= innerR2) drawPixel(px, py, colorVal);
            }
          }
        }
      };

      const drawPixelLine = (x1: any, y1: any, x2: any, y2: any, colorVal: RuntimeValue) => {
        if (antialias) {
          sampleContours([{ points: [[Number(x1), Number(y1)], [Number(x2), Number(y2)]], closed: false }], colorVal, false);
          return;
        }
        let x0 = Math.floor(Number(x1));
        let y0 = Math.floor(Number(y1));
        const xEnd = Math.floor(Number(x2));
        const yEnd = Math.floor(Number(y2));

        const dx = Math.abs(xEnd - x0);
        const dy = Math.abs(yEnd - y0);
        const sx = x0 < xEnd ? 1 : -1;
        const sy = y0 < yEnd ? 1 : -1;
        let err = dx - dy;

        while (true) {
          drawPixel(x0, y0, colorVal);
          if (x0 === xEnd && y0 === yEnd) break;
          const e2 = 2 * err;
          if (e2 > -dy) {
            err -= dy;
            x0 += sx;
          }
          if (e2 < dx) {
            err += dx;
            y0 += sy;
          }
        }
      };

      const drawPixelEllipse = (cx: any, cy: any, rx: any, ry: any, colorVal: RuntimeValue, filled: boolean = true) => {
        if (antialias) {
          const x = Number(cx), y = Number(cy), a = Number(rx), b = Number(ry);
          if (a <= 0 || b <= 0) return;
          sampleShape(x - a, y - b, x + a, y + b, colorVal, (px, py) => {
            const distance = ((px - x) / a) ** 2 + ((py - y) / b) ** 2;
            return distance <= 1 && (filled || distance >= 0.75);
          });
          return;
        }
        const centerXV = Math.floor(Number(cx));
        const centerYV = Math.floor(Number(cy));
        const radX = Math.floor(Number(rx));
        const radY = Math.floor(Number(ry));
        if (radX <= 0 || radY <= 0) return;

        const minX = centerXV - radX;
        const maxX = centerXV + radX;
        const minY = centerYV - radY;
        const maxY = centerYV + radY;

        for (let py = minY; py <= maxY; py++) {
          for (let px = minX; px <= maxX; px++) {
            const dx = px - centerXV;
            const dy = py - centerYV;
            const norm = (dx * dx) / (radX * radX) + (dy * dy) / (radY * radY);
            if (filled) {
              if (norm <= 1.0) drawPixel(px, py, colorVal);
            } else {
              if (norm <= 1.0 && norm >= 0.75) drawPixel(px, py, colorVal);
            }
          }
        }
      };

      const drawPixelPolygon = (pointsVal: any, colorVal: RuntimeValue, filled: boolean = true) => {
        let pts: [number, number][] = [];
        if (Array.isArray(pointsVal)) {
          pts = pointsVal.map((p: any) => Array.isArray(p) ? [Number(p[0]), Number(p[1])] : [0, 0]);
        } else if (typeof pointsVal === 'string') {
          pts = pointsVal.trim().split(/\s+/).map(pair => {
            const [px, py] = pair.split(',').map(Number);
            return [(px || 0), (py || 0)] as [number, number];
          });
        }
        if (pts.length < 2) return;
        if (antialias) {
          sampleContours([{ points: pts, closed: true }], colorVal, filled && pts.length >= 3);
          return;
        }
        for (let i = 0; i < pts.length; i++) {
          const p1 = pts[i];
          const p2 = pts[(i + 1) % pts.length];
          drawPixelLine(p1[0], p1[1], p2[0], p2[1], colorVal);
        }
        if (filled && pts.length >= 3) {
          const minY = Math.min(...pts.map(p => Math.floor(p[1])));
          const maxY = Math.max(...pts.map(p => Math.floor(p[1])));
          for (let y = minY; y <= maxY; y++) {
            const nodeX: number[] = [];
            for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
              if ((pts[i][1] < y && pts[j][1] >= y) || (pts[j][1] < y && pts[i][1] >= y)) {
                nodeX.push(pts[i][0] + (y - pts[i][1]) / (pts[j][1] - pts[i][1]) * (pts[j][0] - pts[i][0]));
              }
            }
            nodeX.sort((a, b) => a - b);
            for (let k = 0; k < nodeX.length; k += 2) {
              if (k + 1 < nodeX.length) {
                const startX = Math.ceil(nodeX[k]);
                const endX = Math.floor(nodeX[k + 1]);
                for (let x = startX; x <= endX; x++) {
                  drawPixel(x, y, colorVal);
                }
              }
            }
          }
        }
      };

      const drawPixelPath = (dataVal: RuntimeValue, colorVal: RuntimeValue, filled: boolean = true) => {
        if (typeof dataVal !== 'string') throw new Error('pixel_path expects a path string');
        const subpaths = parsePixelPath(dataVal, antialias ? 1 : 4);
        if (antialias) { sampleContours(subpaths, colorVal, filled); return; }

        if (filled) {
          const contours = subpaths.filter(subpath => subpath.points.length >= 3);
          if (contours.length > 0) {
            const allPoints = contours.flatMap(contour => contour.points);
            const minY = Math.floor(Math.min(...allPoints.map(point => point[1])));
            const maxY = Math.floor(Math.max(...allPoints.map(point => point[1])));
            for (let py = minY; py <= maxY; py++) {
              const intersections: number[] = [];
              for (const contour of contours) {
                const points = contour.points;
                for (let i = 0, j = points.length - 1; i < points.length; j = i++) {
                  const from = points[j];
                  const to = points[i];
                  if ((to[1] < py && from[1] >= py) || (from[1] < py && to[1] >= py)) {
                    intersections.push(to[0] + (py - to[1]) / (from[1] - to[1]) * (from[0] - to[0]));
                  }
                }
              }
              intersections.sort((a, b) => a - b);
              for (let i = 0; i + 1 < intersections.length; i += 2) {
                for (let px = Math.ceil(intersections[i]); px <= Math.floor(intersections[i + 1]); px++) {
                  drawPixel(px, py, colorVal);
                }
              }
            }
          }
        }

        for (const subpath of subpaths) {
          const points = subpath.points;
          for (let i = 1; i < points.length; i++) {
            drawPixelLine(points[i - 1][0], points[i - 1][1], points[i][0], points[i][1], colorVal);
          }
          if ((filled || subpath.closed) && points.length > 2) {
            drawPixelLine(points[points.length - 1][0], points[points.length - 1][1], points[0][0], points[0][1], colorVal);
          }
        }
      };

      const drawPixelTriangle = (x1: any, y1: any, x2: any, y2: any, x3: any, y3: any, colorVal: RuntimeValue, filled: boolean = true) => {
        drawPixelPolygon([[Number(x1), Number(y1)], [Number(x2), Number(y2)], [Number(x3), Number(y3)]], colorVal, filled);
      };

      const drawPixelStar = (cx: any, cy: any, spikesVal: any, outerRVal: any, innerRVal: any, colorVal: RuntimeValue, filled: boolean = true) => {
        const centerXV = Number(cx);
        const centerYV = Number(cy);
        const spikes = Math.max(3, Math.floor(Number(spikesVal || 5)));
        const outerR = Number(outerRVal || 10);
        const innerR = Number(innerRVal || outerR / 2);
        const pts: [number, number][] = [];
        const step = Math.PI / spikes;

        for (let i = 0; i < 2 * spikes; i++) {
          const r = i % 2 === 0 ? outerR : innerR;
          const angle = i * step - Math.PI / 2;
          pts.push([centerXV + Math.cos(angle) * r, centerYV + Math.sin(angle) * r]);
        }
        drawPixelPolygon(pts, colorVal, filled);
      };

      const drawPixelRing = (cx: any, cy: any, radiusVal: any, thicknessVal: any, colorVal: RuntimeValue) => {
        if (antialias) {
          const x = Number(cx), y = Number(cy), radius = Number(radiusVal);
          const inner = Math.max(0, radius - Math.max(1, Number(thicknessVal)));
          if (radius < 0) return;
          sampleShape(x - radius, y - radius, x + radius, y + radius, colorVal, (px, py) => {
            const distance = Math.hypot(px - x, py - y);
            return distance <= radius && distance >= inner;
          });
          return;
        }
        const centerXV = Math.floor(Number(cx));
        const centerYV = Math.floor(Number(cy));
        const radius = Math.floor(Number(radiusVal));
        const thickness = Math.max(1, Math.floor(Number(thicknessVal || 1)));
        const outer = radius;
        const inner = Math.max(0, radius - thickness);
        const minX = centerXV - outer;
        const maxX = centerXV + outer;
        const minY = centerYV - outer;
        const maxY = centerYV + outer;

        for (let py = minY; py <= maxY; py++) {
          for (let px = minX; px <= maxX; px++) {
            const dx = px - centerXV;
            const dy = py - centerYV;
            const dist = Math.sqrt(dx * dx + dy * dy);
            if (dist <= outer && dist >= inner) {
              drawPixel(px, py, colorVal);
            }
          }
        }
      };

      const drawPixelArc = (cx: any, cy: any, radiusVal: any, startDegVal: any, endDegVal: any, colorVal: RuntimeValue) => {
        const centerXV = Number(cx);
        const centerYV = Number(cy);
        const radius = Number(radiusVal);
        let startAngle = (Number(startDegVal) * Math.PI) / 180;
        let endAngle = (Number(endDegVal) * Math.PI) / 180;
        if (![centerXV, centerYV, radius, startAngle, endAngle].every(Number.isFinite)) throw new Error('pixel_arc expects finite coordinates, radius and angles');
        if (radius < 0) return;
        if (endAngle < startAngle) endAngle += 2 * Math.PI;
        const circumference = 2 * Math.PI * radius;
        const steps = Math.max(12, Math.ceil(circumference));
        if (antialias) {
          const points: Point[] = [];
          for (let i = 0; i <= steps; i++) {
            const angle = startAngle + (i / steps) * (endAngle - startAngle);
            points.push([centerXV + Math.cos(angle) * radius, centerYV + Math.sin(angle) * radius]);
          }
          sampleContours([{ points, closed: false }], colorVal, false);
          return;
        }
        for (let i = 0; i <= steps; i++) {
          const angle = startAngle + (i / steps) * (endAngle - startAngle);
          const px = Math.round(centerXV + Math.cos(angle) * radius);
          const py = Math.round(centerYV + Math.sin(angle) * radius);
          drawPixel(px, py, colorVal);
        }
      };

      const drawPixelBezier = (x1: any, y1: any, cx: any, cy: any, x2: any, y2: any, colorVal: RuntimeValue) => {
        const startX = Number(x1), startY = Number(y1);
        const ctrlX = Number(cx), ctrlY = Number(cy);
        const endX = Number(x2), endY = Number(y2);
        if (![startX, startY, ctrlX, ctrlY, endX, endY].every(Number.isFinite)) throw new Error('pixel_bezier expects finite coordinates');
        const steps = Math.max(20, Math.ceil(Math.hypot(endX - startX, endY - startY) * 2));
        if (antialias) {
          const points: Point[] = parsePixelPath(`M ${startX} ${startY} Q ${ctrlX} ${ctrlY} ${endX} ${endY}`, 1)[0].points;
          sampleContours([{ points, closed: false }], colorVal, false);
          return;
        }
        let lastX = startX, lastY = startY;
        for (let i = 0; i <= steps; i++) {
          const t = i / steps;
          const invT = 1 - t;
          const currX = invT * invT * startX + 2 * invT * t * ctrlX + t * t * endX;
          const currY = invT * invT * startY + 2 * invT * t * ctrlY + t * t * endY;
          drawPixelLine(lastX, lastY, currX, currY, colorVal);
          lastX = currX;
          lastY = currY;
        }
      };

      const escapeSvgText = (value: string): string => value
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&apos;');

      type StyledFace = {
        family: string;
        weight: number | string;
        style?: 'italic';
        letterSpacing: number;
        stroke?: number;
        hollow?: boolean;
        stretch?: string;
      };

      // Each face lists fallbacks so it still renders where a system font is missing.
      const styledFaces: Record<string, StyledFace> = {
        bubble: { family: "'Arial Rounded MT Bold','Trebuchet MS','DejaVu Sans',sans-serif", weight: 900, letterSpacing: 0.035, stroke: 0.1 },
        impact: { family: "Impact,Haettenschweiler,'Arial Narrow Bold','DejaVu Sans Condensed',sans-serif", weight: 900, letterSpacing: -0.015, stretch: 'condensed' },
        sans: { family: "'Helvetica Neue',Helvetica,Arial,'DejaVu Sans',sans-serif", weight: 700, letterSpacing: 0 },
        light: { family: "'Helvetica Neue',Helvetica,Arial,'DejaVu Sans',sans-serif", weight: 300, letterSpacing: 0.02 },
        serif: { family: "Georgia,'Times New Roman',Times,'DejaVu Serif',serif", weight: 700, letterSpacing: 0 },
        mono: { family: "Menlo,'SF Mono','Courier New',Courier,'DejaVu Sans Mono',monospace", weight: 700, letterSpacing: 0 },
        script: { family: "'Snell Roundhand','Apple Chancery','Brush Script MT','Lucida Handwriting',cursive", weight: 700, letterSpacing: 0 },
        comic: { family: "'Comic Sans MS','Chalkboard SE','Comic Neue','DejaVu Sans',sans-serif", weight: 700, letterSpacing: 0.01 },
        marker: { family: "'Marker Felt','Chalkduster','Bradley Hand','Comic Sans MS',cursive", weight: 700, letterSpacing: 0.01 },
        wide: { family: "'Arial Black','Gadget','Verdana','DejaVu Sans',sans-serif", weight: 900, letterSpacing: 0.08 },
        italic: { family: "'Helvetica Neue',Helvetica,Arial,'DejaVu Sans',sans-serif", weight: 700, style: 'italic', letterSpacing: 0.01 },
        outline: { family: "Impact,Haettenschweiler,'Arial Narrow Bold','DejaVu Sans Condensed',sans-serif", weight: 900, letterSpacing: 0.02, stroke: 0.06, hollow: true, stretch: 'condensed' },
      };

      const bitmapPixels = (image: TextBitmap, x: number, y: number, alpha = 1): PixelBuffer => {
        const result: PixelBuffer = new Map();
        for (let row = 0; row < image.height; row++) {
          for (let col = 0; col < image.width; col++) {
            const offset = (row * image.width + col) * 4;
            const opacity = Math.round(image.data[offset + 3] * alpha);
            if (opacity) result.set(`${Math.floor(x + col)},${Math.floor(y + row)}`,
              [image.data[offset], image.data[offset + 1], image.data[offset + 2], opacity]);
          }
        }
        return result;
      };

      const drawStyledPixelText = async (
        x: number,
        y: number,
        text: string,
        colorVal: RuntimeValue,
        scale: number,
        face: string,
        options: Record<string, RuntimeValue>,
      ) => {
        const target = pixels;
        const gradient = gradients.resolve(colorVal);
        if (text.length === 0 || text.trim().length === 0) return;
        const spec = styledFaces[face];
        const [red, green, blue, alpha] = gradients.colorAt(colorVal, 0.5, 0.5);
        const fontSize = Math.max(8, scale * 7);
        const number = (name: string, fallback: number) => rasterNumber(options[name] ?? fallback, `pixel_text ${name}`);
        const strokeWidth = number('stroke-width', spec.stroke ? Math.max(spec.hollow ? 1 : 2, fontSize * spec.stroke) : options.stroke !== undefined ? 1 : 0);
        const padding = Math.max(6, Math.ceil(fontSize * 0.18 + (options['stroke-width'] !== undefined ? strokeWidth : 0)));
        const lines = text.replace(/\r\n?/g, '\n').split('\n');
        const lineHeight = number('line-height', fontSize * 1.4);
        const letterSpacing = number('letter-spacing', fontSize * spec.letterSpacing);
        const opacity = number('opacity', 1);
        const anchor = options['text-anchor'] ?? 'start';
        if (!['start', 'middle', 'end'].includes(String(anchor)) || strokeWidth < 0 || lineHeight <= 0 || opacity < 0 || opacity > 1) {
          throw new Error('pixel_text expects valid text-anchor, nonnegative stroke-width, positive line-height and opacity 0–1');
        }
        if (hasEmoji(text)) {
          const rendered: PixelBuffer = new Map();
          for (let index = 0; index < lines.length; index++) {
            if (!lines[index].trim()) continue;
            const line = await emojiLine(getSharp(), lines[index], {
              size: fontSize,
              family: String(options['font-family'] ?? spec.family),
              weight: String(options['font-weight'] ?? spec.weight),
              style: String(options['font-style'] ?? spec.style ?? 'normal'),
              stretch: spec.stretch,
              letterSpacing,
            });
            const left = x - (anchor === 'middle' ? line.text.width / 2 : anchor === 'end' ? line.text.width : 0);
            const top = y + index * lineHeight;
            const mask = bitmapPixels(line.text, left, top);
            const textPaint = new Map<string, PixelColor>();
            for (const [key, pixel] of mask) textPaint.set(key, [red, green, blue, Math.round(pixel[3] * alpha / 255)]);
            if (strokeWidth > 0 && options.stroke !== 'none') {
              const stroke = options.stroke === undefined
                ? spec.hollow ? [red, green, blue, alpha] as PixelColor : [Math.round(red * 0.32), Math.round(green * 0.32), Math.round(blue * 0.32), alpha] as PixelColor
                : parsePixelColor(options.stroke);
              const radius = strokeWidth / 2;
              for (const [key, pixel] of mask) {
                const [px, py] = key.split(',').map(Number);
                for (let dy = -Math.ceil(radius); dy <= Math.ceil(radius); dy++) {
                  for (let dx = -Math.ceil(radius); dx <= Math.ceil(radius); dx++) {
                    if (Math.hypot(dx, dy) > radius) continue;
                    const point = `${px + dx},${py + dy}`;
                    const coverage = Math.round(stroke[3] * pixel[3] / 255);
                    const previous = rendered.get(point);
                    if (!previous || previous[3] < coverage) rendered.set(point, [stroke[0], stroke[1], stroke[2], coverage]);
                  }
                }
              }
            }
            if (!spec.hollow) paintBuffer(rendered, gradient ? gradients.apply(textPaint, gradient) : textPaint, true);
            paintBuffer(rendered, bitmapPixels(line.emoji, left, top, alpha / 255), true);
          }
          if (opacity !== 1) for (const [key, pixel] of rendered) rendered.set(key, withOpacity(pixel, opacity));
          paintBuffer(target, rendered, true);
          return;
        }
        const textWidth = Math.ceil(Math.max(...lines.map(line => line.length)) * (fontSize * 1.5 + Math.max(0, letterSpacing)));
        const estimatedWidth = Math.max(1, textWidth * (anchor === 'middle' ? 2 : 1) + padding * 2);
        const estimatedHeight = Math.max(1, Math.ceil(Math.max(lines.length * lineHeight, (lines.length - 1) * lineHeight + fontSize * 1.4) + padding * 2));
        const originX = padding + (anchor === 'start' ? 0 : textWidth);
        const fill = `rgba(${red},${green},${blue},${(alpha / 255).toFixed(4)})`;
        // Bubble keeps its darker outline; hollow faces stroke with the text color itself.
        const defaultOutline = spec.hollow
          ? fill
          : `rgb(${Math.round(red * 0.32)},${Math.round(green * 0.32)},${Math.round(blue * 0.32)})`;
        const cssColor = (color: PixelColor) => `rgba(${color[0]},${color[1]},${color[2]},${color[3] / 255})`;
        const outline = options.stroke === undefined ? defaultOutline : options.stroke === 'none' ? 'none' : cssColor(parsePixelColor(options.stroke));
        const family = escapeSvgText(String(options['font-family'] ?? spec.family));
        const weight = escapeSvgText(String(options['font-weight'] ?? spec.weight));
        const style = escapeSvgText(String(options['font-style'] ?? spec.style ?? 'normal'));
        const renderText = async (ink: string, stroke: string): Promise<PixelBuffer> => {
          const attributes = strokeWidth > 0 ? `stroke="${stroke}" stroke-width="${strokeWidth}" stroke-linejoin="round" paint-order="stroke fill"` : '';
          const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${estimatedWidth}" height="${estimatedHeight}">`
            + `<text x="${originX}" y="${padding + fontSize}" fill="${ink}" font-family="${family}" `
            + `font-size="${fontSize}" font-weight="${weight}" font-style="${style}" text-anchor="${anchor}" letter-spacing="${letterSpacing}" xml:space="preserve" style="white-space:pre" ${spec.stretch ? `font-stretch="${spec.stretch}"` : ''} ${attributes}>`
            + lines.map((line, index) => `<tspan x="${originX}" y="${padding + fontSize + index * lineHeight}">${escapeSvgText(line)}</tspan>`).join('')
            + '</text></svg>';
          const { data, info } = await getSharp()(Buffer.from(svg)).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
          const result: PixelBuffer = new Map();
          for (let row = 0; row < info.height; row++) {
            for (let column = 0; column < info.width; column++) {
              const offset = (row * info.width + column) * info.channels;
              if (data[offset + 3]) result.set(`${x + column - originX},${y + row - padding}`,
                [data[offset], data[offset + 1], data[offset + 2], data[offset + 3]]);
            }
          }
          return result;
        };
        let rendered: PixelBuffer;
        if (gradient) {
          if (spec.hollow && options.stroke === undefined) {
            rendered = gradients.apply(await renderText('none', 'white'), gradient);
          } else {
            rendered = strokeWidth > 0 ? await renderText('none', outline) : new Map();
            if (!spec.hollow) paintBuffer(rendered, gradients.apply(await renderText('white', 'none'), gradient), true);
          }
        } else {
          rendered = await renderText(spec.hollow ? 'none' : fill, outline);
        }
        if (opacity !== 1) for (const [key, color] of rendered) rendered.set(key, withOpacity(color, opacity));
        paintBuffer(target, rendered, true);
      };

      const drawPixelText = async (x: any, y: any, textStr: any, colorVal: RuntimeValue, scaleVal: any = 1, faceVal: any = 'classic', optionsVal: RuntimeValue = {}) => {
        const startX = Math.floor(Number(x));
        const startY = Math.floor(Number(y));
        const requestedScale = Number(scaleVal ?? 1);
        if (!Number.isFinite(startX) || !Number.isFinite(startY) || !Number.isFinite(requestedScale)) {
          throw new Error('pixel_text expects finite coordinates and scale');
        }
        const smoothScale = Math.max(1, requestedScale);
        const str = String(textStr);
        let face = String(faceVal ?? 'classic').trim().toLowerCase();
        const options = rasterOptions(optionsVal, 'pixel_text');
        const isClassic = ['classic', '5x7', 'bitmap'].includes(face);
        if (isClassic && ['font-family', 'font-weight', 'font-style'].some(key => options[key] !== undefined)) face = 'sans';

        if (Object.prototype.hasOwnProperty.call(styledFaces, face)) {
          await drawStyledPixelText(startX, startY, str, colorVal, smoothScale, face, options);
          return;
        }
        if (face !== 'classic' && face !== '5x7' && face !== 'bitmap') {
          throw new Error(`pixel_text unknown font face: ${face}. Available: classic, ${Object.keys(styledFaces).join(', ')}`);
        }
        // Bitmap cells remain integral; smooth fonts retain fractional scales.
        const scale = Math.max(1, Math.floor(requestedScale));

        const font5x7: Record<string, number[]> = {
          'A': [0x0E,0x11,0x11,0x1F,0x11,0x11,0x11], 'B': [0x1E,0x11,0x11,0x1E,0x11,0x11,0x1E],
          'C': [0x0E,0x11,0x10,0x10,0x10,0x11,0x0E], 'D': [0x1C,0x12,0x11,0x11,0x11,0x12,0x1C],
          'E': [0x1F,0x10,0x10,0x1E,0x10,0x10,0x1F], 'F': [0x1F,0x10,0x10,0x1E,0x10,0x10,0x10],
          'G': [0x0E,0x11,0x10,0x13,0x11,0x11,0x0F], 'H': [0x11,0x11,0x11,0x1F,0x11,0x11,0x11],
          'I': [0x0E,0x04,0x04,0x04,0x04,0x04,0x0E], 'J': [0x07,0x02,0x02,0x02,0x02,0x12,0x0C],
          'K': [0x11,0x12,0x14,0x18,0x14,0x12,0x11], 'L': [0x10,0x10,0x10,0x10,0x10,0x10,0x1F],
          'M': [0x11,0x1B,0x15,0x11,0x11,0x11,0x11], 'N': [0x11,0x11,0x19,0x15,0x13,0x11,0x11],
          'O': [0x0E,0x11,0x11,0x11,0x11,0x11,0x0E], 'P': [0x1E,0x11,0x11,0x1E,0x10,0x10,0x10],
          'Q': [0x0E,0x11,0x11,0x11,0x15,0x12,0x0D], 'R': [0x1E,0x11,0x11,0x1E,0x14,0x12,0x11],
          'S': [0x0E,0x11,0x10,0x0E,0x01,0x11,0x0E], 'T': [0x1F,0x04,0x04,0x04,0x04,0x04,0x04],
          'U': [0x11,0x11,0x11,0x11,0x11,0x11,0x0E], 'V': [0x11,0x11,0x11,0x11,0x11,0x0A,0x04],
          'W': [0x11,0x11,0x11,0x15,0x15,0x1B,0x11], 'X': [0x11,0x11,0x0A,0x04,0x0A,0x11,0x11],
          'Y': [0x11,0x11,0x0A,0x04,0x04,0x04,0x04], 'Z': [0x1F,0x01,0x02,0x04,0x08,0x10,0x1F],
          '0': [0x0E,0x11,0x13,0x15,0x19,0x11,0x0E], '1': [0x04,0x0C,0x04,0x04,0x04,0x04,0x0E],
          '2': [0x0E,0x11,0x01,0x02,0x04,0x08,0x1F], '3': [0x0E,0x11,0x01,0x06,0x01,0x11,0x0E],
          '4': [0x02,0x06,0x0A,0x12,0x1F,0x02,0x02], '5': [0x1F,0x10,0x1E,0x01,0x01,0x11,0x0E],
          '6': [0x06,0x08,0x10,0x1E,0x11,0x11,0x0E], '7': [0x1F,0x01,0x02,0x04,0x08,0x08,0x08],
          '8': [0x0E,0x11,0x11,0x0E,0x11,0x11,0x0E], '9': [0x0E,0x11,0x11,0x0F,0x01,0x02,0x0C],
          ' ': [0,0,0,0,0,0,0], '-': [0,0,0,0x1F,0,0,0], '+': [0,0,0x04,0x0E,0x04,0,0],
          '!': [0x04,0x04,0x04,0x04,0x04,0,0x04], '?': [0x0E,0x11,0x01,0x02,0x04,0,0x04],
          '.': [0,0,0,0,0,0,0x04], ',': [0,0,0,0,0,0x04,0x08],
          "'": [0x04,0x04,0x08,0,0,0,0], '"': [0x0A,0x0A,0x0A,0,0,0,0],
          ':': [0,0x04,0,0,0x04,0,0], ';': [0,0x04,0,0,0x04,0x04,0x08],
          '(': [0x02,0x04,0x08,0x08,0x08,0x04,0x02], ')': [0x08,0x04,0x02,0x02,0x02,0x04,0x08],
          '@': [0x0E,0x11,0x17,0x15,0x17,0x10,0x0E], '#': [0x0A,0x0A,0x1F,0x0A,0x1F,0x0A,0x0A],
          '_': [0,0,0,0,0,0,0x1F], '`': [0x08,0x04,0,0,0,0,0],
          '~': [0,0,0x09,0x16,0,0,0], '$': [0x04,0x0F,0x14,0x0E,0x05,0x1E,0x04],
          '%': [0x19,0x1A,0x04,0x08,0x0B,0x13,0], '^': [0x04,0x0A,0x11,0,0,0,0],
          '&': [0x0C,0x12,0x14,0x08,0x15,0x12,0x0D], '*': [0,0x04,0x15,0x0E,0x15,0x04,0],
          '=': [0,0x1F,0,0x1F,0,0,0], '<': [0x02,0x04,0x08,0x10,0x08,0x04,0x02],
          '>': [0x08,0x04,0x02,0x01,0x02,0x04,0x08], '[': [0x0E,0x08,0x08,0x08,0x08,0x08,0x0E],
          ']': [0x0E,0x02,0x02,0x02,0x02,0x02,0x0E], '{': [0x02,0x04,0x04,0x08,0x04,0x04,0x02],
          '}': [0x08,0x04,0x04,0x02,0x04,0x04,0x08], '|': [0x04,0x04,0x04,0x04,0x04,0x04,0x04],
          '/': [0x01,0x02,0x04,0x08,0x10,0,0], '\\': [0x10,0x08,0x04,0x02,0x01,0,0],
          '¡': [0x04,0,0x04,0x04,0x04,0x04,0x04], '™': [0x1F,0x0D,0x0F,0x0D,0,0,0],
          '£': [0x06,0x09,0x08,0x1C,0x08,0x08,0x1F], '¢': [0x04,0x0F,0x14,0x14,0x14,0x0F,0x04],
          '∞': [0,0,0x0A,0x15,0x15,0x0A,0], '•': [0,0,0x0E,0x1F,0x1F,0x0E,0],
          'º': [0x0E,0x0A,0x0E,0,0,0,0], '–': [0,0,0,0x1F,0,0,0],
          '≠': [0,0x1F,0x02,0x1F,0x08,0,0], 'Ω': [0x0E,0x11,0x11,0x11,0x0A,0x1B,0x1B],
          '≈': [0,0x09,0x16,0,0x09,0x16,0], 'π': [0,0x1F,0x0A,0x0A,0x0A,0x0A,0x0A],
          'ø': [0x0F,0x13,0x15,0x19,0x11,0x11,0x1E], '©': [0x0E,0x11,0x17,0x14,0x17,0x11,0x0E],
          '¥': [0x11,0x11,0x0A,0x1F,0x04,0x1F,0x04], '®': [0x0E,0x11,0x1D,0x1B,0x1D,0x11,0x0E],
          '∑': [0x1F,0x10,0x08,0x04,0x08,0x10,0x1F], '†': [0x04,0x04,0x1F,0x04,0x04,0x04,0x04],
          '÷': [0x04,0,0x1F,0,0x04,0,0], '≥': [0x10,0x08,0x04,0x08,0x10,0,0x1F],
          '≤': [0x01,0x02,0x04,0x02,0x01,0,0x1F], '…': [0,0,0,0,0,0,0x15],
          '“': [0x0A,0x0A,0x05,0,0,0,0], '‘': [0x04,0x04,0x02,0,0,0,0],
          '«': [0,0x05,0x0A,0x14,0x0A,0x05,0]
        };

        const gradient = gradients.resolve(colorVal);
        const custom = Object.keys(options).length > 0;
        const target = pixels;
        const mask: PixelBuffer = new Map();
        const number = (key: string, fallback: number) => rasterNumber(options[key] ?? fallback, `pixel_text ${key}`);
        const spacing = number('letter-spacing', scale), lineHeight = number('line-height', 9 * scale);
        const opacity = number('opacity', 1), strokeWidth = number('stroke-width', options.stroke === undefined ? 0 : 1);
        const anchor = options['text-anchor'] ?? 'start';
        if (!['start', 'middle', 'end'].includes(String(anchor)) || lineHeight <= 0 || strokeWidth < 0 || opacity < 0 || opacity > 1) {
          throw new Error('pixel_text expects valid text-anchor, nonnegative stroke-width, positive line-height and opacity 0–1');
        }
        const color = gradient ? [255, 255, 255, 255] as PixelColor : parsePixelColor(colorVal);
        const containsEmoji = hasEmoji(str);
        const emojiPaint: PixelBuffer = new Map();
        const lines = custom || containsEmoji ? str.replace(/\r\n?/g, '\n').split('\n') : [str];
        for (let lineIndex = 0; lineIndex < lines.length; lineIndex++) {
          const line = containsEmoji
            ? emojiSegments(lines[lineIndex]).flatMap(part => part.emoji ? [part] : [...part.text].map(text => ({ text, emoji: false })))
            : [...lines[lineIndex]].map(text => ({ text, emoji: false }));
          const width = Math.max(0, line.reduce((sum, part) => sum + (part.emoji ? 7 : 5) * scale + spacing, 0) - spacing);
          let charOffset = anchor === 'middle' ? -width / 2 : anchor === 'end' ? -width : 0;
          for (const part of line) {
            const ch = part.text;
            if (part.emoji) {
              const image = await emojiBitmap(getSharp(), ch, 7 * scale);
              paintBuffer(emojiPaint, bitmapPixels(image, startX + charOffset, startY + lineIndex * lineHeight, color[3] / 255), true);
              charOffset += 7 * scale + spacing;
              continue;
            }
            const glyph = font5x7[ch] || font5x7[ch.toUpperCase()] || font5x7['?'];
            for (let row = 0; row < 7; row++) {
              const bits = glyph[row];
              for (let col = 0; col < 5; col++) {
                if ((bits & (1 << (4 - col))) !== 0) {
                  for (let sy = 0; sy < scale; sy++) {
                    for (let sx = 0; sx < scale; sx++) {
                      const px = Math.floor(startX + charOffset + col * scale + sx);
                      const py = Math.floor(startY + lineIndex * lineHeight + row * scale + sy);
                      mask.set(`${px},${py}`, color);
                    }
                  }
                }
              }
            }
            charOffset += 5 * scale + spacing;
          }
        }
        const rendered: PixelBuffer = new Map();
        if (strokeWidth > 0 && options.stroke !== 'none') {
          const stroke = gradients.colorAt(options.stroke ?? colorVal, 0.5, 0.5);
          const radius = strokeWidth / 2;
          for (const key of mask.keys()) {
            const [px, py] = key.split(',').map(Number);
            for (let dy = -Math.ceil(radius); dy <= Math.ceil(radius); dy++) {
              for (let dx = -Math.ceil(radius); dx <= Math.ceil(radius); dx++) {
                if (Math.hypot(dx, dy) <= Math.max(1, radius)) rendered.set(`${px + dx},${py + dy}`, stroke);
              }
            }
          }
        }
        paintBuffer(rendered, gradient ? gradients.apply(mask, gradient) : mask, custom && strokeWidth > 0);
        if (opacity !== 1) for (const [key, pixel] of rendered) rendered.set(key, withOpacity(pixel, opacity));
        paintBuffer(target, rendered, custom);
        if (opacity !== 1) for (const [key, pixel] of emojiPaint) emojiPaint.set(key, withOpacity(pixel, opacity));
        paintBuffer(target, emojiPaint, true);
      };

      exports.set('pixel', {
        type: 'function',
        name: 'pixel',
        params: [{ name: 'x' }, { name: 'y' }, { name: 'color' }],
        body: {} as any,
        closure: {} as any,
        isBuiltin: true,
        builtin: (x, y, color): RuntimeValue => {
          const pixelX = Math.floor(Number(x));
          const pixelY = Math.floor(Number(y));
          if (!Number.isFinite(pixelX) || !Number.isFinite(pixelY)) {
            throw new Error('pixel expects numeric x and y coordinates');
          }
          pixels.set(`${pixelX},${pixelY}`, gradients.colorAt(color, 0.5, 0.5));
          return null;
        }
      });
      exports.set('pixel_rect', {
        type: 'function',
        name: 'pixel_rect',
        params: [{ name: 'x' }, { name: 'y' }, { name: 'w' }, { name: 'h' }, { name: 'color' }, { name: 'filled', defaultValue: true as any }],
        body: {} as any,
        closure: {} as any,
        isBuiltin: true,
        builtin: (x, y, w, h, color, filled): RuntimeValue => {
          paintShape(color, paint => drawPixelRect(x, y, w, h, paint, filled !== false && filled !== 'false'));
          return null;
        }
      });
      exports.set('pixel_circle', {
        type: 'function',
        name: 'pixel_circle',
        params: [{ name: 'cx' }, { name: 'cy' }, { name: 'r' }, { name: 'color' }, { name: 'filled', defaultValue: true as any }],
        body: {} as any,
        closure: {} as any,
        isBuiltin: true,
        builtin: (cx, cy, r, color, filled): RuntimeValue => {
          paintShape(color, paint => drawPixelCircle(cx, cy, r, paint, filled !== false && filled !== 'false'));
          return null;
        }
      });
      exports.set('pixel_line', {
        type: 'function',
        name: 'pixel_line',
        params: [{ name: 'x1' }, { name: 'y1' }, { name: 'x2' }, { name: 'y2' }, { name: 'color' }],
        body: {} as any,
        closure: {} as any,
        isBuiltin: true,
        builtin: (x1, y1, x2, y2, color): RuntimeValue => {
          paintShape(color, paint => drawPixelLine(x1, y1, x2, y2, paint));
          return null;
        }
      });
      exports.set('pixel_ellipse', {
        type: 'function',
        name: 'pixel_ellipse',
        params: [{ name: 'cx' }, { name: 'cy' }, { name: 'rx' }, { name: 'ry' }, { name: 'color' }, { name: 'filled', defaultValue: true as any }],
        body: {} as any,
        closure: {} as any,
        isBuiltin: true,
        builtin: (cx, cy, rx, ry, color, filled): RuntimeValue => {
          paintShape(color, paint => drawPixelEllipse(cx, cy, rx, ry, paint, filled !== false && filled !== 'false'));
          return null;
        }
      });
      exports.set('pixel_polygon', {
        type: 'function',
        name: 'pixel_polygon',
        params: [{ name: 'points' }, { name: 'color' }, { name: 'filled', defaultValue: true as any }],
        body: {} as any,
        closure: {} as any,
        isBuiltin: true,
        builtin: (points, color, filled): RuntimeValue => {
          paintShape(color, paint => drawPixelPolygon(points, paint, filled !== false && filled !== 'false'));
          return null;
        }
      });
      exports.set('pixel_path', {
        type: 'function',
        name: 'pixel_path',
        params: [{ name: 'd' }, { name: 'color' }, { name: 'filled', defaultValue: true as any }],
        body: {} as any,
        closure: {} as any,
        isBuiltin: true,
        builtin: (d, color, filled): RuntimeValue => {
          paintShape(color, paint => drawPixelPath(d, paint, filled !== false && filled !== 'false'));
          return null;
        }
      });
      exports.set('pixel_triangle', {
        type: 'function',
        name: 'pixel_triangle',
        params: [{ name: 'x1' }, { name: 'y1' }, { name: 'x2' }, { name: 'y2' }, { name: 'x3' }, { name: 'y3' }, { name: 'color' }, { name: 'filled', defaultValue: true as any }],
        body: {} as any,
        closure: {} as any,
        isBuiltin: true,
        builtin: (x1, y1, x2, y2, x3, y3, color, filled): RuntimeValue => {
          paintShape(color, paint => drawPixelTriangle(x1, y1, x2, y2, x3, y3, paint, filled !== false && filled !== 'false'));
          return null;
        }
      });
      exports.set('pixel_star', {
        type: 'function',
        name: 'pixel_star',
        params: [{ name: 'cx' }, { name: 'cy' }, { name: 'spikes' }, { name: 'outerRadius' }, { name: 'innerRadius' }, { name: 'color' }, { name: 'filled', defaultValue: true as any }],
        body: {} as any,
        closure: {} as any,
        isBuiltin: true,
        builtin: (cx, cy, spikes, outerRadius, innerRadius, color, filled): RuntimeValue => {
          paintShape(color, paint => drawPixelStar(cx, cy, spikes, outerRadius, innerRadius, paint, filled !== false && filled !== 'false'));
          return null;
        }
      });
      exports.set('pixel_ring', {
        type: 'function',
        name: 'pixel_ring',
        params: [{ name: 'cx' }, { name: 'cy' }, { name: 'radius' }, { name: 'thickness' }, { name: 'color' }],
        body: {} as any,
        closure: {} as any,
        isBuiltin: true,
        builtin: (cx, cy, radius, thickness, color): RuntimeValue => {
          paintShape(color, paint => drawPixelRing(cx, cy, radius, thickness, paint));
          return null;
        }
      });
      exports.set('pixel_arc', {
        type: 'function',
        name: 'pixel_arc',
        params: [{ name: 'cx' }, { name: 'cy' }, { name: 'radius' }, { name: 'startAngle' }, { name: 'endAngle' }, { name: 'color' }],
        body: {} as any,
        closure: {} as any,
        isBuiltin: true,
        builtin: (cx, cy, radius, startAngle, endAngle, color): RuntimeValue => {
          paintShape(color, paint => drawPixelArc(cx, cy, radius, startAngle, endAngle, paint));
          return null;
        }
      });
      exports.set('pixel_bezier', {
        type: 'function',
        name: 'pixel_bezier',
        params: [{ name: 'x1' }, { name: 'y1' }, { name: 'cx' }, { name: 'cy' }, { name: 'x2' }, { name: 'y2' }, { name: 'color' }],
        body: {} as any,
        closure: {} as any,
        isBuiltin: true,
        builtin: (x1, y1, cx, cy, x2, y2, color): RuntimeValue => {
          paintShape(color, paint => drawPixelBezier(x1, y1, cx, cy, x2, y2, paint));
          return null;
        }
      });
      exports.set('pixel_text', {
        type: 'function',
        name: 'pixel_text',
        params: [{ name: 'x' }, { name: 'y' }, { name: 'text' }, { name: 'color' }, { name: 'scale', defaultValue: 1 as any }, { name: 'font', defaultValue: 'classic' as any }, { name: 'options', defaultValue: {} as any }],
        body: {} as any,
        closure: {} as any,
        isBuiltin: true,
        builtin: async (x, y, txt, color, scale, font, options): Promise<RuntimeValue> => {
          await drawPixelText(x, y, txt, color, scale, font, options);
          return null;
        }
      });
      exports.set('pixel_grid', {
        type: 'function',
        name: 'pixel_grid',
        params: [
          { name: 'grid' },
          { name: 'palette' },
          { name: 'scale', defaultValue: 1 as any },
          { name: 'x', defaultValue: 0 as any },
          { name: 'y', defaultValue: 0 as any },
        ],
        body: {} as any,
        closure: {} as any,
        isBuiltin: true,
        builtin: (grid, palette, scaleValue, xValue, yValue): RuntimeValue => {
          if (!Array.isArray(grid)) throw new Error('pixel_grid expects grid to be an array of rows');
          if (!Array.isArray(palette) && (typeof palette !== 'object' || palette === null)) {
            throw new Error('pixel_grid expects palette to be an array or object');
          }

          const scale = Math.floor(Number(scaleValue ?? 1));
          const offsetX = Math.floor(Number(xValue ?? 0));
          const offsetY = Math.floor(Number(yValue ?? 0));
          if (!Number.isFinite(scale) || scale <= 0) throw new Error('pixel_grid expects scale to be a positive number');
          if (!Number.isFinite(offsetX) || !Number.isFinite(offsetY)) throw new Error('pixel_grid expects numeric x and y offsets');

          for (let gridY = 0; gridY < grid.length; gridY++) {
            const row = grid[gridY];
            if (!Array.isArray(row) && typeof row !== 'string') {
              throw new Error(`pixel_grid row ${gridY} is not an array or string`);
            }
            for (let gridX = 0; gridX < row.length; gridX++) {
              const paletteKey = row[gridX];
              const colorValue = Array.isArray(palette)
                ? palette[Number(paletteKey)]
                : (palette as Record<string, RuntimeValue>)[stringify(paletteKey)];
              if (colorValue === undefined || colorValue === null) {
                throw new Error(`pixel_grid palette has no color for ${stringify(paletteKey)}`);
              }
              const gradient = gradients.resolve(colorValue);
              const rgba = gradient ? undefined : parsePixelColor(colorValue);
              const startX = offsetX + gridX * scale;
              const startY = offsetY + gridY * scale;
              for (let pixelY = 0; pixelY < scale; pixelY++) {
                for (let pixelX = 0; pixelX < scale; pixelX++) {
                  pixels.set(`${startX + pixelX},${startY + pixelY}`, rgba ?? gradient!(scale === 1 ? 0.5 : pixelX / (scale - 1), scale === 1 ? 0.5 : pixelY / (scale - 1)));
                }
              }
            }
          }
          return null;
        }
      });
      exports.set('line', {
        type: 'function',
        name: 'line',
        params: [{ name: 'x1' }, { name: 'y1' }, { name: 'x2' }, { name: 'y2' }, { name: 'color' }, { name: 'options', defaultValue: {} as any }],
        body: {} as any,
        closure: {} as any,
        isBuiltin: true,
        builtin: (x1, y1, x2, y2, color, opts): RuntimeValue => {
          elements.push(`<line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" stroke="${stringify(color) || 'black'}"${formatOptions(opts)} />`);
          return null;
        }
      });
      exports.set('text', {
        type: 'function',
        name: 'text',
        params: [{ name: 'x' }, { name: 'y' }, { name: 'text' }, { name: 'size' }, { name: 'color' }, { name: 'options', defaultValue: {} as any }],
        body: {} as any,
        closure: {} as any,
        isBuiltin: true,
        builtin: (x, y, txt, size, color, opts): RuntimeValue => {
          elements.push(`<text x="${x}" y="${y}" font-size="${size || 16}" fill="${stringify(color) || 'black'}"${formatOptions(opts)}>${stringify(txt).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;')}</text>`);
          return null;
        }
      });
      exports.set('ellipse', {
        type: 'function',
        name: 'ellipse',
        params: [{ name: 'cx' }, { name: 'cy' }, { name: 'rx' }, { name: 'ry' }, { name: 'fill' }, { name: 'options', defaultValue: {} as any }],
        body: {} as any,
        closure: {} as any,
        isBuiltin: true,
        builtin: (cx, cy, rx, ry, fill, opts): RuntimeValue => {
          elements.push(`<ellipse cx="${cx}" cy="${cy}" rx="${rx}" ry="${ry}" fill="${stringify(fill) || 'black'}"${formatOptions(opts)} />`);
          return null;
        }
      });
      exports.set('polygon', {
        type: 'function',
        name: 'polygon',
        params: [{ name: 'points' }, { name: 'fill' }, { name: 'options', defaultValue: {} as any }],
        body: {} as any,
        closure: {} as any,
        isBuiltin: true,
        builtin: (points, fill, opts): RuntimeValue => {
          elements.push(`<polygon points="${stringify(points)}" fill="${stringify(fill) || 'black'}"${formatOptions(opts)} />`);
          return null;
        }
      });
      exports.set('path', {
        type: 'function',
        name: 'path',
        params: [{ name: 'd' }, { name: 'fill' }, { name: 'options', defaultValue: {} as any }],
        body: {} as any,
        closure: {} as any,
        isBuiltin: true,
        builtin: (d, fill, opts): RuntimeValue => {
          elements.push(`<path d="${stringify(d)}" fill="${stringify(fill) || 'none'}"${formatOptions(opts)} />`);
          return null;
        }
      });
      exports.set('gradient', {
        type: 'function',
        name: 'gradient',
        params: [{ name: 'type' }, { name: 'id' }, { name: 'stops' }, { name: 'options', defaultValue: {} as any }],
        body: {} as any,
        closure: {} as any,
        isBuiltin: true,
        builtin: (type, id, stops, opts): RuntimeValue => {
          const t = stringify(type) === 'radial' ? 'radialGradient' : 'linearGradient';
          const stopsArr = Array.isArray(stops) ? stops : [];
          const stopsSvg = stopsArr.map((stop: any) => {
            const offset = stop && typeof stop === 'object' && stop.offset !== undefined ? stringify(stop.offset) : '0%';
            const color = stop && typeof stop === 'object' && stop.color !== undefined ? stringify(stop.color) : 'black';
            const opacity = stop && typeof stop === 'object' && stop.opacity !== undefined ? ` stop-opacity="${stringify(stop.opacity)}"` : '';
            return `    <stop offset="${offset}" stop-color="${color}"${opacity} />`;
          }).join('\n');

          const gradSvg = `  <${t} id="${stringify(id)}"${formatOptions(opts)}>\n${stopsSvg}\n  </${t}>`;
          defs.push(gradSvg);
          return null;
        }
      });
      exports.set('style', {
        type: 'function',
        name: 'style',
        params: [{ name: 'cssText' }],
        body: {} as any,
        closure: {} as any,
        isBuiltin: true,
        builtin: (cssText): RuntimeValue => {
          defs.push(`  <style>\n    ${stringify(cssText)}\n  </style>`);
          return null;
        }
      });
      exports.set('raw', {
        type: 'function',
        name: 'raw',
        params: [{ name: 'svgCode' }],
        body: {} as any,
        closure: {} as any,
        isBuiltin: true,
        builtin: (svgCode): RuntimeValue => {
          elements.push(stringify(svgCode));
          return null;
        }
      });
      exports.set('render', {
        type: 'function',
        name: 'render',
        params: [{ name: 'width' }, { name: 'height' }],
        body: {} as any,
        closure: {} as any,
        isBuiltin: true,
        builtin: (w, h): RuntimeValue => {
          const defsStr = defs.length > 0 ? `  <defs>\n  ${defs.join('\n  ')}\n  </defs>\n` : '';
          return `<svg width="${w || 500}" height="${h || 500}" xmlns="http://www.w3.org/2000/svg">\n${defsStr}${elements.map(e => '  ' + e).join('\n')}\n</svg>`;
        }
      });
      exports.set('save_svg', {
        type: 'function',
        name: 'save_svg',
        params: [{ name: 'path' }, { name: 'width' }, { name: 'height' }],
        body: {} as any,
        closure: {} as any,
        isBuiltin: true,
        builtin: (filePath, w, h): RuntimeValue => {
          if (process.env.SESI_GAME_PACKAGED === '1') return true;
          const defsStr = defs.length > 0 ? `  <defs>\n  ${defs.join('\n  ')}\n  </defs>\n` : '';
          const svg = `<svg width="${w || 500}" height="${h || 500}" xmlns="http://www.w3.org/2000/svg">\n${defsStr}${elements.map(e => '  ' + e).join('\n')}\n</svg>`;
          const absPath = ensureSafePath(stringify(filePath), this);
          fs.writeFileSync(absPath, svg);
          return true;
        }
      });
      exports.set('save_png', {
        type: 'function',
        name: 'save_png',
        params: [{ name: 'path' }, { name: 'width' }, { name: 'height' }, { name: 'background', defaultValue: 'transparent' as any }, { name: 'export_layers', defaultValue: false as any }],
        body: {} as any,
        closure: {} as any,
        isBuiltin: true,
        builtin: (filePath, w, h, background, exportLayers): RuntimeValue => {
          if (process.env.SESI_GAME_PACKAGED === '1') return true;
          if (exportLayers != null && typeof exportLayers !== 'boolean') throw new Error('save_png export_layers expects a boolean');
          const absPath = ensureSafePath(stringify(filePath), this);
          const individual = exportLayers ? layers.exportLayers() : [];
          const output = path.parse(absPath);
          const digits = Math.max(2, String(individual.length).length);
          const layerFiles = individual.map((layer, index) => {
            const label = Array.from(layer.name.normalize('NFC').replace(/[^\p{L}\p{N}_-]+/gu, '_').replace(/^_+|_+$/g, '')).slice(0, 40).join('') || 'layer';
            const number = String(index + 1).padStart(digits, '0');
            const filename = `${output.name}_${number}_${label}.png`;
            return { layer, filename: ensureSafePath(path.join(output.dir, filename), this) };
          });
          fs.writeFileSync(absPath, renderPng(w, h, background ?? 'transparent', layers.flatten(compositePixel)));
          for (const { layer, filename } of layerFiles) {
            fs.writeFileSync(filename, renderPng(w, h, 'transparent', layer.pixels, layer.opacity));
          }
          return true;
        }
      });
      return exports;
    } else if (source === 'std/terminal') {
      const textStyles: Record<string, string> = {
        reset: '0', bold: '1', dim: '2', italic: '3', underline: '4',
        blink: '5', inverse: '7', hidden: '8', strikethrough: '9',
        black: '30', red: '31', green: '32', yellow: '33', blue: '34',
        magenta: '35', cyan: '36', white: '37', gray: '90', grey: '90',
        brightBlack: '90', brightRed: '91', brightGreen: '92',
        brightYellow: '93', brightBlue: '94', brightMagenta: '95',
        brightCyan: '96', brightWhite: '97'
      };
      const backgroundColors: Record<string, string> = {
        black: '40', red: '41', green: '42', yellow: '43', blue: '44',
        magenta: '45', cyan: '46', white: '47', gray: '100', grey: '100',
        brightBlack: '100', brightRed: '101', brightGreen: '102',
        brightYellow: '103', brightBlue: '104', brightMagenta: '105',
        brightCyan: '106', brightWhite: '107'
      };
      const terminalFunction = (name: string, params: any[], builtin: (...args: RuntimeValue[]) => RuntimeValue): any => ({
        type: 'function',
        name,
        params,
        body: {} as any,
        closure: {} as any,
        isBuiltin: true,
        builtin
      });
      const integer = (value: RuntimeValue, fallback = 1, minimum = 1): number => {
        if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
        return Math.max(minimum, Math.floor(value));
      };
      const styleText = (textVal: RuntimeValue, styleVal: RuntimeValue, styles = textStyles): RuntimeValue => {
        const styleNames = Array.isArray(styleVal) ? styleVal : [styleVal];
        const codes = styleNames
          .filter((name): name is string => typeof name === 'string')
          .map(name => styles[name.toLowerCase()] ?? styles[name] ?? '')
          .filter(Boolean);
        return `\x1b[${codes.length > 0 ? codes.join(';') : '0'}m${String(textVal)}\x1b[0m`;
      };

      exports.set('clear', terminalFunction('clear', [{ name: 'mode', defaultValue: 'screen' as any }], (modeVal: RuntimeValue): RuntimeValue => {
        const mode = typeof modeVal === 'string' ? modeVal.toLowerCase() : 'screen';
        if (mode === 'screen' && (globalThis as any).sesiTerminalClearHandler) {
          (globalThis as any).sesiTerminalClearHandler();
        } else if (mode === 'line') {
          process.stdout.write('\x1b[2K\r');
        } else if (mode === 'down') {
          process.stdout.write('\x1b[J');
        } else if (mode === 'up') {
          process.stdout.write('\x1b[1J');
        } else {
          process.stdout.write('\x1b[2J\x1b[0f');
        }
        return null;
      }));
      exports.set('color', terminalFunction('color', [{ name: 'text' }, { name: 'colorName' }], (textVal, colorNameVal) => styleText(textVal, colorNameVal)));
      exports.set('style', terminalFunction('style', [{ name: 'text' }, { name: 'styles' }], (textVal, stylesVal) => styleText(textVal, stylesVal)));
      exports.set('background', terminalFunction('background', [{ name: 'text' }, { name: 'colorName' }], (textVal, colorNameVal) => styleText(textVal, colorNameVal, backgroundColors)));
      exports.set('rgb', terminalFunction('rgb', [{ name: 'text' }, { name: 'red' }, { name: 'green' }, { name: 'blue' }], (textVal, red, green, blue) => {
        const channel = (value: RuntimeValue) => integer(value, 0, 0) > 255 ? 255 : integer(value, 0, 0);
        return `\x1b[38;2;${channel(red)};${channel(green)};${channel(blue)}m${String(textVal)}\x1b[0m`;
      }));
      exports.set('rgbBackground', terminalFunction('rgbBackground', [{ name: 'text' }, { name: 'red' }, { name: 'green' }, { name: 'blue' }], (textVal, red, green, blue) => {
        const channel = (value: RuntimeValue) => integer(value, 0, 0) > 255 ? 255 : integer(value, 0, 0);
        return `\x1b[48;2;${channel(red)};${channel(green)};${channel(blue)}m${String(textVal)}\x1b[0m`;
      }));
      exports.set('write', terminalFunction('write', [{ name: 'text' }], (textVal): RuntimeValue => {
        process.stdout.write(String(textVal));
        return null;
      }));
      exports.set('line', terminalFunction('line', [{ name: 'text', defaultValue: '' as any }], (textVal): RuntimeValue => {
        process.stdout.write(`${String(textVal)}\n`);
        return null;
      }));
      exports.set('eraseLine', terminalFunction('eraseLine', [{ name: 'mode', defaultValue: 'all' as any }], (modeVal): RuntimeValue => {
        const modes: Record<string, string> = { right: '0', left: '1', all: '2' };
        const mode = typeof modeVal === 'string' ? modeVal.toLowerCase() : 'all';
        process.stdout.write(`\x1b[${modes[mode] ?? '2'}K`);
        return null;
      }));
      exports.set('eraseScreen', terminalFunction('eraseScreen', [{ name: 'mode', defaultValue: 'all' as any }], (modeVal): RuntimeValue => {
        const modes: Record<string, string> = { down: '0', up: '1', all: '2', scrollback: '3' };
        const mode = typeof modeVal === 'string' ? modeVal.toLowerCase() : 'all';
        process.stdout.write(`\x1b[${modes[mode] ?? '2'}J`);
        return null;
      }));
      exports.set('cursor', terminalFunction('cursor', [{ name: 'x' }, { name: 'y' }], (xVal: RuntimeValue, yVal: RuntimeValue): RuntimeValue => {
        const x = integer(xVal);
        const y = integer(yVal);
        if ((globalThis as any).sesiTerminalCursorHandler) {
          (globalThis as any).sesiTerminalCursorHandler(x, y);
        } else {
          process.stdout.write(`\x1b[${y};${x}H`);
        }
        return null;
      }));
      exports.set('move', terminalFunction('move', [{ name: 'x' }, { name: 'y' }], (xVal, yVal): RuntimeValue => {
        const x = typeof xVal === 'number' && Number.isFinite(xVal) ? Math.trunc(xVal) : 0;
        const y = typeof yVal === 'number' && Number.isFinite(yVal) ? Math.trunc(yVal) : 0;
        const sequences: string[] = [];
        if (y < 0) sequences.push(`\x1b[${Math.abs(y)}A`);
        if (y > 0) sequences.push(`\x1b[${y}B`);
        if (x > 0) sequences.push(`\x1b[${x}C`);
        if (x < 0) sequences.push(`\x1b[${Math.abs(x)}D`);
        if (sequences.length > 0) process.stdout.write(sequences.join(''));
        return null;
      }));
      for (const [name, code] of [['up', 'A'], ['down', 'B'], ['right', 'C'], ['left', 'D']] as const) {
        exports.set(name, terminalFunction(name, [{ name: 'amount', defaultValue: 1 as any }], (amount): RuntimeValue => {
          process.stdout.write(`\x1b[${integer(amount)}${code}`);
          return null;
        }));
      }
      exports.set('saveCursor', terminalFunction('saveCursor', [], (): RuntimeValue => { process.stdout.write('\x1b[s'); return null; }));
      exports.set('restoreCursor', terminalFunction('restoreCursor', [], (): RuntimeValue => { process.stdout.write('\x1b[u'); return null; }));
      exports.set('hideCursor', terminalFunction('hideCursor', [], (): RuntimeValue => { process.stdout.write('\x1b[?25l'); return null; }));
      exports.set('showCursor', terminalFunction('showCursor', [], (): RuntimeValue => { process.stdout.write('\x1b[?25h'); return null; }));
      exports.set('title', terminalFunction('title', [{ name: 'text' }], (textVal): RuntimeValue => { process.stdout.write(`\x1b]0;${String(textVal)}\x07`); return null; }));
      exports.set('bell', terminalFunction('bell', [], (): RuntimeValue => { process.stdout.write('\x07'); return null; }));
      exports.set('size', terminalFunction('size', [], (): RuntimeValue => ({ columns: process.stdout.columns ?? 0, rows: process.stdout.rows ?? 0 } as any)));
      return exports;
    } else if (source === 'std/browser') {
      if (this.safeMode) {
        throw new Error('Security Violation: std/browser is disabled in Sesi safe mode.');
      }
      
      exports.set('launch', {
        type: 'function',
        name: 'launch',
        params: [{ name: 'options', defaultValue: {} as any }],
        body: {} as any,
        closure: {} as any,
        isBuiltin: true,
        builtin: async (...args: RuntimeValue[]): Promise<RuntimeValue> => {
          const rawOpts = args[0] as any;
          const launchOptions: any = {};
          if (rawOpts && typeof rawOpts === 'object' && !Array.isArray(rawOpts)) {
            if (rawOpts.headless !== undefined) {
              launchOptions.headless = isTruthy(rawOpts.headless);
            }
            const requestedExecutable = rawOpts.executablePath ?? rawOpts.executable_path;
            if (typeof requestedExecutable === 'string' && requestedExecutable.trim() !== '') {
              launchOptions.executablePath = requestedExecutable.trim();
            }
          }
          const { chromium } = loadPlaywrightRuntime();
          if (!launchOptions.executablePath) {
            let managedExecutable = '';
            try {
              managedExecutable = chromium.executablePath();
            } catch {}
            if (!managedExecutable || !fs.existsSync(managedExecutable)) {
              const installedExecutable = findInstalledChromiumExecutable();
              if (installedExecutable) {
                launchOptions.executablePath = installedExecutable;
              }
            }
          }
          const browser = await chromium.launch(launchOptions);
          const browserObj: Record<string, RuntimeValue> = Object.create(null);
          
          browserObj.newPage = {
            type: 'function',
            name: 'newPage',
            params: [],
            body: {} as any,
            closure: {} as any,
            isBuiltin: true,
            builtin: async (): Promise<RuntimeValue> => {
              const page = await browser.newPage();
              const pageObj: Record<string, RuntimeValue> = Object.create(null);
              
              pageObj.goto = {
                type: 'function',
                name: 'goto',
                params: [{ name: 'url' }],
                body: {} as any,
                closure: {} as any,
                isBuiltin: true,
                builtin: async (...pageArgs: RuntimeValue[]): Promise<RuntimeValue> => {
                  const url = stringify(pageArgs[0]);
                  await page.goto(url);
                  return null;
                }
              };
              
              pageObj.content = {
                type: 'function',
                name: 'content',
                params: [],
                body: {} as any,
                closure: {} as any,
                isBuiltin: true,
                builtin: async (): Promise<RuntimeValue> => {
                  return await page.content();
                }
              };

              pageObj.screenshot = {
                type: 'function',
                name: 'screenshot',
                params: [{ name: 'options', defaultValue: {} as any }],
                body: {} as any,
                closure: {} as any,
                isBuiltin: true,
                builtin: async (...pageArgs: RuntimeValue[]): Promise<RuntimeValue> => {
                  const opts = pageArgs[0] as any;
                  const screenshotOptions: any = {};
                  if (opts && typeof opts === 'object' && !Array.isArray(opts)) {
                    if (opts.path) {
                      screenshotOptions.path = ensureSafePath(stringify(opts.path), this);
                    }
                    if (opts.fullPage !== undefined) {
                      screenshotOptions.fullPage = isTruthy(opts.fullPage);
                    }
                  }
                  const buffer = await page.screenshot(screenshotOptions);
                  return buffer.toString('base64');
                }
              };

              pageObj.click = {
                type: 'function',
                name: 'click',
                params: [{ name: 'selector' }],
                body: {} as any,
                closure: {} as any,
                isBuiltin: true,
                builtin: async (...pageArgs: RuntimeValue[]): Promise<RuntimeValue> => {
                  const selector = stringify(pageArgs[0]);
                  await page.click(selector);
                  return null;
                }
              };

              pageObj.fill = {
                type: 'function',
                name: 'fill',
                params: [{ name: 'selector' }, { name: 'value' }],
                body: {} as any,
                closure: {} as any,
                isBuiltin: true,
                builtin: async (...pageArgs: RuntimeValue[]): Promise<RuntimeValue> => {
                  const selector = stringify(pageArgs[0]);
                  const val = stringify(pageArgs[1]);
                  await page.fill(selector, val);
                  return null;
                }
              };

              pageObj.type = {
                type: 'function',
                name: 'type',
                params: [{ name: 'selector' }, { name: 'value' }],
                body: {} as any,
                closure: {} as any,
                isBuiltin: true,
                builtin: async (...pageArgs: RuntimeValue[]): Promise<RuntimeValue> => {
                  const selector = stringify(pageArgs[0]);
                  const val = stringify(pageArgs[1]);
                  await page.type(selector, val);
                  return null;
                }
              };

              pageObj.press = {
                type: 'function',
                name: 'press',
                params: [{ name: 'selector' }, { name: 'key' }],
                body: {} as any,
                closure: {} as any,
                isBuiltin: true,
                builtin: async (...pageArgs: RuntimeValue[]): Promise<RuntimeValue> => {
                  const selector = stringify(pageArgs[0]);
                  const key = stringify(pageArgs[1]);
                  await page.press(selector, key);
                  return null;
                }
              };

              pageObj.inner_text = {
                type: 'function',
                name: 'inner_text',
                params: [{ name: 'selector' }],
                body: {} as any,
                closure: {} as any,
                isBuiltin: true,
                builtin: async (...pageArgs: RuntimeValue[]): Promise<RuntimeValue> => {
                  const selector = stringify(pageArgs[0]);
                  return await page.innerText(selector);
                }
              };

              pageObj.attribute = {
                type: 'function',
                name: 'attribute',
                params: [{ name: 'selector' }, { name: 'name' }],
                body: {} as any,
                closure: {} as any,
                isBuiltin: true,
                builtin: async (...pageArgs: RuntimeValue[]): Promise<RuntimeValue> => {
                  const selector = stringify(pageArgs[0]);
                  const name = stringify(pageArgs[1]);
                  return await page.getAttribute(selector, name);
                }
              };

              pageObj.evaluate = {
                type: 'function',
                name: 'evaluate',
                params: [{ name: 'script' }],
                body: {} as any,
                closure: {} as any,
                isBuiltin: true,
                builtin: async (...pageArgs: RuntimeValue[]): Promise<RuntimeValue> => {
                  const script = stringify(pageArgs[0]);
                  const result = await page.evaluate(script);
                  return stripPrototypes(result);
                }
              };

              pageObj.title = {
                type: 'function',
                name: 'title',
                params: [],
                body: {} as any,
                closure: {} as any,
                isBuiltin: true,
                builtin: async (): Promise<RuntimeValue> => {
                  return await page.title();
                }
              };

              pageObj.close = {
                type: 'function',
                name: 'close',
                params: [],
                body: {} as any,
                closure: {} as any,
                isBuiltin: true,
                builtin: async (): Promise<RuntimeValue> => {
                  await page.close();
                  return null;
                }
              };

              pageObj.pdf = {
                type: 'function',
                name: 'pdf',
                params: [{ name: 'options', defaultValue: {} as any }],
                body: {} as any,
                closure: {} as any,
                isBuiltin: true,
                builtin: async (...pageArgs: RuntimeValue[]): Promise<RuntimeValue> => {
                  const opts = pageArgs[0] as any;
                  const pdfOptions: any = {};
                  if (opts && typeof opts === 'object' && !Array.isArray(opts)) {
                    if (opts.path) {
                      pdfOptions.path = ensureSafePath(stringify(opts.path), this);
                    }
                    if (opts.format) {
                      pdfOptions.format = stringify(opts.format);
                    }
                  }
                  const buffer = await page.pdf(pdfOptions);
                  return buffer.toString('base64');
                }
              };

              pageObj.wait_for_selector = {
                type: 'function',
                name: 'wait_for_selector',
                params: [{ name: 'selector' }, { name: 'options', defaultValue: {} as any }],
                body: {} as any,
                closure: {} as any,
                isBuiltin: true,
                builtin: async (...pageArgs: RuntimeValue[]): Promise<RuntimeValue> => {
                  const selector = stringify(pageArgs[0]);
                  const opts = pageArgs[1] as any;
                  const waitOptions: any = {};
                  if (opts && typeof opts === 'object' && !Array.isArray(opts)) {
                    if (opts.state) waitOptions.state = stringify(opts.state);
                    if (opts.timeout) waitOptions.timeout = Number(opts.timeout);
                  }
                  await page.waitForSelector(selector, waitOptions);
                  return null;
                }
              };

              pageObj.wait_for_timeout = {
                type: 'function',
                name: 'wait_for_timeout',
                params: [{ name: 'ms' }],
                body: {} as any,
                closure: {} as any,
                isBuiltin: true,
                builtin: async (...pageArgs: RuntimeValue[]): Promise<RuntimeValue> => {
                  const ms = Number(pageArgs[0]) || 0;
                  await page.waitForTimeout(ms);
                  return null;
                }
              };

              return pageObj;
            }
          };

          browserObj.close = {
            type: 'function',
            name: 'close',
            params: [],
            body: {} as any,
            closure: {} as any,
            isBuiltin: true,
            builtin: async (): Promise<RuntimeValue> => {
              await browser.close();
              return null;
            }
          };

          return browserObj;
        }
      });
      return exports;
    } else if (source === 'std/api') {
      if (this.safeMode) {
        throw new Error('Security Violation: std/api is disabled in Sesi safe mode.');
      }

      const interp = this;

      function makeBuiltinFn(name: string, paramNames: string[], fn: (...args: RuntimeValue[]) => RuntimeValue | Promise<RuntimeValue>): RuntimeFunction {
        return {
          type: 'function',
          name,
          params: paramNames.map(p => ({ name: p })),
          body: {} as any,
          closure: {} as any,
          isBuiltin: true,
          builtin: fn as any,
        } as RuntimeFunction;
      }

      function typeToOpenAPI(t: string): string {
        if (t === 'number' || t === 'int' || t === 'float') return 'number';
        if (t === 'bool') return 'boolean';
        if (t === 'array') return 'array';
        if (t === 'object') return 'object';
        return 'string';
      }

      const createAppFn = makeBuiltinFn('create_app', ['config'], (...args: RuntimeValue[]): RuntimeValue => {
        const config = (args[0] as any) || Object.create(null);
        const title: string = config?.title || 'Sesi API';
        const apiVersion: string = config?.version || '1.0.0';
        const description: string = config?.description || '';
        const basePath: string = config?.base_path || '';

        interface RouteEntry {
          method: string;
          path: string;
          schema: any;
          handler: RuntimeFunction;
          pathParams: string[];
        }

        const routes: RouteEntry[] = [];
        const middlewares: RuntimeFunction[] = [];

        function extractPathParams(routePath: string): string[] {
          const matches = routePath.match(/\{([^}]+)\}/g) || [];
          return matches.map((m: string) => m.slice(1, -1));
        }

        function matchRoute(method: string, urlPath: string): { route: RouteEntry; params: Record<string, string> } | null {
          for (const route of routes) {
            if (route.method !== method && route.method !== '*') continue;
            const paramNames: string[] = [];
            const regexStr = route.path
              .replace(/[.+?^$|[\]\\]/g, (c: string) => '\\' + c)
              .replace(/\{([^}]+)\}/g, (_: string, name: string) => { paramNames.push(name); return '([^/]+)'; });
            const regex = new RegExp('^' + regexStr + '$');
            const match = urlPath.match(regex);
            if (match) {
              const params: Record<string, string> = Object.create(null);
              paramNames.forEach((name, i) => { params[name] = decodeURIComponent(match[i + 1]); });
              return { route, params };
            }
          }
          return null;
        }

        function registerRoute(method: string, routePath: string, schema: any, handler: RuntimeFunction): void {
          const fullPath = basePath + routePath;
          const resolvedSchema: Record<string, any> = Object.create(null);
          if (handler.documentation) {
            const summary = documentationSummary(handler.documentation);
            if (summary) resolvedSchema.summary = summary;
            resolvedSchema.description = handler.documentation;
          }
          if (schema && typeof schema === 'object' && !Array.isArray(schema)) {
            for (const [key, value] of Object.entries(schema)) resolvedSchema[key] = value;
          }
          routes.push({ method: method.toUpperCase(), path: fullPath, schema: resolvedSchema, handler, pathParams: extractPathParams(fullPath) });
        }

        function buildOpenAPI(): Record<string, any> {
          const paths: Record<string, any> = Object.create(null);
          for (const route of routes) {
            if (!paths[route.path]) paths[route.path] = Object.create(null);
            const methodKey = route.method.toLowerCase();
            const schema = route.schema || {};
            const operation: any = Object.create(null);
            if (schema.summary) operation.summary = schema.summary;
            if (schema.description) operation.description = schema.description;
            if (schema.tags) operation.tags = schema.tags;
            if (schema.deprecated) operation.deprecated = true;
            operation.operationId = `${methodKey}${route.path.replace(/[^a-zA-Z0-9]/g, '_').replace(/_+/g, '_').replace(/^_|_$/g, '')}`;

            const parameters: any[] = [];
            for (const param of route.pathParams) {
              parameters.push({ name: param, in: 'path', required: true, schema: { type: 'string' } });
            }
            if (schema.query && typeof schema.query === 'object') {
              for (const [name, def] of Object.entries(schema.query)) {
                const p: any = { name, in: 'query' };
                if (typeof def === 'string') {
                  p.schema = { type: typeToOpenAPI(def) };
                  p.required = false;
                } else if (typeof def === 'object' && def !== null) {
                  const d = def as any;
                  p.required = d.required === true;
                  p.schema = { type: typeToOpenAPI(d.type || 'string') };
                  if (d.description) p.description = d.description;
                  if (d.example !== undefined) p.example = d.example;
                }
                parameters.push(p);
              }
            }
            if (parameters.length > 0) operation.parameters = parameters;

            if (schema.body && typeof schema.body === 'object' && ['POST', 'PUT', 'PATCH'].includes(route.method)) {
              const props: Record<string, any> = Object.create(null);
              const req: string[] = [];
              for (const [name, def] of Object.entries(schema.body)) {
                if (typeof def === 'string') {
                  props[name] = { type: typeToOpenAPI(def) };
                  req.push(name);
                } else if (typeof def === 'object' && def !== null) {
                  const d = def as any;
                  props[name] = { type: typeToOpenAPI(d.type || 'string') };
                  if (d.description) props[name].description = d.description;
                  if (d.example !== undefined) props[name].example = d.example;
                  if (d.required !== false) req.push(name);
                }
              }
              operation.requestBody = {
                required: true,
                content: { 'application/json': { schema: { type: 'object', properties: props, ...(req.length ? { required: req } : {}) } } }
              };
            }

            const responses: any = Object.create(null);
            const successCode = route.method === 'POST' ? '201' : '200';
            if (schema.response && typeof schema.response === 'object') {
              const props: Record<string, any> = Object.create(null);
              for (const [name, t] of Object.entries(schema.response)) {
                props[name] = { type: typeToOpenAPI(typeof t === 'string' ? t : 'string') };
              }
              responses[successCode] = { description: 'Successful response', content: { 'application/json': { schema: { type: 'object', properties: props } } } };
            } else {
              responses[successCode] = { description: 'Successful response' };
            }
            responses['422'] = { description: 'Validation error' };
            responses['500'] = { description: 'Internal server error' };
            operation.responses = responses;
            paths[route.path][methodKey] = operation;
          }
          return { openapi: '3.1.0', info: { title, version: apiVersion, description }, paths };
        }

        function swaggerUiHtml(specUrl: string): string {
          return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${title} — API Docs</title>
  <link rel="stylesheet" href="https://unpkg.com/swagger-ui-dist@5/swagger-ui.css">
  <style>body{margin:0}</style>
</head>
<body>
  <div id="swagger-ui"></div>
  <script src="https://unpkg.com/swagger-ui-dist@5/swagger-ui-bundle.js"></script>
  <script>
    SwaggerUIBundle({
      url: '${specUrl}',
      dom_id: '#swagger-ui',
      presets: [SwaggerUIBundle.presets.apis, SwaggerUIBundle.SwaggerUIStandalonePreset],
      layout: 'BaseLayout',
      deepLinking: true,
      tryItOutEnabled: true
    });
  </script>
</body>
</html>`;
        }

        const appObj: Record<string, RuntimeValue> = Object.create(null);

        for (const httpMethod of ['get', 'post', 'put', 'delete', 'patch', 'options', 'head']) {
          const m = httpMethod;
          appObj[m] = makeBuiltinFn(m, ['path', 'schema', 'handler'], (...routeArgs: RuntimeValue[]): RuntimeValue => {
            const routePath = routeArgs[0];
            let routeSchema = routeArgs[1];
            let routeHandler = routeArgs[2];
            if (typeof routeSchema === 'object' && routeSchema && (routeSchema as any).type === 'function' && routeHandler == null) {
              routeHandler = routeSchema;
              routeSchema = null;
            }
            if (typeof routePath !== 'string') throw new Error(`app.${m}() expects a path string`);
            if (typeof routeHandler !== 'object' || !routeHandler || (routeHandler as any).type !== 'function') {
              throw new Error(`app.${m}() expects a handler function as the second or third argument`);
            }
            registerRoute(m, routePath, routeSchema, routeHandler as RuntimeFunction);
            return appObj;
          });
        }

        appObj.use = makeBuiltinFn('use', ['middleware'], (...mwArgs: RuntimeValue[]): RuntimeValue => {
          const fn = mwArgs[0];
          if (typeof fn === 'object' && fn && (fn as any).type === 'function') middlewares.push(fn as RuntimeFunction);
          return appObj;
        });

        appObj.openapi = makeBuiltinFn('openapi', [], (): RuntimeValue => buildOpenAPI() as any);

        appObj.routes = makeBuiltinFn('routes', [], (): RuntimeValue => {
          return routes.map(r => {
            const o: Record<string, any> = Object.create(null);
            o.method = r.method;
            o.path = r.path;
            if (r.schema?.summary) o.summary = r.schema.summary;
            return o;
          }) as any;
        });

        appObj.listen = makeBuiltinFn('listen', ['port', 'options'], async (...listenArgs: RuntimeValue[]): Promise<RuntimeValue> => {
          const port = listenArgs[0] as number;
          const opts = (listenArgs[1] as any) || Object.create(null);
          if (typeof port !== 'number') throw new Error('app.listen() expects a port number');

          const docsPath: string = opts?.docs_path || '/docs';
          const openapiPath: string = opts?.openapi_path || '/openapi.json';
          const cors: boolean = opts?.cors !== false;
          const corsOrigin: string = opts?.cors_origin || '*';

          const corsHeaders: Record<string, string> = cors ? {
            'Access-Control-Allow-Origin': corsOrigin,
            'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, PATCH, OPTIONS, HEAD',
            'Access-Control-Allow-Headers': 'Content-Type, Authorization',
          } : {};

          const nodeHttp = require('http');
          const server = nodeHttp.createServer(async (req: any, res: any) => {
            const urlObj = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
            const urlPath = urlObj.pathname;
            const query: Record<string, string> = Object.create(null);
            urlObj.searchParams.forEach((val: string, key: string) => { query[key] = val; });

            if (req.method === 'OPTIONS') {
              res.writeHead(204, corsHeaders);
              res.end();
              return;
            }

            if (urlPath === openapiPath) {
              res.writeHead(200, { ...corsHeaders, 'Content-Type': 'application/json' });
              res.end(JSON.stringify(buildOpenAPI(), null, 2));
              return;
            }

            if (urlPath === docsPath || urlPath === docsPath + '/') {
              res.writeHead(200, { ...corsHeaders, 'Content-Type': 'text/html; charset=utf-8' });
              res.end(swaggerUiHtml(openapiPath));
              return;
            }

            let rawBody = '';
            try {
              const buffers: Buffer[] = [];
              for await (const chunk of req) buffers.push(chunk as Buffer);
              rawBody = Buffer.concat(buffers).toString('utf8');
            } catch (_) { /* ignore */ }

            const matched = matchRoute(req.method || 'GET', urlPath);
            if (!matched) {
              res.writeHead(404, { ...corsHeaders, 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ detail: `Not found: ${req.method} ${urlPath}` }));
              return;
            }

            const { route, params } = matched;
            const schema = route.schema || {};

            // Validate query params
            const validationErrors: string[] = [];
            if (schema.query && typeof schema.query === 'object') {
              for (const [name, def] of Object.entries(schema.query)) {
                const required = typeof def === 'object' && (def as any)?.required === true;
                if (required && !Object.prototype.hasOwnProperty.call(query, name)) {
                  validationErrors.push(`Query parameter '${name}' is required`);
                }
              }
            }

            // Parse and validate body
            let parsedBody: any = null;
            if (['POST', 'PUT', 'PATCH'].includes(req.method || '') && schema.body && typeof schema.body === 'object') {
              if (rawBody.trim()) {
                try {
                  parsedBody = JSON.parse(rawBody);
                } catch (_) {
                  res.writeHead(422, { ...corsHeaders, 'Content-Type': 'application/json' });
                  res.end(JSON.stringify({ detail: [{ msg: 'Invalid JSON body' }] }));
                  return;
                }
              } else {
                parsedBody = Object.create(null);
              }
              for (const [name, def] of Object.entries(schema.body)) {
                const isRequired = typeof def === 'string' || (typeof def === 'object' && (def as any)?.required !== false);
                if (isRequired && (parsedBody === null || !Object.prototype.hasOwnProperty.call(parsedBody, name))) {
                  validationErrors.push(`Body field '${name}' is required`);
                }
              }
            }

            if (validationErrors.length > 0) {
              res.writeHead(422, { ...corsHeaders, 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ detail: validationErrors.map((msg: string) => ({ msg })) }));
              return;
            }

            const sesiReq: Record<string, any> = Object.create(null);
            sesiReq.method = req.method || 'GET';
            sesiReq.path = urlPath;
            sesiReq.headers = req.headers;
            sesiReq.body = rawBody;
            sesiReq.json = parsedBody;
            sesiReq.query = query;
            sesiReq.params = params;

            // Run middlewares
            for (const mw of middlewares) {
              try {
                let mwResult = await interp.callSesiFunction(mw, [sesiReq]);
                if (typeof mwResult === 'object' && mwResult !== null && (mwResult as any).type === 'promise') {
                  mwResult = await (mwResult as any).promise;
                }
                if (typeof mwResult === 'object' && mwResult !== null && typeof (mwResult as any).status === 'number') {
                  const mwBody = (mwResult as any).body;
                  res.writeHead((mwResult as any).status, { ...corsHeaders, 'Content-Type': 'application/json' });
                  res.end(typeof mwBody === 'object' ? JSON.stringify(mwBody) : String(mwBody ?? ''));
                  return;
                }
              } catch (mwErr: any) {
                res.writeHead(500, { ...corsHeaders, 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ detail: mwErr.message }));
                return;
              }
            }

            try {
              let result = await interp.callSesiFunction(route.handler, [sesiReq]);
              if (typeof result === 'object' && result !== null && (result as any).type === 'promise') {
                result = await (result as any).promise;
              }

              if (result === null || result === undefined) {
                res.writeHead(204, corsHeaders);
                res.end();
              } else if (typeof result === 'object' && !Array.isArray(result) && typeof (result as any).status === 'number') {
                const status = (result as any).status as number;
                const resHeaders: Record<string, string> = { ...corsHeaders, 'Content-Type': 'application/json' };
                if (typeof (result as any).headers === 'object' && (result as any).headers !== null) {
                  for (const [k, v] of Object.entries((result as any).headers as Record<string, any>)) {
                    resHeaders[k] = String(v);
                  }
                }
                const body = (result as any).body;
                const bodyStr = body === undefined ? '' : (typeof body === 'object' ? JSON.stringify(body) : String(body));
                res.writeHead(status, resHeaders);
                res.end(bodyStr);
              } else {
                res.writeHead(200, { ...corsHeaders, 'Content-Type': 'application/json' });
                res.end(typeof result === 'object' ? JSON.stringify(result) : String(result));
              }
            } catch (handlerErr: any) {
              res.writeHead(500, { ...corsHeaders, 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ detail: handlerErr.message || 'Internal server error' }));
            }
          });

          return new Promise<RuntimeValue>((resolve, reject) => {
            server.listen(port, () => {
              const host = `http://localhost:${port}`;
              console.log(`\nSesiAPI  →  ${host}`);
              console.log(`Docs     →  ${host}${docsPath}`);
              console.log(`OpenAPI  →  ${host}${openapiPath}\n`);
              const serverObj: Record<string, RuntimeValue> = Object.create(null);
              serverObj.close = makeBuiltinFn('close', [], (): RuntimeValue => { server.close(); return true; });
              serverObj.url = host;
              serverObj.docs_url = `${host}${docsPath}`;
              serverObj.openapi_url = `${host}${openapiPath}`;
              resolve(serverObj);
            });
            server.on('error', (err: any) => reject(new Error(`SesiAPI server failed: ${err.message}`)));
          });
        });

        return appObj;
      });

      exports.set('create_app', createAppFn);
      return exports;
    }
    return null;
  }
}

const NOTES: Record<string, number> = {
  'C': 261.63, 'C#': 277.18, 'D': 293.66, 'D#': 311.13, 'E': 329.63, 'F': 349.23,
  'F#': 369.99, 'G': 392.00, 'G#': 415.30, 'A': 440.00, 'A#': 466.16, 'B': 493.88
};

function getFrequency(note: string): number {
  if (note === 'null' || note === 'rest') return 0;
  const match = note.match(/^([A-G]#?)(\d)$/);
  if (!match) return 440;
  const name = match[1];
  const octave = parseInt(match[2]);
  const base = NOTES[name];
  return base * Math.pow(2, octave - 4);
}

function noteToMidi(note: any): number {
    if (typeof note === 'number') return note;
    const noteStr = stringify(note);
    const match = noteStr.match(/^([A-G]#?)(\d)$/);
    if (!match) return 60;
    const name = match[1];
    const octave = parseInt(match[2]);
    const map: Record<string, number> = { 'C': 0, 'C#': 1, 'D': 2, 'D#': 3, 'E': 4, 'F': 5, 'F#': 6, 'G': 7, 'G#': 8, 'A': 9, 'A#': 10, 'B': 11 };
    return (octave + 1) * 12 + map[name];
}

function buildFullMidi(tracks: any[]): Buffer {
    const header = Buffer.from([
        0x4D, 0x54, 0x68, 0x64, 0x00, 0x00, 0x00, 0x06,
        0x00, 0x01, // Type 1 (Multiple tracks)
        0x00, Math.max(1, tracks.length), // Number of tracks
        0x01, 0xE0  // 480 PPQ
    ]);

    const trackBuffers: Buffer[] = [];

    for (let trackIdx = 0; trackIdx < tracks.length; trackIdx++) {
        const events: number[] = [];
        const trackNotes = tracks[trackIdx];
        if (!Array.isArray(trackNotes)) continue;

        let pendingTicks = 0;
        let firstEvent = true;

        for (const n of trackNotes) {
            const rawNote = (typeof n === 'object' && n !== null) ? (n.note || 'C4') : n;
            const ms = (typeof n === 'object' && n !== null && typeof n.ms === 'number') ? n.ms : 500;
            const inst = (typeof n === 'object' && n !== null && typeof n.instrument === 'number') ? n.instrument : 0;
            const chan = (typeof n === 'object' && n !== null && typeof n.channel === 'number') ? n.channel : 0;
            
            const ticks = Math.floor((ms / 1000) * 480);

            if (rawNote === 'null' || rawNote === 'rest') {
                pendingTicks += ticks;
                continue;
            }

            const notes = Array.isArray(rawNote) ? rawNote : [rawNote];
            const midiNotes = notes.map(noteToMidi);
            
            // Program Change (if needed, but usually once per track)
            if (firstEvent) {
                events.push(0x00, 0xC0 | (chan & 0x0F), inst);
                firstEvent = false;
            }

            // Note On
            for (let i = 0; i < midiNotes.length; i++) {
                // First note in a chord takes the accumulated rest time
                const dt = (i === 0) ? pendingTicks : 0;
                writeVarLen(events, dt);
                events.push(0x90 | (chan & 0x0F), midiNotes[i], 0x64);
                pendingTicks = 0; // Reset after use
            }

            // Delta time wait for the duration of the note(s)
            pendingTicks = ticks;

            // Note Off
            for (let i = 0; i < midiNotes.length; i++) {
                const dt = (i === 0) ? pendingTicks : 0;
                writeVarLen(events, dt);
                events.push(0x80 | (chan & 0x0F), midiNotes[i], 0x00);
                pendingTicks = 0; // Reset after use
            }
        }

        events.push(0x00, 0xFF, 0x2F, 0x00); // End
        
        const trackData = Buffer.from(events);
        const trackHead = Buffer.from([0x4D, 0x54, 0x72, 0x6B]);
        const trackSize = Buffer.alloc(4);
        trackSize.writeUInt32BE(trackData.length, 0);
        trackBuffers.push(Buffer.concat([trackHead, trackSize, trackData]));
    }

    return Buffer.concat([header, ...trackBuffers]);
}

function writeVarLen(arr: number[], value: number) {
    let buffer = value & 0x7F;
    while ((value >>= 7) > 0) {
        buffer <<= 8;
        buffer |= 0x80;
        buffer |= (value & 0x7F);
    }
    while (true) {
        arr.push(buffer & 0xFF);
        if (buffer & 0x80) buffer >>= 8;
        else break;
    }
}

function generateWav(frequency: number, durationMs: number, type: string = 'sine', options: any = {}): Buffer {
  const sampleRate = 44100;
  const numSamples = Math.floor(sampleRate * (durationMs / 1000));
  
  const attack = options.attack !== undefined ? Math.max(1, options.attack) : 10;
  const release = options.release !== undefined ? Math.max(1, options.release) : 50;
  const attackSamples = Math.floor(sampleRate * (attack / 1000));
  const releaseSamples = Math.floor(sampleRate * (release / 1000));
  
  const vol = options.vol !== undefined ? options.vol : 1.0;
  const pan = options.pan !== undefined ? options.pan : 0.0;
  const cutoff = options.cutoff !== undefined ? options.cutoff : 20000;
  
  let lp_last = 0;
  const alpha = Math.min(1.0, (2 * Math.PI * cutoff) / sampleRate);

  const buffer = Buffer.alloc(44 + numSamples * 4);
  buffer.write('RIFF', 0);
  buffer.writeUInt32LE(36 + numSamples * 4, 4);
  buffer.write('WAVE', 8);
  buffer.write('fmt ', 12);
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20);
  buffer.writeUInt16LE(2, 22);
  buffer.writeUInt32LE(sampleRate, 24);
  buffer.writeUInt32LE(sampleRate * 4, 28);
  buffer.writeUInt16LE(4, 32);
  buffer.writeUInt16LE(16, 34);
  buffer.write('data', 36);
  buffer.writeUInt32LE(numSamples * 4, 40);

  for (let i = 0; i < numSamples; i++) {
    let sample = 0;
    const t = i / sampleRate;

    if (type === 'kick') {
      // 808-style Kick: Pitch envelope + Sine
      const pitchEnv = Math.exp(-15.0 * t);
      const freq = 40 + 150 * pitchEnv;
      sample = Math.sin(2 * Math.PI * freq * t);
      // Add transient click
      if (i < 500) sample += (Math.random() * 2 - 1) * Math.exp(-i / 100) * 0.5;
    } else if (type === 'snare') {
      // Snare: 180Hz body + High-passed noise
      const body = Math.sin(2 * Math.PI * 180 * t) * Math.exp(-10.0 * t);
      const noise = (Math.random() * 2 - 1) * Math.exp(-15.0 * t) * 0.6;
      sample = body + noise;
    } else if (type === 'hat') {
      // Hi-Hat: Short burst of high-frequency noise
      sample = (Math.random() * 2 - 1) * Math.exp(-40.0 * t) * 0.5;
      // Simple high-pass (static for hats)
      lp_last = lp_last + 0.8 * (sample - lp_last);
      sample = sample - lp_last;
    } else if (type === 'clap') {
      // Clap: Multiple offset noise bursts
      let clap_noise = 0;
      if (i < 4000) {
          const offsets = [0, 441, 882, 1323]; // 10ms offsets
          for (const off of offsets) {
              if (i >= off) {
                  const local_t = (i - off) / sampleRate;
                  clap_noise += (Math.random() * 2 - 1) * Math.exp(-50.0 * local_t) * 0.4;
              }
          }
      }
      sample = clap_noise;
    } else if (type === 'sine') sample = Math.sin(2 * Math.PI * frequency * t);
    else if (type === 'square') sample = Math.sin(2 * Math.PI * frequency * t) >= 0 ? 0.3 : -0.3;
    else if (type === 'saw') sample = 0.6 * (2 * (t * frequency - Math.floor(t * frequency + 0.5)));
    else if (type === 'triangle') sample = 0.6 * (2 * Math.abs(2 * (t * frequency - Math.floor(t * frequency + 0.5))) - 1);
    else if (type === 'noise') sample = (Math.random() * 2 - 1) * 0.4;
    
    // Filter (standard)
    if (type !== 'hat' && type !== 'kick') {
        lp_last = lp_last + alpha * (sample - lp_last);
        sample = (cutoff < 19000) ? lp_last : sample;
    }

    // Envelope
    let envelope = 1.0;
    if (i < attackSamples) {
      envelope = i / attackSamples;
    } else if (i > numSamples - releaseSamples) {
      envelope = (numSamples - i) / releaseSamples;
    }
    
    sample = Math.max(-1, Math.min(1, sample * envelope * vol));

    const left = sample * (1.0 - Math.max(0, pan));
    const right = sample * (1.0 - Math.max(0, -pan));

    buffer.writeInt16LE(Math.floor(left * 32767), 44 + i * 4);
    buffer.writeInt16LE(Math.floor(right * 32767), 44 + i * 4 + 2);
  }
  return buffer;
}

const turndownService = new TurndownService({
  headingStyle: 'atx',
  codeBlockStyle: 'fenced',
  bulletListMarker: '-',
});

function markdownToHtml(md: string): string {
  return marked.parse(md, {
    async: false,
    gfm: true,
    breaks: false,
  }) as string;
}

function htmlToMarkdown(html: string): string {
  return turndownService.turndown(html).trim();
}

function htmlToText(html: string): string {
  return htmlToPlainText(html, {
    wordwrap: false,
    selectors: [
      { selector: 'a', options: { ignoreHref: true } },
      { selector: 'img', format: 'skip' },
      { selector: 'script', format: 'skip' },
      { selector: 'style', format: 'skip' },
    ],
  }).trim();
}

function svgToHtml(svg: string): string {
  const trimmed = svg.trim();
  return [
    '<!DOCTYPE html>',
    '<html lang="en">',
    '<head>',
    '  <meta charset="utf-8">',
    '  <meta name="viewport" content="width=device-width, initial-scale=1">',
    '  <title>Converted SVG</title>',
    '  <style>body{margin:0;display:grid;place-items:center;min-height:100vh;background:#fff;}svg{max-width:100%;height:auto;}</style>',
    '</head>',
    '<body>',
    trimmed,
    '</body>',
    '</html>'
  ].join('\n');
}

function htmlToSvg(html: string): string {
  const match = html.match(/<svg\b[^>]*>[\s\S]*?<\/svg>/i);
  if (!match) {
    throw new Error('HTML to SVG conversion requires an <svg> element in the input.');
  }
  return match[0].trim();
}

function xmlLikeToText(content: string): string {
  return content
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ')
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function delimitedToJson(content: string, delimiter: ',' | '\t'): string {
  const rows = parseDelimitedText(content, delimiter);
  return JSON.stringify(rows, null, 2);
}

function jsonToYaml(jsonStr: string): string {
  const parsed = JSON.parse(jsonStr);
  return yaml.dump(parsed, {
    noRefs: true,
    lineWidth: -1,
    sortKeys: false,
  }).trim();
}

function yamlToJson(yamlStr: string): string {
  const parsed = yaml.load(yamlStr);
  return JSON.stringify(parsed ?? null, null, 2);
}

function parseDelimitedText(content: string, delimiter: ',' | '\t'): Array<Record<string, string>> {
  const rows = content
    .replace(/^\uFEFF/, '')
    .split(/\r?\n/)
    .filter(line => line.trim().length > 0)
    .map(line => parseDelimitedLine(line, delimiter));

  if (rows.length === 0) {
    return [];
  }

  const headers = rows[0].map(value => value.trim());
  return rows.slice(1).map((row) => {
    const entry: Record<string, string> = {};
    for (let i = 0; i < headers.length; i++) {
      entry[headers[i]] = row[i] ?? '';
    }
    return entry;
  });
}

function parseDelimitedLine(line: string, delimiter: ',' | '\t'): string[] {
  const values: string[] = [];
  let current = '';
  let inQuotes = false;

  for (let i = 0; i < line.length; i++) {
    const char = line[i];
    const next = line[i + 1];

    if (char === '"') {
      if (inQuotes && next === '"') {
        current += '"';
        i++;
      } else {
        inQuotes = !inQuotes;
      }
      continue;
    }

    if (char === delimiter && !inQuotes) {
      values.push(current);
      current = '';
      continue;
    }

    current += char;
  }

  values.push(current);
  return values.map(value => value.trim());
}

function jsonToDelimited(jsonStr: string, delimiter: ',' | '\t'): string {
  try {
    const data = JSON.parse(jsonStr);
    if (!Array.isArray(data) || data.length === 0) return '';
    const headers = Object.keys(data[0]);
    const rows = [headers.map(header => serializeDelimitedValue(header, delimiter)).join(delimiter)];
    for (const row of data) {
      const values = headers.map(header => {
        const val = row[header] === undefined || row[header] === null ? '' : String(row[header]);
        return serializeDelimitedValue(val, delimiter);
      });
      rows.push(values.join(delimiter));
    }
    return rows.join('\n');
  } catch {
    return '';
  }
}

function serializeDelimitedValue(value: string, delimiter: ',' | '\t'): string {
  const needsQuotes = value.includes('"') || value.includes('\n') || value.includes('\r') || value.includes(delimiter);
  const escaped = value.replace(/"/g, '""');
  return needsQuotes ? `"${escaped}"` : escaped;
}

async function rasterizeSvgWithPlaywright(inputPath: string, outputPath: string, outputType: string): Promise<void> {
  const { chromium } = loadPlaywrightRuntime();
  const svg = fs.readFileSync(inputPath, 'utf8');
  const browser = await chromium.launch({ headless: true });

  try {
    const page = await browser.newPage({ viewport: { width: 1200, height: 1200 }, deviceScaleFactor: 1 });
    await page.setContent(`<!DOCTYPE html><html><body style="margin:0;background:transparent;display:inline-block">${svg}</body></html>`, {
      waitUntil: 'load'
    });
    const locator = page.locator('svg').first();
    await locator.waitFor();
    await locator.screenshot({
      path: outputPath,
      type: outputType === 'png' ? 'png' : 'jpeg',
      omitBackground: outputType === 'png',
    });
  } finally {
    await browser.close();
  }
}

function loadPlaywrightRuntime(): any {
  if (!(process as any).pkg) {
    return require('playwright');
  }

  const moduleLoader: any = require('module');
  const originalLoad = moduleLoader._load;
  const unavailableInspector = {
    url: () => undefined,
    Session: class {
      connect(): never {
        throw new Error('Playwright Inspector is unavailable in the packaged Sesi executable.');
      }
    },
  };

  moduleLoader._load = function(request: string, ...args: any[]): any {
    if (request === 'inspector' || request === 'node:inspector') {
      return unavailableInspector;
    }
    return originalLoad.call(this, request, ...args);
  };

  try {
    return require('playwright');
  } finally {
    moduleLoader._load = originalLoad;
  }
}

function findInstalledChromiumExecutable(): string | null {
  const candidates: string[] = [];

  if (process.platform === 'win32') {
    const programFiles = process.env.ProgramFiles;
    const programFilesX86 = process.env['ProgramFiles(x86)'];
    const localAppData = process.env.LOCALAPPDATA;
    for (const base of [programFiles, programFilesX86]) {
      if (!base) continue;
      candidates.push(
        path.join(base, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
        path.join(base, 'Google', 'Chrome', 'Application', 'chrome.exe')
      );
    }
    if (localAppData) {
      candidates.push(
        path.join(localAppData, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
        path.join(localAppData, 'Google', 'Chrome', 'Application', 'chrome.exe')
      );
    }
  } else if (process.platform === 'darwin') {
    candidates.push(
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      '/Applications/Chromium.app/Contents/MacOS/Chromium'
    );
  } else {
    for (const command of ['chromium', 'chromium-browser', 'google-chrome', 'microsoft-edge']) {
      try {
        const located = execFileSync('which', [command], {
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'ignore'],
        }).trim();
        if (located) candidates.push(located);
      } catch {}
    }
  }

  return candidates.find((candidate) => fs.existsSync(candidate)) ?? null;
}

async function rasterizeSvgWithSharp(inputPath: string, outputPath: string, outputType: string): Promise<void> {
  const pipeline = getSharp()(inputPath, { density: 144 });
  if (outputType === 'png') {
    await pipeline.png().toFile(outputPath);
  } else {
    await pipeline.jpeg().toFile(outputPath);
  }
}

function rasterImageFileToSvg(inputPath: string, fileType: string): string {
  const mimeType = getImageMimeType(fileType);
  if (!mimeType) {
    throw new Error(`SVG image conversion does not support .${fileType} input.`);
  }

  const buffer = fs.readFileSync(inputPath);
  const dimensions = imageSize(buffer);
  const width = dimensions.width ?? 512;
  const height = dimensions.height ?? 512;
  const base64 = buffer.toString('base64');

  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">`,
    `  <image width="${width}" height="${height}" href="data:${mimeType};base64,${base64}" xlink:href="data:${mimeType};base64,${base64}" preserveAspectRatio="none" />`,
    '</svg>'
  ].join('\n');
}

function getImageMimeType(fileType: string): string | null {
  switch (fileType.toLowerCase()) {
    case 'png':
      return 'image/png';
    case 'jpg':
    case 'jpeg':
      return 'image/jpeg';
    case 'gif':
      return 'image/gif';
    case 'webp':
      return 'image/webp';
    case 'bmp':
      return 'image/bmp';
    case 'tif':
    case 'tiff':
      return 'image/tiff';
    case 'avif':
      return 'image/avif';
    default:
      return null;
  }
}
