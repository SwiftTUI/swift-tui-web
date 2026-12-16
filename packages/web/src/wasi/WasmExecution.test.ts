import { expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import { createSharedInputQueue } from "./SharedInputQueue.ts";
import {
  effectiveStackProfile,
  executionFailure,
  WasmExecution,
  wasmFile,
} from "./WasmExecution.ts";
import type { WasmSceneWorkerResponse } from "./WasmSceneWorker.ts";

test("a real worker attributes an unreachable instruction to the running WASI command", async () => {
  // (module (memory (export "memory") 1) (func (export "_start") unreachable))
  const bytes = Buffer.from(
    "AGFzbQEAAAABBAFgAAADAgEABQMBAAEHEwIGbWVtb3J5AgAGX3N0YXJ0AAAKBQEDAAAL",
    "base64",
  );
  const module = new URL("./WasmSceneWorker.ts", import.meta.url);
  const script = `import { startWasmSceneWorker } from ${JSON.stringify(module.href)}; startWasmSceneWorker();`;
  const url = URL.createObjectURL(
    new Blob([script], { type: "text/javascript" }),
  );
  const worker = new Worker(url, { type: "module" });
  const result = Promise.withResolvers<WasmSceneWorkerResponse>();
  const timeout = setTimeout(
    () => result.reject(new Error("Worker timeout")),
    4000,
  );
  try {
    worker.onmessage = (event) => result.resolve(event.data);
    worker.onerror = (event) => result.reject(new Error(event.message));
    worker.postMessage({
      type: "start",
      wasmURL: `data:application/wasm;base64,${bytes.toString("base64")}`,
      environment: {},
      inputQueue: createSharedInputQueue(),
      identifyModule: true,
    });
    const failure = await result.promise;
    expect(failure).toMatchObject({
      type: "error",
      name: "RuntimeError",
      phase: "run",
      byteLength: bytes.byteLength,
      sha256: createHash("sha256").update(bytes).digest("hex"),
    });
  } finally {
    clearTimeout(timeout);
    worker.terminate();
    URL.revokeObjectURL(url);
  }
});

test("failure metadata preserves WASM symbols but excludes URLs and unrelated values", () => {
  const url = new URL(
    "https://tester:password@example.test/private/build.17.wasm?token=secret#fragment",
  );
  const frame = "wasm://wasm/78b31a:wasm-function[281]:0x9ae";
  const failure = executionFailure(
    {
      name: "RangeError",
      message: `Exceeded the stack at ${url}`,
      stack: [
        `at ${frame}`,
        `app@${url}`,
        "worker@./run.js?token=secret",
        "   at //tester:password@example.test/run.js",
        "app@//tester:password@example.test/run.js:2",
      ].join("\n"),
      cause: "sensitive information",
      environment: { OTHER: "private" },
    },
    "run",
  );
  expect(failure.phase).toBe("run");
  expect(failure.name).toBe("RangeError");
  expect(failure.stack).toContain(frame);
  expect(JSON.stringify(failure)).not.toMatch(
    /example|tester|password|secret|fragment|sensitive|private/,
  );
  expect(wasmFile(url)).toBe("build.17.wasm");
  expect(wasmFile(new URL("data:application/wasm;base64,private"))).toBe(
    "app.wasm",
  );
});

test("custom worker error strings, fingerprints and opaque thrown values are bounded", () => {
  const large = "x".repeat(128 * 1024);
  const failure = executionFailure(
    { name: large, message: large, stack: large },
    large as "worker",
    { sha256: large, byteLength: Number.POSITIVE_INFINITY },
  );
  expect(failure.name).toHaveLength(96);
  expect(failure.message).toHaveLength(512);
  expect(failure.stack).toHaveLength(16_384);
  expect(failure.phase).toBe("worker");
  expect(failure.byteLength).toBeUndefined();
  expect(failure.sha256).toBeUndefined();
  expect(executionFailure(null, "run").message).toBe("WASM execution failed");
  expect(
    executionFailure(
      {
        message: "trapped",
        get stack() {
          throw new Error("stack unavailable");
        },
      },
      "run",
    ),
  ).toEqual({ name: "Error", phase: "run", message: "trapped" });
});

test("effective profile follows WASI defaults, explicit overrides and the lean reuse gate", () => {
  expect(effectiveStackProfile({})).toEqual({
    lean: true,
    leanRetainedReuse: false,
  });
  expect(
    effectiveStackProfile({
      SWIFTTUI_STACK_LEAN_PROFILE: "unknown",
      SWIFTTUI_LEAN_RETAINED_REUSE: " On ",
    }),
  ).toEqual({ lean: true, leanRetainedReuse: true });
  expect(
    effectiveStackProfile({
      SWIFTTUI_STACK_LEAN_PROFILE: "0",
      SWIFTTUI_LEAN_RETAINED_REUSE: "1",
    }),
  ).toEqual({ lean: false, leanRetainedReuse: false });
});

test("HTTP failures have a fetch phase and status without URL or server-supplied details", async () => {
  const request = spyOn(globalThis, "fetch").mockResolvedValue(
    new Response(null, { status: 403, statusText: "private" }),
  );
  try {
    const execution = new WasmExecution(true);
    const error = await execution
      .compile("https://example.test/app.wasm?token=secret", {})
      .catch((error: unknown) => error);
    const failure = await execution.failure(error);
    expect(failure.phase).toBe("fetch");
    expect(failure.message).toContain("HTTP 403");
    expect(failure.byteLength).toBeUndefined();
    expect(failure.sha256).toBeUndefined();
    expect(JSON.stringify(failure)).not.toMatch(/secret|private/);
  } finally {
    request.mockRestore();
  }
});

test.each([true, false])(
  "compile and profile failures identify actual bytes with hashing enabled %p",
  async (identify) => {
    for (const [phase, bytes] of [
      ["compile", new Uint8Array([1, 2, 3])],
      ["validate", new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0])],
    ] as const) {
      const execution = new WasmExecution(identify);
      const url = new URL(
        `data:application/wasm;base64,${Buffer.from(bytes).toString("base64")}`,
      );
      const error = await execution
        .compile(url, {})
        .catch((error: unknown) => error);
      expect(error).toBeInstanceOf(Error);
      const failure = await execution.failure(error);
      expect(failure.phase).toBe(phase);
      expect(failure.byteLength).toBe(bytes.length);
      expect(failure.sha256).toBe(
        identify ? createHash("sha256").update(bytes).digest("hex") : undefined,
      );
    }
  },
);
