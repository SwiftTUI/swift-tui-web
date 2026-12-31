import { expect, type Page, test } from "@playwright/test";
import type {} from "./compiled-wasm.fixture.ts";

// Secure edits stay in the page; no trace, screenshot, snapshot or payload artifact.
test.use({ trace: "off", screenshot: "off", video: "off" });
async function start(page: Page, scene: string) {
  await page.goto("/compiled-wasm.html");
  await page.waitForFunction(() => !!window.__compiledWasm);
  await page.evaluate((scene) => {
    window.__compiledWasm.resizeMount(960, 700);
    return window.__compiledWasm.start("worker", scene);
  }, scene);
}
async function text(page: Page, scene: string) {
  return page.evaluate(
    (scene) => window.__compiledWasm.paintedText(scene),
    scene,
  );
}

test("conditional content returns to its place in the painted frame and accessibility tree", async ({
  page,
}) => {
  await page.goto("/compiled-wasm.html");
  await page.getByRole("button", { name: "Start accessibility scene" }).click();
  const toggle = page.getByRole("button", {
    name: "Toggle control",
    exact: true,
  });
  await expect(toggle).toBeAttached();
  const buttons = page.getByRole("button", {
    name: /^(Toggle control|Removable|Focus Name)$/,
  });
  for (let step = 0; step < 7; step++) {
    if (step > 0) await toggle.press("Enter");
    const expected =
      step % 2 === 0
        ? ["Toggle control", "Removable", "Focus Name"]
        : ["Toggle control", "Focus Name"];
    await expect
      .poll(() =>
        buttons.evaluateAll((elements) =>
          elements.map((element) => element.getAttribute("aria-label")),
        ),
      )
      .toEqual(expected);
    await expect
      .poll(async () =>
        (await text(page, "accessibility")).match(
          /Toggle control|Removable|Focus Name|Decorative star|Decorative dot/g,
        ),
      )
      .toEqual([...expected, "Decorative star", "Decorative dot"]);
  }
  await expect(
    page.locator('[data-accessibility-id][aria-label*="Decorative"]'),
  ).toHaveCount(0);
  await page.evaluate(() => window.__compiledWasm.dispose());
});

test("canvas: compiled controls, Unicode, shapes and presentation own Swift state", async ({
  page,
}) => {
  await start(page, "controls");
  const quantity = page.getByRole("spinbutton", {
    name: "Quantity",
    exact: true,
  });
  await expect(quantity).toBeAttached();
  await quantity.press("ArrowUp");
  await expect.poll(() => text(page, "controls")).toContain("Quantity 2");
  // Exercise Picker's pointer route against Swift-owned selection state.
  const optionPoint = await page.evaluate(() => {
    const frame = window.__compiledWasm.snapshot().frames.controls!;
    const y = frame.rows.findIndex((row) =>
      row
        .map((cell) => cell[1])
        .join("")
        .includes("Second"),
    );
    const row = frame.rows[y]!;
    const column = row
      .map((cell) => cell[1])
      .join("")
      .indexOf("Second");
    const geometry = window.__compiledWasm.snapshot().geometry[0]!;
    return {
      x: geometry.content.left + (column + 2.5) * geometry.cellWidth,
      y: geometry.content.top + (y + 0.5) * geometry.cellHeight,
    };
  });
  await page.mouse.click(optionPoint.x, optionPoint.y);
  await expect.poll(() => text(page, "controls")).toContain("Choice 1");
  // SwiftTUI 0.16 exposes a button controlling a separate content region.
  const disclosure = page.getByRole("button", {
    name: "Details",
    exact: true,
  });
  await disclosure.press("Enter");
  await expect
    .poll(() => text(page, "controls"))
    .toContain("Expanded Café 漢字 🙂");
  const notes = page.getByRole("textbox", { name: "Notes", exact: true });
  await notes.fill("Updated Café\n漢字 🙂");
  await expect.poll(() => text(page, "controls")).toContain("Updated Café");
  await page
    .getByRole("button", { name: "Show sheet", exact: true })
    .press("Enter");
  await expect(
    page.getByRole("button", { name: "Complete sheet", exact: true }),
  ).toBeAttached();
  await page
    .getByRole("button", { name: "Complete sheet", exact: true })
    .press("Enter");
  await expect.poll(() => text(page, "controls")).toContain("Sheets 1");
  await page
    .getByRole("button", { name: "Launch process", exact: true })
    .press("Enter");
  await expect
    .poll(() => text(page, "controls"))
    .toContain("Unavailable: WASI has no PTY process service");
  await page.evaluate(() => window.__compiledWasm.resizeMount(740, 640));
  await expect
    .poll(() => text(page, "controls"))
    .toContain("Quantity 2 Choice 1 Sheets 1");
  expect(
    await page.evaluate(() => window.__compiledWasm.snapshot().errors),
  ).toEqual([]);
  await expect(
    page.locator("canvas.webhost-scene__surface:visible"),
  ).toHaveCount(1);
  await page.evaluate(() => window.__compiledWasm.dispose());
  await expect(page.locator("#wasm-mount")).toBeEmpty();
});

test("canvas: compiled text, composition, paste and secure edits mutate once", async ({
  page,
}) => {
  await start(page, "accessibility");
  const name = page.getByRole("textbox", { name: "Name", exact: true });
  await expect(name).toBeAttached();
  await name.fill("Café 漢字 🙂");
  await expect
    .poll(() => text(page, "accessibility"))
    .toContain("Name edits 1 Password edits 0");
  await name.evaluate((input) => {
    const field = input as HTMLInputElement;
    field.dispatchEvent(
      new CompositionEvent("compositionstart", { bubbles: true }),
    );
    field.value = "e";
    field.dispatchEvent(
      new InputEvent("input", {
        bubbles: true,
        isComposing: true,
        inputType: "insertCompositionText",
      }),
    );
    field.value = "é";
    field.dispatchEvent(
      new CompositionEvent("compositionend", { bubbles: true, data: "é" }),
    );
    field.dispatchEvent(
      new InputEvent("input", {
        bubbles: true,
        inputType: "insertFromComposition",
      }),
    );
  });
  await expect
    .poll(() => text(page, "accessibility"))
    .toContain("Name edits 2 Password edits 0");
  await expect(name).toHaveValue("é");
  // Use the actual browser clipboard path, populated from a disposable DOM field.
  await page.evaluate(() => {
    const source = document.createElement("textarea");
    source.id = "clipboard-source";
    source.value = "Pasted Café";
    document.body.append(source);
    source.focus();
    source.select();
  });
  const command = process.platform === "darwin" ? "Meta" : "Control";
  await expect(page.locator("#clipboard-source")).toBeFocused();
  await page.keyboard.press(`${command}+c`);
  await name.focus();
  await page.keyboard.press(`${command}+a`);
  await page.keyboard.press(`${command}+v`);
  await expect
    .poll(() => text(page, "accessibility"))
    .toContain("Name edits 3 Password edits 0");
  await expect(name).toHaveValue("Pasted Café");
  const secure = page.getByLabel("Password", { exact: true });
  await secure.focus();
  const result = await secure.evaluate((input) => {
    const value = crypto.randomUUID();
    const field = input as HTMLInputElement;
    field.value = value;
    field.dispatchEvent(
      new InputEvent("input", { bubbles: true, inputType: "insertText" }),
    );
    const cleanDOM = !document.documentElement.outerHTML.includes(value);
    const cleanDiagnostics = !JSON.stringify(
      window.__compiledWasm.snapshot(),
    ).includes(value);
    return { cleanDOM, cleanDiagnostics };
  });
  expect(result).toEqual({ cleanDOM: true, cleanDiagnostics: true });
  await expect
    .poll(() => text(page, "accessibility"))
    .toContain("Name edits 3 Password edits 1");
  expect(
    await page.evaluate(
      () =>
        window.__compiledWasm
          .snapshot()
          .frames.accessibility?.accessibilityTree?.find(
            (n) => n.role === "secureField",
          )?.value,
    ),
  ).toBeUndefined();
  await name.focus();
  await expect(secure).toHaveValue("");
  await page
    .getByRole("button", { name: "Activate", exact: true })
    .press("Enter");
  await expect.poll(() => text(page, "accessibility")).toContain("Activated 1");
  await page
    .getByRole("checkbox", { name: "Enabled", exact: true })
    .press("Space");
  await expect(
    page.getByRole("checkbox", { name: "Enabled", exact: true }),
  ).toHaveAttribute("aria-checked", "true");
  await page
    .getByRole("slider", { name: "Gain", exact: true })
    .press("ArrowUp");
  await expect(
    page.getByRole("slider", { name: "Gain", exact: true }),
  ).toHaveAttribute("aria-valuenow", "3");
  await page
    .getByRole("button", { name: "Unavailable", exact: true })
    .press("Enter");
  await expect.poll(() => text(page, "accessibility")).toContain("Activated 1");
  await page.evaluate(() => window.__compiledWasm.switchScene("beta"));
  await page.evaluate(() => window.__compiledWasm.switchScene("accessibility"));
  await expect
    .poll(() => text(page, "accessibility"))
    .toContain("Name edits 3 Password edits 1");
  await page.evaluate(() => window.__compiledWasm.dispose());
});

test("canvas: nested scroll and retained scene state use compiled Swift", async ({
  page,
}) => {
  await start(page, "scrolling");
  await expect.poll(() => text(page, "scrolling")).toContain("Nested row 0");
  const regions = await page.evaluate(
    () =>
      window.__compiledWasm.snapshot().frames.scrolling?.scrollRegions ?? [],
  );
  expect(regions.length).toBeGreaterThanOrEqual(2);
  await page
    .getByRole("button", { name: "Choose row 0", exact: true })
    .press("Enter");
  await expect.poll(() => text(page, "scrolling")).toContain("Selected row 0");
  await page.evaluate(() => window.__compiledWasm.switchScene("beta"));
  await page.evaluate(() => window.__compiledWasm.switchScene("scrolling"));
  await expect.poll(() => text(page, "scrolling")).toContain("Selected row 0");
  await page.evaluate(() => window.__compiledWasm.dispose());
});

test("compiled producer cancels a real drag without completion and accepts the next drag", async ({
  page,
}) => {
  await start(page, "controls");
  await expect(
    page.getByRole("spinbutton", { name: "Quantity", exact: true }),
  ).toBeAttached();
  // The first frame can reveal editor controls and resize the Canvas.
  // Wait until Swift has presented the current grid before measuring a drag.
  await page.waitForFunction(() => {
    const { frames, geometry, geometryTimings } =
      window.__compiledWasm.snapshot();
    const grid = geometry[0];
    const latest = geometryTimings.at(-1);
    // The editor slot changes layout before ResizeObserver sends the next
    // request. Match the live terminal box as well as the last painted frame.
    const box = document
      .querySelector(".webhost-scene__terminal")
      ?.getBoundingClientRect();
    return (
      grid &&
      box &&
      Math.abs(box.top - grid.content.top) < 1 &&
      Math.abs(box.height - grid.content.height) < 1 &&
      !grid.projected &&
      latest?.painted !== undefined &&
      latest.revision === grid.revision &&
      frames.controls?.geometryRevision === grid.revision
    );
  });
  const point = await page.evaluate(() => {
    const frame = window.__compiledWasm.snapshot().frames.controls!;
    const row = frame.rows.findIndex((row) =>
      row
        .map((cell) => cell[1])
        .join("")
        .includes("Drag target"),
    );
    const col = frame.rows[row]!.map((cell) => cell[1])
      .join("")
      .indexOf("Drag target");
    const geometry = window.__compiledWasm.snapshot().geometry[0]!;
    return {
      x: geometry.content.left + (col + 3) * geometry.cellWidth,
      y: geometry.content.top + (row + 1.5) * geometry.cellHeight,
    };
  });
  await page.mouse.move(point.x, point.y);
  await page.mouse.down();
  await page.mouse.move(point.x + 30, point.y);
  await page.evaluate(() => window.dispatchEvent(new Event("blur")));
  await page.mouse.up();
  await expect.poll(() => text(page, "controls")).toContain("Drags 0");
  expect(
    await page.evaluate(() =>
      window.__compiledWasm
        .snapshot()
        .sentInputs.some((line) => line.includes(":cancelled:")),
    ),
  ).toBe(true);
  await page.mouse.move(point.x, point.y);
  await page.mouse.down();
  await page.mouse.move(point.x + 30, point.y);
  await page.mouse.up();
  await expect.poll(() => text(page, "controls")).toContain("Drags 1");
  await page.evaluate(() => window.__compiledWasm.dispose());
});

test("native sequential text input survives asynchronous Swift acknowledgements", async ({
  page,
}) => {
  await start(page, "accessibility");
  const field = page.getByRole("textbox", { name: "Name", exact: true });
  await expect(field).toBeAttached();
  const value = "Café Ångström abcdefghijklmnopqrstuvwxyz";
  await field.pressSequentially(value);
  await expect(field).toHaveValue(value);
  // Swift acknowledges one edit at a time. The bridge's 10-second watchdog
  // covers each edit, while this assertion waits for the entire sequence.
  await expect
    .poll(
      () =>
        page.evaluate(
          () =>
            window.__compiledWasm
              .snapshot()
              .frames.accessibility?.accessibilityTree?.find(
                (node) => node.label === "Name",
              )?.value,
        ),
      { timeout: 30_000 },
    )
    .toEqual({ type: "text", value });
  await field.press("Shift+Tab");
  await page.keyboard.press("ArrowRight");
  await expect(
    page.getByRole("slider", { name: "Gain", exact: true }),
  ).toHaveAttribute("aria-valuenow", "3");
  await page.evaluate(() => window.__compiledWasm.dispose());
});
