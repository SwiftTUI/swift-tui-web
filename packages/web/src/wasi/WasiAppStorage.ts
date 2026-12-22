import { Fd, WASI, wasi } from "@bjorn3/browser_wasi_shim";

const keyLimit = 240;
const valueLimit = 65_536;
const empty = new Uint8Array();
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const encoder = new TextEncoder();

export interface AppStorageAccess {
  request(data: Uint8Array): Uint8Array | undefined;
  takeChange(): boolean;
  dispose(): void;
}

// One write is one request. Decode strictly, including a leading BOM, and
// split only the header so values can contain newlines and zero bytes.
function parseRequest(data: Uint8Array) {
  if (data.byteLength > 4 + keyLimit + 1 + valueLimit) return;
  const newline = data.indexOf(10);
  const end = newline < 0 ? data.length : newline;
  if (end > 7 + keyLimit) return;
  try {
    const header = utf8.decode(data.subarray(0, end));
    const match = /^(get|set|remove) ((?:[a-z0-9_-]|~[a-f0-9]{2})*)$/.exec(
      header,
    );
    if (!match || match[2] === undefined || match[2].length > keyLimit) return;
    const key = match[2];
    const op = match[1];
    if (op === "set") {
      if (newline < 0) return;
      const bytes = data.subarray(end + 1);
      if (!bytes.length || bytes.length > valueLimit) return;
      return { op, key, value: utf8.decode(bytes) };
    }
    if (newline < 0) return { op, key };
  } catch {
    // Malformed UTF-8 is an invalid request. Never log its contents.
  }
}

// Storage events reach other documents only. Notify sibling scenes in this
// document directly, without copying values or enumerating localStorage.
const peers = new Set<{ storage: Storage; prefix: string; mark(): void }>();

export function createAppStorage(
  wasmURL: URL,
  storage?: Storage,
  changeCell?: SharedArrayBuffer,
): AppStorageAccess | undefined {
  if (wasmURL.protocol !== "https:" && wasmURL.protocol !== "http:") return;
  try {
    storage ??= globalThis.localStorage;
  } catch {
    // Sandboxed pages can throw even when accessing the localStorage getter.
    return;
  }
  if (!storage) return;
  const prefix = `swifttui:app-storage:v1:${encodeURIComponent(wasmURL.origin + wasmURL.pathname)}:`;
  const cell = changeCell && new Int32Array(changeCell);
  let changed = false;
  const peer = {
    storage,
    prefix,
    mark() {
      if (cell) Atomics.store(cell, 0, 1);
      else changed = true;
    },
  };
  const onStorage = (event: StorageEvent) => {
    if (
      event.storageArea === storage &&
      (event.key === null || event.key.startsWith(prefix))
    )
      peer.mark();
  };
  peers.add(peer);
  globalThis.window?.addEventListener?.("storage", onStorage);
  return {
    request(data) {
      const request = parseRequest(data);
      if (!request || !peers.has(peer)) return;
      const name = prefix + request.key;
      try {
        if (request.op === "get") {
          const value = peer.storage.getItem(name);
          if (value === null) return empty;
          if (!value || value.length > valueLimit) return;
          const bytes = encoder.encode(value);
          if (bytes.length > valueLimit || utf8.decode(bytes) !== value) return;
          return bytes;
        }
        if (request.value !== undefined)
          peer.storage.setItem(name, request.value);
        else peer.storage.removeItem(name);
      } catch {
        // Storage can be revoked or full. The guest retains its in-memory copy.
        return;
      }
      for (const other of peers) {
        if (
          other !== peer &&
          other.prefix === prefix &&
          other.storage === storage
        )
          other.mark();
      }
      return empty;
    },
    takeChange() {
      if (cell) return Atomics.exchange(cell, 0, 0) !== 0;
      const result = changed;
      changed = false;
      return result;
    },
    dispose() {
      peers.delete(peer);
      globalThis.window?.removeEventListener?.("storage", onStorage);
    },
  };
}

export class AppStorageFd extends Fd {
  private pending?: Uint8Array;

  constructor(private readonly access: AppStorageAccess) {
    super();
  }

  override fd_prestat_get() {
    // wasi-libc probes fd 3 for preopened directories. This character device
    // ends that search. The shim's default NOTSUP makes libc exit with 71.
    return { ret: wasi.ERRNO_BADF, prestat: null };
  }

  override fd_fdstat_get() {
    const fdstat = new wasi.Fdstat(wasi.FILETYPE_CHARACTER_DEVICE, 0);
    fdstat.fs_rights_base = BigInt(wasi.RIGHTS_FD_READ | wasi.RIGHTS_FD_WRITE);
    return { ret: wasi.ERRNO_SUCCESS, fdstat };
  }

  override fd_filestat_get() {
    return {
      ret: wasi.ERRNO_SUCCESS,
      filestat: new wasi.Filestat(0n, wasi.FILETYPE_CHARACTER_DEVICE, 0n),
    };
  }

  override fd_write(data: Uint8Array) {
    this.pending = undefined;
    const request = parseRequest(data);
    if (!request) return { ret: wasi.ERRNO_INVAL, nwritten: 0 };
    const result = this.access.request(data);
    if (!result) return { ret: wasi.ERRNO_IO, nwritten: 0 };
    if (request.op === "get") this.pending = result;
    return { ret: wasi.ERRNO_SUCCESS, nwritten: data.byteLength };
  }

  override fd_read(size: number) {
    const data =
      this.pending ??
      (size > 0 && this.access.takeChange() ? Uint8Array.of(1) : empty);
    this.pending = undefined;
    return size < data.length
      ? { ret: wasi.ERRNO_NOBUFS, data: empty }
      : { ret: wasi.ERRNO_SUCCESS, data };
  }
}

// Install the capability and descriptor together. A host-provided environment
// cannot opt an old worker or a page without storage into the protocol.
export function createAppWasi(
  environment: Record<string, string>,
  stdio: [Fd, Fd, Fd],
  access?: AppStorageAccess,
): WASI {
  const env = Object.entries(environment)
    .filter(([key]) => key !== "SWIFTTUI_APP_STORAGE")
    .map(([key, value]) => `${key}=${value}`);
  const fds: Fd[] = stdio;
  if (access) {
    env.push("SWIFTTUI_APP_STORAGE=1");
    fds.push(new AppStorageFd(access));
  }
  return new WASI(["app.wasm"], env, fds);
}

export interface AppStorageMessage {
  type: "app-storage";
  request: Uint8Array;
  response: SharedArrayBuffer;
}

// The first Int32 is 0 while pending, -1 on failure, or byte count + 1.
// Only a get needs reply payload space. Each request has its own buffer so
// a late response cannot satisfy a later request.
const statusBytes = Int32Array.BYTES_PER_ELEMENT;

function responseSize(request: Uint8Array): number {
  return statusBytes + (request[0] === "g".charCodeAt(0) ? valueLimit : 0);
}

export function workerAppStorage(
  post: (message: AppStorageMessage) => void,
  timeoutMilliseconds = 1000,
  changeCell?: SharedArrayBuffer,
): AppStorageAccess {
  const cell = changeCell && new Int32Array(changeCell);
  return {
    request(request) {
      try {
        const response = new SharedArrayBuffer(responseSize(request));
        const status = new Int32Array(response, 0, 1);
        post({ type: "app-storage", request: request.slice(), response });
        if (Atomics.wait(status, 0, 0, timeoutMilliseconds) === "timed-out")
          Atomics.compareExchange(status, 0, 0, -1);
        const length = Atomics.load(status, 0) - 1;
        if (length >= 0) return new Uint8Array(response, statusBytes, length);
      } catch {
        // A failed message or unavailable worker wait is a storage failure.
      }
    },
    takeChange: () => !!cell && Atomics.exchange(cell, 0, 0) !== 0,
    dispose() {},
  };
}

export function respondToAppStorage(
  { request, response }: AppStorageMessage,
  access: AppStorageAccess | undefined,
): void {
  if (
    typeof SharedArrayBuffer === "undefined" ||
    !(response instanceof SharedArrayBuffer) ||
    !(request instanceof Uint8Array) ||
    request.buffer instanceof SharedArrayBuffer ||
    response.byteLength !== responseSize(request)
  )
    return;
  const status = new Int32Array(response, 0, 1);
  if (Atomics.load(status, 0) !== 0) return;
  const result = access?.request(request);
  if (result) new Uint8Array(response, statusBytes).set(result);
  Atomics.store(status, 0, result ? result.length + 1 : -1);
  Atomics.notify(status, 0);
}
