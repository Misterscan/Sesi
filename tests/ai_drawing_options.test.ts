import assert from 'node:assert/strict';
import { mkdtempSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { aiRuntime } from '../src/ai-runtime';
import { Compiler } from '../src/compiler';
import { Interpreter } from '../src/interpreter';
import { Lexer } from '../src/lexer';
import { Parser } from '../src/parser';
import type { AIRequest } from '../src/types';
import { VM } from '../src/vm';

const generated = `allow "std/draw" in as Draw
allow "std/math" in as Math
fn label(index: number = 1) -> string {
  let title: string = str(index)
  return title
}
Draw.raw(label())
Draw.save_png("drawing.png", 1024, 1024)`;

async function execute(source: string, engine: 'interpreter' | 'vm') {
  const parser = new Parser(new Lexer(source).scanTokens(), false);
  const program = parser.parse();
  assert.deepEqual(parser.errors, []);
  if (engine === 'interpreter') {
    const interpreter = new Interpreter();
    await interpreter.interpret(program);
    return interpreter['globalEnv'].get('source');
  }
  const compiler = new Compiler();
  const chunk = compiler.compileProgram(program);
  assert.deepEqual(compiler.errors, []);
  const vm = new VM();
  await vm.run(chunk);
  return vm.getGlobal('source');
}

async function main() {
  const originalCwd = process.cwd();
  const directory = mkdtempSync(join(tmpdir(), 'sesi-drawing-options-'));
  const first = join(directory, 'first.png');
  const second = join(directory, 'second.jpg');
  const originalCall = aiRuntime.callModel;
  const originalClient = aiRuntime['_client'];
  const originalPost = aiRuntime['postOpenAIResponses'];
  const requests: AIRequest[] = [];
  try {
    writeFileSync(first, 'first image');
    writeFileSync(second, 'second image');
    process.chdir(directory);
    aiRuntime.callModel = async request => {
      requests.push(request);
      return { text: generated, finishReason: 'STOP' };
    };

    for (const engine of ['interpreter', 'vm'] as const) {
      assert.equal(await execute('let source = drawing("gemini-4-hydrogen") {images: "first.png", search: true} {"moon"}', engine), generated);
      assert.deepEqual(requests.at(-1)?.images, [first]);
      assert.equal(requests.at(-1)?.search, true);

      assert.equal(await execute('let refs = ["first.png", "second.jpg"]\nlet source = drawing("gpt-6.2-sol") {images: refs, search: false} {"moon"}', engine), generated);
      assert.deepEqual(requests.at(-1)?.images, [first, second]);
      assert.equal(requests.at(-1)?.search, false);

      await execute('let source = drawing("gpt-6.2-sol") {images: "https://example.com/ref.png"} {"moon"}', engine);
      assert.deepEqual(requests.at(-1)?.images, ['https://example.com/ref.png']);
      assert.equal(requests.at(-1)?.search, undefined);
      await execute('let source = drawing("gpt-6.2-sol") {images: "data:image/png;base64,YQ=="} {"moon"}', engine);
      assert.deepEqual(requests.at(-1)?.images, ['data:image/png;base64,YQ==']);

      const count = requests.length;
      for (const options of ['images: 42', 'images: ""', 'images: ["first.png", 4]', 'images: null', 'search: "true"']) {
        await assert.rejects(execute(`let source = drawing("gemini-4-hydrogen") {${options}} {"moon"}`, engine), /drawing\(\) (images|search) must be/);
      }
      await assert.rejects(execute('let source = drawing("gemini-4-hydrogen") {images: "../outside.png"} {"moon"}', engine), /Security Violation/);
      assert.equal(requests.length, count);
    }

    aiRuntime.callModel = originalCall;
    aiRuntime['_client'] = { models: { generateContent: async (params: any) => {
      assert.deepEqual(params.config.tools, [{ googleSearch: {} }]);
      assert.equal(params.contents[0].parts[0].inlineData.data, Buffer.from('first image').toString('base64'));
      assert.equal(params.contents[0].parts[1].inlineData.data, Buffer.from('second image').toString('base64'));
      return { candidates: [{ finishReason: 'STOP', content: { parts: [{ text: generated }] } }] };
    } } };
    aiRuntime['postOpenAIResponses'] = async body => {
      assert.deepEqual(body.tools, [{ type: 'web_search' }]);
      assert.match(body.input[0].content[0].image_url, /^data:image\/png;base64,/);
      return { status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: generated }] }] };
    };

    for (const engine of ['interpreter', 'vm'] as const) {
      assert.equal(await execute('let source = drawing("gemini-4-hydrogen") {images: ["first.png", "second.jpg"], search: true, cache: false} {"moon"}', engine), generated);
      assert.equal(await execute('let source = drawing("gpt-6.2-sol") {images: "first.png", search: true, cache: false} {"moon"}', engine), generated);
      await assert.rejects(execute('let source = drawing("gemini-4-hydrogen") {images: "missing.png", cache: false} {"moon"}', engine), /ENOENT/);
    }
    console.log('drawing() image references and search passed in both runtimes and provider routes');
  } finally {
    aiRuntime.callModel = originalCall;
    aiRuntime['_client'] = originalClient;
    aiRuntime['postOpenAIResponses'] = originalPost;
    process.chdir(originalCwd);
    unlinkSync(first);
    unlinkSync(second);
    rmdirSync(directory);
  }
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
