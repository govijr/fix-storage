import type { CategoryId, Rgb } from "../core/categories";
import type { Verdict } from "../core/classify";
import { size } from "../core/format";
import { Expander, FIELD_GLYPHS, GLYPHS, Painter, hash, hashText, mix } from "./paint";
import { theme } from "./theme";
import type { Presenter } from "./bar";

/**
 * The treemap: every folder a block of dots with a glyph flickering inside each,
 * over a faint field of glyphs. (The galaxy view lives in galaxy.ts.)
 *
 * Blocks are laid out from the largest size each thing has had since the scan
 * started. What exists now only decides how many of their cells are lit. So
 * when something is removed, its dots fall and the rest of the picture stays
 * where it is.
 */

/** Most pixels the treemap draws itself each frame. */
const PIXEL_BUDGET = 400_000;

export type VizView = "galaxy" | "map";

export interface VizItem {
  /** Stable id: the item's path, or "<category>:rest" for what the list doesn't show. */
  key: string;
  size: number;
  verdict: Verdict;
}

export interface VizCategory {
  id: CategoryId;
  color: Rgb;
  size: number;
  items: VizItem[];
}

export interface VizModel {
  view: VizView;
  /** Bytes in use on the drive, and its capacity. */
  used: number;
  total: number;
  categories: VizCategory[];
  /** Category to bring forward; the others dim. Null shows all alike. */
  focus: CategoryId | null;
  /** Item to light up. */
  highlight: string | null;
  scanning: boolean;
  /** Changes when the drive on screen changes; everything starts over. */
  epoch: string;
}

export interface VizHit {
  key: string;
  category: CategoryId;
}

/** One lit cell of the grid. */
interface Spot {
  x: number;
  y: number;
  /** Point in the growth animation (0..1) where it appears. */
  t: number;
  /** Drawn as a bare glyph, without its dot: the ragged edge of a leaf cluster. */
  bare?: boolean;
}

/** The cells one item can light: a rectangle of the map. */
interface Group {
  key: string;
  category: CategoryId;
  verdict: Verdict;
  color: Rgb;
  /** In the order they light up; the last ones go first when the item shrinks. */
  spots: Spot[];
  /** Size the shape was laid out for. */
  bytes: number;
  /** Cells lit right now. */
  lit: number;
}

interface Leaf {
  x: number;
  y: number;
  vx: number;
  vy: number;
  age: number;
  phase: number;
  color: Rgb;
  radius: number;
  seed: number;
}

/** How fast the glyphs inside a dot change, per second. Junk fidgets. */
const FLICKER: Record<Verdict, number> = { yours: 0.5, system: 0.15, unused: 1.4, junk: 3.2 };

const GROW_SECONDS = 3.4;
const POP_SECONDS = 0.3;
const COUNTER_SECONDS = 5;

export class VizCanvas {
  // Drawn small and expanded on the way out: a full-size, twinkling frame 30
  // times a second is more than pixel can compress and Rex can take in.
  private readonly paint = new Painter(PIXEL_BUDGET);
  private readonly expander = new Expander();
  private cell = 12;
  private cols = 0;
  private rows = 0;
  private offsetX = 0;
  private offsetY = 0;

  private model: VizModel | null = null;
  private view: VizView | null = null;
  private epoch = "";
  private wasScanning = false;

  /** Largest size seen for each key and category since the scan started. */
  private peak = new Map<string, number>();
  private peakTotal = 0;
  private shapeKey = "";
  private groups: Group[] = [];
  /** Which group owns each cell: index into groups, -1 for nothing. */
  private owner = new Int32Array(0);
  /** Each cell's place in its group's spots, so hit testing is one lookup. */
  private spotAt = new Int32Array(0);

  private time = 0;
  /** Growth animation, 0..1. */
  private grow = 0;
  /** When each leaf first lit up, for its pop-in. */
  private born = new Map<string, number>();
  private leaves: Leaf[] = [];

  private lastTotal = -1;
  private freed = 0;
  private shownFreed = 0;
  private freedAt = -Infinity;
  private freedSince = -Infinity;

  constructor(private readonly presenter: Presenter) {}

  resize(width: number, height: number, cell: number) {
    this.expander.resize(width, height);
    const changed = this.paint.resize(width, height);
    cell = Math.max(6, Math.round(cell / this.paint.scale));
    if (!changed && cell === this.cell) return;
    this.cell = Math.max(6, cell);
    this.cols = Math.max(1, Math.floor(this.paint.width / this.cell));
    this.rows = Math.max(1, Math.floor(this.paint.height / this.cell));
    this.offsetX = (this.paint.width - this.cols * this.cell) / 2;
    this.offsetY = (this.paint.height - this.rows * this.cell) / 2;
    this.shapeKey = "";
  }

  setModel(model: VizModel) {
    const restart = model.epoch !== this.epoch || model.view !== this.view || (model.scanning && !this.wasScanning);
    if (restart) {
      this.epoch = model.epoch;
      this.view = model.view;
      this.peak.clear();
      this.peakTotal = 0;
      this.shapeKey = "";
      this.grow = 0;
      this.born.clear();
      this.leaves = [];
      this.lastTotal = -1;
      this.freed = 0;
      this.shownFreed = 0;
      this.freedAt = -Infinity;
    }
    this.wasScanning = model.scanning;
    this.model = model;
  }

  /** The item under a point in the canvas, if any. */
  hit(x: number, y: number): VizHit | null {
    x /= this.paint.scale;
    y /= this.paint.scale;
    const col = Math.floor((x - this.offsetX) / this.cell);
    const row = Math.floor((y - this.offsetY) / this.cell);
    if (col < 0 || row < 0 || col >= this.cols || row >= this.rows) return null;
    const index = this.owner[row * this.cols + col];
    const group = index >= 0 ? this.groups[index] : undefined;
    if (!group || group.lit === 0) return null;
    // Only cells that are lit right now count.
    const spot = this.spotAt[row * this.cols + col];
    return spot >= 0 && spot < group.lit ? { key: group.key, category: group.category } : null;
  }

  /** Advances by dt seconds and presents a frame. */
  step(dt: number) {
    const model = this.model;
    if (!model || this.paint.width <= 1) return;
    dt = Math.min(dt, 0.1);
    this.time += dt;
    this.grow = Math.min(1, this.grow + dt / GROW_SECONDS);

    this.update(model);
    this.advance(dt);
    this.draw(model);
    this.presenter.present(this.expander.frame(this.paint, theme().bg));
  }

  // ---- shape ----------------------------------------------------------------------

  /** Takes in the model's sizes: re-lays out the shape when a peak grew, and drops leaves for what shrank. */
  private update(model: VizModel) {
    let grew = false;
    let total = 0;
    for (const category of model.categories) {
      total += category.size;
      if (this.bump(category.id, category.size)) grew = true;
      for (const item of category.items) if (this.bump(qualify(category.id, item.key), item.size)) grew = true;
    }
    const peakTotal = Math.max(this.peakTotal, model.used, total);
    if (peakTotal > this.peakTotal * 1.02 || this.shapeKey === "") {
      this.peakTotal = peakTotal;
      grew = true;
    }

    const key = `${this.cols}x${this.rows}`;
    if (grew || key !== this.shapeKey) {
      const lit = new Map(this.groups.map((g) => [qualify(g.category, g.key), g.lit]));
      this.layoutMap(model);
      for (const group of this.groups) group.lit = lit.get(qualify(group.category, group.key)) ?? 0;
      this.shapeKey = key;
    }

    // What is lit now; whatever went dark falls.
    const current = new Map<string, number>();
    for (const category of model.categories) for (const item of category.items) current.set(qualify(category.id, item.key), item.size);
    for (const group of this.groups) {
      const bytes = current.get(qualify(group.category, group.key)) ?? 0;
      const lit = group.bytes > 0 ? Math.min(group.spots.length, Math.round((group.spots.length * bytes) / group.bytes)) : 0;
      if (lit < group.lit && !model.scanning) this.drop(group, lit, group.lit);
      group.lit = lit;
    }

    // Net bytes that left the disk. Moving to the Trash shrinks one thing and grows another, so it doesn't count.
    if (!model.scanning && this.lastTotal >= 0 && total < this.lastTotal) {
      if (this.time - this.freedAt > COUNTER_SECONDS) this.freedSince = this.time;
      this.freed += this.lastTotal - total;
      this.freedAt = this.time;
    }
    this.lastTotal = total;
  }

  private bump(key: string, bytes: number): boolean {
    const before = this.peak.get(key) ?? 0;
    if (bytes <= before * 1.02 && before > 0) return false;
    if (bytes <= 0) return false;
    this.peak.set(key, Math.max(before, bytes));
    return true;
  }

  private resetGrid() {
    this.owner = new Int32Array(this.cols * this.rows).fill(-1);
    this.spotAt = new Int32Array(this.cols * this.rows).fill(-1);
    this.groups = [];
  }

  private free(x: number, y: number): boolean {
    return x >= 0 && y >= 0 && x < this.cols && y < this.rows && this.owner[y * this.cols + x] === -1;
  }

  /** The disk as a treemap: categories, then items inside them, each a block of dots. */
  private layoutMap(model: VizModel) {
    this.resetGrid();
    const { cols, rows } = this;
    const categories = model.categories
      .map((c) => ({ c, bytes: this.peak.get(c.id) ?? 0 }))
      .filter((e) => e.bytes > 0)
      .sort((a, b) => b.bytes - a.bytes);
    for (const { c, rect } of squarify(categories.map((e) => ({ c: e.c, bytes: e.bytes })), { x: 0, y: 0, w: cols, h: rows })) {
      // A one-cell gutter between categories.
      const inner = { x: rect.x, y: rect.y, w: rect.w - (rect.x + rect.w < cols - 0.5 ? 1 : 0), h: rect.h - (rect.y + rect.h < rows - 0.5 ? 1 : 0) };
      const items = c.items
        .map((item) => ({ item, bytes: this.peak.get(qualify(c.id, item.key)) ?? 0 }))
        .filter((e) => e.bytes > 0)
        .sort((a, b) => b.bytes - a.bytes);
      for (const { item, rect: r } of squarify(items.map((e) => ({ item: e.item, bytes: e.bytes })), inner)) {
        const x0 = Math.round(r.x);
        const y0 = Math.round(r.y);
        // A gutter on the right and bottom of each block that has room for one.
        let x1 = Math.round(r.x + r.w);
        let y1 = Math.round(r.y + r.h);
        if (x1 - x0 >= 4 && x1 < Math.round(inner.x + inner.w)) x1--;
        if (y1 - y0 >= 4 && y1 < Math.round(inner.y + inner.h)) y1--;
        if (x1 <= x0 || y1 <= y0) continue;
        const index = this.groups.length;
        const group: Group = {
          key: item.key,
          category: c.id,
          verdict: item.verdict,
          // Neighbouring items of one category get slightly different shades, so their blocks read apart.
          color: mix(c.color, hashText(item.key) > 0.5 ? [255, 255, 255] : [0, 0, 0], 0.08 + 0.18 * hash(index, 11)),
          spots: [],
          bytes: this.peak.get(qualify(c.id, item.key)) ?? 0,
          lit: 0,
        };
        // Bottom row first, so a shrinking block empties from the top.
        for (let y = y1 - 1; y >= y0; y--) {
          for (let x = x0; x < x1; x++) {
            if (!this.free(x, y)) continue;
            this.owner[y * cols + x] = index;
            this.spotAt[y * cols + x] = group.spots.length;
            // A wave from the bottom left.
            group.spots.push({ x, y, t: 0.05 + 0.75 * ((x / cols) * 0.65 + ((rows - y) / rows) * 0.35) + 0.08 * hash(x, y) });
          }
        }
        this.groups.push(group);
      }
    }
  }

  // ---- falling leaves ---------------------------------------------------------------

  private center(x: number, y: number): [number, number] {
    return [this.offsetX + x * this.cell + this.cell / 2, this.offsetY + y * this.cell + this.cell / 2];
  }

  private drop(group: Group, from: number, to: number) {
    const scale = this.cell / 12;
    for (let i = to - 1; i >= from; i--) {
      const spot = group.spots[i];
      if (!spot || spot.t > this.grow) continue;
      const [x, y] = this.center(spot.x, spot.y);
      const delay = (to - 1 - i) / Math.max(1, to - from);
      this.leaves.push({
        x,
        y,
        vx: (Math.random() - 0.5) * 40 * scale,
        vy: -(20 + Math.random() * 60) * scale,
        age: -delay * 0.35,
        phase: Math.random() * Math.PI * 2,
        color: group.color,
        radius: this.cell * 0.42,
        seed: Math.floor(Math.random() * 1000),
      });
    }
    if (this.leaves.length > 2500) this.leaves.splice(0, this.leaves.length - 2500);
  }

  private advance(dt: number) {
    const scale = this.cell / 12;
    const gravity = 320 * scale;
    let kept = 0;
    for (const leaf of this.leaves) {
      leaf.age += dt;
      if (leaf.age > 0) {
        leaf.vy += gravity * dt;
        leaf.vy = Math.min(leaf.vy, 260 * scale);
        // Leaves sway as they fall.
        leaf.x += (leaf.vx + Math.sin(this.time * 3.2 + leaf.phase) * 34 * scale) * dt;
        leaf.y += leaf.vy * dt;
        leaf.vx *= 1 - Math.min(1, dt * 0.8);
      }
      if (leaf.y - leaf.radius > this.paint.height || leaf.age > 4) continue;
      this.leaves[kept++] = leaf;
    }
    this.leaves.length = kept;
    this.shownFreed += (this.freed - this.shownFreed) * Math.min(1, dt * 4);
    if (Math.abs(this.freed - this.shownFreed) < 1e5) this.shownFreed = this.freed;
  }

  // ---- drawing ------------------------------------------------------------------------

  private glyphAt(x: number, y: number, rate: number): string {
    const phase = hash(x + 911, y + 37);
    const tick = Math.floor(this.time * rate * (0.6 + phase * 0.8) + phase * 50);
    return GLYPHS[Math.floor(hash(x * 31 + tick, y) * GLYPHS.length)];
  }

  private draw(model: VizModel) {
    const { paint, cell, cols, rows } = this;
    const th = theme();
    const BG = th.bg;
    const WHITE = th.ink;
    paint.clear(BG);
    const glyphScale = Math.max(1, Math.floor((cell * 0.5) / 7));
    const radius = cell * 0.43;

    // The faint field behind everything.
    for (let y = 0; y < rows; y++) {
      for (let x = 0; x < cols; x++) {
        if (this.owner[y * cols + x] !== -1) continue;
        const h = hash(x, y);
        if (h > 0.24) continue;
        const [px, py] = this.center(x, y);
        const tick = Math.floor(this.time * 0.25 + h * 40);
        const char = FIELD_GLYPHS[Math.floor(hash(x + tick, y * 7) * FIELD_GLYPHS.length)];
        paint.glyph(char, px, py, 1, WHITE, (th.light ? 0.1 : 0.07) + 0.05 * hash(y, x));
      }
    }

    // The blocks.
    for (const group of this.groups) {
      const dim = model.focus && model.focus !== group.category ? 0.32 : 1;
      const glow = model.highlight === group.key;
      for (let i = 0; i < group.lit; i++) {
        const spot = group.spots[i];
        if (spot.t > this.grow) continue;
        const id = `${group.key}#${i}`;
        if (this.born.size > 60000) this.born.clear();
        let born = this.born.get(id);
        if (born === undefined) {
          born = this.time;
          this.born.set(id, born);
        }
        const pop = Math.min(1, (this.time - born) / POP_SECONDS, (this.grow - spot.t) / 0.05);
        const ease = 1 - (1 - pop) * (1 - pop);
        const [px, py] = this.center(spot.x, spot.y);
        const twinkle = 0.82 + 0.18 * Math.sin(this.time * (0.7 + hash(spot.x, spot.y) * 2) + spot.x);
        let color = group.color;
        // What you could clear is bright; the rest is quieter.
        let alpha = twinkle * dim * (group.verdict === "junk" ? 1 : group.verdict === "unused" ? 0.88 : 0.68);
        if (glow) color = mix(color, WHITE, 0.35 + 0.25 * Math.sin(this.time * 6));
        // A new dot flashes white as it appears.
        if (pop < 1) color = mix(WHITE, color, ease);
        const glyph = this.glyphAt(spot.x, spot.y, FLICKER[group.verdict]);
        if (spot.bare) {
          paint.glyph(glyph, px, py, glyphScale, color, Math.min(1, alpha) * ease);
          continue;
        }
        paint.dot(px, py, radius * (0.4 + 0.6 * ease), color, Math.min(1, alpha), glow ? 0.35 : 0);
        paint.glyph(glyph, px, py, glyphScale, BG, 0.8 * ease);
      }
    }

    // Leaves on their way down.
    for (const leaf of this.leaves) {
      const t = Math.max(0, leaf.age);
      const fade = Math.max(0, 1 - Math.max(0, t - 1.2) / 1.6);
      const color = t < 0.12 ? mix(WHITE, leaf.color, t / 0.12) : leaf.color;
      paint.dot(leaf.x, leaf.y, leaf.radius, color, fade);
      paint.glyph(GLYPHS[(leaf.seed + Math.floor(t * 6)) % GLYPHS.length], leaf.x, leaf.y, glyphScale, BG, 0.8 * fade);
    }

    // What clearing gave back, in big dot-matrix type.
    const since = this.time - this.freedAt;
    if (this.freed > 0 && since < COUNTER_SECONDS) {
      const fade = Math.min(1, (COUNTER_SECONDS - since) / 0.8);
      const text = `${size(this.shownFreed)} FREED`;
      const pitch = Math.max(3, Math.round(cell * 0.42));
      const reveal = Math.min(1, (this.time - this.freedSince) / 0.6);
      const x = this.offsetX + cell;
      const y = this.offsetY + cell;
      const w = Painter.bigTextWidth(text, pitch);
      // A dark plate so the number reads over whatever is behind it.
      for (let py = Math.floor(y - pitch); py < y + 8 * pitch; py++) {
        for (let px = Math.floor(x - pitch); px < x + w + pitch; px++) paint.blend(px, py, BG, 0.82 * fade);
      }
      paint.bigText(text, x, y, pitch, th.green, fade, reveal);
    }
  }
}

/** One folder can be counted under two categories; keep them apart. */
const qualify = (category: CategoryId, key: string) => `${category}\u0000${key}`;

// ---- squarified treemap ------------------------------------------------------------

interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** Lays out weighted entries as rectangles with aspect ratios close to square (Bruls, Huizing & van Wijk). */
export function squarify<T extends { bytes: number }>(entries: T[], rect: Rect): Array<T & { rect: Rect }> {
  const out: Array<T & { rect: Rect }> = [];
  const total = entries.reduce((sum, e) => sum + e.bytes, 0);
  if (total <= 0 || rect.w <= 0 || rect.h <= 0) return out;
  const scale = (rect.w * rect.h) / total;
  const queue = entries.map((e) => ({ e, area: e.bytes * scale }));
  let { x, y, w, h } = rect;

  const worst = (row: number[], side: number) => {
    const sum = row.reduce((a, b) => a + b, 0);
    const max = Math.max(...row);
    const min = Math.min(...row);
    return Math.max((side * side * max) / (sum * sum), (sum * sum) / (side * side * min));
  };

  let i = 0;
  while (i < queue.length) {
    const side = Math.min(w, h);
    const row = [queue[i].area];
    let j = i + 1;
    while (j < queue.length && worst([...row, queue[j].area], side) <= worst(row, side)) row.push(queue[j++].area);
    const sum = row.reduce((a, b) => a + b, 0);
    if (w >= h) {
      const width = sum / h;
      let cy = y;
      for (let k = i; k < j; k++) {
        const height = queue[k].area / width;
        out.push({ ...queue[k].e, rect: { x, y: cy, w: width, h: height } });
        cy += height;
      }
      x += width;
      w -= width;
    } else {
      const height = sum / w;
      let cx = x;
      for (let k = i; k < j; k++) {
        const width = queue[k].area / height;
        out.push({ ...queue[k].e, rect: { x: cx, y, w: width, h: height } });
        cx += width;
      }
      y += height;
      h -= height;
    }
    i = j;
  }
  return out;
}
