import { afterEach, expect, test } from "bun:test";
import { wasi } from "@bjorn3/browser_wasi_shim";
import { MainThreadWasmExecutor } from "./MainThreadWasmExecutor.ts";
import { createSharedInputQueue } from "./SharedInputQueue.ts";
import {
  type AppStorageAccess,
  AppStorageFd,
  type AppStorageMessage,
  createAppStorage,
  respondToAppStorage,
  workerAppStorage,
} from "./WasiAppStorage.ts";
import { jspiConstructors } from "./WasmEngineCapabilities.ts";
import type { WasmSceneWorkerResponse } from "./WasmSceneWorker.ts";

const app = new URL("https://example.test/editor/app.wasm");
const prefix =
  "swifttui:app-storage:v1:https%3A%2F%2Fexample.test%2Feditor%2Fapp.wasm:";
const utf8 = new TextEncoder();
const decoder = new TextDecoder();

class MemoryStorage extends Map<string, string> implements Storage {
  get length() {
    return this.size;
  }
  key(index: number) {
    return Array.from(this.keys())[index] ?? null;
  }
  getItem(key: string) {
    return this.get(key) ?? null;
  }
  setItem(key: string, value: string) {
    this.set(key, value);
  }
  removeItem(key: string) {
    this.delete(key);
  }
}

const sessions: AppStorageAccess[] = [];
afterEach(() => {
  for (const session of sessions.splice(0)) session.dispose();
});

function open(storage: Storage, url = app, cell?: SharedArrayBuffer) {
  const access = createAppStorage(url, storage, cell);
  if (!access) throw new Error("Expected a storage service");
  sessions.push(access);
  return access;
}

function send(fd: AppStorageFd, command: string) {
  const chunk = utf8.encode(command);
  expect(fd.fd_write(chunk)).toEqual({
    ret: wasi.ERRNO_SUCCESS,
    nwritten: chunk.length,
  });
}

function read(fd: AppStorageFd, size = 65_536) {
  const { ret, data } = fd.fd_read(size);
  expect(ret).toBe(wasi.ERRNO_SUCCESS);
  return decoder.decode(data);
}

test.each(["", "~41~2f~c3~a9"])(
  "key %j survives reloads, excludes URL secrets and stays scoped to the app",
  (key) => {
    const storage = new MemoryStorage();
    const first = open(
      storage,
      new URL(
        "https://user:secret@example.test/editor/app.wasm?token=private#scene",
      ),
    );
    const value = "Swift.String:☕\nこんにちは\0";
    send(new AppStorageFd(first), `set ${key}\n${value}`);
    expect(Array.from(storage)).toEqual([[prefix + key, value]]);
    first.dispose();

    const next = new AppStorageFd(open(storage));
    send(next, `get ${key}`);
    expect(read(next)).toBe(value);
    expect(read(next)).toBe("");
    for (const url of [
      "https://example.test/other/app.wasm",
      "https://other.test/editor/app.wasm",
    ]) {
      const other = new AppStorageFd(open(storage, new URL(url)));
      send(other, `get ${key}`);
      expect(read(other)).toBe("");
    }
    send(next, `remove ${key}`);
    send(next, `get ${key}`);
    expect(read(next)).toBe("");
    expect(storage.size).toBe(0);
  },
);

test("WASI preopen discovery stops at the storage descriptor without disabling it", () => {
  const fd = new AppStorageFd(open(new MemoryStorage()));
  expect(fd.fd_prestat_get()).toEqual({ ret: wasi.ERRNO_BADF, prestat: null });
  send(fd, "set count\nSwift.Int:42");
  send(fd, "get count");
  expect(read(fd)).toBe("Swift.Int:42");
});

test("the descriptor bounds encoded keys and UTF-8 bytes and rejects malformed requests", () => {
  const storage = new MemoryStorage();
  const fd = new AppStorageFd(open(storage));
  const key = "k".repeat(240);
  const value = "π".repeat(32_768);
  send(fd, `set ${key}\n${value}`);
  send(fd, `get ${key}`);
  expect(read(fd)).toBe(value);
  send(fd, `get ${key}`);
  expect(fd.fd_read(65_535)).toEqual({
    ret: wasi.ERRNO_NOBUFS,
    data: new Uint8Array(),
  });
  for (const invalid of [
    "clear",
    "get a/b",
    "get bad~fh",
    "get x\n",
    "remove x y",
    "set x",
    "set x\n",
    `set ${key}x\na`,
    `set x\n${value}x`,
  ]) {
    expect(fd.fd_write(utf8.encode(invalid))).toEqual({
      ret: wasi.ERRNO_INVAL,
      nwritten: 0,
    });
  }
  const malformed = Uint8Array.of(...utf8.encode("set x\n"), 0xff);
  expect(fd.fd_write(malformed)).toEqual({
    ret: wasi.ERRNO_INVAL,
    nwritten: 0,
  });
  expect(Array.from(storage.keys())).toEqual([prefix + key]);
});

test("corrupt values, denied reads and quota errors fail without trapping the guest", () => {
  const storage = new MemoryStorage();
  const fd = new AppStorageFd(open(storage));
  const failure = { ret: wasi.ERRNO_IO, nwritten: 0 };
  for (const invalid of ["", "\ud800", "π".repeat(32_769)]) {
    storage.setItem(`${prefix}x`, invalid);
    expect(fd.fd_write(utf8.encode("get x"))).toEqual(failure);
  }
  const denied = () => {
    throw new DOMException("Denied", "SecurityError");
  };
  storage.getItem = denied;
  storage.removeItem = denied;
  storage.setItem = () => {
    throw new DOMException("Full", "QuotaExceededError");
  };
  for (const command of ["get x", "set x\nSwift.Int:2", "remove x"]) {
    expect(fd.fd_write(utf8.encode(command))).toEqual(failure);
  }
});

test("a disabled localStorage getter and opaque module URLs leave storage unavailable", () => {
  const descriptor = Object.getOwnPropertyDescriptor(
    globalThis,
    "localStorage",
  );
  try {
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      get() {
        throw new DOMException("Denied", "SecurityError");
      },
    });
    expect(createAppStorage(app)).toBeUndefined();
  } finally {
    if (descriptor)
      Object.defineProperty(globalThis, "localStorage", descriptor);
    else Reflect.deleteProperty(globalThis, "localStorage");
  }
  expect(
    createAppStorage(new URL("data:application/wasm,abc"), new MemoryStorage()),
  ).toBeUndefined();
});

test("peer notifications coalesce, stay separate from get replies and need no worker round trip", () => {
  const storage = new MemoryStorage();
  const writer = new AppStorageFd(open(storage));
  const other = new AppStorageFd(open(storage, new URL("/other.wasm", app)));
  const cell = new SharedArrayBuffer(4);
  const peer = open(storage, app, cell);
  let requests = 0;
  const worker = workerAppStorage(
    (message) => {
      requests++;
      respondToAppStorage(message, peer);
    },
    100,
    cell,
  );
  sessions.push(worker);
  const fd = new AppStorageFd(worker);
  send(writer, "set x\nSwift.Int:1");
  send(writer, "set x\nSwift.Int:2");
  send(fd, "get x");
  expect(read(fd)).toBe("Swift.Int:2");
  expect(read(fd, 1)).toBe("\x01");
  expect(read(fd, 1)).toBe("");
  expect(read(other, 1)).toBe("");
  expect(read(writer, 1)).toBe("");
  send(writer, "remove x");
  expect(read(fd, 1)).toBe("\x01");
  expect(requests).toBe(1);
});

test("a late worker request cannot write after its guest timed out", () => {
  const storage = new MemoryStorage();
  const access = open(storage);
  let delayed: AppStorageMessage | undefined;
  const worker = workerAppStorage((message) => {
    delayed = message;
  }, 1);
  sessions.push(worker);
  const fd = new AppStorageFd(worker);
  expect(fd.fd_write(utf8.encode("set x\nSwift.Int:5"))).toEqual({
    ret: wasi.ERRNO_IO,
    nwritten: 0,
  });
  if (!delayed) throw new Error("No worker request");
  respondToAppStorage(delayed, access);
  expect(storage.size).toBe(0);
});

test("storage events from another page respect the namespace and session lifetime", () => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "window");
  const page = new EventTarget();
  const storage = new MemoryStorage();
  const changed = (key: string | null) =>
    page.dispatchEvent(
      Object.assign(new Event("storage"), { storageArea: storage, key }),
    );
  let access: AppStorageAccess | undefined;
  try {
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: page,
    });
    access = createAppStorage(app, storage);
    if (!access) throw new Error("Expected a storage service");
    changed("unrelated");
    expect(access.takeChange()).toBe(false);
    changed(`${prefix}count`);
    expect(access.takeChange()).toBe(true);
    changed(null);
    expect(access.takeChange()).toBe(true);
    access.dispose();
    changed(`${prefix}count`);
    expect(access.takeChange()).toBe(false);
  } finally {
    access?.dispose();
    if (previous) Object.defineProperty(globalThis, "window", previous);
    else Reflect.deleteProperty(globalThis, "window");
  }
});

// A small WASI command assembled with wasm-as. Print environ_get's bytes,
// fd_write(3, "get count"), copy fd_read(3) to stdout, then
// fd_write(3, "set count\nSwift.Int:42"). A missing descriptor stops after
// the environment. This exercises the real shim's iovec and fd numbering.
const wasmURL =
  "data:application/wasm;base64," +
  [
    "AGFzbQEAAAABGQRgBH9/f38Bf2ACf38Bf2ADf39/AX9gAAAClAEEFndhc2lfc25hcHNob3RfcHJldmlldzEIZmRfd3",
    "JpdGUAABZ3YXNpX3NuYXBzaG90X3ByZXZpZXcxB2ZkX3JlYWQAABZ3YXNpX3NuYXBzaG90X3ByZXZpZXcxEWVudmly",
    "b25fc2l6ZXNfZ2V0AAEWd2FzaV9zbmFwc2hvdF9wcmV2aWV3MQtlbnZpcm9uX2dldAABAwMCAgMFAwEAAQcTAgZtZW",
    "1vcnkCAAZfc3RhcnQABQp/AhoAQQAgATYCAEEEIAI2AgAgAEEAQQFBCBAAC2IAQQhBDBACGkGAAUGAAhADGkEBQYAC",
    "QQwoAgAQBBpBA0EgQQkQBARADwtBAEGAAjYCAEEEQYABNgIAQQNBAEEBQQwQAQRAAAtBAUGAAkEMKAIAEAQaQQNBME",
    "EWEAQEQAALCwsqAgBBIAsJZ2V0IGNvdW50AEEwCxZzZXQgY291bnQKU3dpZnQuSW50OjQy",
  ].join("");

test("a real WASI worker uses the page's storage service on fd 3", async () => {
  const storage = new MemoryStorage();
  storage.setItem(`${prefix}count`, "Swift.Int:41");
  const cell = new SharedArrayBuffer(4);
  const access = open(storage, app, cell);
  const module = new URL("./WasmSceneWorker.ts", import.meta.url);
  const script = `import { startWasmSceneWorker } from ${JSON.stringify(module.href)}; startWasmSceneWorker();`;
  const url = URL.createObjectURL(
    new Blob([script], { type: "text/javascript" }),
  );
  const worker = new Worker(url, { type: "module" });
  const done = Promise.withResolvers<number>();
  let output = "";
  try {
    worker.onmessage = ({ data }: MessageEvent<WasmSceneWorkerResponse>) => {
      switch (data.type) {
        case "app-storage":
          respondToAppStorage(data, access);
          break;
        case "stdout":
          output += decoder.decode(data.chunk);
          break;
        case "exit":
          done.resolve(data.code);
          break;
        case "error":
          done.reject(new Error(data.message));
          break;
      }
    };
    worker.onerror = (event) => done.reject(new Error(event.message));
    worker.postMessage({
      type: "start",
      wasmURL,
      environment: {},
      inputQueue: createSharedInputQueue(),
      appStorage: cell,
    });
    expect(await done.promise).toBe(0);
    expect(output).toBe("SWIFTTUI_APP_STORAGE=1\0Swift.Int:41");
    expect(storage.getItem(`${prefix}count`)).toBe("Swift.Int:42");
  } finally {
    worker.terminate();
    URL.revokeObjectURL(url);
  }
});

test.skipIf(!jspiConstructors())(
  "the main-thread WASI executor advertises only a real storage descriptor",
  async () => {
    const storage = new MemoryStorage();
    storage.setItem(`${prefix}count`, "Swift.Int:41");
    for (const enabled of [false, true]) {
      const done = Promise.withResolvers<number>();
      let output = "";
      const executor = new MainThreadWasmExecutor({
        wasmURL,
        environment: { SWIFTTUI_APP_STORAGE: "1" },
        appStorage: enabled ? open(storage) : undefined,
        onStdout: (chunk) => {
          output += decoder.decode(chunk);
        },
        onStderr: (chunk) => done.reject(new Error(decoder.decode(chunk))),
        onExit: (code) => done.resolve(code),
        onError: (message) => done.reject(new Error(message)),
      });
      try {
        executor.start();
        expect(await done.promise).toBe(0);
        expect(output).toBe(
          enabled ? "SWIFTTUI_APP_STORAGE=1\0Swift.Int:41" : "",
        );
        expect(storage.getItem(`${prefix}count`)).toBe(
          enabled ? "Swift.Int:42" : "Swift.Int:41",
        );
      } finally {
        executor.dispose();
      }
    }
  },
);
