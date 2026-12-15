#!/usr/bin/env node

import { resolve } from "node:path";
import {
  buildAppWasm,
  buildBrowserBundle,
  buildSwiftTUIWebApp,
  generateSceneManifest,
} from "./index.ts";

import {
  assertAppExecutable,
  parseFlags,
  parseWasmBuildConfiguration,
} from "./src/build/cliOptions.ts";

void runCli(process.argv.slice(2));

async function runCli(argv: string[]): Promise<void> {
  const command = argv[0] ?? "build";
  const flags = parseFlags(argv.slice(1));
  const packagePath = resolve(flags["package-path"] ?? "../../");
  const distPath = resolve(flags["dist"] ?? "./dist");
  const appExecutable =
    flags.app ?? flags.product ?? flags["app-product"] ?? "";
  const configuration = parseWasmBuildConfiguration(
    flags.configuration ?? "release",
  );

  switch (command) {
    case "build:web":
      await buildBrowserBundle({ outputDirectory: distPath });
      return;
    case "build:manifest":
      assertAppExecutable(appExecutable);
      await generateSceneManifest({
        packagePath,
        outputPath: resolve(distPath, "scene-manifest.json"),
        appExecutable,
      });
      return;
    case "build:wasm":
      assertAppExecutable(appExecutable);
      await buildAppWasm({
        configuration,
        packagePath,
        outputDirectory: distPath,
        product: appExecutable,
      });
      return;
    case "build":
      assertAppExecutable(appExecutable);
      await buildSwiftTUIWebApp({
        configuration,
        packagePath,
        outputDirectory: distPath,
        product: appExecutable,
      });
      return;
    default:
      throw new Error(`unknown command: ${command}`);
  }
}
