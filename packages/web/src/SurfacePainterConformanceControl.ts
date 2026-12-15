/**
 * Internal test-only seams shared by the S5 runner and the Canvas painter.
 * This module is intentionally absent from every package entry point.
 */
import type { HostWireImage } from "./HostWireTransport.ts";

export interface CanvasSurfacePainterConformanceControl {
  evictImages(ids: readonly string[]): void;
  visibleImageIDs(images: readonly HostWireImage[]): string[];
}

const canvasControls = new WeakMap<
  object,
  CanvasSurfacePainterConformanceControl
>();

export function registerCanvasSurfacePainterConformanceControl(
  painter: object,
  control: CanvasSurfacePainterConformanceControl,
): void {
  canvasControls.set(painter, control);
}

export function canvasSurfacePainterConformanceControl(
  painter: object,
): CanvasSurfacePainterConformanceControl {
  const control = canvasControls.get(painter);
  if (!control) {
    throw new Error("Canvas conformance control is not registered");
  }
  return control;
}
