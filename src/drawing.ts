import { Compiler } from './compiler';
import { runDryRunSemanticChecks } from './dry-checker';
import { drawingHelpers, drawingReference } from './drawing-reference';
import { Lexer } from './lexer';
import { Parser } from './parser';
import { runTypeChecks } from './type-checker';
import type { AIRequest, Expression, RuntimeValue, TokenType } from './types';

const optionNames = new Set(['cache', 'max_tokens', 'thinkingLevel', 'width', 'height', 'format', 'filename', 'images', 'search']);
const saveFunctions = new Set(['save_png', 'save_svg']);
const moduleNames = new Map([['Draw', 'std/draw'], ['Math', 'std/math']]);
const expressionOperators = new Set<TokenType>([
  'PLUS', 'MINUS', 'STAR', 'SLASH', 'PERCENT', 'EQUAL_EQUAL', 'BANG_EQUAL',
  'LESS', 'LESS_EQUAL', 'GREATER', 'GREATER_EQUAL', 'AMPERSAND_AMPERSAND', 'PIPE_PIPE',
]);

type DrawingFormat = 'png' | 'svg';
type Libraries = ReadonlyMap<string, ReadonlyMap<string, RuntimeValue>>;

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
} {
  if (/^local(?::|$)/i.test(model)) throw new Error('drawing() requires a hosted model.');
  if (typeof brief !== 'string' || brief.trim() === '') throw new Error('drawing() requires a nonempty brief string.');
  const options = config ?? {};
  for (const key of Object.keys(options)) {
    if (!optionNames.has(key)) throw new Error(`drawing() does not support the option "${key}".`);
  }
  const { cache, max_tokens, thinkingLevel, width, height, format, filename, images, search } = options;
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
    request: {
      model,
      prompt: brief,
      systemPrompt: `${drawingReference(libraries.get('Draw')!, libraries.get('Math')!)}\n\nExplicit canvas options: ${JSON.stringify(canvas)}`
        + (imageList?.some(isLocalPng) ? `\nLocal PNG assets available to Draw.load_image: ${JSON.stringify(imageList.filter(isLocalPng))}` : ''),
      cache,
      maxTokens: max_tokens as number | undefined ?? 32768,
      thinkingLevel: thinkingLevel as AIRequest['thinkingLevel'],
      images: imageList,
      search,
    },
  };
}

function isLocalPng(value: string): boolean {
  return !/^(?:https?:\/\/|data:)/i.test(value.trim()) && filenameFormat(value.trim()) === 'png';
}

function literal(expression?: Expression): RuntimeValue | undefined {
  return expression?.type === 'Literal' ? expression.value : undefined;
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

export function validateDrawing(output: string, canvas: CanvasOptions, libraries: Libraries): string {
  const trimmed = output.trim();
  const fence = /^```(?:sesi)?[ \t]*\r?\n([\s\S]*?)\r?\n```[ \t]*$/i.exec(trimmed);
  const source = (fence?.[1] ?? trimmed).trim();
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
    || save.callee.optional || save.callee.object.type !== 'Identifier'
    || !saveFunctions.has(save.callee.property)) {
    invalid('end with a direct top-level save_png(...) or save_svg(...) call on Draw or a canvas.', finalStatement.line);
  }
  const format = save.callee.property === 'save_png' ? 'png' : 'svg';
  const target = save.callee.object.name;
  const filename = literal(save.arguments[0]);
  const body = program.statements.slice(bodyStart, -1);
  let width = literal(save.arguments[1]);
  let height = literal(save.arguments[2]);
  const canvasBinding = target === 'Draw' ? undefined : body.find(statement => statement.type === 'LetStatement' && statement.name === target);
  if (target !== 'Draw') {
    const constructor = canvasBinding?.type === 'LetStatement' ? canvasBinding.value : undefined;
    if (constructor?.type !== 'CallExpression' || constructor.optional
      || constructor.callee.type !== 'MemberExpression' || constructor.callee.optional
      || constructor.callee.object.type !== 'Identifier' || constructor.callee.object.name !== 'Draw'
      || constructor.callee.property !== 'canvas' || constructor.arguments.length > 3) {
      invalid('initialize the exported canvas in a top-level let with Draw.canvas(width, height, options?).', save.line);
    }
    if (save.arguments.length !== 1) invalid('a canvas export takes exactly one filename.', save.line);
    width = literal(constructor.arguments[0]);
    height = literal(constructor.arguments[1]);
  }
  if (filenameFormat(filename) !== format || !positiveInteger(width) || !positiveInteger(height)) {
    invalid('the final export needs a literal filename matching the format and positive integer width and height literals.', save.line);
  }
  if (save.arguments.length > (format === 'svg' ? 3 : 4)) {
    invalid('PNG may take one extra background color. SVG takes exactly three arguments.', save.line);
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
    const bindingNames = [
      ...((node.type === 'LetStatement' || node.type === 'FunctionStatement') ? [node.name] : []),
      node.variable, node.catchParameter,
      ...(node.type === 'FunctionStatement' ? (node.parameters as Array<{ name: string }>).map(param => param.name) : []),
    ];
    if (bindingNames.some(reserved)) {
      invalid('drawing module namespaces must be used through their named members and cannot be rebound.', line);
    }
    if (canvasBinding && value !== canvasBinding && bindingNames.includes(target)) {
      invalid('the exported canvas binding cannot be redeclared or shadowed.', line);
    }

    if (node.type === 'Assignment') {
      const left = node.left as { type?: string; name?: string; object?: { type?: string; name?: string } };
      if ((left.type === 'Identifier' && reserved(left.name)) || (left.object?.type === 'Identifier' && reserved(left.object.name))) {
        invalid('drawing module members cannot be assigned.', line);
      }
      if (canvasBinding && left.type === 'Identifier' && left.name === target) {
        invalid('the exported canvas binding cannot be reassigned.', line);
      }
    }
    if ((node.type === 'MemberExpression' && saveFunctions.has(node.property as string))
      || (node.type === 'IndexExpression' && saveFunctions.has(literal(node.index as Expression) as string))) {
      invalid('only the final drawing export is allowed.', line);
    }
    if (node.type === 'MemberExpression') {
      const object = node.object as { type: string; name?: string };
      if (object.type === 'Identifier' && object.name !== undefined && libraries.has(object.name)) {
        const member = node.property as string;
        if (!libraries.get(object.name)!.has(member)) invalid(`unknown API ${object.name}.${member}.`, line);
        return;
      }
    }
    for (const child of Object.values(node)) visit(child, inFunction || node.type === 'FunctionStatement');
  };
  visit(body);
  visit(save.arguments[3]);

  const diagnostic = runDryRunSemanticChecks(source, undefined, {
    builtins: drawingHelpers,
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
