import { mkdir, readdir, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { runCommand } from "./runCommand.ts";

export interface BuildBrowserBundleOptions {
  outputDirectory: string;
}

/** Bundles the Canvas page for the browser companion. Requires Bun on PATH. */
export async function buildBrowserBundle(
  options: BuildBrowserBundleOptions,
): Promise<void> {
  const outputDirectory = resolve(options.outputDirectory);
  const entrypoint = fileURLToPath(
    import.meta.resolve("@swifttui/web/browser.html"),
  );
  await mkdir(outputDirectory, { recursive: true });
  // Remove previously generated entry points. Keep
  // the separately packaged scene manifest and WASM artifacts in this directory.
  for (const entry of await readdir(outputDirectory, { withFileTypes: true })) {
    const { name } = entry;
    // An upgrade can reuse a page directory with previously bundled fonts.
    // Leave sibling app assets alone and never descend into a linked directory.
    if (name === "assets" && entry.isDirectory()) {
      await rm(join(outputDirectory, name, "swifttui-fonts"), {
        recursive: true,
        force: true,
      });
    }
    if (/^(?:index|browser)(?:[-.].*)?\.(?:js|css|html)$/.test(name)) {
      await rm(join(outputDirectory, name));
    }
  }
  await runCommand([
    "bun",
    "build",
    entrypoint,
    "--outdir",
    outputDirectory,
    "--entry-naming",
    "index.[ext]",
    "--minify-syntax",
  ]);
}
