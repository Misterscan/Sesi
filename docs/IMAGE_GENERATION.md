# Image Generation in Sesi

Sesi provides a native, language-level primitive for image generation and manipulation, including image-to-image tasks like style transfer, upscaling, and editing. This primitive is designed to interoperate seamlessly with Sesi's file system builtins, allowing you to generate and persist images with minimal boilerplate.

For editable images constructed with Sesi's drawing APIs, use [drawing source generation](#drawing-source-generation). `drawing()` supplies a hosted model with Sesi, `std/draw`, and `std/math` references and returns a source program you can save and execute.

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
- `size`: Output resolution. Gemini 3.1 Flash Image supports the `"512"` preset. Nano Banana 3 offers `"1K"`, `"2K"`, `"4K"`, and `"8K"` presets.
- `images`: Image context supplied as local paths, HTTP(S) URLs, image data URLs, `{data, mimeType}`, `{uri, mimeType?}`, or an array of these inputs.
- `audio`: Audio context supplied as a local path, an audio data URL, or `{data, mimeType}` Base64 audio.
- `videos` (alias `video`): Video context for Gemini image models that accept video. Accepts local paths, HTTP(S) URLs, video data URLs, `{data, mimeType}`, `{uri, mimeType?}`, or an array of these inputs. OpenAI image models reject video input.
- `background`: Sets `"transparent"`, `"opaque"`, or `"auto"` on Nano Banana 3 and supported GPT Image models.
- `task`: Set `"upscale"` on Nano Banana 3 to increase the resolution of reference images.
- `thinkingLevel`: How much reasoning the model should apply, affecting the creativity and detail of the output.
- `temperature`: _Deprecated, use thinkingLevel instead._ — controls variance.

### Native transparency and upscaling with Gemini Nano Banana 3

Set `background: "transparent"` to generate an RGBA PNG. Use the same option with a reference image to request a cutout.

```sesi
let sticker = image("gemini-nano-banana-3") {size: "1K", background: "transparent"} {"A bluebird sticker with clean edges on a transparent background."}
write_image("bluebird.png", sticker)
```

<img src="bluebird.png" alt="Bluebird Sticker" style="width:100%;">

Set `task: "upscale"` with one or more reference images and an empty prompt block. The task preserves the source aspect ratio. Choose `"2K"` (default), `"4K"`, or `"8K"`. For 8K, a source below the 2K tier generally needs an intermediate 2K upscale. Use an existing RGBA image with the default background mode to preserve its alpha. Request `background: "transparent"` when generating the source cutout.

```sesi
let larger = image("gemini-nano-banana-3") {task: "upscale", images: "bluebird.png", size: "4K", response: "full"} {""}
write_image("bluebird-upscaled.png", larger.text)
show larger.total_cost_usd
```

<img src="bluebird-upscaled.png" alt="Bluebird Upscaled" style="width:100%;">

An upscale accepts up to 14 reference images and returns PNGs. With `response: "full"`, `images` contains the Base64 outputs in input order, `generated_images` gives the count, and `text` contains the first output.

Use `estimate_cost("gemini-nano-banana-3", 1120, "4K")` to estimate one upscale at the 4K tier. The provider bills the actual output tier, which can be smaller than the requested size.

[Google’s image generation guide](https://aistudio.google.com/docs/image-generation#direct-upsampling) · [Gemini API pricing](https://aistudio.google.com/docs/pricing#gemini-nano-banana-3)

### Layered SVG output with Gemini Nano Banana 3

Use `output_format: "svg"` to generate an SVG with editable layers and text. By default `image()` returns the Base64 SVG directly. With `response: "full"`, `text` contains the SVG and `preview_png` contains the Base64 flattened PNG preview when Gemini supplies one.

```sesi
let poster = image("gemini-nano-banana-3") {output_format: "svg", size: "1K", ratio: "1:1", thinkingLevel: "medium", response: "full"} {"Create a travel poster with a dark blue background, a movable yellow sun, and editable text reading SUN."}
write_image("poster.svg", poster.text)
if poster.preview_png { write_image("poster-preview.png", poster.preview_png) }
```

SVG Output:
<img src="poster.svg" alt="Poster SVG" style="width:100%;">

Preview PNG:
<img src="poster-preview.png" alt="Poster Preview" style="width:100%;">

The default size is `"2K"`. Embedded raster layers are capped at 2K. The supported thinking levels are `minimal`, `medium`, and `high`, and standard text and image token rates apply. [Google's layered SVG guide](https://aistudio.google.com/docs/image-generation#svg-layering) · [Gemini API pricing](https://aistudio.google.com/docs/pricing#gemini-nano-banana-3)

### GPT Image background options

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

`image()` uses a separate audio model to describe the recording, then adds that description to the image prompt. Sesi uses `gemini-3.5-flash-lite` for Gemini images and `gpt-audio-1.5` for GPT Image. Both paths accept WAV and MP3. An uncached request uses two provider calls. `response: "full"` reports usage for the image call.

```sesi
let geminiCover = image("gemini-nano-banana-3") {audio: "voice-note.wav", ratio: "1:1"} {"Create cover art from the mood and subject of the recording."}
write_image("output/gemini-audio-cover.png", geminiCover)

let openaiCover = image("gpt-image-2.6-sunburst") {audio: "voice-note.wav", ratio: "1:1"} {"Create cover art from the mood and subject of the recording."}
write_image("output/openai-audio-cover.png", openaiCover)
```

Base64 audio is supported too:

```sesi
let wav = read_file("voice-note.wav", "base64")
let cover = image("gpt-image-2.6-sunburst") {audio: {data: wav, mimeType: "audio/wav"}} {"Turn this recording into a cinematic poster."}
```

## Drawing Source Generation

Use `drawing(brief)` or `drawing(options, brief)` to generate an editable Sesi drawing program. The default model is `gpt-6.2-sol` when `OPENAI_API_KEY` is set. Otherwise, `drawing()` uses `gemini-helium`, which requires `GEMINI_API_KEY`.

Use `drawing(modelName) {options} {brief}` to choose a model explicitly. The model name can be a string, a variable, or an alias registered with `set_alias`. The options block is optional. Keep the contents of the options and brief blocks on their respective lines, following `model()` block syntax.

```sesi
let source = drawing("gpt-6.2-sol") {width: 512, height: 512, format: "png", filename: "docs/smiley-face.png", thinkingLevel: "medium"} {"A detailed smiley face set against an abstract gradient background."}
let script = "examples/drawing/smiley-face.sesi"
let usage = model_usage()
show "Smiley face cost: $" usage.total_cost_usd
write_file(script, source)
```

The returned string contains Sesi code. The generated program imports both `std/draw` and `std/math` and ends with one PNG or SVG export, and passes both the path and dimensions to `Draw.save_png` or `Draw.save_svg`. To render the saved program, execute it with Sesi:

```sesi
sesi(script)
```

<img src="smiley-face.png" alt="A detailed smiley face set against an abstract gradient background." style="width:512;">

[Read the source code](../examples/drawing/smiley-face.sesi)

This writes the image to the specified path, relative to the working directory if it is not absolute, subject to the usual filesystem permissions. Parent directories must already exist. The `.sesi` file remains available for editing and rendering again. The Node bytecode VM and tree-walking interpreter support drawing calls.

### Drawing Options

| Option | Value | Behavior |
| --- | --- | --- |
| `width`, `height` | Positive integers | Set the canvas dimensions in pixels. |
| `format` | `"png"` or `"svg"` | Select raster or vector output. |
| `filename` | A path ending in `.png` or `.svg` | Set the generated program's output path. Its extension must match the format. |
| `thinkingLevel` | A provider-supported level string or the legacy thinking object | Set the code-generation model's reasoning effort. |
| `max_tokens` | Positive integer | Set the response token budget. The default is 32,768. |
| `cache` | Boolean | Enable cached generation, which is on by default, or use `false` for a fresh request. |
| `images` | String or array of strings | Supply reference images to the code-generation model. Local paths are subject to filesystem restrictions; GPT models also accept HTTP(S) and image data URLs. |
| `search` | Boolean | Enable web search grounding when supported by the model. Defaults to off. |
| `retries` | Nonnegative integer | Additional repair attempts after invalid or incomplete source, using a cheaper model from the same provider. Defaults to 2; use 0 to disable repair. Every attempt contributes to `model_usage()`. |
| `validate` | Boolean | Defaults to true. Use false to receive generated source directly, including incomplete source, and handle checking and repair in the caller. |

If checking still fails after the repair attempts, `drawing()` throws a catchable `DrawingError`. Its `data.source` contains the last generated program, `data.diagnostics` contains the validation failures, and `data.attempts` reports the number of requests attempted. Warnings do not trigger repair. Source generation does not execute the drawing program.

The initial request uses your selected model. Repairs use `gpt-6-luna` for OpenAI, `gemini-3.5-flash-lite` for Gemini, and `claude-haiku-5-5` for Claude. Repairs retain the drawing instructions, reference images, and token budget. When repairs occur, `model_usage().attempts` lists each completed request's model, token usage, and estimated cost; the top-level totals include all attempts at their respective model rates.

```sesi
try {
  let source = drawing("gpt-6.2-sol") {retries: 2} {"A detailed 8-bit mountain landscape."}
  write_file("8-bit-landscape.sesi", source)
} catch (err) {
  if err.type == "DrawingError" { write_file("8-bit-landscape-draft.sesi", err.data.source) }
  show err.message
}
```

Explicit canvas options take precedence over the brief. The brief supplies omitted values. When both leave a value unspecified, the fallback is a 1024 × 1024 PNG named `drawing.png`. SVG output uses `drawing.svg` when no filename is specified. A filename option can supply the format through its extension and can include directories, such as `path/to/scene.png`. Paths outside permitted directories require the usual local filesystem access.

For reference-guided drawing, pass a local image (or an array of image paths) and optionally enable search:

```sesi
let source = drawing("gemini-helium") {images: "references/garden.png", search: true, cache: false, filename: "garden.png"} {"Draw a garden in the reference image's style, informed by current planting ideas."}
let script = "garden.sesi"
write_file(script, source)
sesi(script)
```
### Reference image:

<img src="references/garden.png" alt="Reference garden image" width="800">

### Drawing (Gemini):

<img src="garden.png" alt="Generated garden image (Gemini)" width="800">

[Read the source code](../examples/drawing/garden.sesi)

> For this particular kind of task, we recommend capable models such as `gemini-4-neon`, `gemini-4-carbon`, `gpt-6.1-sol`, `gpt-6.2-sol`, `gpt-6.2-astra`, and `gpt-6.3-astra`.

### Drawing (GPT):

<img src="garden-gpt.png" alt="Generated garden image (GPT)" width="800">

[Read the source code](../examples/drawing/garden-gpt.sesi)

The images and search results inform the model that writes the source; they are not automatically embedded in or loaded by the generated program. Use a vision-capable model, and check its support for web search. Gemini references are local files; GPT text models also accept image data URLs and HTTP(S) URLs.

To generate vector source, select `format: "svg"` and a matching filename:

```sesi
let source = drawing("claude-sonnet-5-6") {width: 960, height: 640, format: "svg", filename: "garden.svg"} {"A botanical garden map with labeled paths and planting beds."}
let script = "svg-garden.sesi"
write_file(script, source)
sesi(script)
```

<img src="garden.svg" alt="Generated garden SVG" width="800">

[Read the source code](../examples/drawing/svg-garden.sesi)

`drawing()` checks the source's syntax, symbols, types, library usage, required imports, and final export. Validation errors include source locations when available and raise a catchable error. `model_usage()` records provider usage before source validation. Cached responses report their cache status and zero new generation tokens. See [Thinking Levels](REASONING.md#thinking-levels) for provider-specific settings and [Drawing in Sesi](../getting-started/SVG-AND-PIXELS.md) for the drawing APIs.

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

let notes = model("gemini-helium") {images: frames} {"These are two alternate takes of the same scene. List the differences in composition and lighting."}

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
| `audio`  | `string` or `object`        | Local audio path, `data:audio/...;base64,...` URL, or `{data, mimeType}`. `image()` converts the recording to text context for Gemini or GPT Image. |

> **Note:** Multimodal input requires a vision-capable Gemini or GPT model. Image-generation models that accept reference images are listed in their respective model documentation.
