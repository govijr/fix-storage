import { CATEGORY, type CategoryId, type Rgb } from "../core/categories";
import type { Verdict } from "../core/classify";
import { size } from "../core/format";
import type { Presenter } from "./bar";
import { Expander, Painter, hash, hashText, mix } from "./paint";
import { theme } from "./theme";
import type { VizHit, VizModel } from "./viz";

/**
 * The disk as a river of stardust. The full height is the drive's capacity:
 * each category is a band as thick as its share of it, made of glowing strands,
 * one bundle per folder. Free space is the empty sky above. The river flows and
 * sways, but only thickness means anything. Junk glitters. When something is
 * cleared its band thins and the dust it leaves rises away.
 */

interface Strand {
  /** Category and key together: one folder can be counted under two categories. */
  id: string;
  key: string;
  category: CategoryId;
  verdict: Verdict;
  color: Rgb;
  /** Share of capacity it should have, and the share drawn right now. */
  target: number;
  shown: number;
  bytes: number;
}

interface Dust {
  x: number;
  y: number;
  vx: number;
  vy: number;
  life: number;
  span: number;
  color: Rgb;
}

interface Star {
  x: number;
  y: number;
  phase: number;
  bright: number;
}

/** Horizontal step between computed columns, in pixels. */
const STEP = 2;
const PIXEL_BUDGET = 320_000;
const REVEAL_SECONDS = 2.2;
const COUNTER_SECONDS = 5;
/** Glitter: share of strand points that sparkle, by label. */
const GLITTER: Record<Verdict, number> = { junk: 0.022, unused: 0.008, yours: 0.0015, system: 0.001 };

export class GalaxyCanvas {
  // Dense, noisy bands are expensive to encode and send through a terminal.
  private readonly paint = new Painter(PIXEL_BUDGET);
  private readonly expander = new Expander();
  private boxWidth = 0;
  private boxHeight = 0;
  private settled = false;
  private drawnTheme = theme();
  private cell = 12;
  private strands: Strand[] = [];
  private byKey = new Map<string, Strand>();
  private dust: Dust[] = [];
  private stars: Star[] = [];
  private model: VizModel | null = null;
  private epoch = "";
  private wasScanning = false;
  private time = 0;
  private reveal = 0;
  /** Edges of every strand at every column, bottom to top: (strands + 1) per column. */
  private edges = new Float32Array(0);
  private columns = 0;

  /** Bytes of capacity per measured byte. Locked once the scan finishes, so clearing thins bands instead of stretching the rest. */
  private ratio = 0;
  private capacity = 1;
  private lastTotal = -1;
  private freed = 0;
  private shownFreed = 0;
  private freedAt = -Infinity;
  private freedSince = -Infinity;

  constructor(private readonly presenter: Presenter) {}

  resize(width: number, height: number, cell: number) {
    width = Math.max(1, Math.floor(width));
    height = Math.max(1, Math.floor(height));
    if (width !== this.boxWidth || height !== this.boxHeight) {
      this.settled = false;
      this.boxWidth = width;
      this.boxHeight = height;
      this.expander.resize(width, height);
    }
    const changed = this.paint.resize(width, height);
    const nextCell = Math.max(5, cell / this.paint.scale);
    if (changed || nextCell !== this.cell) this.settled = false;
    this.cell = nextCell;
    if (!changed) return;
    const count = Math.round((this.paint.width * this.paint.height) / 2600);
    this.stars = Array.from({ length: count }, (_, i) => ({
      x: hash(i, 1) * this.paint.width,
      y: hash(i, 2) * this.paint.height,
      phase: hash(i, 3) * Math.PI * 2,
      bright: hash(i, 4) ** 3,
    }));
  }

  setModel(model: VizModel) {
    if (model === this.model) return;
    this.settled = false;
    if (model.epoch !== this.epoch || (model.scanning && !this.wasScanning)) {
      this.epoch = model.epoch;
      this.strands = [];
      this.byKey.clear();
      this.dust = [];
      this.reveal = 0;
      this.ratio = 0;
      this.lastTotal = -1;
      this.freed = 0;
      this.shownFreed = 0;
      this.freedAt = -Infinity;
    }
    // Scan estimates are replaced by individual folders at completion.
    // They are not deleted files and should not emit dust.
    const finishing = this.wasScanning && !model.scanning;
    if (finishing) {
      this.strands = [];
      this.byKey.clear();
    }
    this.wasScanning = model.scanning;
    this.model = model;

    // Strands in drawing order, bottom to top: categories in their usual order, biggest folder first.
    const sum = model.categories.reduce((total, c) => total + c.size, 0);
    const capacity = Math.max(model.total, model.used, sum, 1);
    const used = Math.min(capacity, Math.max(model.used, 0));
    // Measured sizes are estimates: fit them into what the filesystem says is used.
    // While scanning, show what has been measured as it is; once done, fit it to the filesystem's figure and keep that.
    if (model.scanning) this.ratio = 0;
    else if (this.ratio === 0 && sum > 0) this.ratio = used / sum;
    const ratio = this.ratio || 1;
    this.capacity = capacity;
    const scale = ratio / capacity;
    const { light } = theme();
    const next: Strand[] = [];
    const seen = new Set<string>();
    for (const category of model.categories) {
      for (const item of category.items) {
        const id = `${category.id}\u0000${item.key}`;
        seen.add(id);
        let strand = this.byKey.get(id);
        if (!strand) {
          const h = hashText(item.key);
          strand = {
            id,
            key: item.key,
            category: category.id,
            verdict: item.verdict,
            // Neighbouring folders get slightly different shades: lighter on dark, deeper on light, never washed out.
            color: light
              ? mix(category.color, [0, 0, 0], 0.18 * hash(Math.floor(h * 1e6), 5))
              : mix(category.color, [255, 255, 255], 0.06 + 0.26 * hash(Math.floor(h * 1e6), 5)),
            target: 0,
            shown: 0,
            bytes: 0,
          };
          this.byKey.set(id, strand);
        }
        strand.verdict = item.verdict;
        strand.target = item.size * scale;
        if (finishing) strand.shown = strand.target;
        strand.bytes = item.size;
        next.push(strand);
      }
    }
    // Keep what just went away until it has thinned out, where it was.
    for (const strand of this.strands) {
      if (seen.has(strand.id)) continue;
      strand.target = 0;
      strand.bytes = 0;
      if (strand.shown > 1e-5) {
        const at = next.findIndex((s) => s.category === strand.category);
        next.splice(at >= 0 ? at : next.length, 0, strand);
      } else this.byKey.delete(strand.id);
    }
    this.strands = next;

    const total = sum;
    if (!finishing && !model.scanning && this.lastTotal >= 0 && total < this.lastTotal) {
      if (this.time - this.freedAt > COUNTER_SECONDS) this.freedSince = this.time;
      this.freed += this.lastTotal - total;
      this.freedAt = this.time;
    }
    this.lastTotal = total;
  }

  hit(x: number, y: number): VizHit | null {
    x /= this.paint.scale;
    y /= this.paint.scale;
    const n = this.strands.length;
    if (n === 0 || this.columns === 0) return null;
    const c = Math.max(0, Math.min(this.columns - 1, Math.round(x / STEP)));
    const base = c * (n + 1);
    for (let k = 0; k < n; k++) {
      const bottom = this.edges[base + k];
      const top = this.edges[base + k + 1];
      if (y <= bottom && y >= top && bottom - top >= 0.5) {
        const strand = this.strands[k];
        return strand.bytes > 0 ? { key: strand.key, category: strand.category } : null;
      }
    }
    return null;
  }

  step(dt: number) {
    const model = this.model;
    if (!model || this.paint.width <= 1) return;
    if (this.settled && this.drawnTheme === theme()) return;
    // A slow terminal may skip frames. Keep the reveal on wall time, but
    // bound the integration step for the particles.
    this.reveal = Math.min(1, this.reveal + dt / REVEAL_SECONDS);
    dt = Math.min(dt, 0.1);
    this.time += dt;
    this.ease(dt, model.scanning);
    this.layout();
    this.advance(dt);
    this.draw(model);
    this.present();
    this.drawnTheme = theme();
    // Leave the final image on the surface until something changes.
    this.settled = !model.scanning && this.reveal === 1 && this.dust.length === 0
      && this.time - this.freedAt >= COUNTER_SECONDS
      && this.strands.every((strand) => strand.shown === strand.target);
  }

  private present() {
    this.presenter.present(this.expander.frame(this.paint, theme().bg));
  }

  // ---- motion ---------------------------------------------------------------------

  private get riverHeight(): number {
    return this.paint.height * 0.84;
  }

  private ease(dt: number, scanning: boolean) {
    const k = Math.min(1, dt * 4);
    const area = this.paint.width / 260;
    for (let i = 0; i < this.strands.length; i++) {
      const strand = this.strands[i];
      const before = strand.shown;
      strand.shown += (strand.target - strand.shown) * k;
      if (Math.abs(strand.target - strand.shown) < 1e-6) strand.shown = strand.target;
      const lost = (before - strand.shown) * this.riverHeight;
      if (lost > 0.05 && !scanning) this.shed(i, lost * area, strand.color);
    }
  }

  /** Emits rising dust from strand i, about `amount` specks. */
  private shed(index: number, amount: number, color: Rgb) {
    let count = Math.floor(amount) + (Math.random() < amount % 1 ? 1 : 0);
    count = Math.min(count, 80);
    const n = this.strands.length;
    const scale = this.cell / 12;
    for (let i = 0; i < count; i++) {
      const c = Math.floor(Math.random() * Math.max(1, this.columns));
      const base = c * (n + 1);
      const bottom = this.edges[base + index] ?? 0;
      const top = this.edges[base + index + 1] ?? 0;
      const span = 0.8 + Math.random() * 1.2;
      this.dust.push({
        x: c * STEP,
        y: top + (bottom - top) * Math.random(),
        vx: (Math.random() - 0.3) * 50 * scale,
        vy: -(25 + Math.random() * 90) * scale,
        life: span,
        span,
        color: Math.random() < 0.3 ? theme().ink : color,
      });
    }
    if (this.dust.length > 4000) this.dust.splice(0, this.dust.length - 4000);
  }

  private advance(dt: number) {
    let kept = 0;
    for (const d of this.dust) {
      d.life -= dt;
      if (d.life <= 0) continue;
      d.x += d.vx * dt;
      d.y += d.vy * dt;
      d.vy *= 1 - Math.min(1, dt * 0.6);
      this.dust[kept++] = d;
    }
    this.dust.length = kept;
    this.shownFreed += (this.freed - this.shownFreed) * Math.min(1, dt * 4);
    if (Math.abs(this.freed - this.shownFreed) < 1e5) this.shownFreed = this.freed;
  }

  /** Where every strand's edges are at every column this frame. */
  private layout() {
    const { width, height } = this.paint;
    const n = this.strands.length;
    this.columns = Math.ceil(width / STEP) + 1;
    if (this.edges.length !== this.columns * (n + 1)) this.edges = new Float32Array(this.columns * (n + 1));
    const river = this.riverHeight;
    const sway = height * 0.06;
    const floor = height - (height - river) / 2;
    const t = this.time;

    // Category boundaries get their own gentle wobble, never more than a third of the thinner side.
    const groups: Array<{ start: number; end: number; thick: number }> = [];
    for (let k = 0; k < n; k++) {
      const last = groups[groups.length - 1];
      if (last && this.strands[last.start].category === this.strands[k].category) {
        last.end = k + 1;
        last.thick += this.strands[k].shown * river;
      } else groups.push({ start: k, end: k + 1, thick: this.strands[k].shown * river });
    }
    const wobble = groups.map((g, j) => {
      const next = groups[j + 1];
      return next ? Math.min(height * 0.035, g.thick / 2.5, next.thick / 2.5) : 0;
    });

    for (let c = 0; c < this.columns; c++) {
      const x = c * STEP;
      const wave =
        sway * (0.55 * Math.sin(x * 0.0042 - t * 0.45) + 0.3 * Math.sin(x * 0.0095 + 1.3 - t * 0.3) + 0.15 * Math.sin(x * 0.021 + 4 - t * 0.7));
      const base = c * (n + 1);
      let y = floor + wave;
      this.edges[base] = y;
      for (let j = 0; j < groups.length; j++) {
        const g = groups[j];
        const bottom = y;
        const offset = wobble[j] * Math.sin(x * (0.0035 + (j % 3) * 0.0011) + j * 2.1 - t * 0.35);
        const prevOffset = j > 0 ? wobble[j - 1] * Math.sin(x * (0.0035 + ((j - 1) % 3) * 0.0011) + (j - 1) * 2.1 - t * 0.35) : 0;
        const top = bottom - g.thick - offset + prevOffset;
        // Folders split their category's band by their share of it.
        const inner = g.thick > 0 ? (bottom - top) / g.thick : 0;
        let cursor = bottom;
        for (let k = g.start; k < g.end; k++) {
          cursor -= this.strands[k].shown * river * inner;
          this.edges[base + k + 1] = cursor;
        }
        y = top;
      }
    }
  }

  // ---- drawing ------------------------------------------------------------------------

  /** A one-pixel-wide mark at a fractional height, split across the two rows it falls between. */
  private mark(x: number, y: number, color: Rgb, alpha: number) {
    const row = Math.floor(y);
    const f = y - row;
    this.paint.blend(x, row, color, alpha * (1 - f));
    this.paint.blend(x, row + 1, color, alpha * f);
    this.paint.blend(x + 1, row, color, alpha * (1 - f) * 0.7);
    this.paint.blend(x + 1, row + 1, color, alpha * f * 0.7);
  }

  private draw(model: VizModel) {
    const { paint, time: t } = this;
    const { width, height } = paint;
    const th = theme();
    paint.clear(th.bg);

    // The sky.
    for (const star of this.stars) {
      const twinkle = 0.5 + 0.5 * Math.sin(t * (0.6 + star.bright * 2) + star.phase);
      const alpha = (th.light ? 0.1 : 0.12) + (th.light ? 0.25 : 0.6) * star.bright * twinkle;
      paint.blend(Math.floor(star.x), Math.floor(star.y), th.ink, alpha);
      if (star.bright > 0.6) paint.dot(star.x, star.y, 1.1, th.ink, alpha * 0.7, 0.4);
    }

    // The river: strands of light inside every folder's band.
    const n = this.strands.length;
    const boost = th.light ? 1.35 : 1.1;
    const tick = Math.floor(t * 5);
    const front = this.reveal * width * 1.35;
    for (let k = 0; k < n; k++) {
      const strand = this.strands[k];
      const thick = strand.shown * this.riverHeight;
      if (thick < 0.3) continue;
      const lines = Math.max(1, Math.round(thick / 2.4));
      const bodyFocus = model.focus && model.focus !== strand.category ? 0.28 : 1;
      const bodySeed = hash(k, 99);
      const grainColor = mix(strand.color, th.ink, th.light ? 0 : 0.3);
      const sparkleColor = mix(strand.color, th.ink, th.light ? 0.1 : 0.7);
      // The band's body: a soft glow that brightens and dims along it, with fine grain in it.
      for (let c = 0; c < this.columns; c++) {
        const x = c * STEP;
        if (x >= width || x > front) break;
        const edgeFade = Math.min(1, (front - x) / (width * 0.35));
        const base = c * (n + 1);
        const bottom = this.edges[base + k];
        const top = this.edges[base + k + 1];
        const swell = 0.5 + 0.5 * Math.sin(x * (0.002 + bodySeed * 0.003) + bodySeed * 30 - t * 0.4);
        const body = (th.light ? 0.3 : 0.15) + (th.light ? 0.25 : 0.24) * swell;
        const a = Math.min(1, body * bodyFocus * edgeFade);
        const y0 = Math.max(0, Math.ceil(top));
        const y1 = Math.min(height - 1, Math.floor(bottom));
        // Straight into the buffer: this loop covers the whole river every frame.
        const [cr, cg, cb] = strand.color;
        const buf = paint.buffer;
        const wide = x + 1 < width;
        for (let y = y0, i = (y0 * width + x) * 4; y <= y1; y++, i += width * 4) {
          buf[i] += (cb - buf[i]) * a;
          buf[i + 1] += (cg - buf[i + 1]) * a;
          buf[i + 2] += (cr - buf[i + 2]) * a;
          if (wide) {
            buf[i + 4] += (cb - buf[i + 4]) * a;
            buf[i + 5] += (cg - buf[i + 5]) * a;
            buf[i + 6] += (cr - buf[i + 6]) * a;
          }
        }
        const grains = (bottom - top) * 0.12;
        for (let g = 0; g < grains; g++) {
          const h = hash(c * 977 + g * 31 + k * 7, tick + g);
          if (h > 0.55) continue;
          const gy = top + (bottom - top) * hash(c * 13 + g, k * 5 + g * 3);
          paint.blend(x + (g & 1), Math.floor(gy), grainColor, (0.25 + h) * bodyFocus * edgeFade);
        }
      }
      const focus = model.focus && model.focus !== strand.category ? 0.28 : 1;
      const lit = model.highlight === strand.key;
      const glitter = 1 - GLITTER[strand.verdict] * (lit ? 3 : 1);
      for (let s = 0; s < lines; s++) {
        const r = (s + 0.5) / lines;
        const seed = hash(k * 131 + s, 17);
        const freq = 0.0035 + seed * 0.004;
        const color = lit ? mix(strand.color, th.ink, 0.4) : mix(strand.color, th.ink, seed > 0.82 ? 0.35 : 0);
        const jitter = Math.min(1.6, (thick / lines) * 0.45);
        for (let c = 0; c < this.columns; c++) {
          const x = c * STEP;
          if (x >= width || x > front) break;
          const edgeFade = Math.min(1, (front - x) / (width * 0.35));
          const base = c * (n + 1);
          const bottom = this.edges[base + k];
          const top = this.edges[base + k + 1];
          const y = bottom + (top - bottom) * r + Math.sin(x * 0.017 + s * 1.7 + k + t * 0.6) * jitter;
          const glow = 0.5 + 0.5 * Math.sin(x * freq + seed * 40 - t * 0.55);
          const alpha = (0.32 + 0.68 * glow * glow) * focus * edgeFade * boost * (lit ? 1.4 : 1);
          this.mark(x, y, color, Math.min(1, alpha));
          if (hash(c * 7 + s * 131, k * 13 + tick) > glitter) {
            paint.dot(x + 0.5, y, 1.2, sparkleColor, 0.9 * focus * edgeFade, th.light ? 0 : 0.6);
          }
        }
      }
    }

    // Dust from what was cleared.
    for (const d of this.dust) {
      const alpha = Math.min(1, (d.life / d.span) * 1.5);
      paint.blend(Math.round(d.x), Math.round(d.y), d.color, alpha);
      paint.blend(Math.round(d.x) + 1, Math.round(d.y), d.color, alpha * 0.8);
      paint.blend(Math.round(d.x), Math.round(d.y) + 1, d.color, alpha * 0.8);
    }

    this.labels(model);
    this.counter();
  }

  /** Category names on dark plates, where the band is thick enough to hold one; free space up top. */
  private labels(model: VizModel) {
    const { paint } = this;
    const th = theme();
    const scale = Math.max(1, Math.round(this.cell / 7));
    const textHeight = 7 * scale;
    const n = this.strands.length;
    if (this.columns === 0 || this.reveal < 0.6) return;
    const appear = Math.min(1, (this.reveal - 0.6) / 0.3);

    const plate = (text: string, x: number, y: number, color: Rgb, alpha: number) => {
      const w = Painter.textWidth(text, scale);
      const pad = scale * 2;
      const x0 = Math.max(pad, Math.min(paint.width - w - pad, x - w / 2));
      const y0 = y - textHeight / 2;
      for (let py = Math.floor(y0 - pad); py < y0 + textHeight + pad; py++) {
        for (let px = Math.floor(x0 - pad); px < x0 + w + pad; px++) paint.blend(px, py, th.bg, 0.78 * alpha);
      }
      paint.text(text, x0, y0, scale, color, alpha);
    };

    let start = 0;
    let index = 0;
    while (start < n) {
      const category = this.strands[start].category;
      let end = start;
      let thick = 0;
      while (end < n && this.strands[end].category === category) thick += this.strands[end++].shown * this.riverHeight;
      if (thick > textHeight * 1.9) {
        const x = this.paint.width * (0.1 + 0.8 * hash(index * 7 + category.length, 77));
        const c = Math.min(this.columns - 1, Math.round(x / STEP));
        const base = c * (n + 1);
        const y = (this.edges[base + start] + this.edges[base + end]) / 2;
        const bytes = model.categories.find((cat) => cat.id === category)?.size ?? 0;
        const dim = model.focus && model.focus !== category ? 0.35 : 1;
        const name = CATEGORY[category].name;
        plate(thick > textHeight * 4 ? `${name} ${size(bytes)}` : name, x, y, mix(CATEGORY[category].color, th.ink, th.light ? 0 : 0.55), appear * dim);
      }
      start = end;
      index++;
    }

    // Free space: the sky above the river.
    const drawn = this.strands.reduce((total, strand) => total + strand.shown, 0);
    const free = Math.max(0, this.capacity * (1 - drawn));
    const c = Math.round(this.columns * 0.92);
    const top = this.edges[Math.min(this.columns - 1, c) * (n + 1) + n] ?? 0;
    if (model.total > 0 && top > textHeight * 3) plate(`FREE ${size(free)}`, this.paint.width * 0.9, top / 2, th.muted, appear);
  }

  private counter() {
    const since = this.time - this.freedAt;
    if (this.freed <= 0 || since >= COUNTER_SECONDS) return;
    const th = theme();
    const fade = Math.min(1, (COUNTER_SECONDS - since) / 0.8);
    const text = `${size(this.shownFreed)} FREED`;
    const pitch = Math.max(3, Math.round(this.cell * 0.42));
    const reveal = Math.min(1, (this.time - this.freedSince) / 0.6);
    const x = this.cell;
    const y = this.cell;
    const w = Painter.bigTextWidth(text, pitch);
    for (let py = Math.floor(y - pitch); py < y + 8 * pitch; py++) {
      for (let px = Math.floor(x - pitch); px < x + w + pitch; px++) this.paint.blend(px, py, th.bg, 0.82 * fade);
    }
    this.paint.bigText(text, x, y, pitch, th.green, fade, reveal);
  }
}
