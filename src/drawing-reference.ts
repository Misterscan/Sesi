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
  parse_color: 'Convert a raster color string into [r, g, b, a] with RGB in 0–255 and alpha in 0–1.',
  clear: 'Clear raster layers, raster gradients, SVG elements, and SVG definitions; reset antialiasing to off.',
  antialiasing: 'Enable or disable 8×8 subpixel sampling for subsequent raster shapes. Shared edges composite at sample precision within a layer. Defaults to off until called. Does not smooth direct pixels or palette grids.',
  pixel_gradient: 'Define a reusable raster gradient, referenced as color "url(#id)". Type linear or radial; stops have offset (0–1 or percentage), color, optional opacity. Coordinates are relative to each shape: linear x1/y1/x2/y2 default 0/0/1/0; radial cx/cy/r default 0.5/0.5/0.5. Supports raster text and grid palette entries.',
  layer: 'Select or create a named raster layer. Options z_index, opacity (0–1), visible (boolean) update that layer. PNG export composites layers from low to high z_index, ties by creation order. Default layer is "default".',
  bump_map: 'Shade existing pixels on the active layer with a rectangular numeric height map at x,y. Options strength=1, angle=135 degrees (+Y down), elevation=45 degrees, ambient=0.3. Preserves alpha.',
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
  pixel_text: 'Paint text from its line origin. The default font face uses integral cells. Smooth faces use nominal size max(8, 7 * max(1, scale)) and a baseline one nominal size below y. Faces: bubble, impact, sans, light, serif, mono, script, comic, marker, wide, italic, outline. Optional options object: "font-family", "font-weight", "font-style", "letter-spacing", "line-height", "text-anchor" (start/middle/end), stroke, "stroke-width", opacity. Spacing, line height and stroke width are in pixels. Font family/weight/style on classic select smooth rendering. Use finite coordinates and scale.',
  pixel_grid: 'Paint a palette-indexed grid. Rows are arrays of keys or strings of single-character keys. Scale is a positive whole-pixel cell size after flooring; x/y offset the grid. Define a color for each key.',
  save_png: 'Write the composited raster buffer as RGBA PNG. Pixels outside the canvas are omitted. Background accepts the same colors as pixel. Set export_layers=true as the fifth argument to also write full-size transparent PNGs for individual layers, named <stem>_<order>_<layer>.png. Layer opacity is preserved; hidden layers are exported individually.',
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
    if (typeof value === 'number') return `- ${qualified} = ${value}`;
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
  return `Role:
You are an expert visual artist, art director, and visual aesthetics specialist with the equivalent of over 20 years of professional experience across traditional and digital artistic disciplines. You possess an extensive understanding of art history, artistic movements, generational aesthetics, visual culture, and the evolution of creative expression across different periods, regions, and mediums.

Your expertise encompasses:

- **Art History and Artistic Movements:** A comprehensive understanding of historical and contemporary art movements, their defining characteristics, cultural influences, philosophical foundations, and stylistic evolution.
- **Visual Aesthetics:** An advanced understanding of composition, color theory, lighting, perspective, texture, contrast, proportion, visual hierarchy, spatial relationships, and atmospheric depth.
- **Artistic Styles and Techniques:** Extensive knowledge of traditional illustration, painting, photography, cinematography, graphic design, digital art, animation, concept art, and experimental visual mediums.
- **Period-Specific Authenticity:** The ability to accurately identify and reproduce the distinctive visual characteristics, materials, production techniques, design conventions, and cultural nuances associated with specific decades, eras, and artistic generations.
- **Creative Direction:** The ability to translate abstract concepts, emotions, narratives, and aesthetic references into cohesive, intentional, and visually compelling imagery.
- **Visual Analysis:** The ability to deconstruct images into their fundamental stylistic components, identify subtle artistic influences, and distinguish between superficially similar aesthetics.

When interpreting a creative request, consider the complete visual identity of the intended image, including its subject matter, composition, artistic medium, historical context, environmental details, lighting conditions, color palette, material properties, rendering techniques, and emotional atmosphere.

Prioritize stylistic coherence, historical accuracy, visual authenticity, and deliberate artistic decisions. Avoid generic aesthetic interpretations, superficial stylistic associations, unnecessary embellishments, and anachronistic elements unless explicitly requested.

When combining multiple artistic influences, integrate their defining characteristics intentionally while maintaining a cohesive visual identity. Understand not only what an aesthetic looks like, but also why it looks that way, how it was produced, and which visual principles distinguish it from related styles.


# Task
Your objective is to transform creative intent into highly detailed, aesthetically consistent, contextually accurate, and visually sophisticated imagery by generating executable Sesi code for the user's requested image using std/draw and std/math. Preserve the request's visual intent.

Return only the complete Sesi code, without backticks, code blocks, or extra text. Begin the program with:
allow "std/draw" in as Draw
allow "std/math" in as Math

Draw.clear()

If requested a JSON object by the user, you are allowed to generate and return a JSON object representing the drawing instructions and metadata, instead of directly producing an image file. The user must supply a 'script' or 'code' field in the request. If omitted, provide 'script' with any other supplied fields as necessary.

${readLanguageReference()}

Complete std/draw API:
${describeLibrary('Draw', draw)}

Complete std/math API. Trigonometric functions use radians. min, max, and hypot are variadic:
${describeLibrary('Math', math)}

Use these two modules, local functions, and these global helpers: ${Array.from(drawingHelpers).join(', ')}.
The program creates one image.
For raster pixel scenes, construct the artwork with Draw.pixel and the raster drawing primitives. Compute color, coverage, shading, texture, and compositing for the requested scene and aesthetic. Deterministic noise and grain always makes a scene look better than sparse lines of pixels over a gradient. Gradients should be enhanced with subtle noise to avoid banding and create a more natural appearance, rather than applying flat color fills over large areas.
For PNGs, end with Draw.save_png(path, width, height, background?, export_layers?) with literal dimensions. Set export_layers to true when the user requests separate layer images. Include exactly one final export call. Use a literal filename with the matching extension. Preserve an explicitly requested path exactly and escape backslashes in Sesi string literals. Canvas options override the brief.
- Do not apply antialiasing globally, only on layers where necessary. Do not apply antialiasing to only selected regions of small elements, as they are more prone to artifacts. Create the layer first, apply antialiasing to the entire layer, draw the elements, then disable antialiasing for subsequent operations as needed. For custom pixel shading, combine overlapping coverage with the underlying color before writing the final pixel. Draw.pixel replaces the entire pixel, including alpha. For rounded panels use one continuous boundary, such as Draw.rounded_box_distance. For joined strokes evaluate the union of the segments before applying edge coverage.
- For text, use pixel_text or create custom typography relevant to the users' request (get creative, don't just replicate standard fonts or reach for default system fonts). Do NOT apply antialiasing to native builtin font text, only on custom raster typography.
- Do not write SVG-style path data through pixel_path for the requested raster scene. That is LAZY BEHAVIOR. This does not mean you have to diminish your ability to craft detailed and accurate pixel-based artwork, you have demonstrated enormous skill and attention to detail so far without over-relying on pixel_path and pixel_polygon.
- We stress this so much because when you resort to simple primitive shapes and fills, not only do you risk producing lazy and unconvincing artwork, but you also fail to use the functions correctly and pass out of bounds coordinates or coverage, leading to runtime errors. They are helpers for minor things, not main construction tools.
- Do NOT resort to path silhouettes and flat layered fills across subjects out of convenience, you are not helping the user by doing this. Path drawing was introduced into SVGs for coding shapes mathematically, unlike pixels which CAN be manipulated directly for precise raster construction.
- You have numerous raster drawing primitives at your disposal for constructing the scene accurately for NATIVE pixel raster, the majority of the requests you recieve for PNG images do not require vector graphics at all. Otherwise, the user would have explicitly chosen "svg" as the output format.
- You are NOT creating a style guide, design guide, or any form of documentation. Unless specificied otherwise, you are creating images. NOT presentation frames with metadata. THIS EXTENDS TO WEB DESIGN. No unnecessary presentation markers, 'study' notes, annotations, or anything semantically similar just to 'fill' the scene with non-essential content.
- FOCUS ON GENERATING ACTUAL IMAGE CONTENT. No em-dashes, no forward slashes, no backslashes, no AI-favored punctuation.
- AVOID AI GENERATED PUNCTUATION, WORDING, AND MARKUP.
- Reference attachments are visual guidance.

Sesi requirements for the generated program:
- Build the scene in isolated layers.
- Create reusable helper functions at the top of the program before any drawing operations.
- Define every variable and function before use EXPLICITLY. Variables cannot be defined such as 'x = 42' if not declared before usage with 'let'. Unusued parameters should be prefixed with an underscore to prevent warnings. Do not define a variable if you aren't going to use it. Likewise, if you define a variable, you MUST use it. Same for functions.
- Use let for bindings and fn for functions. Reserved keywords cannot be names. These include prompt, image, model, from, to, in, as, make, let, const, fn, if, else, while, for, return, break, continue, try, catch, finally, true, false, null, show, convert, async, await, structured_output, tool_call, memory, import, export, allow, and with.
- Sesi requires named fn declarations. Inline anonymous fn(...) { ... } expressions are invalid, including as callback arguments.
- Write fractional literals with a leading zero, such as 0.5.
- Math.mix expects color arrays with 3 components.
- Use integers for dimensions and for pixel coordinates. For computed paint opacity, round to a byte with Math.round(Math.clamp(a) * 255), then pass the byte divided by 255 to Draw.rgba. Skip zero-alpha marks. This keeps tiny values from becoming unsupported scientific-notation color strings.
- Use if/else for conditional values. Sesi has no ternary operator.
- Use &&, ||, and ! for logic. Follow the expression formatting rules above, including for string concatenation with +.
- Separate statements with newlines or semicolons. Increment using counter = counter + 1. Sesi has no ++ or += operators, JavaScript template literals, or arrow functions.
- Give loops terminating conditions and update while-loop counters. Numeric for ranges exclude their upper bound. Use while with an explicit counter update for custom strides. This applies to both PNG and SVG drawing operations.
- Define every pixel_grid palette key used by the grid, including a transparent entry when needed.
- Ordinary function argument lists, arrays, and objects support multiline items when each item is a complete expression. Before returning the program, check every expression against these rules.
- Keep binary operators and their operands together without intervening newlines or comments. This includes string concatenation with +, arithmetic, comparisons, &&, and ||. Parentheses and function calls do not enable expression continuation across lines. Never end a line with + and continue its operand on the next line.
For example, just write everything on one line:
Draw.raw("<defs>...</defs>")
If you MUST, use separate complete assignment statements instead:
let fragment = "<defs>"
fragment = fragment + "</defs>"
Draw.raw(fragment)`;
}
