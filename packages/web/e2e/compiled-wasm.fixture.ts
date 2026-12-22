import {
  BrowserWASIBridge,
  type BrowserWASIOutputSink,
  createWebHostApp,
  type HostWireFrame,
  type WebHostAppController,
} from "../dist/index.js";
import {
  collectWasmEngineProbeSignals,
  createWasmSceneRuntimeFactory,
  jspiConstructors,
  resolveWasmEngineCapabilities,
  resolveWasmExecutionMode,
  type WasmSceneFailure,
} from "../dist/wasi.js";

const capabilities = {
  ...resolveWasmEngineCapabilities(),
  signals: collectWasmEngineProbeSignals(),
  crossOriginIsolated,
  sharedArrayBuffer: typeof SharedArrayBuffer === "function",
  userAgent: navigator.userAgent,
};
const frames: Record<string, HostWireFrame> = {};
const frameCounts: Record<string, number> = {};
const errors: string[] = [];
function recordError(message: string) {
  errors.push(message.slice(0, 1024));
  if (errors.length > 64) errors.shift();
}
const failures: WasmSceneFailure[] = [];
const environments: Record<string, string>[] = [];
const demo = document.getElementById("scenes");
const sceneButtons =
  document.querySelectorAll<HTMLButtonElement>("button[data-scene]");
const runtimes: import("../dist/index.js").WebHostSceneRuntime[] = [];
const inputSent = new Map<number, number>();
const inputLatencies: number[] = [];
const painted = new Map<string, HostWireFrame>();
let measuring = false;
const heartbeats: number[] = [];
let lastHeartbeat = performance.now();
setInterval(() => {
  const now = performance.now();
  if (measuring) heartbeats.push(now - lastHeartbeat);
  lastHeartbeat = now;
}, 10);
let controller: WebHostAppController | undefined;
let disposed = false;
let jspiStarts = 0;
let jspiSettled = 0;
let animationFrame = 0;
const geometryTimings: {
  revision: number;
  sent: number;
  animationFrame: number;
  received?: number;
  painted?: number;
}[] = [];
const sentInputs: string[] = [];
// Only the compiled editing journey opts in. Keep the range and sequence
// numbers, never the content, clipboard, key, or target of an edit.
const editingTimings: {
  sequence: string;
  kind: string;
  sent: number;
  before?: [number, number];
  after?: [number, number];
  acknowledged?: number;
  accepted?: boolean;
  selection?: [number, number];
}[] = [];
let editingStart: number | undefined;

function observeEdit(text: string, frame?: HostWireFrame) {
  if (
    editingStart === undefined ||
    frame?.editingInputV2?.editor !== "textEditor"
  )
    return;
  const match = /^(textEdit2|key2):(.+)\n$/.exec(text.slice(1));
  if (!match) return;
  const { sequence, target, phase, command, anchor, head } = JSON.parse(
    match[2],
  );
  if (target !== frame.editingInputV2.target) return;
  editingTimings.push({
    sequence,
    kind: match[1] === "key2" ? "key" : (command ?? phase),
    sent: performance.now() - editingStart,
    before: frame.accessibilityTree?.find(
      (node) => node.actionTarget === target,
    )?.textSelection,
    after: anchor === undefined ? undefined : [anchor, head],
  });
  if (editingTimings.length > 64) editingTimings.shift();
}

function observeAnimationFrame() {
  animationFrame++;
  if (!disposed) requestAnimationFrame(observeAnimationFrame);
}
requestAnimationFrame(observeAnimationFrame);

// Observe the real export promise so teardown proves the WASM invocation
// returned, even after its bridge has been closed. Execution is unchanged.
const jspi = jspiConstructors();
if (jspi) {
  const promising = jspi.promising.bind(WebAssembly);
  jspi.promising = (fn) => {
    const invoke = promising(fn);
    return (...args) => {
      jspiStarts += 1;
      return invoke(...args).finally(() => {
        jspiSettled += 1;
      });
    };
  };
}

// Observe frames at the production bridge's output boundary. All records are
// produced by the compiled Swift app and presented by the real browser host.
class ObservedBridge extends BrowserWASIBridge {
  override bindOutput(sink: BrowserWASIOutputSink): void {
    const sceneId = this.environment.SWIFTTUI_SCENE;
    if (!sceneId) throw new Error("Missing WASI scene identifier");
    super.bindOutput({
      ...sink,
      presentSurface(frame, recovered) {
        const timing = geometryTimings.find(
          (item) => item.revision === frame.geometryRevision,
        );
        if (timing && timing.received === undefined)
          timing.received = performance.now();
        frames[sceneId] = frame;
        const editing = frame.editingInputV2;
        const pending = editingTimings.at(-1);
        if (
          editingStart !== undefined &&
          editing?.editor === "textEditor" &&
          pending &&
          pending.acknowledged === undefined &&
          editing.acknowledged === pending.sequence
        ) {
          pending.acknowledged = performance.now() - editingStart;
          pending.accepted = editing.accepted;
          pending.selection = frame.accessibilityTree?.find(
            (node) => node.actionTarget === editing.target,
          )?.textSelection;
        }
        frameCounts[sceneId] = (frameCounts[sceneId] ?? 0) + 1;
        const text = frame.rows
          .map((row) => row.map((cell) => cell[1]).join(""))
          .join("\n");
        const count = Number(/(?:Alpha|Deep) count (\d+)/.exec(text)?.[1]);
        const sent = inputSent.get(count);
        if (sent !== undefined) {
          inputLatencies.push(performance.now() - sent);
          inputSent.delete(count);
        }
        sink.presentSurface(frame, recovered);
      },
      writeError(message) {
        recordError(message);
        sink.writeError?.(message);
      },
      notifyRuntimeIssue(issue) {
        recordError(issue.description);
        sink.notifyRuntimeIssue?.(issue);
      },
    });
  }
}

const api = {
  startEditingTrace() {
    editingTimings.length = 0;
    editingStart = performance.now();
  },
  finishEditingTrace() {
    editingStart = undefined;
    return editingTimings;
  },
  probeVariants() {
    const actual = collectWasmEngineProbeSignals();
    const variants = [
      {
        ...actual,
        errorStack: "",
        errorHasGeckoFileName: false,
        errorHasJSCSourceURL: false,
      },
      {
        ...actual,
        errorStack: "fn@url:1:2",
        errorHasGeckoFileName: false,
        errorHasJSCSourceURL: false,
      },
      {
        ...actual,
        errorStack: "    at fn (url:1:2)",
        errorHasGeckoFileName: true,
        errorHasJSCSourceURL: true,
      },
    ].map(resolveWasmEngineCapabilities);
    return {
      actual,
      variants,
      autoWorker: resolveWasmExecutionMode("auto", capabilities, true),
      autoWithoutSAB: resolveWasmExecutionMode("auto", capabilities, false),
      forcedWorker: resolveWasmExecutionMode("worker", capabilities, false),
      forcedMain: resolveWasmExecutionMode("main-thread", capabilities, true),
    };
  },
  snapshot() {
    return {
      capabilities,
      ready: controller !== undefined,
      selectedSceneId: controller?.selectedSceneId,
      scenes: controller?.scenes.map((scene) => scene.id) ?? [],
      createdScenes: environments.map((env) => env.SWIFTTUI_SCENE),
      frames,
      frameCounts,
      errors,
      disposed,
      jspiStarts,
      jspiSettled,
      environments,
      failures,
      inputLatencies,
      heartbeats,
      paints: runtimes.map((r) => r.paintStatistics),
      geometry: runtimes.map((r) => r.geometrySnapshot),
      geometryTimings,
      sentInputs,
    };
  },
  async start(
    mode: "worker" | "main-thread" | "auto",
    scene = "alpha",
    environment?: Record<string, string>,
    assets: { wasm?: string; worker?: string } = {},
  ) {
    if (controller) throw new Error("The compiled WASM app is already started");
    controller = await createWebHostApp({
      mount: requiredElement("wasm-mount"),
      manifestUrl: new URL("/scene-manifest.json", location.href),
      initialSceneId: scene,
      // Only this demo has workload categories. Other fixture pages use the
      // built-in picker and the complete scene manifest.
      sceneNavigation: !demo,
      environment,
      bridgeFactory(options) {
        const bridge = new ObservedBridge({
          sceneId: options.sceneId,
          environment: options.environment,
          renderStyle: options.style,
          columns: 64,
          rows: 12,
        });
        environments.push(bridge.environment);
        if (environments.length > 64) environments.shift();
        return bridge;
      },
      sceneRuntimeFactory: (options) =>
        createWasmSceneRuntimeFactory(
          new URL(assets.wasm ?? "/app.wasm", location.href),
          {
            executionMode: mode,
            onFailure(failure) {
              failures.push(failure);
              if (failures.length > 4) failures.shift();
              const index = runtimes.findIndex(
                (runtime) => runtime.descriptor.id === failure.sceneId,
              );
              if (index >= 0) runtimes.splice(index, 1);
            },
            onRuntimeCreated: (runtime) => {
              runtimes.push(
                runtime as import("../dist/index.js").WebHostSceneRuntime,
              );
              // Test-only observation of the actual input routing boundary.
              // Forward every byte unchanged into the production shared queue.
              const observed = runtime as unknown as {
                onInput(chunk: Uint8Array): void;
              };
              const send = observed.onInput.bind(runtime);
              observed.onInput = (chunk) => {
                const text = new TextDecoder().decode(chunk);
                observeEdit(text, frames[options.descriptor.id]);
                // Input observations are diagnostics, not an editable-value log.
                sentInputs.push(
                  text.replace(
                    /(:(?:setValue|editText|selectText):text:|(?:textEdit2|clipboardResult2|key2):)[^\n]*/g,
                    "$1<redacted>",
                  ),
                );
                if (sentInputs.length > 256) sentInputs.shift();
                const revision = /^geometry:(\d+):/.exec(text.slice(1))?.[1];
                if (revision)
                  geometryTimings.push({
                    revision: Number(revision),
                    sent: performance.now(),
                    animationFrame,
                  });
                if (geometryTimings.length > 256) geometryTimings.shift();
                send(chunk);
              };
            },
            workerModuleURL: new URL(
              assets.worker ?? "/compiled-wasm-worker.js",
              location.href,
            ),
          },
        )({
          ...options,
          onSurfacePainted: ({ frame, paintedAt }) => {
            if (!frame) return;
            painted.set(options.descriptor.id, frame);
            const timing = geometryTimings.find(
              (item) => item.revision === frame.geometryRevision,
            );
            if (timing && timing.painted === undefined)
              timing.painted = paintedAt;
          },
        }),
    });
    updateNavigation();
  },
  // Text from the last frame actually painted, including a deferred paint.
  paintedText(scene: string) {
    return (
      painted
        .get(scene)
        ?.rows.map((row) => row.map((cell) => cell[1]).join(""))
        .join("\n") ?? ""
    );
  },
  setFontSize(fontSize: number) {
    for (const runtime of runtimes) runtime.setStyle({ fontSize });
  },
  setStyle(style: import("../dist/index.js").WebHostTerminalStyle) {
    for (const runtime of runtimes) runtime.setStyle(style);
  },
  async switchScene(scene: string) {
    await controller?.switchScene(scene);
    updateNavigation();
  },
  resizeMount(width: number, height: number) {
    const mount = requiredElement("wasm-mount");
    mount.style.width = `${width}px`;
    mount.style.height = `${height}px`;
    for (const runtime of runtimes) runtime.refreshGeometry();
  },
  beginSample() {
    inputLatencies.length = 0;
    heartbeats.length = 0;
    inputSent.clear();
    measuring = true;
    lastHeartbeat = performance.now();
  },
  endSample() {
    measuring = false;
  },
  markInput(count: number) {
    inputSent.set(count, performance.now());
  },
  suspend(value: boolean) {
    for (const runtime of runtimes) runtime.setDocumentVisible(!value);
  },
  async dispose() {
    await controller?.dispose();
    runtimes.length = 0;
    disposed = true;
    updateNavigation();
  },
};

declare global {
  interface Window {
    __compiledWasm: typeof api;
  }
}
window.__compiledWasm = api;

function requiredElement(id: string): HTMLElement {
  const element = document.getElementById(id);
  if (!element) throw new Error(`Missing WASM fixture element: ${id}`);
  return element;
}

let opening = false;
function updateNavigation() {
  if (!demo) return;
  for (const button of sceneButtons) {
    button.disabled = opening || disposed;
    const selected =
      !disposed && controller?.selectedSceneId === button.dataset.scene;
    button.setAttribute("aria-pressed", String(selected));
    const group = button.closest("details");
    if (group && selected) group.open = true;
  }
  (requiredElement("dispose") as HTMLButtonElement).disabled =
    !controller || disposed;
  requiredElement("reload").hidden = !disposed;
}

async function openScene(id: string) {
  if (opening || disposed) return;
  opening = true;
  updateNavigation();
  const feedback = document.getElementById("start-error");
  if (feedback) feedback.hidden = true;
  try {
    if (!["alpha", "beta", "deep"].includes(id)) api.resizeMount(960, 700);
    if (controller) await api.switchScene(id);
    else await api.start("worker", id);
  } catch (error) {
    recordError(String(error));
    if (feedback) feedback.hidden = false;
  } finally {
    opening = false;
    updateNavigation();
  }
}

requiredElement("dispose").onclick = () => void api.dispose();
const scene = new URLSearchParams(location.search).get("scene");
if (demo) {
  for (const button of sceneButtons) {
    button.onclick = () => void openScene(button.dataset.scene!);
  }
  if (
    scene &&
    [...sceneButtons].some((button) => button.dataset.scene === scene)
  ) {
    void openScene(scene);
  }
} else {
  for (const id of ["alpha", "beta"]) {
    requiredElement(id).onclick = () => void openScene(id);
  }
  requiredElement("start-accessibility").onclick = () =>
    void openScene(scene ?? "accessibility");
}
