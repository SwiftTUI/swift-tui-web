import { createHash } from "node:crypto";
import { expect, type Page, test } from "@playwright/test";
import type { StartWasmSceneWorkerMessage } from "../dist/wasi-worker.js";
import type {} from "./compiled-wasm.fixture.ts";

// Finite correctness in normal browser CI. Performance samples and their
// responsiveness bounds belong to the opt-in JSPI qualification.
function observeWorkers(page: Page) {
  const events = { started: 0, closed: 0, errors: [] as string[] };
  page.on("pageerror", (error) => events.errors.push(error.message));
  page.on("worker", (worker) => {
    events.started++;
    worker.on("close", () => events.closed++);
  });
  return events;
}

async function dispose(
  page: Page,
  events: ReturnType<typeof observeWorkers>,
  expected: number,
) {
  await page.getByRole("button", { name: "Dispose app", exact: true }).click();
  await expect(page.locator("#wasm-mount")).toBeEmpty();
  await expect.poll(() => events.closed).toBe(expected);
  expect(events).toEqual({ started: expected, closed: expected, errors: [] });
  expect(
    await page.evaluate(() => window.__compiledWasm.snapshot().jspiStarts),
  ).toBe(0);
}

type Counter = "Alpha" | "Beta" | "Deep";

async function expectCount(page: Page, name: Counter, count: number) {
  const label = `${name} count ${count}`;
  const id = name.toLowerCase();
  const scene = page.locator(`.webhost-scene[data-scene-id="${id}"]:visible`);
  await expect(scene.locator("canvas.webhost-scene__surface")).toBeVisible();
  await expect(scene.locator(`[aria-label="${label}"]`)).toHaveCount(1, {
    // A cold start includes loading and compiling the real WASI module.
    timeout: count === 0 ? 30_000 : undefined,
  });
  await expect
    .poll(() =>
      page.evaluate((id) => window.__compiledWasm.paintedText(id), id),
    )
    .toContain(label);
}

async function increment(page: Page, name: Counter, count: number) {
  await page
    .getByRole("button", { name: `Increment ${name}`, exact: true })
    .press("Enter");
  await expectCount(page, name, count);
}

// Before the first switch all geometry observations belong to Deep. Require
// the actual producer response for the latest grid, including its paint.
async function deepGrid(page: Page, since = 0) {
  const sample = await page.waitForFunction((since) => {
    const { geometry, geometryTimings, frames } =
      window.__compiledWasm.snapshot();
    const grid = geometry[0];
    const latest = geometryTimings.at(-1);
    if (
      !grid ||
      grid.projected ||
      grid.revision <= since ||
      grid.sourceRevision !== grid.revision ||
      latest?.revision !== grid.revision ||
      latest.painted === undefined ||
      frames.deep?.geometryRevision !== grid.revision ||
      frames.deep.width !== grid.columns ||
      frames.deep.height !== grid.rows
    )
      return null;
    return { columns: grid.columns, rows: grid.rows, revision: grid.revision };
  }, since);
  const grid = await sample.jsonValue();
  await sample.dispose();
  if (!grid) throw new Error("No acknowledged Deep grid");
  return grid;
}

test("Deep worker paints and updates 96 wrappers through resize, switches and resume", async ({
  page,
}) => {
  const workers = observeWorkers(page);
  await page.goto("/compiled-wasm.html");
  await page.waitForFunction(() => !!window.__compiledWasm);
  const deep = page.locator('#stress [data-scene="deep"]');
  const animation = page.locator('#stress [data-scene="animation"]');
  await expect(deep).toBeHidden();
  await expect(animation).toBeHidden();
  // Observe the shared flags without altering the start message or the app.
  const pauses = await page.evaluateHandle(() => {
    const flags = new Map<string, Int32Array>();
    Worker.prototype.postMessage = new Proxy(Worker.prototype.postMessage, {
      apply(post, worker, args) {
        const message = args[0] as StartWasmSceneWorkerMessage;
        if (message.type === "start" && message.pauseCell)
          flags.set(
            message.environment.SWIFTTUI_SCENE,
            new Int32Array(message.pauseCell),
          );
        return Reflect.apply(post, worker, args);
      },
    });
    return () =>
      Object.fromEntries(
        Array.from(flags, ([id, flag]) => [id, Atomics.load(flag, 0)]),
      );
  });

  await page.getByText("Stress tests", { exact: true }).click();
  await expect(deep).toHaveText("Deep (96 wrappers)");
  await expect(animation).toBeVisible();
  expect(workers.started).toBe(0);
  await deep.click();
  await expectCount(page, "Deep", 0);
  // Count the authored modifiers on the actual button after decoding. The
  // counter alone would still work if Deep were accidentally made shallow.
  const wrappers = await page.evaluate(() => {
    const tree =
      window.__compiledWasm.snapshot().frames.deep?.accessibilityTree;
    const button = tree?.find((node) => node.label === "Increment Deep");
    return button?.id.match(/PaddingModifier/g)?.length;
  });
  expect(wrappers).toBe(96);
  await expect(
    page.getByRole("combobox", { name: "Scene", exact: true }),
  ).toHaveCount(0);
  const before = await deepGrid(page);
  await increment(page, "Deep", 1);
  await page.evaluate(() => window.__compiledWasm.resizeMount(820, 340));
  const after = await deepGrid(page, before.revision);
  expect(after.columns).toBeGreaterThan(before.columns);
  expect(after.rows).toBeGreaterThan(before.rows);
  await expectCount(page, "Deep", 1);
  await increment(page, "Deep", 2);

  const alpha = page.getByRole("button", { name: "Alpha scene", exact: true });
  await alpha.click();
  await expectCount(page, "Alpha", 0);
  expect(await pauses.evaluate((read) => read())).toEqual({
    deep: 1,
    alpha: 0,
  });
  await increment(page, "Alpha", 1);
  await deep.click();
  await expectCount(page, "Deep", 2);
  expect(await pauses.evaluate((read) => read())).toEqual({
    deep: 0,
    alpha: 1,
  });
  await page.evaluate(() => window.__compiledWasm.suspend(true));
  expect(await pauses.evaluate((read) => read())).toEqual({
    deep: 1,
    alpha: 1,
  });
  await page.evaluate(() => window.__compiledWasm.suspend(false));
  expect(await pauses.evaluate((read) => read())).toEqual({
    deep: 0,
    alpha: 1,
  });
  await pauses.dispose();
  await increment(page, "Deep", 3);
  await alpha.click();
  await expectCount(page, "Alpha", 1);
  await increment(page, "Alpha", 2);
  const state = await page.evaluate(() => window.__compiledWasm.snapshot());
  expect(state.createdScenes).toEqual(["deep", "alpha"]);
  expect(state.errors).toEqual([]);
  expect(state.failures).toEqual([]);
  await dispose(page, workers, 2);
});

test("the direct Deep link keeps a 320px app usable without horizontal scrolling", async ({
  page,
}) => {
  const workers = observeWorkers(page);
  await page.setViewportSize({ width: 320, height: 950 });
  await page.goto("/compiled-wasm.html?scene=deep");
  await expectCount(page, "Deep", 0);
  await expect(
    page.locator('#stress[open] [data-scene="deep"]'),
  ).toHaveAttribute("aria-pressed", "true");
  // At large text sizes losing even one column can hide a control label.
  await expect(page.locator("#wasm-mount")).toHaveCSS("width", "320px");
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(
    320,
  );
  await increment(page, "Deep", 1);
  await dispose(page, workers, 1);
});

test("a trapped worker stays stopped until retry and leaves the other counter usable", async ({
  page,
}) => {
  const workers = observeWorkers(page);
  await page.goto("/compiled-wasm.html?scene=alpha");
  await expectCount(page, "Alpha", 0);
  await increment(page, "Alpha", 1);

  // Substitute only Beta's first response. This WASI command calls fd_write
  // on descriptor 2 with "Fatal error: Beta stopped\n" before unreachable.
  const trap = Buffer.from(
    "AGFzbQEAAAABDAJgBH9/f38Bf2AAAAIjARZ3YXNpX3NuYXBzaG90X3ByZXZpZXcxCGZkX3dyaXRlAAADAgEBBQMBAAEHEwIGbWVtb3J5AgAGX3N0YXJ0AAEKEAEOAEECQQBBAUEkEAAaAAsLKAEAQQALIggAAAAaAAAARmF0YWwgZXJyb3I6IEJldGEgc3RvcHBlZAo=",
    "base64",
  );
  const gate = Promise.withResolvers<void>();
  await page.route(
    "**/app.wasm",
    async (route) => {
      await gate.promise;
      await route.fulfill({ contentType: "application/wasm", body: trap });
    },
    { times: 1 },
  );
  const beta = page.getByRole("button", { name: "Beta scene", exact: true });
  const alpha = page.getByRole("button", { name: "Alpha scene", exact: true });
  const retry = page.getByRole("button", { name: "Retry scene", exact: true });
  const diagnostic = page.locator(".webhost-scene__diagnostic:visible");
  // Queue input while Beta is loading. Its replacement must still start at 0.
  const before = await page.evaluate(
    () => window.__compiledWasm.snapshot().sentInputs.length,
  );
  try {
    await beta.click();
    const terminal = page.locator(
      '[data-scene-id="beta"] .webhost-scene__terminal',
    );
    await terminal.press("Tab");
    await terminal.press("Enter");
  } finally {
    gate.resolve();
  }
  await expect(retry).toBeVisible();
  await expect.poll(() => workers.closed).toBe(1);
  const state = await page.evaluate(() => window.__compiledWasm.snapshot());
  expect(state.frames.beta).toBeUndefined();
  expect(
    state.sentInputs
      .slice(before)
      .filter((input) => input.startsWith("\u001ekey:")),
  ).toEqual(["\u001ekey:tab:0\n", "\u001ekey:return:0\n"]);
  expect(state.failures).toHaveLength(1);
  const failure = state.failures[0];
  expect(failure).toMatchObject({
    sceneId: "beta",
    executionMode: "worker",
    phase: "run",
    name: "RuntimeError",
    capabilities: {
      engine: state.capabilities.engine,
      supportsJSPI: state.capabilities.supportsJSPI,
    },
    stackProfile: {
      lean: state.capabilities.stackLeanRecommended,
      leanRetainedReuse: state.capabilities.stackLeanRecommended,
    },
    wasm: {
      file: "app.wasm",
      byteLength: trap.length,
      sha256: createHash("sha256").update(trap).digest("hex"),
    },
  });
  expect(failure.message.length).toBeLessThanOrEqual(512);
  expect(failure.stack?.length ?? 0).toBeLessThanOrEqual(16_384);
  await expect(diagnostic).toContainText(failure.message);
  await expect(diagnostic).not.toContainText(
    /wasm-function|sha256|stackProfile|Fatal error/,
  );
  expect(JSON.stringify(failure)).not.toContain("Fatal error");
  const output = page.locator(".webhost-scene--failed details pre");
  const disclosure = page.getByText("Application output", { exact: true });
  await expect(disclosure).toBeVisible();
  await expect(output).toBeHidden();
  await disclosure.click();
  await expect(output).toBeVisible();
  await expect(output).toHaveText("Fatal error: Beta stopped");
  await alpha.click();
  await expect(retry).toBeHidden();
  await expect(disclosure).toHaveCount(0);
  await expectCount(page, "Alpha", 1);
  await increment(page, "Alpha", 2);
  await beta.click();
  await expect(retry).toBeVisible();
  await expect(output).toBeHidden();
  await disclosure.click();
  await expect(output).toHaveText("Fatal error: Beta stopped");
  expect(workers.started).toBe(2);
  await retry.click();
  await expectCount(page, "Beta", 0);
  await expect(retry).toBeHidden();
  await expect(disclosure).toHaveCount(0);
  await expect(page.getByText("Fatal error: Beta stopped")).toHaveCount(0);
  await increment(page, "Beta", 1);
  await alpha.click();
  await expectCount(page, "Alpha", 2);
  const recovered = await page.evaluate(() => window.__compiledWasm.snapshot());
  expect(recovered.createdScenes).toEqual(["alpha", "beta", "beta"]);
  expect(recovered.failures).toEqual(state.failures);
  expect(state.errors).toHaveLength(2);
  expect(recovered.errors).toEqual(state.errors);
  await dispose(page, workers, 3);
});

test.afterEach(async ({ page }, info) => {
  if (info.status === info.expectedStatus) return;
  const details = await page
    .evaluate(() => {
      const {
        failures,
        errors,
        geometry,
        frameCounts,
        createdScenes,
        selectedSceneId,
      } = window.__compiledWasm.snapshot();
      return {
        failures,
        errors,
        geometry,
        frameCounts,
        createdScenes,
        selectedSceneId,
      };
    })
    .catch(() => undefined);
  if (details)
    await info.attach("compiled-worker-diagnostics", {
      body: JSON.stringify(details, null, 2),
      contentType: "application/json",
    });
});
