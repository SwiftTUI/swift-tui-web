import { expect, test } from "bun:test";

import { encodeRenderStyleControlMessage } from "./HostWireTransport.ts";
import {
  WebSocketSceneBridge,
  type WebSocketSceneSocket,
  webSocketSceneURL,
} from "./WebSocketSceneBridge.ts";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

test("reconnect handshakes cannot grow a full disconnected input queue", async () => {
  const sockets: FakeWebSocket[] = [];
  const errors: string[] = [];
  const bridge = new WebSocketSceneBridge({
    sceneId: "main",
    token: "test",
    baseURL: "http://localhost",
    reconnectDelayMilliseconds: () => 0,
    webSocketFactory: () => {
      const socket = new FakeWebSocket();
      sockets.push(socket);
      return socket;
    },
  });
  bridge.bindOutput({
    presentSurface: () => {},
    writeError: (message) => errors.push(message),
  });
  sockets[0]!.serverClose(1006);
  // The old session's input is discarded on close. Fill the new backlog
  // before the reconnect timer prepends its capability handshake.
  for (let i = 0; i < 1024; i++) bridge.sendInput(new Uint8Array([1]));
  expect(errors).toHaveLength(0);
  await Bun.sleep(5);
  expect(errors).toHaveLength(1);
  expect(sockets).toHaveLength(2);
  expect(sockets[1]!.closeCode).toBe(1000);
  sockets[1]!.open();
  expect(sockets[1]!.sent).toHaveLength(0);
});

test("disconnected input and unbound output fail visibly at bounded backlogs", async () => {
  for (const input of [true, false]) {
    const socket = new FakeWebSocket();
    const bridge = new WebSocketSceneBridge({
      sceneId: "main",
      token: "test",
      baseURL: "http://localhost",
      webSocketFactory: () => socket,
    });
    if (input)
      for (let index = 0; index < 1100; index++)
        bridge.sendInput(new Uint8Array(1024));
    else
      for (let index = 0; index < 300; index++) {
        socket.message("output\n");
        await Bun.sleep(0);
      }
    const errors: string[] = [];
    bridge.bindOutput({
      presentSurface: () => {},
      writeError: (message) => errors.push(message),
    });
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain(
      input ? "disconnected input" : "unbound output",
    );
    expect(socket.closeCode).toBe(1000);
    socket.open();
    expect(socket.sent).toHaveLength(0);
  }
});

test("oversized websocket envelopes are refused before conversion and recover once", async () => {
  const socket = new FakeWebSocket();
  const bridge = new WebSocketSceneBridge({
    sceneId: "main",
    token: "test-token",
    baseURL: "http://127.0.0.1:9123/",
    webSocketFactory: () => socket,
  });
  const frames: unknown[] = [];
  bridge.bindOutput({
    presentSurface: (frame) => {
      frames.push(frame);
    },
  });
  socket.open();
  const oversized = new Blob([new Uint8Array(8 * 1024 * 1024 + 1)]);
  let copies = 0;
  oversized.arrayBuffer = async () => {
    copies++;
    throw new Error("must not copy oversized Blob");
  };
  socket.message(oversized);
  socket.message("é".repeat(4 * 1024 * 1024 + 1));
  await Bun.sleep(0);
  expect(copies).toBe(0);
  expect(
    socket.sent
      .map((value) => decoder.decode(value))
      .filter((value) => value.includes("resync:")),
  ).toEqual(['\u001Eresync:{"scope":"keyframe"}\n']);
  socket.message(
    '\u001Esurface:{"version":4,"width":1,"height":1,"styles":[null],"rows":[[]]}\n',
  );
  await Bun.sleep(0);
  expect(frames).toHaveLength(1);
  bridge.dispose();
});

class FakeWebSocket implements WebSocketSceneSocket {
  binaryType: BinaryType = "blob";
  readyState = 0;
  readonly sent: Uint8Array[] = [];
  closeCode?: number;
  closeReason?: string;
  failSendAttempt?: number;

  private readonly listeners = new Map<string, Set<(event: unknown) => void>>();
  private sendAttempts = 0;

  send(data: string | ArrayBufferLike | Blob | ArrayBufferView): void {
    this.sendAttempts += 1;
    if (this.sendAttempts === this.failSendAttempt) {
      throw new Error("injected send failure");
    }
    if (typeof data === "string") {
      this.sent.push(encoder.encode(data));
    } else if (data instanceof Uint8Array) {
      this.sent.push(new Uint8Array(data));
    } else if (data instanceof ArrayBuffer) {
      this.sent.push(new Uint8Array(data));
    } else if (ArrayBuffer.isView(data)) {
      this.sent.push(
        new Uint8Array(data.buffer, data.byteOffset, data.byteLength),
      );
    } else {
      throw new Error("fake socket does not support Blob sends");
    }
  }

  close(code?: number, reason?: string): void {
    this.closeCode = code;
    this.closeReason = reason;
    this.readyState = 3;
  }

  addEventListener(type: string, listener: (event: unknown) => void): void {
    const listeners = this.listeners.get(type) ?? new Set();
    listeners.add(listener);
    this.listeners.set(type, listeners);
  }

  removeEventListener(type: string, listener: (event: unknown) => void): void {
    this.listeners.get(type)?.delete(listener);
  }

  open(): void {
    this.readyState = 1;
    this.emit("open", {});
  }

  message(data: unknown): void {
    this.emit("message", { data });
  }

  serverClose(code: number): void {
    this.readyState = 3;
    this.emit("close", { code });
  }

  private emit(type: string, event: unknown): void {
    for (const listener of this.listeners.get(type) ?? []) {
      listener(event);
    }
  }
}

test("websocket scene URLs use the embedded host path and token", () => {
  expect(
    String(
      webSocketSceneURL({
        sceneId: "main",
        token: "test-token",
        baseURL: "http://127.0.0.1:9123/",
      }),
    ),
  ).toBe("ws://127.0.0.1:9123/ws/scene/main?token=test-token");

  expect(
    String(
      webSocketSceneURL({
        sceneId: "main",
        token: "secure-token",
        baseURL: "https://localhost:9443/app/",
      }),
    ),
  ).toBe("wss://localhost:9443/app/ws/scene/main?token=secure-token");
});

test("bridge decodes websocket output and sends queued input when the socket opens", async () => {
  const socket = new FakeWebSocket();
  const bridge = new WebSocketSceneBridge({
    sceneId: "main",
    token: "test-token",
    baseURL: "http://127.0.0.1:9123/",
    webSocketFactory: () => socket,
  });
  const frames: unknown[] = [];
  const text: string[] = [];
  const clipboard: string[] = [];
  const runtimeIssues: unknown[] = [];
  const frameDiagnostics: unknown[] = [];

  bridge.bindOutput({
    presentSurface: (frame) => frames.push(frame),
    writeClipboard: (value) => clipboard.push(value),
    notifyRuntimeIssue: (issue) => runtimeIssues.push(issue),
    recordFrameDiagnostic: (diagnostic) => frameDiagnostics.push(diagnostic),
    writeOutput: (chunk) => text.push(chunk),
  });

  bridge.resize(100, 32, 9, 18);
  expect(socket.sent).toHaveLength(0);

  socket.open();
  // The capability declaration always flushes first (queued at
  // construction), ahead of any caller-queued record.
  expect(decoder.decode(socket.sent[0])).toBe(
    '\u001Ecaps:{"acceptsDeltaFrames":true,"styleAppend":true,"geometryRevisions":true,"sharedViewport":true,"relativeAccessibilityPaths":true,"editingInputV2":true,"editingConvention":"unknownBrowser"}\n',
  );
  expect(decoder.decode(socket.sent[1])).toBe("\u001Eresize:100:32:9:18\n");

  socket.message(
    encoder.encode(
      '\u001Esurface:{"version":4,"encoding":"delta","width":2,"height":1,' +
        '"styles":[null],"deltaRows":[[0,[]]]}\n' +
        '\u001Esurface:{"version":4,"width":2,"height":1,"styles":[null],"rows":[[]],' +
        '"accessibilityTree":[{"id":"root","rect":[0,0,2,1],"role":"group"}]}\n' +
        '\u001Eclipboard:{"text":"copied text"}\n' +
        '\u001EruntimeIssue:{"severity":"warning","code":"toolbar.unhostedItems",' +
        '"message":"Toolbar item was not rendered",' +
        '"description":"SwiftTUI runtime warning [toolbar.unhostedItems] Toolbar item was not rendered"}\n' +
        '\u001EframeDiagnostic:{"format":"swift-tui-frame-diagnostics-v1",' +
        '"header":["frame","total_ms"],"fields":["7","14.20"]}\n' +
        "legacy output\n",
    ),
  );
  await Bun.sleep(0);

  expect(frames).toHaveLength(1);
  expect(frames[0]).toMatchObject({
    version: 4,
    width: 2,
    accessibilityTree: [{ id: "root", role: "group" }],
  });
  expect(clipboard).toEqual(["copied text"]);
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
  expect(text).toEqual(["legacy output\n"]);

  bridge.sendInput(encoder.encode("\u001Ekey:return:0\n"));
  expect(decoder.decode(socket.sent.at(-1))).toBe("\u001Ekey:return:0\n");

  bridge.dispose();
  expect(socket.closeCode).toBe(1000);
  expect(socket.closeReason).toBe("WebHost scene disposed");
});

test("bridge buffers output until a runtime binds a sink", async () => {
  const socket = new FakeWebSocket();
  const bridge = new WebSocketSceneBridge({
    sceneId: "main",
    token: "test-token",
    baseURL: "http://127.0.0.1:9123/",
    webSocketFactory: () => socket,
  });
  const frames: unknown[] = [];

  socket.message(
    encoder.encode(
      '\u001Esurface:{"version":4,"width":3,"height":1,"styles":[null],"rows":[[]]}\n',
    ),
  );
  await Bun.sleep(0);

  bridge.bindOutput({
    presentSurface: (frame) => frames.push(frame),
  });

  expect(frames).toEqual([
    {
      version: 4,
      width: 3,
      height: 1,
      styles: [null],
      rows: [[]],
    },
  ]);
});

test("bridge dedupes keyframe requests until a stamped baseline recovers", async () => {
  const socket = new FakeWebSocket();
  const bridge = new WebSocketSceneBridge({
    sceneId: "main",
    token: "test-token",
    baseURL: "http://127.0.0.1:9123/",
    webSocketFactory: () => socket,
  });
  const frames: unknown[] = [];
  bridge.bindOutput({
    presentSurface: (frame) => frames.push(frame),
  });
  socket.open();

  socket.message(
    encoder.encode(
      "\u001Esurface:" +
        JSON.stringify({
          version: 4,
          encoding: "delta",
          epoch: 29,
          gen: 2,
          baselineGen: 1,
          width: 2,
          height: 1,
          styles: [null],
          deltaRows: [[0, [[0, "lost-baseline", 1, 0]]]],
        }) +
        "\n",
    ),
  );
  await Bun.sleep(0);

  expect(frames).toHaveLength(0);
  expect(decoder.decode(socket.sent.at(-1))).toBe(
    '\u001Eresync:{"scope":"keyframe"}\n',
  );

  socket.message(
    encoder.encode(
      "\u001Esurface:" +
        JSON.stringify({
          version: 4,
          encoding: "delta",
          epoch: 29,
          gen: 2,
          baselineGen: 1,
          width: 2,
          height: 1,
          styles: [null],
          deltaRows: [[0, [[0, "still-lost", 1, 0]]]],
        }) +
        "\n",
    ),
  );
  await Bun.sleep(0);
  expect(
    socket.sent.filter(
      (chunk) =>
        decoder.decode(chunk) === '\u001Eresync:{"scope":"keyframe"}\n',
    ),
  ).toHaveLength(1);

  socket.message(
    encoder.encode(
      "\u001Esurface:" +
        JSON.stringify({
          version: 4,
          epoch: 29,
          gen: 3,
          width: 2,
          height: 1,
          styles: [null],
          rows: [[[0, "B", 1, 0]]],
        }) +
        "\n" +
        "\u001Esurface:" +
        JSON.stringify({
          version: 4,
          encoding: "delta",
          epoch: 29,
          gen: 4,
          baselineGen: 3,
          width: 2,
          height: 1,
          styles: [null],
          deltaRows: [[0, [[0, "C", 1, 0]]]],
        }) +
        "\n",
    ),
  );
  await Bun.sleep(0);

  expect(frames).toHaveLength(2);
  expect(frames.at(-1)).toMatchObject({
    epoch: 29,
    gen: 4,
    rows: [[[0, "C", 1, 0]]],
  });
  expect(
    socket.sent.filter(
      (chunk) =>
        decoder.decode(chunk) === '\u001Eresync:{"scope":"keyframe"}\n',
    ),
  ).toHaveLength(1);

  socket.message(
    encoder.encode(
      "\u001Esurface:" +
        JSON.stringify({
          version: 4,
          encoding: "delta",
          epoch: 29,
          gen: 6,
          baselineGen: 5,
          width: 2,
          height: 1,
          styles: [null],
          deltaRows: [[0, [[0, "new-loss", 1, 0]]]],
        }) +
        "\n",
    ),
  );
  await Bun.sleep(0);
  expect(
    socket.sent.filter(
      (chunk) =>
        decoder.decode(chunk) === '\u001Eresync:{"scope":"keyframe"}\n',
    ),
  ).toHaveLength(2);

  bridge.dispose();
});

test("websocket bridge sends coalesced image recovery and suppresses repeats until payload arrival", async () => {
  const socket = new FakeWebSocket();
  const bridge = new WebSocketSceneBridge({
    sceneId: "main",
    token: "test-token",
    baseURL: "http://127.0.0.1:9123/",
    webSocketFactory: () => socket,
  });
  bridge.bindOutput({ presentSurface: () => {} });
  socket.open();
  socket.message(
    encoder.encode(
      "\u001Esurface:" +
        JSON.stringify({
          version: 4,
          epoch: 70,
          gen: 1,
          width: 2,
          height: 1,
          styles: [null],
          rows: [[]],
        }) +
        "\n",
    ),
  );
  await Bun.sleep(0);

  bridge.requestImagePayloads(["png:z", "png:a", "png:z"]);
  bridge.requestImagePayloads(["png:a"]);
  expect(socket.sent.map((chunk) => decoder.decode(chunk))).toEqual([
    '\u001Ecaps:{"acceptsDeltaFrames":true,"styleAppend":true,"geometryRevisions":true,"sharedViewport":true,"relativeAccessibilityPaths":true,"editingInputV2":true,"editingConvention":"unknownBrowser"}\n',
    '\u001Eresync:{"scope":"images","ids":["png:a","png:z"]}\n',
  ]);

  socket.message(
    encoder.encode(
      "\u001Esurface:" +
        JSON.stringify({
          version: 4,
          epoch: 70,
          gen: 2,
          width: 2,
          height: 1,
          styles: [null],
          rows: [[]],
          images: [
            {
              id: "png:a",
              format: "png",
              bounds: [0, 0, 1, 1],
              visibleBounds: [0, 0, 1, 1],
              scalingMode: "stretch",
              dataBase64: "QUJD",
            },
            {
              id: "png:z",
              format: "png",
              bounds: [1, 0, 1, 1],
              visibleBounds: [1, 0, 1, 1],
              scalingMode: "stretch",
            },
          ],
        }) +
        "\n",
    ),
  );
  await Bun.sleep(0);
  bridge.requestImagePayloads(["png:a", "png:z"]);

  expect(socket.sent.map((chunk) => decoder.decode(chunk))).toEqual([
    '\u001Ecaps:{"acceptsDeltaFrames":true,"styleAppend":true,"geometryRevisions":true,"sharedViewport":true,"relativeAccessibilityPaths":true,"editingInputV2":true,"editingConvention":"unknownBrowser"}\n',
    '\u001Eresync:{"scope":"images","ids":["png:a","png:z"]}\n',
    '\u001Eresync:{"scope":"images","ids":["png:a"]}\n',
  ]);
  bridge.dispose();
});

test("same-chunk payload repair clears the earlier payload-less miss in presentation order", async () => {
  const socket = new FakeWebSocket();
  const bridge = new WebSocketSceneBridge({
    sceneId: "main",
    token: "test-token",
    baseURL: "http://127.0.0.1:9123/",
    webSocketFactory: () => socket,
  });
  socket.open();
  bridge.bindOutput({
    presentSurface: (frame) => {
      const missing =
        frame.images
          ?.filter((image) => image.dataBase64 === undefined)
          .map((image) => image.id) ?? [];
      if (missing.length > 0) {
        bridge.requestImagePayloads(missing);
      }
    },
  });

  socket.message(encoder.encode(payloadMissThenRepairChunk(101)));
  await Bun.sleep(0);
  bridge.requestImagePayloads(["png:same-chunk"]);

  expect(resyncMessages(socket)).toEqual([
    '\u001Eresync:{"scope":"images","ids":["png:same-chunk"]}\n',
    '\u001Eresync:{"scope":"images","ids":["png:same-chunk"]}\n',
  ]);
  bridge.dispose();
});

test("pre-bind payload repair backlog clears the earlier miss when finally presented", async () => {
  const socket = new FakeWebSocket();
  const bridge = new WebSocketSceneBridge({
    sceneId: "main",
    token: "test-token",
    baseURL: "http://127.0.0.1:9123/",
    webSocketFactory: () => socket,
  });
  socket.open();
  socket.message(encoder.encode(payloadMissThenRepairChunk(102)));
  await Bun.sleep(0);

  bridge.bindOutput({
    presentSurface: (frame) => {
      const missing =
        frame.images
          ?.filter((image) => image.dataBase64 === undefined)
          .map((image) => image.id) ?? [];
      if (missing.length > 0) {
        bridge.requestImagePayloads(missing);
      }
    },
  });
  bridge.requestImagePayloads(["png:same-chunk"]);

  expect(resyncMessages(socket)).toEqual([
    '\u001Eresync:{"scope":"images","ids":["png:same-chunk"]}\n',
    '\u001Eresync:{"scope":"images","ids":["png:same-chunk"]}\n',
  ]);
  bridge.dispose();
});

test("websocket queued send failure retains the request and preserves FIFO", () => {
  const socket = new FakeWebSocket();
  socket.failSendAttempt = 2;
  const bridge = new WebSocketSceneBridge({
    sceneId: "main",
    token: "test-token",
    baseURL: "http://127.0.0.1:9123/",
    webSocketFactory: () => socket,
  });
  bridge.requestImagePayloads(["png:queued"]);
  socket.open();

  expect(socket.sent.map((chunk) => decoder.decode(chunk))).toEqual([
    '\u001Ecaps:{"acceptsDeltaFrames":true,"styleAppend":true,"geometryRevisions":true,"sharedViewport":true,"relativeAccessibilityPaths":true,"editingInputV2":true,"editingConvention":"unknownBrowser"}\n',
  ]);

  bridge.sendInput(encoder.encode("\u001Ekey:return:0\n"));
  expect(socket.sent.map((chunk) => decoder.decode(chunk))).toEqual([
    '\u001Ecaps:{"acceptsDeltaFrames":true,"styleAppend":true,"geometryRevisions":true,"sharedViewport":true,"relativeAccessibilityPaths":true,"editingInputV2":true,"editingConvention":"unknownBrowser"}\n',
    '\u001Eresync:{"scope":"images","ids":["png:queued"]}\n',
    "\u001Ekey:return:0\n",
  ]);
  bridge.dispose();
});

test("abnormal close reconnects with the handshake ahead of queued input", async () => {
  const sockets: FakeWebSocket[] = [];
  const bridge = new WebSocketSceneBridge({
    sceneId: "main",
    token: "test-token",
    baseURL: "http://127.0.0.1:9123/",
    webSocketFactory: () => {
      const socket = new FakeWebSocket();
      sockets.push(socket);
      return socket;
    },
    reconnectDelayMilliseconds: () => 0,
  });
  const frames: unknown[] = [];
  bridge.bindOutput({ presentSurface: (frame) => frames.push(frame) });

  sockets[0]!.open();
  bridge.updateRenderStyle({ fontSize: 20 });
  bridge.resize(100, 32, 9, 18);
  // Unsent input from the dead connection's epoch must be dropped, matching
  // the server's own refusal of stale-token bytes.
  sockets[0]!.readyState = 3;
  bridge.sendInput(encoder.encode("key:escape:0\n"));
  sockets[0]!.serverClose(1006);
  // Input arriving while disconnected belongs to the new epoch and flushes
  // after the handshake.
  bridge.sendInput(encoder.encode("key:return:0\n"));
  await new Promise((resolve) => setTimeout(resolve, 1));

  expect(sockets).toHaveLength(2);
  sockets[1]!.open();
  expect(sockets[1]!.sent.map((chunk) => decoder.decode(chunk))).toEqual([
    'caps:{"acceptsDeltaFrames":true,"styleAppend":true,"geometryRevisions":true,"sharedViewport":true,"relativeAccessibilityPaths":true,"editingInputV2":true,"editingConvention":"unknownBrowser"}\n',
    decoder.decode(encodeRenderStyleControlMessage({ fontSize: 20 })),
    "resize:100:32:9:18\n",
    "key:return:0\n",
  ]);

  // Output from the new connection flows into the bound sink.
  sockets[1]!.message(
    encoder.encode(
      'surface:{"version":4,"width":3,"height":1,"styles":[null],"rows":[[]]}\n',
    ),
  );
  await Bun.sleep(0);
  expect(frames).toHaveLength(1);

  bridge.dispose();
});

test("a normal closure is deliberate and does not reconnect", async () => {
  const sockets: FakeWebSocket[] = [];
  const bridge = new WebSocketSceneBridge({
    sceneId: "main",
    token: "test-token",
    baseURL: "http://127.0.0.1:9123/",
    webSocketFactory: () => {
      const socket = new FakeWebSocket();
      sockets.push(socket);
      return socket;
    },
    reconnectDelayMilliseconds: () => 0,
  });

  sockets[0]!.open();
  // The channel closes a superseded client (another tab attached) and a
  // shut-down server with code 1000; reconnecting would steal the session
  // back and ping-pong it between clients.
  sockets[0]!.serverClose(1000);
  await new Promise((resolve) => setTimeout(resolve, 1));

  expect(sockets).toHaveLength(1);
  bridge.dispose();
});

test("dispose cancels a pending reconnect", async () => {
  const sockets: FakeWebSocket[] = [];
  const bridge = new WebSocketSceneBridge({
    sceneId: "main",
    token: "test-token",
    baseURL: "http://127.0.0.1:9123/",
    webSocketFactory: () => {
      const socket = new FakeWebSocket();
      sockets.push(socket);
      return socket;
    },
    reconnectDelayMilliseconds: () => 0,
  });

  sockets[0]!.open();
  sockets[0]!.serverClose(1006);
  bridge.dispose();
  await new Promise((resolve) => setTimeout(resolve, 1));

  expect(sockets).toHaveLength(1);
});

test("repeated abnormal closes keep reconnecting with fresh handshakes", async () => {
  const sockets: FakeWebSocket[] = [];
  const bridge = new WebSocketSceneBridge({
    sceneId: "main",
    token: "test-token",
    baseURL: "http://127.0.0.1:9123/",
    webSocketFactory: () => {
      const socket = new FakeWebSocket();
      sockets.push(socket);
      return socket;
    },
    reconnectDelayMilliseconds: () => 0,
  });

  sockets[0]!.open();
  sockets[0]!.serverClose(1006);
  await new Promise((resolve) => setTimeout(resolve, 1));
  // The replacement socket dies before it ever opens (server still down).
  sockets[1]!.serverClose(1006);
  await new Promise((resolve) => setTimeout(resolve, 1));

  expect(sockets).toHaveLength(3);
  sockets[2]!.open();
  expect(decoder.decode(sockets[2]!.sent[0])).toBe(
    'caps:{"acceptsDeltaFrames":true,"styleAppend":true,"geometryRevisions":true,"sharedViewport":true,"relativeAccessibilityPaths":true,"editingInputV2":true,"editingConvention":"unknownBrowser"}\n',
  );
  // Exactly one capability declaration: each reconnect's handshake replaces
  // the previous attempt's queued one rather than stacking duplicates.
  expect(
    sockets[2]!.sent
      .map((chunk) => decoder.decode(chunk))
      .filter((message) => message.startsWith("caps:")),
  ).toHaveLength(1);

  bridge.dispose();
});

function payloadMissThenRepairChunk(epoch: number): string {
  const image = {
    id: "png:same-chunk",
    format: "png",
    bounds: [0, 0, 1, 1],
    visibleBounds: [0, 0, 1, 1],
    scalingMode: "stretch",
  };
  return (
    "\u001Esurface:" +
    JSON.stringify({
      version: 4,
      epoch,
      gen: 1,
      width: 2,
      height: 1,
      styles: [null],
      rows: [[]],
      images: [image],
    }) +
    "\n" +
    "\u001Esurface:" +
    JSON.stringify({
      version: 4,
      epoch,
      gen: 2,
      width: 2,
      height: 1,
      styles: [null],
      rows: [[]],
      images: [{ ...image, dataBase64: "QUJD" }],
    }) +
    "\n"
  );
}

function resyncMessages(socket: FakeWebSocket): string[] {
  return socket.sent
    .map((chunk) => decoder.decode(chunk))
    .filter((message) => message.startsWith("\u001Eresync:"));
}

test("delayed Blob conversion preserves wire order and cannot cross reconnect or disposal", async () => {
  const sockets: FakeWebSocket[] = [];
  const bridge = new WebSocketSceneBridge({
    sceneId: "main",
    token: "test",
    reconnectDelayMilliseconds: () => 0,
    webSocketFactory: () => {
      const socket = new FakeWebSocket();
      sockets.push(socket);
      return socket;
    },
  });
  const frames: number[] = [];
  let resets = 0;
  bridge.bindOutput({
    presentSurface: (frame) => frames.push(frame.geometryRevision!),
    resetSurfaceSession: () => resets++,
  });
  const record = (revision: number) =>
    encoder.encode(
      `\u001Esurface:${JSON.stringify({ version: 4, width: 1, height: 1, styles: [null], rows: [[]], geometryRevision: revision })}\n`,
    );
  let release!: (bytes: ArrayBuffer) => void;
  const delayed = new Blob([record(1)]);
  delayed.arrayBuffer = () =>
    new Promise((resolve) => {
      release = resolve;
    });
  sockets[0]!.open();
  sockets[0]!.message(delayed);
  sockets[0]!.message(record(2));
  await Bun.sleep(0);
  expect(frames).toEqual([]);
  release(record(1).buffer as ArrayBuffer);
  await Bun.sleep(0);
  expect(frames).toEqual([1, 2]);

  sockets[0]!.message(delayed);
  await Bun.sleep(0);
  sockets[0]!.serverClose(1006);
  await Bun.sleep(2);
  expect(resets).toBe(1);
  sockets[1]!.open();
  sockets[1]!.message(record(3));
  release(record(1).buffer as ArrayBuffer);
  await Bun.sleep(0);
  expect(frames).toEqual([1, 2, 3]);
  sockets[1]!.message(delayed);
  await Bun.sleep(0);
  bridge.dispose();
  release(record(4).buffer as ArrayBuffer);
  await Bun.sleep(0);
  expect(frames).toEqual([1, 2, 3]);
});
