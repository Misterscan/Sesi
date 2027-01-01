import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AIRuntime } from '../src/ai-runtime';
import { createClaudeProvider } from '../src/claude-provider';
import { Compiler } from '../src/compiler';
import { Interpreter } from '../src/interpreter';
import { Lexer } from '../src/lexer';
import { Parser } from '../src/parser';
import { VM } from '../src/vm';
import { browserJsRuntime } from '../src/browser-js-runtime';
import { compileSesiForBrowser } from '../src/browser-compiler';
import { estimateTokenCost, resolveTokenRates } from '../src/token-pricing';

const message = (text = 'Hello Claude', stop = 'end_turn') => ({ type: 'message', stop_reason: stop,
  content: [{ type: 'thinking', thinking: 'hidden' }, { type: 'text', text }],
  usage: { input_tokens: 20, output_tokens: 12, output_tokens_details: { thinking_tokens: 7 } } });

async function execute(source: string, engine: 'interpreter' | 'vm', directory: string) {
  const parser = new Parser(new Lexer(source).scanTokens(), false);
  const program = parser.parse();
  assert.deepEqual(parser.errors, []);
  if (engine === 'interpreter') {
    const runtime = new Interpreter(directory);
    await runtime.interpret(program);
    return (name: string) => runtime['globalEnv'].get(name);
  }
  const compiler = new Compiler();
  const vm = new VM(directory);
  await vm.run(compiler.compileProgram(program));
  assert.deepEqual(compiler.errors, []);
  return (name: string) => vm.getGlobal(name);
}

function events(values: any[], separator = '\r\n') {
  const data = Buffer.from(values.map(value => `event: ${value.type}${separator}data: ${JSON.stringify(value)}${separator}${separator}`).join(''));
  // Split both UTF-8 characters and SSE separators across network reads.
  let offset = 0;
  return new Response(new ReadableStream({ pull(controller) {
    if (offset >= data.length) controller.close();
    else { controller.enqueue(data.subarray(offset, offset + 3)); offset += 3; }
  } }), { headers: { 'Content-Type': 'text/event-stream' } });
}

async function main() {
  const originalFetch = globalThis.fetch;
  const originalKey = process.env.ANTHROPIC_API_KEY;
  const browserKey = (globalThis as any).ANTHROPIC_API_KEY;
  const directory = mkdtempSync(join(tmpdir(), 'sesi-claude-'));
  const requests: Array<{ url: string; body: any; headers: any }> = [];
  let reply = () => new Response(JSON.stringify(message()), { headers: { 'Content-Type': 'application/json' } });
  process.env.ANTHROPIC_API_KEY = 'test-claude-key';
  (globalThis as any).ANTHROPIC_API_KEY = 'test-claude-key';
  globalThis.fetch = async (url: any, init: any) => {
    assert.match(String(url), /^https:\/\/api\.anthropic\.com\/v1\/messages/);
    requests.push({ url: String(url), body: JSON.parse(init.body), headers: init.headers });
    return reply();
  };
  const last = () => requests[requests.length - 1];
  const provider = createClaudeProvider();
  const rt = new AIRuntime();
  try {
    const response = await rt.callModel({ model: 'claude-sonnet-5-5', prompt: 'Hello', systemPrompt: '  Exact system instructions.  ',
      thinkingLevel: 'HIGH', temperature: 0.4, maxTokens: 8192, topK: 4, topP: 0.8, cache: false,
      tools: [{ type: 'function', function: { name: 'weather', parameters: { type: 'object', properties: { city: { type: 'string' } } } } }], search: true });
    assert.equal(response.text, 'Hello Claude');
    assert.equal(response.finishReason, 'STOP');
    assert.deepEqual({ ...response.usage }, { inputTokens: 20, outputTokens: 5, thinkingTokens: 7 });
    assert.equal(last().body.system, '  Exact system instructions.  ');
    assert.deepEqual(last().body.output_config, { effort: 'high' });
    assert.deepEqual(last().body.thinking, { type: 'adaptive' });
    assert.equal(last().body.max_tokens, 8192);
    assert.equal(last().body.temperature, 0.4);
    assert.equal(last().body.top_k, 4);
    assert.equal(last().body.top_p, 0.8);
    assert.equal(last().body.tools[0].input_schema.properties.city.type, 'string');
    assert.deepEqual(last().body.tools[1], { type: 'web_search_20250305', name: 'web_search' });
    assert.equal(last().headers.Authorization, 'Bearer test-claude-key');
    assert.equal(last().headers['anthropic-version'], '2026-10-21');
    assert.equal(last().headers['anthropic-dangerous-direct-browser-access'], undefined);
    const schema = { type: 'object', properties: { name: { type: 'string' } }, required: ['name'], additionalProperties: false };
    const body = provider.buildRequest({ model: 'claude-opus-5-5', prompt: 'JSON', thinkingLevel: 'max', responseSchema: schema });
    assert.deepEqual(body.output_config, { effort: 'max', format: { type: 'json_schema', schema } });
    assert.equal(provider.buildRequest({ model: 'claude-sonnet-4-6', prompt: 'Hi' }).thinking, undefined);
    assert.deepEqual(provider.buildRequest({ model: 'claude-sonnet-4-6', prompt: 'Hi', thinkingLevel: { thinking: 'no' } }).thinking, { type: 'disabled' });
    assert.throws(() => provider.buildRequest({ model: 'claude-opus-5-5', prompt: 'Hi', thinkingLevel: 'minimal' }), /Claude thinkingLevel/);

    const imageFile = join(directory, 'ref.png');
    writeFileSync(imageFile, Buffer.from('image bytes'));
    await rt.callModel({ model: 'claude-opus-5-5', prompt: 'Describe', cache: false,
      images: [imageFile, 'data:image/webp;base64,YQ==', 'https://example.com/image.png'] });
    assert.equal(last().body.messages[0].content[0].source.media_type, 'image/png');
    assert.equal(last().body.messages[0].content[0].source.data, Buffer.from('image bytes').toString('base64'));
    assert.equal(last().body.messages[0].content[1].source.media_type, 'image/webp');
    assert.deepEqual(last().body.messages[0].content[2].source, { type: 'url', url: 'https://example.com/image.png' });
    unlinkSync(imageFile);

    reply = () => new Response(JSON.stringify({ input_tokens: 42 }));
    assert.equal(await rt.countTokens('claude-sonnet-5-5', 'Hello'), 42);
    assert.ok(last().url.endsWith('/count_tokens'));
    assert.equal(last().body.messages[0].content, 'Hello');
    assert.equal(await rt.countImageTokens('claude-sonnet-5-5', 'YQ==', 'image/png'), 42);
    assert.equal(last().body.messages[0].content[0].type, 'image');

    const streamEvents = [
      { type: 'message_start', message: { ...message(), content: [], stop_reason: null, usage: { input_tokens: 20, output_tokens: 0 } } },
      { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'private' } },
      { type: 'content_block_stop', index: 0 },
      { type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } },
      { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'Hello ' } },
      { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: '世界' } },
      { type: 'content_block_stop', index: 1 },
      { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 12, output_tokens_details: { thinking_tokens: 7 } } },
      { type: 'message_stop' },
    ];
    reply = () => events(streamEvents);
    const chunks: string[] = [];
    const streamed = await rt.callModel({ model: 'claude-opus-5-5', prompt: 'Hi', cache: false,
      stream: async chunk => { await Promise.resolve(); chunks.push(chunk); } });
    assert.deepEqual(chunks, ['Hello ', '世界']);
    assert.equal(streamed.text, 'Hello 世界');
    assert.equal(streamed.usage?.inputTokens, 20);
    assert.equal(streamed.usage?.outputTokens, 5);
    assert.equal(streamed.usage?.thinkingTokens, 7);
    reply = () => events([
      streamEvents[0],
      { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'tool-1', name: 'weather', input: {} } },
      { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"city":' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '"Paris"}' } },
      { type: 'content_block_stop', index: 0 },
      { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 10 } },
      { type: 'message_stop' },
    ]);
    const streamedTool = await rt.callModel({ model: 'claude-opus-5-5', prompt: 'Weather', cache: false, stream: () => {} });
    assert.equal(streamedTool.finishReason, 'TOOL_CALL');
    assert.equal(JSON.parse(streamedTool.text).args.city, 'Paris');
    reply = () => events(streamEvents.slice(0, -1));
    await assert.rejects(rt.callModel({ model: 'claude-opus-5-5', prompt: 'Hi', cache: false, stream: () => {} }), /stream ended before/);
    reply = () => events([{ type: 'error', error: { message: 'Overloaded' } }]);
    await assert.rejects(rt.callModel({ model: 'claude-opus-5-5', prompt: 'Hi', cache: false, stream: () => {} }), /Overloaded/);
    reply = () => new Response(JSON.stringify({ error: { message: 'Invalid model' } }), { status: 400 });
    await assert.rejects(rt.callModel({ model: 'claude-unknown', prompt: 'Hi', cache: false }), /400.*Invalid model/);
    const beforeMedia = requests.length;
    await assert.rejects(rt.callModel({ model: 'claude-sonnet-5-5', prompt: 'Hi', cache: false, audio: { data: 'YQ==', mimeType: 'audio/wav' } }), /audio or video/);
    await assert.rejects(rt.callModel({ model: 'claude-sonnet-5-5', prompt: 'Hi', cache: false, videos: 'https://example.com/video.mp4' }), /Video input is not supported/);
    assert.equal(requests.length, beforeMedia);
    delete process.env.ANTHROPIC_API_KEY;
    await assert.rejects(rt.callModel({ model: 'claude-sonnet-5-5', prompt: 'Hi', cache: false }), /ANTHROPIC_API_KEY/);
    process.env.ANTHROPIC_API_KEY = 'test-claude-key';

    reply = () => new Response(JSON.stringify(message()));
    const cache: any = {};
    (rt as any).readCache = () => cache;
    (rt as any).writeCache = () => {};
    const request = { model: 'claude-sonnet-5-5', prompt: 'Cache me' };
    await rt.callModel(request);
    const beforeCache = requests.length;
    const cached = await rt.callModel(request);
    assert.equal(requests.length, beforeCache);
    assert.equal(cached.cached, true);
    assert.deepEqual(cached.usage, { inputTokens: 0, outputTokens: 0, thinkingTokens: 0 });
    for (const reason of ['max_tokens', 'refusal', 'pause_turn', 'model_context_window_exceeded']) {
      reply = () => new Response(JSON.stringify(message('Partial', reason)));
      assert.equal((await rt.callModel({ ...request, cache: false })).finishReason, reason.toUpperCase());
    }
    assert.equal(provider.parseResponse({ ...message(), usage: { input_tokens: 10, cache_creation_input_tokens: 3, cache_read_input_tokens: 7, output_tokens: 9 } }).usage?.inputTokens, 20);
    const toolMessage = { ...message(), stop_reason: 'tool_use', content: [{ type: 'tool_use', name: 'weather', id: 'tool-1', input: { city: 'Paris' } }] };
    assert.deepEqual(JSON.parse(provider.parseResponse(toolMessage).text), { name: 'weather', args: { city: 'Paris' }, call_id: 'tool-1' });
    assert.equal(provider.parseResponse(toolMessage).finishReason, 'TOOL_CALL');

    for (const engine of ['interpreter', 'vm'] as const) {
      reply = () => new Response(JSON.stringify(message()));
      const get = await execute('set_alias("review", "claude-sonnet-5-5")\nlet answer = model("review") {cache: false, response: "full"} {"Hi"}\nlet usage = model_usage()', engine, directory);
      assert.equal((get('answer') as any).text, 'Hello Claude');
      assert.equal((get('usage') as any).total_tokens, 32);
      assert.ok((get('usage') as any).total_cost_usd > 0);
      assert.equal(last().body.model, 'claude-sonnet-5-5');
      reply = () => new Response(JSON.stringify(message('{"name":"Ada"}')));
      const structured = await execute('let result = structured_output({name: string})(model("claude-sonnet-5-5") {cache: false} {"Extract name"})', engine, directory);
      assert.equal((structured('result') as any).name, 'Ada');
      assert.equal(last().body.output_config.format.type, 'json_schema');
      assert.equal(last().body.output_config.format.schema.properties.name.type, 'string');
      let turns = 0;
      reply = () => new Response(JSON.stringify(turns++ === 0 ? toolMessage : message('Paris is 20C')));
      const toolResult = await execute('fn weather(city: string) { return city + " is 20C" }\nlet result = model("claude-sonnet-5-5") {cache: false, tools: [weather]} {"Weather in Paris?"}', engine, directory);
      assert.equal(toolResult('result'), 'Paris is 20C');
      assert.equal(turns, 2);
      assert.ok(last().body.messages[0].content.at(-1).text.includes('Paris is 20C'));
      reply = () => new Response(JSON.stringify(message()));
      const usageImport = `allow ${JSON.stringify(join(__dirname, '..', 'lib', 'usage.sesi'))} in with {track_model, track_structured_model}`;
      const tracked = await execute(usageImport + '\nlet result = track_model("Hi", {model_name: "claude-sonnet-5-5", cache: false, response: "full"})', engine, directory);
      assert.equal((tracked('result') as any).response, 'Hello Claude');
      assert.equal((tracked('result') as any).total_tokens, 32);
      reply = () => new Response(JSON.stringify(message('{"name":"Ada"}')));
      const trackedStructured = await execute(usageImport + '\nlet result = track_structured_model("Name", {name: "string"}, {model_name: "claude-sonnet-5-5", cache: false})', engine, directory);
      assert.equal((trackedStructured('result') as any).response.name, 'Ada');
      reply = () => new Response(JSON.stringify({ input_tokens: 42 }));
      assert.equal((await execute('let count = count_tokens("Hi", "claude-sonnet-5-5")', engine, directory))('count'), 42);
      const cost = (await execute('let cost = estimate_cost("claude-sonnet-5-5", "Hi", 10)', engine, directory))('cost') as any;
      assert.equal(cost.input_tokens, 42);
      assert.ok(cost.total_cost_usd > 0);
      const source = 'allow "std/draw" in as Draw\nallow "std/math" in as Math\nDraw.clear()\nDraw.save_png("drawing.png", 32, 32)';
      reply = () => new Response(JSON.stringify(message(source)));
      assert.equal((await execute('let source = drawing("claude-sonnet-5-5") {cache: false} {"Draw an image"}', engine, directory))('source'), source);
      assert.deepEqual(readdirSync(directory), []);
      reply = () => new Response(JSON.stringify(message(source, 'max_tokens')));
      const drawingImport = `allow ${JSON.stringify(join(__dirname, '..', 'lib', 'usage.sesi'))} in with {track_drawing}`;
      const beforeDrawing = requests.length;
      await assert.rejects(execute('let result = drawing("claude-sonnet-5-5") {cache: false} {"Draw"}', engine, directory), /generation did not complete.*MAX_TOKENS/);
      assert.deepEqual(requests.slice(beforeDrawing).map(request => request.body.model), [
        'claude-sonnet-5-5', 'claude-haiku-5-5', 'claude-haiku-5-5',
      ]);
      assert.deepEqual(readdirSync(directory), []);
      const imagePath = join(directory, 'drawing.png');
      const scriptPath = join(directory, 'drawing.sesi');
      const recoverySource = source.replace('"drawing.png"', JSON.stringify(imagePath));
      reply = () => new Response(JSON.stringify(message(recoverySource, 'max_tokens')));
      await execute(drawingImport + `\nlet result = track_drawing("Draw", {model_name: "claude-sonnet-5-5", cache: false, filename: ${JSON.stringify(imagePath)}})`, engine, directory);
      assert.equal(readFileSync(scriptPath, 'utf8'), recoverySource);
      assert.equal(readFileSync(imagePath).subarray(1, 4).toString(), 'PNG');
      unlinkSync(scriptPath);
      unlinkSync(imagePath);
      assert.deepEqual(readdirSync(directory), []);
      await assert.rejects(execute('let picture = image("claude-sonnet-5-5") {"image"}', engine, directory), /does not support image/);
    }

    reply = () => new Response(JSON.stringify(message()));
    const browser = browserJsRuntime();
    assert.equal(await browser.host('model', ['claude-opus-5-5', 'Hi', { system: 'Browser system', thinking: 'max' }]), 'Hello Claude');
    assert.equal(last().body.system, 'Browser system');
    assert.equal(last().headers['anthropic-dangerous-direct-browser-access'], 'true');
    assert.equal(last().body.output_config.effort, 'max');
    const full = await browser.host('model', ['claude-opus-5-5', 'Hi', { response: 'full' }]);
    assert.equal(full.total_tokens, 32);
    assert.equal(full.billable_output_tokens, 12);

    const input = join(directory, 'claude.sesi'), output = join(directory, 'claude.js');
    writeFileSync(input, 'show model("claude-sonnet-5-5") {"Hello"}');
    compileSesiForBrowser(input, output);
    const code = readFileSync(output, 'utf8');
    assert.ok(code.includes('api.anthropic.com'));
    assert.ok(!code.includes('test-claude-key'));
    // Evaluate the emitted application with the same mocked network as the runtime tests.
    await new Function(`return import(${JSON.stringify('data:text/javascript,' + encodeURIComponent(code))})`)();
    for (const file of readdirSync(directory)) unlinkSync(join(directory, file));

    assert.equal(resolveTokenRates('claude-sonnet-5-5', 1)?.inputPerMillion, 2);
    assert.equal(resolveTokenRates('claude-haiku-5-5', 100001)?.outputPerMillion, 2.5);
    assert.equal(resolveTokenRates('claude-haiku-4-5-20251001', 1)?.inputPerMillion, 1);
    assert.equal(estimateTokenCost('claude-opus-5-5', 1_000_000, 1_000_000)?.totalCostUsd, 24);
    assert.equal(resolveTokenRates('claude-unknown', 1), null);
    console.log('Claude provider, streaming, caching, images, structured schema, tools, usage, both runtimes, and compiled browser checks passed.');
  } finally {
    globalThis.fetch = originalFetch;
    if (originalKey === undefined) delete process.env.ANTHROPIC_API_KEY;
    else process.env.ANTHROPIC_API_KEY = originalKey;
    if (browserKey === undefined) delete (globalThis as any).ANTHROPIC_API_KEY;
    else (globalThis as any).ANTHROPIC_API_KEY = browserKey;
    for (const file of readdirSync(directory)) unlinkSync(join(directory, file));
    rmdirSync(directory);
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
