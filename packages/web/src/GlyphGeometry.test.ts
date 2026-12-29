import { expect, test } from "bun:test";
import { glyphsByMask } from "../test-support/MosaicGlyphs.ts";
import {
  canRenderGeometricGlyph,
  emitGlyphGeometry,
  type GlyphGeometrySink,
} from "./GlyphGeometry.ts";

function coverage(glyph: string, rows: number): number {
  // Non-square sub-cells and a translated origin expose axis and offset errors.
  const rect = { x: 13, y: 17, width: 10, height: 7 * rows };
  let mask = 0;
  const sink: GlyphGeometrySink = {
    lineWidth: 1,
    lineCap: "butt",
    beginPath() {},
    moveTo() {},
    lineTo() {},
    bezierCurveTo() {},
    setLineDash() {},
    stroke() {},
    fillRect(x, y, width, height) {
      for (let j = y; j < y + height; j += 7) {
        for (let i = x; i < x + width; i += 5) {
          const col = (i - rect.x) / 5;
          const row = (j - rect.y) / 7;
          expect(col === 0 || col === 1).toBe(true);
          expect(Number.isInteger(row) && row >= 0 && row < rows).toBe(true);
          const bit = 1 << (2 * row + col);
          expect(mask & bit).toBe(0);
          mask |= bit;
        }
      }
      expect(width % 5).toBe(0);
      expect(height % 7).toBe(0);
    },
  };
  expect(canRenderGeometricGlyph(glyph)).toBe(true);
  expect(emitGlyphGeometry(sink, glyph, rect)).toBe(true);
  return mask;
}

for (const rows of [3, 4] as const) {
  test(`all 2×${rows} masks match their Unicode names, including reused block glyphs`, () => {
    const glyphs = glyphsByMask(rows);
    expect(new Set(glyphs).size).toBe(1 << (2 * rows));
    expect(glyphs[0]).toBe(" "); // The painter skips empty cells.
    for (const [mask, glyph] of glyphs.entries()) {
      if (mask !== 0) expect(coverage(glyph, rows)).toBe(mask);
    }
  });
}

test("mosaic geometry does not claim neighboring symbols or grapheme sequences", () => {
  for (const text of [
    "\u{1ccff}",
    "\u{1cde6}",
    "\u{1faff}",
    "\u{1fb3c}",
    "\u{1cea1}",
    "\u{1fb00}\ufe0f",
    "\u{1cd00}A",
  ]) {
    expect(canRenderGeometricGlyph(text)).toBe(false);
  }
});

test("braille preserves its dot numbering on the shared mosaic grid", () => {
  for (const [bit, position] of [0, 2, 4, 1, 3, 5, 6, 7].entries()) {
    expect(coverage(String.fromCodePoint(0x2800 + (1 << bit)), 4)).toBe(
      1 << position,
    );
  }
  expect(coverage("\u2800", 4)).toBe(0);
  expect(coverage("⣿", 4)).toBe(255);
});
