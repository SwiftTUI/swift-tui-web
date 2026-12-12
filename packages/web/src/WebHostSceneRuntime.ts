import { AccessibilityTreeMounter } from "./AccessibilityTree.ts";
import {
  type CanvasSurfaceMetrics,
  CanvasSurfacePainter,
} from "./CanvasSurfacePainter.ts";
import { DomFocusIndicator } from "./DomFocusIndicator.ts";
import {
  DOM_FONT_FAMILY,
  type DomFontOptions,
  DomFontResources,
  type DomFontResult,
} from "./DomFontResources.ts";
import {
  DomGeometryController,
  type DomGeometrySnapshot,
} from "./DomGeometry.ts";
import { DomSurfacePainter } from "./DomSurfacePainter.ts";
import { encodeGeometryControlMessage } from "./HostGeometryProtocol.ts";
import { HostGeometrySession } from "./HostGeometrySession.ts";
import type {
  HostWireAccessibilityAnnouncement,
  HostWireFocusIndicator,
  HostWireFrame,
  HostWireFrameDiagnosticRecord,
  HostWireRuntimeIssue,
  WebHostImagePayloadRequestHandler,
  WebHostOutputSink,
} from "./HostWireTransport.ts";
import { encodeAccessibilityActionMessage } from "./HostWireTransport.ts";
import {
  type CellLocation,
  InputEventEncoder,
  type PointerButton,
} from "./InputEventEncoder.ts";
import { normalizeSemantics } from "./normalizeWireTokens.ts";
import {
  cellLocationForEvent,
  linkTargetAt,
  type PointerGeometryMetrics,
  rawCellLocationForEvent,
  touchPanDirections,
  wheelTargetCanScroll,
} from "./PointerGeometry.ts";
import { boundedCanvasSize } from "./RasterAllocationBudget.ts";
import {
  defaultAnimationFrameScheduler,
  type SurfacePaintRequest,
  SurfacePaintScheduler,
  type WebHostPaintScheduling,
  type WebHostPaintStatistics,
} from "./SurfacePaintScheduler.ts";
import {
  resolveSurfaceRenderer,
  type WebHostSurfaceRendererKind,
} from "./SurfaceRenderer.ts";
import { fontForStyle } from "./SurfaceTypography.ts";
import type { WebHostSceneDescriptor } from "./WebHostSceneManifest.ts";
import {
  applyWebHostTerminalStyle,
  normalizeWebHostTerminalStyle,
  type ResolvedWebHostTerminalStyle,
  type WebHostTerminalStyle,
  webTUITerminalBackgroundColor,
} from "./WebHostTerminalStyle.ts";

// Keep these checks at the use sites so bundlers remove the unused imports.
declare const SWIFTTUI_WEB_RENDERER: "canvas" | "dom" | undefined;

const maximumDiagnosticText = 16384;
/** A line of the run log of a WASI application, which is its standard error. */
const runLogLine = /^\d{4}-\d\d-\d\dT[\d:.]+Z SwiftTUI runtime /;

export interface WebHostSceneBridge {
  bindOutput(sink: WebHostOutputSink): void;
  resize(
    columns: number,
    rows: number,
    cellWidth?: number,
    cellHeight?: number,
  ): void;
  updateRenderStyle(style: WebHostTerminalStyle): void;
  sendInput(chunk: Uint8Array): void;
  /** Optional for compatibility with custom bridges predating image recovery. */
  requestImagePayloads?: WebHostImagePayloadRequestHandler;
  /**
   * Declares whether this client scrolls by dragging content directly.
   * Optional for compatibility with custom bridges predating the record; an
   * app that never receives it keeps the desktop paradigm.
   */
  updatePointerCapabilities?(supportsScrollPanning: boolean): void;
  dispose(): void;
}

/**
 * One completed presenter paint, reported through
 * {@link WebHostSceneRuntimeOptions.onSurfacePainted}.
 *
 * This is an *observable presentation boundary*: the runtime's presenter
 * (Canvas 2D or DOM) has finished applying `frame` to its surface. It is not a
 * physical display timestamp. A Canvas paint becomes visible at the browser's
 * next compositing opportunity and a DOM update at its next style/layout
 * pass, so a consumer measuring input-to-presentation latency should read
 * `paintedAt` as "no earlier than this" and, if it needs the display edge,
 * also record the next animation-frame callback after it.
 */
export interface WebHostSurfacePaintedEvent {
  /**
   * The frame the presenter painted — the same object the transport decoded
   * (a delta record is materialized once into a full frame before it reaches
   * the presenter), or `undefined` for a repaint requested before the first
   * frame arrived. A harness can tag decoded frames and join them here.
   */
  frame: HostWireFrame | undefined;
  /** `performance.now()` immediately after the presenter's paint returned. */
  paintedAt: number;
  /**
   * Frames this paint superseded: presented to the runtime since the previous
   * paint but never painted themselves (see {@link WebHostPaintStatistics}).
   */
  coalescedFrameCount: number;
}

export interface WebHostSceneRuntimeOptions {
  mount: HTMLElement;
  descriptor: WebHostSceneDescriptor;
  style: WebHostTerminalStyle;
  bridge?: WebHostSceneBridge;
  onInput(chunk: Uint8Array): void;
  onFrameDiagnostic?: (diagnostic: HostWireFrameDiagnosticRecord) => void;
  /**
   * Called after every completed presenter paint with the frame that was
   * applied. Diagnostic seam for input-to-presentation measurement; unset
   * (the default) costs nothing. See {@link WebHostSurfacePaintedEvent} for
   * what the timestamp does and does not establish.
   */
  onSurfacePainted?: (event: WebHostSurfacePaintedEvent) => void;
  synchronizeAccessibilityFocus?: boolean;
  /**
   * How the embedded view treats mouse-wheel input.
   * - `"chain"` (default): forward the wheel only while a scrollable region
   *   under the pointer can still scroll in that direction; otherwise let it
   *   fall through so the page (or parent iframe) scrolls — iframe-like nested
   *   scrolling. A scene with no `ScrollView` never traps the wheel. Uses the
   *   `scrollRegions` the app publishes in its frames.
   * - `"capture"`: always forward the wheel to the app while the pointer is over
   *   the surface (and `preventDefault` page scroll). Best for full-screen apps
   *   where there is no page to scroll past.
   * - `"passive"`: never capture; the page always scrolls.
   *
   * In every mode, Ctrl/Command+wheel (and a trackpad pinch, which browsers
   * deliver as Ctrl+wheel) is left to the browser for zoom. A forwarded wheel
   * reaches the app as whole terminal cells of the presented pitch, at most 16
   * per axis per event; sub-cell travel carries to the next wheel.
   *
   * Takes precedence over the legacy `captureWheelInput` flag.
   */
  wheelMode?: WheelMode;
  /**
   * Legacy boolean wheel gate. `true` → `"capture"`, `false` → `"passive"`.
   * Prefer `wheelMode`. Ignored when `wheelMode` is set. When neither is set the
   * mode defaults to `"chain"`.
   */
  captureWheelInput?: boolean;
  /**
   * Called when the user clicks a hyperlink cell (a click is a pointer-down
   * and pointer-up over the same link target). When unset, `http(s)` targets
   * open in a new tab via `window.open(url, "_blank", "noopener,noreferrer")`
   * and other schemes are ignored. Mirrors the Android host's tap-to-open.
   */
  onOpenHyperlink?: (url: string) => void;
  /**
   * Whether to suspend the scene's app while it cannot be seen — when the
   * scene is switched to the background (`setVisible(false)`) or the whole
   * document is hidden (`setDocumentVisible(false)`). Suspension parks the
   * app's run loop and freezes its monotonic clock, so a hidden scene costs
   * no CPU and resumes exactly where it left off. Defaults to `true`; set
   * `false` to let background scenes keep running (pre-suspension behavior).
   */
  suspendWhenHidden?: boolean;
  /**
   * Which surface presenter draws the scene's frames. `"canvas"`
   * paints onto a 2D `<canvas>`; experimental `"dom"` renders cells as absolutely
   * positioned text elements — native font rendering and, uniquely, real
   * text selection: drag rendered text to select; buttons and other controls
   * retain application pointer input. Defaults to the build's selected renderer,
   * or Canvas in an unconfigured library build. An excluded renderer is rejected.
   * See {@link WebHostSurfaceRendererKind}.
   */
  renderer?: WebHostSurfaceRendererKind;
  /** Font asset location and bounded readiness wait for the experimental DOM presenter. */
  domFont?: DomFontOptions;
  /**
   * How the scene element occupies the mount. `"fill"` (default) stretches
   * to 100% of the mount in both directions with no resize handle;
   * `"resizable"` is the standalone page's user-resizable frame. See
   * {@link WebHostSceneFrameMode}.
   */
  sceneFrame?: WebHostSceneFrameMode;
  /**
   * How visual paints are scheduled. By default the runtime paints through the
   * global `requestAnimationFrame`, coalescing every surface frame received
   * within one animation frame into a single paint (see
   * {@link WebHostSceneRuntime} for what advances when). Pass an
   * {@link WebHostAnimationFrameScheduler} to supply the animation-frame pair
   * (tests tick one by hand), or `"synchronous"` to paint each frame as it is
   * received. Where the host has no `requestAnimationFrame`, paints are
   * synchronous regardless.
   */
  paintScheduling?: WebHostPaintScheduling;
}

export type WheelMode = "capture" | "chain" | "passive";

/**
 * How the scene element occupies its mount.
 * - `"fill"` (default): the scene stretches to 100% of the mount in both
 *   directions with no user-resize affordance — the embedding contract, where
 *   the host page owns sizing and the scene follows its container.
 * - `"resizable"`: the standalone WebHost page's frame — a user-resizable
 *   card (`resize: both`) that starts at 80% of the mount, capped at 100%.
 *   The packaged local-server page (`browser.ts`) opts into this; embedders
 *   normally should not.
 */
export type WebHostSceneFrameMode = "fill" | "resizable";

/**
 * Resolves the legacy `captureWheelInput` flag to a {@link WheelMode}. When the
 * flag is unset the mode defaults to `"chain"`, so embeds never trap a visitor
 * who is merely scrolling past the view; `true` maps to `"capture"` and `false`
 * to `"passive"` to preserve the old boolean behavior.
 */
function legacyWheelMode(captureWheelInput: boolean | undefined): WheelMode {
  if (captureWheelInput === undefined) {
    return "chain";
  }
  return captureWheelInput ? "capture" : "passive";
}

/**
 * The media query for "the primary pointing device is coarse", i.e. a finger.
 * Deliberately `pointer` and not `any-pointer`: a touch-capable laptop has a
 * coarse pointer *available* but is driven by a trackpad, and it should get
 * the desktop paradigm.
 *
 * Returns `undefined` where `matchMedia` is unavailable (SSR, older embedding
 * hosts, some test environments), which callers read as "desktop".
 */
export function coarsePointerQuery(): MediaQueryList | undefined {
  if (typeof globalThis.matchMedia !== "function") {
    return undefined;
  }
  try {
    return globalThis.matchMedia("(pointer: coarse)");
  } catch {
    return undefined;
  }
}

/** Whether the primary pointing device is a finger rather than a pointer. */
export function coarsePrimaryPointer(): boolean {
  return coarsePointerQuery()?.matches ?? false;
}

/**
 * One scene runtime with replaceable Canvas and DOM presenters. Canvas retains
 * receipt-time input routing. DOM publishes text, pointer/link routing and its
 * ARIA sidecar together, only when the captured producer geometry matches the
 * latest measurable host request. Until then the previous frame stays visible.
 * Transport decoding and nonvisual controls remain ordered and synchronous;
 * visual frames coalesce without dropping announcements or image payloads.
 */
export class WebHostSceneRuntime {
  readonly descriptor: WebHostSceneDescriptor;
  readonly element: HTMLElement;
  readonly terminalMount: HTMLElement;

  private readonly bridge?: WebHostSceneBridge;
  private readonly onInput: (chunk: Uint8Array) => void;
  private readonly onFrameDiagnostic?: (
    diagnostic: HostWireFrameDiagnosticRecord,
  ) => void;
  private readonly onSurfacePainted?: (
    event: WebHostSurfacePaintedEvent,
  ) => void;
  private readonly synchronizeAccessibilityFocus: boolean;
  private readonly wheelMode: WheelMode;
  private readonly rendererKind: WebHostSurfaceRendererKind;
  private readonly sceneFrame: WebHostSceneFrameMode;
  private readonly painter: CanvasSurfacePainter | DomSurfacePainter;
  private readonly domPainter?: DomSurfacePainter;
  private readonly canvasPainter?: CanvasSurfacePainter;
  private readonly paintScheduler: SurfacePaintScheduler;
  private readonly inputEncoder = new InputEventEncoder();
  private awaitingConnectionFrame = false;
  private currentStyle: ResolvedWebHostTerminalStyle;
  private canvas?: HTMLCanvasElement;
  private canvasScale = 1;
  private domSurfaceRoot?: HTMLElement;
  private textInputPress?: {
    location: CellLocation;
    event: PointerEvent;
    moved: boolean;
    revision?: number;
    viewportRevision?: number;
  };
  private domFocus?: DomFocusIndicator;
  private lastDomSurfaceSize?: { width: number; height: number };
  private domGeometry?: DomGeometryController;
  private readonly geometrySession = new HostGeometrySession();
  private readonly embeddingMount: HTMLElement;
  private geometryRefreshHandle?: number;
  private geometryDiagnostic?: string;
  private geometryMeasurable = false;
  private touchPan?: {
    clientX: number;
    clientY: number;
    directions: NonNullable<ReturnType<typeof touchPanDirections>>;
    claimed?: boolean;
  };
  private capturedPointerId?: number;
  private canceledPointerId?: number;
  private capturedPointerLocation?: { x: number; y: number };
  private capturedPointerRevision?: number;
  private capturedViewportRevision?: number;
  private paintedGeometryRevision?: number;
  private paintedViewportRevision?: number;
  private get pointerRevision(): number | undefined {
    return this.domGeometry
      ? this.geometrySession.pointerRevision
      : this.paintedViewportRevision !== undefined
        ? this.paintedGeometryRevision
        : undefined;
  }
  private get pointerViewportRevision(): number | undefined {
    return this.domGeometry
      ? this.geometrySession.pointerViewportRevision
      : this.paintedViewportRevision;
  }
  private disposed = false;
  private stagedFontChange = false;
  private reprojecting = false;
  private geometryWaitTimer?: ReturnType<typeof setTimeout>;
  private readonly domFontOptions?: DomFontOptions;
  private fontResources?: DomFontResources;
  private activeFontResources?: DomFontResources;
  private fontPending = false;
  private fontResult?: DomFontResult;
  private loadingFont?: HTMLElement;
  private accessibilityTree?: AccessibilityTreeMounter;
  private readonly chrome: HTMLElement;
  private diagnosticText?: HTMLElement;
  /** Whether the application is a debug build. Unknown until its first frame. */
  private debugBuild?: boolean;
  /** Issues that arrived before the first frame said whether to show them. */
  private issuesBeforeFirstFrame = "";
  private resizeObserver?: ResizeObserver;
  private detachMetricObservers?: () => void;
  private nativePointerGesture = false;
  private detachInputHandlers?: () => void;
  private syncTouchMoveListener?: (frame?: HostWireFrame) => void;
  private currentFrame?: HostWireFrame;
  private columns = 80;
  private rows = 24;
  private cellWidth = 8;
  private cellHeight = 18;
  private surfaceCSSWidth?: number;
  private surfaceCSSHeight?: number;
  private activePointerButton: PointerButton = "primary";
  private hasCapturedPointer = false;
  private readonly onOpenHyperlink?: (url: string) => void;
  private pointerDownLinkTarget?: string;
  private lastSentResize?: {
    columns: number;
    rows: number;
    cellWidth: number;
    cellHeight: number;
  };
  private isVisible = false;
  private documentVisible = true;
  private runtimeSuspended = false;
  private readonly suspendWhenHidden: boolean;
  /**
   * Seeded to `false` rather than left unset because absence of the record
   * already means the desktop paradigm on the Swift side: a mouse-driven
   * client therefore says nothing, and only a client that actually pans by
   * dragging puts a record on the wire.
   */
  private lastSentPointerCapabilities = false;
  private detachPointerParadigmObserver?: () => void;

  constructor(options: WebHostSceneRuntimeOptions) {
    this.rendererKind = resolveSurfaceRenderer(options.renderer);
    this.descriptor = options.descriptor;
    this.embeddingMount = options.mount;
    this.currentStyle = normalizeWebHostTerminalStyle(
      (typeof SWIFTTUI_WEB_RENDERER === "undefined" ||
        SWIFTTUI_WEB_RENDERER === "dom") &&
        this.rendererKind === "dom" &&
        !options.style.fontFamily
        ? { ...options.style, fontFamily: DOM_FONT_FAMILY }
        : options.style,
    );
    this.domFontOptions = options.domFont;
    this.bridge = options.bridge;
    this.onInput = (chunk) => {
      if (!this.awaitingConnectionFrame) options.onInput(chunk);
    };
    this.onFrameDiagnostic = options.onFrameDiagnostic;
    this.onSurfacePainted = options.onSurfacePainted;
    this.synchronizeAccessibilityFocus =
      options.synchronizeAccessibilityFocus ?? true;
    this.wheelMode =
      options.wheelMode ?? legacyWheelMode(options.captureWheelInput);
    this.sceneFrame = options.sceneFrame ?? "fill";
    const onImagePayloadMiss = (
      ids: readonly string[],
    ): readonly string[] | void => {
      return this.bridge?.requestImagePayloads?.(ids);
    };
    if (
      (typeof SWIFTTUI_WEB_RENDERER === "undefined" ||
        SWIFTTUI_WEB_RENDERER === "dom") &&
      this.rendererKind === "dom"
    ) {
      this.domPainter = new DomSurfacePainter({
        onResourceLimit: (message) => this.writeOutput(`${message}\n`),
        onImagePayloadMiss,
        onOpenHyperlink: options.onOpenHyperlink,
      });
    }
    if (
      (typeof SWIFTTUI_WEB_RENDERER === "undefined" ||
        SWIFTTUI_WEB_RENDERER === "canvas") &&
      this.rendererKind === "canvas"
    ) {
      this.canvasPainter = new CanvasSurfacePainter({ onImagePayloadMiss });
    }
    const painter = this.domPainter ?? this.canvasPainter;
    if (!painter)
      throw new Error(`Unsupported surface renderer: ${this.rendererKind}`);
    this.painter = painter;
    const paintScheduling =
      options.paintScheduling ?? defaultAnimationFrameScheduler();
    this.paintScheduler = new SurfacePaintScheduler(
      paintScheduling === "synchronous" ? undefined : paintScheduling,
      (request) => this.paint(request),
      (frame) => !this.domGeometry || this.geometrySession.canPresent(frame),
      (message) => {
        this.writeOutput(`${message}\n`);
        void this.bridge?.dispose();
      },
    );
    this.onOpenHyperlink = options.onOpenHyperlink;
    this.suspendWhenHidden = options.suspendWhenHidden ?? true;
    this.element = document.createElement("section");
    this.element.className = "webhost-scene";
    this.element.dataset.sceneId = options.descriptor.id;
    this.element.hidden = true;

    const header = document.createElement("div");
    this.chrome = document.createElement("div");
    this.chrome.className = "webhost-scene__chrome";
    this.chrome.append(header);
    header.className = "webhost-scene__header";
    header.textContent = options.descriptor.title ?? options.descriptor.id;

    this.terminalMount = document.createElement("div");
    this.terminalMount.className = "webhost-scene__terminal";
    this.terminalMount.tabIndex = 0;

    this.element.append(this.chrome, this.terminalMount);
    options.mount.appendChild(this.element);
    this.applyVisibility();
  }

  async mount(): Promise<void> {
    if (this.disposed) return;
    if (this.surfaceElement) {
      return;
    }

    let surfaceElement: HTMLElement;
    if (this.domPainter) {
      const surfaceRoot = document.createElement("div");
      surfaceRoot.className =
        "webhost-scene__surface webhost-scene__surface--dom";
      surfaceRoot.setAttribute("aria-hidden", "true");
      this.domSurfaceRoot = surfaceRoot;
      surfaceElement = surfaceRoot;
      this.domPainter.attach(surfaceRoot);
    } else if (this.canvasPainter) {
      const canvas = document.createElement("canvas");
      canvas.className = "webhost-scene__surface";
      canvas.setAttribute("aria-hidden", "true");
      this.canvas = canvas;
      surfaceElement = canvas;
      // A decode completion asks for a repaint; many completing at once fold
      // into the next animation frame rather than each painting the surface.
      this.canvasPainter.attach(canvas, () =>
        this.paintScheduler.requestRepaint(),
      );
    } else {
      throw new Error(`Unsupported surface renderer: ${this.rendererKind}`);
    }
    this.accessibilityTree = new AccessibilityTreeMounter(
      (target, request, requestID) => {
        this.onInput(
          encodeAccessibilityActionMessage(target, request, requestID),
        );
      },
      this.onOpenHyperlink,
    );
    this.chrome.append(this.accessibilityTree.navigationElement);
    this.terminalMount.replaceChildren(
      surfaceElement,
      this.accessibilityTree.element,
      this.accessibilityTree.announcerElement,
    );
    this.domFocus = new DomFocusIndicator(
      this.terminalMount,
      () => this.nativePointerGesture || this.hasSurfaceSelection(),
    );
    // Both painters negotiate measured CSS typography with the producer. The
    // legacy branch remains for non-browser embedders without CSS measurement.
    if (
      this.domSurfaceRoot ||
      this.terminalMount.ownerDocument?.defaultView?.getComputedStyle
    ) {
      this.domGeometry = new DomGeometryController(this.terminalMount);
      this.paintScheduler.setHeld(true);
    }
    this.installInputHandlers();
    this.installResizeObserver();

    this.bridge?.bindOutput({
      resetSurfaceSession: () => {
        this.debugBuild = undefined;
        this.accessibilityTree?.resetSession();
        this.awaitingConnectionFrame = true;
        this.currentFrame = undefined;
        this.paintedGeometryRevision = undefined;
        this.paintedViewportRevision = undefined;
        this.finishGeometryWait();
        this.domGeometry?.resetParagraphs();
        this.geometrySession.resetConnection();
        this.paintScheduler.resetSession();
        this.terminalMount.setAttribute("aria-busy", "true");
        this.lastSentResize = undefined;
        this.cancelGeometryPointer();
        this.refreshGeometry();
      },
      presentSurface: (frame, recoveredImagePayloadIds) =>
        this.presentSurface(frame, recoveredImagePayloadIds),
      writeClipboard: (text) => this.writeClipboard(text),
      notifyRuntimeIssue: (issue, raisedByPage) =>
        this.notifyRuntimeIssue(issue, raisedByPage),
      recordFrameDiagnostic: (diagnostic) =>
        this.recordFrameDiagnostic(diagnostic),
      writeOutput: (text) => this.writeOutput(text),
      writeError: (text) => this.writeError(text),
    });

    this.applyStyle(this.currentStyle);
    if (this.domSurfaceRoot) this.loadDomFont(this.currentStyle);
    else this.bridge?.updateRenderStyle(this.currentStyle);
    this.installPointerParadigmObserver();
    this.sendPointerCapabilitiesIfChanged(coarsePrimaryPointer());
    this.measureCells();
    this.resizeToMount();
  }

  setVisible(visible: boolean): void {
    if (this.disposed) return;
    if (!visible) this.cancelGeometryPointer();
    this.isVisible = visible;
    this.applyVisibility();
    if (visible) {
      this.resizeToMount();
      if (this.synchronizeAccessibilityFocus) {
        this.terminalMount.focus?.({ preventScroll: true });
      }
    }
    this.updateRuntimeSuspension();
  }

  /**
   * Reports whether the surrounding document can be seen at all (browser tab
   * visible, iframe on-screen, …). Combined with the scene-level
   * `setVisible`: the app is suspended while either says hidden, unless
   * `suspendWhenHidden` is `false`.
   */
  setDocumentVisible(visible: boolean): void {
    if (this.disposed) return;
    if (!visible) this.cancelGeometryPointer();
    const becameVisible = visible && !this.documentVisible;
    this.documentVisible = visible;
    this.updateRuntimeSuspension();
    // Browsers pause animation frames while the document is hidden, so frames
    // that arrived meanwhile are still waiting. Paint them fully and now rather
    // than at whatever moment the browser resumes the callback: the backing
    // store may have been discarded while hidden, and the paint must not
    // depend on a timing the page cannot observe.
    if (becameVisible && this.paintScheduler.statistics.pending) {
      this.paintScheduler.repaintNow();
    }
  }

  /** Paint-scheduler counters: frames presented, paints delivered, frames coalesced. */
  get paintStatistics(): WebHostPaintStatistics {
    return this.paintScheduler.statistics;
  }

  /** Live presentation ownership, independent from the wire allocation caps. */
  get resourceStatistics() {
    return {
      dom: this.domPainter?.statistics,
      semanticNodes: this.terminalMount.querySelectorAll(
        ".webhost-scene__accessibility-tree *",
      ).length,
      fontFaceLeases:
        (this.fontResources?.ownedFaceLeases ?? 0) +
        (this.activeFontResources !== this.fontResources
          ? (this.activeFontResources?.ownedFaceLeases ?? 0)
          : 0),
      paintQueue: this.paintScheduler.statistics,
    };
  }

  private updateRuntimeSuspension(): void {
    const suspended =
      this.suspendWhenHidden && (!this.isVisible || !this.documentVisible);
    if (suspended === this.runtimeSuspended) {
      return;
    }
    this.runtimeSuspended = suspended;
    this.onRuntimeSuspensionChange(suspended);
  }

  /**
   * Suspension hook for subclasses that own an app execution vehicle (the
   * WASI worker / JSPI executor). The base runtime only presents frames, so
   * it has nothing to suspend.
   */
  protected onRuntimeSuspensionChange(_suspended: boolean): void {}

  setStyle(style: WebHostTerminalStyle): void {
    if (this.disposed) return;
    const next = normalizeWebHostTerminalStyle(
      (typeof SWIFTTUI_WEB_RENDERER === "undefined" ||
        SWIFTTUI_WEB_RENDERER === "dom") &&
        this.domSurfaceRoot &&
        !style.fontFamily
        ? { ...style, fontFamily: DOM_FONT_FAMILY }
        : style,
    );
    if (this.domSurfaceRoot) {
      this.stagedFontChange = true;
      this.loadDomFont(next);
      return;
    }
    this.currentStyle = next;
    this.applyStyle(this.currentStyle);
    this.bridge?.updateRenderStyle(this.currentStyle);
    this.measureCells();
    this.resizeToMount();
  }

  resize(columns: number, rows: number): void {
    this.columns = Math.max(1, Math.round(columns));
    this.rows = Math.max(1, Math.round(rows));
    this.paintScheduler.repaintNow();
  }

  writeOutput(text: string): void {
    if (this.disposed) return;
    if (!this.diagnosticText) {
      const diagnosticText = document.createElement("pre");
      diagnosticText.className = "webhost-scene__diagnostic";
      if (this.rendererKind === "dom") {
        diagnosticText.setAttribute("role", "status");
        Object.assign(diagnosticText.style, {
          position: "absolute",
          inset: "auto 0 0",
          zIndex: "5",
          boxSizing: "border-box",
          margin: "0",
          padding: "8px",
          maxHeight: "50%",
          overflow: "auto",
          whiteSpace: "pre-wrap",
          font: "12px/1.4 system-ui, sans-serif",
          color: "#fff",
          background: "#402020",
        });
      }
      this.diagnosticText = diagnosticText;
      this.terminalMount.appendChild(diagnosticText);
    }
    this.diagnosticText.textContent =
      `${this.diagnosticText.textContent ?? ""}${text}`.slice(
        -maximumDiagnosticText,
      );
  }

  /**
   * Reports an issue to the console. The page shows it too when the
   * application is a debug build: its developer can act on it, and its users
   * cannot. An issue that this page raised is always shown, because it says why
   * the page has no frame or lost input.
   */
  notifyRuntimeIssue(issue: HostWireRuntimeIssue, raisedByPage?: true): void {
    if (this.disposed) return;
    if (issue.severity === "error") {
      console.error(issue.description);
    } else {
      console.warn(issue.description);
    }
    const line = `${issue.description}\n`;
    if (raisedByPage) this.writeOutput(line);
    else this.showInDebugBuild(line);
  }

  private showInDebugBuild(text: string): void {
    if (this.debugBuild) this.writeOutput(text);
    else if (this.debugBuild === undefined)
      this.issuesBeforeFirstFrame = (this.issuesBeforeFirstFrame + text).slice(
        -maximumDiagnosticText,
      );
  }

  private learnBuild(frame: HostWireFrame): void {
    if (this.debugBuild !== undefined) return;
    this.debugBuild = frame.debugBuild === true;
    const text = this.issuesBeforeFirstFrame;
    this.issuesBeforeFirstFrame = "";
    if (text && this.debugBuild) this.writeOutput(text);
  }

  /**
   * Shows what a WASI application wrote to standard error. The last words of an
   * application that stopped are among it, so the page always shows them. A
   * line of the application's run log is a runtime issue, and follows the rule
   * for those.
   */
  private writeError(text: string): void {
    if (this.disposed) return;
    console.error(text.trimEnd());
    let other = "";
    for (const line of text.match(/[^\n]*\n|[^\n]+$/g) ?? []) {
      if (runLogLine.test(line)) this.showInDebugBuild(line);
      else other += line;
    }
    if (other) this.writeOutput(other);
  }

  private recordFrameDiagnostic(
    diagnostic: HostWireFrameDiagnosticRecord,
  ): void {
    this.onFrameDiagnostic?.(diagnostic);
  }

  async writeClipboard(text: string): Promise<void> {
    const clipboard = globalThis.navigator?.clipboard;
    if (!clipboard?.writeText) {
      return;
    }

    try {
      await clipboard.writeText(text);
    } catch {
      // Clipboard permissions are browser/user-gesture dependent; hosts treat
      // rejection as a best-effort no-op rather than surfacing diagnostics.
    }
  }

  sendInput(chunk: Uint8Array): void {
    this.onInput(chunk);
  }

  dispose(): void {
    this.cancelGeometryPointer();
    // Before the painter: a paint scheduled for the next animation frame must
    // never run against a disposed painter or a removed mount.
    this.disposed = true;
    this.finishGeometryWait();
    this.fontResources?.dispose();
    if (this.activeFontResources !== this.fontResources)
      this.activeFontResources?.dispose();
    if (this.geometryRefreshHandle !== undefined)
      globalThis.cancelAnimationFrame?.(this.geometryRefreshHandle);
    this.domGeometry?.dispose();
    this.paintScheduler.dispose();
    this.painter.dispose();
    this.domFocus?.dispose();
    this.accessibilityTree?.dispose();
    this.accessibilityTree = undefined;
    this.detachInputHandlers?.();
    this.detachPointerParadigmObserver?.();
    this.resizeObserver?.disconnect();
    this.detachMetricObservers?.();
    this.element.remove();
  }

  /**
   * Tells the app whether this client scrolls by dragging content directly.
   *
   * The app cannot see the browsing device, and one page bundle serves both a
   * phone and a desktop, so the paradigm has to be declared from here. It is
   * also not fixed for the session: a tablet can be docked to a mouse, so the
   * media query is watched and every real pointer press refines the answer
   * from `pointerType`. Only changes are sent.
   */
  private sendPointerCapabilitiesIfChanged(
    supportsScrollPanning: boolean,
  ): void {
    if (this.lastSentPointerCapabilities === supportsScrollPanning) {
      return;
    }
    this.lastSentPointerCapabilities = supportsScrollPanning;
    this.bridge?.updatePointerCapabilities?.(supportsScrollPanning);
  }

  private installPointerParadigmObserver(): void {
    const query = coarsePointerQuery();
    if (!query?.addEventListener) {
      return;
    }

    const handleChange = (event: MediaQueryListEvent) => {
      this.sendPointerCapabilitiesIfChanged(event.matches);
    };
    query.addEventListener("change", handleChange);
    this.detachPointerParadigmObserver = () => {
      query.removeEventListener?.("change", handleChange);
    };
  }

  /** Decode every frame; DOM eligibility is checked again at paint time. */
  private presentSurface(
    frame: HostWireFrame,
    recoveredImagePayloadIds?: readonly string[],
  ): void {
    if (this.disposed) return;
    this.learnBuild(frame);
    if (this.domGeometry) {
      this.geometrySession.observe(frame);
      this.sendGeometryIfNeeded();
      // Legacy peers have no geometry lease. Preserve their existing newest-
      // decoded-frame hit testing while the coalesced pixels catch up.
      if (
        !this.geometrySession.negotiated &&
        frame.viewportRevision === undefined
      )
        this.currentFrame = frame;
    } else if (frame.viewportRevision === undefined) {
      this.currentFrame = frame;
      this.columns = Math.max(1, Math.round(frame.width));
      this.rows = Math.max(1, Math.round(frame.height));
    }
    this.paintScheduler.present(frame, recoveredImagePayloadIds);
  }

  /**
   * The current frame's preferred grid size in cells, when the app published
   * one — the measured pre-minimum content size, for embedders negotiating
   * with an outer layout system (the Android host's preferred columns/rows).
   */
  get preferredGridSize(): { width: number; height: number } | undefined {
    const frame = this.currentFrame;
    if (
      frame?.preferredGridWidth === undefined ||
      frame.preferredGridHeight === undefined
    ) {
      return undefined;
    }
    return {
      width: frame.preferredGridWidth,
      height: frame.preferredGridHeight,
    };
  }

  /**
   * The current frame's settled focus indicator, when the app published
   * one. `prefersTextInput` is what the Android host uses to gate its IME;
   * embedders can drive virtual-keyboard or focus affordances from it.
   */
  get focusIndicator(): HostWireFocusIndicator | undefined {
    const indicator = this.currentFrame?.focusIndicator;
    if (!indicator) {
      return undefined;
    }
    return {
      ...indicator,
      semantics: normalizeSemantics(indicator.semantics),
    };
  }

  private linkTarget(location: CellLocation): string | undefined {
    return linkTargetAt(
      this.currentFrame?.links,
      this.currentFrame?.linkTargets,
      location,
    );
  }

  private openHyperlink(url: string): void {
    if (this.onOpenHyperlink) {
      this.onOpenHyperlink(url);
      return;
    }
    // Defense in depth on top of the app-side OSC-8 destination sanitization:
    // the default handler only opens web schemes.
    if (!/^https?:/i.test(url)) {
      return;
    }
    window.open(url, "_blank", "noopener,noreferrer");
  }

  private applyStyle(style: WebHostTerminalStyle): void {
    applyWebHostTerminalStyle(this.element, style);
    this.element.style.boxSizing = "border-box";
    // The resizable frame geometry is standalone-page chrome. Embedders keep
    // the fill contract: the scene follows its container, and only the host
    // page decides its size.
    if (this.sceneFrame === "resizable") {
      this.element.style.width = "80%";
      this.element.style.height = "80%";
      this.element.style.maxWidth = "100%";
      this.element.style.maxHeight = "100%";
      this.element.style.resize = "both";
      this.element.style.flex = "0 0 auto";
    } else {
      this.element.style.width = "100%";
      this.element.style.height = "100%";
    }
    this.element.style.minWidth = "0";
    this.element.style.minHeight = "0";
    this.element.style.padding = "0.75rem";
    this.element.style.borderRadius = "16px";
    this.element.style.boxShadow = "0 20px 50px rgba(0, 0, 0, 0.28)";
    this.element.style.overflow = "hidden";
    this.element.style.gap = "0.5rem";
    this.element.style.gridTemplateRows = "auto minmax(0, 1fr)";

    this.terminalMount.style.position = "relative";
    // Keep the terminal in the flexible track when page chrome hides the
    // header. Auto-placement into the first, intrinsic track can collapse an
    // initially empty DOM surface before its first geometry request.
    this.terminalMount.style.gridRow = "2";
    this.terminalMount.style.boxSizing = "border-box";
    this.terminalMount.style.width = "100%";
    if (this.sceneFrame === "resizable") {
      this.terminalMount.style.height = "auto";
      this.terminalMount.style.alignSelf = "stretch";
    } else {
      this.terminalMount.style.height = "100%";
    }
    this.terminalMount.style.minWidth = "0";
    this.terminalMount.style.minHeight = "0";
    this.terminalMount.style.overflow = "hidden";
    // `contain` suppresses native ancestor scroll chaining even when the wheel
    // handler does not call preventDefault(). Only the explicit capture mode
    // wants that backstop. Chain/passive modes must leave the browser's default
    // scroll path open when handleWheel declines the event.
    this.terminalMount.style.overscrollBehavior =
      this.wheelMode === "capture" ? "contain" : "auto";
    this.terminalMount.style.outline = "none";
    this.terminalMount.style.background = webTUITerminalBackgroundColor(
      this.currentStyle,
    );

    if (this.canvas) {
      this.canvas.style.display = "block";
      this.canvas.style.width = "100%";
      this.canvas.style.height = "100%";
    }
    if (this.domSurfaceRoot) {
      this.domSurfaceRoot.style.display = "block";
      this.domSurfaceRoot.style.position = "relative";
    }
  }

  /** The element the active painter presents frames into. */
  private get surfaceElement(): HTMLElement | undefined {
    return this.canvas ?? this.domSurfaceRoot;
  }

  private applyVisibility(): void {
    this.element.hidden = !this.isVisible;
    this.element.style.setProperty(
      "display",
      this.isVisible ? "grid" : "none",
      "important",
    );
  }

  private installResizeObserver(): void {
    const refresh = () => {
      if (this.domGeometry) {
        this.refreshGeometry();
        return;
      }
      this.domPainter?.invalidateFontMetrics();
      this.resizeToMount();
    };
    if (typeof ResizeObserver !== "undefined") {
      this.resizeObserver = new ResizeObserver(refresh);
      this.resizeObserver.observe(this.terminalMount);
      if (this.domGeometry) this.resizeObserver.observe(this.embeddingMount);
      if (this.domGeometry)
        this.resizeObserver.observe(this.domGeometry.probe.element);
    }
    const fonts = document.fonts;
    // Stylesheet insertion and ancestor class/style changes can alter visible
    // text without resizing the fixed row boxes. Observe only stylesheet and
    // ancestor state, never the painter's per-frame DOM mutations.
    const userStyleObserver =
      this.domGeometry && typeof MutationObserver !== "undefined"
        ? new MutationObserver(() => {
            this.domPainter?.invalidateFontMetrics();
            refresh();
          })
        : undefined;
    if (userStyleObserver) {
      userStyleObserver.observe(document.head, {
        childList: true,
        subtree: true,
        characterData: true,
        attributes: true,
      });
      for (
        let node: HTMLElement | null = this.embeddingMount;
        node;
        node = node.parentElement
      )
        userStyleObserver.observe(node, {
          attributes: true,
          attributeFilter: ["style", "class"],
        });
    }
    const refreshFonts = () => {
      // A custom/fallback face can change fractional shaping advances while
      // the rounded grid pitch stays identical. Reprobe inline runs as well.
      this.domPainter?.invalidateFontMetrics();
      refresh();
    };
    fonts?.addEventListener?.("loadingdone", refreshFonts);
    fonts?.addEventListener?.("loadingerror", refreshFonts);
    globalThis.window?.addEventListener?.("resize", refresh);
    globalThis.window?.visualViewport?.addEventListener("resize", refresh);
    let dpr: MediaQueryList | undefined;
    const watchDpr = () => {
      dpr?.removeEventListener?.("change", changedDpr);
      dpr = globalThis.matchMedia?.(
        `(resolution: ${globalThis.devicePixelRatio || 1}dppx)`,
      );
      dpr?.addEventListener?.("change", changedDpr);
    };
    const changedDpr = () => {
      watchDpr();
      refresh();
    };
    watchDpr();
    const preferences = [
      "(forced-colors: active)",
      "(prefers-color-scheme: dark)",
      "(prefers-reduced-motion: reduce)",
      "(prefers-reduced-transparency: reduce)",
      "(prefers-contrast: more)",
      "(prefers-contrast: less)",
    ]
      .map((query) => globalThis.matchMedia?.(query))
      .filter((query): query is MediaQueryList => query !== undefined);
    const preferenceChanged = () => {
      this.applyStyle(this.currentStyle);
      this.bridge?.updateRenderStyle?.(this.currentStyle);
      refresh();
      this.paintScheduler.requestRepaint();
    };
    for (const query of preferences)
      query.addEventListener?.("change", preferenceChanged);
    this.detachMetricObservers = () => {
      userStyleObserver?.disconnect();
      for (const query of preferences)
        query.removeEventListener?.("change", preferenceChanged);
      fonts?.removeEventListener?.("loadingdone", refreshFonts);
      fonts?.removeEventListener?.("loadingerror", refreshFonts);
      globalThis.window?.removeEventListener?.("resize", refresh);
      globalThis.window?.visualViewport?.removeEventListener("resize", refresh);
      dpr?.removeEventListener?.("change", changedDpr);
    };
  }

  private installInputHandlers(): void {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (
        event.metaKey ||
        event.isComposing ||
        // Safari's IME-confirming Enter can arrive after compositionend.
        (event.key === "Enter" && event.keyCode === 229) ||
        (this.rendererKind === "dom" &&
          event.ctrlKey &&
          ([
            "f",
            "+",
            "=",
            "-",
            "0",
            "l",
            "r",
            "t",
            "w",
            "n",
            "tab",
            "pageup",
            "pagedown",
          ].includes(event.key.toLowerCase()) ||
            (event.key.toLowerCase() === "c" &&
              document.getSelection?.()?.isCollapsed === false)))
      ) {
        return;
      }
      if (
        event.key === "Tab" &&
        this.accessibilityTree?.hasInteractiveControls
      ) {
        // Safari can exclude non-text controls from its default tab order.
        // Move immediately so the next key cannot race a Swift focus frame.
        if (this.accessibilityTree.advanceFocus(event.shiftKey)) {
          event.preventDefault();
          event.stopPropagation();
        }
        return;
      }
      if (
        this.rendererKind === "dom" &&
        event.altKey &&
        ["ArrowLeft", "ArrowRight"].includes(event.key)
      )
        return;
      const message = this.inputEncoder.encodeKey(event);
      if (!message) {
        return;
      }

      this.onInput(message);
      event.preventDefault();
    };

    const handlePaste = (event: ClipboardEvent) => {
      const text = event.clipboardData?.getData("text/plain") ?? "";
      if (!text) {
        return;
      }
      this.onInput(this.inputEncoder.encodePaste(text));
      event.preventDefault();
    };

    const handlePointerDown = (event: PointerEvent) => {
      // A real press is better evidence than the media query: a hybrid device
      // reports its *primary* pointer there, but this is the pointer actually
      // being used. Refined before the press is forwarded so the app has the
      // paradigm by the time it decides what to do with the gesture.
      if (event.pointerType === "touch" || event.pointerType === "mouse") {
        this.sendPointerCapabilitiesIfChanged(event.pointerType === "touch");
      }
      if (event.pointerType === "touch" && event.isPrimary === false) {
        this.cancelGeometryPointer();
        return;
      }
      const location = this.cellLocation(event);
      const directions =
        event.pointerType === "touch" && location
          ? touchPanDirections(this.currentFrame, location)
          : undefined;
      if (
        (!directions && this.allowsNativeTextSelection(event)) ||
        this.isNativeLink(event)
      ) {
        this.nativePointerGesture = true;
        // Preserve the browser's native selection gesture. A collapsed click
        // in an editable field still needs the app's normal focus/caret route.
        this.textInputPress =
          location && this.domPainter?.isTextInput(location.x, location.y)
            ? {
                location,
                event,
                moved: false,
                revision: this.pointerRevision,
                viewportRevision: this.pointerViewportRevision,
              }
            : undefined;
        if (this.allowsNativeTextSelection(event))
          this.terminalMount.focus?.({ preventScroll: true });
        this.domFocus?.refresh();
        return;
      }
      if (!location) return;
      this.touchPan = directions
        ? { clientX: event.clientX, clientY: event.clientY, directions }
        : undefined;

      this.nativePointerGesture = false;
      this.textInputPress = undefined;
      if (this.hasSurfaceSelection())
        document.getSelection()?.removeAllRanges();
      this.canceledPointerId = undefined;
      const button = this.inputEncoder.pointerButton(event.button);
      this.activePointerButton = button;
      this.hasCapturedPointer = true;
      this.capturedPointerId = event.pointerId;
      this.capturedPointerLocation = location;
      this.capturedPointerRevision = this.pointerRevision;
      this.capturedViewportRevision = this.pointerViewportRevision;
      this.pointerDownLinkTarget =
        button === "primary" ? this.linkTarget(location) : undefined;
      this.terminalMount.focus?.({ preventScroll: true });
      this.terminalMount.setPointerCapture?.(event.pointerId);
      this.onInput(
        this.inputEncoder.encodePointerDown(
          location,
          button,
          event,
          this.pointerRevision,
          this.pointerViewportRevision,
        ),
      );
      event.preventDefault();
    };

    // Native scrolling is decided on the first touchmove. Pointer capture
    // keeps the Swift drag stream together but cannot veto a browser pan.
    const handleTouchMove = (event: TouchEvent) => {
      const pan = this.touchPan;
      if (!pan || event.touches.length !== 1 || !event.cancelable) return;
      const touch = event.touches[0];
      if (!touch) return;
      if (pan.claimed === undefined) {
        const dx = touch.clientX - pan.clientX;
        const dy = touch.clientY - pan.clientY;
        if (dx === 0 && dy === 0) return;
        pan.claimed =
          Math.abs(dx) > Math.abs(dy)
            ? dx < 0
              ? pan.directions.left
              : pan.directions.right
            : dy < 0
              ? pan.directions.up
              : pan.directions.down;
      }
      if (pan.claimed) event.preventDefault();
    };

    const handlePointerUp = (event: PointerEvent) => {
      if (event.pointerType === "touch" && event.isPrimary === false) return;
      this.touchPan = undefined;
      if (event.pointerId === this.canceledPointerId) {
        this.canceledPointerId = undefined;
        return;
      }
      if (
        !this.hasCapturedPointer &&
        (this.nativePointerGesture ||
          this.allowsNativeTextSelection(event) ||
          this.isNativeLink(event))
      ) {
        const press = this.textInputPress;
        this.textInputPress = undefined;
        this.nativePointerGesture = false;
        if (
          press &&
          !press.moved &&
          press.revision === this.pointerRevision &&
          press.viewportRevision === this.pointerViewportRevision
        ) {
          if (this.hasSurfaceSelection())
            document.getSelection()?.removeAllRanges();
          this.onInput(
            this.inputEncoder.encodePointerDown(
              press.location,
              "primary",
              press.event,
              this.pointerRevision,
              this.pointerViewportRevision,
            ),
          );
          this.onInput(
            this.inputEncoder.encodePointerUp(
              press.location,
              "primary",
              event,
              this.pointerRevision,
              this.pointerViewportRevision,
            ),
          );
        }
        this.domFocus?.refresh();
        return;
      }
      const location = this.hasCapturedPointer
        ? this.rawCellLocation(event)
        : this.cellLocation(event);
      this.hasCapturedPointer = false;
      this.capturedPointerId = undefined;
      this.capturedPointerLocation = undefined;
      this.capturedPointerRevision = undefined;
      this.capturedViewportRevision = undefined;
      this.terminalMount.releasePointerCapture?.(event.pointerId);
      const downLinkTarget = this.pointerDownLinkTarget;
      this.pointerDownLinkTarget = undefined;
      if (!location) {
        return;
      }

      const button =
        this.inputEncoder.pointerButton(event.button) ??
        this.activePointerButton;
      this.onInput(
        this.inputEncoder.encodePointerUp(
          location,
          button,
          event,
          this.pointerRevision,
          this.pointerViewportRevision,
        ),
      );
      // A click — down and up over the same link target — opens the link,
      // mirroring the Android host's tap-to-open. The app still receives the
      // pointer messages above.
      if (
        downLinkTarget !== undefined &&
        this.linkTarget(location) === downLinkTarget
      ) {
        this.openHyperlink(downLinkTarget);
      }
      event.preventDefault();
    };

    const handlePointerMove = (event: PointerEvent) => {
      if (event.pointerType === "touch" && event.isPrimary === false) return;
      if (event.pointerId === this.canceledPointerId) {
        if (event.buttons) return;
        // A release in another window never reaches our pointerup handler.
        // The first hover proves that the canceled press is over.
        this.canceledPointerId = undefined;
      }
      const press = this.textInputPress;
      if (
        press &&
        Math.hypot(
          event.clientX - press.event.clientX,
          event.clientY - press.event.clientY,
        ) > 3
      )
        press.moved = true;
      if (
        !this.hasCapturedPointer &&
        (this.nativePointerGesture ||
          this.allowsNativeTextSelection(event) ||
          this.isNativeLink(event))
      ) {
        return;
      }
      const location =
        event.buttons && this.hasCapturedPointer
          ? this.rawCellLocation(event)
          : this.cellLocation(event);
      if (!location) {
        return;
      }

      if (!this.hasCapturedPointer) {
        this.terminalMount.style.cursor =
          this.linkTarget(location) !== undefined ? "pointer" : "";
      }
      this.onInput(
        this.inputEncoder.encodePointerMove(
          location,
          this.activePointerButton,
          event,
          this.pointerRevision,
          this.pointerViewportRevision,
        ),
      );
    };

    // Forwards a wheel to the app and consumes it, or returns false to leave
    // it to the page or the browser.
    const forwardWheel = (event: WheelEvent): boolean => {
      // Ctrl/Command+wheel is browser zoom with either renderer; browsers also
      // deliver a trackpad pinch as a Ctrl+wheel. Never claim it for the app.
      if (this.wheelMode === "passive" || event.ctrlKey || event.metaKey) {
        return false;
      }

      const location = this.cellLocation(event);
      if (!location) {
        // Pointer is outside the cell grid (sub-cell margin / gutter). Don't
        // capture — let the wheel fall through to the page.
        return false;
      }

      // In "chain" mode, capture only while a scrollable region under the
      // pointer can still move in this direction; otherwise let the wheel fall
      // through so the page (or parent iframe) scrolls — iframe-like behavior.
      // "capture" mode always forwards while over the surface (legacy).
      if (
        this.wheelMode === "chain" &&
        !wheelTargetCanScroll(
          this.currentFrame?.scrollRegions,
          location,
          event.deltaX,
          event.deltaY,
        )
      ) {
        return false;
      }

      // Deltas become whole cells of the presented pitch. Sub-cell travel sends
      // no record yet, but the surface still consumes it so the page does not
      // scroll underneath.
      const record = this.inputEncoder.encodeWheel(
        location,
        event,
        this.pointerMetrics(),
        this.pointerRevision,
        this.pointerViewportRevision,
      );
      if (record) this.onInput(record);
      event.preventDefault();
      return true;
    };

    const handleWheel = (event: WheelEvent) => {
      // A reversal drops the carried sub-cell travel on every wheel the host
      // sees, including one it leaves to the page or the browser; otherwise
      // the next wheel would complete a cell with travel from before it.
      if (!forwardWheel(event))
        this.inputEncoder.observeUnforwardedWheel(event);
    };

    const cancelPointer = (event: PointerEvent) => {
      if (event.pointerId === this.capturedPointerId)
        this.cancelGeometryPointer();
    };
    const blurPointer = () => {
      this.cancelGeometryPointer();
      endNativeDrag();
    };
    const endNativeDrag = () => {
      this.nativePointerGesture = false;
      this.textInputPress = undefined;
      this.domFocus?.refresh();
    };
    const selectionChanged = () => this.domFocus?.refresh();
    document.addEventListener?.("selectionchange", selectionChanged);
    document.addEventListener?.("pointerup", endNativeDrag);
    document.addEventListener?.("pointercancel", endNativeDrag);
    globalThis.window?.addEventListener?.("blur", blurPointer);
    this.terminalMount.addEventListener("pointercancel", cancelPointer);
    this.terminalMount.addEventListener("lostpointercapture", cancelPointer);
    this.terminalMount.addEventListener("keydown", handleKeyDown);
    this.terminalMount.addEventListener("paste", handlePaste);
    this.terminalMount.addEventListener("pointerdown", handlePointerDown);
    this.terminalMount.addEventListener("pointerup", handlePointerUp);
    this.terminalMount.addEventListener("pointermove", handlePointerMove);
    // A passive scene stays on the browser's fast scrolling path. Install the
    // blocking listener before contact when the presented frame can use a pan.
    let listeningForPans = false;
    this.syncTouchMoveListener = (frame) => {
      const needed =
        !!this.touchPan ||
        !!frame?.dragRegions?.length ||
        !!frame?.scrollRegions?.some(
          ({ rect, content }) => content[0] > rect[2] || content[1] > rect[3],
        );
      if (needed === listeningForPans) return;
      listeningForPans = needed;
      if (needed)
        this.terminalMount.addEventListener("touchmove", handleTouchMove, {
          passive: false,
        });
      else this.terminalMount.removeEventListener("touchmove", handleTouchMove);
    };
    this.terminalMount.addEventListener("wheel", handleWheel, {
      passive: false,
    });

    this.detachInputHandlers = () => {
      document.removeEventListener?.("selectionchange", selectionChanged);
      document.removeEventListener?.("pointerup", endNativeDrag);
      document.removeEventListener?.("pointercancel", endNativeDrag);
      globalThis.window?.removeEventListener?.("blur", blurPointer);
      this.terminalMount.removeEventListener("pointercancel", cancelPointer);
      this.terminalMount.removeEventListener(
        "lostpointercapture",
        cancelPointer,
      );
      this.terminalMount.removeEventListener("keydown", handleKeyDown);
      this.terminalMount.removeEventListener("paste", handlePaste);
      this.terminalMount.removeEventListener("pointerdown", handlePointerDown);
      this.terminalMount.removeEventListener("pointerup", handlePointerUp);
      this.terminalMount.removeEventListener("pointermove", handlePointerMove);
      this.syncTouchMoveListener = undefined;
      this.terminalMount.removeEventListener("touchmove", handleTouchMove);
      this.terminalMount.removeEventListener("wheel", handleWheel);
    };
  }

  private resizeToMount(): void {
    if (this.disposed) return;
    if (this.fontPending) return;
    if (this.domGeometry) {
      let snapshot: DomGeometrySnapshot | undefined;
      this.geometryMeasurable = false;
      try {
        snapshot = this.domGeometry.measure(this.currentStyle);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (message !== this.geometryDiagnostic)
          this.writeOutput(`${message}\n`);
        this.geometryDiagnostic = message;
      }
      if (!snapshot) {
        this.cancelGeometryPointer();
        this.paintScheduler.setHeld(true);
        return;
      }
      const previous = this.domGeometry.presented;
      const userTypographyChanged =
        !this.stagedFontChange &&
        previous &&
        this.currentFrame &&
        (previous.cellWidth !== snapshot.cellWidth ||
          previous.cellHeight !== snapshot.cellHeight ||
          previous.baseline !== snapshot.baseline ||
          previous.fontSize !== snapshot.fontSize);
      this.cellWidth = snapshot.cellWidth;
      this.cellHeight = snapshot.cellHeight;
      this.columns = snapshot.columns;
      this.rows = snapshot.rows;
      this.surfaceCSSWidth = snapshot.content.width;
      this.surfaceCSSHeight = snapshot.content.height;
      try {
        if (this.domGeometry.presented?.revision !== snapshot.revision)
          this.cancelGeometryPointer();
        this.geometrySession.request(snapshot);
      } catch (error) {
        this.writeOutput(`${String(error)}\n`);
        this.paintScheduler.setHeld(true);
        return;
      }
      this.geometryMeasurable = true;
      if (snapshot.bounded && this.geometryDiagnostic !== "bounded") {
        this.writeOutput(
          "Viewport exceeds the supported grid; showing a bounded viewport.\n",
        );
        this.geometryDiagnostic = "bounded";
      } else if (!snapshot.bounded) this.geometryDiagnostic = undefined;
      if (this.geometrySession.negotiated) this.sendGeometryIfNeeded();
      else this.sendResizeIfNeeded();
      this.paintScheduler.setHeld(false);
      if (
        userTypographyChanged &&
        this.geometrySession.negotiated &&
        !this.geometrySession.canPresent(this.currentFrame)
      ) {
        this.reprojecting = true;
        try {
          this.paintScheduler.reprojectVisible();
        } finally {
          this.reprojecting = false;
        }
      }
      this.paintScheduler.repaintNow();
      return;
    }
    this.measureCells();
    const rect = this.terminalMount.getBoundingClientRect?.();
    const width =
      this.terminalMount.clientWidth ||
      (rect?.width && rect.width > 0
        ? rect.width
        : this.columns * this.cellWidth);
    const height =
      this.terminalMount.clientHeight ||
      (rect?.height && rect.height > 0
        ? rect.height
        : this.rows * this.cellHeight);
    this.surfaceCSSWidth = width;
    this.surfaceCSSHeight = height;
    const nextColumns = Math.max(1, Math.floor(width / this.cellWidth));
    const nextRows = Math.max(1, Math.floor(height / this.cellHeight));

    this.columns = nextColumns;
    this.rows = nextRows;
    this.sendResizeIfNeeded();
    // Changing a canvas's backing dimensions clears every pixel. Repaint the
    // retained frame synchronously so a CSS resize never leaves the terminal
    // blank while the app is producing its next frame for the new cell grid.
    this.paintScheduler.repaintNow();
  }

  private sendResizeIfNeeded(): void {
    const current = {
      columns: this.columns,
      rows: this.rows,
      cellWidth: this.cellWidth,
      cellHeight: this.cellHeight,
    };
    if (
      this.lastSentResize &&
      this.lastSentResize.columns === current.columns &&
      this.lastSentResize.rows === current.rows &&
      this.lastSentResize.cellWidth === current.cellWidth &&
      this.lastSentResize.cellHeight === current.cellHeight
    ) {
      return;
    }

    this.lastSentResize = current;
    this.bridge?.resize(
      current.columns,
      current.rows,
      current.cellWidth,
      current.cellHeight,
    );
  }

  private cancelGeometryPointer(): void {
    this.touchPan = undefined;
    this.textInputPress = undefined;
    const id = this.capturedPointerId;
    const location = this.capturedPointerLocation;
    const revision = this.capturedPointerRevision;
    const viewportRevision = this.capturedViewportRevision;
    this.capturedPointerId = undefined;
    this.capturedPointerLocation = undefined;
    this.capturedPointerRevision = undefined;
    this.capturedViewportRevision = undefined;
    this.hasCapturedPointer = false;
    this.pointerDownLinkTarget = undefined;
    if (id !== undefined) {
      this.canceledPointerId = id;
      if (location)
        this.onInput(
          this.inputEncoder.encodePointerCancel(
            location,
            revision,
            viewportRevision,
          ),
        );
      if (this.terminalMount.hasPointerCapture?.(id))
        this.terminalMount.releasePointerCapture?.(id);
    }
  }

  private finishGeometryWait(): void {
    if (this.geometryWaitTimer !== undefined)
      clearTimeout(this.geometryWaitTimer);
    this.geometryWaitTimer = undefined;
    this.terminalMount.removeAttribute("data-geometry-pending");
  }

  private sendGeometryIfNeeded(): void {
    const request = this.geometrySession.takeRequest();
    if (!request) return;
    this.terminalMount.setAttribute("aria-busy", "true");
    this.terminalMount.setAttribute(
      "data-geometry-pending",
      String(request.revision),
    );
    if (this.geometryWaitTimer === undefined) {
      this.geometryWaitTimer = setTimeout(() => {
        this.geometryWaitTimer = undefined;
        if (
          !this.disposed &&
          this.terminalMount.getAttribute("data-geometry-pending")
        ) {
          this.writeOutput(
            "Waiting for the app to finish layout for the requested display geometry.\n",
          );
        }
      }, 1000);
    }
    this.onInput(encodeGeometryControlMessage(request));
  }

  private resizeSurface(): boolean {
    const gridCSSWidth = Math.max(1, this.columns * this.cellWidth);
    const gridCSSHeight = Math.max(1, this.rows * this.cellHeight);

    if (this.domSurfaceRoot) {
      const last = this.lastDomSurfaceSize;
      if (
        last &&
        last.width === gridCSSWidth &&
        last.height === gridCSSHeight
      ) {
        return false;
      }
      this.lastDomSurfaceSize = { width: gridCSSWidth, height: gridCSSHeight };
      this.domSurfaceRoot.style.width = `${gridCSSWidth}px`;
      this.domSurfaceRoot.style.height = `${gridCSSHeight}px`;
      return true;
    }

    if (!this.canvas) {
      return false;
    }

    const scale = globalThis.window?.devicePixelRatio || 1;
    const cssWidth = Math.max(1, this.surfaceCSSWidth ?? gridCSSWidth);
    const cssHeight = Math.max(1, this.surfaceCSSHeight ?? gridCSSHeight);
    const bounded = boundedCanvasSize(cssWidth, cssHeight, scale);
    const { width, height } = bounded;
    const scaleChanged = this.canvasScale !== bounded.scale;
    this.canvasScale = bounded.scale;
    const styleWidth = "100%";
    const styleHeight = "100%";
    if (
      this.canvas.width === width &&
      this.canvas.height === height &&
      this.canvas.style.width === styleWidth &&
      this.canvas.style.height === styleHeight &&
      !scaleChanged
    ) {
      return false;
    }

    this.canvas.width = width;
    this.canvas.height = height;
    this.canvas.style.width = styleWidth;
    this.canvas.style.height = styleHeight;
    return true;
  }

  private measureCells(): void {
    if (this.domGeometry) {
      return; // CSS geometry is measured by the shared controller.
    }
    const canvas = this.canvas ?? document.createElement("canvas");
    const context = canvas.getContext?.("2d");
    if (!context) {
      this.cellWidth = Math.max(
        1,
        Math.round(this.currentStyle.fontSize * 0.62),
      );
      this.cellHeight = Math.max(
        1,
        Math.round(this.currentStyle.fontSize * 1.35),
      );
      return;
    }

    context.font = fontForStyle(this.currentStyle);
    this.cellWidth = Math.max(1, Math.ceil(context.measureText("W").width));
    this.cellHeight = Math.max(1, Math.ceil(this.currentStyle.fontSize * 1.35));
  }

  /**
   * The one place pixels and the ARIA sidecar change, called by the paint
   * scheduler with the newest frame and everything coalesced into it.
   */
  private paint(request: SurfacePaintRequest): void {
    if (request.frame) this.awaitingConnectionFrame = false;
    if (this.paintedViewportRevision !== request.frame?.viewportRevision)
      this.cancelGeometryPointer();
    this.paintedViewportRevision = request.frame?.viewportRevision;
    this.paintedGeometryRevision = request.frame?.geometryRevision;
    if (!this.domGeometry && request.frame) {
      this.currentFrame = request.frame;
      this.columns = Math.max(1, Math.round(request.frame.width));
      this.rows = Math.max(1, Math.round(request.frame.height));
    }
    if (this.domGeometry?.pending) {
      const pending = this.domGeometry.pending;
      if (!this.reprojecting) this.geometrySession.didPresent(request.frame);
      this.currentFrame = request.frame;
      const snapshot = Object.freeze({
        ...pending,
        sourceRevision: request.frame?.geometryRevision,
        projected: this.reprojecting || undefined,
        columns: request.frame?.width ?? pending.columns,
        rows: request.frame?.height ?? pending.rows,
      });
      this.domGeometry.present(snapshot);
      this.cellWidth = snapshot.cellWidth;
      this.cellHeight = snapshot.cellHeight;
      this.columns = Math.max(1, snapshot.columns);
      this.rows = Math.max(1, snapshot.rows);
      if (this.accessibilityTree) {
        Object.assign(this.accessibilityTree.element.style, {
          inset: "auto",
          left: `${snapshot.content.offsetX}px`,
          top: `${snapshot.content.offsetY}px`,
          width: `${this.canvas ? snapshot.content.width : this.columns * snapshot.cellWidth}px`,
          height: `${this.canvas ? snapshot.content.height : this.rows * snapshot.cellHeight}px`,
        });
      }
    }
    // Sizing the backing store clears it, so it happens here, immediately
    // before the frame that fills it — never on receipt of a deferred frame.
    const resized = this.resizeSurface();
    this.painter.paint(
      this.surfaceMetrics(),
      request.frame,
      resized ? undefined : request.damage,
      request.recoveredImagePayloadIds,
    );
    if (
      request.frame?.paragraphs?.length &&
      this.domGeometry?.enableParagraphs()
    )
      this.refreshGeometry();
    // Reported before the ARIA sidecar sync so the timestamp brackets the
    // visual paint alone; the sidecar is not part of the presented surface.
    this.syncTouchMoveListener?.(request.frame);
    this.onSurfacePainted?.({
      frame: request.frame,
      paintedAt: performance.now(),
      coalescedFrameCount: request.coalescedFrameCount,
    });
    this.syncAccessibilityTree(
      request.frame,
      request.accessibilityAnnouncements,
    );
    this.domFocus?.present(
      request.frame,
      this.surfaceMetrics(),
      this.domGeometry?.presented?.content.offsetX,
      this.domGeometry?.presented?.content.offsetY,
    );
    if (this.domGeometry && !this.fontPending && !this.reprojecting) {
      this.stagedFontChange = false;
      this.finishGeometryWait();
      const previous = this.activeFontResources;
      this.activeFontResources = this.fontResources;
      if (previous !== this.activeFontResources) previous?.dispose();
      this.terminalMount.removeAttribute("aria-busy");
    }
  }

  private syncAccessibilityTree(
    frame: HostWireFrame | undefined,
    announcements: readonly HostWireAccessibilityAnnouncement[],
  ): void {
    const tree = this.accessibilityTree;
    if (!tree || !frame) {
      return;
    }

    tree.present(
      frame.accessibilityTree ?? [],
      {
        cellWidth: this.cellWidth,
        cellHeight: this.cellHeight,
      },
      [...announcements],
      {
        synchronizeFocus:
          this.synchronizeAccessibilityFocus &&
          !this.nativePointerGesture &&
          !this.hasSurfaceSelection(),
        epoch: frame.epoch,
        actionResponse: frame.accessibilityActionResponse,
        focusRequest: frame.accessibilityFocusRequest,
      },
    );
  }

  private surfaceMetrics(): CanvasSurfaceMetrics {
    return {
      columns: this.columns,
      rows: this.rows,
      cellWidth: this.cellWidth,
      cellHeight: this.cellHeight,
      pixelScale: this.canvasScale,
      style:
        this.canvas && this.domGeometry?.presented
          ? {
              ...this.currentStyle,
              fontSize: this.domGeometry.presented.fontSize,
              fontFamily: this.domGeometry.presented.fontIdentity,
            }
          : this.currentStyle,
    };
  }

  private pointerMetrics(): PointerGeometryMetrics {
    const domRect = this.domSurfaceRoot?.getBoundingClientRect?.();
    const presented = this.domGeometry?.presented;
    const columns = presented?.columns ?? this.columns;
    const rows = presented?.rows ?? this.rows;
    return {
      rect:
        this.surfaceElement?.getBoundingClientRect?.() ??
        this.terminalMount.getBoundingClientRect?.(),
      cellWidth: domRect?.width ? domRect.width / columns : this.cellWidth,
      cellHeight: domRect?.height ? domRect.height / rows : this.cellHeight,
      columns,
      rows,
    };
  }

  /** Remeasure after embedding CSS changes; invalidations coalesce in one animation frame. */
  refreshGeometry(): void {
    if (this.disposed || this.geometryRefreshHandle !== undefined) return;
    if (!globalThis.requestAnimationFrame) {
      this.resizeToMount();
      return;
    }
    this.geometryRefreshHandle = requestAnimationFrame(() => {
      this.geometryRefreshHandle = undefined;
      this.resizeToMount();
    });
  }

  get geometrySnapshot(): DomGeometrySnapshot | undefined {
    return this.domGeometry?.presented;
  }

  get fontStatus(): DomFontResult | undefined {
    return this.fontResult;
  }
  get fontReady(): Promise<DomFontResult> | undefined {
    return this.fontResources?.ready;
  }

  private loadDomFont(style: ResolvedWebHostTerminalStyle): void {
    if (
      typeof SWIFTTUI_WEB_RENDERER === "undefined" ||
      SWIFTTUI_WEB_RENDERER === "dom"
    ) {
      if (this.fontResources !== this.activeFontResources)
        this.fontResources?.dispose();
      this.fontPending = true;
      this.paintScheduler.setHeld(true);
      this.terminalMount.setAttribute("aria-busy", "true");
      if (!this.loadingFont) {
        this.loadingFont = document.createElement("div");
        this.loadingFont.setAttribute("role", "status");
        this.loadingFont.textContent = "Loading display font…";
        this.terminalMount.appendChild(this.loadingFont);
      }
      const resources = new DomFontResources(
        this.terminalMount.ownerDocument ?? document,
        style.fontFamily,
        style.fontSize,
        this.domFontOptions,
      );
      this.fontResources = resources;
      void resources.ready
        .then((result) => {
          if (
            this.disposed ||
            resources !== this.fontResources ||
            result.status === "disposed"
          )
            return;
          this.fontResult = result;
          this.fontPending = false;
          this.loadingFont?.remove();
          this.loadingFont = undefined;
          this.terminalMount.removeAttribute("aria-busy");
          this.currentStyle = { ...style, fontFamily: result.family };
          this.applyStyle(this.currentStyle);
          this.bridge?.updateRenderStyle(this.currentStyle);
          if (result.diagnostic) this.writeOutput(`${result.diagnostic}\n`);
          this.resizeToMount();
        })
        .catch((error) => {
          if (this.disposed || resources !== this.fontResources) return;
          this.fontPending = false;
          this.writeOutput(`DOM font configuration failed: ${String(error)}\n`);
        });
    }
  }

  private isNativeLink(event: MouseEvent): boolean {
    return (
      this.rendererKind === "dom" &&
      !!(event.target as Element | null)?.closest?.("a[data-surface-link]")
    );
  }

  private hasSurfaceSelection(): boolean {
    const selection = document.getSelection?.();
    return (
      selection?.isCollapsed === false &&
      !!this.domSurfaceRoot?.contains(selection.anchorNode) &&
      !!this.domSurfaceRoot?.contains(selection.focusNode)
    );
  }

  private allowsNativeTextSelection(event: MouseEvent): boolean {
    if (!this.domPainter || event.button > 0) return false;
    const location = this.cellLocation(event);
    return (
      !!location && this.domPainter.allowsTextSelection(location.x, location.y)
    );
  }

  private cellLocation(event: MouseEvent): CellLocation | undefined {
    if (this.awaitingConnectionFrame) return undefined;
    if (
      this.domGeometry &&
      (!this.geometryMeasurable || !this.geometrySession.allowsPointer)
    )
      return undefined;
    return cellLocationForEvent(event, this.pointerMetrics());
  }

  private rawCellLocation(event: MouseEvent): CellLocation | undefined {
    if (this.awaitingConnectionFrame) return undefined;
    if (
      this.domGeometry &&
      (!this.geometryMeasurable || !this.geometrySession.allowsPointer)
    )
      return undefined;
    return rawCellLocationForEvent(event, this.pointerMetrics());
  }
}
