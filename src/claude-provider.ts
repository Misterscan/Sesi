import type { AIRequest, AIResponse } from './types';

// Self-contained so compiled browser applications can use the same provider adapter.
export function createClaudeProvider() {
  function buildRequest(request: AIRequest, images: any[] = []): Record<string, any> {
    if (request.audio || (request.videos && (!Array.isArray(request.videos) || request.videos.length > 0))) {
      throw new Error('Claude model calls do not support audio or video input.');
    }
    const body: Record<string, any> = {
      model: request.model,
      max_tokens: request.maxTokens ?? 10000,
      messages: [{ role: 'user', content: [...images, { type: 'text', text: request.prompt }] }],
    };
    if (request.systemPrompt !== undefined) body.system = request.systemPrompt;
    if (request.temperature !== undefined) body.temperature = request.temperature;
    if (request.topP !== undefined) body.top_p = request.topP;
    if (request.topK !== undefined) body.top_k = request.topK;
    if (request.thinkingLevel !== undefined && request.thinkingLevel !== null) {
      const value = request.thinkingLevel;
      let level: string;
      if (typeof value === 'string') level = value.trim().toLowerCase();
      else if (typeof value === 'object' && !Array.isArray(value)) {
        if (String(value.thinking ?? '').trim().toLowerCase() === 'no') level = 'none';
        else if (value.level === undefined) level = 'medium';
        else if (typeof value.level === 'string') level = value.level.trim().toLowerCase();
        else throw new Error('thinkingLevel.level must be a string.');
      } else throw new Error('thinkingLevel must be a level string or an object with thinking and level fields.');
      if (level === 'no') level = 'none';
      if (level === 'none') body.thinking = { type: 'disabled' };
      else {
        if (!['low', 'medium', 'high', 'xhigh', 'max'].includes(level)) {
          throw new Error('Claude thinkingLevel must be none, low, medium, high, xhigh, or max.');
        }
        body.thinking = { type: 'adaptive' };
        body.output_config = { effort: level };
      }
    }
    if (request.responseSchema) {
      body.output_config = { ...body.output_config, format: { type: 'json_schema', schema: request.responseSchema } };
    }
    const tools = (request.tools ?? []).flatMap(tool => {
      if (Array.isArray(tool?.functionDeclarations)) return tool.functionDeclarations;
      return [tool?.type === 'function' && tool.function ? tool.function : tool];
    }).map(tool => {
      if (tool?.input_schema || (tool?.type && tool.type !== 'function')) return tool;
      return { name: tool.name, ...(tool.description ? { description: tool.description } : {}),
        input_schema: tool.parameters ?? { type: 'object', properties: {} } };
    });
    if (request.search && !tools.some(tool => tool.name === 'web_search')) {
      tools.push({ type: 'web_search_20250305', name: 'web_search' });
    }
    if (tools.length) body.tools = tools;
    if (request.stream) body.stream = true;
    return body;
  }

  function image(source: string, mimeType?: string, data?: string): any {
    if (data !== undefined) {
      if (!['image/jpeg', 'image/png', 'image/gif', 'image/webp'].includes(mimeType ?? '')) {
        throw new Error('Claude image input requires JPEG, PNG, GIF, or WebP.');
      }
      return { type: 'image', source: { type: 'base64', media_type: mimeType, data } };
    }
    if (/^https?:\/\//i.test(source)) return { type: 'image', source: { type: 'url', url: source } };
    const match = /^data:(image\/[a-z0-9.+-]+);base64,([\s\S]+)$/i.exec(source);
    if (match) return image('', match[1].toLowerCase(), match[2]);
    throw new Error('Claude image input requires an HTTP(S) URL or a base64 image.');
  }

  function parseResponse(message: any): AIResponse {
    if (message?.type === 'error') throw new Error(`Claude API error: ${message.error?.message ?? 'Unknown error'}`);
    if (!message?.stop_reason) throw new Error('Claude response ended without a stop reason.');
    const tool = message.content?.find((block: any) => block.type === 'tool_use');
    const text = tool ? JSON.stringify({ name: tool.name, args: tool.input, call_id: tool.id })
      : (message.content ?? []).filter((block: any) => block.type === 'text').map((block: any) => block.text).join('');
    const usage = message.usage;
    const thinking = usage?.output_tokens_details?.thinking_tokens ?? 0;
    return {
      text,
      finishReason: tool ? 'TOOL_CALL' : ['end_turn', 'stop_sequence'].includes(message.stop_reason)
        ? 'STOP' : String(message.stop_reason).toUpperCase(),
      usage: usage ? {
        inputTokens: (usage.input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0) + (usage.cache_read_input_tokens ?? 0),
        outputTokens: Math.max(0, (usage.output_tokens ?? 0) - thinking),
        thinkingTokens: thinking,
      } : undefined,
    };
  }

  async function send(apiKey: string, body: Record<string, any>, onText?: (text: string) => void | Promise<void>,
    count = false, browser = false, workspace?: string): Promise<any> {
    if (!apiKey?.trim()) throw new Error('ANTHROPIC_API_KEY is required for Claude model calls.');
    const response = await fetch('https://api.anthropic.com/v1/messages' + (count ? '/count_tokens' : ''), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}`,
        'anthropic-version': '2026-10-21', ...(browser ? { 'anthropic-dangerous-direct-browser-access': 'true' } : {}),
        ...(workspace ? { 'anthropic-workspace-id': workspace } : {}) },
      body: JSON.stringify(body),
    });
    if (!response.ok) {
      let detail: string;
      try { const error = await response.json() as any; detail = error.error?.message ?? JSON.stringify(error); }
      catch { detail = response.statusText; }
      throw new Error(`Claude API request failed (${response.status}): ${detail}`);
    }
    if (!body.stream || count) return response.json();
    if (!response.body) throw new Error('Claude streaming response has no body.');
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let message: any;
    let stopped = false;
    const jsonParts = new Map<number, string>();
    const event = async (frame: string) => {
      const data = frame.split('\n').filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n');
      if (!data) return;
      const value = JSON.parse(data);
      if (value.type === 'error') throw new Error(`Claude streaming error: ${value.error?.message ?? 'Unknown error'}`);
      if (value.type === 'message_start') message = { ...value.message, content: [] };
      if (!message) return;
      if (value.type === 'content_block_start') {
        message.content[value.index] = value.content_block;
        if (value.content_block.type === 'text' && value.content_block.text) await onText?.(value.content_block.text);
      } else if (value.type === 'content_block_delta') {
        const block = message.content[value.index];
        const delta = value.delta;
        if (!block) throw new Error('Claude stream returned a delta without a content block.');
        if (delta.type === 'text_delta') { block.text += delta.text; await onText?.(delta.text); }
        else if (delta.type === 'input_json_delta') jsonParts.set(value.index, (jsonParts.get(value.index) ?? '') + delta.partial_json);
      } else if (value.type === 'content_block_stop' && jsonParts.has(value.index)) {
        message.content[value.index].input = JSON.parse(jsonParts.get(value.index)!);
      } else if (value.type === 'message_delta') {
        Object.assign(message, value.delta);
        message.usage = { ...message.usage, ...value.usage };
      } else if (value.type === 'message_stop') stopped = true;
    };
    try {
      while (true) {
        const { value, done } = await reader.read();
        buffer += decoder.decode(value, { stream: !done });
        // Normalize after buffering so a CRLF split across network chunks stays intact.
        buffer = buffer.replace(/\r\n/g, '\n');
        let boundary: number;
        while ((boundary = buffer.indexOf('\n\n')) !== -1) {
          await event(buffer.slice(0, boundary));
          buffer = buffer.slice(boundary + 2);
        }
        if (done) break;
      }
      if (buffer.trim()) await event(buffer);
      if (!stopped || !message?.stop_reason) throw new Error('Claude stream ended before generation completed.');
      return message;
    } finally {
      await reader.cancel().catch(() => {});
      reader.releaseLock();
    }
  }
  return { buildRequest, image, parseResponse, send };
}
