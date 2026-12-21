import {
  WebHostSceneRuntime,
  type WebHostSceneRuntimeOptions,
} from "../WebHostSceneRuntime.ts";
import type { BrowserWASIBridge } from "./BrowserWASIBridge.ts";
import { MainThreadWasmExecutor } from "./MainThreadWasmExecutor.ts";
import {
  createSharedInputQueue,
  type SharedInputQueueBuffers,
  SharedInputQueueWriter,
} from "./SharedInputQueue.ts";
import {
  type AppStorageAccess,
  createAppStorage,
  respondToAppStorage,
} from "./WasiAppStorage.ts";
import {
  mainThreadStackProfileEnvironmentDefaults,
  resolveWasmEngineCapabilities,
  type WasmEngineCapabilities,
} from "./WasmEngineCapabilities.ts";
import {
  effectiveStackProfile,
  executionFailure,
  type WasmArtifact,
  type WasmExecutionFailure,
  wasmFile,
} from "./WasmExecution.ts";
import {
  createWasmPauseCell,
  setWasmPauseCellPaused,
} from "./WasmRuntimePause.ts";
import type {
  StartWasmSceneWorkerMessage,
  WasmSceneWorkerResponse,
} from "./WasmSceneWorker.ts";

const workerModuleURL = new URL("./wasm-scene-worker.js", import.meta.url);

/** Bounded details for a stopped WASI scene. Never contains the environment or input stream. */
export interface WasmSceneFailure
  extends Omit<WasmExecutionFailure, keyof WasmArtifact> {
  sceneId: string;
  executionMode: WasmExecutionMode;
  capabilities: WasmEngineCapabilities;
  stackProfile: { lean: boolean; leanRetainedReuse: boolean };
  wasm: WasmArtifact & { file: string };
}

export interface WasmSceneResizeEvent {
  sceneId: string;
  columns: number;
  rows: number;
  cellWidth?: number;
  cellHeight?: number;
}

export interface WasmSceneRuntimeHandle {
  readonly descriptor: WebHostSceneRuntime["descriptor"];
  sendInput(chunk: Uint8Array): void;
}

/**
 * One logical input write settled by the main thread, reported through
 * {@link WasmSceneRuntimeFactoryOptions.onInputWritten}.
 *
 * In worker mode the write lands in the shared stdin ring; `writtenAt` is
 * taken when the write's promise settles, which for the ordinary synchronous
 * fast path is the microtask right after the bytes were stored. A write that
 * had to stream through the ring settles later. In main-thread (JSPI) mode
 * the bytes go straight to the executor's stdin queue and the event is
 * reported synchronously. This is a diagnostic seam for input-latency
 * measurement: it marks where the host's part of ingress ends, not when the
 * app read the bytes.
 */
export interface WasmSceneInputWrittenEvent {
  /** Bytes in the logical write. */
  bytes: number;
  /** `performance.now()` when the write settled. */
  writtenAt: number;
  /**
   * `written`: every byte landed; `partial`: the write ran out of its
   * deadline and the tail was dropped (also reported as a runtime issue);
   * `closed`: the queue was closed before the write.
   */
  status: "written" | "partial" | "closed";
  /** Bytes that landed — equal to `bytes` when `written`. */
  bytesWritten: number;
}

export type WasmExecutionMode = "worker" | "main-thread";
export type WasmExecutionModePreference = WasmExecutionMode | "auto";

export interface WasmSceneRuntimeFactoryOptions {
  onSceneResize?(event: WasmSceneResizeEvent): void;
  onRuntimeCreated?(runtime: WasmSceneRuntimeHandle): void;
  /** Called once if execution fails. Opts into hashing the loaded WASM bytes. */
  onFailure?(failure: WasmSceneFailure): void;
  workerModuleURL?: string | URL;
  /**
   * How to execute the wasm app. "worker" is the classic path
   * (`Atomics.wait` stdin, needs SharedArrayBuffer/COOP/COEP). "main-thread"
   * runs on the page's thread via WebAssembly JSPI — larger stack budget,
   * no COOP/COEP requirement, at
   * the cost of sharing the main thread. "auto" (default) picks main-thread
   * only where workers cannot run (SharedArrayBuffer unavailable and JSPI
   * present); workers everywhere else.
   */
  executionMode?: WasmExecutionModePreference;
  /**
   * Called when each logical input write settles. Diagnostic seam; unset
   * (the default) costs nothing. See {@link WasmSceneInputWrittenEvent}.
   */
  onInputWritten?(event: WasmSceneInputWrittenEvent): void;
}

export function resolveWasmExecutionMode(
  preference: WasmExecutionModePreference,
  capabilities: WasmEngineCapabilities,
  sharedInputQueueAvailable: boolean,
): WasmExecutionMode {
  if (!["auto", "worker", "main-thread"].includes(preference)) {
    throw new Error(`wasi.profile.unsupportedMode: ${String(preference)}`);
  }
  if (preference !== "auto") {
    return preference;
  }
  if (!capabilities.supportsJSPI) {
    return "worker";
  }
  // Workers stay the auto default even on JSPI-capable engines: main-thread
  // execution shares the page's thread. The September 2026 compiled-app
  // qualification missed the animation/deep-tree responsiveness bounds on
  // both tested JSPI engines. JSPI's auto role remains running
  // where workers cannot — pages without cross-origin isolation.
  if (!sharedInputQueueAvailable) {
    return "main-thread";
  }
  return "worker";
}

export function createWasmSceneRuntimeFactory(
  wasmURL: URL,
  factoryOptions: WasmSceneRuntimeFactoryOptions = {},
): (options: WebHostSceneRuntimeOptions) => WebHostSceneRuntime {
  return (options) => {
    const runtime = new WasmSceneRuntime(options, wasmURL, factoryOptions);
    try {
      factoryOptions.onRuntimeCreated?.(runtime);
      return runtime;
    } catch (error) {
      // The runtime owns its section as soon as construction returns.
      runtime.dispose();
      throw error;
    }
  };
}

class WasmSceneRuntime extends WebHostSceneRuntime {
  private readonly wasiBridge?: BrowserWASIBridge;
  private readonly wasmURL: URL;
  private readonly onFailure?: WasmSceneRuntimeFactoryOptions["onFailure"];
  private readonly onSceneFailure?: WebHostSceneRuntimeOptions["onSceneFailure"];
  private readonly capabilities = resolveWasmEngineCapabilities();
  private executionMode: WasmExecutionMode = "worker";
  private stackProfile = effectiveStackProfile({});
  private readonly onSceneResize?: (event: WasmSceneResizeEvent) => void;
  private readonly workerModuleURL: string | URL;
  private readonly executionModePreference: WasmExecutionModePreference;
  private readonly inputQueue?: SharedInputQueueBuffers;
  private readonly inputWriter?: SharedInputQueueWriter;
  private readonly inputRouter: { route(chunk: Uint8Array): boolean };
  private readonly inputCapacityNotifier: {
    disposed: boolean;
    pending: boolean;
  };
  private readonly pauseCell?: SharedArrayBuffer;
  private readonly onInputWritten?: (event: WasmSceneInputWrittenEvent) => void;

  private detachBridgeInputListener?: () => void;
  private detachResizeListener?: () => void;
  private worker?: Worker;
  private executor?: MainThreadWasmExecutor;
  private appStorage?: AppStorageAccess;
  private didMount = false;
  private runtimeDisposed = false;
  private stopped = false;
  private suspended = false;

  constructor(
    options: WebHostSceneRuntimeOptions,
    wasmURL: URL,
    factoryOptions: WasmSceneRuntimeFactoryOptions,
  ) {
    let inputQueue: SharedInputQueueBuffers | undefined;
    let inputWriter: SharedInputQueueWriter | undefined;
    let pauseCell: SharedArrayBuffer | undefined;
    const inputCapacityNotifier = {
      disposed: false,
      pending: false,
    };
    // Captured before `super()`: the enqueue closure below cannot read `this`.
    const onInputWritten = factoryOptions.onInputWritten;

    try {
      inputQueue = createSharedInputQueue();
      inputWriter = new SharedInputQueueWriter(inputQueue);
      pauseCell = createWasmPauseCell();
    } catch {
      // Not fatal here: the main-thread (JSPI) mode runs without
      // SharedArrayBuffer. Surfaced at mount if the worker mode needs it.
      inputQueue = undefined;
      inputWriter = undefined;
    }

    // Input is streamed rather than all-or-nothing. A single ring write can
    // only enqueue what currently fits, so a paste larger than the free space
    // used to fail outright and drop the whole clipboard; `writeAsync` takes
    // `min(free, remaining)` bytes at a time and awaits the reader in between,
    // bounded by a 500 ms deadline. It never blocks — this is the main thread.
    // Assigned right after `super()`: `this` is unavailable until then, and the
    // reporter is only ever invoked from a settled promise afterwards.
    const overflowReporter: {
      report?: (bytesWritten: number, bytesRemaining: number) => void;
    } = {};

    const enqueueInput = (
      writer: SharedInputQueueWriter,
      chunk: Uint8Array,
    ): void => {
      void writer.writeAsync(chunk).then((outcome) => {
        onInputWritten?.({
          bytes: chunk.length,
          writtenAt: performance.now(),
          status: outcome.status,
          bytesWritten:
            outcome.status === "written" ? chunk.length : outcome.bytesWritten,
        });
        if (inputCapacityNotifier.disposed || outcome.status === "written") {
          return;
        }
        if (outcome.status === "closed") {
          return;
        }
        // Only a write that ran out of budget is reportable, and it is
        // reportable *into the app's mount*: silently losing the tail of a
        // paste is exactly the failure this stage exists to remove, so it must
        // not be console-only.
        overflowReporter.report?.(outcome.bytesWritten, outcome.bytesRemaining);
      });
      if (!inputCapacityNotifier.pending) {
        inputCapacityNotifier.pending = true;
        void writer.waitForCapacity(1).then((available) => {
          inputCapacityNotifier.pending = false;
          if (available && !inputCapacityNotifier.disposed) {
            (
              options.bridge as BrowserWASIBridge | undefined
            )?.notifyInputCapacityAvailable();
          }
        });
      }
    };

    const inputRouter = {
      route: (chunk: Uint8Array): boolean => {
        if (!inputWriter) {
          return false;
        }
        enqueueInput(inputWriter, chunk);
        return true;
      },
    };

    super({
      ...options,
      onInput: (chunk) => inputRouter.route(chunk),
    });
    overflowReporter.report = (bytesWritten, bytesRemaining) => {
      this.notifyInputOverflow(bytesWritten, bytesRemaining);
    };

    this.wasiBridge = options.bridge as BrowserWASIBridge | undefined;
    this.wasmURL = new URL(wasmURL.href);
    this.onFailure = factoryOptions.onFailure;
    this.onSceneFailure = options.onSceneFailure;
    this.onSceneResize = factoryOptions.onSceneResize;
    this.workerModuleURL = factoryOptions.workerModuleURL ?? workerModuleURL;
    this.executionModePreference = factoryOptions.executionMode ?? "auto";
    this.inputQueue = inputQueue;
    this.inputWriter = inputWriter;
    this.inputRouter = inputRouter;
    this.inputCapacityNotifier = inputCapacityNotifier;
    this.pauseCell = pauseCell;
    this.onInputWritten = onInputWritten;
  }

  /// Reports a logical input write that ran out of its deadline.
  ///
  /// Surfaced as a runtime issue rather than a console message: the tail of a
  /// paste going missing is a user-visible data loss, and the whole point of
  /// the chunked writer is that it should not happen silently.
  private notifyInputOverflow(
    bytesWritten: number,
    bytesRemaining: number,
  ): void {
    const message =
      bytesWritten === 0
        ? `Dropped ${bytesRemaining} byte(s) of terminal input: the app did not read from its input queue within 500 ms.`
        : `Delivered ${bytesWritten} byte(s) of terminal input and dropped ${bytesRemaining}: the app did not drain its input queue within 500 ms.`;
    this.notifyRuntimeIssue(
      {
        severity: "warning",
        code: "web.input.queueDeadlineExceeded",
        message,
        description: `SwiftTUI runtime warning [web.input.queueDeadlineExceeded] ${message}`,
        origin: "host",
      },
      true,
    );
  }

  protected override onRuntimeSuspensionChange(suspended: boolean): void {
    if (this.stopped) return;
    this.suspended = suspended;
    if (this.pauseCell) {
      setWasmPauseCellPaused(this.pauseCell, suspended);
    }
    this.executor?.setSuspended(suspended);
  }

  override async mount(): Promise<void> {
    if (this.didMount || this.runtimeDisposed) return;
    this.didMount = true;
    await super.mount();
    if (this.runtimeDisposed) return;
    this.executionMode = resolveWasmExecutionMode(
      this.executionModePreference,
      this.capabilities,
      this.inputQueue !== undefined && this.inputWriter !== undefined,
    );
    const bridge = this.wasiBridge;
    if (!bridge) {
      this.fail(
        executionFailure(
          "SwiftTUI WASI browser runtime requires a WASI bridge.",
          "setup",
        ),
      );
      return;
    }
    const environment: Record<string, string> = {
      ...(this.executionMode === "main-thread"
        ? mainThreadStackProfileEnvironmentDefaults(this.capabilities)
        : {}),
      ...bridge.environment,
    };
    // Custom workers may predate descriptor 3. Only the executing shim
    // advertises storage once it has installed the descriptor.
    delete environment.SWIFTTUI_APP_STORAGE;
    const changeCell =
      this.executionMode === "worker" && this.inputQueue
        ? new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT)
        : undefined;
    this.appStorage = createAppStorage(this.wasmURL, undefined, changeCell);
    this.stackProfile = effectiveStackProfile(environment);
    // consume() immediately drains the style, pointer and resize controls
    // queued during mount. Pick the live destination before attaching it.
    if (this.executionMode === "main-thread")
      this.prepareMainThreadExecutor(bridge, environment);
    this.detachBridgeInputListener = bridge.stdin.consume((chunk) => {
      return this.inputRouter.route(chunk);
    });
    this.detachResizeListener = bridge.subscribeResize(
      (columns, rows, cellWidth, cellHeight) => {
        this.onSceneResize?.({
          sceneId: this.descriptor.id,
          columns,
          rows,
          cellWidth,
          cellHeight,
        });
      },
    );

    if (this.runtimeDisposed) return;
    if (this.executor) {
      this.executor.start();
      return;
    }

    if (!this.inputQueue || !this.inputWriter) {
      this.fail(
        executionFailure(
          "[wasi.profile.requiresSharedMemory] SwiftTUI WASI browser runtime requires SharedArrayBuffer-backed stdin. Serve the app with COOP/COEP headers.",
          "setup",
        ),
      );
      return;
    }

    try {
      const worker = new Worker(this.workerModuleURL, { type: "module" });
      this.worker = worker;
      worker.addEventListener(
        "message",
        (event: MessageEvent<WasmSceneWorkerResponse>) => {
          if (this.worker === worker) this.handleWorkerMessage(event.data);
        },
      );
      worker.addEventListener("error", (event) => {
        // Report the bounded version once, without forwarding a URL-bearing
        // worker exception to the parent page's uncaught error handler.
        event.preventDefault();
        if (this.worker !== worker) return;
        this.fail(
          executionFailure(
            event.error ?? (event.message || "Failed to load worker module"),
            "worker",
          ),
        );
      });
      worker.addEventListener("messageerror", () => {
        if (this.worker === worker)
          this.fail(
            executionFailure("Could not read the worker response.", "worker"),
          );
      });
      const message: StartWasmSceneWorkerMessage = {
        type: "start",
        wasmURL: this.wasmURL.href,
        environment,
        inputQueue: this.inputQueue,
        pauseCell: this.pauseCell,
        appStorage: this.appStorage ? changeCell : undefined,
        identifyModule: !!this.onFailure,
      };
      worker.postMessage(message);
    } catch (error) {
      this.fail(executionFailure(error, "worker"));
    }
  }

  override dispose(): void {
    if (this.runtimeDisposed) return;
    this.runtimeDisposed = true;
    this.stopExecution();
    super.dispose();
  }

  private stopExecution(): void {
    if (this.stopped) return;
    this.stopped = true;
    this.inputCapacityNotifier.disposed = true;
    this.inputRouter.route = () => false;
    this.detachBridgeInputListener?.();
    this.detachResizeListener?.();
    this.wasiBridge?.stdin.close();
    this.inputWriter?.close();
    // Inactive retained scenes can be parked in Atomics.wait on this cell.
    // Wake that wait as well as stdin before terminating the worker so its
    // execution resources settle even when the scene was never resumed.
    if (this.pauseCell) setWasmPauseCellPaused(this.pauseCell, false);
    this.worker?.terminate();
    this.worker = undefined;
    this.appStorage?.dispose();
    this.appStorage = undefined;
    this.executor?.dispose();
    this.executor = undefined;
  }

  private prepareMainThreadExecutor(
    bridge: BrowserWASIBridge,
    environment: Record<string, string>,
  ): void {
    const executor = new MainThreadWasmExecutor({
      wasmURL: this.wasmURL.href,
      environment,
      appStorage: this.appStorage,
      identifyModule: !!this.onFailure,
      onStdout: (chunk) => !this.stopped && bridge.stdout.write(chunk),
      onStderr: (chunk) => !this.stopped && bridge.stderr.write(chunk),
      onExit: (code, failure) => this.exit(code, failure),
      onError: (_, failure) => this.fail(failure),
    });
    this.executor = executor;
    this.inputRouter.route = (chunk) => {
      executor.sendInput(chunk);
      this.onInputWritten?.({
        bytes: chunk.length,
        writtenAt: performance.now(),
        status: "written",
        bytesWritten: chunk.length,
      });
      return true;
    };
    executor.setSuspended(this.suspended);
  }

  private handleWorkerMessage(message: WasmSceneWorkerResponse): void {
    if (this.stopped) return;
    switch (message.type) {
      case "app-storage":
        respondToAppStorage(message, this.appStorage);
        break;
      case "stdout":
        this.wasiBridge?.stdout.write(message.chunk);
        break;
      case "stderr":
        this.wasiBridge?.stderr.write(message.chunk);
        break;
      case "exit":
        this.exit(message.code, message.failure);
        break;
      case "error":
        // Older workers may send the message alone. Bound fields from custom
        // workers too, before any of them reach a callback or the page.
        this.fail(
          executionFailure(message, message.phase ?? "worker", message),
        );
        break;
    }
  }

  private exit(code: number, failure?: WasmExecutionFailure): void {
    if (code === 0) {
      this.stopExecution();
      return;
    }
    this.fail(
      executionFailure(
        {
          name: "WASIProcExit",
          message: `SwiftTUI WASI app exited with code ${code}.`,
        },
        "run",
        failure,
      ),
    );
  }

  private fail(failure: WasmExecutionFailure): void {
    if (this.stopped) return;
    this.stopExecution();
    const { byteLength, sha256, ...details } = failure;
    const prefix =
      details.phase === "worker"
        ? "wasi.worker.startFailed"
        : `SwiftTUI WASI failure (${details.phase})`;
    const summary = `${prefix}: ${details.message.split(/[\r\n]/, 1)[0]}`;
    // A Swift fatal error may explain an otherwise generic WASM trap. Capture
    // only the page's existing diagnostic before writing our own trailer.
    const previousOutput = this.displayedOutput;
    try {
      if (this.wasiBridge) this.wasiBridge.stderr.write(`\n${summary}\n`);
      else this.writeOutput(summary);
    } catch {
      // A throwing subscriber must not prevent cleanup and retry.
      console.warn("[SwiftTUIWeb] WASI error output failed");
    }
    try {
      this.onSceneFailure?.(summary, previousOutput);
    } catch {
      console.warn("[SwiftTUIWeb] WASI scene failure handler threw");
    }
    if (this.onFailure)
      void this.reportFailure({
        ...details,
        sceneId: this.descriptor.id.slice(0, 256),
        executionMode: this.executionMode,
        capabilities: this.capabilities,
        stackProfile: this.stackProfile,
        wasm: { file: wasmFile(this.wasmURL), byteLength, sha256 },
      });
  }

  private async reportFailure(failure: WasmSceneFailure): Promise<void> {
    try {
      await this.onFailure?.(failure);
    } catch {
      // Diagnostic observers cannot prevent cleanup or trigger another failure.
      console.warn("[SwiftTUIWeb] WASI failure observer threw");
    }
  }
}
