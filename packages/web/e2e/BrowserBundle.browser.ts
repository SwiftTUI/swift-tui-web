import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { buildBrowserBundle } from "../../build/index.ts";
import type {} from "../src/browser.ts";

let directory: string;
test.beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), "swifttui-browser-"));
  await buildBrowserBundle({
    outputDirectory: directory,
  });
});
test.afterAll(async () => {
  await rm(directory, { recursive: true, force: true });
});

test("published browser bundle mounts a Canvas surface", async ({ page }) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.routeWebSocket("**/ws/scene/*", () => {});
  await page.route("http://bundle.test/**", async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === "/scene-manifest.json") {
      await route.fulfill({
        json: {
          defaultSceneId: "main",
          scenes: [{ id: "main", isDefault: true }],
        },
      });
      return;
    }
    const contentType = path.endsWith(".js")
      ? "application/javascript"
      : path.endsWith(".css")
        ? "text/css"
        : "text/html";
    try {
      await route.fulfill({
        body: await readFile(
          join(directory, path === "/" ? "index.html" : path.slice(1)),
        ),
        contentType,
      });
    } catch {
      await route.fulfill({ status: 404 });
    }
  });
  await page.goto("http://bundle.test/?token=test-token");
  await page.waitForFunction(() => !!window.__WEBTUI_APP__);
  await expect(page.locator("canvas.webhost-scene__surface")).toHaveCount(1);
  expect(errors).toEqual([]);
});
