import { expect, test } from "@playwright/test";
import type {} from "./canvas-geometry.fixture.ts";

test("resizes retain the visible frame and semantic map until their correlated response", async ({
  page,
}) => {
  await page.goto("/health");
  await page.addScriptTag({ url: "/canvas-geometry.js", type: "module" });
  await page.waitForFunction(() => !!window.canvasGeometry);
  const id = await page.evaluate(() => window.canvasGeometry.create());
  await page.evaluate(() => window.canvasGeometry.settle());
  expect(
    (
      await page.evaluate((id) => window.canvasGeometry.state(id), id)
    ).inputs.some((input) => input.startsWith("\u001egeometry:")),
  ).toBe(false);
  const first = await page.evaluate((id) => {
    window.canvasGeometry.acknowledge(id);
    const requested = window.canvasGeometry.requested(id);
    window.canvasGeometry.presentGeometry(id, requested, "A");
    return requested;
  }, id);
  await page.evaluate(() => window.canvasGeometry.settle());
  const before = await page.evaluate(
    (id) => window.canvasGeometry.state(id),
    id,
  );
  expect(before.geometry!.revision).toBe(first.revision);
  await expect(
    page.getByRole("button", { name: "A", exact: true }),
  ).toHaveCount(1);

  await page.evaluate(
    (id) => window.canvasGeometry.style(id, "width:640px;height:320px"),
    id,
  );
  await page.evaluate(() => window.canvasGeometry.settle());
  const second = await page.evaluate(
    (id) => window.canvasGeometry.requested(id),
    id,
  );
  expect(second.revision).toBeGreaterThan(first.revision);
  const waiting = await page.evaluate(
    (id) => window.canvasGeometry.state(id),
    id,
  );
  expect(waiting.geometry).toEqual(before.geometry);
  expect(waiting.painted).toBe("A");
  expect(waiting.busy).toBe("true");
  await expect(
    page.getByRole("button", { name: "A", exact: true }),
  ).toHaveCount(1);
  const point = await page.evaluate(
    (id) => window.canvasGeometry.clientPoint(id, 1.25, 0.5),
    id,
  );
  await page.mouse.click(point.x, point.y);
  expect(
    (
      await page.evaluate((id) => window.canvasGeometry.state(id), id)
    ).inputs.some((input) =>
      input.startsWith(`\u001emouseGeometry:${first.revision}:down:`),
    ),
  ).toBe(true);

  await page.evaluate(
    ({ id, first, second }) => {
      window.canvasGeometry.presentGeometry(id, first, "O");
      window.canvasGeometry.presentGeometry(id, second, "N");
      window.canvasGeometry.presentGeometry(id, first, "Z");
    },
    { id, first, second },
  );
  await page.evaluate(() => window.canvasGeometry.settle());
  const after = await page.evaluate(
    (id) => window.canvasGeometry.state(id),
    id,
  );
  expect(after.geometry!.revision).toBe(second.revision);
  expect(after.geometry!.columns).toBe(second.columns);
  expect(after.painted).toBe("N");
  expect(after.busy).toBeNull();
  await expect(
    page.getByRole("button", { name: "N", exact: true }),
  ).toHaveCount(1);
  await expect(
    page.getByRole("button", { name: "A", exact: true }),
  ).toHaveCount(0);
});

test("a press cannot finish against replacement geometry", async ({ page }) => {
  await page.goto("/health");
  await page.addScriptTag({ url: "/canvas-geometry.js", type: "module" });
  await page.waitForFunction(() => !!window.canvasGeometry);
  const id = await page.evaluate(() => window.canvasGeometry.create());
  await page.evaluate(() => window.canvasGeometry.settle());
  const first = await page.evaluate((id) => {
    window.canvasGeometry.acknowledge(id);
    const request = window.canvasGeometry.requested(id);
    window.canvasGeometry.presentGeometry(id, request, "A");
    return request;
  }, id);
  await page.evaluate(() => window.canvasGeometry.settle());
  const point = await page.evaluate(
    (id) => window.canvasGeometry.clientPoint(id, 1.25, 0.5),
    id,
  );
  await page.mouse.move(point.x, point.y);
  await page.mouse.down();
  await page.evaluate((id) => window.canvasGeometry.setFont(id, 20), id);
  await page.evaluate(() => window.canvasGeometry.settle());
  await page.evaluate(
    (id) =>
      window.canvasGeometry.presentGeometry(
        id,
        window.canvasGeometry.requested(id),
        "N",
      ),
    id,
  );
  await page.evaluate(() => window.canvasGeometry.settle());
  await page.mouse.up();
  const inputs = (
    await page.evaluate((id) => window.canvasGeometry.state(id), id)
  ).inputs;
  expect(
    inputs.filter((input) =>
      input.startsWith(`\u001emouseGeometry:${first.revision}:down:`),
    ),
  ).toHaveLength(1);
  expect(
    inputs.filter(
      (input) =>
        input.startsWith("\u001emouseGeometry:") &&
        /^mouseGeometry:\d+:up:/.test(input.slice(1)),
    ),
  ).toHaveLength(0);
});

test("user text enlargement reprojects every layer with an explicit source revision", async ({
  page,
}) => {
  await page.goto("/health");
  await page.addScriptTag({ url: "/canvas-geometry.js", type: "module" });
  await page.waitForFunction(() => !!window.canvasGeometry);
  const id = await page.evaluate(() => window.canvasGeometry.create());
  await page.evaluate(() => window.canvasGeometry.settle());
  const first = await page.evaluate((id) => {
    window.canvasGeometry.acknowledge(id);
    const request = window.canvasGeometry.requested(id);
    window.canvasGeometry.presentGeometry(id, request, "A");
    return request;
  }, id);
  await page.evaluate(() => window.canvasGeometry.settle());
  await page.addStyleTag({
    content: "canvas.webhost-scene__surface { font-size: 28px !important }",
  });
  await page.evaluate(() => window.canvasGeometry.settle());
  const pending = await page.evaluate(
    (id) => window.canvasGeometry.state(id),
    id,
  );
  expect(pending.geometry?.projected).toBe(true);
  expect(pending.geometry?.sourceRevision).toBe(first.revision);
  expect(pending.geometry!.revision).toBeGreaterThan(first.revision);
  expect(pending.geometry!.cellWidth).toBeGreaterThan(first.cellWidth);
  expect(pending.busy).toBe("true");
  const rect = await page
    .getByRole("button", { name: "A", exact: true })
    .boundingBox();
  expect(rect!.width).toBeCloseTo(pending.geometry!.cellWidth * 2, 1);
  await expect(page.locator(".webhost-scene")).toContainText(
    "Waiting for the app to finish layout",
    { timeout: 2000 },
  );
  const second = await page.evaluate((id) => {
    const request = window.canvasGeometry.requested(id);
    window.canvasGeometry.presentGeometry(id, request, "N");
    return request;
  }, id);
  await page.evaluate(() => window.canvasGeometry.settle());
  const final = await page.evaluate(
    (id) => window.canvasGeometry.state(id),
    id,
  );
  expect(final.geometry?.projected).toBeUndefined();
  expect(final.geometry?.sourceRevision).toBe(second.revision);
  expect(final.busy).toBeNull();
});

test("compiled Swift frames echo captured geometry through resize and same-grid font changes", async ({
  page,
}, info) => {
  await page.goto("/compiled-wasm.html");
  await page.waitForFunction(() => !!window.__compiledWasm);
  await page.evaluate(() => window.__compiledWasm.start("worker", "alpha"));
  await page.waitForFunction(
    () => !!window.__compiledWasm.snapshot().frames.alpha,
  );
  const first = await page.evaluate(() => window.__compiledWasm.snapshot());
  test.skip(
    first.frames.alpha?.geometryRevision === undefined,
    "released Swift fixture predates geometryRevisions; org worktree lane runs the new producer",
  );
  // The bridge receives frames before the next paint. During a font change
  // the old grid can also be projected with the new geometry's revision.
  // Capture the exact sample where the latest request has reached the canvas.
  const presentedSnapshot = async (since = 0, fontSize?: number) => {
    const sample = await page.waitForFunction(
      ({ since, fontSize }) => {
        const state = window.__compiledWasm.snapshot();
        const geometry = state.geometry[0];
        const latest = state.geometryTimings.at(-1);
        if (
          !geometry ||
          geometry.projected ||
          geometry.revision <= since ||
          (fontSize !== undefined && geometry.fontSize !== fontSize) ||
          latest?.painted === undefined ||
          latest.revision !== geometry.revision ||
          geometry.sourceRevision !== latest.revision ||
          state.frames.alpha?.geometryRevision !== latest.revision
        )
          return null;
        return structuredClone({ state, grid: geometry });
      },
      { since, fontSize },
    );
    const snapshot = await sample.jsonValue();
    await sample.dispose();
    if (!snapshot) throw new Error("Missing presented geometry");
    return snapshot;
  };
  const before = await presentedSnapshot();
  await page.evaluate(() => {
    window.__compiledWasm.setFontSize(20);
    for (let i = 0; i < 12; i++)
      window.__compiledWasm.resizeMount(320 + i * 10, 240 + i * 2);
  });
  const { state: after, grid } = await presentedSnapshot(
    before.grid.revision,
    20,
  );
  expect(after.frames.alpha?.width).toBe(grid.columns);
  expect(after.frames.alpha?.height).toBe(grid.rows);
  expect(after.sentInputs).toContain(
    `\u001egeometry:${grid.revision}:${grid.columns}:${grid.rows}:${grid.cellWidth}:${grid.cellHeight}\n`,
  );
  expect(after.errors).toEqual([]);
  await page.locator(".webhost-scene__terminal:visible").focus();
  await page.keyboard.press("Tab");
  for (let i = 0; i < 24; i++) {
    await page.evaluate((i) => {
      window.__compiledWasm.resizeMount(400 + (i % 3) * 30, 260 + (i % 2) * 20);
      window.__compiledWasm.resizeMount(401 + (i % 3) * 30, 261 + (i % 2) * 20);
    }, i);
    await page.keyboard.press("Enter");
  }
  await page.waitForFunction(() => {
    const state = window.__compiledWasm.snapshot();
    return (
      state.geometryTimings.at(-1)?.painted !== undefined &&
      window.__compiledWasm.paintedText("alpha").includes("Alpha count 24")
    );
  });
  const continuous = await page.evaluate(() =>
    window.__compiledWasm.snapshot(),
  );
  expect(
    continuous.sentInputs.filter(
      (input) =>
        input.startsWith("\u001ekey:return:") || input.endsWith(":activate\n"),
    ),
  ).toHaveLength(24);
  const perAnimationFrame = new Map<number, number>();
  for (const timing of continuous.geometryTimings)
    perAnimationFrame.set(
      timing.animationFrame,
      (perAnimationFrame.get(timing.animationFrame) ?? 0) + 1,
    );
  expect(Math.max(...perAnimationFrame.values())).toBe(1);
  expect(continuous.geometryTimings.at(-1)?.revision).toBe(
    continuous.geometry[0]?.sourceRevision,
  );
  await info.attach("captured-geometry", {
    body: JSON.stringify({
      before: before.state.geometry,
      after: after.geometry,
      frame: after.frames.alpha,
      continuous,
    }),
    contentType: "application/json",
  });
  await page.evaluate(() => window.__compiledWasm.dispose());
});
