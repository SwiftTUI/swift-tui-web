import type { GlyphGeometrySink } from "./GlyphGeometry.ts";
import type { HostWireLineStyle } from "./HostWireTransport.ts";

const dashes = new Map<string, number[]>([
  ["dot", [1, 3]],
  ["dash", [4, 3]],
  ["dashDot", [4, 3, 1, 3]],
  ["dashDotDot", [4, 3, 1, 3, 1, 3]],
]);

/** One CSS-pixel stroke, with phase anchored to the surface's left edge.
 * The Canvas painter clips the strokes to the cell allocation. */
export function emitTextDecoration(
  sink: GlyphGeometrySink,
  pattern: HostWireLineStyle["pattern"],
  x: number,
  y: number,
  width: number,
): void {
  if (pattern === "double") {
    sink.fillRect(x, y - 1.5, width, 1);
    sink.fillRect(x, y + 0.5, width, 1);
    return;
  }
  if (pattern === "curly") {
    const period = 6;
    const start = x - positiveRemainder(x, period);
    sink.lineWidth = 1;
    sink.lineCap = "butt";
    sink.setLineDash([]);
    sink.beginPath();
    sink.moveTo(start, y);
    for (let p = start; p < x + width; p += period) {
      sink.bezierCurveTo(p + 1, y - 2, p + 2, y - 2, p + 3, y);
      sink.bezierCurveTo(p + 4, y + 2, p + 5, y + 2, p + 6, y);
    }
    sink.stroke();
    return;
  }
  // Unknown wire tokens, including Object.prototype names, draw solid.
  const patternLengths = dashes.get(pattern);
  if (!patternLengths) {
    sink.fillRect(x, y - 0.5, width, 1);
    return;
  }
  const period = patternLengths.reduce((sum, value) => sum + value, 0);
  let p = x - positiveRemainder(x, period);
  while (p < x + width) {
    for (const [index, length] of patternLengths.entries()) {
      const left = Math.max(x, p),
        right = Math.min(x + width, p + length);
      if (index % 2 === 0 && right > left)
        sink.fillRect(left, y - 0.5, right - left, 1);
      p += length;
    }
  }
}

function positiveRemainder(value: number, divisor: number): number {
  return ((value % divisor) + divisor) % divisor;
}
