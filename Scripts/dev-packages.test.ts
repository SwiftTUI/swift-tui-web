import { expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { check, pack } from "./dev-packages";

test("a development URL is immutable and its receipt covers sources and both archives", () => {
  const root = mkdtempSync(join(tmpdir(), "swift-tui-pack-"));
  try {
    writeFileSync(join(root, "package.json"), "{}");
    writeFileSync(join(root, "bun.lock"), "");
    for (const name of ["web", "build"]) {
      const dir = join(root, "packages", name);
      mkdirSync(join(dir, "dist"), { recursive: true });
      writeFileSync(
        join(dir, "package.json"),
        JSON.stringify({
          name: `@swifttui/${name}`,
          files: ["dist"],
          dependencies:
            name === "build" ? { "@swifttui/web": "workspace:*" } : {},
        }),
      );
      for (const file of ["LICENSE", "README.md", "index.ts", "dist/index.js"])
        writeFileSync(join(dir, file), "");
    }
    pack(root, 1);
    check(root);
    expect(() => pack(root, 1)).toThrow("new number");
    // Building the tooling package leaves declarations beside the inputs.
    // The receipt must also work in a checkout that has never built them.
    const build = join(root, "packages/build");
    mkdirSync(join(build, "src/build"), { recursive: true });
    writeFileSync(join(build, "index.d.ts"), "export {}");
    writeFileSync(join(build, "src/build/tool.d.ts"), "export {}");
    check(root);
    const source = join(build, "src/build/tool.ts");
    writeFileSync(source, "export {}");
    expect(() => check(root)).toThrow("sources");
    rmSync(source);
    check(root);
    writeFileSync(join(root, "packages/web/index.ts"), "changed");
    expect(() => check(root)).toThrow("sources");
    pack(root, 2);
    check(root);
    for (const name of ["web", "build"]) {
      const archive = join(
        root,
        `dev-packages/swifttui-${name}-1.0.0-dev.2.tgz`,
      );
      const original = readFileSync(archive);
      writeFileSync(archive, "changed");
      expect(() => check(root)).toThrow("archive");
      writeFileSync(archive, original);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
