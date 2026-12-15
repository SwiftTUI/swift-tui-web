import { expect, test } from "@playwright/test";
import type {} from "./canvas-geometry.fixture.ts";

test.beforeEach(async ({ page }) => {
  await page.goto("/health");
  await page.addScriptTag({ url: "/canvas-geometry.js", type: "module" });
  await page.waitForFunction(() => !!window.canvasGeometry);
});

test("hidden mounts defer presentation until measurable", async ({ page }) => {
  const id = await page.evaluate(() => window.canvasGeometry.create(true));
  await page.evaluate(() => window.canvasGeometry.settle());
  let result = await page.evaluate((id) => window.canvasGeometry.state(id), id);
  expect(result.geometry).toBeUndefined();
  expect(result.inputs.filter((x) => x.includes("resize"))).toEqual([]);
  await page.evaluate(
    (id) => window.canvasGeometry.style(id, "width:2800.5px;height:400.25px"),
    id,
  );
  await page.evaluate(() => window.canvasGeometry.settle());
  result = await page.evaluate((id) => window.canvasGeometry.state(id), id);
  expect(result.geometry?.columns).toBeGreaterThan(0);
  expect(result.inputs.some((line) => line.startsWith("resize:"))).toBe(true);
});

test("standalone resizable chrome with hidden header boots a Canvas surface", async ({
  page,
}) => {
  await page.addStyleTag({
    content: ".webhost-scene__header { display:none }",
  });
  const id = await page.evaluate(() =>
    window.canvasGeometry.create(false, "resizable"),
  );
  await page.evaluate(() => window.canvasGeometry.settle());
  const result = await page.evaluate(
    (id) => window.canvasGeometry.state(id),
    id,
  );
  expect(result.geometry!.rows).toBeGreaterThan(8);
  expect(result.inputs.some((x) => x.startsWith("resize:"))).toBe(true);
});

test("unsupported transforms defer and report an actionable embedding diagnostic", async ({
  page,
}) => {
  const id = await page.evaluate(() => window.canvasGeometry.create());
  await page.evaluate(() => window.canvasGeometry.settle());
  const before = await page.evaluate(
    (id) => window.canvasGeometry.state(id),
    id,
  );
  for (const transform of [
    "rotate(1deg)",
    "skewX(4deg)",
    "scale(-1,1)",
    "perspective(500px) rotateY(2deg)",
  ]) {
    await page.evaluate(
      ({ id, transform }) =>
        window.canvasGeometry.style(
          id,
          `width:2800px;height:400px;transform:${transform}`,
        ),
      { id, transform },
    );
    await page.evaluate(() => window.canvasGeometry.settle());
    const after = await page.evaluate(
      (id) => window.canvasGeometry.state(id),
      id,
    );
    expect(after.geometry).toEqual(before.geometry);
    expect(await page.locator(".webhost-scene").innerText()).toContain(
      "positive axis-aligned",
    );
  }
});

test("narrow flex and grid embeds, hostile page CSS and text enlargement remeasure", async ({
  page,
}) => {
  await page.addStyleTag({
    content:
      "span { padding:18px; margin:9px; border:2px solid; font:30px serif; letter-spacing:3px }",
  });
  const id = await page.evaluate(() => window.canvasGeometry.create());
  await page.evaluate(() => window.canvasGeometry.settle());
  for (const display of ["flex", "grid"]) {
    await page.evaluate(
      ({ id, display }) =>
        window.canvasGeometry.style(
          id,
          `display:${display};width:319.5px;height:200.25px;min-width:0`,
        ),
      { id, display },
    );
    await page.evaluate(() => window.canvasGeometry.settle());
    const before = await page.evaluate(
      (id) => window.canvasGeometry.state(id),
      id,
    );
    expect(before.geometry!.content.width).toBeLessThanOrEqual(319.5);
    await page.evaluate((id) => window.canvasGeometry.present(id), id);
    await page.evaluate(() => window.canvasGeometry.settle());
    const canvas = page.locator("canvas.webhost-scene__surface");
    await expect(canvas).toHaveCSS("font-size", "16px");
    await expect(canvas).toHaveCSS("padding", "0px");
  }
  await page.addStyleTag({
    content: "canvas.webhost-scene__surface { font-size:32px !important }",
  });
  await page.evaluate(
    (id) => window.canvasGeometry.style(id, "width:319.5px;height:200.25px"),
    id,
  );
  await page.evaluate(() => window.canvasGeometry.settle());
  const enlarged = await page.evaluate(
    (id) => window.canvasGeometry.state(id),
    id,
  );
  expect(enlarged.geometry!.fontSize).toBe(32);
  expect(enlarged.geometry!.cellWidth).toBeGreaterThanOrEqual(19);
});

for (const dpr of [1, 1.25, 1.5, 2, 3]) {
  test.describe(`Canvas geometry at output scale ${dpr}`, () => {
    test.use({ deviceScaleFactor: dpr });
    test("fractional padding, CSS zoom and axis-aligned transforms preserve one layout pitch", async ({
      page,
    }) => {
      const id = await page.evaluate(() => window.canvasGeometry.create());
      await page.evaluate(() => window.canvasGeometry.settle());
      const before = await page.evaluate(
        (id) => window.canvasGeometry.state(id),
        id,
      );
      for (const zoom of [0.8, 1, 1.25, 1.5, 1.75, 2, 3, 4]) {
        await page.evaluate(
          ({ id, zoom }) =>
            window.canvasGeometry.style(
              id,
              `width:2800.5px;height:400.25px;zoom:${zoom};transform:translate(3.25px,2.5px) scale(1.1,1.2);transform-origin:0 0`,
              ";padding:3.5px 4.25px;border:1.25px solid transparent",
            ),
          { id, zoom },
        );
        await page.evaluate(() => window.canvasGeometry.settle());
        await page.evaluate((id) => window.canvasGeometry.present(id), id);
        await page.evaluate(() => window.canvasGeometry.settle());
        const result = await page.evaluate(
          (id) => window.canvasGeometry.state(id),
          id,
        );
        const g = result.geometry!;
        expect(g.cellWidth).toBe(before.geometry!.cellWidth);
        expect(g.cellHeight).toBe(before.geometry!.cellHeight);
        const rect = await page
          .getByRole("button", { name: "Geometry target" })
          .boundingBox();
        if (!rect) throw new Error("Missing semantic target");
        expect(
          Math.abs((rect.x - g.content.left) / g.content.scaleX - g.cellWidth),
        ).toBeLessThanOrEqual(0.5);
        expect(
          Math.abs(
            (rect.y - g.content.top) / g.content.scaleY - 2 * g.cellHeight,
          ),
        ).toBeLessThanOrEqual(0.5);
        expect(
          Math.abs(rect.width / g.content.scaleX - g.cellWidth),
        ).toBeLessThanOrEqual(0.5);
        expect(
          Math.abs(rect.height / g.content.scaleY - g.cellHeight),
        ).toBeLessThanOrEqual(0.5);
        const point = await page.evaluate(
          (id) => window.canvasGeometry.clientPoint(id, 1.25, 2.5),
          id,
        );
        await page.mouse.click(point.x, point.y);
        const inputs = (
          await page.evaluate((id) => window.canvasGeometry.state(id), id)
        ).inputs.slice(result.inputs.length);
        const down = inputs
          .filter((input) => input.startsWith("\u001emouse:down:"))
          .at(-1)!
          .trim()
          .split(":");
        // Browser injection can quantize the requested point to device pixels.
        // Validate the host's inverse against the event actually delivered.
        const client = inputs
          .filter((input) => input.startsWith("client:"))
          .at(-1)!
          .split(":");
        expect(Number(down[2])).toBeCloseTo(
          (Number(client[1]) - g.content.left) / g.content.scaleX / g.cellWidth,
          2,
        );
        expect(Number(down[3])).toBeCloseTo(
          (Number(client[2]) - g.content.top) / g.content.scaleY / g.cellHeight,
          2,
        );
        expect(Math.floor(Number(down[2]))).toBe(1);
        expect(Math.floor(Number(down[3]))).toBe(2);
      }
    });
  });
}

for (const ending of ["pointercancel", "lostpointercapture", "blur"] as const) {
  test(`captured pointer ${ending} cancels once and suppresses the stale release`, async ({
    page,
  }) => {
    const id = await page.evaluate(() => window.canvasGeometry.create());
    await page.evaluate((id) => window.canvasGeometry.present(id), id);
    await page.evaluate(() => window.canvasGeometry.settle());
    const result = await page.evaluate(
      ({ id, ending }) => {
        const terminal = document.querySelector<HTMLElement>(
          ".webhost-scene__terminal",
        )!;
        const root = document.querySelector<HTMLElement>(
          "canvas.webhost-scene__surface",
        )!;
        const rect = root.getBoundingClientRect();
        const send = (type: string) =>
          terminal.dispatchEvent(
            new PointerEvent(type, {
              pointerId: 77,
              pointerType: "mouse",
              button: 0,
              buttons: type === "pointerup" ? 0 : 1,
              clientX: rect.left + 3,
              clientY: rect.top + 3,
              bubbles: true,
              cancelable: true,
            }),
          );
        // Synthetic events cannot acquire native capture; exercise the same host
        // handler with a deterministic capture seam. CompiledControls exercises real dragging.
        terminal.setPointerCapture = () => {};
        terminal.releasePointerCapture = () => {};
        const before = window.canvasGeometry.state(id).inputs.length;
        send("pointerdown");
        if (ending === "blur") window.dispatchEvent(new Event("blur"));
        else send(ending);
        send(ending === "blur" ? "lostpointercapture" : ending);
        send("pointerup");
        send("pointerdown");
        send("pointerup");
        return window.canvasGeometry
          .state(id)
          .inputs.slice(before)
          .filter((s) => s.includes("mouse:"))
          .map((s) => s.split(":")[1]);
      },
      { id, ending },
    );
    expect(result).toEqual(["down", "cancelled", "down", "up"]);
  });
}
