import { expect, test } from "bun:test";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildBrowserBundle } from "./buildBrowserBundle.ts";

test("rebuilding the Canvas page replaces stale scripts and preserves the scene artifacts", async () => {
  const outputDirectory = await mkdtemp(join(tmpdir(), "swifttui-browser-"));
  async function scripts(): Promise<string> {
    return (
      await Promise.all(
        (
          await readdir(outputDirectory)
        )
          .filter((name) => name.endsWith(".js"))
          .map((name) => readFile(join(outputDirectory, name), "utf8")),
      )
    ).join("\n");
  }
  try {
    await writeFile(join(outputDirectory, "browser-old.js"), "stale");
    const assets = join(outputDirectory, "assets");
    await mkdir(join(assets, "swifttui-fonts", "old-build"), {
      recursive: true,
    });
    await writeFile(
      join(assets, "swifttui-fonts", "old-build", "old.woff2"),
      "stale",
    );
    await writeFile(join(assets, "app.wasm"), "preserve packaged wasm");
    await writeFile(join(outputDirectory, "scene-manifest.json"), "{}");
    await buildBrowserBundle({ outputDirectory });
    const canvas = await scripts();
    expect(canvas).toContain("CanvasSurfacePainter");
    expect(await Bun.file(join(outputDirectory, "index.html")).exists()).toBe(
      true,
    );
    expect(await readdir(outputDirectory)).not.toContain("browser-old.js");
    expect(
      await readFile(join(outputDirectory, "scene-manifest.json"), "utf8"),
    ).toBe("{}");
    expect(await readdir(assets)).toEqual(["app.wasm"]);
    expect(await readFile(join(assets, "app.wasm"), "utf8")).toBe(
      "preserve packaged wasm",
    );
  } finally {
    await rm(outputDirectory, { recursive: true, force: true });
  }
});
