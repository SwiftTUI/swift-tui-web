import { expect, test } from "bun:test";

import { createWebHostApp, type WebHostAppOptions } from "./WebHostApp.ts";
import type { WebHostSceneRuntimeOptions } from "./WebHostSceneRuntime.ts";
import type {
  ResolvedWebHostTerminalStyle,
  WebHostTerminalStyle,
} from "./WebHostTerminalStyle.ts";
import type { WebSocketSceneSocket } from "./WebSocketSceneBridge.ts";
import { BrowserWASIBridge } from "./wasi/BrowserWASIBridge.ts";

class FakeRuntime {
  readonly descriptorId: string;
  mountCount = 0;
  visible = false;
  styleUpdates: Array<WebHostTerminalStyle | ResolvedWebHostTerminalStyle> = [];
  disposed = false;

  constructor(descriptorId: string) {
    this.descriptorId = descriptorId;
  }

  async mount(): Promise<void> {
    this.mountCount += 1;
  }

  setVisible(visible: boolean): void {
    this.visible = visible;
  }

  setStyle(style: WebHostTerminalStyle | ResolvedWebHostTerminalStyle): void {
    this.styleUpdates.push(style);
  }

  resize(_columns: number, _rows: number): void {}

  writeOutput(_text: string): void {}

  sendInput(_chunk: Uint8Array): void {}

  documentVisible = true;

  setDocumentVisible(visible: boolean): void {
    this.documentVisible = visible;
  }

  dispose(): void {
    this.disposed = true;
  }
}

test("app controller switches scenes and propagates active styles", async () => {
  const runtimes = new Map<string, FakeRuntime>();
  const seenRuntimeOptions = new Map<string, WebHostSceneRuntimeOptions>();
  const mount = makeElement("div");
  const options: WebHostAppOptions = {
    mount: mount as unknown as HTMLElement,
    manifest: {
      defaultSceneId: "dashboard",
      scenes: [
        { id: "dashboard", title: "Dashboard", isDefault: true },
        { id: "controls", title: "Controls", isDefault: false },
      ],
    },
    style: {
      theme: {
        foreground: "#111111",
        background: "#f0f0f0",
        tint: "#0057b8",
        separator: "#cccccc",
        selection: "#ddeeff",
        placeholder: "#666666",
        link: "#0057b8",
        fill: "#f7f7f7",
        windowBackground: "#ffffff",
        success: "#1a7f37",
        warning: "#9a6700",
        danger: "#cf222e",
        info: "#0969da",
        muted: "#57606a",
      },
    },
    createElement: (tagName: string) =>
      makeElement(tagName) as unknown as HTMLElement,
    sceneRuntimeFactory: (runtimeOptions: WebHostSceneRuntimeOptions) => {
      const runtime = new FakeRuntime(runtimeOptions.descriptor.id);
      runtimes.set(runtimeOptions.descriptor.id, runtime);
      seenRuntimeOptions.set(runtimeOptions.descriptor.id, runtimeOptions);
      return runtime as unknown as never;
    },
  };

  const controller = await createWebHostApp(options);
  const dashboardRuntime = runtimes.get("dashboard");
  const dashboardOptions = seenRuntimeOptions.get("dashboard");

  expect(controller.selectedSceneId).toBe("dashboard");
  expect(dashboardOptions?.style.theme?.background).toBe("#f0f0f0");
  expect(dashboardRuntime?.visible).toBe(true);
  expect(dashboardRuntime?.mountCount).toBe(1);

  await controller.switchScene("controls");
  const controlsRuntime = runtimes.get("controls");

  expect(controller.selectedSceneId).toBe("controls");
  expect(dashboardRuntime?.visible).toBe(false);
  expect(controlsRuntime?.visible).toBe(true);
  expect(controlsRuntime?.mountCount).toBe(1);

  await controller.switchScene("dashboard");
  expect(runtimes.get("dashboard")).toBe(dashboardRuntime);
  expect(dashboardRuntime?.mountCount).toBe(1);

  controller.setStyle({
    cursorBlink: true,
  });

  expect(dashboardRuntime?.styleUpdates.at(-1)?.cursorBlink).toBe(true);
  expect(controlsRuntime?.styleUpdates.at(-1)?.cursorBlink).toBe(true);

  await controller.dispose();
  expect(dashboardRuntime?.disposed).toBe(true);
  expect(controlsRuntime?.disposed).toBe(true);
});

test("a failed session stays stopped across switches and only an explicit retry replaces it", async () => {
  const sessions: Array<{
    runtime: FakeRuntime;
    bridge: BrowserWASIBridge;
    fail: (summary: string) => void;
  }> = [];
  const controller = await createWebHostApp({
    mount: makeElement("div") as unknown as HTMLElement,
    createElement: (tag) => makeElement(tag) as unknown as HTMLElement,
    manifest: [
      { id: "alpha", isDefault: true },
      { id: "deep", isDefault: false },
    ],
    sceneRuntimeFactory(options) {
      const runtime = new FakeRuntime(options.descriptor.id);
      if (!options.onSceneFailure) throw new Error("Missing failure handler");
      sessions.push({
        runtime,
        bridge: options.bridge as BrowserWASIBridge,
        fail: options.onSceneFailure,
      });
      return runtime as never;
    },
  });
  await controller.switchScene("deep");
  await controller.switchScene("alpha");
  const [healthy, failed] = sessions;
  if (!healthy || !failed) throw new Error("Missing initial scene sessions");
  failed.fail("late failure in hidden scene");
  expect(failed.runtime.disposed).toBe(true);
  expect(failed.bridge.stdin.write("closed")).toBe(false);
  expect(healthy.runtime.visible).toBe(true);
  expect(healthy.runtime.disposed).toBe(false);
  await controller.retryScene(); // Does not disturb the active healthy scene.
  await controller.switchScene("deep");
  await controller.switchScene("alpha");
  await controller.switchScene("deep");
  expect(sessions).toHaveLength(2);
  expect(controller.selectedSceneId).toBe("deep");

  await Promise.all([controller.retryScene(), controller.retryScene()]);
  expect(sessions).toHaveLength(3);
  const replacement = sessions[2];
  if (!replacement) throw new Error("Missing replacement scene");
  expect(replacement.runtime.visible).toBe(true);
  expect(replacement.bridge).not.toBe(failed.bridge);
  failed.fail("late error from old worker");
  expect(replacement.runtime.disposed).toBe(false);
  await controller.switchScene("alpha");
  expect(healthy.runtime.mountCount).toBe(1);
  await controller.dispose();
  expect(replacement.runtime.disposed).toBe(true);
  expect(replacement.bridge.stdin.write("closed")).toBe(false);
  await expect(controller.retryScene()).rejects.toThrow("disposed");
});

test("a successful retry clears the failure panel even when a newer switch rejects", async () => {
  const panels = new Set<unknown>();
  const createElement = (tag: string) =>
    ({
      ...makeElement(tag),
      append() {},
      addEventListener() {},
      appendChild(panel: unknown) {
        panels.add(panel);
      },
      remove() {
        panels.delete(this);
      },
    }) as unknown as HTMLElement;
  const mount = makeElement("div");
  mount.ownerDocument = { createElement };
  const sessions: Array<{
    runtime: FakeRuntime;
    fail: (summary: string) => void;
  }> = [];
  let rejectRetry = false;
  const controller = await createWebHostApp({
    mount: mount as unknown as HTMLElement,
    createElement,
    accessibilitySettings: false,
    sceneNavigation: false,
    manifest: [
      { id: "alpha", isDefault: true },
      { id: "beta", isDefault: false },
    ],
    sceneRuntimeFactory({ descriptor: { id }, onSceneFailure }) {
      if (id === "beta") throw new Error("beta construction failed");
      if (rejectRetry) throw new Error("retry construction failed");
      if (!onSceneFailure) throw new Error("Missing failure handler");
      const runtime = new FakeRuntime(id);
      sessions.push({ runtime, fail: onSceneFailure });
      return runtime as never;
    },
  });

  sessions[0]?.fail("alpha stopped");
  expect(panels.size).toBe(1);
  rejectRetry = true;
  await expect(controller.retryScene()).rejects.toThrow(
    "retry construction failed",
  );
  expect(panels.size).toBe(1);
  rejectRetry = false;
  await Promise.all([
    controller.retryScene(),
    expect(controller.switchScene("beta")).rejects.toThrow(
      "beta construction failed",
    ),
  ]);
  expect(controller.selectedSceneId).toBe("alpha");
  expect(sessions[1]?.runtime.visible).toBe(true);
  expect(panels.size).toBe(0);
  await controller.dispose();
});

for (const phase of ["bridge", "runtime"] as const) {
  test(`disposal in the ${phase} factory cancels the pending mount`, async () => {
    const runtimes: FakeRuntime[] = [];
    const bridges: BrowserWASIBridge[] = [];
    const rejectRetry = false;
    const controller = await createWebHostApp({
      mount: makeElement("div") as unknown as HTMLElement,
      createElement: (tag) => makeElement(tag) as unknown as HTMLElement,
      manifest: [
        { id: "alpha", isDefault: true },
        { id: "beta", isDefault: false },
      ],
      bridgeFactory({ sceneId }) {
        const bridge = new BrowserWASIBridge({ sceneId, columns: 4, rows: 2 });
        bridges.push(bridge);
        if (phase === "bridge" && sceneId === "beta") void controller.dispose();
        return bridge;
      },
      sceneRuntimeFactory({ descriptor: { id } }) {
        const runtime = new FakeRuntime(id);
        runtimes.push(runtime);
        if (phase === "runtime" && id === "beta") void controller.dispose();
        return runtime as never;
      },
    });
    await controller.switchScene("beta");
    expect(runtimes.map((r) => r.mountCount)).toEqual(
      phase === "bridge" ? [1] : [1, 0],
    );
    expect(runtimes.every((r) => r.disposed)).toBe(true);
    expect(bridges.map((b) => b.stdin.write("closed"))).toEqual([false, false]);
  });
}

test("a throwing disposer cannot strand another scene or leave the host mounted", async () => {
  const runtimes: FakeRuntime[] = [];
  const mount = makeElement("div");
  let childCount = 0;
  mount.replaceChildren = (...children: unknown[]) => {
    childCount = children.length;
  };
  const controller = await createWebHostApp({
    mount: mount as unknown as HTMLElement,
    createElement: (tag) => makeElement(tag) as unknown as HTMLElement,
    manifest: [
      { id: "alpha", isDefault: true },
      { id: "beta", isDefault: false },
    ],
    sceneRuntimeFactory({ descriptor: { id } }) {
      const runtime = new FakeRuntime(id);
      if (id === "alpha")
        runtime.dispose = () => {
          throw new Error("broken disposer");
        };
      runtimes.push(runtime);
      return runtime as never;
    },
  });
  await controller.switchScene("beta");
  expect(childCount).toBe(1);
  await expect(controller.dispose()).rejects.toThrow("Scene disposal failed");
  expect(runtimes[1]?.disposed).toBe(true);
  expect(childCount).toBe(0);
});

test("mount rejection releases its bridge and cannot hide the current scene", async () => {
  const sessions: FakeRuntime[] = [];
  const bridges: BrowserWASIBridge[] = [];
  const controller = await createWebHostApp({
    mount: makeElement("div") as unknown as HTMLElement,
    createElement: (tag) => makeElement(tag) as unknown as HTMLElement,
    manifest: [
      { id: "alpha", isDefault: true },
      { id: "beta", isDefault: false },
    ],
    sceneRuntimeFactory(options) {
      const runtime = new FakeRuntime(options.descriptor.id);
      sessions.push(runtime);
      bridges.push(options.bridge as BrowserWASIBridge);
      if (sessions.length === 2)
        runtime.mount = async () => {
          throw new Error("mount rejected");
        };
      return runtime as never;
    },
  });
  await expect(controller.switchScene("beta")).rejects.toThrow(
    "mount rejected",
  );
  expect(controller.selectedSceneId).toBe("alpha");
  expect(sessions[0]?.visible).toBe(true);
  expect(sessions[1]?.disposed).toBe(true);
  expect(bridges[1]?.stdin.write("closed")).toBe(false);
  await controller.switchScene("beta");
  expect(sessions).toHaveLength(3);
  expect(sessions[2]?.visible).toBe(true);
  await controller.dispose();
});

test("concurrent switches share a pending mount and keep the latest selection", async () => {
  const gate = Promise.withResolvers<void>();
  const sessions: FakeRuntime[] = [];
  const controller = await createWebHostApp({
    mount: makeElement("div") as unknown as HTMLElement,
    createElement: (tag) => makeElement(tag) as unknown as HTMLElement,
    manifest: [
      { id: "alpha", isDefault: true },
      { id: "beta", isDefault: false },
    ],
    sceneRuntimeFactory({ descriptor: { id } }) {
      const runtime = new FakeRuntime(id);
      sessions.push(runtime);
      if (id === "beta") runtime.mount = () => gate.promise;
      return runtime as never;
    },
  });
  const first = controller.switchScene("beta");
  const second = controller.switchScene("beta");
  await controller.switchScene("alpha");
  gate.resolve();
  await Promise.all([first, second]);
  expect(sessions).toHaveLength(2);
  expect(controller.selectedSceneId).toBe("alpha");
  expect(sessions[0]?.visible).toBe(true);
  expect(sessions[1]?.visible).toBe(false);
  await controller.dispose();
});

test("app accepts existing custom bridges without the optional image recovery seam", async () => {
  const mount = makeElement("div");
  let runtimeOptions: WebHostSceneRuntimeOptions | undefined;
  const bridge = {
    bindOutput: () => {},
    resize: () => {},
    updateRenderStyle: () => {},
    sendInput: () => {},
    dispose: () => {},
  };
  const controller = await createWebHostApp({
    mount: mount as unknown as HTMLElement,
    manifest: {
      defaultSceneId: "main",
      scenes: [{ id: "main", title: "Main", isDefault: true }],
    },
    bridgeFactory: () => bridge,
    createElement: (tagName: string) =>
      makeElement(tagName) as unknown as HTMLElement,
    sceneRuntimeFactory: (options) => {
      runtimeOptions = options;
      return new FakeRuntime(options.descriptor.id) as unknown as never;
    },
  });

  expect(runtimeOptions?.bridge).toBe(bridge);
  expect(runtimeOptions?.bridge?.requestImagePayloads).toBeUndefined();
  await controller.dispose();
});

test("app host frame contains padding within its mount", async () => {
  const mount = makeElement("main");
  mount.style.width = "640px";
  mount.style.height = "240px";
  let sceneRoot: ReturnType<typeof makeElement> | undefined;
  const controller = await createWebHostApp({
    mount: mount as unknown as HTMLElement,
    manifest: {
      defaultSceneId: "main",
      scenes: [{ id: "main", title: "Main", isDefault: true }],
    },
    createElement: (tagName: string) => {
      sceneRoot = makeElement(tagName);
      return sceneRoot as unknown as HTMLElement;
    },
    sceneRuntimeFactory: (options) =>
      new FakeRuntime(options.descriptor.id) as unknown as never,
  });

  const mountStyle = mount.style as Record<string, string>;
  const sceneStyle = sceneRoot?.style as Record<string, string>;
  expect(mountStyle.boxSizing).toBe("border-box");
  expect(mountStyle.width).toBe("640px");
  expect(mountStyle.height).toBe("240px");
  expect(mountStyle.overflow).toBe("hidden");
  expect(mountStyle.padding).toBe("1rem");
  expect(sceneStyle.boxSizing).toBe("border-box");
  expect(sceneStyle.width).toBe("100%");
  expect(sceneStyle.height).toBe("100%");
  expect(sceneStyle.overflow).toBe("hidden");
  expect(sceneStyle.display).toBe("block");
  expect(sceneStyle.justifyContent).toBeUndefined();

  await controller.dispose();
});

test("the resizable scene frame centers the scene root and reaches each runtime", async () => {
  const mount = makeElement("main");
  let sceneRoot: ReturnType<typeof makeElement> | undefined;
  let runtimeOptions: WebHostSceneRuntimeOptions | undefined;
  const controller = await createWebHostApp({
    mount: mount as unknown as HTMLElement,
    manifest: {
      defaultSceneId: "main",
      scenes: [{ id: "main", title: "Main", isDefault: true }],
    },
    sceneFrame: "resizable",
    createElement: (tagName: string) => {
      sceneRoot = makeElement(tagName);
      return sceneRoot as unknown as HTMLElement;
    },
    sceneRuntimeFactory: (options) => {
      runtimeOptions = options;
      return new FakeRuntime(options.descriptor.id) as unknown as never;
    },
  });

  const sceneStyle = sceneRoot?.style as Record<string, string>;
  expect(sceneStyle.display).toBe("flex");
  expect(sceneStyle.justifyContent).toBe("center");
  expect(sceneStyle.alignItems).toBe("flex-start");
  expect(runtimeOptions?.sceneFrame).toBe("resizable");

  await controller.dispose();
});

test("app controller forwards paintScheduling to each scene runtime", async () => {
  const mount = makeElement("main");
  const forwarded: Array<WebHostSceneRuntimeOptions["paintScheduling"]> = [];
  for (const paintScheduling of ["synchronous", undefined] as const) {
    const controller = await createWebHostApp({
      mount: mount as unknown as HTMLElement,
      manifest: {
        defaultSceneId: "main",
        scenes: [{ id: "main", title: "Main", isDefault: true }],
      },
      ...(paintScheduling === undefined ? {} : { paintScheduling }),
      createElement: (tagName: string) =>
        makeElement(tagName) as unknown as HTMLElement,
      sceneRuntimeFactory: (options) => {
        forwarded.push(options.paintScheduling);
        return new FakeRuntime(options.descriptor.id) as unknown as never;
      },
    });
    await controller.dispose();
  }

  // Unset is forwarded as such, so the runtime resolves the global animation frame.
  expect(forwarded).toEqual(["synchronous", undefined]);
});

test("app controller uses the embedded WebSocket bridge when configured", async () => {
  const socket = new FakeSocket();
  let socketURL = "";
  let runtimeOptions: WebHostSceneRuntimeOptions | undefined;
  const mount = makeElement("div");

  const controller = await createWebHostApp({
    mount: mount as unknown as HTMLElement,
    manifest: {
      defaultSceneId: "main",
      scenes: [{ id: "main", title: "Main", isDefault: true }],
    },
    embeddedHost: {
      token: "test-token",
      webSocketBaseURL: "http://127.0.0.1:9123/",
      webSocketFactory: (url) => {
        socketURL = String(url);
        return socket;
      },
    },
    createElement: (tagName: string) =>
      makeElement(tagName) as unknown as HTMLElement,
    sceneRuntimeFactory: (options: WebHostSceneRuntimeOptions) => {
      runtimeOptions = options;
      return new FakeRuntime(options.descriptor.id) as unknown as never;
    },
  });

  expect(socketURL).toBe("ws://127.0.0.1:9123/ws/scene/main?token=test-token");

  socket.open();
  runtimeOptions?.onInput(new TextEncoder().encode("input-record"));
  // The bridge's capability declaration always flushes first on open.
  expect(new TextDecoder().decode(socket.sent[0])).toBe(
    '\u001Ecaps:{"acceptsDeltaFrames":true,"styleAppend":true,"geometryRevisions":true,"sharedViewport":true,"relativeAccessibilityPaths":true,"editingInputV2":true,"editingConvention":"unknownBrowser"}\n',
  );
  expect(new TextDecoder().decode(socket.sent[1])).toBe("input-record");

  await controller.dispose();
  expect(socket.closed).toBe(true);
});

function makeElement(tagName: string): Record<string, unknown> {
  return {
    tagName,
    className: "",
    dataset: {},
    hidden: false,
    style: {},
    replaceChildren: () => {},
    appendChild: () => {},
    remove: () => {},
    hasAttribute: () => false,
    setAttribute: () => {},
  };
}

class FakeSocket implements WebSocketSceneSocket {
  binaryType: BinaryType = "blob";
  readyState = 0;
  readonly sent: Uint8Array[] = [];
  closed = false;

  private readonly listeners = new Map<string, Set<(event: unknown) => void>>();

  send(data: string | ArrayBufferLike | Blob | ArrayBufferView): void {
    if (typeof data === "string") {
      this.sent.push(new TextEncoder().encode(data));
    } else if (data instanceof Uint8Array) {
      this.sent.push(new Uint8Array(data));
    } else if (data instanceof ArrayBuffer) {
      this.sent.push(new Uint8Array(data));
    } else if (ArrayBuffer.isView(data)) {
      this.sent.push(
        new Uint8Array(data.buffer, data.byteOffset, data.byteLength),
      );
    }
  }

  close(): void {
    this.closed = true;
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
    for (const listener of this.listeners.get("open") ?? []) {
      listener({});
    }
  }
}

test("app controller forwards document visibility to every scene runtime", async () => {
  const runtimes = new Map<string, FakeRuntime>();
  const seenRuntimeOptions = new Map<string, WebHostSceneRuntimeOptions>();
  const listeners = new Set<() => void>();
  const visibilityDocument = {
    hidden: false,
    addEventListener: (_type: "visibilitychange", listener: () => void) => {
      listeners.add(listener);
    },
    removeEventListener: (_type: "visibilitychange", listener: () => void) => {
      listeners.delete(listener);
    },
  };
  const mount = makeElement("div");

  const controller = await createWebHostApp({
    mount: mount as unknown as HTMLElement,
    manifest: {
      defaultSceneId: "dashboard",
      scenes: [
        { id: "dashboard", title: "Dashboard", isDefault: true },
        { id: "controls", title: "Controls", isDefault: false },
      ],
    },
    createElement: (tagName: string) =>
      makeElement(tagName) as unknown as HTMLElement,
    sceneRuntimeFactory: (runtimeOptions: WebHostSceneRuntimeOptions) => {
      const runtime = new FakeRuntime(runtimeOptions.descriptor.id);
      runtimes.set(runtimeOptions.descriptor.id, runtime);
      seenRuntimeOptions.set(runtimeOptions.descriptor.id, runtimeOptions);
      return runtime as unknown as never;
    },
    visibilityDocument,
  });

  expect(listeners.size).toBe(1);
  expect(runtimes.get("dashboard")?.documentVisible).toBe(true);
  expect(
    seenRuntimeOptions.get("dashboard")?.suspendWhenHidden,
  ).toBeUndefined();

  visibilityDocument.hidden = true;
  for (const listener of [...listeners]) {
    listener();
  }
  expect(runtimes.get("dashboard")?.documentVisible).toBe(false);

  // A runtime created while the document is hidden learns that immediately.
  await controller.switchScene("controls");
  expect(runtimes.get("controls")?.documentVisible).toBe(false);

  visibilityDocument.hidden = false;
  for (const listener of [...listeners]) {
    listener();
  }
  expect(runtimes.get("dashboard")?.documentVisible).toBe(true);
  expect(runtimes.get("controls")?.documentVisible).toBe(true);

  await controller.dispose();
  expect(listeners.size).toBe(0);
});

test("app controller forwards suspendHiddenScenes to runtime options", async () => {
  const seenRuntimeOptions = new Map<string, WebHostSceneRuntimeOptions>();
  const mount = makeElement("div");

  const controller = await createWebHostApp({
    mount: mount as unknown as HTMLElement,
    manifest: {
      defaultSceneId: "main",
      scenes: [{ id: "main", title: "Main", isDefault: true }],
    },
    createElement: (tagName: string) =>
      makeElement(tagName) as unknown as HTMLElement,
    sceneRuntimeFactory: (runtimeOptions: WebHostSceneRuntimeOptions) => {
      seenRuntimeOptions.set(runtimeOptions.descriptor.id, runtimeOptions);
      return new FakeRuntime(runtimeOptions.descriptor.id) as unknown as never;
    },
    suspendHiddenScenes: false,
  });

  expect(seenRuntimeOptions.get("main")?.suspendWhenHidden).toBe(false);
  await controller.dispose();
});
