import { expect, test } from "@playwright/test";
import type {} from "./geometry-corpus.fixture.ts";

for (const transport of ["wasi", "websocket"] as const) {
  test(`Swift geometry corpus through ${transport} and canvas`, async ({
    page,
  }) => {
    await page.goto("/health");
    await page.addScriptTag({ url: "/geometry-corpus.js", type: "module" });
    await page.waitForFunction(() => !!window.runGeometryCorpus);
    const result = await page.evaluate(
      (transport) => window.runGeometryCorpus(transport),
      transport,
    );
    expect(result.decoded).toEqual([
      0,
      1,
      2,
      1,
      3,
      3,
      0,
      Number.MAX_SAFE_INTEGER,
    ]);
    expect(result.painted).toEqual([1, 2, 3, 3, Number.MAX_SAFE_INTEGER]);
    expect(result.rows).toEqual(["abcd", "宽e "]);
  });
}
