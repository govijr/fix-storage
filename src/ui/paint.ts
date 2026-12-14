import type { Rgb } from "../core/categories";

/**
 * A tiny 5×7 bitmap font: the glyphs that flicker inside the dots, and enough
 * letters to write a size like "31.2 GB" in big dot-matrix type.
 */
const FONT: Record<string, string[]> = {
  "0": [" ### ", "#   #", "#  ##", "# # #", "##  #", "#   #", " ### "],
  "1": ["  #  ", " ##  ", "  #  ", "  #  ", "  #  ", "  #  ", " ### "],
  "2": [" ### ", "#   #", "    #", "   # ", "  #  ", " #   ", "#####"],
  "3": ["#####", "   # ", "  #  ", "   # ", "    #", "#   #", " ### "],
  "4": ["   # ", "  ## ", " # # ", "#  # ", "#####", "   # ", "   # "],
  "5": ["#####", "#    ", "#### ", "    #", "    #", "#   #", " ### "],
  "6": ["  ## ", " #   ", "#    ", "#### ", "#   #", "#   #", " ### "],
  "7": ["#####", "    #", "   # ", "  #  ", " #   ", " #   ", " #   "],
  "8": [" ### ", "#   #", "#   #", " ### ", "#   #", "#   #", " ### "],
  "9": [" ### ", "#   #", "#   #", " ####", "    #", "   # ", " ##  "],
  ".": ["     ", "     ", "     ", "     ", "     ", " ##  ", " ##  "],
  G: [" ### ", "#   #", "#    ", "# ###", "#   #", "#   #", " ####"],
  B: ["#### ", "#   #", "#   #", "#### ", "#   #", "#   #", "#### "],
  M: ["#   #", "## ##", "# # #", "# # #", "#   #", "#   #", "#   #"],
  K: ["#   #", "#  # ", "# #  ", "##   ", "# #  ", "#  # ", "#   #"],
  T: ["#####", "  #  ", "  #  ", "  #  ", "  #  ", "  #  ", "  #  "],
  F: ["#####", "#    ", "#    ", "#### ", "#    ", "#    ", "#    "],
  R: ["#### ", "#   #", "#   #", "#### ", "# #  ", "#  # ", "#   #"],
  E: ["#####", "#    ", "#    ", "#### ", "#    ", "#    ", "#####"],
  D: ["#### ", "#   #", "#   #", "#   #", "#   #", "#   #", "#### "],
  A: [" ### ", "#   #", "#   #", "#####", "#   #", "#   #", "#   #"],
  C: [" ####", "#    ", "#    ", "#    ", "#    ", "#    ", " ####"],
  H: ["#   #", "#   #", "#   #", "#####", "#   #", "#   #", "#   #"],
  I: [" ### ", "  #  ", "  #  ", "  #  ", "  #  ", "  #  ", " ### "],
  J: ["  ###", "   # ", "   # ", "   # ", "   # ", "#  # ", " ##  "],
  L: ["#    ", "#    ", "#    ", "#    ", "#    ", "#    ", "#####"],
  N: ["#   #", "##  #", "# # #", "#  ##", "#   #", "#   #", "#   #"],
  O: [" ### ", "#   #", "#   #", "#   #", "#   #", "#   #", " ### "],
  P: ["#### ", "#   #", "#   #", "#### ", "#    ", "#    ", "#    "],
  Q: [" ### ", "#   #", "#   #", "#   #", "# # #", "#  # ", " ## #"],
  S: [" ####", "#    ", "#    ", " ### ", "    #", "    #", "#### "],
  U: ["#   #", "#   #", "#   #", "#   #", "#   #", "#   #", " ### "],
  V: ["#   #", "#   #", "#   #", "#   #", "#   #", " # # ", "  #  "],
  W: ["#   #", "#   #", "#   #", "# # #", "# # #", "# # #", " # # "],
  X: ["#   #", "#   #", " # # ", "  #  ", " # # ", "#   #", "#   #"],
  Y: ["#   #", "#   #", " # # ", "  #  ", "  #  ", "  #  ", "  #  "],
  Z: ["#####", "    #", "   # ", "  #  ", " #   ", "#    ", "#####"],
  " ": ["     ", "     ", "     ", "     ", "     ", "     ", "     "],
  "+": ["     ", "  #  ", "  #  ", "#####", "  #  ", "  #  ", "     "],
  "-": ["     ", "     ", "     ", "#####", "     ", "     ", "     "],
  "<": ["   # ", "  #  ", " #   ", "#    ", " #   ", "  #  ", "   # "],
  ">": [" #   ", "  #  ", "   # ", "    #", "   # ", "  #  ", " #   "],
  "#": [" # # ", " # # ", "#####", " # # ", "#####", " # # ", " # # "],
  "/": ["    #", "    #", "   # ", "  #  ", " #   ", "#    ", "#    "],
  ":": ["     ", " ##  ", " ##  ", "     ", " ##  ", " ##  ", "     "],
  ";": ["     ", " ##  ", " ##  ", "     ", " ##  ", "  #  ", " #   "],
  "=": ["     ", "     ", "#####", "     ", "#####", "     ", "     "],
  "%": ["##   ", "##  #", "   # ", "  #  ", " #   ", "#  ##", "   ##"],
  x: ["     ", "     ", "#   #", " # # ", "  #  ", " # # ", "#   #"],
  "*": ["     ", "# # #", " ### ", "#####", " ### ", "# # #", "     "],
};

/** Glyphs that cycle inside the dots, like code scrolling through them. */
export const GLYPHS = "<>#/:;=%x01*+";
/** Quieter glyphs for the faint field behind everything. */
export const FIELD_GLYPHS = ".:+-";

const BITS: Record<string, boolean[][]> = Object.fromEntries(
  Object.entries(FONT).map(([c, rows]) => [c, rows.map((row) => [...row].map((p) => p === "#"))]),
);

/** Stable pseudo-random number in [0, 1) for a pair of integers. */
export function hash(a: number, b: number): number {
  let h = Math.imul(a + 374761393, 668265263) ^ Math.imul(b + 1274126177, 2246822519);
  h = Math.imul(h ^ (h >>> 13), 3266489917);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

/** Stable number in [0, 1) for a string, such as a path. */
export function hashText(text: string): number {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 16777619);
  return hash(h, 7);
}

export const mix = (a: Rgb, b: Rgb, t: number): Rgb => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];

/** A BGRA pixel buffer with the few drawing operations the visualizations need. */
/**
 * Most pixels a canvas draws each frame. Bigger boxes are drawn smaller and the
 * engine stretches the frame to fill its box, so a Retina-sized canvas costs
 * this many pixels to draw and to send, not the box's full size.
 */
const PIXEL_BUDGET = 640_000;

export class Painter {
  constructor(private readonly pixelBudget = PIXEL_BUDGET) {}

  /** The size drawn at: the box divided by `scale`. */
  width = 0;
  height = 0;
  /** How many box pixels each drawn pixel covers, across and down. */
  scale = 1;
  buffer: Buffer = Buffer.alloc(0);

  /** Sizes the canvas for a box. Returns true when the drawing size changed. */
  resize(boxWidth: number, boxHeight: number): boolean {
    boxWidth = Math.max(1, Math.floor(boxWidth));
    boxHeight = Math.max(1, Math.floor(boxHeight));
    const scale = Math.max(1, Math.sqrt((boxWidth * boxHeight) / this.pixelBudget));
    const width = Math.max(1, Math.round(boxWidth / scale));
    const height = Math.max(1, Math.round(boxHeight / scale));
    this.scale = boxWidth / width;
    if (width === this.width && height === this.height) return false;
    this.width = width;
    this.height = height;
    this.buffer = Buffer.alloc(width * height * 4);
    return true;
  }

  /** The frame to present. The engine resamples it to the box it is shown in. */
  frame(): { bgra: Buffer; width: number; height: number } {
    return { bgra: this.buffer, width: this.width, height: this.height };
  }

  clear(background: Rgb) {
    const { buffer } = this;
    for (let i = 0; i < buffer.length; i += 4) {
      buffer[i] = background[2];
      buffer[i + 1] = background[1];
      buffer[i + 2] = background[0];
      buffer[i + 3] = 255;
    }
  }

  blend(x: number, y: number, color: Rgb, alpha: number) {
    if (alpha <= 0 || x < 0 || y < 0 || x >= this.width || y >= this.height) return;
    if (alpha > 1) alpha = 1;
    const i = (y * this.width + x) * 4;
    const b = this.buffer;
    b[i] += (color[2] - b[i]) * alpha;
    b[i + 1] += (color[1] - b[i + 1]) * alpha;
    b[i + 2] += (color[0] - b[i + 2]) * alpha;
  }

  /** An anti-aliased disc, with an optional soft glow around it. */
  dot(cx: number, cy: number, radius: number, color: Rgb, alpha: number, glow = 0) {
    if (alpha <= 0.004 || radius <= 0) return;
    const reach = glow > 0 ? radius * 2.6 : radius + 1;
    const xa = Math.floor(cx - reach);
    const xb = Math.ceil(cx + reach);
    const ya = Math.floor(cy - reach);
    const yb = Math.ceil(cy + reach);
    for (let y = ya; y <= yb; y++) {
      for (let x = xa; x <= xb; x++) {
        const d = Math.hypot(x + 0.5 - cx, y + 0.5 - cy);
        let a = Math.min(1, Math.max(0, radius + 0.5 - d)) * alpha;
        if (glow > 0) {
          const g = d / (radius * 1.5);
          a += glow * alpha * Math.exp(-g * g) * (1 - a);
        }
        if (a > 0.004) this.blend(x, y, color, a);
      }
    }
  }

  /** One glyph of the bitmap font, centered on (cx, cy), `scale` pixels per font pixel. */
  glyph(char: string, cx: number, cy: number, scale: number, color: Rgb, alpha: number) {
    const bits = BITS[char];
    if (!bits || alpha <= 0.004) return;
    const s = Math.max(1, Math.round(scale));
    const x0 = Math.round(cx - (5 * s) / 2);
    const y0 = Math.round(cy - (7 * s) / 2);
    for (let row = 0; row < 7; row++) {
      for (let col = 0; col < 5; col++) {
        if (!bits[row][col]) continue;
        for (let dy = 0; dy < s; dy++) for (let dx = 0; dx < s; dx++) this.blend(x0 + col * s + dx, y0 + row * s + dy, color, alpha);
      }
    }
  }

  /** Solid pixel text in capitals, `scale` pixels per font pixel, from (x, y) at its top left. */
  text(text: string, x: number, y: number, scale: number, color: Rgb, alpha: number) {
    const s = Math.max(1, Math.round(scale));
    let cursor = Math.round(x);
    for (const char of text.toUpperCase()) {
      this.glyph(char, cursor + (5 * s) / 2, Math.round(y) + (7 * s) / 2, s, color, alpha);
      cursor += 6 * s;
    }
  }

  static textWidth(text: string, scale: number): number {
    return Math.max(0, text.length * 6 - 1) * Math.max(1, Math.round(scale));
  }

  /** Width in pixels of `text` drawn by `bigText` with a given dot pitch. */
  static bigTextWidth(text: string, pitch: number): number {
    return Math.max(0, text.length * 6 - 1) * pitch;
  }

  /**
   * Writes text as dot-matrix type: every font pixel is a dot `pitch` apart.
   * `reveal` (0..1) lights the dots left to right, for a typed-in look.
   */
  bigText(text: string, x: number, y: number, pitch: number, color: Rgb, alpha: number, reveal = 1) {
    const radius = pitch * 0.36;
    const columns = text.length * 6;
    let cursor = 0;
    for (const char of text.toUpperCase()) {
      const bits = BITS[char] ?? BITS[" "];
      for (let row = 0; row < 7; row++) {
        for (let col = 0; col < 5; col++) {
          const lit = (cursor + col) / columns <= reveal;
          const cx = x + (cursor + col) * pitch + pitch / 2;
          const cy = y + row * pitch + pitch / 2;
          if (bits[row][col] && lit) this.dot(cx, cy, radius, color, alpha, 0.25);
          else this.dot(cx, cy, radius * 0.45, color, alpha * 0.08);
        }
      }
      cursor += 6;
    }
  }
}

/** Largest frame expanded here, so very large displays don't need a huge extra buffer (20 MB). */
const MAX_OUTPUT_PIXELS = 5_000_000;

/**
 * Presents a painter's frame at its box's full size. Pixel would otherwise
 * interpolate the small frame, and smooth gradients compress badly: duplicated
 * pixels and rows, with five bits per color channel, compress far better, so
 * the terminal keeps up instead of freezing on a backlog of frames.
 */
export class Expander {
  private output = Buffer.alloc(0);
  private width = 0;
  private height = 0;

  resize(boxWidth: number, boxHeight: number) {
    const width = Math.max(1, Math.floor(boxWidth));
    const height = Math.max(1, Math.floor(boxHeight));
    if (width === this.width && height === this.height) return;
    this.width = width;
    this.height = height;
    this.output = width * height <= MAX_OUTPUT_PIXELS ? Buffer.alloc(width * height * 4) : Buffer.alloc(0);
  }

  frame(paint: Painter, background: Rgb): { bgra: Buffer; width: number; height: number } {
    const { width, height, output } = this;
    if (!output.length || (width === paint.width && height === paint.height)) return paint.frame();
    const src = new Uint32Array(paint.buffer.buffer, paint.buffer.byteOffset, paint.width * paint.height);
    const dst = new Uint32Array(output.buffer, output.byteOffset, width * height);
    const [r, g, b] = background;
    const bg = (0xff000000 | (Math.round(r) << 16) | (Math.round(g) << 8) | Math.round(b)) >>> 0;
    let previous = -1;
    for (let y = 0; y < height; y++) {
      const row = Math.floor((y * paint.height) / height);
      const start = y * width;
      if (row === previous) dst.copyWithin(start, start - width, start);
      else {
        const from = row * paint.width;
        for (let x = 0; x < width; x++) {
          const pixel = src[from + Math.floor((x * paint.width) / width)];
          dst[start + x] = pixel === bg ? pixel : pixel & 0xfff8f8f8;
        }
        previous = row;
      }
    }
    return { bgra: output, width, height };
  }
}
