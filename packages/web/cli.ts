#!/usr/bin/env bun

import { join, resolve } from "node:path";
import {
  buildAppWasm,
  buildBrowserBundle,
  buildSwiftTUIWebApp,
  generateSceneManifest,
} from "../build/index.ts";

import {
  assertAppExecutable,
  parseFlags,
  parseWasmBuildConfiguration,
} from "../build/src/build/cliOptions.ts";

void runCli(process.argv.slice(2));

async function runCli(argv: string[]): Promise<void> {
  const command = argv[0] ?? "build";
  const flags = parseFlags(argv.slice(1));
  const packagePath = resolve(flags["package-path"] ?? "../../");
  const distPath = resolve(flags["dist"] ?? "./dist");
  const appExecutable =
    flags.app ?? flags.product ?? flags["app-product"] ?? "";
  const wasmConfiguration = parseWasmBuildConfiguration(
    flags.configuration ?? "release",
  );

  switch (command) {
    case "build:manifest":
      assertAppExecutable(appExecutable);
      await generateSceneManifest({
        packagePath,
        outputPath: join(distPath, "scene-manifest.json"),
        appExecutable,
      });
      return;
    case "build:wasm":
      assertAppExecutable(appExecutable);
      await buildAppWasm({
        configuration: wasmConfiguration,
        packagePath,
        outputDirectory: distPath,
        product: appExecutable,
      });
      return;
    case "build:web":
      await buildBrowserBundle({
        outputDirectory: distPath,
      });
      return;
    case "build":
      assertAppExecutable(appExecutable);
      await buildSwiftTUIWebApp({
        configuration: wasmConfiguration,
        packagePath,
        outputDirectory: distPath,
        product: appExecutable,
      });
      await buildBrowserBundle({
        outputDirectory: distPath,
      });
      return;
    case "dev":
      await bunServe(packagePath, distPath);
      return;
    default:
      throw new Error(`unknown command: ${command}`);
  }
}

async function bunServe(packagePath: string, distPath: string): Promise<void> {
  const server = Bun.serve({
    port: Number(process.env.PORT ?? "3000"),
    development: {
      hmr: true,
      console: true,
    },
    fetch(request) {
      const url = new URL(request.url);
      if (url.pathname === "/") {
        return new Response(Bun.file(join(distPath, "index.html")));
      }
      if (url.pathname === "/scene-manifest.json") {
        return new Response(Bun.file(join(distPath, "scene-manifest.json")));
      }
      if (url.pathname.startsWith("/assets/")) {
        return new Response(Bun.file(join(distPath, url.pathname.slice(1))));
      }
      if (url.pathname.startsWith("/src/")) {
        return new Response(Bun.file(join(packagePath, url.pathname.slice(1))));
      }
      return new Response("not found", { status: 404 });
    },
  });

  console.log(`WebHost dev server running at ${server.url.href}`);
  await new Promise<void>(() => {});
}
