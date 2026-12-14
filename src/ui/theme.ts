import type { Rgb } from "../core/categories";
import { mix } from "./paint";

/**
 * Colors taken from the terminal's own background and foreground, so the app
 * sits on whatever theme the terminal uses, light or dark. Everything else is
 * mixed from those two, plus accents that read on either.
 */
export interface Theme {
  light: boolean;
  bg: Rgb;
  fg: Rgb;
  /** Secondary text. */
  muted: Rgb;
  /** Hints and disabled text. */
  faint: Rgb;
  /** Unselected rows: between muted and fg. */
  soft: Rgb;
  /** A slightly raised surface, for buttons. */
  panel: Rgb;
  /** Empty part of a meter. */
  track: Rgb;
  thumb: Rgb;
  /** What a highlight burns toward: white on dark, the text color on light. */
  ink: Rgb;
  green: Rgb;
  amber: Rgb;
  red: Rgb;
  slate: Rgb;
}

type Rgba = [number, number, number, number];

interface TerminalColors {
  foreground: Rgba | null;
  background: Rgba | null;
}

const DARK_BG: Rgb = [0, 0, 0];
const DARK_FG: Rgb = [230, 230, 230];
const LIGHT_FG: Rgb = [28, 28, 30];

function rgb(color: Rgba | null): Rgb | null {
  if (!color) return null;
  // Some hosts report channels as 0..1.
  const scale = color[0] <= 1 && color[1] <= 1 && color[2] <= 1 ? 255 : 1;
  return [color[0] * scale, color[1] * scale, color[2] * scale];
}

/** Relative luminance, 0 for black to 1 for white. */
export function luminance([r, g, b]: Rgb): number {
  const lin = (c: number) => {
    const s = c / 255;
    return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
}

export function themeFrom(colors: TerminalColors, force?: "light" | "dark"): Theme {
  const reported = rgb(colors.background);
  const light = force ? force === "light" : reported ? luminance(reported) > 0.4 : false;
  const bg = reported && (!force || (luminance(reported) > 0.4) === light) ? reported : light ? ([255, 255, 255] as Rgb) : DARK_BG;
  const fgReported = rgb(colors.foreground);
  const fg = fgReported && Math.abs(luminance(fgReported) - luminance(bg)) > 0.3 ? fgReported : light ? LIGHT_FG : DARK_FG;
  const between = (t: number) => mix(bg, fg, t).map(Math.round) as Rgb;
  return light
    ? {
        light,
        bg,
        fg,
        muted: between(0.6),
        faint: between(0.38),
        soft: between(0.8),
        panel: between(0.07),
        track: between(0.06),
        thumb: between(0.18),
        ink: fg,
        green: [22, 163, 74],
        amber: [202, 138, 4],
        red: [220, 38, 38],
        slate: [71, 85, 105],
      }
    : {
        light,
        bg,
        fg,
        muted: between(0.58),
        faint: between(0.32),
        soft: between(0.78),
        panel: between(0.1),
        track: between(0.07),
        thumb: between(0.15),
        ink: [255, 255, 255],
        green: [74, 222, 128],
        amber: [251, 191, 36],
        red: [248, 113, 113],
        slate: [124, 138, 160],
      };
}

let current: Theme = themeFrom({ foreground: null, background: null });

/** The theme in effect; canvases read it every frame. */
export function theme(): Theme {
  return current;
}

export function setTheme(next: Theme) {
  current = next;
}

/** "--theme light" or "--theme dark" overrides what the terminal reports. */
export function forcedTheme(args: string[]): "light" | "dark" | undefined {
  for (let i = 0; i < args.length; i++) {
    const value = args[i] === "--theme" ? args[i + 1] : args[i].startsWith("--theme=") ? args[i].slice(8) : undefined;
    if (value === "light" || value === "dark") return value;
  }
  return undefined;
}
