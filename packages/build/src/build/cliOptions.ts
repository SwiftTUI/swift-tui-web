import type { WasmBuildConfiguration } from "./resolveSwiftArtifacts.ts";

export function parseFlags(argv: string[]): Record<string, string> {
  const flags: Record<string, string> = Object.create(null);
  for (let index = 0; index < argv.length; index += 1) {
    const value = argv[index];
    if (!value || value === "--" || !value.startsWith("--")) {
      continue;
    }
    const equalsIndex = value.indexOf("=");
    if (equalsIndex !== -1) {
      flags[value.slice(2, equalsIndex)] = value.slice(equalsIndex + 1);
      continue;
    }
    const name = value.slice(2);
    const next = argv[index + 1];
    if (next && !next.startsWith("--")) {
      flags[name] = next;
      index += 1;
    } else {
      flags[name] = "true";
    }
  }
  const supported = new Set([
    "package-path",
    "dist",
    "app",
    "product",
    "app-product",
    "configuration",
  ]);
  for (const key of Object.keys(flags)) {
    if (!supported.has(key)) throw new Error(`unknown flag: --${key}`);
  }
  return flags;
}

export function parseWasmBuildConfiguration(
  value: string,
): WasmBuildConfiguration {
  switch (value) {
    case "debug":
      return "debug";
    case "release":
      return "release";
    default:
      throw new Error(`unsupported wasm build configuration: ${value}`);
  }
}

export function assertAppExecutable(value: string): asserts value is string {
  if (!value) {
    throw new Error("missing --app or --product flag");
  }
}
