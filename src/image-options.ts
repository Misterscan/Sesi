import type { AIAudioInput, AIRequest } from './types';

export function resolveImageAudioInput(value: unknown): string | AIAudioInput | undefined {
  if (value == null || (Array.isArray(value) && value.length === 0)) return undefined;
  if (typeof value === 'string') return value;
  if (typeof value === 'object' && !Array.isArray(value)) return value as AIAudioInput;
  throw new Error('image() audio must be an audio file path, data URL, or {data, mimeType} object.');
}

// Keep this function self-contained so browser builds can embed it.
export function resolveGeminiImageOptions(request: Pick<AIRequest, 'model' | 'prompt' | 'size' | 'ratio' | 'background' | 'imageTask' | 'outputFormat'> & {
  imageCount: number;
  hasOtherMedia: boolean;
  hasInstruction: boolean;
  getThinkingLevel: () => string | undefined;
}) {
  const nanoBanana3 = request.model.trim().replace(/^models\//i, '').toLowerCase() === 'gemini-nano-banana-3';
  const upscale = request.imageTask === 'upscale';
  const layeredSvg = nanoBanana3 && request.outputFormat === 'svg';
  if (request.imageTask !== undefined && (!nanoBanana3 || !upscale)) {
    throw new Error('image() task must be "upscale" and requires gemini-nano-banana-3.');
  }

  let upscaleSize: string | undefined;
  if (upscale) {
    if (layeredSvg) throw new Error('Use either task: "upscale" or output_format: "svg" for a Nano Banana 3 call.');
    if (request.imageCount < 1 || request.imageCount > 14) {
      throw new Error('Image upscaling requires 1 to 14 reference images.');
    }
    if (request.prompt.trim() || request.ratio || request.hasOtherMedia || request.hasInstruction) {
      throw new Error('Image upscaling takes only reference images. Use an empty prompt and omit ratio, audio, video, system instructions, and tools.');
    }
    if (request.background === 'transparent') {
      throw new Error('To upscale a transparent image, pass an image that already has alpha and use background: "auto" or omit background.');
    }
    upscaleSize = request.size ?? '2K';
    if (!['2K', '4K', '8K'].includes(upscaleSize)) throw new Error('Image upscaling size must be "2K", "4K", or "8K".');
  }
  if (nanoBanana3 && request.background !== undefined) {
    if (!['auto', 'opaque', 'transparent'].includes(request.background)) {
      throw new Error('Image background must be "auto", "opaque", or "transparent".');
    }
  }
  if (layeredSvg && (!request.prompt.trim() || request.hasOtherMedia || request.hasInstruction)) {
    throw new Error('Nano Banana 3 SVG output requires a prompt and accepts image references. Omit video, system instructions, and tools.');
  }
  const thinkingLevel = layeredSvg ? request.getThinkingLevel() : undefined;
  if (thinkingLevel && !['minimal', 'medium', 'high'].includes(thinkingLevel)) {
    throw new Error('Nano Banana 3 SVG thinkingLevel must be "minimal", "medium", or "high".');
  }
  const upscaleConfig = upscaleSize ? {
    store: false,
    generation_config: { image_config: { task: 'upscale' } },
    response_format: {
      type: 'image', image_size: upscaleSize, mime_type: 'image/png',
      ...(request.background === 'opaque' ? { background: 'opaque' } : {}),
    },
  } : undefined;
  const svgConfig = layeredSvg ? {
    store: false,
    response_modalities: ['text', 'image'],
    generation_config: { image_config: { task: 'svg_layering' }, ...(thinkingLevel ? { thinking_level: thinkingLevel } : {}) },
    response_format: {
      type: 'image', image_size: request.size ?? '2K',
      ...(request.ratio ? { aspect_ratio: request.ratio } : {}),
      ...(request.background ? { background: request.background } : {}),
    },
  } : undefined;
  return { nanoBanana3, upscaleConfig, svgConfig, background: nanoBanana3 ? request.background?.toUpperCase() : undefined };
}

// Select by MIME type so a PNG preview that arrives first cannot be saved as an SVG.
export function readGeminiLayeredSvg(result: { steps?: Array<{ type: string; content?: Array<{ type: string; mime_type?: string; data?: string }> }> }) {
  const images = (result.steps ?? []).filter(step => step.type === 'model_output')
    .flatMap(step => step.content ?? []).filter(part => part.type === 'image' && part.data);
  const text = images.find(part => part.mime_type === 'image/svg+xml')?.data;
  if (!text) throw new Error('Nano Banana 3 returned no layered SVG.');
  return { text, previewPng: images.find(part => part.mime_type === 'image/png')?.data };
}
