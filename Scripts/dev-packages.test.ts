import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { check, pack } from "./dev-packages";

function expectRuntimePeer(archive: string, version: string) {
  const manifest = JSON.parse(
    execFileSync("tar", ["-xOzf", archive, "package/package.json"], {
      encoding: "utf8",
    }),
  );
  expect(manifest.version).toBe(version);
  expect(manifest.dependencies?.["@swifttui/web"]).toBeUndefined();
  expect(manifest.peerDependencies["@swifttui/web"]).toBe(version);
}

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
    expectRuntimePeer(
      join(root, "dev-packages/swifttui-build-1.0.0-dev.2.tgz"),
      "1.0.0-dev.2",
    );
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

test("a fresh consumer resolves the current local development archives to one runtime", () => {
  const root = join(import.meta.dir, "..");
  const archives = join(root, "dev-packages");
  const receipt = JSON.parse(
    readFileSync(join(archives, "current.json"), "utf8"),
  );
  const version = `1.0.0-dev.${receipt.number}`;
  const dependencies = {
    "@swifttui/web": join(archives, `swifttui-web-${version}.tgz`),
    "@swifttui/build": join(archives, `swifttui-build-${version}.tgz`),
  };
  expectRuntimePeer(dependencies["@swifttui/build"], version);

  // Use the workspace's installed WASI shim so the external consumer needs
  // neither a registry nor a warm package cache.
  const shim = "@bjorn3/browser_wasi_shim";
  const shimEntry = Bun.resolveSync(shim, join(root, "packages/web"));
  const cwd = mkdtempSync(join(tmpdir(), "swift-tui-consumer-"));
  try {
    const manifest = join(cwd, "package.json");
    writeFileSync(
      manifest,
      JSON.stringify({
        name: "external-consumer",
        private: true,
        dependencies,
        overrides: {
          ...dependencies,
          [shim]: `file:${join(shimEntry, "../..")}`,
        },
      }),
    );
    execFileSync(
      "bun",
      ["install", "--ignore-scripts", "--registry=http://127.0.0.1:1/"],
      {
        cwd,
        env: { ...process.env, BUN_INSTALL_CACHE_DIR: join(cwd, "cache") },
      },
    );
    const consumer = createRequire(manifest);
    const build = createRequire(
      consumer.resolve("@swifttui/build/package.json"),
    );
    const runtime = "@swifttui/web/package.json";
    expect(build.resolve(runtime)).toBe(consumer.resolve(runtime));
    expect(build(runtime).version).toBe(version);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});
