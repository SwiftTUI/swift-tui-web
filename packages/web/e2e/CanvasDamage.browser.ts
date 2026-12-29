import { expect, test } from "@playwright/test";
import type {} from "./canvas-damage.fixture.ts";

for (const scale of [1, 1.25, 1.5, 2]) {
  test.describe(`Block boundaries at device scale ${scale}`, () => {
    test.use({ deviceScaleFactor: scale });
    test("full and damaged cells cover each backing pixel once", async ({
      page,
    }) => {
      await page.goto("/health");
      await page.addScriptTag({ url: "/canvas-damage.js", type: "module" });
      await page.waitForFunction(() => !!window.runBlockSeamAudit);
      const result = await page.evaluate(() => window.runBlockSeamAudit());
      expect(result).toEqual({ blended: 0, drift: 0, wrongOwnership: 0 });
    });
  });
}

for (const scale of [1, 2]) {
  test.describe(`Canvas damage at device scale ${scale}`, () => {
    test.use({ deviceScaleFactor: scale });
    test("sextant and octant mosaics fill every mask without a font", async ({
      page,
    }) => {
      await page.goto("/health");
      await page.addScriptTag({ url: "/canvas-damage.js", type: "module" });
      await page.waitForFunction(() => !!window.runCanvasMosaicAudit);
      for (const rows of [3, 4] as const) {
        const mismatches = await page.evaluate(
          (rows) => window.runCanvasMosaicAudit(rows),
          rows,
        );
        expect(mismatches).toEqual([]);
      }
    });
    test("shade tiles match individual dots on full and clipped repaints", async ({
      page,
    }) => {
      await page.goto("/health");
      await page.addScriptTag({ url: "/canvas-damage.js", type: "module" });
      await page.waitForFunction(
        () => typeof window.runCanvasShadeAudit === "function",
      );
      for (const pixelScale of [undefined, 1.25, 1.5, 3]) {
        const result = await page.evaluate(
          (override) => window.runCanvasShadeAudit(override),
          pixelScale,
        );
        expect(result).toEqual({
          fullDifferences: 0,
          partialDifferences: 0,
          tiles: Number.isInteger(pixelScale ?? scale) ? 6 : 0,
        });
      }
    });
    for (const overlapping of [false, true]) {
      test(`partial repaint matches full pixels with ${overlapping ? "overlapping" : "one"} translucent image`, async ({
        page,
      }) => {
        await page.goto("/health");
        await page.addScriptTag({ url: "/canvas-damage.js", type: "module" });
        await page.waitForFunction(
          () => typeof window.runCanvasDamageAudit === "function",
        );
        const result = await page.evaluate(
          (overlap) => window.runCanvasDamageAudit(overlap),
          overlapping,
        );
        expect(result.incremental).toEqual(result.full);
        expect(result.unchangedAfter).toEqual(result.unchangedBefore);
      });
    }
    for (const [label, previous, next] of [
      ["added", " ", "W"],
      ["changed", "W", "I"],
      ["removed", "W", " "],
    ]) {
      test(`italic glyph ${label} stays inside its span and matches a full repaint`, async ({
        page,
      }) => {
        await page.goto("/health");
        await page.addScriptTag({ url: "/canvas-damage.js", type: "module" });
        await page.waitForFunction(
          () => typeof window.runCanvasGlyphDamageAudit === "function",
        );
        const result = await page.evaluate(
          ([before, after]) => window.runCanvasGlyphDamageAudit(before, after),
          [previous, next],
        );
        expect(result.incremental).toEqual(result.full);
        expect(result.outsideSpanInk).toBe(0);
      });
    }
  });
}

test("STUI-320: qualify full-grid clipping cost and oversized-glyph pixel ownership", async ({
  page,
}) => {
  await page.goto("/health");
  await page.addScriptTag({ url: "/canvas-damage.js", type: "module" });
  await page.waitForFunction(
    () => typeof window.runCanvasClipQualification === "function",
  );
  const result = await page.evaluate(() => window.runCanvasClipQualification());
  expect(result.clips).toBe(9600);
  expect(result.pixelDifferences).toBeGreaterThan(0);
  console.log("CLIP-QUALIFICATION", JSON.stringify(result));
});

test("raw animated GIF stays on its first red frame across repaints", async ({
  page,
}) => {
  await page.goto("/health");
  await page.addScriptTag({ url: "/canvas-damage.js", type: "module" });
  await page.waitForFunction(
    () => typeof window.runCanvasGifAudit === "function",
  );
  // A looping 1×1 GIF with alternating red and blue frames at 50 ms.
  const header = [
    71, 73, 70, 56, 57, 97, 1, 0, 1, 0, 128, 0, 0, 255, 0, 0, 0, 0, 255,
  ];
  const loop = [
    33,
    255,
    11,
    ...new TextEncoder().encode("NETSCAPE2.0"),
    3,
    1,
    0,
    0,
    0,
  ];
  const first = [
    33, 249, 4, 0, 5, 0, 0, 0, 44, 0, 0, 0, 0, 1, 0, 1, 0, 0, 2, 2, 68, 1, 0,
  ];
  const second = [...first];
  second[20] = 76;
  const dataBase64 = Buffer.from([
    ...header,
    ...loop,
    ...first,
    ...second,
    59,
  ]).toString("base64");
  const pixels = await page.evaluate(
    (data) => window.runCanvasGifAudit(data),
    dataBase64,
  );
  expect(pixels).toEqual(Array(6).fill([255, 0, 0, 255]));
});
