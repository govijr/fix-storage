/**
 * The part of pixel the interface uses, and where it comes from: pixel itself on
 * macOS and Linux, and on Windows, where pixel has no build, fix-storage's own
 * character renderer in ../tui, which draws the same interface into the cells
 * of the terminal.
 *
 * The types are declared here rather than imported from pixel, so the code
 * still compiles where pixel is not installed. They follow pixel's own.
 */
import type { ForwardRefExoticComponent, ReactNode, RefAttributes, RefObject } from "react";
import { IS_WINDOWS } from "../core/platform";

export type Rgba = [number, number, number, number];
export type Color = Rgba | [number, number, number] | string;

export interface Edges {
  left?: number;
  right?: number;
  top?: number;
  bottom?: number;
}

type Length = number | `${number}%` | "auto";

export interface Style {
  flexDirection?: "row" | "column";
  flexGrow?: number;
  flexShrink?: number;
  flexBasis?: Length;
  width?: Length;
  height?: Length;
  minWidth?: Length;
  maxWidth?: Length;
  maxHeight?: Length;
  padding?: number | Edges;
  margin?: number | Edges;
  gap?: number;
  overflow?: "visible" | "hidden" | "scroll";
  justifyContent?: "start" | "center" | "end" | "space-between";
  alignItems?: "start" | "center" | "end" | "stretch";
  background?: Color;
  cornerRadius?: number;
  color?: Color;
  fontSize?: number;
  fontFamily?: string | string[];
  fontWeight?: number | "normal" | "bold";
  hoverColor?: Color;
  wrap?: boolean;
  ellipsis?: boolean;
  selectable?: boolean;
  pointerShape?: "default" | "pointer";
  scrollbar?: { width?: number; thumbColor?: Color };
}

export interface ClickEvent {
  /** Where, from the top left of the box, in pixels. */
  x: number;
  y: number;
}

export type MouseMoveEvent = ClickEvent;

export interface NodeHandle {
  id: number;
  /** Scrolls the nearest scrolling box above it until the node is in view. */
  scrollIntoView(smooth?: boolean): void;
}

export interface Surface {
  present(frame: { bgra: Buffer; width: number; height: number }): void;
  close(): void;
}

export interface BoxProps {
  style?: Style;
  surface?: Surface;
  onClick?: (event: ClickEvent) => void;
  onMouseEnter?: () => void;
  onMouseLeave?: () => void;
  onMouseMove?: (event: MouseMoveEvent) => void;
  children?: ReactNode;
}

export interface TextProps {
  style?: Style;
  onClick?: (event: ClickEvent) => void;
  onMouseEnter?: () => void;
  onMouseLeave?: () => void;
  children?: ReactNode;
}

export interface KeyEvent {
  key: string;
  kind: "press" | "repeat" | "release";
  text?: string;
  mods: { shift: boolean; alt: boolean; ctrl: boolean; super: boolean };
}

export interface RootInfo {
  /** "cells" when the terminal shows characters only; anything else can show pixels. */
  renderer?: "kitty" | "cells";
  /** Height of a line of text, in pixels. */
  basePx: number;
  /** How often animations should draw a frame, when the screen shows fewer than 60 a second. */
  frameMs?: number;
}

export interface Root {
  readonly info: RootInfo;
  render(element: ReactNode): void;
  setTitle(title: string): void;
  createSurface(): Surface;
  /** Counters about the surfaces drawn, for the performance log. */
  surfaceStats(): unknown;
  framesPresented(): number;
  stop(code?: number): void;
}

/** The terminal's own colors, null where it did not say. */
export interface TerminalColors {
  foreground: Rgba | null;
  background: Rgba | null;
}

export interface RootOptions {
  name?: string;
  onKey?: (event: KeyEvent) => boolean | void;
  onResize?: () => void;
}

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

interface Runtime {
  Box: ForwardRefExoticComponent<BoxProps & RefAttributes<NodeHandle>>;
  Text: ForwardRefExoticComponent<TextProps & RefAttributes<NodeHandle>>;
  useRect(ref: RefObject<NodeHandle | null>): Rect | null;
  useTerminalColors(): TerminalColors;
  createRoot(options?: RootOptions): Root;
}

// Loaded by name so that neither has to be installed for the other to work.
const runtime: Runtime = IS_WINDOWS ? require("../tui") : require("@zenbu-labs/pixel");

export const { Box, Text, useRect, useTerminalColors, createRoot } = runtime;
