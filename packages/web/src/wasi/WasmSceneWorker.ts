import { ConsoleStdout, Fd, type WASI, wasi } from "@bjorn3/browser_wasi_shim";
import {
  type SharedInputQueueBuffers,
  SharedInputQueueReader,
} from "./SharedInputQueue.ts";
import {
  type AppStorageMessage,
  createAppWasi,
  workerAppStorage,
} from "./WasiAppStorage.ts";
import { WasiPollScheduler } from "./WasiPollScheduler.ts";
import { WasmExecution, type WasmExecutionFailure } from "./WasmExecution.ts";
import {
  installPausableClockTimeGet,
  PausableMonotonicClock,
  WorkerWasmPauseGate,
} from "./WasmRuntimePause.ts";

export interface StartWasmSceneWorkerMessage {
  type: "start";
  wasmURL: string;
  environment: Record<string, string>;
  inputQueue: SharedInputQueueBuffers;
  /** Capture the module hash only when a host requested diagnostics. */
  identifyModule?: boolean;
  /**
   * Optional shared pause cell (see `createWasmPauseCell`). When present, the
   * main thread can suspend this scene: the worker parks between poll waits
   * and the app's monotonic clock freezes for the paused span. Absent on
   * messages from older runtimes — the worker then runs unpausable, as before.
   */
  pauseCell?: SharedArrayBuffer;
  /** A host-provided dirty bit also enables the FD 3 storage protocol. */
  appStorage?: SharedArrayBuffer;
}

export interface OutputWasmSceneWorkerMessage {
  type: "stdout" | "stderr";
  chunk: Uint8Array;
}

export interface ExitWasmSceneWorkerMessage {
  type: "exit";
  code: number;
  failure?: WasmExecutionFailure;
}

export interface ErrorWasmSceneWorkerMessage
  extends Partial<WasmExecutionFailure> {
  type: "error";
  message: string;
}

export type WasmSceneWorkerMessage = StartWasmSceneWorkerMessage;
export type WasmSceneWorkerResponse =
  | AppStorageMessage
  | OutputWasmSceneWorkerMessage
  | ExitWasmSceneWorkerMessage
  | ErrorWasmSceneWorkerMessage;

export function startWasmSceneWorker(): void {
  let started = false;
  globalThis.addEventListener(
    "message",
    (event: MessageEvent<WasmSceneWorkerMessage>) => {
      if (started || event.data.type !== "start") {
        return;
      }

      // A retry gets a fresh worker, stdin ring and application instance.
      started = true;
      void startWasmScene(event.data);
    },
  );
}

class BlockingInputFileDescriptor extends Fd {
  private readonly reader: SharedInputQueueReader;
  private readonly fdstat = (() => {
    const fdstat = new wasi.Fdstat(wasi.FILETYPE_CHARACTER_DEVICE, 0);
    fdstat.fs_rights_base = BigInt(wasi.RIGHTS_FD_READ);
    return fdstat;
  })();

  constructor(inputQueue: SharedInputQueueBuffers) {
    super();
    this.reader = new SharedInputQueueReader(inputQueue);
  }

  override fd_fdstat_get(): { ret: number; fdstat: wasi.Fdstat } {
    return {
      ret: wasi.ERRNO_SUCCESS,
      fdstat: this.fdstat,
    };
  }

  override fd_filestat_get(): { ret: number; filestat: wasi.Filestat } {
    return {
      ret: wasi.ERRNO_SUCCESS,
      filestat: new wasi.Filestat(0n, wasi.FILETYPE_CHARACTER_DEVICE, 0n),
    };
  }

  override fd_read(size: number): { ret: number; data: Uint8Array } {
    const chunk = this.reader.readAvailable(size);
    if (chunk) {
      return {
        ret: wasi.ERRNO_SUCCESS,
        data: chunk,
      };
    }

    if (this.reader.isClosed()) {
      return {
        ret: wasi.ERRNO_SUCCESS,
        data: new Uint8Array(),
      };
    }

    return {
      ret: wasi.ERRNO_AGAIN,
      data: new Uint8Array(),
    };
  }

  availableBytes(): number {
    return this.reader.availableBytes();
  }

  waitForReadable(timeoutMilliseconds?: number) {
    return this.reader.waitForReadable(timeoutMilliseconds);
  }

  isClosed(): boolean {
    return this.reader.isClosed();
  }
}

function installWasiPollScheduler(
  wasiBridge: WASI,
  stdin: BlockingInputFileDescriptor,
  pauseCell: SharedArrayBuffer | undefined,
): void {
  const originalPoll = wasiBridge.wasiImport.poll_oneoff;
  if (typeof originalPoll !== "function") {
    return;
  }

  const memory = (): WebAssembly.Memory | undefined =>
    wasiBridge.inst?.exports.memory as WebAssembly.Memory | undefined;

  const pauseClock = pauseCell ? new PausableMonotonicClock() : undefined;
  const pauseGate =
    pauseCell && pauseClock
      ? new WorkerWasmPauseGate(pauseCell, pauseClock)
      : undefined;
  if (pauseClock) {
    installPausableClockTimeGet(wasiBridge.wasiImport, memory, pauseClock);
  }

  const scheduler = new WasiPollScheduler({
    memory,
    stdin,
    fallbackPoll: (inPtr, outPtr, nsubscriptions, neventsPtr) =>
      originalPoll(inPtr, outPtr, nsubscriptions, neventsPtr) as number,
    nowMilliseconds: pauseClock
      ? () => pauseClock.nowMilliseconds()
      : undefined,
    pauseGate,
  });
  wasiBridge.wasiImport.poll_oneoff = (
    inPtr,
    outPtr,
    nsubscriptions,
    neventsPtr,
  ) => scheduler.pollOneOff(inPtr, outPtr, nsubscriptions, neventsPtr);
}

async function startWasmScene(
  message: StartWasmSceneWorkerMessage,
): Promise<void> {
  const execution = new WasmExecution(message.identifyModule);
  try {
    const stdin = new BlockingInputFileDescriptor(message.inputQueue);
    const wasiBridge = createAppWasi(
      message.environment,
      [
        stdin,
        new ConsoleStdout((chunk) => {
          postWorkerMessage({
            type: "stdout",
            chunk,
          });
        }),
        new ConsoleStdout((chunk) => {
          postWorkerMessage({
            type: "stderr",
            chunk,
          });
        }),
      ],
      message.appStorage instanceof SharedArrayBuffer &&
        message.appStorage.byteLength === Int32Array.BYTES_PER_ELEMENT
        ? workerAppStorage(postWorkerMessage, undefined, message.appStorage)
        : undefined,
    );
    installWasiPollScheduler(wasiBridge, stdin, message.pauseCell);

    const module = await execution.compile(
      message.wasmURL,
      wasiBridge.wasiImport,
    );
    const instance = await WebAssembly.instantiate(module, {
      wasi_snapshot_preview1: wasiBridge.wasiImport,
    });

    execution.phase = "run";
    // The command profile checked both memory and _start before instantiation.
    const exitCode = wasiBridge.start(
      instance as WebAssembly.Instance & Parameters<WASI["start"]>[0],
    );
    postWorkerMessage({
      type: "exit",
      code: exitCode,
      failure:
        exitCode === 0 ? undefined : await execution.exitFailure(exitCode),
    });
  } catch (error) {
    postWorkerMessage({
      type: "error",
      ...(await execution.failure(error)),
    });
  }
}

function postWorkerMessage(message: WasmSceneWorkerResponse): void {
  globalThis.postMessage(message);
}
