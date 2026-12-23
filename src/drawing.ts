import { Compiler } from './compiler';
import { runDryRunSemanticChecks } from './dry-checker';
import { drawingHelpers, drawingReference } from './drawing-reference';
import { Lexer } from './lexer';
import { Parser } from './parser';
import { runTypeChecks } from './type-checker';
import type { AIRequest, RuntimeValue, TokenType } from './types';

const optionNames = new Set(['cache', 'max_tokens', 'thinkingLevel', 'width', 'height', 'format', 'filename', 'images', 'search', 'retries', 'validate']);
const saveFunctions = new Set(['save_png', 'save_svg']);
const moduleNames = new Map([['Draw', 'std/draw'], ['Math', 'std/math']]);
const expressionOperators = new Set<TokenType>([
  'PLUS', 'MINUS', 'STAR', 'SLASH', 'PERCENT', 'EQUAL_EQUAL', 'BANG_EQUAL',
  'LESS', 'LESS_EQUAL', 'GREATER', 'GREATER_EQUAL', 'AMPERSAND_AMPERSAND', 'PIPE_PIPE',
]);

type DrawingFormat = 'png' | 'svg';
type Libraries = ReadonlyMap<string, ReadonlyMap<string, RuntimeValue>>;

export function drawingRepairModel(model: string): string {
  const name = model.trim().replace(/^models\//i, '');
  if (/^gpt-/i.test(name)) return 'gpt-6-luna';
  if (/^claude-/i.test(name)) return 'claude-haiku-5-5';
  return 'gemini-3.5-flash-lite';
}

interface CanvasOptions {
  width?: number;
  height?: number;
  format?: DrawingFormat;
  filename?: string;
}

function positiveInteger(value: RuntimeValue | undefined): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function filenameFormat(value: RuntimeValue | undefined): DrawingFormat | undefined {
  if (typeof value !== 'string' || value.trim() !== value || /[\x00-\x1f]/.test(value)) return undefined;
  const filename = value.split(/[/\\]/).pop()!;
  if (filename.startsWith('..') || /[<>:"|?*]/.test(filename)
    || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])\./i.test(filename)) return undefined;
  const match = /^.+\.(png|svg)$/i.exec(filename);
  return match?.[1].toLowerCase() as DrawingFormat | undefined;
}

export function drawingRequest(model: string, brief: RuntimeValue, config: Record<string, RuntimeValue> | null, libraries: Libraries): {
  request: AIRequest;
  canvas: CanvasOptions;
  retries: number;
  validate: boolean;
} {
  if (/^local(?::|$)/i.test(model)) throw new Error('drawing() requires a hosted model.');
  if (typeof brief !== 'string' || brief.trim() === '') throw new Error('drawing() requires a nonempty brief string.');
  const options = config ?? {};
  for (const key of Object.keys(options)) {
    if (!optionNames.has(key)) throw new Error(`drawing() does not support the option "${key}".`);
  }
  const { cache, max_tokens, thinkingLevel, width, height, format, filename, images, search, retries = 2, validate = true } = options;
  if (typeof retries !== 'number' || !Number.isSafeInteger(retries) || retries < 0) throw new Error('drawing() retries must be a nonnegative integer.');
  if (typeof validate !== 'boolean') throw new Error('drawing() validate must be a boolean.');
  if (cache !== undefined && typeof cache !== 'boolean') throw new Error('drawing() cache must be a boolean.');
  if (search !== undefined && typeof search !== 'boolean') throw new Error('drawing() search must be a boolean.');
  let imageList: string[] | undefined;
  if (images !== undefined) {
    const values = typeof images === 'string' ? [images] : images;
    if (!Array.isArray(values) || !values.every((image): image is string => typeof image === 'string' && image.trim() !== '')) {
      throw new Error('drawing() images must be a nonempty string or an array of nonempty strings.');
    }
    imageList = values;
  }
  if (thinkingLevel !== undefined && typeof thinkingLevel !== 'string'
    && (thinkingLevel === null || typeof thinkingLevel !== 'object' || Array.isArray(thinkingLevel))) {
    throw new Error('drawing() thinkingLevel must be a level string or an object with thinking and level fields.');
  }
  for (const [name, value] of Object.entries({ width, height, max_tokens })) {
    if (value !== undefined && !positiveInteger(value)) throw new Error(`drawing() ${name} must be a positive integer.`);
  }
  if (format !== undefined && format !== 'png' && format !== 'svg') {
    throw new Error('drawing() format must be "png" or "svg".');
  }
  const inferredFormat = filenameFormat(filename);
  if (filename !== undefined && (!inferredFormat || (format !== undefined && inferredFormat !== format))) {
    throw new Error('drawing() filename must be a path with a .png or .svg extension matching the format.');
  }
  const canvas: CanvasOptions = {
    width: width as number | undefined,
    height: height as number | undefined,
    format: format ?? inferredFormat,
    filename: filename as string | undefined,
  };
  return {
    canvas,
    retries,
    validate,
    request: {
      model,
      prompt: brief,
      systemPrompt: `${drawingReference(libraries.get('Draw')!, libraries.get('Math')!)}\n\nExplicit canvas options: ${JSON.stringify(canvas)}`,
      cache,
      maxTokens: max_tokens as number | undefined ?? 32768,
      thinkingLevel: thinkingLevel as AIRequest['thinkingLevel'],
      images: imageList,
      search,
    },
  };
}

const allowedNodes = new Set([
  'LetStatement', 'FunctionStatement', 'ExpressionStatement', 'BlockStatement', 'IfStatement', 'WhileStatement',
  'ForStatement', 'ReturnStatement', 'BreakStatement', 'ContinueStatement', 'TryStatement',
  'Literal', 'Identifier', 'BinaryOp', 'UnaryOp', 'LogicalOp', 'Assignment', 'CallExpression', 'MemberExpression',
  'IndexExpression', 'ArrayLiteral', 'ObjectLiteral', 'ConditionalExpression', 'AwaitExpression',
]);

function invalid(message: string, line?: number): never {
  throw new Error(`drawing() generated invalid Sesi${line ? ` at line ${line}` : ''}: ${message}`);
}

export function drawingSource(output: string): string {
  const trimmed = output.trim();
  const fence = /^```(?:sesi)?[ \t]*\r?\n([\s\S]*?)\r?\n```[ \t]*$/i.exec(trimmed);
  return (fence?.[1] ?? trimmed).trim();
}

export function validateDrawing(output: string, canvas: CanvasOptions, libraries: Libraries): string {
  const source = drawingSource(output);
  if (!source) invalid('the model returned empty source.');

  let tokens;
  try {
    tokens = new Lexer(source).scanTokens();
  } catch (error) {
    invalid((error as Error).message);
  }
  const parser = new Parser(tokens, false);
  const program = parser.parse();
  if (parser.errors.length) {
    const breakIndex = tokens.findIndex((token, index) => token.type === 'NEWLINE'
      && index > 0 && expressionOperators.has(tokens[index - 1].type));
    if (breakIndex !== -1) {
      const operator = tokens[breakIndex - 1];
      invalid(`a line break after '${operator.lexeme}' cannot continue an expression. Keep the operands on the same line or use separate complete assignment statements.`, operator.line);
    }
    invalid(parser.errors[0]);
  }

  const imports = new Set<string>();
  for (const statement of program.statements.slice(0, moduleNames.size)) {
    if (statement.type !== 'AllowStatement' || typeof statement.binding !== 'string'
      || statement.source !== moduleNames.get(statement.binding) || imports.has(statement.binding)) {
      invalid('begin with the std/draw import as Draw and the std/math import as Math.', statement.line);
    }
    imports.add(statement.binding);
  }
  if (imports.size !== moduleNames.size) invalid('both std/draw and std/math imports are required.');

  const namespaces = new Set(libraries.keys());
  let bodyStart = moduleNames.size;
  while (program.statements[bodyStart]?.type === 'AllowStatement') {
    const statement = program.statements[bodyStart];
    if (statement.type !== 'AllowStatement') break;
    const bindings = typeof statement.binding === 'string' ? [statement.binding] : statement.binding;
    for (const binding of bindings) {
      if (namespaces.has(binding)) invalid(`import cannot replace the ${binding} namespace.`, statement.line);
    }
    if (typeof statement.binding === 'string') namespaces.add(statement.binding);
    bodyStart++;
  }

  const finalStatement = program.statements[program.statements.length - 1];
  const save = finalStatement.type === 'ExpressionStatement' ? finalStatement.expression : undefined;
  if (save?.type !== 'CallExpression' || save.optional || save.callee.type !== 'MemberExpression'
    || save.callee.optional || save.callee.object.type !== 'Identifier' || save.callee.object.name !== 'Draw'
    || !saveFunctions.has(save.callee.property)) {
    invalid('end with a direct Draw.save_png(...) or Draw.save_svg(...) call.', finalStatement.line);
  }
  const format = save.callee.property === 'save_png' ? 'png' : 'svg';
  const [filename, width, height] = save.arguments.map(arg => arg.type === 'Literal' ? arg.value : undefined);
  if (filenameFormat(filename) !== format || !positiveInteger(width) || !positiveInteger(height)) {
    invalid('the final export needs a literal filename matching the format and positive integer width and height literals.', save.line);
  }
  if (save.arguments.length > (format === 'svg' ? 3 : 5)) {
    invalid('PNG may take a background color and export_layers boolean. SVG takes exactly three arguments.', save.line);
  }
  const exportOptions = { filename, width, height, format };
  for (const key of Object.keys(canvas) as Array<keyof CanvasOptions>) {
    if (canvas[key] !== undefined && canvas[key] !== exportOptions[key]) {
      invalid(`the export ${key} must match the requested ${JSON.stringify(canvas[key])}.`, save.line);
    }
  }

  const reserved = (name: unknown): name is string => typeof name === 'string' && namespaces.has(name);
  const visit = (value: unknown, inFunction = false): void => {
    if (Array.isArray(value)) {
      value.forEach(child => visit(child, inFunction));
      return;
    }
    if (typeof value !== 'object' || value === null) return;
    const node = value as Record<string, unknown>;
    const line = typeof node.line === 'number' ? node.line : undefined;
    if (line !== undefined && typeof node.type === 'string' && !allowedNodes.has(node.type)) {
      invalid(`${node.type} is outside the drawing language scope.`, line);
    }
    if (node.type === 'ReturnStatement' && !inFunction) invalid('return is only allowed inside functions.', line);
    if ((node.type !== 'Identifier' && reserved(node.name)) || reserved(node.variable) || reserved(node.catchParameter)) {
      invalid('Draw and Math must be used through their named members and cannot be rebound.', line);
    }

    if (node.type === 'Assignment') {
      const left = node.left as { type?: string; name?: string; object?: { type?: string; name?: string } };
      if (left.type === 'Identifier' && reserved(left.name)) {
        invalid('Draw and Math cannot be assigned.', line);
      }
      if (left.object?.type === 'Identifier' && reserved(left.object.name)) {
        invalid('Draw and Math members cannot be assigned.', line);
      }
    }
    if (node.type === 'MemberExpression') {
      const object = node.object as { type: string; name?: string };
      if (object.type === 'Identifier' && reserved(object.name)) {
        const member = node.property as string;
        if (libraries.has(object.name) && !libraries.get(object.name)!.has(member)) invalid(`unknown API ${object.name}.${member}.`, line);
        if (object.name === 'Draw' && saveFunctions.has(member)) invalid('only the final drawing export is allowed.', line);
        return;
      }
    }
    for (const child of Object.values(node)) visit(child, inFunction || node.type === 'FunctionStatement');
  };
  visit(program.statements.slice(bodyStart, -1));
  visit(save.arguments[3]);

  const diagnostic = runDryRunSemanticChecks(source, undefined, {
    // The parser treats `any` as a language literal rather than a callable helper.
    builtins: new Set([...drawingHelpers, 'any']),
    typeAnnotations: parser.typeAnnotationOffsets,
  })
    .find(entry => entry.severity === 'error') ?? runTypeChecks(program).find(entry => entry.severity === 'error');
  if (diagnostic) invalid(diagnostic.message, diagnostic.line);
  try {
    const compiler = new Compiler();
    compiler.compileProgram(program);
    if (compiler.errors.length) throw new Error(compiler.errors[0]);
  } catch (error) {
    invalid((error as Error).message);
  }
  return source;
}
