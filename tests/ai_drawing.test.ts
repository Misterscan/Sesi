import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { aiRuntime } from '../src/ai-runtime';
import { Compiler } from '../src/compiler';
import { runDryRunSemanticChecks } from '../src/dry-checker';
import { Interpreter } from '../src/interpreter';
import { SesiJavaScriptEmitter } from '../src/js-emitter';
import { Lexer } from '../src/lexer';
import { Parser } from '../src/parser';
import type { AIRequest } from '../src/types';
import { VM } from '../src/vm';
import { spawnSync } from 'node:child_process';
import { drawingReference } from '../src/drawing-reference';
import { estimateTokenCost } from '../src/token-pricing';

const imports = 'allow "std/draw" in as Draw\nallow "std/math" in as Math\n';
const png = `${imports}let shade = Draw.rgb(Math.round(240.4), 80, 30)
Draw.pixel_circle(4, 4, 2, shade)
Draw.save_png("drawing.png", 1024, 1024, "#14243b")`;
const svg = `${imports}let center = Math.lerp(0, 32, 0.5)
Draw.rect(0, 0, 32, 20, "#14243b")
Draw.raw("<title>Moon</title>")
Draw.circle(center, 10, 5, "#f1cd87")
Draw.save_svg("scene.svg", 32, 20)`;

const defaultCall = 'let source = drawing("gemini-helium") {"Draw the moon."}';
const aliasCall = `
set_alias("sketch", "gemini-helium")
let model_name = "sketch"
let source = drawing(model_name) {width: 32, height: 20, cache: false, filename: "scene.svg", max_tokens: 500, thinkingLevel: "medium"} {"Draw the moon in a 400 px PNG."}
let usage = model_usage()
`;

function parse(source: string) {
  const parser = new Parser(new Lexer(source).scanTokens(), false);
  const program = parser.parse();
  assert.deepEqual(parser.errors, []);
  assert.deepEqual(runDryRunSemanticChecks(source, undefined, { drawingCalls: parser.drawingCallOffsets })
    .filter(diagnostic => diagnostic.severity === 'error'), []);
  return program;
}

async function execute(source: string, engine: 'interpreter' | 'vm', allowLocalFs = false) {
  // Invalid drawing options and generated source are runtime errors, so the input program must still parse.
  const program = parse(source);
  if (engine === 'interpreter') {
    const interpreter = new Interpreter(undefined, { safeMode: false, allowLocalFs });
    await interpreter.interpret(program);
    return (name: string) => interpreter['globalEnv'].get(name);
  }
  const compiler = new Compiler();
  const vm = new VM(undefined, { safeMode: false, allowLocalFs });
  await vm.run(compiler.compileProgram(program));
  assert.deepEqual(compiler.errors, []);
  return (name: string) => vm.getGlobal(name);
}

async function main() {
  const root = join(__dirname, '..');
  const moduleLoader = require('node:module');
  const previousLoad = moduleLoader._load;
  let editor: any;
  try {
    moduleLoader._load = function (name: string, ...args: unknown[]) {
      return name === 'vscode' ? {} : previousLoad.call(this, name, ...args);
    };
    editor = require('../editors/vscode/extension.js')._test;
  } finally {
    moduleLoader._load = previousLoad;
  }
  const editorSource = readFileSync(join(root, 'editors/vscode/extension.js'), 'utf8');
  const docsBlock = editorSource.match(/const docs = ({[\s\S]*?});\s*const hoverProviderDocsBoundary/);
  assert.ok(docsBlock, 'Editor metadata must also be readable by Studio');
  const editorDocs = new Function(`return (${docsBlock[1]})`)();
  assert.equal(editorDocs.drawing.signature, 'drawing(modelName) {options} {brief} -> string');
  parse(editorDocs.drawing.example);
  const refsProgram = parse(readFileSync(join(root, 'lib/refs.sesi'), 'utf8'));
  const builtinExport = refsProgram.statements.find(statement => statement.type === 'ExportStatement'
    && statement.statement.type === 'LetStatement' && statement.statement.name === 'BUILTINS');
  assert.ok(builtinExport?.type === 'ExportStatement' && builtinExport.statement.type === 'LetStatement'
    && builtinExport.statement.value?.type === 'ObjectLiteral');
  const drawingEntry = builtinExport.statement.value.properties.find(property => property.key === 'drawing');
  assert.ok(drawingEntry?.value.type === 'ObjectLiteral');
  const signature = drawingEntry.value.properties.find(property => property.key === 'signature');
  assert.ok(signature?.value.type === 'Literal');
  assert.equal(signature.value.value, editorDocs.drawing.signature);
  const grammar = JSON.parse(readFileSync(join(root, 'editors/vscode/syntaxes/sesi.tmLanguage.json'), 'utf8'));
  const highlight = grammar.repository.builtins.patterns.find((rule: any) => rule.name === 'support.function.builtin.reasoning.sesi');
  assert.ok(new RegExp(highlight.match).test('drawing("sketch")'));
  const toolingSource = `fn sketch(brief) {
  let source = drawing("gemini-helium") {width: 320, cache: false} {brief}
  return source
}
show sketch("A forest")`;
  const toolingTokens = editor.tokenize(toolingSource);
  const toolingBindings = editor.findDeclarationsAndReferences(toolingTokens);
  const editorIssues = editor.analyzeScope(toolingTokens, toolingBindings.decls, toolingBindings.refs);
  assert.equal(editorIssues.length, 0, JSON.stringify(editorIssues));
  const lintDirectory = mkdtempSync(join(tmpdir(), 'sesi-drawing-lint-'));
  const lintFile = join(lintDirectory, 'drawing.sesi');
  try {
    for (const [source, hasError] of [[toolingSource, false], [defaultCall.replace('{"Draw the moon."}', '{"Draw the moon."\n}'), true]] as const) {
      writeFileSync(lintFile, source);
      const lint = spawnSync(process.execPath, ['bin/sesi.js', '-l', 'bin/lint.sesi', lintFile], {
        cwd: root, encoding: 'utf8', timeout: 30000,
      });
      assert.equal(lint.status, 0, lint.stderr);
      assert.equal(lint.stdout.includes('[ERROR]'), hasError, lint.stdout);
    }
  } finally {
    unlinkSync(lintFile);
    rmdirSync(lintDirectory);
  }
  const referenceInterpreter = new Interpreter();
  const drawLibrary = referenceInterpreter.loadStdModule('std/draw')!;
  const mathLibrary = referenceInterpreter.loadStdModule('std/math')!;
  const reference = drawingReference(drawLibrary, mathLibrary);
  assert.ok(reference.includes('NOT presentation frames with metadata. THIS EXTENDS TO WEB DESIGN.'));
  assert.ok(reference.includes('FOCUS ON GENERATING ACTUAL IMAGE CONTENT.'));
  const rasterSceneInstruction = 'For raster pixel scenes, construct the artwork with Draw.pixel and the raster drawing primitives.';
  assert.ok(reference.includes(rasterSceneInstruction));
  for (const file of ['VARIABLES.md', 'FUNCTIONS.md', 'SVG-AND-PIXELS.md']) {
    const documentation = readFileSync(join(__dirname, '..', 'getting-started', file), 'utf8');
    assert.ok(reference.includes(documentation), `${file} must be passed in full`);
    for (const snippet of documentation.matchAll(/```sesi\s*\n([\s\S]*?)\n```/g)) {
      const parser = new Parser(new Lexer(snippet[1]).scanTokens(), false);
      parser.parse();
      assert.deepEqual(parser.errors, [], 'Reference examples must parse');
    }
  }
  assert.ok(reference.includes('Math.atan2(y, x)'));
  assert.ok(!reference.includes('Math.atan2(x, y)'));
  assert.ok(reference.includes('Sesi has no ternary operator'));
  assert.ok(reference.includes('without intervening newlines or comments'));
  assert.ok(reference.includes('This includes string concatenation with +'));
  assert.ok(reference.includes('Parentheses and function calls do not enable expression continuation'));
  assert.ok(reference.includes('Inline anonymous fn(...) { ... } expressions are invalid'));
  const formattingExample = reference.match(/let fragment = "<defs>"\n[\s\S]*?Draw\.raw\(fragment\)/)?.[0];
  assert.ok(formattingExample);
  parse(imports + formattingExample);
  assert.ok(reference.includes('Give loops terminating conditions'));
  for (const call of ['model', 'drawing']) {
    for (const blocks of ['{\nwidth: 32\n} {"moon"}', '{"moon"\n}', '{width: 32,} {"moon"}']) {
      const parser = new Parser(new Lexer(`let source = ${call}("gemini-helium") ${blocks}`).scanTokens(), false);
      parser.parse();
      assert.ok(parser.errors.length > 0, `${call} should reject unsupported block formatting`);
    }
  }
  const workingDirectory = process.cwd();
  const tempDirectory = realpathSync(mkdtempSync(join(tmpdir(), 'sesi-drawing-')));
  const previousCallModel = aiRuntime.callModel;
  const requests: AIRequest[] = [];
  let responseText = '';
  let finishReason = 'STOP';
  const responses: Array<{ text: string; finishReason?: string } | Error> = [];
  aiRuntime.callModel = async request => {
    requests.push(request);
    const response = responses.shift();
    if (response instanceof Error) throw response;
    return { text: response?.text ?? responseText,
      finishReason: response?.finishReason ?? finishReason, usage: { inputTokens: 20, outputTokens: 30 } };
  };

  try {
    process.chdir(tempDirectory);
    for (const engine of ['interpreter', 'vm'] as const) {
      const broken = png.replace('let shade', 'let =');
      let beforeRepair = requests.length;
      responses.push({ text: broken }, { text: broken }, { text: png });
      const repaired = await execute(`${defaultCall}\nlet usage = model_usage()`, engine);
      assert.equal(repaired('source'), png);
      assert.equal((repaired('usage') as { total_tokens: number }).total_tokens, 150);
      assert.equal(requests.length, beforeRepair + 3);
      const repairRequest = requests.at(-1)!;
      assert.equal(repairRequest.cache, false);
      assert.equal(repairRequest.systemPrompt, requests[beforeRepair].systemPrompt);
      assert.ok(requests[beforeRepair].systemPrompt?.includes(rasterSceneInstruction));
      assert.ok(repairRequest.systemPrompt?.includes(rasterSceneInstruction));
      assert.ok(repairRequest.prompt.includes(broken));
      assert.ok(repairRequest.prompt.includes('Expected variable name'));
      assert.equal(requests[beforeRepair].model, 'gemini-helium');
      assert.equal(repairRequest.model, 'gemini-3.5-flash-lite');

      for (const [generator, repair] of [
        ['gpt-6.2-sol', 'gpt-6-luna'],
        ['claude-opus-5-5', 'claude-haiku-5-5'],
        ['models/gemini-helium', 'gemini-3.5-flash-lite'],
      ]) {
        beforeRepair = requests.length;
        responses.push({ text: broken }, { text: broken }, { text: png });
        const get = await execute(`set_alias("artist", "${generator}")\nlet source = drawing("artist") {cache: true, max_tokens: 40000, thinkingLevel: "high", images: ["data:image/png;base64,AA=="]} {"moon"}\nlet usage = model_usage()`, engine);
        assert.equal(get('source'), png);
        assert.equal(requests[beforeRepair].model, generator);
        for (const attempt of requests.slice(beforeRepair + 1)) {
          assert.equal(attempt.model, repair);
          assert.equal(attempt.maxTokens, 40000);
          assert.equal(attempt.thinkingLevel, 'high');
          assert.deepEqual(attempt.images, ['data:image/png;base64,AA==']);
          assert.equal(attempt.systemPrompt, requests[beforeRepair].systemPrompt);
        }
        const usage = get('usage') as any;
        assert.equal(usage.total_tokens, 150);
        assert.deepEqual(usage.attempts.map((entry: any) => entry.model), [generator.replace(/^models\//, ''), repair, repair]);
        const expectedCost = estimateTokenCost(generator, 20, 30)!.totalCostUsd + 2 * estimateTokenCost(repair, 20, 30)!.totalCostUsd;
        assert.ok(Math.abs(usage.total_cost_usd - expectedCost) < 1e-12, 'Each model must use its own token rates');
      }

      beforeRepair = requests.length;
      responses.push({ text: broken }, { text: png });
      assert.equal((await execute('let source = drawing("gemini-helium") {retries: 1} {"moon"}', engine))('source'), png);
      assert.equal(requests.length, beforeRepair + 2);

      responseText = broken;
      for (const retries of [0, 1]) {
        beforeRepair = requests.length;
        const caught = (await execute(`let failure = null\ntry { let source = drawing("gemini-helium") {retries: ${retries}} {"moon"} } catch (e) { failure = e }`, engine))('failure') as any;
        assert.equal(caught.type, 'DrawingError');
        assert.equal(caught.data.source, broken);
        assert.equal(caught.data.attempts, retries + 1);
        assert.equal(caught.data.diagnostics.length, retries + 1);
        assert.equal(requests.length, beforeRepair + retries + 1);
      }
      beforeRepair = requests.length;
      finishReason = 'MAX_TOKENS';
      assert.equal((await execute('let source = drawing("gemini-helium") {validate: false} {"moon"}', engine))('source'), broken);
      assert.equal(requests.length, beforeRepair + 1);
      finishReason = 'STOP';

      responses.push({ text: broken }, new Error('provider unavailable'));
      const failedRepair = (await execute('let failure = null\ntry { let source = drawing("gemini-helium") {"moon"} } catch (e) { failure = e }', engine))('failure') as any;
      assert.equal(failedRepair.data.source, broken);
      assert.match(failedRepair.message, /provider unavailable/);
      assert.equal(responses.length, 0);
      assert.deepEqual(readdirSync(tempDirectory), []);

      responseText = png;
      const warningOnly = png.replace('let shade', 'fn sample_color() { let unused_shade = 123; return 1 }\nlet shade');
      assert.ok(runDryRunSemanticChecks(warningOnly).some(diagnostic => diagnostic.severity === 'warning'));
      responseText = warningOnly;
      const beforeWarning = requests.length;
      assert.equal((await execute(defaultCall, engine))('source'), warningOnly);
      assert.equal(requests.length, beforeWarning + 1, 'Warnings must not throw or trigger repair requests');
      responseText = png;
      for (const reason of ['STOP', 'COMPLETED', 'completed']) {
        finishReason = reason;
        assert.equal((await execute(defaultCall, engine))('source'), png);
      }
      for (const reason of ['MAX_TOKENS', 'INCOMPLETE', 'FAILED', 'TOOL_CALL']) {
        finishReason = reason;
        await assert.rejects(execute(defaultCall, engine), /generation did not complete/);
      }
      finishReason = 'STOP';
      for (const newline of ['\n', '\r\n']) {
        responseText = `${imports}Draw.raw("<defs>" +${newline}  "</defs>")\nDraw.save_svg("drawing.svg", 1024, 1024)`;
        const before = requests.length;
        await assert.rejects(execute(defaultCall, engine), /at line 3: a line break after '\+' cannot continue an expression/);
        assert.equal(requests.length, before + 3, 'Invalid output gets two repair attempts by default');
        assert.deepEqual(readdirSync(tempDirectory), [], 'Invalid returned text must not be saved or executed');
      }
      responseText = `${imports}${formattingExample}\nDraw.save_svg("drawing.svg", 1024, 1024)`;
      assert.equal((await execute(defaultCall, engine))('source'), responseText);
      responseText = `${imports}Draw.raw(\n  "<defs>" + "</defs>"\n)\nDraw.save_svg("drawing.svg", 1024, 1024)`;
      assert.equal((await execute(defaultCall, engine))('source'), responseText, 'Multiline argument lists still accept complete expressions');
      responseText = png;
      assert.equal((await execute(defaultCall, engine))('source'), png);
      assert.equal(requests[requests.length - 1].maxTokens, 32768);
      assert.equal(requests[requests.length - 1].responseSchema, undefined);
      assert.deepEqual(readdirSync(tempDirectory), []);

      responseText = `\`\`\`sesi\n${svg}\n\`\`\``;
      const get = await execute(aliasCall, engine);
      assert.equal(get('source'), svg);
      assert.equal((get('usage') as { total_tokens: number }).total_tokens, 50);
      assert.deepEqual(readdirSync(tempDirectory), []);
      const { model, prompt, cache, maxTokens, thinkingLevel, systemPrompt } = requests[requests.length - 1];
      assert.equal(model, 'gemini-helium');
      assert.equal(prompt, 'Draw the moon in a 400 px PNG.');
      assert.equal(cache, false);
      assert.equal(maxTokens, 500);
      assert.equal(thinkingLevel, 'medium');
      assert.ok(systemPrompt?.includes('"format":"svg","filename":"scene.svg"'));
      const interpreter = new Interpreter();
      for (const [namespace, moduleName] of [['Draw', 'std/draw'], ['Math', 'std/math']]) {
        for (const name of interpreter.loadStdModule(moduleName)!.keys()) {
          assert.ok(systemPrompt?.includes(`- ${namespace}.${name}(`) || systemPrompt?.includes(`- ${namespace}.${name} =`), `${namespace}.${name} is missing from the reference`);
        }
      }

      // `any` is a valid dynamic initializer, including inside generated drawings.
      responseText = png.replace('let shade = Draw.rgb(Math.round(240.4), 80, 30)', 'let shade = any\nshade = Draw.rgb(Math.round(240.4), 80, 30)');
      assert.equal((await execute(defaultCall, engine))('source'), responseText);

      responseText = png.replace('"#14243b")', '"#14243b", true)');
      assert.equal((await execute(defaultCall, engine))('source'), responseText);

      for (const [badSource, expectedError] of [
        [png.replace('allow "std/math" in as Math\n', ''), /std\/math/],
        [png.replace('allow "std/draw" in as Draw\n', ''), /std\/draw/],
        [png.replace('let shade', 'let ='), /Expected variable name/],
        [png.replace('let shade', 'let from = 1\nlet shade'), /Expected variable name/],
        [png.replace('Math.round(240.4)', 'true ? 240 : 80'), /Unexpected token: \?/],
        [png.replace('Draw.pixel_circle', 'Draw.unknown'), /unknown API Draw.unknown/],
        [png.replace('Math.round', 'Math.unknown'), /unknown API Math.unknown/],
        [png.replace('let shade', 'write_file("outside.txt", "text")\nlet shade'), /Undefined symbol.*write_file/],
        [png.replace('let shade', 'let path = $HOME\nlet shade'), /EnvLookupExpression/],
        [png.replace('let shade', 'Draw.save_png("extra.png", 8, 8)\nlet shade'), /only the final drawing export/],
        [png.replace('drawing.png', 'drawing.svg'), /literal filename/],
      ] as const) {
        responseText = badSource;
        await assert.rejects(execute(defaultCall, engine), expectedError);
      }
      responseText = png;
      await assert.rejects(execute(aliasCall, engine), /export (width|height|format|filename) must match/);
      const requestCount = requests.length;
      await assert.rejects(execute('let out = drawing("local") {"moon"}', engine), /hosted model/);
      await assert.rejects(execute('let out = drawing("gemini-helium") {width: 0} {"moon"}', engine), /positive integer/);
      await assert.rejects(execute('let out = drawing("gemini-helium") {retries: -1} {"moon"}', engine), /nonnegative integer/);
      await assert.rejects(execute('let out = drawing("gemini-helium") {retries: 0.5} {"moon"}', engine), /nonnegative integer/);
      await assert.rejects(execute('let out = drawing("gemini-helium") {validate: "false"} {"moon"}', engine), /validate must be a boolean/);
      await assert.rejects(execute('let out = drawing("gemini-helium") {filename: "path/moon.jpg"} {"moon"}', engine), /extension/);
      await assert.rejects(execute('let out = drawing("gemini-helium") {filename: "path/moon.svg", format: "png"} {"moon"}', engine), /extension/);
      assert.equal(requests.length, requestCount);
      assert.deepEqual(readdirSync(tempDirectory), []);

      mkdirSync('output');
      try {
        for (const [original, filename, configured] of [
          [png, 'output/nested.png', true],
          [svg, join(tempDirectory, 'output', 'absolute.svg'), true],
          [png, 'output/from-brief.png', false],
        ] as const) {
          const source = original.replace(/"drawing\.png"|"scene\.svg"/, JSON.stringify(filename));
          responseText = source;
          const options = configured ? `{filename: ${JSON.stringify(filename)}} ` : '';
          const generated = (await execute(`let source = drawing("gemini-helium") ${options}{"moon"}`, engine))('source');
          assert.equal(generated, source);
          if (configured) assert.ok(requests[requests.length - 1].systemPrompt?.includes(JSON.stringify(filename)));
          await execute(source, engine);
          const output = readFileSync(filename);
          if (filename.endsWith('.png')) assert.equal(output.toString('hex', 0, 8), '89504e470d0a1a0a');
          else assert.match(output.toString('utf8'), /<svg/);
          unlinkSync(filename);
        }
        responseText = png.replace('"drawing.png"', '"../outside.png"');
        assert.equal((await execute('let source = drawing("gemini-helium") {filename: "../outside.png"} {"moon"}', engine))('source'), responseText);
        await assert.rejects(execute(responseText, engine), /Security Violation/);
        const externalDirectory = mkdtempSync(join(tmpdir(), 'sesi-drawing-external-'));
        const externalFile = join(externalDirectory, 'external.png');
        try {
          responseText = png.replace('"drawing.png"', JSON.stringify(externalFile));
          assert.equal((await execute(`let source = drawing("gemini-helium") {filename: ${JSON.stringify(externalFile)}} {"moon"}`, engine))('source'), responseText);
          await assert.rejects(execute(responseText, engine), /Security Violation/);
          await execute(responseText, engine, true);
          assert.equal(readFileSync(externalFile).toString('hex', 0, 8), '89504e470d0a1a0a');
          unlinkSync(externalFile);
        } finally {
          rmdirSync(externalDirectory);
        }
      } finally {
        rmdirSync('output');
      }

      await execute(png, engine);
      await execute(svg, engine);
      assert.deepEqual(readdirSync(tempDirectory).sort(), ['drawing.png', 'scene.svg']);
      const renderedPng = readFileSync('drawing.png');
      assert.equal(renderedPng.readUInt32BE(16), 1024);
      assert.equal(renderedPng.readUInt32BE(20), 1024);
      assert.match(readFileSync('scene.svg', 'utf8'), /<svg width="32" height="20"/);
      unlinkSync('drawing.png');
      unlinkSync('scene.svg');

      responseText = 'original model path';
      const existing = await execute(`
fn drawing(x) { return x + 1 }
let result = drawing(3)
let branch = false
if drawing(3) { branch = true }
let ordinary_model = model("gemini-helium") {"hello"}
`, engine);
      assert.equal(existing('result'), 4);
      assert.equal(existing('branch'), true);
      assert.equal(existing('ordinary_model'), responseText);
    }

    assert.throws(() => new SesiJavaScriptEmitter('example.sesi', {}).emit(parse(defaultCall)), /only supported by the Node Sesi runtimes/);
    // Exercise provider response parsing through AIRuntime, rather than replacing callModel.
    const previousGeminiClient = aiRuntime['_client'];
    const previousOpenAIPost = aiRuntime['postOpenAIResponses'];
    aiRuntime.callModel = previousCallModel;
    let providerStatus = 'completed';
    aiRuntime['postOpenAIResponses'] = async body => {
      assert.ok(['gpt-6.2-sol', 'gpt-6-luna'].includes(body.model));
      assert.equal(body.text, undefined);
      return {
        status: providerStatus,
        output: [{ type: 'message', content: [{ type: 'output_text', text: png }] }],
        usage: { input_tokens: 20, output_tokens: 30 },
      };
    };
    aiRuntime['_client'] = { models: { generateContent: async (params: any) => {
      assert.equal(params.model, 'models/gemini-helium');
      assert.equal(params.config.responseMimeType, undefined);
      assert.equal(params.config.responseJsonSchema, undefined);
      return {
        candidates: [{ finishReason: 'STOP', content: { parts: [{ text: png }] } }],
        usageMetadata: { promptTokenCount: 20, candidatesTokenCount: 30 },
      };
    } } };
    try {
      for (const engine of ['interpreter', 'vm'] as const) {
        for (const model of ['gpt-6.2-sol', 'gemini-helium']) {
          const get = await execute(`let source = drawing("${model}") {cache: false} {"Draw the moon."}`, engine);
          assert.equal(get('source'), png);
          assert.deepEqual(readdirSync(tempDirectory), []);
        }
        providerStatus = 'incomplete';
        await assert.rejects(execute('let source = drawing("gpt-6.2-sol") {cache: false} {"Draw the moon."}', engine), /INCOMPLETE/);
        providerStatus = 'completed';
      }
    } finally {
      aiRuntime['_client'] = previousGeminiClient;
      aiRuntime['postOpenAIResponses'] = previousOpenAIPost;
    }
    console.log('✓ drawing() generation, validation, and rendering in both Node runtimes');
  } finally {
    aiRuntime.callModel = previousCallModel;
    process.chdir(workingDirectory);
    for (const file of readdirSync(tempDirectory)) unlinkSync(join(tempDirectory, file));
    rmdirSync(tempDirectory);
  }
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
