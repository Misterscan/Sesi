import { AIRuntime, aiRuntime } from '../src/ai-runtime';
import { Compiler } from '../src/compiler';
import { Interpreter } from '../src/interpreter';
import { Lexer } from '../src/lexer';
import { Parser } from '../src/parser';
import { VM } from '../src/vm';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`Assertion failed: ${message}`);
}

async function main() {
  const requests: any[] = [];
  const runtime = new AIRuntime() as any;

  runtime._client = {
    models: {
      generateContent: async (request: any) => {
        requests.push(request);
        return {
          candidates: [{
            finishReason: 'STOP',
            content: { parts: [{ text: 'ok' }] },
          }],
          usageMetadata: {
            promptTokenCount: 3,
            candidatesTokenCount: 1,
          },
        };
      },
    },
  };

  const response = await runtime.callModel({
    model: 'gemini-3.5-flash',
    prompt: 'Answer the question.',
    systemPrompt: '  Follow this instruction exactly.  ',
    cache: false,
  });

  assert(response.text === 'ok', 'mock Gemini response is returned');
  assert(requests.length === 1, 'one Gemini request is sent');
  assert(
    requests[0]?.config?.systemInstruction?.endsWith('Follow this instruction exactly.'),
    'Gemini receives the trimmed system instruction after the runtime context'
  );

  await runtime.callModel({
    model: 'gemini-3.5-flash',
    prompt: 'Use a tool if needed.',
    tools: [{
      name: 'lookupWeather',
      description: 'Look up the weather.',
      parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] },
    }],
    cache: false,
  });
  assert(
    requests[1]?.config?.tools?.[0]?.functionDeclarations?.[0]?.name === 'lookupWeather',
    'Gemini receives provider-neutral function declarations in its native tool wrapper'
  );

  runtime._client.models.generateContent = async () => ({
    candidates: [{
      finishReason: 'STOP',
      content: { parts: [{ functionCall: { name: 'lookupWeather', args: { city: 'NYC' } } }] },
    }],
    usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 1 },
  });
  const toolResponse = await runtime.callModel({
    model: 'gemini-3.5-flash',
    prompt: 'What is the weather?',
    tools: [{ name: 'lookupWeather', parameters: { type: 'object', properties: {} } }],
    cache: false,
  });
  const toolCall = JSON.parse(toolResponse.text);
  assert(toolResponse.finishReason === 'TOOL_CALL', 'Gemini functionCall parts use the shared tool-call finish reason');
  assert(toolCall.name === 'lookupWeather' && toolCall.args?.city === 'NYC', 'Gemini functionCall parts are normalized');

  let streamedRequest: any = null;
  runtime._client.models.generateContentStream = async function* (request: any) {
    streamedRequest = request;
    yield {
      text: 'streamed',
      candidates: [{
        finishReason: 'STOP',
        content: { parts: [{ text: 'streamed' }] },
      }],
      usageMetadata: {
        promptTokenCount: 3,
        candidatesTokenCount: 1,
      },
    };
  };

  const chunks: string[] = [];
  await runtime.callModel({
    model: 'gemini-3.5-flash',
    prompt: 'Stream the answer.',
    systemPrompt: 'Stream under these rules.',
    stream: (chunk: string) => {
      chunks.push(chunk);
    },
    cache: false,
  });

  assert(chunks.join('') === 'streamed', 'stream callback receives Gemini output');
  assert(
    streamedRequest?.config?.systemInstruction?.endsWith('Stream under these rules.'),
    'Gemini streaming receives the system instruction after the runtime context'
  );

  let imageRequest: any = null;
  let analysisRequest: any = null;
  let analysisCalls = 0;
  runtime._client.models.generateContent = async (request: any) => {
    if (request.model === 'models/gemini-3.5-flash-lite') {
      analysisRequest = request;
      analysisCalls++;
      return { text: 'Slow drums and warm synthesizers.' };
    }
    imageRequest = request;
    return {
      candidates: [{
        finishReason: 'STOP',
        content: { parts: [{ inlineData: { data: 'mock-image' } }] },
      }],
    };
  };

  const imageResponse = await runtime.callModel({
    model: 'gemini-3.1-flash-image',
    prompt: 'Draw the scene.',
    audio: { data: 'mock-image-audio-base64', mimeType: 'audio/wav' },
    systemPrompt: 'Use the supplied art direction.',
    cache: false,
  });

  assert(imageResponse.text === 'mock-image', 'mock Gemini image response is returned');
  assert(
    imageRequest?.config?.systemInstruction?.endsWith('Use the supplied art direction.'),
    'Gemini image generation receives the system instruction after the runtime context'
  );
  assert(
    analysisRequest?.contents?.[0]?.parts?.[0]?.inlineData?.mimeType === 'audio/wav'
      && analysisRequest?.contents?.[0]?.parts?.[0]?.inlineData?.data === 'mock-image-audio-base64'
      && analysisRequest?.config?.maxOutputTokens === 256,
    'Flash-Lite receives the audio and a bounded text output budget'
  );
  assert(
    imageRequest?.contents === 'Draw the scene.\n\nAudio analysis:\nSlow drums and warm synthesizers.',
    'Gemini image generation receives the original prompt and the audio description as text'
  );

  const originalClient = (aiRuntime as any)._client;
  try {
    (aiRuntime as any)._client = runtime._client;
    const parser = new Parser(new Lexer(`
      let cover = image("gemini-nano-banana-3") {audio: "data:audio/wav;base64,d2F2", cache: false} {"Draw cover art."}
      if cover != "mock-image" { raise_error("TestFailure", "Expected a Gemini image") }
    `).scanTokens());
    const program = parser.parse();
    assert(parser.errors.length === 0, 'audio-conditioned Gemini image call parses');
    const compiler = new Compiler();
    const chunk = compiler.compileProgram(program);
    assert(compiler.errors.length === 0, 'audio-conditioned Gemini image call compiles');
    for (const run of [() => new Interpreter(process.cwd()).interpret(program), () => new VM(process.cwd()).run(chunk)]) {
      analysisRequest = null;
      imageRequest = null;
      await run();
      assert(analysisRequest?.contents?.[0]?.parts?.[0]?.inlineData?.data === 'd2F2', 'the image primitive routes the recording to Flash-Lite');
      assert(imageRequest?.contents === 'Draw cover art.\n\nAudio analysis:\nSlow drums and warm synthesizers.', 'the image primitive sends text to Nano Banana 3');
    }
  } finally {
    (aiRuntime as any)._client = originalClient;
  }

  const imageCacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sesi-gemini-image-audio-cache-'));
  const originalCacheFile = runtime.getCacheFile;
  try {
    runtime.getCacheFile = () => path.join(imageCacheDir, 'cache.json');
    const before = analysisCalls;
    const request = {
      model: 'gemini-nano-banana-3', prompt: 'Draw cover art.',
      audio: { data: 'd2F2', mimeType: 'audio/wav' },
    };
    await runtime.callModel({ ...request, size: '1K' });
    await runtime.callModel({ ...request, size: '2K' });
    assert(analysisCalls === before + 1, 'changing image size reuses the audio description');
    assert(imageRequest?.config?.imageConfig?.imageSize === '2K', 'the second image uses the new size');
  } finally {
    runtime.getCacheFile = originalCacheFile;
    fs.rmSync(imageCacheDir, { recursive: true, force: true });
  }

  let audioRequest: any = null;
  runtime._client.models.generateContent = async (request: any) => {
    audioRequest = request;
    return {
      candidates: [{ finishReason: 'STOP', content: { parts: [{ text: 'heard it' }] } }],
      usageMetadata: { promptTokenCount: 7, candidatesTokenCount: 2 },
    };
  };
  const audioResponse = await runtime.callModel({
    model: 'gemini-3.5-flash',
    prompt: 'What is in this recording?',
    audio: { data: 'mock-wav-base64', mimeType: 'audio/wav' },
    cache: false,
  });
  const audioParts = audioRequest?.contents?.[0]?.parts;
  assert(audioResponse.text === 'heard it', 'Gemini audio response is returned');
  assert(audioParts?.[0]?.inlineData?.mimeType === 'audio/wav', 'Gemini receives the audio MIME type');
  assert(audioParts?.[0]?.inlineData?.data === 'mock-wav-base64', 'Gemini receives base64 audio data');
  assert(audioParts?.[1]?.text === 'What is in this recording?', 'Gemini receives the audio prompt');

  const audioFixtureDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sesi-audio-input-'));
  const audioFixturePath = path.join(audioFixtureDir, 'sample.wav');
  try {
    fs.writeFileSync(audioFixturePath, Buffer.from('mock-local-wav'));
    await runtime.callModel({
      model: 'gemini-3.5-flash',
      prompt: 'Inspect the local recording.',
      audio: audioFixturePath,
      cache: false,
    });
    const localAudio = audioRequest?.contents?.[0]?.parts?.[0]?.inlineData;
    assert(localAudio?.mimeType === 'audio/wav', 'local audio extension is mapped to a MIME type');
    assert(localAudio?.data === Buffer.from('mock-local-wav').toString('base64'), 'local audio is base64 encoded');
  } finally {
    fs.rmSync(audioFixtureDir, { recursive: true, force: true });
  }

  let omniRequest: any = null;
  runtime._client.interactions = {
    create: async (request: any) => {
      omniRequest = request;
      return { output_video: { type: 'video', data: 'mock-omni-video', mime_type: 'video/mp4' } };
    },
  };
  const omniVideo = await runtime.callVideo({
    model: 'gemini-omni-1.1-flash',
    prompt: 'Animate a marble run.',
    ratio: '9:16',
  });
  assert(omniVideo === 'mock-omni-video', 'Gemini Omni video data is returned');
  assert(omniRequest?.response_format?.aspect_ratio === '9:16', 'Omni receives the aspect ratio');

  let veoRequest: any = null;
  runtime._client.models.generateVideos = async (request: any) => {
    veoRequest = request;
    return {
      done: true,
      response: { generatedVideos: [{ video: { videoBytes: 'mock-veo-video', mimeType: 'video/mp4' } }] },
    };
  };

  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sesi-gemini-cache-'));
  try {
    runtime.getCacheFile = () => path.join(cacheDir, 'cache.json');
    const request = { model: 'gemini-3.6-flash', prompt: 'Return a cached response.' };
    let providerCalls = 0;
    const generateContent = runtime._client.models.generateContent;
    runtime._client.models.generateContent = async (request: unknown) => {
      providerCalls++;
      return generateContent(request);
    };
    const fresh = await runtime.callModel(request);
    const cached = await runtime.callModel(request);
    assert(cached.text === fresh.text && cached.cached === true, 'repeat calls serve the cached response');
    assert(cached.usage?.inputTokens === 0 && cached.usage?.outputTokens === 0, 'cache hits report zero provider tokens');
    assert(Number(providerCalls) === 1, 'a cache hit skips the provider');
    await runtime.callModel({ ...request, cache: false });
    assert(Number(providerCalls) === 2, 'cache: false bypasses the cache');
  } finally {
    fs.rmSync(cacheDir, { recursive: true, force: true });
  }

  console.log('✓ Gemini text, image and Gemini Omni video routing and caching');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
