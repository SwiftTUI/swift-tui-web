import {
  ConsoleStdout,
  Fd,
  WASIProcExit,
  wasi,
} from "@bjorn3/browser_wasi_shim";
import { MainThreadInputQueue } from "./MainThreadInputQueue.ts";
import { type AppStorageAccess, createAppWasi } from "./WasiAppStorage.ts";
import { SuspendingWasiPollScheduler } from "./WasiPollScheduler.ts";
import { jspiConstructors } from "./WasmEngineCapabilities.ts";
import { WasmExecution, type WasmExecutionFailure } from "./WasmExecution.ts";
import {
  installPausableClockTimeGet,
  MainThreadWasmPauseGate,
  PausableMonotonicClock,
} from "./WasmRuntimePause.ts";

export interface MainThreadWasmExecutorOptions {
  wasmURL: string | URL;
  environment: Record<string, string>;
  appStorage?: AppStorageAccess;
  identifyModule?: boolean;
  onStdout(chunk: Uint8Array): void;
  onStderr(chunk: Uint8Array): void;
  onExit?(code: number, failure?: WasmExecutionFailure): void;
  onError?(message: string, failure: WasmExecutionFailure): void;
}

/**
 * Runs a SwiftTUI WASI app on the main thread using WebAssembly JSPI: the
 * `poll_oneoff` import is wrapped in `WebAssembly.Suspending`, so the app's
 * run loop suspends to the browser event loop instead of blocking a worker
 * on `Atomics.wait`. Requires JSPI; needs neither a worker nor
 * SharedArrayBuffer (and therefore no COOP/COEP headers).
 *
 * Disposal closes stdin; the SwiftTUI runner exits cooperatively on stdin
 * hangup, which resolves the promised `_start` call.
 */
export class MainThreadWasmExecutor {
  private readonly options: MainThreadWasmExecutorOptions;
  private readonly stdin = new MainThreadInputQueue();
  private readonly pauseClock = new PausableMonotonicClock();
  private readonly pauseGate = new MainThreadWasmPauseGate(this.pauseClock);
  private didStart = false;
  private disposed = false;
  private readonly loading = new AbortController();

  constructor(options: MainThreadWasmExecutorOptions) {
    this.options = options;
  }

  start(): void {
    if (this.didStart || this.disposed) {
      return;
    }
    this.didStart = true;
    void this.run();
  }

  sendInput(chunk: Uint8Array): void {
    this.stdin.write(chunk);
  }

  /**
   * Suspends or resumes the app: while suspended, the run loop parks between
   * `poll_oneoff` waits and the app's monotonic clock freezes, so a hidden
   * scene costs no CPU and resumes without a deadline catch-up burst.
   */
  setSuspended(suspended: boolean): void {
    this.pauseGate.setPaused(suspended);
  }

  dispose(): void {
    this.disposed = true;
    this.loading.abort();
    this.stdin.close();
    // Release a suspended run loop so it can observe the stdin hangup and
    // exit cooperatively instead of staying parked forever.
    this.pauseGate.setPaused(false);
  }

  private async run(): Promise<void> {
    const execution = new WasmExecution(this.options.identifyModule);
    try {
      const jspi = jspiConstructors();
      if (!jspi) {
        throw new Error(
          "wasi.profile.requiresJSPI: WebAssembly JSPI (Suspending/promising) is unavailable in this engine",
        );
      }

      const shim = createAppWasi(
        this.options.environment,
        [
          new MainThreadInputFileDescriptor(this.stdin),
          new ConsoleStdout((chunk) => this.options.onStdout(chunk)),
          new ConsoleStdout((chunk) => this.options.onStderr(chunk)),
        ],
        this.options.appStorage,
      );

      const instanceExports = (): { memory?: WebAssembly.Memory } | undefined =>
        (
          shim as unknown as {
            inst?: { exports: { memory?: WebAssembly.Memory } };
          }
        ).inst?.exports;
      const originalPoll = shim.wasiImport.poll_oneoff as (
        inPtr: number,
        outPtr: number,
        nsubscriptions: number,
        neventsPtr?: number,
      ) => number;
      const scheduler = new SuspendingWasiPollScheduler({
        memory: () => instanceExports()?.memory,
        stdin: this.stdin,
        fallbackPoll: (inPtr, outPtr, nsubscriptions, neventsPtr) =>
          originalPoll(inPtr, outPtr, nsubscriptions, neventsPtr),
        nowMilliseconds: () => this.pauseClock.nowMilliseconds(),
        pauseGate: this.pauseGate,
      });
      // Must run before `shim.wasiImport` is spread into the instantiate
      // imports below, or the wasm captures the unpausable clock.
      installPausableClockTimeGet(
        shim.wasiImport,
        () => instanceExports()?.memory,
        this.pauseClock,
      );

      const module = await execution.compile(
        this.options.wasmURL,
        shim.wasiImport,
        this.loading.signal,
      );
      if (this.disposed) return;
      const instance = await WebAssembly.instantiate(module, {
        wasi_snapshot_preview1: {
          ...shim.wasiImport,
          poll_oneoff: new jspi.Suspending(
            (
              inPtr: number,
              outPtr: number,
              nsubscriptions: number,
              neventsPtr: number,
            ) =>
              scheduler.pollOneOff(inPtr, outPtr, nsubscriptions, neventsPtr),
          ),
        },
      });
      if (this.disposed) return;
      (shim as unknown as { inst: WebAssembly.Instance }).inst =
        instance as WebAssembly.Instance;

      execution.phase = "run";
      const start = jspi.promising(
        (instance as WebAssembly.Instance).exports._start,
      );
      try {
        await start();
        if (!this.disposed) this.options.onExit?.(0);
      } catch (error) {
        if (error instanceof WASIProcExit) {
          const failure =
            error.code === 0
              ? undefined
              : await execution.exitFailure(error.code);
          if (!this.disposed) this.options.onExit?.(error.code, failure);
          return;
        }
        throw error;
      }
    } catch (error) {
      if (this.disposed) return;
      const failure = await execution.failure(error);
      if (!this.disposed) this.options.onError?.(failure.message, failure);
    }
  }
}

class MainThreadInputFileDescriptor extends Fd {
  private readonly queue: MainThreadInputQueue;
  private readonly fdstat = (() => {
    const fdstat = new wasi.Fdstat(wasi.FILETYPE_CHARACTER_DEVICE, 0);
    fdstat.fs_rights_base = BigInt(wasi.RIGHTS_FD_READ);
    return fdstat;
  })();

  constructor(queue: MainThreadInputQueue) {
    super();
    this.queue = queue;
  }

  override fd_fdstat_get(): { ret: number; fdstat: wasi.Fdstat } {
    return { ret: wasi.ERRNO_SUCCESS, fdstat: this.fdstat };
  }

  override fd_filestat_get(): { ret: number; filestat: wasi.Filestat } {
    return {
      ret: wasi.ERRNO_SUCCESS,
      filestat: new wasi.Filestat(0n, wasi.FILETYPE_CHARACTER_DEVICE, 0n),
    };
  }

  override fd_read(size: number): { ret: number; data: Uint8Array } {
    const chunk = this.queue.readAvailable(size);
    if (chunk) {
      return { ret: wasi.ERRNO_SUCCESS, data: chunk };
    }
    if (this.queue.isClosed()) {
      return { ret: wasi.ERRNO_SUCCESS, data: new Uint8Array() };
    }
    return { ret: wasi.ERRNO_AGAIN, data: new Uint8Array() };
  }
}
