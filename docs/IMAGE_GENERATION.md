# Image Generation in Sesi

Sesi provides a native, language-level primitive for image generation and manipulation, including image-to-image tasks like style transfer, upscaling, and editing. This primitive is designed to interoperate seamlessly with Sesi's file system builtins, allowing you to generate and persist images with minimal boilerplate.

## The `image` Primitive

To generate or manipulate an image, use the `image` keyword followed by the model name, an optional configuration block, and a prompt block.

### Syntax

The syntax parallels standard `model` calls:

```
image("model-name") {configKey: "configValue"} {"Prompt text"}
```

### Basic Example

Here is a simple example demonstrating how to generate a single image and save it to disk directly:

```sesi
// 1. Define the generation prompt natively
prompt request {"A simple minimalist company logo for a bakery"}

// 2. Call the image generation primitive
let imageData = image("gemini-nano-banana-2.1") {ratio: "1:1", size: "1K"} {request}

// 3. Write the payload to disk
try {
    let success = write_image("bakery_logo.png", imageData)
    if success {
        show "Saved bakery_logo.png successfully."
    }
} catch (e) {
    show "Failed to generate image:" e
}
```

<img src="bakery_logo.png" alt="Bakery Logo" style="width:480px;">

### Advanced Example: Batch Asset Generation Workflow

Here is a practical script demonstrating how to iterate over a data set, generate assets, and save them to a specific directory. This is useful for building automated pipelines like generating UI placeholders or product catalog images.

```sesi
// Set up output directory
let outputDir = "assets/products/"
make_dir(outputDir)

let products = ["coffee_mug", "desk_lamp", "notebook"]

// Iterate through the list and generate a file for each
for product in products {
    show "Generating asset for:" product


    // Construct the instruction for the model
    prompt request {"A clean studio presentation photograph of a " product " on a solid white background."}
    prompt filename { outputDir product ".png" }

    try {
        let imageData = image("gemini-nano-banana-2.1") {ratio: "1:1", size: "1K"} {request}

        // Attempt local file write
        let success = write_image(filename, imageData)

        if success {
            show "Saved:" filename
        }
    } catch (e) {
        show "Failed processing" product ":" e
        return
    }
}

show "Asset generation complete."
```

<img src="coffee_mug.png" alt="Coffee Mug" style="width:340px;">
<img src="desk_lamp.png" alt="Desk Lamp" style="width:340px;">
<img src="notebook.png" alt="Notebook" style="width:340px;">

## Configuration Options

When configuring the `image` call, the configuration block maps directly to backend SDK capabilities:

- `ratio`: The aspect ratio of the image (e.g., `"1:1"`, `"16:9"`, `"9:16"`).
- `size`: Dimensional sizing constraints (Must be `"512"`, `"1K"`, `"2K"`, or `"4K"`).
- `images`: Image context supplied as local paths, HTTP(S) URLs, image data URLs, `{data, mimeType}`, `{uri, mimeType?}`, or an array of these inputs.
- `audio`: Audio context supplied as a local path, an audio data URL, or `{data, mimeType}` Base64 audio.
- `videos` (alias `video`): Video context for Gemini image models that accept video. Accepts local paths, HTTP(S) URLs, video data URLs, `{data, mimeType}`, `{uri, mimeType?}`, or an array of these inputs. OpenAI image models reject video input.
- `background`: Sets the background mode for the image. Accepts `"transparent"`, `"opaque"`, or `"auto"`.
- `thinkingLevel`: How much reasoning the model should apply, affecting the creativity and detail of the output.
- `temperature`: _Deprecated, use thinkingLevel instead._ — controls variance.

GPT image models are also supported through the same `image()` primitive. When you pass a model, Sesi routes the call through OpenAI's image generation API and uses `ratio` to choose an OpenAI-compatible output size.

```sesi
let logo = image("gpt-image-2.6-sunburst") {ratio: "1:1", background: "opaque"} {"A bold, flat logo for a fictional studio, black on warm white."}
write_image("gpt-generated-logo.png", logo)
```
<img src="gpt-generated-logo.png" alt="GPT Generated Logo" style="width:340px;">

For real alpha transparency, set `background: "transparent"` on a GPT image model
that supports transparent output. Asking for transparency only in the prompt does
not explicitly enable the API's transparent background setting.

```sesi
let sticker = image("gpt-image-2.6-sunburst") {background: "transparent", ratio: "1:1", cache: false} {"A die-cut sticker of a cheerful robot, isolated on a transparent background."}
write_image("robot-sticker.png", sticker)
```
<img src="robot-sticker.png" alt="Robot Sticker" style="width:340px;">

`background` accepts `"transparent"`, `"opaque"`, or `"auto"`.

### SVG output with GPT Image

Set `output_format: "svg"` to request an editable vector image from a supported GPT Image model. Include `svg.model` as shown below.

```sesi
let author = {"model": "gpt-6.2-sol"}
let logo = image("gpt-image-2.6-sunburst") {output_format: "svg", svg: author} {"A two-color lighthouse icon with clean paths and no text."}
write_image("lighthouse.svg", logo)
```
<img src="lighthouse.svg" alt="Lighthouse SVG" style="width:340px;">

`image()` returns base64-encoded SVG, and `write_image()` decodes it when saving the file. To generate an SVG from a reference image, also set `images` to a PNG, JPEG, or WebP input. Each call returns one SVG.

Use an author model supported by your project. Add `reasoning: {effort: "medium"}` to the author settings to set its reasoning effort. The outer model selects the GPT Image model. Omit `svg` when author model selection is disabled.

[OpenAI SVG generation guide](https://developers.openai.com/api/docs/guides/image-generation#generate-svg-output)


## Passing Video to Image Models

Gemini image models with video support can generate an image from video context:

```sesi
let poster = image("gemini-nano-banana-2.1") {videos: "clip.mp4", ratio: "16:9", cache: false} {"Create a cinematic poster capturing this video's main subject."}
write_image("poster.png", poster)
```

See [Passing Videos as Input](REASONING.md#passing-videos-as-input) for multiple videos, uploaded-file URIs, supported formats, size limits, browser behavior, and caching. This configuration uses an existing video to inform an image; `video()` is the separate video-generation operation.

## Passing Audio to Image Models

Both Gemini and OpenAI image models accept Sesi's `audio` image configuration. This is separate from reference images: `audio` supplies sound or spoken context that can influence the generated image.

```sesi
let geminiCover = image("gemini-nano-banana-2.1") {audio: "voice-note.wav", ratio: "1:1"} {"Create cover art from the mood and subject of the recording."}
write_image("output/gemini-audio-cover.png", geminiCover)

let openaiCover = image("gpt-image-2.6-sunburst") {audio: "voice-note.wav", ratio: "1:1"} {"Create cover art from the mood and subject of the recording."}
write_image("output/openai-audio-cover.png", openaiCover)
```

Base64 audio is supported too:

```sesi
let wav = read_file("voice-note.wav", "base64")
let cover = image("gemini-nano-banana-2.1") {audio: {data: wav, mimeType: "audio/wav"}} {"Turn this recording into a cinematic poster."}
```

Gemini receives the audio as inline multimodal input. For OpenAI image generation, Sesi currently transcribes WAV or MP3 input with OpenAI and adds that transcript to the image prompt before calling the Images API. An audio-capable model and valid provider credentials are required.

## File I/O Integration: `write_image`/`write_file`

By default, `image()` evaluates to a `string` containing base64-encoded image data. To convert this into a standard image file on disk, use either `write_image(path, base64_content)` or `write_file(path, base64_content, "base64")`.

Set `response: "full"` to receive an object. Its `text` field contains the same Base64 image data, while `model`, `finish_reason`, `media_type`, `generated_images`, token counts, and estimated cost describe the call. Token and cost fields are `null` when the provider does not report usage.

```sesi
let result = image("gemini-nano-banana-2.1") {response: "full"} {"A blue bird in flight"}
write_image("bird.png", result.text)
show result.total_cost_usd
```

`write_image` remains the clearest option for image payloads, while `write_file(..., "base64")` is useful for generalized binary writes.

---

## Passing Images as Input

Both `model()` and `image()` accept local image files as visual input via the `images` config key. The runtime reads each file from disk, base64-encodes it, and attaches it as an inline data part alongside the prompt. This enables vision tasks such as image description, comparison, OCR, style transfer, and reference-guided generation.

### Supported Formats

`.jpg` / `.jpeg`, `.png`, `.gif`, `.webp`, `.bmp`

### Syntax

```
model("model-name") {images: pathExpr} {prompt}
image("model-name") {images: pathExpr} {prompt}
```

`pathExpr` is any Sesi expression that evaluates to a `string` (single file) or an `array` of strings (multiple files).

### Single Image — Describe a File

```sesi
let caption = model("gemini-3-flash-preview") {images: "shots/frame_01.jpg"} {"Describe what is happening in this photograph in one paragraph."}

show caption
```

GPT vision-capable models use the same syntax. Sesi sends local files as base64 data URLs through OpenAI's Responses API:

```sesi
let caption = model("gpt-6.1-terra") {images: "shots/frame_01.jpg"} {"Describe what is happening in this photograph in one paragraph."}

show caption
```

### Multiple Images — Side-by-Side Comparison

```sesi
let frames = ["take_a.jpg", "take_b.jpg"]

let notes = model("gemini-4-hydrogen") {images: frames} {"These are two alternate takes of the same scene. List the differences in composition and lighting."}

show notes
```

### Dynamic Path from a Variable

```sesi
let src = "scans/print_neg_04.png"

let reading = model("gemini-3.5-flash-lite") {images: src} {"Read and transcribe all visible text in this image."}

write_file("output/transcription.txt", reading)
show "Transcription saved."
```

### Reference-Guided Image Generation

Pass a reference image to an image-generation model to ground its output.

```sesi
let ref = "references/grille_detail.jpg"

let render = image("gemini-nano-banana-2.1") {images: ref, ratio: "16:9"} {"Render a full front elevation in the same visual style as the reference."}

write_image("output/elevation.png", render)
show "Render saved."
```

GPT image models support the same reference-image syntax. Sesi sends these requests through OpenAI's image edits endpoint:

```sesi
let render = image("gpt-image-2.6-sunburst") {images: ["references/product.png", "references/style.webp"], ratio: "16:9"} {"Keep the product design and render it using the lighting and palette of the style reference."}

write_image("output/gpt-reference-render.png", render)
```

GPT image references may be PNG, JPEG, or WebP files, with up to 16 images per request and each file smaller than 50MB.

### Pipeline: Batch Description from a Directory

```sesi
let dir = "frames/"
let files = list_dir(dir)

for f in files {
    prompt p {dir f}
    let desc = model("gemini-3.5-flash-lite") {images: p} {"Describe this frame in one sentence."}
    show f desc
}
```

### Config Reference

When used inside `model()` or `image()` config blocks, `images` and `audio` are resolved at runtime — they are **not** static string keys passed unchanged to a provider SDK. Other config keys (`thinkingLevel`, `max_tokens`, `ratio`, `size`, etc.) work alongside them normally.

| Key      | Accepted Value              | Notes                                                               |
| -------- | --------------------------- | ------------------------------------------------------------------- |
| `images` | `string` or `array<string>` | One or more local file paths. GPT models also accept image data URLs and HTTP(S) URLs. Local paths are resolved relative to `process.cwd()`. |
| `audio`  | `string` or `object`        | Local audio path, `data:audio/...;base64,...` URL, or `{data, mimeType}`. Supported by both Gemini and OpenAI image routes. |

> **Note:** Multimodal input requires a vision-capable Gemini or GPT model. Image-generation models that accept reference images are listed in their respective model documentation.
