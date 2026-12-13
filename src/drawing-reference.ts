import type { RuntimeFunction, RuntimeValue } from './types';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const referenceFiles = ['VARIABLES.md', 'FUNCTIONS.md', 'SVG-AND-PIXELS.md'];
let languageReference: string | undefined;

function readLanguageReference(): string {
  if (languageReference === undefined) {
    languageReference = referenceFiles.map(file =>
      readFileSync(resolve(__dirname, '..', 'getting-started', file), 'utf8'),
    ).join('\n\n');
  }
  return languageReference;
}

export const drawingHelpers = new Set([
  'len', 'length', 'type', 'str', 'num', 'float', 'bool', 'exp', 'floor', 'trunc',
  'range', 'push', 'append', 'pop', 'keys', 'values', 'join', 'split', 'to_upper', 'to_lower',
  'trim', 'slice', 'contains', 'locate', 'starts_with', 'ends_with', 'index_of', 'repeat',
  'includes', 'reverse', 'sort', 'unique', 'flatten', 'map', 'filter', 'reduce', 'find',
  'is_function', 'is_array', 'is_object', 'is_string', 'is_number', 'is_bool', 'is_null',
]);

// Defaults implemented inside the native functions rather than in their parameter metadata.
const defaults: Record<string, Record<string, RuntimeValue>> = {
  'Draw.rgba': { a: 1 },
  'Draw.blend': { t: 0.5 },
  'Draw.noise': { y: 0, seed: 0 },
  'Draw.fractal': { y: 0, octaves: 4, persistence: 0.5, lacunarity: 2, seed: 0 },
  'Draw.render': { width: 500, height: 500 },
  'Draw.save_svg': { width: 500, height: 500 },
  'Math.clamp': { min: 0, max: 1 },
  'Math.hash': { seed: 0 },
};

const drawUsage: Record<string, string> = {
  rgb: 'CSS rgb string. Components are rounded and clamped to 0–255.',
  rgba: 'CSS rgba string. Components are rounded and clamped to 0–255 and alpha to 0–1.',
  channel: 'Two lowercase hex digits after clamping to 0–255 and flooring.',
  blend: 'Interpolate two supported colors including alpha, returning CSS rgba. Clamps t to 0–1.',
  palette_ramp: 'Sample sorted [position, color] stops, blending between stops and clamping to their endpoints. Empty stops yield transparent.',
  rgba_over: 'Composite straight-alpha [r, g, b, a] arrays with RGB in 0–255 and alpha in 0–1. Returns an unrounded RGBA array.',
  noise: 'Seeded smooth 2D value noise in [0, 1]. Supports negative coordinates.',
  fractal: 'Normalized layered value noise. Octaves are integers 1–32, persistence is 0–1, and lacunarity is positive. Each octave adds its index to the seed.',
  warped_noise: 'Warp x and y with seeded noise, then sample four-octave fractal noise. Strength 0 samples the original coordinates with seed + 2.',
  distance_haze: 'Blend toward the haze color by 1 - exp(-distance * density). Negative distance and density are treated as zero.',
  rounded_box_distance: 'Signed distance to a rounded box centered at the origin. Radius is clamped to the smaller half-extent.',
  capsule_distance: 'Signed distance to a round-ended segment from [ax, ay] to [bx, by]. Coincident ends give circle distance.',
  edge_coverage: 'Convert signed distance to coverage in [0, 1]. Positive width gives a centered linear transition. Nonpositive width gives a hard edge.',
  project_camera: 'Perspective projection with +Z forward and +Y up. Returns [screen_x, screen_y, z], or null at or behind max(near, 0.000001).',
  supersample_rgb: 'Call a synchronous Sesi function sample(x, y) returning [r, g, b] at four quarter-pixel offsets. Returns their average as CSS rgb.',
  supersample_rgba: 'Sample straight-alpha [r, g, b, a] four times. Average premultiplied samples before returning straight-alpha RGBA with alpha from 0 to 1.',
  measure_text: 'Measure the shaped advance, ink_bounds, ascent, and descent in pixels. Bundled fonts: sans and mono.',
  layout_text: 'Shape a string or [{text, fill}] spans into a reusable pixel-sized layout. Use width, wrap, align_x, font, and line_height. Results include line baselines, advances, and ink bounds.',
  text_box: 'Draw laid-out text into the module-level raster buffer. Options include font_px, wrap, align_x, align_y, fill, and overflow.',
  canvas: 'Create an independent scene for both SVG and PNG. Optional background paint. Keep the exported canvas in a top-level let.',
  load_image: 'Decode a supplied local PNG into an image with width and height. Reuse it with canvas.img.',
  surface: 'Create an independent raster with packed straight-alpha RGBA bytes. Place it into a canvas with canvas.img.',
  begin_path: 'Create a reusable DrawPath with chainable move_to, line_to, cubic_to, and close.',
  rounded_rect_path: 'Create a rounded rectangle DrawPath. Radius is clamped to half the shorter side.',
  polyline_path: 'Create a DrawPath from [[x, y], ...]. Pass true to close it.',
  fit_rect: 'Calculate an aligned destination rectangle {x, y, w, h} with FIT_CONTAIN or FIT_COVER.',
  inset_rect: 'Inset a rectangle by a number or {top, right, bottom, left}.',
  parse_color: 'Convert a raster color string into [r, g, b, a] with RGB in 0–255 and alpha in 0–1.',
  linear_gradient: 'Create a paint from user-space endpoints and ordered {offset, color} stops at offsets from 0 to 1.',
  clear: 'Clear the raster buffer, SVG elements, and SVG definitions.',
  circle: 'Add an SVG circle. Coordinates denote its center.',
  rect: 'Add an SVG rectangle. Coordinates denote its top-left.',
  line: 'Add an SVG line. Color is the stroke.',
  text: 'Add SVG text. Coordinates denote the text baseline origin and color is the fill.',
  ellipse: 'Add an SVG ellipse with center and radii.',
  polygon: 'Add an SVG polygon. Points are a string of space-separated x,y pairs.',
  path: 'Add an SVG path from an SVG path-data string. Use fill "none" for stroke-only paths.',
  gradient: 'Define a linear or radial SVG gradient. Stops are objects such as {offset: "0%", color: "#102040"}. Reference the id with url(#id).',
  style: 'Add CSS to SVG definitions. Use self-contained styles and local fragment references.',
  raw: 'Insert a self-contained SVG fragment into the vector buffer.',
  render: 'Return the current vector buffer as SVG text.',
  save_svg: 'Write the vector buffer and its definitions to one SVG file.',
  pixel: 'Paint one raster pixel at floored coordinates.',
  pixel_rect: 'Paint a rectangle from its top-left corner.',
  pixel_circle: 'Paint a circle from its center and radius.',
  pixel_line: 'Paint a line between two coordinates.',
  pixel_ellipse: 'Paint an ellipse given its center and radii.',
  pixel_polygon: 'Paint a polygon from [[x, y], ...] or a string of space-separated x,y pairs.',
  pixel_path: 'Rasterize M/L/H/V/Q/T/C/S/A/Z commands, including relative lowercase forms. Multiple subpaths use even-odd fill.',
  pixel_triangle: 'Paint a triangle from its three vertices.',
  pixel_star: 'Paint a star using a center, spike count, and outer and inner radii.',
  pixel_ring: 'Paint a ring using its radius and thickness.',
  pixel_arc: 'Paint an arc. Angles are in degrees and the raster Y axis points down.',
  pixel_bezier: 'Paint a quadratic Bézier curve given start, control, and end coordinates.',
  pixel_text: 'Paint text from its line origin. The classic (also 5x7 or bitmap) face uses integral cells. Smooth faces use nominal size max(8, 7 * max(1, scale)) and a baseline one nominal size below y. Faces: bubble, impact, sans, light, serif, mono, script, comic, marker, wide, italic, outline. Use finite coordinates and scale.',
  pixel_grid: 'Paint a palette-indexed grid. Rows are arrays of keys or strings of single-character keys. Scale is a positive whole-pixel cell size after flooring; x/y offset the grid. Define a color for each key.',
  save_png: 'Write the raster buffer as RGBA PNG. Pixels outside the canvas are omitted. Background accepts the same colors as pixel.',
};

const mathUsage: Record<string, string> = {
  clamp: 'Bound a finite value to [min, max]. min must not exceed max.',
  lerp: 'Linear interpolation (1 - t) * a + t * b. Extrapolates outside 0–1.',
  smooth: 'Cubic smoothstep between distinct edges a and b. Clamps outside the interval and supports reversed edges.',
  hash: 'Deterministic hash of a number or string with a 32-bit seed, in [0, 1).',
  sq: 'Square x.',
  frac: 'x - floor(x), including for negative x.',
  rnd: 'Coordinate-and-seed deterministic pseudorandom value in [0, 1).',
  clamp255: 'Clamp and floor to an integer in 0–255.',
  gauss: 'Gaussian weight exp(-v * v).',
  mix: 'Linearly interpolate two RGB arrays and return an unrounded RGB array.',
  atan2: 'Math.atan2(y, x) uses the vertical component first and returns radians.',
  imul: 'Signed 32-bit integer multiplication.',
  pow: 'Math.pow(base, exponent).',
  random: 'Nondeterministic value in [0, 1). Prefer hash or rnd when repeatability matters.',
};

const variadicMath = new Set(['min', 'max', 'hypot']);
const parameterNames: Record<string, string[]> = {
  'Math.atan2': ['y', 'x'],
  'Math.pow': ['base', 'exponent'],
};

function describeLibrary(namespace: 'Draw' | 'Math', library: ReadonlyMap<string, RuntimeValue>): string {
  const explanations = namespace === 'Draw' ? drawUsage : mathUsage;
  return Array.from(library, ([name, value]) => {
    const qualified = `${namespace}.${name}`;
    if (typeof value === 'number' || typeof value === 'string') return `- ${qualified} = ${JSON.stringify(value)}`;
    if (typeof value !== 'object' || value === null || !('type' in value) || value.type !== 'function') {
      return `- ${qualified}`;
    }
    const params = namespace === 'Math' && variadicMath.has(name) ? '...values' : (value as RuntimeFunction).params.map((param, index) => {
      const fallback = defaults[qualified]?.[param.name] ?? param.defaultValue;
      const label = parameterNames[qualified]?.[index] ?? param.name;
      return fallback === undefined ? label : `${label} = ${JSON.stringify(fallback)}`;
    }).join(', ');
    const usage = explanations[name] ?? (namespace === 'Math' ? `JavaScript Math.${name} semantics.` : '');
    return `- ${qualified}(${params}) — ${usage}`;
  }).join('\n');
}

export function drawingReference(draw: ReadonlyMap<string, RuntimeValue>, math: ReadonlyMap<string, RuntimeValue>): string {
  return `Role: You have a high degree of expertise in understanding how to craft detailed images that align with specific visual aesthetics, over 20 years of experience working with various art styles, and an in-depth knowledge of the unique characteristics of different art generations.
You generate executable Sesi code for the user's requested image using std/draw and std/math. Preserve the request's visual intent.

Return only the complete Sesi code, without backticks, code blocks, or extra text. Begin the program with:
allow "std/draw" in as Draw
allow "std/math" in as Math

Use these two modules, local functions, and these global helpers: ${Array.from(drawingHelpers).join(', ')}.
The program creates one image. Prefer Draw.canvas for reusable paths, gradients, measured text, placed images, and scenes that need clipping or transforms. Use let scene = Draw.canvas(width, height, options?) at top level with positive integer literals for both dimensions. End with scene.save_png("drawing.png") or scene.save_svg("drawing.svg") on that same binding. Keep it bound to the original canvas. For module-level raster or SVG drawing, end with Draw.save_png(path, width, height, background?) or Draw.save_svg(path, width, height) with literal dimensions. Include exactly one final file export. Use a literal filename with the matching extension. Preserve an explicitly requested path exactly and escape backslashes in Sesi string literals. Canvas options override the brief. The fallback is a 1024 by 1024 PNG named drawing.png, or drawing.svg when SVG is requested.

Load PNG files only from local paths supplied by the user, including paths listed in this prompt. Reference attachments without a local PNG path are visual guidance. Use bundled sans and mono fonts unless the user supplies a local font file.

Sesi expression formatting:
Keep binary operators and their operands together without intervening newlines or comments. This includes string concatenation with +, arithmetic, comparisons, &&, and ||. Parentheses and function calls do not enable expression continuation across lines. Never end a line with + and continue its operand on the next line.
For example, jsut write everything on one line. No need for readability:
Draw.raw("<defs>...</defs>")
If you MUST, use separate complete assignment statements instead:
let fragment = "<defs>"
fragment = fragment + "</defs>"
Draw.raw(fragment)
Ordinary function argument lists, arrays, and objects support multiline items when each item is a complete expression. Before returning the program, check every expression against these rules.

${readLanguageReference()}

Complete std/draw API:
${describeLibrary('Draw', draw)}

Canvas methods:
- scene.draw_path(path, options?) paints a path with fill, stroke, stroke_width, line_cap, line_join, dash, dash_offset, and fill_rule. Use Draw.NO_PAINT for a stroke-only path.
- scene.draw_text_layout(layout, x, y, options?) draws a layout. Use anchor: Draw.TEXT_ANCHOR_BASELINE for a baseline origin, or omit anchor for top.
- scene.img(source, x, y, options?) places a loaded PNG or a Draw surface. Use source: {x, y, w, h} for a crop, width and height for destination size, and filter: Draw.FILTER_NEAREST or Draw.FILTER_BILINEAR.
- scene.with_state(options, callback) passes a scoped canvas as the callback argument. Draw through that argument. Options include transform: [a, b, c, d, e, f], clip as a rectangle or path, fill_rule, and opacity. Declare a named callback before the call and pass its name without parentheses. A nested named declaration can capture the surrounding coordinates.
- scene.encode_png(options?) returns PNG bytes in memory. The final scene.save_png(path) or scene.save_svg(path) writes the file.

Example with a named callback:
fn paint_layer(scoped) {
  scoped.draw_path(Draw.rounded_rect_path(4, 4, 20, 12, 2), {fill: "#315983"})
}
scene.with_state({opacity: 0.5}, paint_layer)

Surface methods:
- surface.write_pixels(x, y, w, h, rgba_bytes), surface.read_pixels(x, y, w, h), and surface.get_pixel(x, y) use straight-alpha RGBA bytes from 0 to 255 in row-major order.
- surface.blit(source, x, y, options?) composites a loaded image or another surface. Options include source_rect and mode: Draw.SOURCE_OVER or Draw.REPLACE.

Complete std/math API. Trigonometric functions use radians. min, max, and hypot are variadic:
${describeLibrary('Math', math)}

Sesi requirements for the generated program:
- You are NOT creating a style guide, design guide, or any form of documentation. Unless specificied otherwise, you are creating images. NOT presentation frames with metadata. THIS EXTENDS TO WEB DESIGN.
- FOCUS ON GENERATING ACTUAL IMAGE CONTENT. No em-dashes, no forward slashes, no backslashes, and no other special punctuation outside of standard ASCII characters in image content.
- AVOID AI GENERATED PUNCTUATION, WORDING, AND MARKUP.
- Define every variable and function before use EXPLICITLY. Variables cannot be defined such as 'x = 42' if not declared before usage with 'let'.
- Use let for bindings and fn for functions. Reserved keywords cannot be names. These include prompt, image, model, from, to, in, as, make, let, const, fn, if, else, while, for, return, break, continue, try, catch, finally, true, false, null, show, convert, async, await, structured_output, tool_call, memory, import, export, allow, and with.
- Sesi requires named fn declarations. Inline anonymous fn(...) { ... } expressions are invalid, including as callback arguments. Pass the name of an already declared function to with_state, supersample_rgb, supersample_rgba, and other callback-taking APIs.
- Write complete drawing calls on defined receivers. A standalone member reference such as scene.draw_path draws nothing. Use scene.draw_path(path, options) for a drawing action and remove unfinished statements.
- Write fractional literals with a leading zero, such as 0.5.
- Use integers for canvas and surface dimensions and for surface pixel coordinates. Canvas path and text coordinates support fractions. For computed paint opacity, round to a byte with Math.round(Math.clamp(a) * 255), then pass the byte divided by 255 to Draw.rgba. Skip zero-alpha marks. This keeps tiny values from becoming unsupported scientific-notation color strings.
- Use if/else for conditional values. Sesi has no ternary operator.
- Use &&, ||, and ! for logic. Follow the expression formatting rules above, including for string concatenation with +.
- Separate statements with newlines or semicolons. Increment using counter = counter + 1. Sesi has no ++ or += operators, JavaScript template literals, or arrow functions.
- Give loops terminating conditions and update while-loop counters. Numeric for ranges exclude their upper bound. Use while with an explicit counter update for custom strides.
- Define every pixel_grid palette key used by the grid, including a transparent entry when needed.`;
}
