import { Box, Text, useRect, useTerminalColors, type Color, type NodeHandle, type Root, type Style } from "./runtime";
import { basename, dirname, sep } from "node:path";
import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { CATEGORIES, CATEGORY, TIER_LABEL, type Category, type CategoryId, type Rgb, type Tier } from "../core/categories";
import { deletesForGood, type Culprit } from "../core/browse";
import { classify, shortAge, type Verdict } from "../core/classify";
import type { Clearable } from "../core/clean";
import { capacity, gb, size, tilde } from "../core/format";
import { byOs, DELETE_KEY, MANY_DRIVES, REVEAL_LABEL, TRASH } from "../core/platform";
import type { Item } from "../core/scan";
import { perfCount, perfTime, timed } from "./perf";
import { BAR_ROWS, BarCanvas, HEADROOM_ROWS, diskSegments, type BarModel } from "./bar";
import { MAX_ROWS, type AppState, type Store } from "./store";
import { setTheme, theme, themeFrom, type Theme } from "./theme";
import { GalaxyCanvas } from "./galaxy";
import { VizCanvas, type VizHit, type VizItem, type VizModel, type VizView } from "./viz";

// Everything is one monospace face at one size, like the rest of the terminal.
// Hierarchy comes from color and weight only. No borders, no panels.

// Set from the terminal's theme on every render of App, before anything below it renders.
let BG: Rgb = [0, 0, 0];
let FG: Color = "#e6e6e6";
let MUTED: Color = "#8c8c8c";
let FAINT: Color = "#4f4f4f";
let SOFT: Color = "#b5b5b5";
let PANEL: Color = "#1c1c1c";
let TRACK: Color = "#141414";
let THUMB: Color = "#2a2a2a";
let INK: Color = "#ffffff";
let RED: Color = "#f87171";
let GREEN: Color = "#4ade80";
let AMBER: Color = "#fbbf24";

let TIER_COLOR: Record<Tier, Color> = { safe: GREEN, review: AMBER, keep: MUTED };

let VERDICT: Record<Verdict, { color: Rgb; text: Color; tag: string }> = {
  junk: { color: [74, 222, 128], text: GREEN, tag: "junk" },
  unused: { color: [251, 191, 36], text: AMBER, tag: "unused" },
  yours: { color: [120, 120, 120], text: MUTED, tag: "" },
  system: { color: [100, 116, 139], text: "#7c8aa0", tag: "system" },
};

function applyTheme(t: Theme) {
  setTheme(t);
  const c = (rgb: Rgb): Color => rgba(rgb, 1);
  BG = t.bg;
  FG = c(t.fg);
  MUTED = c(t.muted);
  FAINT = c(t.faint);
  SOFT = c(t.soft);
  PANEL = c(t.panel);
  TRACK = c(t.track);
  THUMB = c(t.thumb);
  INK = c(t.ink);
  RED = c(t.red);
  GREEN = c(t.green);
  AMBER = c(t.amber);
  TIER_COLOR = { safe: GREEN, review: AMBER, keep: MUTED };
  VERDICT = {
    junk: { color: t.green, text: GREEN, tag: "junk" },
    unused: { color: t.amber, text: AMBER, tag: "unused" },
    yours: { color: t.muted, text: MUTED, tag: "" },
    system: { color: t.slate, text: c(t.slate), tag: "system" },
  };
}

/** Width of n monospace characters. Text drops trailing spaces, so columns get real widths instead of padEnd. */
const ch = (fs: number, n: number) => fs * 0.6 * n;

/** macOS puts a narrow no-break space before AM/PM in screenshot names; many fonts draw it as a box. */
const clean = (name: string) => name.replace(/[\u202f\u00a0]/g, " ");

const ACTION = {
  caches: { label: "clear caches", doing: "clearing caches" },
  trash: { label: `empty ${TRASH.toLowerCase()}`, doing: `emptying the ${TRASH.toLowerCase()}` },
} as const;

/** Room for the longest action label: 13 for "clear caches", more for "empty recycle bin". */
const ACTION_WIDTH = Math.max(13, ...Object.values(ACTION).map((a) => a.label.length + 1));

const pct = (part: number, whole: number) => (whole > 0 ? `${Math.round((part / whole) * 100)}%` : "0%");
const rgba = (c: Rgb, a: number): Color => [c[0], c[1], c[2], Math.round(Math.max(0, Math.min(1, a)) * 255)] as unknown as Color;

interface Ctx {
  state: AppState;
  store: Store;
  /** Font size: one terminal cell's worth of text. */
  fs: number;
}

/** A run of monospace text. Everything on screen is built from these. */
function T({
  children,
  fs,
  color = FG,
  bold,
  style,
  onClick,
}: {
  children: ReactNode;
  fs: number;
  color?: Color;
  bold?: boolean;
  style?: Style;
  onClick?: () => void;
}) {
  return (
    <Text
      style={{
        fontFamily: "monospace",
        fontSize: fs,
        color,
        fontWeight: bold ? 700 : 400,
        selectable: false,
        wrap: false,
        flexShrink: 0,
        ...(onClick ? { pointerShape: "pointer", hoverColor: FG } : {}),
        ...style,
      }}
      onClick={onClick}
    >
      {children}
    </Text>
  );
}

/** "key label", the way terminal tools print their shortcuts. Clickable. */
function Hint({ k, label, fs, color = MUTED, keyColor = FG, onClick }: { k: string; label: string; fs: number; color?: Color; keyColor?: Color; onClick?: () => void }) {
  return (
    <Box style={{ flexShrink: 0, pointerShape: onClick ? "pointer" : "default" }} onClick={onClick}>
      <T fs={fs} color={keyColor} bold>
        {k}
      </T>
      <T fs={fs} color={color} style={onClick ? { hoverColor: FG } : undefined}>
        {" " + label}
      </T>
    </Box>
  );
}

// ---- dot-matrix ---------------------------------------------------------------

function hash(a: number, b: number): number {
  let h = Math.imul(a + 374761393, 668265263) ^ Math.imul(b + 1274126177, 2246822519);
  h = Math.imul(h ^ (h >>> 13), 3266489917);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

/**
 * A small dot-matrix bar, the same pixel language as the big meter: lit dots
 * in the category color with the odd white one, unlit dots for the rest.
 */
function Dots({ fraction, color, count, fs, seed, rows = 1, dim = false }: { fraction: number; color: Rgb; count: number; fs: number; seed: number; rows?: number; dim?: boolean }) {
  const dot = Math.max(2, Math.round(fs * 0.26));
  const gap = Math.max(1, Math.round(fs * 0.14));
  const lit = fraction > 0 ? Math.max(1, Math.round(fraction * count)) : 0;
  return (
    <Box style={{ flexDirection: "column", gap, flexShrink: 0, justifyContent: "center" }}>
      {Array.from({ length: rows }, (_, r) => (
        <Box key={r} style={{ gap }}>
          {Array.from({ length: count }, (_, i) => {
            const on = i < lit;
            const k = hash(i + seed * 31, r + seed);
            const fill: Color = !on
              ? PANEL
              : k > 0.9 && !dim
                ? INK
                : rgba(color, (dim ? 0.35 : 0.55 + k * 0.45));
            return <Box key={i} style={{ width: dot, height: dot, cornerRadius: dot / 2, background: fill }} />;
          })}
        </Box>
      ))}
    </Box>
  );
}

// ---- the big meter ----------------------------------------------------------------

function barModel(state: AppState): BarModel {
  const { scan } = state;
  const focus = scan.phase === "done" && !state.action ? state.selected : null;
  return {
    segments: diskSegments(scan),
    hover: state.hover ?? focus,
    scanning: scan.phase === "scanning",
    clearing: state.action?.id ?? null,
  };
}

/** Frame gap for ambient motion while a visualization is on screen: full-size frames cost the terminal a lot. */
const GALAXY_FRAME_MS = 100;
/** Shortest gap between frames while the pointer moves between strands or blocks. */
const HOVER_FRAME_MS = 33;

function Meter({ root, store, fs, galaxy }: { root: Root; store: Store; fs: number; galaxy: boolean }) {
  const ref = useRef<NodeHandle>(null);
  const rect = useRect(ref);
  const surface = useMemo(() => root.createSurface(), [root]);
  const canvas = useMemo(() => new BarCanvas({ present: (f) => timed("present.meter", () => surface.present(f)) }), [surface]);
  const cell = Math.max(4, Math.round(fs * 0.62));
  const height = (BAR_ROWS + HEADROOM_ROWS) * cell;

  useEffect(() => {
    if (rect) canvas.resize(rect.width, rect.height, cell);
  }, [canvas, rect?.width, rect?.height, cell]);

  useEffect(() => {
    let last = Date.now();
    let idle = 0;
    let previous: AppState | undefined;
    let previousTheme: Theme | undefined;
    let moving = true;
    const tick = (now: number) => {
      const state = store.get();
      // Pixel can resend the entire scene for a meter-only update.
      if (galaxy && !moving && state === previous && previousTheme === theme()) return;
      previous = state;
      previousTheme = theme();
      canvas.setModel(barModel(state));
      moving = timed("meter.step", () => canvas.step((now - last) / 1000));
      last = now;
      idle = galaxy || moving ? 0 : 3;
    };
    const timer = setInterval(() => {
      if (idle > 0 && --idle > 0) return;
      tick(Date.now());
    }, Math.max(galaxy ? GALAXY_FRAME_MS : 33, root.info.frameMs ?? 0));
    // Show a hover change on the next turn of the loop instead of the next tick.
    let hover = store.get().hover;
    let pending: NodeJS.Timeout | undefined;
    const unsubscribe = store.subscribe(() => {
      const next = store.get().hover;
      if (next === hover) return;
      hover = next;
      if (pending) return;
      pending = setTimeout(() => {
        pending = undefined;
        idle = 0;
        // A step this long finishes the dim/brighten fade in one frame.
        const now = Date.now();
        last = Math.min(last, now - 100);
        tick(now);
      }, 0);
    });
    return () => {
      clearInterval(timer);
      clearTimeout(pending);
      unsubscribe();
    };
  }, [canvas, store, galaxy, rect?.width, rect?.height, cell, root]);

  useEffect(() => () => surface.close(), [surface]);

  return (
    <Box
      ref={ref}
      surface={surface}
      style={{ width: "100%", height, flexShrink: 0 }}
      onMouseMove={({ x, y }) => {
        perfCount("mouse.meter");
        store.setHover(canvas.hit(x - (rect?.x ?? 0), y - (rect?.y ?? 0)) as CategoryId | null);
      }}
      onMouseLeave={() => store.setHover(null)}
      onClick={({ x, y }) => {
        const id = canvas.hit(x - (rect?.x ?? 0), y - (rect?.y ?? 0)) as CategoryId | null;
        if (id) store.select(id, "list");
      }}
    />
  );
}

/** Character fallback for terminals without graphics. */
function CellMeter({ state, fs }: { state: AppState; fs: number }) {
  const segments = diskSegments(state.scan);
  const filled = segments.reduce((sum, segment) => sum + segment.fraction, 0);
  return (
    <Box style={{ width: "100%", height: fs * 1.4, flexShrink: 0 }}>
      {segments.map(({ id, color, fraction }) => (
        <Box key={id} style={{ flexGrow: fraction, flexBasis: 0, background: state.selected === id ? color : rgba(color, 0.6) }} />
      ))}
      <Box style={{ flexGrow: Math.max(0, 1 - filled), flexBasis: 0, background: TRACK }} />
    </Box>
  );
}


// ---- the tree and the treemap ---------------------------------------------------------

/** Folders each category shows as their own strands or blocks; the rest are one. */
const VIZ_ITEMS: Record<VizView, number> = { galaxy: 14, map: 40 };

function restVerdict(id: CategoryId): Verdict {
  return id === "caches" || id === "trash" ? "junk" : id === "system" ? "system" : "yours";
}

function vizModel(state: AppState, store: Store, view: VizView, focus: CategoryId | null, hovered: string | null): VizModel {
  const { scan } = state;
  const categories = CATEGORIES.filter((c) => scan.sizes[c.id] > 0).map((c) => {
    const all = scan.items[c.id];
    const listed = all.reduce((sum, item) => sum + item.size, 0);
    // While a category is being cleared its size drops before its list does: shrink the items with it.
    const factor = listed > scan.sizes[c.id] && listed > 0 ? scan.sizes[c.id] / listed : 1;
    const items: VizItem[] = all.slice(0, VIZ_ITEMS[view]).map((item) => ({
      key: item.path,
      size: item.size * factor,
      verdict: classify(item, c.id, state.usage[item.path]).verdict,
    }));
    const rest = scan.sizes[c.id] - items.reduce((sum, item) => sum + item.size, 0);
    if (rest > 0) items.push({ key: `${c.id}:rest`, size: rest, verdict: restVerdict(c.id) });
    return { id: c.id, color: c.color, size: scan.sizes[c.id], items };
  });
  const row = state.pane === "list" ? store.entries(state)[state.row] : undefined;
  return {
    view,
    used: scan.used,
    total: scan.total,
    categories,
    focus,
    highlight: hovered ?? row?.path ?? null,
    scanning: scan.phase === "scanning",
    epoch: String(state.drive),
  };
}

/** What a key in the visualization is called, how big it is and what it is. */
function describe(state: AppState, hit: VizHit): string {
  const category = CATEGORY[hit.category];
  if (hit.key.endsWith(":rest")) return `${category.name} · everything else · ${size(state.scan.sizes[hit.category])} in all`;
  const item = state.scan.items[hit.category].find((i) => i.path === hit.key);
  if (!item) return category.name;
  const { verdict, reason } = classify(item, hit.category, state.usage[item.path]);
  const tag = VERDICT[verdict].tag;
  return [tilde(item.path), size(item.size), tag, reason].filter(Boolean).join(" · ");
}

let hoverAt = 0;

function Viz({ root, store, state, fs, view }: Ctx & { root: Root; view: VizView }) {
  const ref = useRef<NodeHandle>(null);
  const rect = useRect(ref);
  const surface = useMemo(() => root.createSurface(), [root]);
  const canvas = useMemo(() => {
    const presenter = { present: (f: Parameters<typeof surface.present>[0]) => timed("present.viz", () => surface.present(f)) };
    return view === "galaxy" ? new GalaxyCanvas(presenter) : new VizCanvas(presenter);
  }, [surface, view]);
  const [hovered, setHovered] = useState<VizHit | null>(null);
  const cell = Math.max(8, Math.round(fs * 0.95));
  // Bring a category forward once the user moves to one, or points at one.
  const first = useRef(state.selected);
  const moved = state.selected !== first.current || state.pane === "list" || state.action !== null;
  const focus = hovered?.category ?? state.hover ?? (moved ? state.selected : null);
  const live = useRef({ focus, hovered: hovered?.key ?? null, view });
  live.current = { focus, hovered: hovered?.key ?? null, view };
  /** What the pointer is on, ahead of React: the canvas reacts to it on the very next frame. */
  const pointing = useRef<VizHit | null>(null);
  /** Draws the next frame now instead of on the ambient schedule. */
  const kick = useRef<() => void>(() => {});
  const point = (hit: VizHit | null) => {
    if (hit?.key === pointing.current?.key && hit?.category === pointing.current?.category) return;
    pointing.current = hit;
    live.current = { ...live.current, hovered: hit?.key ?? null, focus: hit?.category ?? state.hover ?? (moved ? state.selected : null) };
    perfCount("hover.change");
    if (!hoverAt) hoverAt = performance.now();
    kick.current();
    setHovered(hit);
  };

  useEffect(() => {
    if (rect) canvas.resize(rect.width, rect.height, cell);
  }, [canvas, rect?.width, rect?.height, cell]);

  // Pointing at a category in the meter brings it forward here too, right away.
  useEffect(() => kick.current(), [state.hover]);

  useEffect(() => {
    let last = performance.now();
    let timer: NodeJS.Timeout | undefined;
    let stopped = false;
    let made: { state: AppState; focus: CategoryId | null; hovered: string | null; model: VizModel } | null = null;
    const frame = () => {
      if (stopped) return;
      const start = performance.now();
      const { focus, hovered, view } = live.current;
      const state = store.get();
      // Rebuild the model only when something it depends on changed.
      if (!made || made.state !== state || made.focus !== focus || made.hovered !== hovered) {
        made = { state, focus, hovered, model: vizModel(state, store, view, focus, hovered) };
      }
      canvas.setModel(made.model);
      timed("viz.step", () => canvas.step((start - last) / 1000));
      if (hoverAt) {
        perfTime("hover.latency", performance.now() - hoverAt);
        hoverAt = 0;
      }
      last = start;
      // Terminal encoding and writes happen after present() returns. Bound the
      // submission rate even when JS is fast, including during mouse movement.
      const cost = performance.now() - start;
      timer = setTimeout(frame, Math.max(GALAXY_FRAME_MS - cost, cost * 2));
    };
    timer = setTimeout(frame, 0);
    // A hover change needs one frame, and it should not wait for the ambient
    // schedule. Keep at least HOVER_FRAME_MS between frames so a fast pointer
    // cannot flood the terminal.
    kick.current = () => {
      if (stopped) return;
      clearTimeout(timer);
      timer = setTimeout(frame, Math.max(0, HOVER_FRAME_MS - (performance.now() - last)));
    };
    return () => {
      stopped = true;
      kick.current = () => {};
      clearTimeout(timer);
      surface.close();
    };
  }, [canvas, store, surface]);

  const selected = CATEGORY[state.selected];
  const row = state.pane === "list" ? store.entries(state)[state.row] : undefined;
  const caption = hovered
    ? describe(state, hovered)
    : row
      ? describe(state, { key: row.path, category: state.selected })
      : moved
        ? `${selected.name} · ${size(state.scan.sizes[state.selected])} · ${selected.blurb}`
        : view === "galaxy"
          ? "each band is a category, as thick as its share of the disk · a strand per folder · sparkling strands are junk"
          : "each block is a folder, sized by what it holds · bright blocks are junk or unused";

  return (
    <Box style={{ flexDirection: "column", flexGrow: 1, flexShrink: 1, gap: fs * 0.4, margin: { top: fs * 0.6 } }}>
      <Box
        ref={ref}
        surface={surface}
        style={{ width: "100%", flexGrow: 1, flexShrink: 1 }}
        onMouseMove={({ x, y }) => {
          perfCount("mouse.viz");
          point(timed("hit.viz", () => canvas.hit(x - (rect?.x ?? 0), y - (rect?.y ?? 0))));
        }}
        onMouseLeave={() => point(null)}
        onClick={({ x, y }) => {
          const hit = canvas.hit(x - (rect?.x ?? 0), y - (rect?.y ?? 0));
          if (!hit) return;
          store.select(hit.category, "list");
          const index = store.entries().findIndex((item) => item.path === hit.key);
          if (index >= 0) store.setRow(index);
        }}
      />
      <T fs={fs} color={hovered || row ? FG : MUTED} style={{ flexShrink: 0, ellipsis: true }}>
        {caption}
      </T>
    </Box>
  );
}

// ---- top lines ----------------------------------------------------------------------

/** The drives, the one on screen highlighted. Click one, or press v or its number, to switch. */
function DriveTabs({ state, store, fs }: Ctx) {
  const { drives } = state;
  if (drives.length <= 1) {
    return (
      <T fs={fs} color={FAINT} style={{ margin: { left: ch(fs, 2) } }}>
        {drives[0]?.name ?? byOs({ mac: "Macintosh HD", linux: "", windows: "" })}
      </T>
    );
  }
  return (
    <Box style={{ flexShrink: 0, margin: { left: ch(fs, 2) }, gap: ch(fs, 2) }}>
      {drives.map((drive, i) => {
        const on = i === state.drive;
        return (
          <T key={drive.id} fs={fs} bold={on} color={on ? FG : FAINT} onClick={on ? undefined : () => store.setDrive(i)}>
            {drive.name}
          </T>
        );
      })}
    </Box>
  );
}

function TopLine(ctx: Ctx) {
  const { state, store, fs } = ctx;
  const mode = store.options.demo ? "demo disk" : store.options.dryRun ? "dry run" : null;
  const { scan, action } = state;
  let status: ReactNode;
  if (action) {
    status = (
      <>
        <T fs={fs} color={CATEGORY[action.id].color} style={{ margin: { right: ch(fs, 2) } }}>{ACTION[action.id].doing + (store.pretend ? " (dry run)" : "")}</T>
        <T fs={fs} color={FAINT} style={{ flexShrink: 1, ellipsis: true }}>{tilde(action.current)}</T>
      </>
    );
  } else if (scan.phase === "scanning") {
    status = (
      <>
        <T fs={fs} color={FG} style={{ margin: { right: ch(fs, 2) } }}>measuring</T>
        <T fs={fs} color={FAINT} style={{ flexShrink: 1, ellipsis: true }}>{tilde(scan.current)}</T>
      </>
    );
  } else {
    const hidden = scan.blocked.length;
    const unmounted = state.unmounted.length;
    status = (
      <T fs={fs} color={FAINT} style={{ flexShrink: 1, ellipsis: true }}>
        {hidden > 0
          ? `${hidden} folders unreadable · ${byOs({ mac: "grant Full Disk Access", linux: "counted as system data", windows: "counted as system data" })}`
          : unmounted > 0
            ? `${unmounted} ${unmounted === 1 ? "partition" : "partitions"} not mounted · fix-storage --drives`
            : "scan complete"}
      </T>
    );
  }
  return (
    <Box style={{ justifyContent: "space-between", gap: fs * 2, flexShrink: 0 }}>
      <Box style={{ flexShrink: 0 }}>
        <T fs={fs} bold>fix-storage</T>
        <DriveTabs {...ctx} />
        {mode ? <T fs={fs} color={AMBER} style={{ margin: { left: ch(fs, 2) } }}>{mode}</T> : null}
        {state.layout?.lookOnly ? <T fs={fs} color={AMBER} style={{ margin: { left: ch(fs, 2) } }}>look only</T> : null}
      </Box>
      <Box style={{ flexShrink: 1, minWidth: 0, justifyContent: "end" }}>{status}</Box>
    </Box>
  );
}

function Sep({ fs }: { fs: number }) {
  return (
    <T fs={fs} color={FAINT} style={{ margin: { left: ch(fs, 3), right: ch(fs, 3) } }}>
      ·
    </T>
  );
}

function Totals({ state, fs }: Ctx) {
  const { scan } = state;
  const known = scan.total > 0;
  return (
    <Box style={{ justifyContent: "space-between", flexShrink: 0 }}>
      <Box style={{ flexShrink: 0 }}>
        <T fs={fs} bold>{known ? gb(scan.used) : "…"}</T>
        <T fs={fs} color={MUTED}>{known ? ` used of ${capacity(scan.total)}` : " used"}</T>
        <Sep fs={fs} />
        <T fs={fs}>{known ? gb(scan.available) : "…"}</T>
        <T fs={fs} color={MUTED}>{" free"}</T>
        <Sep fs={fs} />
        <T fs={fs}>{known ? pct(scan.used, scan.total) : "…"}</T>
        <T fs={fs} color={MUTED}>{" full"}</T>
      </Box>
      {state.freed > 0 ? (
        <T fs={fs} color={GREEN}>{`~${gb(state.freed)} cleared this session`}</T>
      ) : MANY_DRIVES && state.drives[state.drive] ? (
        <T fs={fs} color={FAINT} style={{ flexShrink: 1, ellipsis: true, margin: { left: ch(fs, 2) } }}>
          {driveDetail(state)}
        </T>
      ) : null}
    </Box>
  );
}

/** "ext4 · /dev/nvme0n1p2 · games · /mnt/games" */
function driveDetail(state: AppState): string {
  const drive = state.drives[state.drive];
  const parts = [drive.fstype, drive.device, drive.label, drive.mount !== drive.name ? drive.mount : ""];
  if (drive.readOnly) parts.push("read-only");
  return parts.filter(Boolean).join(" · ");
}

// ---- left column: categories ----------------------------------------------------------

function CategoryLine({ category, state, store, fs }: Ctx & { category: Category }) {
  const selected = state.selected === category.id;
  const focused = selected && state.pane === "sidebar";
  const bytes = state.scan.sizes[category.id];
  const largest = Math.max(1, ...CATEGORIES.map((c) => state.scan.sizes[c.id]));
  const dimmed = state.hover !== null && state.hover !== category.id && !selected;
  return (
    <Box
      style={{ alignItems: "center", gap: fs * 0.6, height: fs * 1.75, flexShrink: 0, pointerShape: "pointer" }}
      onClick={() => store.select(category.id, "list")}
      onMouseEnter={() => store.setHover(category.id)}
      onMouseLeave={() => store.setHover(null)}
    >
      <T fs={fs} color={selected ? category.color : FAINT} bold style={{ width: ch(fs, 1) }}>
        {focused ? "›" : selected ? "·" : ""}
      </T>
      <T fs={fs} color={category.color} style={{ width: ch(fs, 1) }}>■</T>
      <T fs={fs} color={selected ? FG : dimmed ? FAINT : SOFT} bold={selected} style={{ width: ch(fs, 12) }}>
        {category.name}
      </T>
      <T fs={fs} color={selected ? FG : MUTED} style={{ width: ch(fs, 9), justifyContent: "end" }}>{gb(bytes).padStart(9)}</T>
      <Dots fraction={bytes / largest} color={category.color} count={14} fs={fs} seed={category.id.length * 7 + category.name.charCodeAt(0)} dim={dimmed} />
    </Box>
  );
}

function QuickWins({ state, store, fs }: Ctx) {
  const lookOnly = state.layout?.lookOnly;
  if (lookOnly) {
    return (
      <Box style={{ flexDirection: "column", gap: fs * 0.35 }}>
        {lookOnly.split(" · ").map((line, i) => (
          <T key={i} fs={fs} color={i === 0 ? AMBER : FAINT} style={{ wrap: true, flexShrink: 1 }}>
            {line}
          </T>
        ))}
      </Box>
    );
  }
  if (state.scan.phase !== "done") return <T fs={fs} color={FAINT}>looking for space you can get back…</T>;
  const ids = (["caches", "trash"] as Clearable[]).filter((id) => store.canClear(id) || state.action?.id === id);
  if (ids.length === 0) return <T fs={fs} color={FAINT}>nothing left that is safe to clear</T>;
  const total = ids.reduce((sum, id) => sum + state.scan.sizes[id], 0);
  const busy = state.action !== null || state.removing !== null;
  return (
    <Box style={{ flexDirection: "column", gap: fs * 0.35 }}>
      <Box>
        <T fs={fs} color={GREEN} bold>{gb(total)}</T>
        <T fs={fs} color={MUTED}>{" safe to clear"}</T>
      </Box>
      {ids.map((id) => {
        const armed = state.confirm?.kind === "category" && state.confirm.id === id;
        return (
          <Box key={id} style={{ gap: fs * 0.6 }}>
            <T fs={fs} color={CATEGORY[id].color}>■</T>
            {armed ? (
              <T fs={fs} color={RED} onClick={() => store.press(id)}>{`delete ${gb(state.scan.sizes[id])} for good? press again`}</T>
            ) : (
              <Box style={{ pointerShape: busy ? "default" : "pointer" }} onClick={busy ? undefined : () => store.press(id)}>
                <T fs={fs} color={busy ? FAINT : MUTED} style={{ width: ch(fs, ACTION_WIDTH) }}>{ACTION[id].label}</T>
                <T fs={fs} color={busy ? FAINT : MUTED}>{gb(state.scan.sizes[id]).padStart(9)}</T>
              </Box>
            )}
          </Box>
        );
      })}
    </Box>
  );
}

function Categories(ctx: Ctx & { width: number }) {
  const { state, fs, width } = ctx;
  return (
    <Box style={{ flexDirection: "column", width, flexShrink: 0, gap: fs * 0.2 }}>
      <T fs={fs} color={state.pane === "sidebar" ? MUTED : FAINT} style={{ margin: { bottom: fs * 0.4, left: ch(fs, 2) } }}>
        categories
      </T>
      {CATEGORIES.map((category) => (
        <CategoryLine key={category.id} {...ctx} category={category} />
      ))}
      <Box style={{ flexGrow: 1 }} />
      <Box style={{ padding: { left: fs * 1.2 } }}>
        <QuickWins {...ctx} />
      </Box>
    </Box>
  );
}

// ---- right column: what is inside ---------------------------------------------------

function Breadcrumb({ state, store, fs }: Ctx) {
  const category = CATEGORY[state.selected];
  const parts = [{ label: category.name, level: -1 }, ...state.stack.map((s, i) => ({ label: basename(s.path), level: i }))];
  return (
    <Box style={{ flexShrink: 1, overflow: "hidden" }}>
      {parts.map((part, i) => {
        const last = i === parts.length - 1;
        return (
          <Box key={i} style={{ flexShrink: last ? 1 : 0 }}>
            {i > 0 ? <T fs={fs} color={FAINT}>{" / "}</T> : null}
            <T
              fs={fs}
              bold={last}
              color={last ? category.color : MUTED}
              style={{ flexShrink: last ? 1 : 0, ellipsis: true }}
              onClick={last ? undefined : () => store.jump(part.level)}
            >
              {part.label}
            </T>
          </Box>
        );
      })}
    </Box>
  );
}

function InsideHeader(ctx: Ctx) {
  const { state, store, fs } = ctx;
  const category = CATEGORY[state.selected];
  const scope = store.scopeSize();
  const top = state.stack[state.stack.length - 1];
  const canClear = !top && store.canClear(category.id);
  const armed = canClear && state.confirm?.kind === "category" && state.confirm.id === category.id;
  return (
    <Box style={{ flexDirection: "column", gap: fs * 0.35, flexShrink: 0 }}>
      <Box style={{ justifyContent: "space-between", gap: fs * 2 }}>
        <Breadcrumb {...ctx} />
        <Box style={{ flexShrink: 0 }}>
          <T fs={fs} bold>{gb(scope)}</T>
          <T fs={fs} color={MUTED} style={{ margin: { left: ch(fs, 2), right: ch(fs, 2) } }}>
            {state.scan.total > 0 ? `est. ${pct(scope, state.scan.total)} of capacity` : "estimated"}
          </T>
          <T fs={fs} color={TIER_COLOR[category.tier]}>{TIER_LABEL[category.tier].toLowerCase()}</T>
        </Box>
      </Box>
      <Box style={{ justifyContent: "space-between", gap: fs * 2 }}>
        <T fs={fs} color={FAINT} style={{ flexShrink: 1, ellipsis: true }}>
          {top ? tilde(top.path) : category.blurb}
        </T>
        {canClear ? (
          armed ? (
            <T fs={fs} color={RED} onClick={() => store.press(category.id as Clearable)}>{`c again to delete all ${gb(scope)}`}</T>
          ) : (
            <Hint fs={fs} k="c" label={ACTION[category.id as Clearable].label} keyColor={GREEN} onClick={() => store.press(category.id as Clearable)} />
          )
        ) : null}
      </Box>
      <Reclaimable {...ctx} />
    </Box>
  );
}

/** One line: how much of what is listed here looks like junk, and the filter to see only that. */
function Reclaimable({ state, store, fs }: Ctx) {
  const { junk, unused } = store.reclaimable();
  if (junk + unused < 1e6 && !state.junkOnly) return null;
  return (
    <Box style={{ justifyContent: "space-between", gap: fs * 2, margin: { top: fs * 0.3 } }}>
      <Box style={{ flexShrink: 1 }}>
        {junk >= 1e6 ? (
          <>
            <T fs={fs} color={GREEN} bold>{size(junk)}</T>
            <T fs={fs} color={MUTED} style={{ margin: { left: ch(fs, 1) } }}>junk</T>
          </>
        ) : null}
        {junk >= 1e6 && unused >= 1e6 ? <Sep fs={fs} /> : null}
        {unused >= 1e6 ? (
          <>
            <T fs={fs} color={AMBER} bold>{size(unused)}</T>
            <T fs={fs} color={MUTED} style={{ margin: { left: ch(fs, 1) } }}>probably unused</T>
          </>
        ) : null}
      </Box>
      <Hint
        fs={fs}
        k="f"
        label={state.junkOnly ? "show everything" : "show only junk & unused"}
        keyColor={state.junkOnly ? AMBER : FG}
        onClick={() => store.toggleJunkOnly()}
      />
    </Box>
  );
}

const DOTS = 16;

/** Path of `path` relative to the folder `from`, e.g. "a/b/model.bin". */
const relative = (from: string, path: string) => (path.startsWith(from + sep) ? path.slice(from.length + 1) : path);

/** Is a culprit worth printing under its folder without being asked? */
function telling(item: Item, culprit: Culprit | "pending" | undefined): culprit is Culprit {
  if (!culprit || culprit === "pending" || culprit.chain.length === 0) return false;
  const last = culprit.chain[culprit.chain.length - 1];
  return last.size >= 1e9 || last.size >= item.size * 0.6;
}

function ItemLine({ item, index, max, rowRef, ...ctx }: Ctx & { item: Item; index: number; max: number; rowRef: (node: NodeHandle | null) => void }) {
  const { state, store, fs } = ctx;
  const category = CATEGORY[state.selected];
  const selected = state.row === index;
  const focused = selected && state.pane === "list";
  const label = store.label(item);
  const verdict = VERDICT[label.verdict];
  const used = state.usage[item.path];
  // A recycled item is shown by the name and folder it had before it was deleted.
  const shown = item.origin ?? item.path;
  const name = clean(basename(shown) || shown);
  return (
    <Box
      ref={rowRef}
      style={{ alignItems: "center", gap: ch(fs, 1), height: fs * 1.75, flexShrink: 0, pointerShape: "pointer" }}
      onClick={() => (selected && item.dir ? store.open(index) : store.setRow(index))}
    >
      <T fs={fs} color={focused ? category.color : FAINT} bold style={{ width: ch(fs, 1) }}>
        {focused ? "›" : selected ? "·" : ""}
      </T>
      <T fs={fs} color={item.dir ? category.color : FAINT} style={{ width: ch(fs, 1) }}>{item.dir ? "▸" : ""}</T>
      <Box style={{ flexGrow: 1, flexShrink: 1, minWidth: 0, overflow: "hidden" }}>
        <T fs={fs} color={state.removing === item.path ? FAINT : selected ? FG : SOFT} bold={selected} style={{ flexShrink: 1, ellipsis: true }}>
          {name + (item.dir ? sep : "")}
        </T>
        {state.stack.length === 0 ? (
          <T fs={fs} color={FAINT} style={{ flexShrink: 2, ellipsis: true, margin: { left: ch(fs, 2) } }}>{tilde(dirname(shown))}</T>
        ) : null}
      </Box>
      <T fs={fs} color={verdict.text} style={{ width: ch(fs, 6) }}>{verdict.tag}</T>
      <T fs={fs} color={selected ? FG : MUTED}>{size(item.size).padStart(8)}</T>
      <Dots fraction={item.size / Math.max(1, max)} color={label.verdict === "yours" ? category.color : verdict.color} count={DOTS} fs={fs} seed={index + 3} dim={label.verdict === "yours" && !selected} />
      <T fs={fs} color={FAINT}>{pct(item.size, store.scopeSize()).padStart(4)}</T>
      <T fs={fs} color={used && Date.now() - used.at > 180 * 864e5 ? AMBER : FAINT}>{(used ? shortAge(Date.now() - used.at) : "").padStart(6)}</T>
    </Box>
  );
}

/** "└ mostly in a/b/c.mov  31.2 GB · 77%", printed under a folder. */
function CulpritLine({ item, culprit, fs, color, category }: { item: Item; culprit: Culprit; fs: number; color: Color; category: CategoryId }) {
  const last = culprit.chain[culprit.chain.length - 1];
  const verdict = classify(last, category).verdict;
  return (
    <Box style={{ alignItems: "center", height: fs * 1.45, flexShrink: 0, padding: { left: ch(fs, 4) }, overflow: "hidden" }}>
      <T fs={fs} color={FAINT} style={{ margin: { right: ch(fs, 1) } }}>└ mostly in</T>
      <T fs={fs} color={color} style={{ flexShrink: 1, ellipsis: true }}>{clean(relative(item.path, last.path)) + (last.dir ? sep : "")}</T>
      <T fs={fs} color={MUTED} style={{ margin: { left: ch(fs, 2) } }}>{size(last.size)}</T>
      <T fs={fs} color={FAINT} style={{ margin: { left: ch(fs, 1) } }}>{`· ${pct(last.size, item.size)}`}</T>
      {VERDICT[verdict].tag && verdict !== "yours" ? (
        <T fs={fs} color={VERDICT[verdict].text} style={{ margin: { left: ch(fs, 2) } }}>{VERDICT[verdict].tag}</T>
      ) : null}
    </Box>
  );
}

/** What the highlighted item is, where its space is, and what you can do with it. */
function ItemDetails({ item, index, ...ctx }: Ctx & { item: Item; index: number }) {
  const { state, store, fs } = ctx;
  const forGood = deletesForGood(state.selected);
  const blocked = store.blocked(item);
  const armed = state.confirm?.kind === "item" && state.confirm.path === item.path;
  const leftovers = armed && state.confirm?.kind === "item" ? state.confirm.leftovers : undefined;
  const extra = Array.isArray(leftovers) ? leftovers.reduce((sum, i) => sum + i.size, 0) : 0;
  const removing = state.removing === item.path;
  const label = store.label(item);
  const verdict = VERDICT[label.verdict];
  const culprit = item.dir ? state.culprits[item.path] : undefined;
  const hasCulprit = culprit && culprit !== "pending" && culprit.chain.length > 0;
  const indent = { padding: { left: ch(fs, 4) } };
  const line = { alignItems: "center", height: fs * 1.45, flexShrink: 0, overflow: "hidden" } as const;

  return (
    <Box style={{ flexDirection: "column", flexShrink: 0, margin: { bottom: fs * 0.3 } }}>
      {label.reason || label.verdict !== "yours" ? (
        <Box style={{ ...line, ...indent }}>
          <T fs={fs} color={verdict.text} bold>{label.verdict === "unused" ? "probably unused" : label.verdict}</T>
          {label.reason ? <T fs={fs} color={MUTED} style={{ flexShrink: 1, ellipsis: true, margin: { left: ch(fs, 1) } }}>{`· ${label.reason}`}</T> : null}
        </Box>
      ) : null}

      {item.dir && culprit === "pending" ? (
        <Box style={{ ...line, ...indent }}>
          <T fs={fs} color={FAINT}>└ finding what is taking the space…</T>
        </Box>
      ) : hasCulprit ? (
        <CulpritLine item={item} culprit={culprit} fs={fs} color={FG} category={state.selected} />
      ) : item.dir && culprit && culprit !== "pending" && culprit.top.length > 1 ? (
        <Box style={{ ...line, ...indent }}>
          <T fs={fs} color={FAINT} style={{ margin: { right: ch(fs, 1) } }}>└ spread out:</T>
          <T fs={fs} color={MUTED} style={{ flexShrink: 1, ellipsis: true }}>
            {culprit.top.map((t) => `${clean(basename(t.path))} ${size(t.size)}`).join("  ·  ")}
          </T>
        </Box>
      ) : null}

      {leftovers === "pending" ? (
        <Box style={{ ...line, ...indent }}>
          <T fs={fs} color={FAINT}>└ looking for what it left in ~/Library…</T>
        </Box>
      ) : Array.isArray(leftovers) ? (
        <Box style={{ ...line, ...indent }}>
          <T fs={fs} color={FAINT} style={{ margin: { right: ch(fs, 1) } }}>{leftovers.length > 0 ? "└ goes with it:" : "└ left nothing in ~/Library"}</T>
          <T fs={fs} color={MUTED} style={{ flexShrink: 1, ellipsis: true }}>
            {leftovers.map((i) => `${clean(basename(dirname(i.path)))}/${clean(basename(i.path))} ${size(i.size)}`).join("  ·  ")}
          </T>
        </Box>
      ) : null}

      <Box style={{ ...line, ...indent, gap: ch(fs, 3) }}>
        {removing ? (
          <T fs={fs} color={MUTED}>{forGood ? "deleting…" : `moving to ${TRASH.toLowerCase()}…`}</T>
        ) : (
          <>
            {item.dir ? <Hint fs={fs} k="→" label="open" onClick={() => store.open(index)} /> : null}
            {hasCulprit ? <Hint fs={fs} k="g" label="go to culprit" keyColor={AMBER} onClick={() => store.goToCulprit(index)} /> : null}
            <Hint fs={fs} k="o" label={REVEAL_LABEL} onClick={() => void store.reveal(index)} />
            {state.selected === "system" ? null : armed ? (
              <T fs={fs} color={RED} bold onClick={() => store.removeItem(index)}>
                {forGood
                  ? `${DELETE_KEY} again to delete ${size(item.size)} for good`
                  : Array.isArray(leftovers) && leftovers.length > 0
                    ? `${DELETE_KEY} again to move the app and ${leftovers.length} ${leftovers.length === 1 ? "leftover" : "leftovers"} (${size(item.size + extra)}) to ${TRASH.toLowerCase()}`
                    : `${DELETE_KEY} again to move ${size(item.size)} to ${TRASH.toLowerCase()}`}
              </T>
            ) : blocked ? (
              <T fs={fs} color={FAINT}>{`can't remove: ${blocked.toLowerCase()}`}</T>
            ) : (
              <Hint fs={fs} k={DELETE_KEY} label={forGood ? "delete" : `move to ${TRASH.toLowerCase()}`} keyColor={RED} onClick={() => store.removeItem(index)} />
            )}
          </>
        )}
      </Box>
    </Box>
  );
}

function Empty({ state, store, fs }: Ctx) {
  const id = state.selected;
  let text: string;
  if (state.listing) text = "measuring what is inside…";
  else if (!state.layout) text = "looking at this drive…";
  else if (state.junkOnly) text = "nothing here looks like junk · f to show everything";
  else if (state.scan.phase === "scanning" && state.stack.length === 0) text = "still measuring…";
  else if (id === "system")
    text = byOs({
      mac: "macOS itself, snapshots, swap and anything this scan could not read. macOS manages it.",
      linux: "the system itself, swap and anything this scan could not read. the system manages it.",
      windows: "windows itself, the page file, restore points and anything this scan could not read. windows manages it.",
    });
  else if (state.stack.length > 0) text = "empty, or could not be read";
  else if (store.allEntries().length === 0 && state.scan.sizes[id] < 1e6) text = "nothing here";
  else text = "nothing large enough to list";
  return (
    <T fs={fs} color={FAINT} style={{ margin: { top: fs * 0.6, left: ch(fs, 4) }, wrap: true, flexShrink: 1 }}>
      {text}
    </T>
  );
}

function Inside(ctx: Ctx) {
  const { state, store, fs } = ctx;
  const entries = store.entries();
  const all = store.allEntries();
  const max = entries[0]?.size ?? 1;
  const rows = useRef<Array<NodeHandle | null>>([]);
  const selectedItem = entries[state.row];

  useEffect(() => {
    rows.current[state.row]?.scrollIntoView(false);
  }, [state.row, state.selected, state.stack.length]);

  return (
    <Box style={{ flexDirection: "column", flexGrow: 1, flexShrink: 1, minWidth: 0, gap: fs * 0.2 }}>
      <InsideHeader {...ctx} />
      <Box style={{ gap: fs * 0.6, margin: { top: fs * 0.7, bottom: fs * 0.2 }, flexShrink: 0 }}>
        <T fs={fs} color={state.pane === "list" ? MUTED : FAINT} style={{ flexGrow: 1, margin: { left: ch(fs, 2) } }}>
          {`${all.length} ${all.length === 1 ? "item" : "items"}${state.junkOnly ? " labelled junk or unused" : ""}${state.listing ? " · measuring" : ""}`}
        </T>
        <T fs={fs} color={FAINT}>{"last used".padStart(10)}</T>
      </Box>
      {entries.length === 0 ? (
        <Empty {...ctx} />
      ) : (
        <Box style={{ flexDirection: "column", flexGrow: 1, flexShrink: 1, overflow: "scroll", scrollbar: { width: 3, thumbColor: THUMB } }}>
          {entries.map((item, index) => (
            <Box key={item.path} style={{ flexDirection: "column", flexShrink: 0 }}>
              <ItemLine {...ctx} item={item} index={index} max={max} rowRef={(node) => (rows.current[index] = node)} />
              {index === state.row && selectedItem ? (
                <ItemDetails {...ctx} item={item} index={index} />
              ) : telling(item, state.culprits[item.path]) ? (
                <CulpritLine item={item} culprit={state.culprits[item.path] as Culprit} fs={fs} color={MUTED} category={state.selected} />
              ) : null}
            </Box>
          ))}
          {all.length > MAX_ROWS ? (
            <T fs={fs} color={FAINT} style={{ margin: { top: fs * 0.4, left: fs * 2.4 } }}>{`… and ${all.length - MAX_ROWS} smaller`}</T>
          ) : null}
        </Box>
      )}
    </Box>
  );
}

// ---- bottom line -----------------------------------------------------------------------

function BottomLine({ state, fs }: Ctx) {
  const keys: Array<[string, string]> =
    state.pane === "list"
      ? [["↑↓", "move"], ["→", "open"], ["←", "back"], ["g", "culprit"], ["f", "junk only"], ["o", "reveal"], [DELETE_KEY, "remove"], ["u", "undo"], ["t", "view"], ["q", "quit"]]
      : [["↑↓", "category"], ["→", "look inside"], ["f", "junk only"], ["c", "clear"], ...(state.drives.length > 1 ? [["v", "drive"] as [string, string]] : []), ["t", "view"], ["r", "rescan"], ["q", "quit"]];
  return (
    <Box style={{ justifyContent: "space-between", gap: fs * 2, flexShrink: 0 }}>
      <Box style={{ gap: fs * 1.4, flexShrink: 0 }}>
        {keys.map(([k, label]) => (
          <Hint key={k} fs={fs} k={k} label={label} color={FAINT} keyColor={MUTED} />
        ))}
      </Box>
      {state.note ? (
        <T fs={fs} color={MUTED} style={{ flexShrink: 1, ellipsis: true }}>{state.note}</T>
      ) : null}
    </Box>
  );
}

// ---- app ------------------------------------------------------------------------------

export function App({ root, store, forceTheme }: { root: Root; store: Store; forceTheme?: "light" | "dark" }) {
  const state = useSyncExternalStore(store.subscribe, store.get);
  perfCount("render.app");
  const colors = useTerminalColors();
  const theme = useMemo(() => themeFrom(colors, forceTheme), [colors, forceTheme]);
  applyTheme(theme);
  const info = root.info;
  const cells = info.renderer === "cells";
  const fs = Math.round(info.basePx * 0.85);
  const ctx: Ctx = { state, store, fs };
  const { scan } = state;
  const excess = scan.total > 0 ? scan.measured - scan.used : 0;
  // 1 + 1 + 1 + 12 + 9 characters, the dots, and the gaps between them.
  const left = fs * 0.6 * 24 + fs * 0.6 * 5 + 14 * (Math.max(2, Math.round(fs * 0.26)) + Math.max(1, Math.round(fs * 0.14)));

  return (
    <Box
      style={{
        flexDirection: "column",
        width: "100%",
        height: "100%",
        background: BG,
        padding: { top: fs * 0.8, bottom: fs * 0.8, left: fs * 1.2, right: fs * 1.2 },
        gap: fs * 0.5,
      }}
    >
      <TopLine {...ctx} />
      <Box style={{ height: fs * 0.4, flexShrink: 0 }} />
      <Totals {...ctx} />
      {scan.phase === "scanning" || excess > 0 ? (
        <T fs={fs} color={MUTED}>
          {scan.phase === "scanning" ? `${gb(scan.measured)} measured so far` : `${gb(scan.measured)} measured · ${size(excess)} above filesystem usage`}
        </T>
      ) : null}
      {cells ? <CellMeter state={state} fs={fs} /> : <Meter root={root} store={store} fs={fs} galaxy={state.view !== "lists"} />}
      {state.view !== "lists" && !cells ? (
        <Viz {...ctx} root={root} view={state.view} key={state.view} />
      ) : (
        <Box style={{ flexGrow: 1, flexShrink: 1, gap: fs * 3, margin: { top: fs * 0.8 }, minWidth: 0 }}>
          <Categories {...ctx} width={left} />
          <Inside {...ctx} />
        </Box>
      )}
      <BottomLine {...ctx} />
    </Box>
  );
}
