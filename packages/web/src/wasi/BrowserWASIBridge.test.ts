import { expect, test } from "bun:test";
import {
  MAX_IMAGE_RECOVERY_ID_BYTES,
  MAX_OUTSTANDING_IMAGE_RECOVERY_IDS,
} from "../HostWireTransport.ts";
import {
  decodeWebHostTerminalRenderStyleBase64,
  encodeWebHostTerminalRenderStyleBase64,
} from "../WebHostTerminalStyle.ts";
import {
  BrowserWASIBridge,
  encodeRenderStyleControlMessage,
  encodeResizeControlMessage,
} from "./BrowserWASIBridge.ts";
import { sharedInputQueueDefaultCapacity } from "./SharedInputQueue.ts";

test("bridge seeds initial render style and emits runtime style updates", async () => {
  const style = {
    theme: {
      foreground: "#ededed",
      background: "#111111",
      tint: "#56b6c2",
      separator: "#4c566a",
      selection: "#2e3440",
      placeholder: "#8c92ac",
      link: "#5ba3ff",
      fill: "#2b303b",
      windowBackground: "#15181e",
      success: "#61c67b",
      warning: "#ebb33c",
      danger: "#e05757",
      info: "#56b6c2",
      muted: "#8c92ac",
    },
  };

  const bridge = new BrowserWASIBridge({
    sceneId: "main",
    columns: 80,
    rows: 24,
    renderStyle: style,
  });

  expect(
    decodeWebHostTerminalRenderStyleBase64(
      bridge.environment.SWIFTTUI_RENDER_STYLE ?? "",
    )?.appearance.backgroundColor,
  ).toBe("#111111");
  expect(bridge.environment.SWIFTTUI_RENDER_STYLE).toBe(
    encodeWebHostTerminalRenderStyleBase64(style),
  );
  expect(bridge.environment.SWIFTTUI_TRANSPORT).toBe("surface");
  expect(bridge.environment.SWIFTTUI_HOST_WIRE_DELTA).toBe("1");
  expect(
    bridge.environment.SWIFTTUI_HOST_WIRE_RELATIVE_ACCESSIBILITY_PATHS,
  ).toBe("1");

  bridge.updateRenderStyle(style);
  const input = await bridge.stdin.read();
  expect(Array.from(input ?? [])).toEqual(
    Array.from(encodeRenderStyleControlMessage(style)),
  );
});

test("bridge defaults the render mode to async-no-cancel with caller override", () => {
  const bridge = new BrowserWASIBridge({
    sceneId: "main",
    columns: 80,
    rows: 24,
  });

  expect(bridge.environment.SWIFTTUI_RENDER_MODE).toBe("async-no-cancel");

  const overridden = new BrowserWASIBridge({
    sceneId: "main",
    columns: 80,
    rows: 24,
    environment: {
      SWIFTTUI_RENDER_MODE: "async",
    },
  });

  expect(overridden.environment.SWIFTTUI_RENDER_MODE).toBe("async");
});

test("bridge allows callers to disable deltas and relative accessibility paths", () => {
  const bridge = new BrowserWASIBridge({
    sceneId: "main",
    columns: 80,
    rows: 24,
    environment: {
      SWIFTTUI_HOST_WIRE_DELTA: "0",
      SWIFTTUI_HOST_WIRE_RELATIVE_ACCESSIBILITY_PATHS: "0",
    },
  });

  expect(bridge.environment.SWIFTTUI_HOST_WIRE_DELTA).toBe("0");
  expect(
    bridge.environment.SWIFTTUI_HOST_WIRE_RELATIVE_ACCESSIBILITY_PATHS,
  ).toBe("0");
});

test("bridge resize updates environment, emits control input, and notifies listeners", async () => {
  const bridge = new BrowserWASIBridge({
    sceneId: "main",
    columns: 80,
    rows: 24,
  });
  const seen: Array<[number, number, number | undefined, number | undefined]> =
    [];
  const unsubscribe = bridge.subscribeResize(
    (columns, rows, cellWidth, cellHeight) => {
      seen.push([columns, rows, cellWidth, cellHeight]);
    },
  );

  expect(seen).toEqual([[80, 24, undefined, undefined]]);

  bridge.resize(132, 41, 9, 18);

  expect(bridge.environment.SWIFTTUI_COLUMNS).toBe("132");
  expect(bridge.environment.SWIFTTUI_ROWS).toBe("41");
  expect(seen).toEqual([
    [80, 24, undefined, undefined],
    [132, 41, 9, 18],
  ]);

  const input = await bridge.stdin.read();
  expect(Array.from(input ?? [])).toEqual(
    Array.from(encodeResizeControlMessage(132, 41, 9, 18)),
  );

  unsubscribe();
  bridge.resize(90, 30);
  expect(seen).toEqual([
    [80, 24, undefined, undefined],
    [132, 41, 9, 18],
  ]);

  const replayed: Array<
    [number, number, number | undefined, number | undefined]
  > = [];
  bridge.subscribeResize((columns, rows, cellWidth, cellHeight) => {
    replayed.push([columns, rows, cellWidth, cellHeight]);
  })();
  expect(replayed).toEqual([[90, 30, undefined, undefined]]);
});

test("bridge delivers typed clipboard output to sinks", () => {
  const bridge = new BrowserWASIBridge({
    sceneId: "main",
    columns: 80,
    rows: 24,
  });
  const clipboard: string[] = [];

  bridge.bindOutput({
    presentSurface: () => {},
    writeClipboard: (text) => clipboard.push(text),
  });

  bridge.stdout.write(
    new TextEncoder().encode('\u001Eclipboard:{"text":"copied text"}\n'),
  );

  expect(clipboard).toEqual(["copied text"]);
});

test("bridge consumes a delta without a baseline as a silent no-op", () => {
  const bridge = new BrowserWASIBridge({
    sceneId: "main",
    columns: 80,
    rows: 24,
  });
  const frames: unknown[] = [];
  const text: string[] = [];

  bridge.bindOutput({
    presentSurface: (frame) => frames.push(frame),
    writeOutput: (chunk) => text.push(chunk),
  });

  bridge.stdout.write(
    new TextEncoder().encode(
      '\u001Esurface:{"version":4,"encoding":"delta","width":2,"height":1,' +
        '"styles":[null],"deltaRows":[[0,[]]]}\n',
    ),
  );

  expect(frames).toEqual([]);
  expect(text).toEqual([]);
});

test("bridge dedupes keyframe resync while a stamped dimension repair is outstanding", () => {
  const bridge = new BrowserWASIBridge({
    sceneId: "main",
    columns: 80,
    rows: 24,
  });
  const frames: unknown[] = [];
  const input: string[] = [];
  let acceptsInput = false;
  let deliveryAttempts = 0;
  // The WASI runtime attaches as the exclusive consumer (WasmSceneRuntime
  // mount) and refuses input it cannot take; observers are diagnostic.
  const unsubscribe = bridge.stdin.consume((chunk) => {
    deliveryAttempts += 1;
    if (!acceptsInput) {
      return false;
    }
    input.push(new TextDecoder().decode(chunk));
    return true;
  });
  bridge.bindOutput({
    presentSurface: (frame) => frames.push(frame),
  });

  bridge.stdout.write(
    new TextEncoder().encode(
      "\u001Esurface:" +
        JSON.stringify({
          version: 4,
          epoch: 41,
          gen: 1,
          width: 2,
          height: 1,
          styles: [null],
          rows: [[[0, "A", 1, 0]]],
        }) +
        "\n" +
        "\u001Esurface:" +
        JSON.stringify({
          version: 4,
          encoding: "delta",
          epoch: 41,
          gen: 2,
          baselineGen: 1,
          width: 3,
          height: 1,
          styles: [null],
          deltaRows: [[0, [[0, "wrong-size", 1, 0]]]],
        }) +
        "\n",
    ),
  );

  expect(frames).toHaveLength(1);
  expect(deliveryAttempts).toBe(1);
  expect(input).toEqual([]);

  acceptsInput = true;
  bridge.stdout.write(
    new TextEncoder().encode(
      "\u001Esurface:" +
        JSON.stringify({
          version: 4,
          encoding: "delta",
          epoch: 41,
          gen: 2,
          baselineGen: 1,
          width: 3,
          height: 1,
          styles: [null],
          deltaRows: [[0, [[0, "still-wrong-size", 1, 0]]]],
        }) +
        "\n",
    ),
  );
  expect(deliveryAttempts).toBe(2);
  expect(input).toEqual(['\u001Eresync:{"scope":"keyframe"}\n']);

  bridge.stdout.write(
    new TextEncoder().encode(
      "\u001Esurface:" +
        JSON.stringify({
          version: 4,
          encoding: "delta",
          epoch: 41,
          gen: 2,
          baselineGen: 1,
          width: 3,
          height: 1,
          styles: [null],
          deltaRows: [[0, [[0, "still-outstanding", 1, 0]]]],
        }) +
        "\n",
    ),
  );
  expect(deliveryAttempts).toBe(2);
  expect(input).toHaveLength(1);

  bridge.stdout.write(
    new TextEncoder().encode(
      "\u001Esurface:" +
        JSON.stringify({
          version: 4,
          epoch: 41,
          gen: 3,
          width: 3,
          height: 1,
          styles: [null],
          rows: [[[0, "B", 1, 0]]],
        }) +
        "\n" +
        "\u001Esurface:" +
        JSON.stringify({
          version: 4,
          encoding: "delta",
          epoch: 41,
          gen: 4,
          baselineGen: 3,
          width: 3,
          height: 1,
          styles: [null],
          deltaRows: [[0, [[0, "C", 1, 0]]]],
        }) +
        "\n",
    ),
  );

  expect(frames).toHaveLength(3);
  expect(frames.at(-1)).toMatchObject({
    epoch: 41,
    gen: 4,
    rows: [[[0, "C", 1, 0]]],
  });

  bridge.stdout.write(
    new TextEncoder().encode(
      "\u001Esurface:" +
        JSON.stringify({
          version: 4,
          encoding: "delta",
          epoch: 41,
          gen: 6,
          baselineGen: 5,
          width: 3,
          height: 1,
          styles: [null],
          deltaRows: [[0, [[0, "new-loss", 1, 0]]]],
        }) +
        "\n",
    ),
  );
  expect(input).toEqual([
    '\u001Eresync:{"scope":"keyframe"}\n',
    '\u001Eresync:{"scope":"keyframe"}\n',
  ]);
  expect(deliveryAttempts).toBe(3);
  unsubscribe();
});

test("WASI image resync delivery failure requeues once without request storms", () => {
  const bridge = new BrowserWASIBridge({
    sceneId: "main",
    columns: 80,
    rows: 24,
  });
  let acceptsInput = false;
  let deliveryAttempts = 0;
  const input: string[] = [];
  // The refusing endpoint is the exclusive consumer, the runtime's delivery
  // path; an observer's decline is not a delivery failure (w2cb004).
  const unsubscribe = bridge.stdin.consume((chunk) => {
    deliveryAttempts += 1;
    if (!acceptsInput) {
      return false;
    }
    input.push(new TextDecoder().decode(chunk));
    return true;
  });
  bridge.bindOutput({ presentSurface: () => {} });

  bridge.requestImagePayloads(["png:b", "png:a"]);
  expect(deliveryAttempts).toBe(1);
  expect(input).toEqual([]);

  acceptsInput = true;
  bridge.requestImagePayloads(["png:a"]);
  expect(deliveryAttempts).toBe(2);
  expect(input).toEqual([
    '\u001Eresync:{"scope":"images","ids":["png:a","png:b"]}\n',
  ]);

  bridge.requestImagePayloads(["png:a", "png:b"]);
  expect(deliveryAttempts).toBe(2);
  unsubscribe();
});

test("WASI splits deterministic image recovery below shared queue capacity", () => {
  const bridge = new BrowserWASIBridge({
    sceneId: "main",
    columns: 80,
    rows: 24,
  });
  bridge.bindOutput({ presentSurface: () => {} });
  const chunks: Uint8Array[] = [];
  const unsubscribe = bridge.stdin.subscribe((chunk) => {
    chunks.push(chunk);
    return true;
  });
  const ids = Array.from(
    { length: MAX_OUTSTANDING_IMAGE_RECOVERY_IDS },
    (_, index) => `png:${String(index).padStart(4, "0")}:${"x".repeat(72)}`,
  );

  bridge.requestImagePayloads(ids);

  expect(chunks.length).toBeGreaterThan(1);
  expect(
    chunks.every((chunk) => chunk.byteLength < sharedInputQueueDefaultCapacity),
  ).toBe(true);
  const deliveredIds = chunks.flatMap((chunk) => {
    const message = new TextDecoder().decode(chunk);
    const payload = JSON.parse(message.slice("\u001Eresync:".length, -1)) as {
      scope: string;
      ids: string[];
    };
    expect(payload.scope).toBe("images");
    return payload.ids;
  });
  expect(deliveredIds).toEqual(ids);
  unsubscribe();
});

test("WASI rejects one oversized image ID without blocking the following valid ID", () => {
  const bridge = new BrowserWASIBridge({
    sceneId: "main",
    columns: 80,
    rows: 24,
  });
  bridge.bindOutput({ presentSurface: () => {} });
  const chunks: Uint8Array[] = [];
  const unsubscribe = bridge.stdin.subscribe((chunk) => {
    chunks.push(chunk);
    return true;
  });

  bridge.requestImagePayloads([
    `png:${"x".repeat(MAX_IMAGE_RECOVERY_ID_BYTES + 1)}`,
    "png:valid",
  ]);

  expect(chunks).toHaveLength(1);
  expect(chunks[0]!.byteLength).toBeLessThan(sharedInputQueueDefaultCapacity);
  expect(new TextDecoder().decode(chunks[0])).toBe(
    '\u001Eresync:{"scope":"images","ids":["png:valid"]}\n',
  );
  unsubscribe();
});

test("bridge delivers typed runtime issues and frame diagnostics to sinks", () => {
  const bridge = new BrowserWASIBridge({
    sceneId: "main",
    columns: 80,
    rows: 24,
  });
  const runtimeIssues: unknown[] = [];
  const frameDiagnostics: unknown[] = [];
  const text: string[] = [];

  bridge.bindOutput({
    presentSurface: () => {},
    notifyRuntimeIssue: (issue) => runtimeIssues.push(issue),
    recordFrameDiagnostic: (diagnostic) => frameDiagnostics.push(diagnostic),
    writeOutput: (chunk) => text.push(chunk),
  });

  bridge.stdout.write(
    new TextEncoder().encode(
      '\u001EruntimeIssue:{"severity":"warning","code":"toolbar.unhostedItems",' +
        '"message":"Toolbar item was not rendered",' +
        '"description":"SwiftTUI runtime warning [toolbar.unhostedItems] Toolbar item was not rendered"}\n' +
        '\u001EframeDiagnostic:{"format":"swift-tui-frame-diagnostics-v1",' +
        '"header":["frame","total_ms"],"fields":["7","14.20"]}\n',
    ),
  );

  expect(runtimeIssues).toEqual([
    {
      severity: "warning",
      code: "toolbar.unhostedItems",
      message: "Toolbar item was not rendered",
      description:
        "SwiftTUI runtime warning [toolbar.unhostedItems] Toolbar item was not rendered",
    },
  ]);
  expect(frameDiagnostics).toEqual([
    {
      format: "swift-tui-frame-diagnostics-v1",
      header: ["frame", "total_ms"],
      fields: ["7", "14.20"],
    },
  ]);
  expect(text).toEqual([]);
});

// Wave-2 regression hunt, part CB (STUI-1165), w2cb004: a caller of
// StdIOPipe.write's result after the STUI-1181 repair. The coordination
// root's wave-2 hunt evidence owns the case description.
test("w2cb004 a resync request a parked stdin reader already took is not delivered again", async () => {
  const bridge = new BrowserWASIBridge({
    sceneId: "main",
    columns: 80,
    rows: 24,
  });
  let declining = true;
  const unsubscribe = bridge.stdin.subscribe(() =>
    declining ? false : undefined,
  );
  bridge.bindOutput({ presentSurface: () => {} });
  const parked = bridge.stdin.read();
  bridge.requestImagePayloads(["png:a"]);
  const delivered = await parked;
  expect(new TextDecoder().decode(delivered)).toBe(
    '\u001Eresync:{"scope":"images","ids":["png:a"]}\n',
  );
  declining = false;
  bridge.notifyInputCapacityAvailable();
  // STUI-1252 (fixed in wave 3): the observer's decline does not mark the
  // request the parked read took as undelivered, so it is not queued again.
  expect(bridge.stdin.bufferedBytes).toBe(0);
  unsubscribe();
  bridge.dispose();
});

// Wave 3 repair scenarios for STUI-1252: every resync request is delivered
// exactly once on the queued and consumer paths too, while a refusing
// consumer (the delivery path) still has it retried once.
const imagesRequestA = '\u001Eresync:{"scope":"images","ids":["png:a"]}\n';

test("a queued resync request is not queued again when an observer declines it (w3cb-w01)", async () => {
  const bridge = new BrowserWASIBridge({
    sceneId: "main",
    columns: 80,
    rows: 24,
  });
  let declining = true;
  bridge.stdin.subscribe(() => (declining ? false : undefined));
  bridge.bindOutput({ presentSurface: () => {} });
  bridge.requestImagePayloads(["png:a"]);
  const afterRequest = bridge.stdin.bufferedBytes;
  declining = false;
  bridge.notifyInputCapacityAvailable();
  const afterNotification = bridge.stdin.bufferedBytes;
  const read = new TextDecoder().decode(await bridge.stdin.read());
  expect({ afterRequest, afterNotification, read }).toEqual({
    afterRequest: imagesRequestA.length,
    afterNotification: imagesRequestA.length,
    read: imagesRequestA,
  });
  expect(bridge.stdin.bufferedBytes).toBe(0);
  bridge.dispose();
});

test("a consumer receives a resync request once when an observer declines it (w3cb-w02)", () => {
  const bridge = new BrowserWASIBridge({
    sceneId: "main",
    columns: 80,
    rows: 24,
  });
  const consumed: string[] = [];
  bridge.stdin.consume((chunk) => {
    consumed.push(new TextDecoder().decode(chunk));
    return true;
  });
  let declining = true;
  bridge.stdin.subscribe(() => (declining ? false : undefined));
  bridge.bindOutput({ presentSurface: () => {} });
  bridge.requestImagePayloads(["png:a"]);
  declining = false;
  bridge.notifyInputCapacityAvailable();
  expect(consumed).toEqual([imagesRequestA]);
  bridge.dispose();
});

test("a resync request a consumer refused is retried once on capacity (w3cb-n01)", () => {
  const bridge = new BrowserWASIBridge({
    sceneId: "main",
    columns: 80,
    rows: 24,
  });
  let accepting = false;
  let attempts = 0;
  const consumed: string[] = [];
  bridge.stdin.consume((chunk) => {
    attempts += 1;
    if (!accepting) return false;
    consumed.push(new TextDecoder().decode(chunk));
    return true;
  });
  bridge.bindOutput({ presentSurface: () => {} });
  bridge.requestImagePayloads(["png:a"]);
  const refused = { attempts, consumed: [...consumed] };
  accepting = true;
  bridge.notifyInputCapacityAvailable();
  bridge.notifyInputCapacityAvailable();
  expect({ refused, attempts, consumed }).toEqual({
    refused: { attempts: 1, consumed: [] },
    attempts: 2,
    consumed: [imagesRequestA],
  });
  bridge.dispose();
});

// Wave-3 regression hunt, part CB (STUI-1167): neighbours of the STUI-1252
// delivery report. The coordination root's wave-3 hunt evidence owns the case
// descriptions (w3cb007, w3cb008).
test("w3cb007 split image recovery reaches a consumer once per chunk when an observer declines", () => {
  const bridge = new BrowserWASIBridge({
    sceneId: "main",
    columns: 80,
    rows: 24,
  });
  const consumed: string[] = [];
  bridge.stdin.consume((chunk) => {
    consumed.push(new TextDecoder().decode(chunk));
    return true;
  });
  bridge.stdin.subscribe(() => false);
  bridge.bindOutput({ presentSurface: () => {} });
  const ids = Array.from(
    { length: MAX_OUTSTANDING_IMAGE_RECOVERY_IDS },
    (_, index) => `png:${String(index).padStart(4, "0")}:${"x".repeat(72)}`,
  );
  bridge.requestImagePayloads(ids);
  const chunksAfterRequest = consumed.length;
  bridge.notifyInputCapacityAvailable();
  const deliveredIds = consumed.flatMap((message) => {
    const payload = JSON.parse(message.slice("\u001Eresync:".length, -1)) as {
      ids: string[];
    };
    return payload.ids;
  });
  expect({
    split: chunksAfterRequest > 1,
    chunksAfterNotification: consumed.length,
    deliveredIds,
  }).toEqual({
    split: true,
    chunksAfterNotification: chunksAfterRequest,
    deliveredIds: ids,
  });
  bridge.dispose();
});

test("w3cb008 the bridge alone installs the delivery report and no entrypoint exports it", async () => {
  // A fresh process whose only import is the bridge: the delivery report is
  // installed through StdIOPipe's static block, and a declined request is
  // queued once.
  const bridgeModule = new URL("./BrowserWASIBridge.ts", import.meta.url)
    .pathname;
  const script = `
    import { BrowserWASIBridge } from ${JSON.stringify(bridgeModule)};
    const bridge = new BrowserWASIBridge({ sceneId: "main", columns: 80, rows: 24 });
    bridge.stdin.subscribe(() => false);
    bridge.bindOutput({ presentSurface: () => {} });
    bridge.requestImagePayloads(["png:a"]);
    bridge.notifyInputCapacityAvailable();
    console.log(JSON.stringify({ bufferedBytes: bridge.stdin.bufferedBytes }));
  `;
  const result = Bun.spawnSync({
    cmd: [process.execPath, "-e", script],
    stdout: "pipe",
    stderr: "pipe",
  });
  const output = {
    exitCode: result.exitCode,
    stdout: new TextDecoder().decode(result.stdout).trim(),
    stderr: new TextDecoder().decode(result.stderr).trim(),
  };
  // Every public entrypoint re-exports the pipe module wholesale, so its
  // exports are the public surface; no entrypoint names the internal module.
  const pipeExports = Object.keys(await import("./StdIOPipe.ts")).sort();
  const packageRoot = new URL("../../", import.meta.url);
  const entrypoints = [
    "index.ts",
    "manifest.ts",
    "testing.ts",
    "wasi.ts",
    "wasi-worker.ts",
    "websocket.ts",
    "src/browser.ts",
  ];
  const naming = [];
  for (const entry of entrypoints) {
    const source = await Bun.file(new URL(entry, packageRoot)).text();
    if (source.includes("StdIOPipeDelivery")) naming.push(entry);
  }
  expect({ output, pipeExports, naming }).toEqual({
    output: {
      exitCode: 0,
      stdout: JSON.stringify({
        bufferedBytes: '\u001Eresync:{"scope":"images","ids":["png:a"]}\n'
          .length,
      }),
      stderr: "",
    },
    pipeExports: ["StdIOPipe"],
    naming: [],
  });
});
