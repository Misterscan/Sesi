/** Self-contained factory, also embedded into browser builds. */
export function createNumericHelpers() {
  function finite(value: unknown, name: string): number {
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      throw new Error(`${name} expects finite numbers`);
    }
    return value;
  }

  function clamp(value: number, min = 0, max = 1): number {
    finite(value, 'clamp'); finite(min, 'clamp'); finite(max, 'clamp');
    if (min > max) throw new Error('clamp expects min <= max');
    return Math.min(max, Math.max(min, value));
  }

  function lerp(a: number, b: number, t: number): number {
    finite(a, 'lerp'); finite(b, 'lerp'); finite(t, 'lerp');
    return (1 - t) * a + t * b;
  }

  function cubicEase(t: number): number {
    return t * t * (3 - 2 * t);
  }

  function smooth(a: number, b: number, v: number): number {
    finite(a, 'smooth'); finite(b, 'smooth'); finite(v, 'smooth');
    if (a === b) throw new Error('smooth expects distinct edges');
    const span = b - a;
    // Halve the inputs if the span overflows, preserving the interpolation ratio.
    const progress = Number.isFinite(span) ? (v - a) / span : (v / 2 - a / 2) / (b / 2 - a / 2);
    return cubicEase(Math.min(1, Math.max(0, progress)));
  }

  function sq(x: number): number {
    return finite(x, 'sq') ** 2;
  }

  function frac(x: number): number {
    return finite(x, 'frac') - Math.floor(x);
  }

  function rnd(x: number, y: number, s: number): number {
    finite(x, 'rnd'); finite(y, 'rnd'); finite(s, 'rnd');
    return frac(Math.sin(x * 127.1 + y * 311.7 + s * 74.63) * 43758.5453);
  }

  function clamp255(v: number): number {
    return Math.floor(clamp(finite(v, 'clamp255'), 0, 255));
  }

  function gauss(v: number): number {
    finite(v, 'gauss');
    return Math.exp(-(v * v));
  }

  function colorComponents(value: unknown, length: number, name: string): number[] {
    if (!Array.isArray(value) || value.length !== length) {
      throw new Error(`${name} expects color arrays with ${length} components`);
    }
    return Array.from(value, component => finite(component, name));
  }

  function mix(a: unknown, b: unknown, t: number): number[] {
    const first = colorComponents(a, 3, 'mix');
    const second = colorComponents(b, 3, 'mix');
    return first.map((value, index) => lerp(value, second[index], t));
  }

  /** FNV-1a over UTF-16 code units, normalized to [0, 1). Not cryptographic. */
  function hash(value: number | string, seed = 0): number {
    if (typeof value !== 'string') finite(value, 'hash');
    finite(seed, 'hash');
    let result = (2166136261 ^ seed) >>> 0;
    const text = String(value);
    for (let i = 0; i < text.length; i++) {
      result = Math.imul(result ^ text.charCodeAt(i), 16777619);
    }
    // Avalanche nearby inputs before normalization.
    result ^= result >>> 16;
    result = Math.imul(result, 0x7feb352d);
    result ^= result >>> 15;
    result = Math.imul(result, 0x846ca68b);
    return ((result ^ (result >>> 16)) >>> 0) / 4294967296;
  }

  /** Seeded two-dimensional value noise with smooth interpolation. */
  function noise(x: number, y = 0, seed = 0): number {
    finite(x, 'noise'); finite(y, 'noise'); finite(seed, 'noise');
    const ix = Math.floor(x), iy = Math.floor(y);
    const sx = cubicEase(x - ix), sy = cubicEase(y - iy);
    const sample = (dx: number, dy: number) => hash(`${ix + dx},${iy + dy}`, seed);
    return lerp(lerp(sample(0, 0), sample(1, 0), sx), lerp(sample(0, 1), sample(1, 1), sx), sy);
  }

  function fractal(x: number, y = 0, octaves = 4, persistence = 0.5, lacunarity = 2, seed = 0): number {
    finite(x, 'fractal'); finite(y, 'fractal'); finite(octaves, 'fractal');
    finite(persistence, 'fractal'); finite(lacunarity, 'fractal'); finite(seed, 'fractal');
    if (!Number.isInteger(octaves) || octaves < 1 || octaves > 32) throw new Error('fractal expects 1 to 32 integer octaves');
    if (persistence < 0 || persistence > 1 || lacunarity <= 0) throw new Error('fractal expects persistence in [0, 1] and positive lacunarity');
    let total = 0, weight = 0, amplitude = 1;
    for (let i = 0; i < octaves; i++) {
      total += noise(x, y, seed + i) * amplitude;
      weight += amplitude;
      if (i + 1 < octaves && persistence !== 0) { x *= lacunarity; y *= lacunarity; }
      else break;
      amplitude *= persistence;
    }
    return total / weight;
  }
  const mathHelpers = { clamp, lerp, smooth, hash, sq, frac, rnd, clamp255, gauss, mix };
  return { mathHelpers, finite, clamp, lerp, hash, clamp255, colorComponents, noise, fractal };
}
