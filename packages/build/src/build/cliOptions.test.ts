import { expect, test } from "bun:test";
import { parseFlags } from "./cliOptions.ts";

test("both CLIs accept build paths and aliases with separate or inline values", () => {
  expect(
    parseFlags([
      "--",
      "--package-path",
      "App",
      "--dist=out",
      "--app-product=Demo",
      "--configuration",
      "debug",
    ]),
  ).toEqual({
    "package-path": "App",
    dist: "out",
    "app-product": "Demo",
    configuration: "debug",
  });
});

test("unsupported flags fail before a build can touch the output directory", () => {
  expect(() => parseFlags(["--dist", "out", "--unsupported", "value"])).toThrow(
    "unknown flag: --unsupported",
  );
  expect(() => parseFlags(["--unsupported=value"])).toThrow(
    "unknown flag: --unsupported",
  );
});
