import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  constants,
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const names = ["web", "build"];
const filename = (name: string, number: number) =>
  `swifttui-${name}-1.0.0-dev.${number}.tgz`;
const hash = (file: string) =>
  createHash("sha256").update(readFileSync(file)).digest("hex");
const json = (file: string) => JSON.parse(readFileSync(file, "utf8"));
const save = (file: string, value: unknown) =>
  writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);

// A checkout resets mtimes. Hash the sources and shipped assets so a clean
// clone can check the receipt without a Git history or compiled dist tree.
function sources(root: string) {
  const paths = ["package.json", "bun.lock"];
  for (const name of names) {
    const dir = `packages/${name}`;
    for (const pattern of [
      "*.ts",
      "*.json",
      "*.css",
      "*.html",
      "README.md",
      "LICENSE",
      "src/**/*",
    ]) {
      const files = new Bun.Glob(pattern);
      for (const file of files.scanSync({
        cwd: join(root, dir),
        onlyFiles: true,
      })) {
        if (file.endsWith(".test.ts")) continue;
        // packages/build ignores the declarations tsc emits next to sources.
        if (name === "build" && file.endsWith(".d.ts")) continue;
        paths.push(`${dir}/${file}`);
      }
    }
  }
  const digest = createHash("sha256");
  for (const file of paths.sort())
    digest
      .update(file)
      .update("\0")
      .update(hash(join(root, file)));
  return digest.digest("hex");
}

export function check(root: string) {
  const dir = join(root, "dev-packages");
  const receipt = json(join(dir, "current.json"));
  if (receipt.sources !== sources(root))
    throw new Error(
      "Package sources changed. Run bun run pack:dev with a new number.",
    );
  for (const name of names) {
    const file = filename(name, receipt.number);
    if (hash(join(dir, file)) !== receipt.archives[file])
      throw new Error(`Modified development archive: ${file}`);
  }
}

// Pack only the declared distribution files in isolated copies. No registry
// access, workspace rewriting, or changes to the release manifests.
export function pack(root: string, number: number) {
  const dir = join(root, "dev-packages");
  const current = join(dir, "current.json");
  if (
    !Number.isSafeInteger(number) ||
    number < 1 ||
    (existsSync(current) && number <= json(current).number) ||
    names.some((name) => existsSync(join(dir, filename(name, number))))
  )
    throw new Error("Choose a new number higher than the last build.");
  const tmp = mkdtempSync(join(tmpdir(), "swifttui-pack-"));
  try {
    const archives: Record<string, string> = {};
    for (const name of names) {
      const src = join(root, "packages", name);
      const cwd = join(tmp, name);
      mkdirSync(cwd);
      const pkg = json(join(src, "package.json"));
      pkg.version = `1.0.0-dev.${number}`;
      pkg.private = true;
      delete pkg.publishConfig;
      if (name === "build") {
        // The consumer supplies the matching runtime, whether both archives
        // come from a checkout or from an immutable commit URL.
        delete pkg.dependencies["@swifttui/web"];
        pkg.peerDependencies = {
          ...pkg.peerDependencies,
          "@swifttui/web": pkg.version,
        };
      }
      save(join(cwd, "package.json"), pkg);
      for (const file of [...pkg.files, "README.md", "LICENSE"])
        cpSync(join(src, file), join(cwd, file), { recursive: true });
      execFileSync(
        "bun",
        ["pm", "pack", "--ignore-scripts", "--destination", tmp],
        { cwd },
      );
      const file = filename(name, number);
      archives[file] = hash(join(tmp, file));
    }
    mkdirSync(dir, { recursive: true });
    for (const file of Object.keys(archives))
      copyFileSync(join(tmp, file), join(dir, file), constants.COPYFILE_EXCL);
    save(current, { number, sources: sources(root), archives });
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  const root = join(import.meta.dir, "..");
  const arg = process.argv[2];
  if (arg !== "--check") {
    execFileSync("bun", ["run", "build:packages"], {
      cwd: root,
      stdio: "inherit",
    });
    pack(root, Number(arg));
  }
  check(root);
}
