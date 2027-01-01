# Reasoning & Simple Logic

## Overview

In Sesi, Reasoning is used to evaluate state, make logical decisions, and handle complex patterns. This guide covers how to leverage Sesi's built-in Reasoning functions (`model`, `drawing`, `image`, `workflow`) to build scripts for your designated needs.

## 1. Prompting

In Sesi, calling a reasoning model is as simple as defining a string and executing it.

Prompts are **composable message templates** that evaluate to strings.

### Basic Prompt

```sesi
prompt simplePrompt {"Hello, Sesi!"}
show simplePrompt  // "Hello, Sesi!"
```

### Prompts with Variables

```sesi
let name = "Alice"
prompt greeting {"Hello, "name"! How are you?"}
show greeting  // "Hello, Alice! How are you?"
```

### Composing Prompts

```sesi
prompt part1 {"First part "}
prompt part2 {part1 "Second part"}
show part2  // "First part Second part"
```

### Prompts in Functions

```sesi
let title = "Sesi"
let theme = "Premium with cool blues."
let output = "index.sesi.html"
fn makePage(title: string, theme: string, output: string) -> string {
  prompt build {"Create a beautiful landing page with the title "title". Make the theme "theme}
  let generated = ""
  try {
    generated = model("gemini-3.5-flash-lite") {build}
  } catch (e) {
    show e
  }
  write_file(output, generated)
  return generated
}
show makePage(title, theme, output)
```

## 2. Model Calls

Call a Reasoning model with a prompt and get back text.

### Basic Model Call

```sesi
let response = model("gemini-3-flash-preview") {"What is machine learning?"}
show response
```

### Model Configuration

```sesi
let creative = model("gemini-helium") {thinkingLevel: "low"} {"Write a creative poem about technology."}
show creative

// Config options:
// - thinkingLevel: provider-specific thinking level (see Thinking Levels below)
// - max_tokens: max length of response (OPTIONAL: if not specified, will use the model's default max tokens=8192)

// Aliases are also supported in model config:
// - thinking / effort / reasoning -> thinkingLevel
// - maxT -> max_tokens

let modelName = "modelName"
set_alias(modelName, "gemini-3-flash-preview")
let thinking = "low"
let temp = 0.3
let maxT = 1024
let q = read_file("README.md")
let res = model(modelName) {thinking, maxT} {"Summarize this in one sentence: "q}
show res
```

### Thinking Levels

Use `thinkingLevel` (or `thinking`, `effort`, or `reasoning`) to select a
provider's reasoning effort. Sesi forwards the selected level without silently
replacing unsupported values with `low`.

| Provider | Level strings |
| --- | --- |
| GPT | `none`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max` |
| Gemini | `minimal`, `low`, `medium`, `high` |
| Claude | `none`, `low`, `medium`, `high`, `xhigh`, `max` |

Each model accepts a subset of its provider's levels. For example, Gemini 4
Neon accepts `low`, `medium`, and `high`; Neither GPT-6.1 Sol, GPT-6.2 Sol, nor Astra accepts `none`
or `minimal`. Sesi validates provider-level names; the provider validates the
chosen model's supported subset.

```sesi
let analysis = model("gemini-helium") {thinking: "high"} {"Analyze this design."}
let review = model("gpt-6.2-sol") {thinking: "xhigh"} {"Review this design."}
let deepReview = model("gpt-6.2-sol") {thinking: "max"} {"Check this design for subtle failures."}
```

Omitting the setting preserves the provider's default. The legacy object form,
such as `{thinking: "yes", level: "high"}`, remains supported. Values are
trimmed and case-insensitive. Invalid level names raise an error.

On Claude, a selected effort level enables adaptive thinking. `none` disables thinking. Omit the setting to preserve the model's default. Available modes and effort levels depend on the selected Claude model. [Claude thinking](https://platform.claude.com/docs/en/build-with-claude/thinking)

`none` and the legacy `no` alias send OpenAI's `none` effort. On Gemini, these
request the minimum supported thinking: `low` for Gemini 4, Gemini 3.8, and Pro
models, or `minimal` for other models using named levels. They do not disable
thinking on models that require it. The legacy object `{thinking: "no"}` follows
the same rules.

Gemini 3 and 4 use `thinkingConfig.thinkingLevel`. Gemini 2.x retains the
token-budget mapping: `minimal` = 128, `low` = 1,024, `medium` = 2,048,
`high` = 4,096, and `none`/`no` = 0. Model-specific budget restrictions apply.
Node execution and compiled browser JavaScript both forward these settings.

### Drawing Source with Models

`drawing()` configures a model with drawing instructions, the Sesi language references, and the complete `std/draw` and `std/math` APIs. It returns validated Sesi source. Each generated program imports both modules and saves one PNG or SVG when executed.

```sesi
set_alias("constructor", "gpt-6.2-sol")
let source = drawing("constructor") {width: 1280, height: 720, format: "png", filename: "scene.png", thinkingLevel: "medium"} {"A moonlit observatory with mountain silhouettes."}
let usage = model_usage()
show usage.total_tokens
write_file("scene.sesi", source)
```

The options block is optional. `thinkingLevel` uses the provider rules described above. `max_tokens` sets the output budget, and `cache: false` requests fresh generation. Drawing calls record their resolved model, token usage, cache status, and estimated cost through `model_usage()`, including when the returned source fails validation.

The Node bytecode VM and tree-walking interpreter support `drawing()`. See [Drawing source generation](IMAGE_GENERATION.md#drawing-source-generation) for canvas options, validation, and executing the returned program.

### Streaming Responses

Stream model output chunk-by-chunk in real time using the `stream` config key.

- **`stream: true`** — Streams tokens directly to stdout as they arrive.
- **`stream: callback`** — Passes each chunk to a Sesi function as it arrives.

```sesi
// Option 1: Stream directly to stdout
let resp = model("gemini-helium") {stream: true} {"Explain how compilers work in detail."}

// Option 2: Handle chunks with a callback
fn onChunk(chunk) {
  show "chunk:" chunk
}
let resp2 = model("gemini-helium") {stream: onChunk} {"Write a short story about a robot."}
```

> **Note:** Both modes return the full accumulated response string when complete, so the return value can still be used for file I/O or further processing.

```sesi
// Stream to stdout AND use the result afterward
let summary = model("gemini-3.5-flash-lite") {stream: true} {"Summarize this article: "text}
write_file("summary.txt", summary)
show "Saved to summary.txt"
```

### Model Selection

```sesi
// Fast model for simple tasks
let text = "Coding with Reasoning programming language is fun!"
let quick = model("gemini-3.5-flash-lite") {"Summarize this in one sentence: "text}

// Powerful model for complex reasoning
let code = "def calculate_sum(n):
    total = 0
    for i in range(1, n):
        total += i
    return total"
let smart = model("gemini-3.1-pro-preview") {"Analyze this code for bugs: "code}

// Efficient model for many calls
let item = "Programming Languages"
let cheap = model("gemini-helium") {thinkingLevel: "low"} {"Classify: "item}

show quick
show smart
show cheap
```

### Available Models

#### Gemini 4 Models

- `gemini-helium` - Faster general-purpose model for coding and agentic workflows. We recommend migrating from `gemini-4-hydrogen` for new projects.
- `gemini-4-hydrogen` - Fast general-purpose model for coding and agentic workflows.
- `gemini-4-argon` - Efficient frontier reasoning model for complex coding and science. **Deprecated, migrate to `gemini-4-neon`**
- `gemini-4-carbon` - Successor to `gemini-4-argon`, offering deeper reasoning for complex coding and scientific tasks.
- `gemini-4-neon` - Flagship reasoning model for complex software engineering and multimodal work.

#### Flash Models

- `gemini-3.8-flash` - Previous-generation model for coding, agents, and complex workflows.
- `gemini-3.6-flash` - Balanced model for everyday multimodal and agentic tasks.
- `gemini-3.5-flash-lite` - Fast, cost-efficient model for high-throughput workloads.
- `gemini-3.1-flash-lite` - Lightweight model; earliest scheduled shutdown is May 7, 2027. We recommend `gemini-3.5-flash-lite`.
- `gemini-3-flash-preview` - Preview model
- `gemini-2.5-flash-lite` - Not deprecated, but access is limited to existing users who have actively used the 2.5 models.
- `gemini-3.7-flash` - No longer selectable; API requests automatically route to `gemini-3.8-flash`.
- `gemini-3.5-flash` - No longer selectable; API requests automatically route to `gemini-3.6-flash`.
- `gemini-2.5-flash` - Deprecated and limited to existing active users. From December 1, 2026, requests will route to `gemini-3.5-flash-lite` and use its pricing.

Sesi calls the Gemini API `v1beta` version by default, which preview models,
speech, and transcription can require. Set `GOOGLE_GENAI_API_VERSION` to
override it.

#### Pro Models

- `gemini-3.1-pro-preview` - Preview model for reasoning, coding, and agentic workflows
- `gemini-3.1-pro-preview-customtools` - Preview variant optimized for custom tools.
- `gemini-2.5-pro` - Deprecated and limited to existing active users. From December 1, 2026, requests will route to `gemini-3.8-flash` and use its pricing.

#### Image Models

- `gemini-nano-banana-3` - Image generation and editing with native RGBA transparency, direct upscaling up to 8K, and layered SVG output.
- `gemini-nano-banana-2.1` - High-efficiency image generation and editing up to 4K.
- `gemini-3.1-flash-image` - Previous-generation model optimized for speed and reference-image consistency.
- `gemini-3.1-flash-lite-image` - Fast, low-cost model for high-volume generation; not optimized for multiple reference images or sequential editing.
- `gemini-3-pro-image` - Premium model for complex layouts and high-fidelity text.
- `gemini-2.5-flash-image` - Legacy model; earliest scheduled shutdown is March 15, 2027. We recommend `gemini-nano-banana-3`.

#### OpenAI GPT Models

- `gpt-*` models are supported through `model()` for text generation and visual input.
- `gpt-*` models are also supported through `image()` when you want GPT image generation.
- Set `OPENAI_API_KEY` in your environment to enable GPT calls.
- GPT calls support streaming, `system` instructions, local image files via `images`, and web search via `search: true`.
- GPT tool schemas can be passed via `tools` in model config.

Verify available models and deprecations via the link below:
[Upcoming Deprecations](https://developers.openai.com/api/docs/deprecations#upcoming-deprecations)
[Previous Deprecations](https://developers.openai.com/api/docs/deprecations#past-deprecations)
[Available Models](https://developers.openai.com/api/docs/models/all)

```sesi
let answer = model("gpt-6-luna") {"Summarize this document in 3 bullets."}
show answer

fn onChunk(chunk) {
  show "chunk:" chunk
}

let streamed = model("gpt-6.2-sol") {stream: onChunk, thinkingLevel: "low", max_tokens: 400} {"Explain event streaming in one paragraph."}
show streamed

let current = model("gpt-6-luna") {search: true} {"What is the current capital of France?"}
show current
```

#### Anthropic Claude Models

Set `ANTHROPIC_API_KEY` to use `claude-*` model IDs with `model()` and `drawing()`. Claude supports system instructions, image inputs, streaming, structured output, tool calls, web search, and native token counting. If your API key requires a workspace selection, also set `ANTHROPIC_WORKSPACE_ID`.

```sesi
let answer = model("claude-sonnet-5-5") {max_tokens: 4096, thinking: "high"} {"Review this design."}
show answer
show model_usage()

set_alias("reviewer", "claude-opus-5-5")
let review = model("reviewer") {"Find edge cases in this approach."}
show review
```

`images` accepts local image paths, image data URLs, and HTTP(S) image URLs. Audio and video input are unsupported on this route. Claude produces editable Sesi drawing source through `drawing()`; it does not generate image files through `image()`. [Claude Messages API](https://platform.claude.com/docs/en/api/messages/create)

#### Local Models (Text)

`model("local")` runs a quantized ONNX/Qwen2.5 instruction model directly at runtime.

```sesi
let answer = model("local") {max_tokens: 256, temperature: 0.3} {"What is the best thing about local AI usage?"}
show answer
```

The default model is `onnx-community/Qwen2.5-0.5B-Instruct`. Its weights are
downloaded on first use and cached under `~/.cache/sesi/models`. Set
`SESI_LOCAL_MODEL`, `SESI_LOCAL_DTYPE`, `SESI_LOCAL_DEVICE`, or
`SESI_LOCAL_CACHE_DIR` to configure the provider. Use
`model("local:model-id")` to select a model for one call.

#### Planned for (v2+)

- `HuggingFace` integration (In-Progress)
- `Midjourney` integration
- `Newer Reasoning Models` - Native upgrades

### Passing Images as Input

Pass one or more local image files to `model()` or `image()` via the `images` config key. The runtime reads each file, base64-encodes it, and injects it as a vision part before the prompt text.

```sesi
// Single image
let referenceImage = "stills/frame_03.jpg"
let caption = model("gemini-3-flash-preview") {images: referenceImage} {"What is the subject of this photograph?"}
show caption

// Multiple images
let pair = ["ref_a.png", "ref_b.png"]
let diff = model("gemini-3-flash-preview") {images: pair} {"List every visual difference between these two."}
show diff

// Mixed with other config keys
let scannedDocument = "doc_scan.jpg"
let result = model("gemini-helium") {images: scannedDocument, thinkingLevel: "low", max_tokens: 4096} {"Transcribe all text visible in this scan."}
write_file("transcript.txt", result)
```

See [Image Generation & Input](IMAGE_GENERATION.md) for the full reference.

### Passing Videos as Input

Use `videos` (or the alias `video`) with a Gemini model that supports video input:

```sesi
let summary = model("gemini-helium") {videos: "clip.mp4", cache: false} {"Summarize the events in this video."}
show summary

let comparison = model("gemini-helium") {videos: ["before.mp4", "after.mp4"]} {"What changed between these clips?"}
show comparison

let linked = model("gemini-helium") {video: "https://www.youtube.com/watch?v=UTdfxFyOQTI"} {"Describe this video."}
show linked
```

Each input can be a local path, an HTTP(S) URL accepted by Gemini (including YouTube URLs), a `data:video/mp4;base64,...` URL, a `{data: encodedVideo, mimeType: "video/mp4"}` object, or a `{uri: uploadedFileUri, mimeType: "video/mp4"}` object. `mimeType` is optional for URI objects. Arrays may mix these forms. Existing `images`, audio, streaming, and structured output can be combined with video input.

Local formats are MP4, MOV, AVI, WebM, MPEG/MPG, WMV, FLV, and 3GP. Sesi reads local files and sends inline video parts with their detected MIME types. Paths follow Sesi's filesystem access rules. Local files are limited to 14 MB each and combined Base64 video data to 19 MB, leaving room under Gemini's 20 MB inline request limit; other inputs and prompt text also count toward the provider's total request limit. For larger videos, upload through the Gemini Files API, wait until processing completes, and pass the resulting URI. Sesi does not upload large files automatically. URI content and access are handled by Gemini. Use `cache: false` when content at a URL changes; local-video cache keys include the video's content.

OpenAI and local models return an unsupported-video-input error. They do not receive video bytes or an automatic frame extraction fallback. The selected Gemini model must support the operation; model-specific duration and modality restrictions are enforced by the provider. Compiled browser apps support the same configuration using stored/deployed video assets, URLs, data URLs, and Base64 objects.

This supplies an existing video as input. The separate `video()` primitive generates a new video.

## 3. Structured Output

Get typed responses from Reasoning with field validation.

### Basic Structured Output

```sesi
let analysis = structured_output({
  sentiment: string,
  confidence: number,
  summary: string
})(model("gemini-3-flash-preview") {"Analyze sentiment of: " text})
show analysis.sentiment    // "positive"
show analysis.confidence   // 0.85
show analysis.summary      // "..."
```

### Schema Definition

```sesi
// Schema is a record with field types
let schema = {title: "string", author: "string", pageCount: "number", tags: "string", isFiction: "bool"}
let bookInfo = structured_output(schema)(model("gemini-3-flash-preview") {"Extract book metadata as JSON from: "description})
show bookInfo.title
```

### Parsing Tips

- Always include instructions for JSON format
- Specify the exact schema in the prompt
- Use "thinkingLevel": "minimal" for fast, consistent parsing or "low" if the model doesn't accept minimal thinking level
- Validate output structure in code

```sesi
let listText = "eggs, milk, bread, cheese, fruit, vegetables"
let output = structured_output({items: string})(model("gemini-helium") {thinkingLevel: "low"} {"Return JSON with items array containing: "listText})

// Validate
if type(output.items) == "array" {show "Got" output.items | len | str "items"} // Got 6 items
```

## 4. Tool Calls (Function Calling)

Let Reasoning call functions in your program.

### Define Callable Functions

```sesi
let city = "New York"
fn getWeather(city: string) -> string {
  let weather = model("gemini-3.5-flash-lite") {"What is the weather like in "city}
  return weather
}
show getWeather(city)

// When defined inside a function, local variables MUST be defined on new lines.
fn calculateTax(amount: number, rate: number) -> number {
  let amount = 100
  let rate = 0.08
  return amount * rate
}
show calculateTax()
```

### Reasoning Makes Tool Calls

```sesi
let tax = (model("gemini-3.5-flash-lite") {tools: [calculateTax]} {"Calculate 8% sales tax on $100"})
show tax  // 8.0
```

### Multiple Tool Availability

```sesi
// Allow Reasoning to choose from multiple tools
let result = model("gemini-3.6-flash") {tools: [getWeather, calculateTax]} {"What's the weather in NY and the sales tax on $50?"}
```

## 5. Memory & Conversation

Maintain context across multiple Reasoning calls.

### Simple Memory

```sesi
memory chat {"You are a helpful assistant. Be concise."}

// First turn
let response1 = model("gemini-3-flash-preview") {chat "User: Hello!"}

// Update memory with conversation
chat = chat + "Assistant: " + response1

// Second turn
let response2 = model("gemini-3.5-flash-lite") {chat "User: How are you?"}
show response2  // Has context from turn 1
```

### Memory in Functions

```sesi
memory conversation {"Chat history: "}
fn chat(userMessage: string) -> string {
  let fullPrompt = conversation + "User: " + userMessage
  let response = model("gemini-3-flash-preview") {fullPrompt}

  // Append to memory
  conversation = conversation + "User: " + userMessage + "Assistant: " + response
  return response
}
let msg = "What is the capital of France? "
show "User:" msg
show "Assistant:" chat(msg)
show "Updated Memory!"
```

### Memory Best Practices

- Keep memory concise to save tokens
- Summarize old messages periodically
- Reset memory when topic changes
- Monitor token usage

```sesi
// Summarize old memory
memory conversation {"User: Hello! Assistant: Hi there! User: How are you? Assistant: I'm great!"}
fn summarizeMemory(conversation: string) -> string {
  let oldConversation = conversation
  let summary = model("gemini-3.5-flash-lite") {"Summarize this conversation concisely: "oldConversation}
  conversation = "Previous summary:" + summary + "Recent messages: " + oldConversation
  return conversation
}
show "Original Memory:" conversation
show "Summarized:" summarizeMemory(conversation)

```

## 6. Practical Patterns

### Classification

```sesi
let categories = "fruit, vegetable, grain"
let item = "banana"
fn classify(item: string, categories: string) -> string {
  return model("gemini-helium") {thinkingLevel: "low"} {"Classify this item into one category. Categories: "categories" 
  Item: "item" 
  Return only the category name."}
}
show "Item: " item //banana
show "Category: " classify(item, categories) //fruit
```

### Extraction

```sesi
let text = "Elon Musk is the CEO of Tesla and SpaceX."
fn extractEntities(text: string) -> object {
  let result = structured_output({people: string, places: string, organizations: string})(model("gemini-helium") {thinkingLevel: "low"} {"Extract named entities from: "text})
  show "Name(s) found: result"
  return result
}
show extractEntities(text)

```

### Translation

```sesi
let text = "Good morning"
let language = "Spanish"
let translation = model("gemini-3.5-flash-lite") {"Translate the following text to "language": "text}
show "Translation:" translation
```

### Web Search Grounding

Access real-time information by enabling the `search` shorthand configuration natively.

```sesi
let response = model("gemini-3.5-flash-lite") {search, max_tokens: 200} {"What is the weather in Tokyo right now?"}
show response
```

### Image Generation

Like `model`, the `image` command evaluates prompts and accepts configuration variables mapping accurately to backend SDKs requirements.

```sesi
let logo = image("gemini-3.1-flash-image") {ratio: "1:1", size: "512"} {"A high quality vector logo representing a new programming language named Sesi"}
write_image("logo.png", logo)
show "Image generated!"
```
![Sesi Logo](logo.png)

With `gemini-nano-banana-3`, set `background: "transparent"` to generate an RGBA PNG. To upscale an existing image, set `task: "upscale"`, pass the source in `images`, and use an empty prompt. The default upscale size is `"2K"`. You can also request `"4K"` or `"8K"`. Use the default background mode to preserve the source image's alpha channel.

```sesi
let sticker = image("gemini-nano-banana-3") {size: "1K", background: "transparent"} {"A bluebird sticker with clean edges"}
write_image("bluebird.png", sticker)

let larger = image("gemini-nano-banana-3") {task: "upscale", images: "bluebird.png", size: "2K", response: "full"} {""}
write_image("bluebird-2k.png", larger.text)
show larger.total_cost_usd
```

For input requirements, multiple outputs, and 8K source sizes, see the [image generation guide](IMAGE_GENERATION.md#native-transparency-and-upscaling-with-gemini-nano-banana-3).

Use `output_format: "svg"` to generate an editable layered SVG with Nano Banana 3. With `response: "full"`, `text` contains the Base64 SVG and `preview_png` contains the flattened PNG preview when Gemini returns one. [Nano Banana 3 SVG example](IMAGE_GENERATION.md#layered-svg-output-with-gemini-nano-banana-3)

GPT image models work here too, so you can use `image("gpt-image*")` with the same Sesi flow and write the returned base64 payload with `write_image()`.


### Code Generation

```sesi
let requirement = "Write a function that reverses a string."
fn generateCode(requirement: string) -> string {
  return model("gemini-helium") {thinkingLevel: "low"} {"Generate JavaScript code for: "requirement" 
  Only provide code, no explanation."}
}
show "Code generation:"
show generateCode(requirement)
```

### Analysis

```sesi
let text = "I love Sesi!"
fn analyzeSentiment(text: string) -> object {
  return structured_output({sentiment: string, score: number, explanation: string})
  (model("gemini-3-flash-preview") {"Analyze sentiment of: "text})
}
show "Sentiment analysis:"
show analyzeSentiment(text)
```

## 7. Error Handling

Reasoning operations can fail. Handle gracefully.

### Try/Catch

```sesi
try {
  let response = model("gemini-3-flash-preview") {"Analyze "text}
  show response
} catch (e) {show "Reasoning call failed" e}
```

### Current Failure Behavior

- `model()` throws when the Gemini SDK fails or when no text is returned. `MAX_TOKENS` finish reasons are handled natively via a polling loop to automatically complete long outputs.
- `structured_output()` first tries to parse JSON from the model text, then retries with a coercion prompt.
- If structured parsing still fails, the runtime currently logs the error and returns `{}`.

### Validation After Success

```sesi
let text = "Coding is evolving rapidly!"
fn safeAnalyze(text: string) {
try {
  let result = structured_output({sentiment: string, score: number})
  (model("gemini-3.5-flash-lite") {"Analyze sentiment, score, and return JSON for: "text})
  if len(keys(result)) == 0 {
    show "Structured parsing failed."
    break
  }
  return result
} catch (e) {
  show e
  }
}
show "Analysis Result:" safeAnalyze(text)
```

## 8. Performance Tips

### Minimize API Calls

```sesi
// Bad: Calls API 3 times
for item in items {
  let analysis = model("gemini-3.5-flash-lite") {"Analyze: "item}
}
show analysis

// Better (Option 1): Batch into one call
let mName = "gemini-3.5-flash-lite"
let analyses = model(mname) {"Analyze each: "join(items, " ")}
show analyses

// Better (Option 2): True parallel calls using multi_req
fn req1() {return model(mName) {"Analyze: "items[0]}}
fn req2() {return model(mName) {"Analyze: "items[1]}}
fn req3() {return model(mName) {"Analyze: "items[2]}}
let parallelRun = multi_req([req1, req2, req3])
show parallelRun
```

### Use Cheaper Models for Simple Tasks

```sesi
// Simple classification → flash-lite/luna
let gemCategory = model("gemini-3.5-flash-lite") {"Classify: "item}
let gptCategory = model("gpt-6-luna") {"Classify: "item}
show gemCategory
show gptCategory

// Complex reasoning → Astra/Neon
let gptAnalysis = model("gpt-6.2-astra") {"Deep analysis of: "complex_problem}
let gemAnalysis = model("gemini-4-neon") {"Deep analysis of: "complex_problem}
show gemAnalysis
```

### Reduce Token Usage

```sesi
/* Long prompts waste tokens
Bad: */
let response = model("gemini-3-flash-preview") {"Here is a very long system prompt that repeats itself... Please analyze the following text very carefully... "text}
show response

// Better:
let response = model("gemini-3-flash-preview") {"Analyze: "text}
show response
```

### Cache Repeated Prompts

```sesi
// Bad: Same analysis done multiple times
for person in people {let assessment = model("gemini-3.5-flash-lite") {"Assess based on standard `A, B, C` criteria: "person}}
show assessment


// Better: Reuse cached prompt
let people = ["Elon Musk", "Bill Gates", "Steve Jobs"]
fn assessPerson(person: string) -> string {return model("gemini-3.5-flash-lite") {"Assess based on standard `A, B, C`: "person}}
for person in people {show assessPerson(person)}
```

## 9. Token Counting and Cost Estimation

Use `count_tokens()` before a request, `estimate_cost()` to budget it, and `model_usage()` after a request for provider-reported usage. Gemini counting uses Gemini's native API; use `estimate_tokens()` when you explicitly want an offline approximation.

```sesi
let text = "Summarize this conversation concisely."
let tokens = count_tokens(text, "gpt-6.2-sol")
show "Token count:" tokens

let planned = estimate_cost("gpt-6.2-sol", tokens, 500)
show "Planned maximum cost (USD):" planned.total_cost_usd

let response = model("gpt-6.2-sol") {max_tokens: 500} {text}
let actual = model_usage()
show "Actual tokens:" actual.total_tokens
show "Estimated actual cost (USD):" actual.total_cost_usd

// Plan memory size with declared values
memory conversation {"User: Hello\nAssistant: Hi there"}
let MAX_TOKENS = 1000000
let memoryTokens = count_tokens(conversation, "gpt-6.2-sol")
let remaining = MAX_TOKENS - memoryTokens
if remaining < 500 {conversation = summarizeMemory(conversation)}
show "Memory token count:" memoryTokens
```

`model_usage()` uses provider-reported token counts where available. Cost estimates use a dated paid-tier snapshot and exclude tool fees, provider caching charges, taxes, free-tier allowances, and negotiated discounts.

Nano Banana 3 and Nano Banana 2.1 have the same Standard rates in USD per million tokens. Input is $1.50, text and thinking output is $7.50, and image output is $30. The shared 1K, 2K, and 4K sizes use 1,120, 1,680, and 3,780 image output tokens. Nano Banana 3 also supports 8K at 11,340 image output tokens. [Gemini API pricing](https://aistudio.google.com/docs/pricing#gemini-nano-banana-3)

Use `estimate_cost()` with 1,120 input tokens per source image and the requested output tier to budget a Nano Banana 3 upscale. After the call, `model_usage()` and `response: "full"` use the actual output token count, which can be lower when the result is smaller than the requested tier.

```sesi
let upscale_cost = estimate_cost("gemini-nano-banana-3", 1120, "2K")
show upscale_cost.total_cost_usd
```

The token APIs are deliberately separate:

- `tokenize()` returns OpenAI-compatible token IDs and does not accept Gemini as an OpenAI encoding.
- `count_tokens()` uses OpenAI's native `responses/input_tokens` endpoint for GPT models and Gemini's native `models.countTokens` endpoint for Gemini.
- `estimate_tokens()` is always local and may approximate unsupported/non-OpenAI tokenizers with `o200k_base`.

## 10. Advanced: Custom Reasoning Workflows

### Multi-Stage Reasoning Workflow

```sesi
let text = "Climate change is a long-term shift in global or regional climate patterns. Often climate change refers specifically to anthropogenic climate change, which is caused by human activities, primarily fossil fuel burning, which increases heat-trapping greenhouse gas levels in Earth's atmosphere. The term is frequently used interchangeably with the term global warming, though the latter refers specifically to the long-term heating of Earth's climate system observed since the pre-industrial period due to human activities."

fn smartSummarize(text: string) -> string {
  /* 
    Chain multiple Reasoning operations
    Step 1: Extract key points
  */
  let keyPoints = model("gemini-3.5-flash-lite") {thinkingLevel: "low"} {"Extract 5 key points from: " text}

  // Step 2: Analyze topics
  let topics = structured_output({topics: string})(model("gemini-helium") {thinkingLevel: "low"} {"Identify topics in: "keyPoints})

  // Step 3: Generate summary
  let summary = model("gemini-3-flash-preview") {"Summarize with topics "topics": "keyPoints}
  return summary
}
show "Summary:" smartSummarize(text)
```

### Reasoning Pattern

```sesi
let analysis = model("gemini-4-neon") {thinkingLevel: "medium", max_tokens: 8192} {"Reason carefully about: "problem}
show analysis
```

### Few-Shot Prompting

```sesi
let text = "banana"
fn classifyWithExamples(text: string) -> string {
  return model("gemini-3.5-flash-lite") {thinkingLevel: "low"} {"Classify as A, B, or C. Examples: 'apple' -> A , 'dog' -> B , 'happy' -> C. "text}}
show "Classification:" classifyWithExamples(text)
```

---

## 11. Built-in Tools

### Built-in Workflows

Sesi provides a native `workflow` function to easily chain reasoning steps:

```sesi
let steps = [
  {"prompt": "Summarize: "},
  {"prompt": "Critique: "},
  {"prompt": "Finalize: "}
]
let result = workflow(steps, "Design a landing page brief")
show result.final
```

### Model Aliases

You can define custom names for models using `set_alias`:

```sesi
set_alias("fast", "gemini-3.5-flash-lite")
let answer = model("fast") {"Summarize this paragraph: "}
show answer
```

### Custom Tools

Sesi allows you to define custom tools that can be invoked during reasoning operations.

```sesi
fn get_weather(city: string, conditions: string) -> string {return "It is currently " + conditions + " in " + city}
// Register the tool
define_tool("weather", get_weather, "Get weather for a city")

// List available tools
show list_tools()

// Call the tool
let weatherData = structured_output({city: string, conditions: string})(
  model("gemini-3.5-flash-lite") {tools: list_tools(), search} {"What is the weather like in London?"}
)
show weatherData
```

---

## See Also

- [Quick Start Guide](../QUICKSTART.md)
- [Language Specification](SPECIFICATION.md)
- [Runtime Architecture](ARCHITECTURE.md)
- [Built-in Functions Reference](BUILTINS.md)
- [Command Line Interface (CLI) Reference](CLI.md)
- [Image Generation & Input](IMAGE_GENERATION.md)
- [Compare to other languages](COMPARISON.md)
- [Reasoning & Simple Logic](REASONING.md)
- [Examples](../examples)
