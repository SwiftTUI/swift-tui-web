import { browserEditingConvention } from "../EditingWire.ts";
import {
  encodePointerCapabilitiesControlMessage,
  encodeRenderStyleControlMessage,
  encodeResizeControlMessage,
  encodeResyncControlMessage,
  WebHostOutputDecoder,
  type WebHostOutputSink,
} from "../HostWireTransport.ts";
import {
  encodeWebHostTerminalRenderStyleBase64,
  type WebHostTerminalStyle,
} from "../WebHostTerminalStyle.ts";
import { sharedInputQueueDefaultCapacity } from "./SharedInputQueue.ts";
import { StdIOPipe } from "./StdIOPipe.ts";
import { deliverToStdIOPipe } from "./StdIOPipeDelivery.ts";
import {
  resolveWasmEngineCapabilities,
  stackProfileEnvironmentDefaults,
  type WasmEngineCapabilities,
} from "./WasmEngineCapabilities.ts";

const maximumWASIResyncControlBytes = sharedInputQueueDefaultCapacity - 1;

export interface BrowserWASIBridgeOptions {
  sceneId: string;
  columns: number;
  rows: number;
  environment?: Record<string, string>;
  renderStyle?: WebHostTerminalStyle;
  /**
   * Detected engine capabilities driving engine-conditional environment
   * defaults (e.g. disabling the stack-lean resolve profile on V8). Defaults
   * to probing the current engine; injectable for tests and embedders that
   * want to force a profile.
   */
  engineCapabilities?: WasmEngineCapabilities;
}

export type BrowserWASIOutputSink = WebHostOutputSink;

export class BrowserWASIBridge {
  readonly stdin = new StdIOPipe();
  readonly stdout = new StdIOPipe();
  readonly stderr = new StdIOPipe();
  readonly environment: Record<string, string>;

  private detachStdout?: () => void;
  private detachStderr?: () => void;
  private decoder = new WebHostOutputDecoder();
  private readonly resizeListeners = new Set<
    (
      columns: number,
      rows: number,
      cellWidth?: number,
      cellHeight?: number,
    ) => void
  >();
  private latestResize: {
    columns: number;
    rows: number;
    cellWidth?: number;
    cellHeight?: number;
  };

  constructor(options: BrowserWASIBridgeOptions) {
    this.environment = {
      SWIFTTUI_MODE: "browser",
      SWIFTTUI_TRANSPORT: "surface",
      SWIFTTUI_HOST_WIRE_DELTA: "1",
      SWIFTTUI_HOST_WIRE_EDITING_INPUT_V2: "1",
      SWIFTTUI_HOST_WIRE_EDITING_CONVENTION: browserEditingConvention(),
      SWIFTTUI_HOST_WIRE_RELATIVE_ACCESSIBILITY_PATHS: "1",
      SWIFTTUI_GEOMETRY_REVISIONS: "1",
      SWIFTTUI_SCENE: options.sceneId,
      SWIFTTUI_COLUMNS: String(Math.max(1, options.columns)),
      SWIFTTUI_ROWS: String(Math.max(1, options.rows)),
      // Browser default (2026-07, engine-blind): the single-threaded WASI
      // drive surfaces tick invalidations exactly where the async driver's
      // supersession predicate samples, so the default `async` disposal
      // (completed-frame visual-only drops + pre-start cancels) coalesces
      // steady scenes to ~1 wire frame per 3+ generations — the 0.1.9 live
      // regression. `async-no-cancel` keeps scheduler intent-merging but
      // commits every completed frame; measured 0.22 → 0.86 distinct-
      // generation coverage on the deployed Life scene, both execution
      // modes, with per-frame cost unchanged. Live lean sessions measure
      // zero drops/cancels, so the default is safe engine-blind. Callers
      // (and the `?renderMode=` page seam) override via
      // `options.environment`; rollback is this one line.
      SWIFTTUI_RENDER_MODE: "async-no-cancel",
      ...stackProfileEnvironmentDefaults(
        options.engineCapabilities ?? resolveWasmEngineCapabilities(),
      ),
      ...options.environment,
      ...(options.renderStyle
        ? {
            SWIFTTUI_RENDER_STYLE: encodeWebHostTerminalRenderStyleBase64(
              options.renderStyle,
            ),
          }
        : {}),
    };
    this.latestResize = {
      columns: Math.max(1, options.columns),
      rows: Math.max(1, options.rows),
    };
  }

  bindOutput(sink: BrowserWASIOutputSink): void {
    this.detachStdout?.();
    this.detachStderr?.();
    this.decoder = new WebHostOutputDecoder();
    this.detachStdout = this.stdout.consume((chunk) => {
      for (const record of this.decoder.feed(chunk)) {
        switch (record.type) {
          case "surface":
            sink.presentSurface(
              record.frame,
              this.decoder.prepareToPresentSurface(record.frame),
            );
            break;
          case "clipboard":
            void sink.writeClipboard?.(record.text);
            break;
          case "runtimeIssue":
            sink.notifyRuntimeIssue?.(record.issue, record.raisedByPage);
            break;
          case "frameDiagnostic":
            sink.recordFrameDiagnostic?.(record.diagnostic);
            break;
          case "surfaceDropped":
            break;
          case "text":
            sink.writeOutput?.(record.text);
            break;
        }
      }
      this.sendPendingResyncRequests();
    });
    this.detachStderr = this.stderr.consume((chunk) => {
      sink.writeError?.(new TextDecoder().decode(chunk));
    });
  }

  resize(
    columns: number,
    rows: number,
    cellWidth?: number,
    cellHeight?: number,
  ): void {
    const normalizedColumns = Math.max(1, columns);
    const normalizedRows = Math.max(1, rows);
    this.environment.SWIFTTUI_COLUMNS = String(normalizedColumns);
    this.environment.SWIFTTUI_ROWS = String(normalizedRows);
    this.latestResize = {
      columns: normalizedColumns,
      rows: normalizedRows,
      cellWidth,
      cellHeight,
    };
    this.stdin.write(
      encodeResizeControlMessage(columns, rows, cellWidth, cellHeight),
    );
    for (const listener of this.resizeListeners) {
      listener(normalizedColumns, normalizedRows, cellWidth, cellHeight);
    }
  }

  updateRenderStyle(style: WebHostTerminalStyle): void {
    this.environment.SWIFTTUI_RENDER_STYLE =
      encodeWebHostTerminalRenderStyleBase64(style);
    this.stdin.write(encodeRenderStyleControlMessage(style));
  }

  updatePointerCapabilities(supportsScrollPanning: boolean): void {
    this.stdin.write(
      encodePointerCapabilitiesControlMessage(supportsScrollPanning),
    );
  }

  sendInput(chunk: Uint8Array): void {
    this.stdin.write(chunk);
  }

  requestImagePayloads(ids: readonly string[]): readonly string[] {
    const acceptedIds = this.decoder.requestImagePayloads(ids);
    this.sendPendingResyncRequests();
    return acceptedIds;
  }

  /**
   * Called by the WASI runtime when its shared stdin queue has enough capacity
   * for the delivery that previously failed.
   */
  notifyInputCapacityAvailable(): void {
    this.sendPendingResyncRequests();
  }

  subscribeResize(
    listener: (
      columns: number,
      rows: number,
      cellWidth?: number,
      cellHeight?: number,
    ) => void,
  ): () => void {
    this.resizeListeners.add(listener);
    listener(
      this.latestResize.columns,
      this.latestResize.rows,
      this.latestResize.cellWidth,
      this.latestResize.cellHeight,
    );
    return () => {
      this.resizeListeners.delete(listener);
    };
  }

  private sendPendingResyncRequests(): void {
    while (true) {
      const request = this.decoder.takeResyncRequest(
        maximumWASIResyncControlBytes,
      );
      if (!request) {
        return;
      }
      // Only a refused delivery (a closed pipe or a refusing consumer) leaves
      // the request pending. Subscribers are observers: a decline from one
      // does not undo a delivery, and retrying would send a second copy.
      const delivered = deliverToStdIOPipe(
        this.stdin,
        encodeResyncControlMessage(request),
      );
      if (!delivered) {
        this.decoder.resyncRequestDeliveryFailed(request);
        return;
      }
    }
  }

  dispose(): void {
    this.detachStdout?.();
    this.detachStderr?.();
    this.resizeListeners.clear();
    this.stdin.close();
    this.stdout.close();
    this.stderr.close();
  }
}

export { encodeRenderStyleControlMessage, encodeResizeControlMessage };
