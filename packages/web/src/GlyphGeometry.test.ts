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
    "\u{1fb7b}",
    "\u{1fb80}",
    "\u{1fb81}",
    "\u{1fb8c}",
    "\u{1fb7d}\ufe0f",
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

// Unicode names read on an 8×8 grid. Check every square, including that
// a translucent corner never paints the intersection a second time.
for (const [codePoint, name, filled] of [
  [0x1fb7c, "left and lower one eighth", (x, y) => x === 0 || y === 7],
  [0x1fb7d, "left and upper one eighth", (x, y) => x === 0 || y === 0],
  [0x1fb7e, "right and upper one eighth", (x, y) => x === 7 || y === 0],
  [0x1fb7f, "right and lower one eighth", (x, y) => x === 7 || y === 7],
  [0x1fb82, "upper one quarter", (_, y) => y < 2],
  [0x1fb83, "upper three eighths", (_, y) => y < 3],
  [0x1fb84, "upper five eighths", (_, y) => y < 5],
  [0x1fb85, "upper three quarters", (_, y) => y < 6],
  [0x1fb86, "upper seven eighths", (_, y) => y < 7],
  [0x1fb87, "right one quarter", (x) => x >= 6],
  [0x1fb88, "right three eighths", (x) => x >= 5],
  [0x1fb89, "right five eighths", (x) => x >= 3],
  [0x1fb8a, "right three quarters", (x) => x >= 2],
  [0x1fb8b, "right seven eighths", (x) => x >= 1],
] satisfies [number, string, (x: number, y: number) => boolean][]) {
  test(`U+${codePoint.toString(16)} ${name} block`, () => {
    const glyph = String.fromCodePoint(codePoint);
    const rect = { x: 7, y: 11, width: 24, height: 40 };
    const painted = new Uint8Array(64);
    const sink: GlyphGeometrySink = {
      lineWidth: 1,
      lineCap: "butt",
      beginPath() {},
      moveTo() {},
      lineTo() {},
      bezierCurveTo() {},
      setLineDash() {},
      stroke() {},
      fillRect(x, y, w, h) {
        const startX = (x - rect.x) / 3;
        const startY = (y - rect.y) / 5;
        expect([startX, startY, w / 3, h / 5].every(Number.isInteger)).toBe(
          true,
        );
        for (let j = startY; j < startY + h / 5; j++)
          for (let i = startX; i < startX + w / 3; i++) {
            expect(i >= 0 && i < 8 && j >= 0 && j < 8).toBe(true);
            const index = j * 8 + i;
            painted[index] = (painted[index] ?? 0) + 1;
          }
      },
    };
    expect(canRenderGeometricGlyph(glyph)).toBe(true);
    expect(emitGlyphGeometry(sink, glyph, rect)).toBe(true);
    for (let j = 0; j < 8; j++)
      for (let i = 0; i < 8; i++) {
        expect(painted[8 * j + i]).toBe(Number(filled(i, j)));
      }
  });
}
