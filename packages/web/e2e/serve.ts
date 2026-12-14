import { join } from "node:path";
import { fileURLToPath } from "node:url";
import fontManifest from "../fonts/manifest.json" with { type: "json" };

import {
  browserFixtureCSP,
  browserJourneyPort,
} from "./journey-environment.ts";

const e2eDirectory = import.meta.dir;
const demoMode = process.argv.includes("--demo");
const repositoryRoot = fileURLToPath(new URL("../../../", import.meta.url));
const outputDirectory = join(repositoryRoot, ".build/browser-journey/site");
const wasmDirectory = join(repositoryRoot, ".build/browser-journey/wasm");
const fontPaths = new Set([
  ...fontManifest.faces.map((face) => `/fonts/${face.file}`),
  "/fonts/manifest.json",
]);

for (const asset of ["assets/app.wasm", "scene-manifest.json"]) {
  if (!(await Bun.file(join(wasmDirectory, asset)).exists())) {
    throw new Error(
      `Missing compiled WASM fixture (${asset}). Run bun run build:browser-fixture first.`,
    );
  }
}

for (const [entry, output] of [
  ["dom-demo.ts", "dom-demo.js"],
  ["compiled-wasm.fixture.ts", "compiled-wasm.js"],
  ["dom-surface.fixture.ts", "dom-surface.js"],
  ["dom-typography.fixture.ts", "dom-typography.js"],
  ["dom-geometry.fixture.ts", "dom-geometry.js"],
  ["geometry-corpus.fixture.ts", "geometry-corpus.js"],
  ["dom-fidelity.fixture.ts", "dom-fidelity.js"],
  ["font-qualification.fixture.ts", "font-qualification.js"],
  ["dom-performance.fixture.ts", "dom-performance.js"],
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
    minify: entry === "dom-performance.fixture.ts",
  });
  if (!result.success)
    throw new AggregateError(result.logs, `Could not build ${entry}`);
}

const build = await Bun.build({
  entrypoints: [join(e2eDirectory, "preview-readiness.fixture.ts")],
  outdir: outputDirectory,
  target: "browser",
  format: "esm",
  sourcemap: "external",
  naming: "preview-readiness.js",
});

if (!build.success) {
  for (const log of build.logs) {
    console.error(log);
  }
  throw new Error("Could not build the browser preview-readiness fixture.");
}

const damageBuild = await Bun.build({
  entrypoints: [join(e2eDirectory, "canvas-damage.fixture.ts")],
  outdir: outputDirectory,
  target: "browser",
  format: "esm",
  naming: "canvas-damage.js",
});
if (!damageBuild.success) {
  throw new Error("Could not build the Canvas damage fixture.");
}

const paintBatchingBuild = await Bun.build({
  entrypoints: [join(e2eDirectory, "paint-batching.fixture.ts")],
  outdir: outputDirectory,
  target: "browser",
  format: "esm",
  naming: "paint-batching.js",
});
if (!paintBatchingBuild.success) {
  throw new Error("Could not build the paint-batching fixture.");
}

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
    if (fontPaths.has(path)) {
      return new Response(
        Bun.file(join(repositoryRoot, "packages/web", path.slice(1))),
        { headers },
      );
    }

    if (/^\/assets\/swifttui-fonts\/[a-f0-9]+\/[a-zA-Z0-9_.-]+$/.test(path)) {
      return new Response(Bun.file(join(wasmDirectory, path.slice(1))), {
        headers,
      });
    }

    const wasmAssets: Record<string, string> = {
      "/dom-demo.html": join(e2eDirectory, "dom-demo.html"),
      "/dom-demo.js": join(outputDirectory, "dom-demo.js"),
      "/font-qualification.js": join(outputDirectory, "font-qualification.js"),
      "/dom-performance.js": join(outputDirectory, "dom-performance.js"),
      "/dom-surface.js": join(outputDirectory, "dom-surface.js"),
      "/dom-typography.js": join(outputDirectory, "dom-typography.js"),
      "/dom-geometry.js": join(outputDirectory, "dom-geometry.js"),
      "/geometry-corpus.js": join(outputDirectory, "geometry-corpus.js"),
      "/dom-fidelity.js": join(outputDirectory, "dom-fidelity.js"),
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
      "/compiled-wasm-worker.js": join(
        outputDirectory,
        "compiled-wasm-worker.js",
      ),
      "/compiled-wasm-worker.js.map": join(
        outputDirectory,
        "compiled-wasm-worker.js.map",
      ),
      "/app.wasm": join(wasmDirectory, "assets/app.wasm"),
      "/scene-manifest.json": join(wasmDirectory, "scene-manifest.json"),
    };
    const file = wasmAssets[path]
      ? Bun.file(wasmAssets[path])
      : path === "/" || path === "/index.html"
        ? Bun.file(
            join(e2eDirectory, demoMode ? "dom-demo.html" : "fixture.html"),
          )
        : path === "/preview-readiness.js"
          ? Bun.file(join(outputDirectory, "preview-readiness.js"))
          : path === "/canvas-damage.js"
            ? Bun.file(join(outputDirectory, "canvas-damage.js"))
            : path === "/paint-batching.js"
              ? Bun.file(join(outputDirectory, "paint-batching.js"))
              : path === "/style.css"
                ? Bun.file(join(repositoryRoot, "packages/web/style.css"))
                : undefined;
    if (!file) {
      return new Response("not found", {
        status: 404,
        headers,
      });
    }
    return new Response(file, {
      headers: {
        ...headers,
        "Content-Type": file.type,
      },
    });
  },
});

console.log(
  demoMode
    ? `SwiftTUI DOM demo: ${server.url}`
    : `SwiftTUI browser journey fixture: ${server.url}`,
);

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
