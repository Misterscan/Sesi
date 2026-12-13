# Drawing in Sesi

`std/draw` is Sesi's built-in module for creating SVG graphics and raster pixel art — no external libraries needed.

---

## Importing the Module

```
allow "std/draw" in as <alias>
```

The name after `as` is your choice — any identifier works:

```sesi
allow "std/draw" in as Draw     // conventional
allow "std/draw" in as canvas   // also fine
allow "std/draw" in as d        // also fine
```

The examples below use `Draw` as a readable convention.

---

## Before Drawing an Interface: Choose the Output and Text Units

For labels, dashboards, editors, and terminals, use `Draw.measure_text` to check advances and `Draw.layout_text` to wrap, style, and draw the same glyphs. Both take a font size in pixels. Use `Draw.text_box` for pixel-sized text in the module's raster buffer.

| Output | Shapes and text | Text size argument | Text Y coordinate | Save with |
| --- | --- | --- | --- | --- |
| PNG or SVG from a canvas | `canvas.draw_path`, `canvas.draw_text_layout`, `canvas.img` | Pixels in `Draw.layout_text` | Layout top or first baseline | `canvas.save_png`, `canvas.save_svg` |
| SVG | `Draw.rect`, `Draw.text`, etc. | Font size in pixels, e.g. `14` | Baseline | `Draw.save_svg` |
| Raster PNG | `Draw.text_box` | `options.font_px` | Top of the text box | `Draw.save_png` |
| Raster PNG | `Draw.pixel_rect`, `Draw.pixel_text`, etc. | Scale, e.g. `2`; smooth faces preserve fractional values | Font origin at the top of a line; baseline is `y + font_size` for smooth faces | `Draw.save_png` |

The SVG and raster buffers are separate. `save_png` does not rasterize `Draw.text` or other SVG shapes. Match the shapes, text, and save function to the selected output.

**For smooth `Draw.pixel_text` faces, nominal font size is `max(8, 7 * max(1, scale))` pixels.** Fractional scales are preserved: `1.8` gives a 12.6px nominal font. To request a 16px font, pass `16 / 7` as the scale. Passing `16` directly means 112px. The `classic` bitmap face still floors its scale to whole pixels.

Read [Raster text sizing and layout](#raster-text-sizing-and-layout) for sizing, indentation, and baseline rules. Render a small typography specimen before repeating text across an interface, then inspect the saved output at its intended display size.

---

## Measured Text, Independent Canvases, and Images

`Draw.measure_text` returns the maximum line advance, ink bounds, ascent, and descent. Use the advance to place adjacent text and the ink bounds to check which part of a label actually has ink. For repeated drawing, keep a `Draw.layout_text` result. It also exposes individual lines and baselines and accepts a string or `[{text, fill}]` spans. Choose the bundled `"sans"` or `"mono"` font, or pass a local TTF or OTF path.

Each canvas records its own scene. Scope transforms, clipping, and group opacity with `with_state`, drawing through the canvas passed to the callback. Create paths with `Draw.begin_path`, `Draw.rounded_rect_path`, or `Draw.polyline_path`. Reuse them for filling, stroking, and clipping. Pass a `Draw.linear_gradient` directly as a fill or stroke and use `Draw.NO_PAINT` for a stroke-only path.

```sesi
allow "std/draw" in as Draw

let scene = Draw.canvas(320, 96, {background: "#112135"})
let panel = Draw.rounded_rect_path(8, 8, 304, 80, 10)
let label = Draw.layout_text([{text: "queued  ", fill: "#acc4df"}, {text: "42", fill: "#ffffff"}], 20, {font: "mono"})
let ramp = Draw.linear_gradient(8, 0, 312, 0, [{offset: 0, color: "#263d5d"}, {offset: 1, color: "#183248"}])
scene.draw_path(panel, {fill: ramp})

fn draw_status(scoped) {
  scoped.draw_text_layout(label, 24, 48, {anchor: Draw.TEXT_ANCHOR_BASELINE})
}

scene.with_state({clip: panel}, draw_status)
scene.save_png("status.png")
scene.save_svg("status.svg")
```

Use `Draw.load_image(path)` and `canvas.img(loaded, x, y, options)` for a local PNG. Read `loaded.width` and `loaded.height` to calculate a destination with `Draw.fit_rect`. `Draw.FIT_CONTAIN` fits the entire image. `Draw.FIT_COVER` fills the viewport and is usually paired with a clip. `Draw.inset_rect` applies padding to the destination. Set `source: {x, y, w, h}` for a source crop, `width` and `height` for the destination, and `Draw.FILTER_NEAREST` for pixel art or `Draw.FILTER_BILINEAR` for smooth scaling. SVG exports embed the pixels.

## Packed Raster Surfaces

Use `Draw.surface` and `write_pixels` for procedural textures, sprites, and overlays. Bytes are packed row by row as red, green, blue, and alpha, each from 0 to 255. Use `read_pixels` to copy a rectangle and `get_pixel` to inspect a single pixel. `blit` defaults to `Draw.SOURCE_OVER`. Use `Draw.REPLACE` when transparent bytes should overwrite the destination. Place a surface on a canvas with `canvas.img` and call `canvas.encode_png` for in-memory PNG bytes.

```sesi
allow "std/draw" in as Draw

let tile = Draw.surface(2, 2)
tile.write_pixels(0, 0, 2, 2, [255, 80, 80, 255, 0, 0, 0, 0, 0, 0, 0, 0, 255, 80, 80, 255])
let scene = Draw.canvas(32, 32, {background: Draw.TRANSPARENT})
scene.img(tile, 0, 0, {width: 32, filter: Draw.FILTER_NEAREST})
scene.save_png("tile.png")
```

`Draw.parse_color` and `Draw.supersample_rgba` use straight-alpha arrays with RGB in 0–255 and alpha in 0–1. Supersampling averages premultiplied samples to preserve the color of translucent edges. Multiply alpha by 255 and round it before writing it into a surface byte array.

## Generating Draw Code

`drawing()` returns editable Sesi source. For reusable paths, measured labels, PNG placements, or procedural surfaces, ask for a canvas scene. The generated script declares a top-level canvas with literal dimensions and ends with a single PNG or SVG export. Local PNG paths supplied as references can also be placed in the scene.

```sesi
let source = drawing("gpt-6.2-sol") {width: 640, height: 360, format: "svg", filename: "status.svg"} {"A status dashboard with a measured monospace label and a gradient chart line on a canvas."}
```

The optional `lib/graphics/extended-std-draw/ui` and `lib/graphics/extended-std-draw/web-textures` modules expose `UI.draw_canvas_label` for measured labels and `Web.texture_surface` for reusable procedural surfaces. Their raster helpers also work with the module-level drawing buffer. See the [Draw API reference](../docs/BUILTINS.md#drawing-functions-stddraw) for options and constants.

---

## Creating and Mixing Colors

These helpers return CSS color strings you can pass to SVG shapes or raster drawing functions. All numeric arguments must be finite numbers.

| Function | Description |
| --- | --- |
| `Draw.rgb(r, g, b)` | Creates an RGB color. Components are rounded and clamped to 0–255. |
| `Draw.rgba(r, g, b, a = 1)` | Creates an RGBA color. RGB uses 0–255; alpha is clamped to 0–1. |
| `Draw.channel(n)` | Encodes a numeric component as two lowercase hex digits, clamping to 0–255 and flooring fractional values. For example, `Draw.channel(128)` returns `"80"`. |
| `Draw.blend(a, b, t = 0.5)` | Interpolates two colors, including alpha, and returns an RGBA string. `t` is clamped to 0–1: `0` selects `a`, `1` selects `b`. |
| `Draw.palette_ramp(t, stops)` | Samples sorted `[position, color]` pairs. It blends between neighboring stops, uses the nearest endpoint color outside the range, and returns `"transparent"` for an empty palette. |

`blend` accepts the same colors as `Draw.pixel`: supported named colors, hex (`#rgb`, `#rgba`, `#rrggbb`, `#rrggbbaa`), and CSS `rgb(...)` or `rgba(...)` strings. Use `channel` to build hex strings: `"#" + Draw.channel(r) + Draw.channel(g) + Draw.channel(b)`.

```sesi
allow "std/draw" in as Draw

let warm = Draw.rgb(255, 128, 0)
let cool = Draw.rgba(0, 128, 255, 0.5)
let mixed = Draw.blend(warm, cool, 0.5)
show Draw.channel(128) // "80"

Draw.rect(0, 0, 120, 80, mixed)
Draw.save_svg("mixed-color.svg", 120, 80)
```

Raster pixels store the supplied alpha. A later pixel call at the same position replaces the earlier color. For source-over compositing, call `Draw.rgba_over(front, back)` with two `[r, g, b, a]` arrays. Use 0–255 for RGB and 0–1 for alpha. It returns an unrounded RGBA array, which you can pass component by component to `Draw.rgba` before painting the pixel.

---

## Procedural Textures

These functions return numeric samples in [0, 1]. Use the samples to choose colors or control shape placement.

```
Draw.noise(x, y = 0, seed = 0)
Draw.fractal(x, y = 0, octaves = 4, persistence = 0.5, lacunarity = 2, seed = 0)
Draw.warped_noise(x, y, strength, seed)
```

`noise` produces smooth 2D value noise. The same coordinates and seed always produce the same sample, including at negative coordinates. Sample fractional coordinates, such as `x / 16`, to get gradual variation between neighboring pixels.

`fractal` combines several noise layers and normalizes the result. `octaves` must be an integer from 1–32. `persistence` controls how strongly later layers contribute and must be in [0, 1]. `lacunarity` multiplies the coordinates between layers and must be positive. Each layer uses `seed + layer_index`, starting at zero. All numeric arguments must be finite.

`warped_noise` offsets the coordinates with seeded noise before sampling four-octave fractal noise. Increase `strength` to bend texture features more. At zero strength it samples the original coordinates with `seed + 2`.

```sesi
allow "std/draw" in as Draw
allow "std/math" in as Math

let terrain = [[0, "#16324f"], [0.45, "#40705a"], [1, "#b7e4c7"]]
for y = 0 to 64 {
  for x = 0 to 64 {
    let sample = Draw.warped_noise(x / 16, y / 16, 2, 42)
    let t = Math.clamp(Math.lerp(-0.1, 1.1, sample))
    Draw.pixel(x, y, Draw.palette_ramp(t, terrain))
  }
}
Draw.save_png("terrain.png", 64, 64)
```

The `std/math` helpers are useful for procedural drawing:

| Function | Description |
| --- | --- |
| `Math.clamp(value, min = 0, max = 1)` | Bounds a finite number to the inclusive range; requires `min <= max`. |
| `Math.lerp(a, b, t)` | Returns `(1 - t) * a + t * b`. Values of `t` outside 0–1 extrapolate. |
| `Math.smooth(a, b, v)` | Returns a cubic smoothstep weight from 0 at `a` to 1 at `b`. Use distinct edges. Reverse them to fade from 1 to 0 as `v` increases. |
| `Math.hash(value, seed = 0)` | Returns a deterministic hash of a number or string in [0, 1). The finite numeric seed is converted to a 32-bit integer. Useful for repeatable variation; not cryptographic. |
| `Math.sq(x)` | Squares a number. |
| `Math.frac(x)` | Returns `x - floor(x)`. For example, `Math.frac(-1.25)` returns `0.75`. |
| `Math.rnd(x, y, s)` | Returns a repeatable pseudorandom value in [0, 1) for the given coordinates and seed `s`. |
| `Math.clamp255(v)` | Floors a value and bounds it to 0–255. |
| `Math.gauss(v)` | Returns the soft weight `exp(-v * v)`. It peaks at 1 when `v` is zero. |
| `Math.mix(a, b, t)` | Interpolates two RGB arrays component by component and returns an unrounded RGB array. |

For example, `Math.hash("tree-1", 42)` can provide a repeatable variation for a particular tree. See the [built-in function reference](../docs/BUILTINS.md#math-functions-stdmath) for more math functions.

Use `Math.smooth(10, 20, distance)` as a blend weight to ease a color change in and out between 10 and 20 pixels. At 12.5 pixels the weight is `0.15625`.

---

## Shape Edges and Pixel Sampling

Signed distances are negative inside a shape, zero at its edge, and positive outside.

| Function | Description |
| --- | --- |
| `Draw.rounded_box_distance(x, y, half_w, half_h, radius)` | Measures the distance to a rounded rectangle centered at the local origin. Subtract the rectangle center from the sample coordinates first. The radius is clamped to the smaller half-extent. |
| `Draw.capsule_distance(x, y, ax, ay, bx, by, radius)` | Measures the distance to a round-ended stroke between `[ax, ay]` and `[bx, by]`. Coincident endpoints give a circle. |
| `Draw.edge_coverage(distance, width)` | Converts a signed distance to coverage in [0, 1]. Width 1 gives a one-pixel transition. A nonpositive width gives a hard edge. |
| `Draw.supersample_rgb(x, y, sample)` | Calls a synchronous sampler at the four quarter-pixel offsets around the pixel center. The sampler returns an RGB array, and the helper averages those arrays into a CSS RGB string. |

```sesi
allow "std/draw" in as Draw
allow "std/math" in as Math

fn sample_rounded_box(x, y) {
  let distance = Draw.rounded_box_distance(x - 16, y - 16, 10, 6, 3)
  let coverage = Draw.edge_coverage(distance, 1)
  return Math.mix([18, 25, 38], [95, 190, 210], coverage)
}

let edge_color = Draw.supersample_rgb(26, 16, sample_rounded_box)
Draw.pixel(26, 16, edge_color)
show edge_color
```

## Camera Projection and Haze

`Draw.project_camera(x, y, z, center_x, center_y, focal_px, near)` maps a camera-space point to `[screen_x, screen_y, z]`. Positive Z points forward and positive Y points up. The projected screen Y decreases as camera-space Y increases. Check for `null` before indexing the result, since points at or behind the near plane are clipped. The effective near plane is at least `0.000001`.

`Draw.distance_haze(surface, haze, distance, density)` returns an RGBA string by blending the surface color toward the haze color. Greater distance or density gives more haze. Negative distance and density are treated as zero.

---

## Drawing Shapes

Every draw call appends a shape to an internal buffer. Nothing is rendered or saved until you call `render` or `save_svg`. This only applies to SVG output; pixel-based drawings are handled differently. Do not call `save_png` for SVG shapes — only use it when using `Draw.pixel()`, `Draw.pixel_grid()`, or `Draw.pixel_<shape>()` functions.

---

### Rectangle — `Draw.rect`

```
Draw.rect(x, y, width, height, fill)
```

| Parameter | Type     | Description                     |
| --------- | -------- | ------------------------------- |
| `x`       | `number` | Left edge (pixels)              |
| `y`       | `number` | Top edge (pixels)               |
| `width`   | `number` | Width in pixels                 |
| `height`  | `number` | Height in pixels                |
| `fill`    | `string` | CSS color (name, hex, rgb, etc) |

```sesi
allow "std/draw" in as Draw

Draw.rect(10, 10, 80, 50, "steelblue")
Draw.rect(20, 70, 60, 20, "#ff6347")
```

---

### Circle — `Draw.circle`

```
Draw.circle(x, y, radius, fill)
```

| Parameter | Type     | Description                        |
| --------- | -------- | ---------------------------------- |
| `x`       | `number` | Center X coordinate                |
| `y`       | `number` | Center Y coordinate                |
| `radius`  | `number` | Radius in pixels                   |
| `fill`    | `string` | CSS color                          |

```sesi
allow "std/draw" in as Draw

Draw.circle(50, 50, 40, "crimson")
Draw.circle(150, 50, 20, "gold")
```

---

### Line — `Draw.line`

```
Draw.line(x1, y1, x2, y2, stroke)
```

| Parameter | Type     | Description              |
| --------- | -------- | ------------------------ |
| `x1`      | `number` | Start X                  |
| `y1`      | `number` | Start Y                  |
| `x2`      | `number` | End X                    |
| `y2`      | `number` | End Y                    |
| `stroke`  | `string` | CSS color for the line   |

```sesi
allow "std/draw" in as Draw

Draw.line(0, 0, 200, 200, "white")
Draw.line(200, 0, 0, 200, "white")   // X pattern
```

---

### Text — `Draw.text`

```
Draw.text(x, y, content, size, fill)
```

| Parameter | Type     | Description                         |
| --------- | -------- | ----------------------------------- |
| `x`       | `number` | Left edge of the text               |
| `y`       | `number` | Baseline Y position                 |
| `content` | `string` | The text to render                  |
| `size`    | `number` | Font size in pixels                 |
| `fill`    | `string` | CSS color                           |

```sesi
allow "std/draw" in as Draw

Draw.text(10, 30, "Hello, Sesi", 24, "white")
Draw.text(10, 60, "SVG is easy", 16, "#aaa")
```

---

## Clearing the Buffer — `Draw.clear`

```
Draw.clear()
```

Wipes everything in the drawing buffer. Use this to reset between separate drawings in the same script:

```sesi
allow "std/draw" in as Draw

Draw.circle(50, 50, 40, "red")
Draw.clear()                       // start fresh

Draw.rect(10, 10, 80, 80, "blue") // only this will appear
Draw.save_svg("output.svg", 100, 100)
```

---

## Getting the SVG String — `Draw.render`

```
Draw.render(width, height) -> string
```

Flushes the buffer and returns the complete SVG document as a string. The buffer is **not** cleared afterward.

```sesi
allow "std/draw" in as Draw

Draw.rect(0, 0, 200, 100, "navy")
Draw.text(10, 60, "Sesi", 40, "white")

let svg = Draw.render(200, 100)
show svg
```

You can pass the returned string to `write_file` or embed it in HTML:

```sesi
let svg  = Draw.render(400, 300)
let page = "<html><body>" + svg + "</body></html>"
write_file("preview.html", page)
```

---

## Saving to a File — `Draw.save_svg`

```
Draw.save_svg(path, width, height)
```

Renders the buffer and writes the SVG directly to `path`. Equivalent to calling `render` then `write_file`.

```sesi
allow "std/draw" in as Draw

Draw.rect(0, 0, 400, 300, "#1a1a2e")
Draw.circle(200, 150, 100, "#e94560")
Draw.text(130, 160, "Sesi Draw", 28, "white")

Draw.save_svg("poster.svg", 400, 300)
show "Saved poster.svg"
```

---

## Raster Pixel Drawing

`Draw.pixel` and `Draw.pixel_<shape>` functions write directly to a raster pixel buffer that is separate from the SVG shape buffer. Calling `Draw.save_png` encodes those raster pixels into a true-color RGBA PNG file.

---

### Single Pixel — `Draw.pixel`

```
Draw.pixel(x, y, color)
```

| Parameter | Type     | Description |
| --------- | -------- | ----------- |
| `x`       | `number` | Integer X coordinate |
| `y`       | `number` | Integer Y coordinate |
| `color`   | `string` | Color (name, `#hex`, `rgb`, `rgba`) |

```sesi
allow "std/draw" in as Draw

Draw.pixel(0, 0, "#ff4d6d")
Draw.pixel(1, 0, "#ffd166")
Draw.pixel(0, 1, "rgba(6, 214, 160, 0.5)")
Draw.pixel(1, 1, "#118ab2")

Draw.save_png("pixels.png", 2, 2)
```

---

### Pixel Grid — `Draw.pixel_grid`

For pixel art, a palette-indexed grid is compact. String rows use characters as palette keys, expanding each grid cell by `scale`:

```
Draw.pixel_grid(grid, palette, scale, x, y)
```

| Parameter | Type | Description |
| --------- | ---- | ----------- |
| `grid`    | `array` | Array of row strings or character arrays |
| `palette` | `object` | Mapping of characters to color strings |
| `scale`   | `number` | Pixel scale multiplier per grid cell |
| `x`       | `number` | Top-left X offset on canvas |
| `y`       | `number` | Top-left Y offset on canvas |

```sesi
let palette = {
  ".": "#111a38",
  "X": "#56d9e9"
}

let grid = [
  ".XX.",
  "X..X",
  "X..X",
  ".XX."
]

Draw.pixel_grid(grid, palette, 128)
Draw.save_png("grid.png", 512, 512)
```

---

### Pixel Rectangle — `Draw.pixel_rect`

Rasterizes a filled or outline rectangle into the pixel buffer.

```
Draw.pixel_rect(x, y, w, h, color, filled)
```

| Parameter | Type | Description |
| --------- | ---- | ----------- |
| `x` | `number` | Top-left X coordinate |
| `y` | `number` | Top-left Y coordinate |
| `w` | `number` | Width in pixels |
| `h` | `number` | Height in pixels |
| `color` | `string` | Fill/stroke color |
| `filled` | `boolean` | `true` for solid fill, `false` for outline |

```sesi
allow "std/draw" in as Draw

Draw.pixel_rect(10, 10, 80, 50, "#e94560", true)
Draw.pixel_rect(20, 20, 60, 30, "#ffffff", false)
Draw.save_png("pixel_rect.png", 100, 100)
```

---

### Pixel Circle — `Draw.pixel_circle`

Rasterizes a filled or outline circle into the pixel buffer using Euclidean distance.

```
Draw.pixel_circle(cx, cy, r, color, filled)
```

| Parameter | Type | Description |
| --------- | ---- | ----------- |
| `cx` | `number` | Center X coordinate |
| `cy` | `number` | Center Y coordinate |
| `r` | `number` | Radius in pixels |
| `color` | `string` | Fill/stroke color |
| `filled` | `boolean` | `true` for solid fill, `false` for outline |

```sesi
allow "std/draw" in as Draw

Draw.pixel_circle(50, 50, 30, "#00f0ff", true)
Draw.save_png("pixel_circle.png", 100, 100)
```

---

### Pixel Line — `Draw.pixel_line`

Rasterizes a line between two points into the pixel buffer using Bresenham's algorithm.

```
Draw.pixel_line(x1, y1, x2, y2, color)
```

| Parameter | Type | Description |
| --------- | ---- | ----------- |
| `x1` | `number` | Start X coordinate |
| `y1` | `number` | Start Y coordinate |
| `x2` | `number` | End X coordinate |
| `y2` | `number` | End Y coordinate |
| `color` | `string` | Line color |

```sesi
allow "std/draw" in as Draw

Draw.pixel_line(0, 0, 99, 99, "#ff0077")
Draw.save_png("pixel_line.png", 100, 100)
```

---

### Pixel Ellipse — `Draw.pixel_ellipse`

Rasterizes an ellipse into the pixel buffer.

```
Draw.pixel_ellipse(cx, cy, rx, ry, color, filled)
```

| Parameter | Type | Description |
| --------- | ---- | ----------- |
| `cx` | `number` | Center X coordinate |
| `cy` | `number` | Center Y coordinate |
| `rx` | `number` | Horizontal radius |
| `ry` | `number` | Vertical radius |
| `color` | `string` | Fill/stroke color |
| `filled` | `boolean` | `true` for solid fill, `false` for outline |

```sesi
allow "std/draw" in as Draw

Draw.pixel_ellipse(50, 50, 40, 20, "#ffb703", true)
Draw.save_png("pixel_ellipse.png", 100, 100)
```

---

### Pixel Polygon — `Draw.pixel_polygon`

Rasterizes an arbitrary closed polygon using scanline fill.

```
Draw.pixel_polygon(points, color, filled)
```

| Parameter | Type | Description |
| --------- | ---- | ----------- |
| `points` | `array` or `string` | Point coordinate pairs (e.g., `[[0,0],[40,0],[20,40]]` or `"0,0 40,0 20,40"`) |
| `color` | `string` | Fill/stroke color |
| `filled` | `boolean` | `true` for solid fill, `false` for outline |

```sesi
allow "std/draw" in as Draw

Draw.pixel_polygon([[10,10], [90,10], [50,90]], "#06d6a0", true)
Draw.save_png("pixel_polygon.png", 100, 100)
```

---

### Pixel Path — `Draw.pixel_path`

Rasterizes SVG-style path data directly into the pixel buffer. It accepts `M`, `L`, `H`, `V`, `Q`, `T`, `C`, `S`, `A`, and `Z` commands, including lowercase relative forms. Multiple subpaths use even-odd fill. Set `filled` to `false` to draw only the path outline.

```sesi
allow "std/draw" in as Draw

Draw.pixel_path("M 10 80 Q 50 10 90 80 L 10 80 Z", "#06d6a0", true)
Draw.save_png("pixel_path.png", 100, 100)
```

---

### Pixel Triangle — `Draw.pixel_triangle`

Rasterizes a triangle into the pixel buffer.

```
Draw.pixel_triangle(x1, y1, x2, y2, x3, y3, color, filled = true)
```

| Parameter | Type | Description |
| --------- | ---- | ----------- |
| `x1`, `y1` | `number` | Point 1 coordinates |
| `x2`, `y2` | `number` | Point 2 coordinates |
| `x3`, `y3` | `number` | Point 3 coordinates |
| `color` | `string` | Fill/stroke color |
| `filled` | `boolean` | `true` for solid fill, `false` for outline |

```sesi
allow "std/draw" in as Draw

Draw.pixel_triangle(10, 80, 50, 10, 90, 80, "#ff4d6d", true)
Draw.save_png("pixel_triangle.png", 100, 100)
```

---

### Pixel Star — `Draw.pixel_star`

Rasterizes a multi-pointed star shape into the pixel buffer.

```
Draw.pixel_star(cx, cy, spikes, outerRadius, innerRadius, color, filled = true)
```

| Parameter | Type | Description |
| --------- | ---- | ----------- |
| `cx`, `cy` | `number` | Center coordinates |
| `spikes` | `number` | Number of star points (e.g. `5`) |
| `outerRadius` | `number` | Outer point radius |
| `innerRadius` | `number` | Inner point radius |
| `color` | `string` | Fill/stroke color |
| `filled` | `boolean` | `true` for solid fill, `false` for outline |

```sesi
allow "std/draw" in as Draw

Draw.pixel_star(50, 50, 5, 40, 18, "#ffd166", true)
Draw.save_png("pixel_star.png", 100, 100)
```

---

### Pixel Ring — `Draw.pixel_ring`

Rasterizes a ring / annulus band into the pixel buffer.

```
Draw.pixel_ring(cx, cy, radius, thickness, color)
```

| Parameter | Type | Description |
| --------- | ---- | ----------- |
| `cx`, `cy` | `number` | Center coordinates |
| `radius` | `number` | Outer radius |
| `thickness` | `number` | Band thickness in pixels |
| `color` | `string` | Ring color |

```sesi
allow "std/draw" in as Draw

Draw.pixel_ring(50, 50, 40, 8, "#118ab2")
Draw.save_png("pixel_ring.png", 100, 100)
```

---

### Pixel Arc — `Draw.pixel_arc`

Rasterizes a circular arc segment in degrees into the pixel buffer.

```
Draw.pixel_arc(cx, cy, radius, startAngle, endAngle, color)
```

| Parameter | Type | Description |
| --------- | ---- | ----------- |
| `cx`, `cy` | `number` | Center coordinates |
| `radius` | `number` | Arc radius |
| `startAngle` | `number` | Start angle in degrees |
| `endAngle` | `number` | End angle in degrees |
| `color` | `string` | Arc line color |

```sesi
allow "std/draw" in as Draw

Draw.pixel_arc(50, 50, 35, 0, 180, "#7209b7")
Draw.save_png("pixel_arc.png", 100, 100)
```

---

### Pixel Bezier Curve — `Draw.pixel_bezier`

Rasterizes a quadratic Bezier curve into the pixel buffer.

```
Draw.pixel_bezier(x1, y1, cx, cy, x2, y2, color)
```

| Parameter | Type | Description |
| --------- | ---- | ----------- |
| `x1`, `y1` | `number` | Start point coordinates |
| `cx`, `cy` | `number` | Control point coordinates |
| `x2`, `y2` | `number` | End point coordinates |
| `color` | `string` | Curve line color |

```sesi
allow "std/draw" in as Draw

Draw.pixel_bezier(10, 90, 50, 10, 90, 90, "#4cc9f0")
Draw.save_png("pixel_bezier.png", 100, 100)
```

---

### Pixel Text — `Draw.pixel_text`

Rasterizes text directly into the pixel buffer. The default `classic` face uses
the built-in 5x7 bitmap font. All other faces (`bubble`, `impact`, `sans`,
`light`, `serif`, `mono`, `script`, `comic`, `marker`, `wide`, `italic`, and
`outline`) render smooth, antialiased, full-scale lettering using system fonts
with fallbacks, so exact glyphs vary by machine.

```
Draw.pixel_text(x, y, text, color, scale = 1, font = "classic")
```

| Parameter | Type | Description |
| --------- | ---- | ----------- |
| `x` | `number` | Left X position |
| `y` | `number` | Line origin Y; smooth text uses a baseline at `y + nominal_font_size` |
| `text` | `string` | Text string to render |
| `color` | `string` | Text color |
| `scale` | `number` | Smooth faces preserve fractional scales (minimum `1`); `classic` floors to an integer (minimum `1`) |
| `font` | `string` | Font face: `"classic"` (default), `"bubble"`, `"impact"`, `"sans"`, `"light"`, `"serif"`, `"mono"`, `"script"`, `"comic"`, `"marker"`, `"wide"`, `"italic"`, or `"outline"`. An unknown face throws an error listing the available ones |

```sesi
allow "std/draw" in as Draw

Draw.pixel_text(10, 10, "PIXEL ART", "#f72585", 2)
Draw.save_png("pixel_text.png", 200, 50)
```

```sesi
allow "std/draw" in as Draw

Draw.pixel_rect(0, 0, 900, 240, "#101522", true)
Draw.pixel_text(30, 25, "Bubble Text", "#79e6ff", 12, "bubble")
Draw.pixel_text(30, 125, "IMPACT STYLE", "#fff1d0", 12, "impact")
Draw.save_png("font_faces.png", 900, 240)
```

#### Raster text sizing and layout

Smooth faces preserve fractional scales and use a nominal font size of `max(8, 7 * max(1, scale))` pixels (a formula, not Sesi code). `classic` uses `max(1, floor(scale))` for whole bitmap cells. Nominal font size describes the font's size, not the height or width of its visible glyphs.

| Passed scale | Smooth nominal font size | `classic` glyph cell size / character advance |
| --- | --- | --- |
| `1` | 8px | 5×7px / 6px |
| `1.4` | 9.8px | 5×7px / 6px |
| `1.8` | 12.6px | 5×7px / 6px |
| `2` | 14px | 10×14px / 12px |
| `16 / 7` | 16px | 10×14px / 12px |
| `3` | 21px | 15×21px / 18px |

For a desktop interface drawn near its intended display resolution, 14–16px nominal fonts are useful starting points for readable labels and code. Use `font_px / 7` as the smooth font scale when expressing the intended size in pixels (sizes of at least 8px are supported). Inspect the result at its intended display size.

`Draw.pixel_text` always takes a **scale** as its fifth argument. Optional script helpers can expose either scale units or pixel font sizes:

| Helper defined in the example | Size argument | Example call | Scale passed to `Draw.pixel_text` | Nominal smooth font size |
| --- | --- | --- | --- | --- |
| `text_scale` | Scale multiplier | `text_scale(24, 20, "Hello", 2)` | `2` | 14px |
| `text_px` | Font size in pixels | `text_px(24, 84, "Hello", 14)` | `14 / 7`, which is `2` | 14px |

Both helpers use the smooth `light` face. `text_scale` passes its size argument unchanged; `text_px` divides its size argument by seven. Fractional values remain intact in both cases.

```sesi
allow "std/draw" in as Draw

// Accept a scale multiplier, such as 2 or 1.8.
fn text_scale(x, y, text, scale) {
  Draw.pixel_text(x, y, text, "#dce6f5", scale, "light")
}

// Accept a pixel font size, such as 14 or 16.
fn text_px(x, y, text, font_px) {
  Draw.pixel_text(x, y, text, "#dce6f5", font_px / 7, "light")
}

Draw.pixel_rect(0, 0, 640, 160, "#1d2533")
text_scale(24, 20, "Scale 2: nominal 14px", 2)
text_scale(24, 52, "Scale 1.8: nominal 12.6px", 1.8)
text_px(24, 84, "Pixel font size: 14px", 14)
text_px(24, 116, "Pixel font size: 16px", 16)

try {
  Draw.save_png("ui-type-probe.png", 640, 160, "#1d2533")
} catch (err) {
  show "Unable to save typography probe:" err
}
```

Use `light` or `sans` for interface labels and `mono` for code and terminals. The current `sans` and `mono` faces use bold font weights; `light` uses a lighter weight. The `classic` bitmap face has different metrics and a deliberately pixelated appearance.

**Layout must follow the rendered font:**

- **Width:** The `6 * scale` character advance belongs to `classic`. Smooth `mono` uses a system monospace font with fallbacks. An estimate such as `0.6 * nominal_font_size` (about 8.4px at scale `2`) needs calibration against the actual output; it is not an API guarantee. Proportional faces cannot use a fixed advance for every character. Never copy an advance from another face or scale.
- **Whitespace:** Leading and repeated spaces are preserved for smooth faces. Pass an indented code line directly; do not also add a manual indentation offset. A string containing only whitespace paints no pixels.
- **Baseline:** Smooth text retains its font origin and side bearings. Calls with the same Y and nominal font size share the baseline `y + font_size`; punctuation and descenders keep their normal positions. Y is the line origin, not the topmost visible pixel of each token. Prefer complete lines when possible. For colored tokens, calibrate horizontal advances for the selected font instead of copying bitmap metrics.
- **Multiple lines:** Smooth text honors explicit newline characters, with baselines separated by `1.4 * nominal_font_size`. Blank lines retain that spacing. Choose text line breaks and panel dimensions explicitly, and check the longest label against panel edges. Increasing PNG dimensions alone does not resize existing content.

---

### Saving PNG Output — `Draw.save_png`

```
Draw.save_png(path, width, height, background = "transparent")
```

Encodes all raster pixels in the buffer to a PNG image file. Coordinates are floored to integers. A later call at the same coordinate replaces the earlier pixel color. `Draw.clear()` resets both the SVG and raster pixel buffers.

---

### Key Differences When Working With Full Resolutions:
1. **Canvas Allocation**: `Draw.save_png(path, width, height, "transparent")` instructs the raster engine to write a complete width×height viewport. Any primitives placed outside that bounding box are clipped, and undefined pixels receive the specified background color (or transparency).
2. **Scale Multipliers**:
   - `Draw.pixel_text(x, y, text, color, scale, font)`: Smooth faces preserve fractional scales and use a nominal font size of `max(8, 7 * max(1, scale))` pixels. `classic` floors the scale to enlarge whole bitmap cells.
   - `Draw.pixel_grid(grid, palette, scale)`: When using palette grids on an HD canvas, set `scale` (e.g., `32`, `64`, or `128`) so that character cells map to sizable multi-pixel blocks rather than single 1px dots.
3. **Primitive Sizing**: Coordinates for `pixel_polygon`, `pixel_triangle`, `pixel_star`, `pixel_circle`, and `pixel_rect` must scale with the destination dimensions. Radius values of `40` to `100` and heights of `300` to `600` fill out a 720p or 1080p frame proportionally for reference.

---

## Composing Multiple Shapes

Shapes are layered in the order they are added, so earlier calls appear behind later ones:

```sesi
allow "std/draw" in as Draw

// Background
Draw.rect(0, 0, 300, 200, "#0f0f23")

// Sun
Draw.circle(250, 50, 40, "#ffd700")

// Ground
Draw.rect(0, 150, 300, 50, "#2d6a4f")

// Tree trunk
Draw.rect(135, 110, 30, 60, "#6b4226")

// Tree top
Draw.circle(150, 100, 40, "#52b788")

// Label
Draw.text(10, 190, "A Sesi landscape", 14, "#ccc")

Draw.save_svg("landscape.svg", 300, 200)
```

---

## Advanced Features (Gradients, Animations, Options)

Sesi's drawing module has built-in support for:
1. **Attributes / Options**: You can pass a dictionary of attributes as the final argument to shape rendering functions to add CSS classes, IDs, strokes, and more.
2. **Gradients**: Define linear/radial gradients inside the `<defs>` element using `Draw.gradient`.
3. **CSS Keyframe Animations**: Inject custom `@keyframes` styling into the generated SVG header using `Draw.style`.
4. **Complex Shapes**: Draw curves and lines via `ellipse`, `polygon`, and `path`.
5. **Raw Elements**: Inject arbitrary SVG markup tags directly using `Draw.raw`.

### Example: Animated Vector Art with Gradients

```sesi
allow "std/draw" in as Draw

// 1. Define a radial gradient for a neon glow
Draw.gradient("radial", "glow_grad", [
  {offset: "0%", color: "#ff00ff"},
  {offset: "100%", color: "transparent"}
])

// 2. Define standard CSS animations for pulsating and spinning
Draw.style("
  @keyframes heartbeat {
    0% { transform: scale(1); }
    50% { transform: scale(1.15); }
    100% { transform: scale(1); }
  }
  .pulse {
    animation: heartbeat 2s infinite ease-in-out;
    transform-origin: 200px 200px;
  }
")

// 3. Draw using options to bind classes and gradients
Draw.rect(0, 0, 400, 400, "#0a0018")
Draw.circle(200, 200, 100, "url(#glow_grad)", {class: "pulse"})
Draw.ellipse(200, 200, 50, 25, "#00ffff")

Draw.save_svg("neon.svg", 400, 400)
```

---

## Error Handling

Wrap file-saving calls in `try/catch` to handle path or permission errors:

```sesi
allow "std/draw" in as Draw

Draw.rect(0, 0, 100, 100, "teal")

try {
  Draw.save_svg("output/drawing.svg", 100, 100)
  show "Saved successfully"
} catch (err) {
  show "Draw error:" err
}
```

---

## Quick Reference

```sesi
allow "std/draw" in as Draw

// Setup & Formatting
Draw.rgb(r, g, b)
Draw.rgba(r, g, b, a = 1)
Draw.channel(n)
Draw.blend(a, b, t = 0.5)
Draw.palette_ramp(t, stops)
Draw.rgba_over(front, back)
Draw.gradient(type, id, stops, options = {})
Draw.style(cssText)
Draw.raw(svgCode)

// Procedural samples (return numbers in [0, 1])
Draw.noise(x, y = 0, seed = 0)
Draw.fractal(x, y = 0, octaves = 4, persistence = 0.5, lacunarity = 2, seed = 0)
Draw.warped_noise(x, y, strength, seed)

// Shape edges, camera projection, and sampling
Draw.rounded_box_distance(x, y, half_w, half_h, radius)
Draw.capsule_distance(x, y, ax, ay, bx, by, radius)
Draw.edge_coverage(distance, width)
Draw.project_camera(x, y, z, center_x, center_y, focal_px, near)
Draw.distance_haze(surface, haze, distance, density)
Draw.supersample_rgb(x, y, sample)

// Math helpers for procedural drawing
allow "std/math" in as Math
Math.clamp(value, min = 0, max = 1)
Math.lerp(a, b, t)
Math.smooth(a, b, v)
Math.hash(value, seed = 0)
Math.sq(x)
Math.frac(x)
Math.rnd(x, y, s)
Math.clamp255(v)
Math.gauss(v)
Math.mix(a, b, t)

// Shapes (all accept optional custom attributes dictionary)
Draw.rect(x, y, width, height, fill, options = {})
Draw.circle(x, y, radius, fill, options = {})
Draw.line(x1, y1, x2, y2, stroke, options = {})
Draw.text(x, y, content, size, fill, options = {})
Draw.ellipse(cx, cy, rx, ry, fill, options = {})
Draw.polygon(points, fill, options = {})
Draw.path(d, fill, options = {})

// Buffer actions
Draw.clear()
let svg = Draw.render(width, height)
Draw.save_svg("output.svg", width, height)

// Raster pixels
Draw.pixel(x, y, color)
Draw.pixel_grid(grid, palette, scale = 1, x = 0, y = 0)
Draw.pixel_rect(x, y, w, h, color, filled = true)
Draw.pixel_circle(cx, cy, r, color, filled = true)
Draw.pixel_line(x1, y1, x2, y2, color)
Draw.pixel_ellipse(cx, cy, rx, ry, color, filled = true)
Draw.pixel_polygon(points, color, filled = true)
Draw.pixel_path(d, color, filled = true)
Draw.pixel_triangle(x1, y1, x2, y2, x3, y3, color, filled = true)
Draw.pixel_star(cx, cy, spikes, outerRadius, innerRadius, color, filled = true)
Draw.pixel_ring(cx, cy, radius, thickness, color)
Draw.pixel_arc(cx, cy, radius, startAngle, endAngle, color)
Draw.pixel_bezier(x1, y1, cx, cy, x2, y2, color)
Draw.pixel_text(x, y, text, color, scale = 1, font = "classic")
Draw.save_png("output.png", width, height, "transparent")
```

---
