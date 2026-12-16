import { diagnosticText } from "../DiagnosticText.ts";
import { validateWasmExecutionProfile } from "./WasmExecutionProfile.ts";

const phases = [
  "worker",
  "setup",
  "fetch",
  "compile",
  "validate",
  "instantiate",
  "run",
] as const;
export type WasmFailurePhase = (typeof phases)[number];

export interface WasmArtifact {
  byteLength?: number;
  sha256?: string;
}

/** The part of a terminal failure that can cross a worker boundary. */
export interface WasmExecutionFailure extends WasmArtifact {
  phase: WasmFailurePhase;
  name: string;
  message: string;
  stack?: string;
}

export function wasmFile(url: URL): string {
  if (!["http:", "https:", "file:"].includes(url.protocol)) return "app.wasm";
  const file = url.pathname.slice(url.pathname.lastIndexOf("/") + 1);
  return /^[\w.-]{1,120}\.wasm$/i.test(file) ? file : "app.wasm";
}

export function executionFailure(
  error: unknown,
  phase: WasmFailurePhase,
  artifact: WasmArtifact = {},
): WasmExecutionFailure {
  const failure: WasmExecutionFailure = {
    phase: phases.includes(phase) ? phase : "worker",
    name: "Error",
    message: "WASM execution failed",
  };
  if (
    Number.isSafeInteger(artifact.byteLength) &&
    (artifact.byteLength ?? -1) >= 0
  )
    failure.byteLength = artifact.byteLength;
  if (
    typeof artifact.sha256 === "string" &&
    /^[0-9a-f]{64}$/.test(artifact.sha256)
  )
    failure.sha256 = artifact.sha256;
  // Some engines compute Error.stack lazily. Even a throwing getter must
  // leave enough information to stop the scene and let the user recover.
  try {
    const source = error as Error | undefined;
    failure.name = diagnosticText(source?.name, 96) || failure.name;
    failure.message =
      diagnosticText(
        typeof error === "string" ? error : source?.message,
        512,
      ) || failure.message;
    const stack = diagnosticText(source?.stack);
    if (stack) failure.stack = stack;
  } catch {
    // Keep the fields already read.
  }
  return failure;
}

/** Matches Swift's FeatureFlags.booleanValue and the WASI defaults. */
export function effectiveStackProfile(environment: Record<string, string>) {
  function flag(value: string | undefined, fallback: boolean): boolean {
    const normalized = value?.trim().toLowerCase();
    if (normalized === undefined) return fallback;
    if (["1", "true", "yes", "on"].includes(normalized)) return true;
    if (["", "0", "false", "no", "off", "none"].includes(normalized))
      return false;
    return fallback;
  }
  const lean = flag(environment.SWIFTTUI_STACK_LEAN_PROFILE, true);
  return {
    lean,
    leanRetainedReuse:
      lean && flag(environment.SWIFTTUI_LEAN_RETAINED_REUSE, false),
  };
}

async function sha256(
  bytes: Uint8Array<ArrayBuffer>,
): Promise<string | undefined> {
  try {
    const hash = await globalThis.crypto.subtle.digest("SHA-256", bytes);
    return Array.from(new Uint8Array(hash), (b) =>
      b.toString(16).padStart(2, "0"),
    ).join("");
  } catch {
    // Web Crypto is optional. A diagnostic cannot prevent the app from running.
    return undefined;
  }
}

/** Shared command loader. The two execution modes still own their WASI imports. */
export class WasmExecution {
  phase: WasmFailurePhase = "setup";
  private byteLength?: number;
  private digest?: Promise<string | undefined>;

  constructor(private readonly identifyModule = false) {}

  async compile(
    url: string | URL,
    imports: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<WebAssembly.Module> {
    this.phase = "fetch";
    const response = await fetch(url, { signal });
    if (!response.ok)
      throw new Error(`Failed to load WASM (HTTP ${response.status})`);
    const bytes = new Uint8Array(await response.arrayBuffer());
    this.byteLength = bytes.byteLength;
    // Only an opted-in failure observer needs a fingerprint. Compute it
    // alongside compilation so no copy of the module is held until failure.
    if (this.identifyModule) this.digest = sha256(bytes);
    this.phase = "compile";
    const module = await WebAssembly.compile(bytes);
    this.phase = "validate";
    validateWasmExecutionProfile(module, bytes, imports);
    this.phase = "instantiate";
    return module;
  }

  async failure(error: unknown): Promise<WasmExecutionFailure> {
    return executionFailure(error, this.phase, {
      byteLength: this.byteLength,
      sha256: await this.digest,
    });
  }

  exitFailure(code: number): Promise<WasmExecutionFailure> {
    return this.failure({
      name: "WASIProcExit",
      message: `SwiftTUI WASI app exited with code ${code}.`,
    });
  }
}
