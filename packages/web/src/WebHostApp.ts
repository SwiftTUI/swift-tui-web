import { maximumDiagnosticText } from "./DiagnosticText.ts";
import type { WebHostPaintScheduling } from "./SurfacePaintScheduler.ts";
import {
  createWebHostAccessibilitySettings,
  readWebHostAccessibilityPreferences,
} from "./WebHostAccessibilitySettings.ts";
import {
  loadWebHostSceneManifest,
  normalizeWebHostSceneManifest,
  type WebHostSceneDescriptor,
  type WebHostSceneManifest,
  type WebHostSceneManifestSource,
} from "./WebHostSceneManifest.ts";
import {
  type WebHostSceneBridge,
  type WebHostSceneFrameMode,
  WebHostSceneRuntime,
  type WebHostSceneRuntimeOptions,
} from "./WebHostSceneRuntime.ts";
import {
  mergeWebHostTerminalStyle,
  normalizeWebHostTerminalStyle,
  type ResolvedWebHostTerminalStyle,
  type WebHostTerminalStyle,
} from "./WebHostTerminalStyle.ts";
import {
  WebSocketSceneBridge,
  type WebSocketSceneBridgeOptions,
} from "./WebSocketSceneBridge.ts";
import { BrowserWASIBridge } from "./wasi/BrowserWASIBridge.ts";

export interface WebHostEmbeddedHostConfig {
  token: string;
  webSocketBaseURL?: string | URL;
  webSocketFactory?: WebSocketSceneBridgeOptions["webSocketFactory"];
}

export interface WebHostBridgeFactoryOptions {
  sceneId: string;
  descriptor: WebHostSceneDescriptor;
  style: WebHostTerminalStyle;
  environment?: Record<string, string>;
}

export type WebHostBridgeFactory = (
  options: WebHostBridgeFactoryOptions,
) => WebHostSceneBridge;

/**
 * The slice of `Document` the app controller needs to track page visibility.
 * Injectable for tests and non-browser hosts; defaults to the global
 * `document` when one exists.
 */
export interface WebHostVisibilityDocument {
  readonly hidden: boolean;
  addEventListener(type: "visibilitychange", listener: () => void): void;
  removeEventListener(type: "visibilitychange", listener: () => void): void;
}

export interface WebHostAppOptions {
  mount: HTMLElement;
  manifest?: WebHostSceneManifestSource;
  manifestUrl?: string | URL;
  initialSceneId?: string;
  style?: WebHostTerminalStyle;
  environment?: Record<string, string>;
  embeddedHost?: WebHostEmbeddedHostConfig;
  bridgeFactory?: WebHostBridgeFactory;
  createElement?: (tagName: string) => HTMLElement;
  sceneRuntimeFactory?: (
    options: WebHostSceneRuntimeOptions,
  ) => WebHostSceneRuntime;
  /**
   * Whether scenes that cannot be seen — background scenes after a switch,
   * or every scene while the document is hidden — suspend their apps (run
   * loop parked, monotonic clock frozen) instead of burning CPU. Forwarded to
   * each scene runtime as `suspendWhenHidden`. Defaults to `true`.
   */
  suspendHiddenScenes?: boolean;
  /** Visibility source override; defaults to the global `document`. */
  visibilityDocument?: WebHostVisibilityDocument;
  /**
   * How scene elements occupy the mount. `"fill"` (default) keeps the
   * embedding contract — every scene stretches to 100% of the mount in both
   * directions with no resize affordance. `"resizable"` renders the
   * standalone WebHost page's frame instead: a centered, user-resizable card
   * that starts at 80% of the mount. Forwarded to each scene runtime as
   * `sceneFrame`. See {@link WebHostSceneFrameMode}.
   */
  sceneFrame?: WebHostSceneFrameMode;
  /**
   * How every scene runtime schedules its paints: through the global
   * `requestAnimationFrame` by default, coalescing the frames of one animation
   * frame into one paint; an explicit animation-frame pair; or
   * `"synchronous"` to paint each frame as it arrives. Forwarded to each scene
   * runtime as `paintScheduling`. See {@link WebHostPaintScheduling}.
   */
  paintScheduling?: WebHostPaintScheduling;
  /** Native preference controls, enabled by default. Disable only when the embedding supplies its own. */
  accessibilitySettings?: boolean;
  /** Show the built-in selector for multiple scenes. Disable when the embedding supplies navigation. */
  sceneNavigation?: boolean;
}

export interface WebHostAppController {
  scenes: WebHostSceneDescriptor[];
  selectedSceneId: string;
  switchScene(id: string): Promise<void>;
  /** Recreate the selected failed scene. A healthy or already retrying scene is left alone. */
  retryScene(): Promise<void>;
  setStyle(style: WebHostTerminalStyle): void;
  dispose(): Promise<void>;
}

type RuntimeFactory = (
  options: WebHostSceneRuntimeOptions,
) => WebHostSceneRuntime;

interface SceneSession {
  ready: Promise<void>;
  bridge?: WebHostSceneBridge;
  runtime?: WebHostSceneRuntime;
}

interface SceneFailure {
  summary: string;
  previousOutput?: string;
}

export async function createWebHostApp(
  options: WebHostAppOptions,
): Promise<WebHostAppController> {
  const manifest = await resolveManifest(options);
  const controller = new InternalWebHostAppController({
    mount: options.mount,
    manifest,
    style: options.style,
    environment: options.environment,
    embeddedHost: options.embeddedHost,
    bridgeFactory: options.bridgeFactory,
    initialSceneId: options.initialSceneId,
    createElement: options.createElement,
    sceneRuntimeFactory:
      options.sceneRuntimeFactory ??
      ((runtimeOptions) => new WebHostSceneRuntime(runtimeOptions)),
    suspendHiddenScenes: options.suspendHiddenScenes,
    visibilityDocument:
      options.visibilityDocument ?? defaultVisibilityDocument(),
    sceneFrame: options.sceneFrame,
    paintScheduling: options.paintScheduling,
    accessibilitySettings: options.accessibilitySettings,
    sceneNavigation: options.sceneNavigation,
  });
  try {
    await controller.initialize();
  } catch (error) {
    await controller.dispose();
    throw error;
  }
  return controller;
}

class InternalWebHostAppController implements WebHostAppController {
  readonly scenes: WebHostSceneDescriptor[];
  selectedSceneId: string;

  private readonly mount: HTMLElement;
  private readonly sceneRoot: HTMLElement;
  private style: ResolvedWebHostTerminalStyle;
  private readonly environment?: Record<string, string>;
  private readonly embeddedHost?: WebHostEmbeddedHostConfig;
  private readonly bridgeFactory?: WebHostBridgeFactory;
  private readonly sceneRuntimeFactory: RuntimeFactory;
  private readonly sessions = new Map<string, SceneSession>();
  private readonly failures = new Map<string, SceneFailure>();
  private failurePanel?: HTMLElement;
  private selection = 0;
  private readonly suspendHiddenScenes?: boolean;
  private readonly sceneFrame: WebHostSceneFrameMode;
  private readonly paintScheduling?: WebHostPaintScheduling;
  private readonly visibilityDocument?: WebHostVisibilityDocument;
  private detachVisibilityListener?: () => void;
  private disposed = false;
  private sceneNavigation?: HTMLSelectElement;
  private accessibilitySettings?: ReturnType<
    typeof createWebHostAccessibilitySettings
  >;

  constructor(options: {
    mount: HTMLElement;
    manifest: WebHostSceneManifest;
    style?: WebHostTerminalStyle;
    environment?: Record<string, string>;
    embeddedHost?: WebHostEmbeddedHostConfig;
    bridgeFactory?: WebHostBridgeFactory;
    initialSceneId?: string;
    createElement?: (tagName: string) => HTMLElement;
    sceneRuntimeFactory: RuntimeFactory;
    suspendHiddenScenes?: boolean;
    visibilityDocument?: WebHostVisibilityDocument;
    sceneFrame?: WebHostSceneFrameMode;
    paintScheduling?: WebHostPaintScheduling;
    accessibilitySettings?: boolean;
    sceneNavigation?: boolean;
  }) {
    this.mount = options.mount;
    const settingsEnabled = options.accessibilitySettings ?? true;
    const initialStyle = {
      ...options.style,
      ...(settingsEnabled ? readWebHostAccessibilityPreferences() : {}),
    };
    this.style = normalizeWebHostTerminalStyle(initialStyle);
    this.environment = options.environment;
    this.embeddedHost = options.embeddedHost;
    this.bridgeFactory = options.bridgeFactory;
    this.sceneRuntimeFactory = options.sceneRuntimeFactory;
    this.suspendHiddenScenes = options.suspendHiddenScenes;
    this.sceneFrame = options.sceneFrame ?? "fill";
    this.paintScheduling = options.paintScheduling;
    this.visibilityDocument = options.visibilityDocument;
    this.scenes = options.manifest.scenes;
    this.selectedSceneId =
      options.initialSceneId &&
      options.manifest.scenes.some(
        (scene) => scene.id === options.initialSceneId,
      )
        ? options.initialSceneId
        : (options.manifest.scenes.find(
            (scene) => scene.id === options.manifest.defaultSceneId,
          )?.id ?? options.manifest.defaultSceneId);

    this.sceneRoot = (options.createElement ?? defaultCreateElement)("div");
    this.sceneRoot.className = "webhost-scene-root";
    this.sceneRoot.style.boxSizing = "border-box";
    this.sceneRoot.style.width = "100%";
    this.sceneRoot.style.height = "100%";
    this.sceneRoot.style.minWidth = "0";
    this.sceneRoot.style.minHeight = "0";
    this.sceneRoot.style.overflow = "hidden";
    // Flex centering only frames the standalone resizable card; embedded
    // fill scenes stretch over the whole root, so block flow suffices.
    if (this.sceneFrame === "resizable") {
      this.sceneRoot.style.display = "flex";
      this.sceneRoot.style.justifyContent = "center";
      this.sceneRoot.style.alignItems = "flex-start";
    } else {
      this.sceneRoot.style.display = "block";
    }
    const document = this.mount.ownerDocument;
    const showNavigation =
      this.scenes.length > 1 && (options.sceneNavigation ?? true);
    if (document && (settingsEnabled || showNavigation)) {
      const appRoot = document.createElement("div");
      appRoot.className = "webhost-app";
      Object.assign(appRoot.style, {
        display: "flex",
        flexDirection: "column",
        width: "100%",
        height: "100%",
        minHeight: "0",
      });
      if (showNavigation) {
        const label = document.createElement("label");
        label.textContent = "Scene ";
        const select = document.createElement("select");
        select.setAttribute("aria-label", "Scene");
        for (const scene of this.scenes) {
          const option = document.createElement("option");
          option.value = scene.id;
          option.textContent = scene.title ?? scene.id;
          select.append(option);
        }
        select.value = this.selectedSceneId;
        const status = document.createElement("span");
        status.setAttribute("role", "status");
        select.addEventListener("change", async () => {
          select.disabled = true;
          status.textContent = "";
          try {
            await this.switchScene(select.value);
          } catch {
            select.value = this.selectedSceneId;
            status.textContent =
              "Unable to open this scene. Try selecting it again.";
          } finally {
            select.disabled = false;
            if (!this.disposed) select.focus({ preventScroll: true });
          }
        });
        this.sceneNavigation = select;
        label.append(select, status);
        appRoot.append(label);
      }
      if (settingsEnabled) {
        this.accessibilitySettings = createWebHostAccessibilitySettings(
          document,
          this.style,
          (preferences) => this.setStyle(preferences),
        );
        appRoot.append(this.accessibilitySettings.element);
      }
      this.sceneRoot.style.flex = "1 1 auto";
      appRoot.append(this.sceneRoot);
      this.mount.replaceChildren(appRoot);
    } else {
      this.mount.replaceChildren(this.sceneRoot);
    }
    this.applyHostFrameStyle();
  }

  async initialize(): Promise<void> {
    this.installVisibilityListener();
    await this.switchScene(this.selectedSceneId);
  }

  async switchScene(id: string): Promise<void> {
    if (this.disposed) throw new Error("SwiftTUI host is disposed");
    const descriptor = this.scenes.find((scene) => scene.id === id);
    if (!descriptor) {
      throw new Error(`Unknown scene: ${id}`);
    }

    // Keep the previous scene usable if construction rejects. A slow mount
    // cannot override a newer selection or revive a disposed controller.
    const selection = ++this.selection;
    if (!this.failures.has(id)) await this.ensureRuntime(descriptor);
    if (this.disposed || selection !== this.selection) return;
    this.selectedSceneId = id;
    if (this.sceneNavigation) this.sceneNavigation.value = id;
    for (const [sceneId, { runtime }] of this.sessions) {
      runtime?.setVisible(sceneId === id);
    }
    this.showFailure();
  }

  async retryScene(): Promise<void> {
    if (this.disposed) throw new Error("SwiftTUI host is disposed");
    const id = this.selectedSceneId;
    const failure = this.failures.get(id);
    if (!failure) return;
    this.failures.delete(id);
    // A newer switch can supersede this retry and then reject, leaving
    // the replacement visible without either switch updating the panel.
    this.showFailure();
    try {
      await this.switchScene(id);
    } catch (error) {
      if (!this.disposed && !this.failures.has(id)) {
        this.failures.set(id, failure);
        if (this.selectedSceneId === id) this.showFailure();
      }
      throw error;
    }
  }

  setStyle(style: WebHostTerminalStyle): void {
    if (this.disposed) return;
    const merged = mergeWebHostTerminalStyle(this.style, style);
    this.style = merged;
    this.accessibilitySettings?.update(this.style);

    for (const { runtime } of this.sessions.values()) {
      runtime?.setStyle(this.style);
    }
    this.applyHostFrameStyle();
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    this.detachVisibilityListener?.();
    this.detachVisibilityListener = undefined;
    const errors: unknown[] = [];
    for (const id of this.sessions.keys()) {
      try {
        this.releaseSession(id);
      } catch (error) {
        // A custom runtime must not strand the workers of other scenes.
        errors.push(error);
      }
    }
    this.failures.clear();
    this.failurePanel = undefined;
    this.mount.replaceChildren();
    if (errors.length)
      throw new AggregateError(errors, "Scene disposal failed");
  }

  private installVisibilityListener(): void {
    const visibilityDocument = this.visibilityDocument;
    if (!visibilityDocument) {
      return;
    }
    const listener = (): void => {
      const visible = !visibilityDocument.hidden;
      for (const { runtime } of this.sessions.values()) {
        runtime?.setDocumentVisible(visible);
      }
    };
    visibilityDocument.addEventListener("visibilitychange", listener);
    this.detachVisibilityListener = () => {
      visibilityDocument.removeEventListener("visibilitychange", listener);
    };
  }

  private ensureRuntime(descriptor: WebHostSceneDescriptor): Promise<void> {
    const id = descriptor.id;
    const existing = this.sessions.get(id);
    if (existing) return existing.ready;
    // Reserve the slot before running any embedder code. A factory can
    // synchronously switch scenes, report a failure, or dispose the host.
    const session: SceneSession = {
      ready: Promise.resolve().then(() =>
        this.mountSession(descriptor, session),
      ),
    };
    this.sessions.set(id, session);
    return session.ready;
  }

  private async mountSession(
    descriptor: WebHostSceneDescriptor,
    session: SceneSession,
  ): Promise<void> {
    const id = descriptor.id;
    const current = () => this.sessions.get(id) === session;
    if (!current()) return;
    try {
      const bridge = this.makeBridge(id, descriptor);
      if (!current()) {
        bridge.dispose();
        return;
      }
      session.bridge = bridge;
      const runtime = this.sceneRuntimeFactory({
        mount: this.sceneRoot,
        descriptor,
        style: this.style,
        bridge,
        onInput: (chunk) => bridge.sendInput(chunk),
        onSceneFailure: (summary, previousOutput) => {
          if (this.disposed || !current()) return;
          // Never restart a program just because its scene was reselected.
          this.failures.set(id, {
            summary: summary.slice(0, 1024),
            previousOutput: previousOutput?.slice(-maximumDiagnosticText),
          });
          try {
            this.releaseSession(id);
          } finally {
            if (!this.disposed && this.selectedSceneId === id)
              this.showFailure();
          }
        },
        suspendWhenHidden: this.suspendHiddenScenes,
        sceneFrame: this.sceneFrame,
        paintScheduling: this.paintScheduling,
      });
      if (!current()) {
        runtime.dispose();
        return;
      }
      session.runtime = runtime;
      await runtime.mount();
      if (!current()) return;
      runtime.setVisible(id === this.selectedSceneId);
      if (current() && this.visibilityDocument)
        runtime.setDocumentVisible(!this.visibilityDocument.hidden);
    } catch (error) {
      if (current()) this.releaseSession(id);
      throw error;
    }
  }

  private releaseSession(id: string): void {
    const session = this.sessions.get(id);
    if (!session) return;
    this.sessions.delete(id);
    try {
      session.runtime?.dispose();
    } finally {
      session.bridge?.dispose();
    }
  }

  private showFailure(): void {
    this.failurePanel?.remove();
    this.failurePanel = undefined;
    const id = this.selectedSceneId;
    const failure = this.failures.get(id);
    const document = this.mount.ownerDocument;
    if (!failure || !document) return;

    const panel = document.createElement("section");
    panel.className = "webhost-scene webhost-scene--failed";
    panel.dataset.sceneId = id;
    Object.assign(panel.style, {
      overflow: "auto",
      color: "#fff",
      background: "#402020",
      padding: "8px",
    });
    const diagnostic = document.createElement("p");
    diagnostic.className = "webhost-scene__diagnostic";
    diagnostic.setAttribute("role", "status");
    diagnostic.textContent = failure.summary;
    const retry = document.createElement("button");
    retry.type = "button";
    retry.textContent = "Retry scene";
    retry.addEventListener("click", async () => {
      if (this.failurePanel !== panel) return;
      retry.disabled = true;
      try {
        await this.retryScene();
      } catch {
        // retryScene restores the diagnostic and a fresh button on rejection.
      }
    });
    panel.append(diagnostic, retry);
    if (failure.previousOutput?.trim()) {
      const details = document.createElement("details");
      const label = document.createElement("summary");
      label.textContent = "Application output";
      const output = document.createElement("pre");
      output.textContent = failure.previousOutput;
      output.style.whiteSpace = "pre-wrap";
      output.style.overflowWrap = "anywhere";
      details.append(label, output);
      panel.append(details);
    }
    this.sceneRoot.appendChild(panel);
    this.failurePanel = panel;
  }

  private makeBridge(
    sceneId: string,
    descriptor: WebHostSceneDescriptor,
  ): WebHostSceneBridge {
    if (this.bridgeFactory) {
      return this.bridgeFactory({
        sceneId,
        descriptor,
        style: this.style,
        environment: this.environment,
      });
    }

    if (this.embeddedHost) {
      return new WebSocketSceneBridge({
        sceneId,
        token: this.embeddedHost.token,
        baseURL: this.embeddedHost.webSocketBaseURL,
        webSocketFactory: this.embeddedHost.webSocketFactory,
      });
    }

    return new BrowserWASIBridge({
      sceneId,
      columns: 80,
      rows: 24,
      environment: this.environment,
      renderStyle: this.style,
    });
  }

  private applyHostFrameStyle(): void {
    this.mount.style.background =
      "linear-gradient(180deg, #0f172a 0%, #111827 100%)";
    this.mount.style.boxSizing = "border-box";
    // The embedder owns the mount size, including stylesheet/flex/grid rules.
    // Replacing it with 100% can collapse an auto-height parent.
    this.mount.style.minWidth = "0";
    this.mount.style.minHeight = "0";
    this.mount.style.overflow = "hidden";
    this.mount.style.display = "block";
    this.mount.style.padding = "1rem";
  }
}

function defaultVisibilityDocument(): WebHostVisibilityDocument | undefined {
  if (typeof document === "undefined") {
    return undefined;
  }
  return document;
}

function defaultCreateElement(tagName: string): HTMLElement {
  if (typeof document === "undefined") {
    throw new Error("document is not available");
  }

  return document.createElement(tagName);
}

async function resolveManifest(
  options: WebHostAppOptions,
): Promise<WebHostSceneManifest> {
  if (options.manifest) {
    return loadWebHostSceneManifest(options.manifest);
  }

  if (options.manifestUrl) {
    return loadWebHostSceneManifest(options.manifestUrl);
  }

  return normalizeWebHostSceneManifest([
    {
      id: "main",
      title: "Main",
      isDefault: true,
    },
  ]);
}
