import { BrowserWASIBridge, WebHostSceneRuntime } from "../dist/index.js";

document.body.replaceChildren();
const runtimes: {
  runtime: WebHostSceneRuntime;
  mount: HTMLElement;
  bridge: BrowserWASIBridge;
  inputs: string[];
  painted: () => string | undefined;
}[] = [];
const api = {
  acknowledge(id: number) {
    runtimes[id]!.bridge.stdout.write(
      `\u001esurface:${JSON.stringify({ version: 4, geometryRevision: 0, width: 1, height: 1, styles: [null], rows: [[]] })}\n`,
    );
  },
  requested(id: number) {
    const message = runtimes[id]!.inputs.filter((input) =>
      input.startsWith("\u001egeometry:"),
    ).at(-1);
    if (!message) throw new Error("No geometry request received");
    const [, revision, columns, rows, cellWidth, cellHeight] = message
      .trim()
      .split(":")
      .map(Number);
    return {
      revision: revision!,
      columns: columns!,
      rows: rows!,
      cellWidth: cellWidth!,
      cellHeight: cellHeight!,
    };
  },
  presentGeometry(
    id: number,
    request: { revision: number; columns: number; rows: number },
    text: string,
  ) {
    runtimes[id]!.bridge.stdout.write(
      `\u001esurface:${JSON.stringify({
        version: 4,
        geometryRevision: request.revision,
        width: request.columns,
        height: request.rows,
        styles: [null],
        rows: Array.from({ length: request.rows }, () =>
          Array.from({ length: request.columns }, (_, x) => [x, text, 1, 0]),
        ),
        accessibilityTree: [
          { id: "/button", role: "button", label: text, rect: [0, 0, 2, 1] },
        ],
      })}\n`,
    );
  },
  async create(hidden = false, sceneFrame: "fill" | "resizable" = "fill") {
    const mount = document.createElement("div");
    mount.style.cssText = `width:2800.5px;height:400.25px;${hidden ? "display:none" : ""}`;
    document.body.append(mount);
    const id = runtimes.length;
    const bridge = new BrowserWASIBridge({
      sceneId: `geometry-${id}`,
      columns: 201,
      rows: 8,
    });
    const inputs: string[] = [];
    mount.addEventListener(
      "pointerdown",
      (event) => inputs.push(`client:${event.clientX}:${event.clientY}`),
      true,
    );
    bridge.stdin.subscribe((data) => {
      inputs.push(new TextDecoder().decode(data));
    });
    const resize = bridge.resize.bind(bridge);
    bridge.resize = (...args) => {
      inputs.push(`resize:${args.join(":")}`);
      resize(...args);
    };
    let painted: string | undefined;
    const runtime = new WebHostSceneRuntime({
      mount,
      descriptor: { id: `geometry-${id}`, isDefault: true },
      style: { fontSize: 16 },
      bridge,
      sceneFrame,
      onSurfacePainted: ({ frame }) => {
        painted = frame?.rows[0]?.[0]?.[1];
      },
      onInput: (data) => inputs.push(new TextDecoder().decode(data)),
      synchronizeAccessibilityFocus: false,
    });
    runtimes.push({ mount, runtime, bridge, inputs, painted: () => painted });
    await runtime.mount();
    runtime.setVisible(true);
    return id;
  },
  present(id: number) {
    const { bridge, runtime } = runtimes[id]!;
    const geometry = runtime.geometrySnapshot;
    const width = geometry?.columns ?? 201,
      height = Math.min(8, geometry?.rows ?? 8);
    bridge.stdout.write(
      `\u001esurface:${JSON.stringify({ version: 4, width, height, styles: [null], rows: Array.from({ length: height }, () => Array.from({ length: width }, (_, x) => [x, "W", 1, 0])), accessibilityTree: [{ id: "/hit-target", role: "button", label: "Geometry target", rect: [1, 2, 1, 1] }] })}\n`,
    );
  },
  state(id: number) {
    const { runtime, inputs, painted } = runtimes[id]!;
    return {
      geometry: runtime.geometrySnapshot,
      inputs: [...inputs],
      painted: painted(),
      busy: runtime.terminalMount.getAttribute("aria-busy"),
    };
  },
  style(id: number, css: string, terminalCSS = "") {
    const { mount, runtime } = runtimes[id]!;
    mount.style.cssText = css;
    if (terminalCSS) runtime.terminalMount.style.cssText += terminalCSS;
    runtime.refreshGeometry();
  },
  async settle() {
    await new Promise(requestAnimationFrame);
    await new Promise(requestAnimationFrame);
  },
  setFont(id: number, fontSize: number) {
    runtimes[id]!.runtime.setStyle({ fontSize });
  },
  clientPoint(id: number, x: number, y: number) {
    const { mount } = runtimes[id]!;
    const surface = mount.querySelector("canvas.webhost-scene__surface")!;
    const rect = surface.getBoundingClientRect();
    const g = runtimes[id]!.runtime.geometrySnapshot!;
    return {
      x: rect.left + x * g.cellWidth * g.content.scaleX,
      y: rect.top + y * g.cellHeight * g.content.scaleY,
    };
  },
};
window.canvasGeometry = api;
declare global {
  interface Window {
    canvasGeometry: typeof api;
  }
}
