import { join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  browserFixtureCSP,
  browserJourneyPort,
} from "./journey-environment.ts";

const e2eDirectory = import.meta.dir;
const repositoryRoot = fileURLToPath(new URL("../../../", import.meta.url));
const outputDirectory = join(repositoryRoot, ".build/browser-journey/site");
const wasmDirectory = join(repositoryRoot, ".build/browser-journey/wasm");
for (const asset of ["assets/app.wasm", "scene-manifest.json"]) {
  if (!(await Bun.file(join(wasmDirectory, asset)).exists())) {
    throw new Error(
      `Missing compiled WASM fixture (${asset}). Run bun run build:browser-fixture first.`,
    );
  }
}

for (const [entry, output] of [
  ["compiled-wasm.fixture.ts", "compiled-wasm.js"],
  ["preview-readiness.fixture.ts", "preview-readiness.js"],
  ["canvas-damage.fixture.ts", "canvas-damage.js"],
  ["paint-batching.fixture.ts", "paint-batching.js"],
  ["canvas-geometry.fixture.ts", "canvas-geometry.js"],
  ["geometry-corpus.fixture.ts", "geometry-corpus.js"],
  ["accessibility-actions.fixture.ts", "accessibility-actions.js"],
  ["accessibility-preferences.fixture.ts", "accessibility-preferences.js"],
  ["compiled-wasm-worker.ts", "compiled-wasm-worker.js"],
] as const) {
  const result = await Bun.build({
    entrypoints: [join(e2eDirectory, entry)],
    outdir: outputDirectory,
    target: "browser",
    format: "esm",
    naming: output,
    sourcemap: "external",
  });
  if (!result.success)
    throw new AggregateError(result.logs, `Could not build ${entry}`);
}

const assets: Record<string, string> = {
  "/": join(e2eDirectory, "fixture.html"),
  "/index.html": join(e2eDirectory, "fixture.html"),
  "/style.css": join(repositoryRoot, "packages/web/style.css"),
  "/preview-readiness.js": join(outputDirectory, "preview-readiness.js"),
  "/canvas-damage.js": join(outputDirectory, "canvas-damage.js"),
  "/paint-batching.js": join(outputDirectory, "paint-batching.js"),
  "/canvas-geometry.js": join(outputDirectory, "canvas-geometry.js"),
  "/geometry-corpus.js": join(outputDirectory, "geometry-corpus.js"),
  "/accessibility-actions.js": join(
    outputDirectory,
    "accessibility-actions.js",
  ),
  "/accessibility-preferences.js": join(
    outputDirectory,
    "accessibility-preferences.js",
  ),
  "/compiled-wasm.html": join(e2eDirectory, "compiled-wasm.html"),
  "/compiled-wasm.js": join(outputDirectory, "compiled-wasm.js"),
  "/compiled-wasm.js.map": join(outputDirectory, "compiled-wasm.js.map"),
  "/compiled-wasm-worker.js": join(outputDirectory, "compiled-wasm-worker.js"),
  "/compiled-wasm-worker.js.map": join(
    outputDirectory,
    "compiled-wasm-worker.js.map",
  ),
  "/app.wasm": join(wasmDirectory, "assets/app.wasm"),
  "/scene-manifest.json": join(wasmDirectory, "scene-manifest.json"),
};

const responseHeaders = {
  "Cross-Origin-Embedder-Policy": "require-corp",
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cross-Origin-Resource-Policy": "same-origin",
};

const server = Bun.serve({
  hostname: "127.0.0.1",
  port: browserJourneyPort,
  fetch(request): Response {
    const url = new URL(request.url);
    const path = url.pathname;
    const headers: Record<string, string> = url.searchParams.has("no-isolation")
      ? {}
      : { ...responseHeaders };
    if (url.searchParams.has("csp"))
      headers["Content-Security-Policy"] = browserFixtureCSP;
    if (path === "/health") {
      return new Response("ok", { headers });
    }
    if (path === "/favicon.ico") {
      return new Response(null, { status: 204, headers });
    }
    const asset = assets[path];
    if (!asset) return new Response("not found", { status: 404, headers });
    const file = Bun.file(asset);
    return new Response(file, {
      headers: {
        ...headers,
        "Content-Type": file.type,
      },
    });
  },
});

console.log(`SwiftTUI browser journey fixture: ${server.url}`);

// Playwright normally stops its subprocess group. It cannot do so if the
// runner itself is killed. The shell that starts Bun may still be alive.
const owner = process.env.SWIFTTUI_BROWSER_JOURNEY_OWNER;
if (owner) {
  const pid = Number(owner);
  if (!Number.isSafeInteger(pid) || pid < 1)
    throw new Error("Invalid Playwright PID");
  const watchdog = setInterval(() => {
    try {
      process.kill(pid, 0);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") return;
      clearInterval(watchdog);
      void server.stop(true);
    }
  }, 500);
  watchdog.unref();
}
