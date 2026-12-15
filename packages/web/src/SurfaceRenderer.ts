import type { HostWireStyle } from "./HostWireTransport.ts";
import type { ResolvedWebHostTerminalStyle } from "./WebHostTerminalStyle.ts";

/**
 * A read-only snapshot of the cell grid geometry and active style a surface
 * painter needs for a single paint pass. The runtime owns this state and
 * mutates it as the surface resizes or restyles; passing a fresh snapshot per
 * `paint` keeps the painter stateless about geometry and avoids stale reads.
 */
export interface SurfaceMetrics {
  columns: number;
  rows: number;
  cellWidth: number;
  cellHeight: number;
  /** Actual backing-store scale, after the runtime's raster allocation cap. */
  pixelScale?: number;
  style: ResolvedWebHostTerminalStyle;
}

/**
 * The effective text color for a cell, folding the reverse-video emphasis bit
 * (`em & 16`) over the host terminal theme's defaults.
 */
export function resolvedSurfaceForeground(
  style: HostWireStyle | null | undefined,
  terminalStyle: ResolvedWebHostTerminalStyle,
): string {
  if ((style?.em ?? 0) & 16) {
    return style?.bg ?? terminalStyle.theme.background;
  }
  return style?.fg ?? terminalStyle.theme.foreground;
}

/**
 * The effective background fill for a cell (or `undefined` for the terminal's
 * base background), folding the reverse-video emphasis bit (`em & 16`).
 */
export function resolvedSurfaceBackground(
  style: HostWireStyle | null | undefined,
  terminalStyle: ResolvedWebHostTerminalStyle,
): string | undefined {
  if ((style?.em ?? 0) & 16) {
    return style?.fg ?? terminalStyle.theme.foreground;
  }
  return style?.bg;
}
