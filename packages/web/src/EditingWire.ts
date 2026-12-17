import {
  CELL_TEXT_BYTES,
  CLIPBOARD_OPERATION_TOKENS,
  type CLIPBOARD_OUTCOME_TOKENS,
  EDITING_CAPTURE_FIELDS,
  EDITING_CAPTURES,
  EDITING_CLIPBOARD_FIELDS,
  type EDITING_COMMAND_TOKENS,
  type EDITING_CONVENTION_TOKENS,
  EDITING_KEY_TOKENS,
  type EDITING_PHASE_TOKENS,
  EDITING_TARGET_BYTES,
  EDITING_TEXT_BYTES,
  METADATA_ENTRIES,
  normalizeWireUInt64,
  RECORD_BYTES,
} from "./HostContract.generated.ts";
import { fitsUTF8 } from "./HostWireBudget.ts";
import type { HostWireRect } from "./HostWireTransport.ts";

export type EditingConvention = (typeof EDITING_CONVENTION_TOKENS)[number];
export type EditingCommand = (typeof EDITING_COMMAND_TOKENS)[number];
export type EditingKey = (typeof EDITING_KEY_TOKENS)[number];
export type ClipboardOutcome = (typeof CLIPBOARD_OUTCOME_TOKENS)[number];

export interface EditingCapture {
  key: EditingKey;
  character?: string;
  modifiers: number;
}

export interface EditingClipboard {
  id: string;
  operation: (typeof CLIPBOARD_OPERATION_TOKENS)[number];
  text?: string;
}

/** Repeated on full and delta frames, scoped to the browser connection. */
export interface BrowserEditingFrame {
  generation: string;
  target: string;
  revision: string;
  acknowledged: string;
  accepted: boolean;
  capture: EditingCapture[];
  editor?: "secureField" | "textField" | "textEditor";
  editable?: boolean;
  /** Swift intentionally rewrote the last accepted typed grapheme. */
  typingTransformed?: boolean;
  panelActive?: boolean;
  clipboard?: EditingClipboard;
  caret?: HostWireRect;
  anchorBounds?: HostWireRect;
  selectionRects?: HostWireRect[];
  visibleRange?: [number, number];
}

export interface BrowserKey extends EditingCapture {
  phase: "press" | "repeat";
  alternate?: string;
  capsLock?: boolean;
  numLock?: boolean;
}

export interface BrowserTextEdit {
  phase: (typeof EDITING_PHASE_TOKENS)[number];
  start: number;
  end: number;
  replacement: string;
  dropX?: number;
  dropY?: number;
  anchor: number;
  head: number;
}

export interface BrowserClipboardResult {
  requestID: string;
  outcome: ClipboardOutcome;
  text?: string;
}

export type BrowserInput =
  | { name: "key2"; data: BrowserKey }
  | { name: "textEdit2"; data: BrowserTextEdit | { command: EditingCommand } }
  | { name: "clipboardResult2"; data: BrowserClipboardResult };

/** Express the local platform. The server OS says nothing about the keyboard. */
export function browserEditingConvention(
  platform = (
    globalThis.window?.navigator as
      | (Navigator & { userAgentData?: { platform?: string } })
      | undefined
  )?.userAgentData?.platform ??
    globalThis.window?.navigator?.platform ??
    "",
): EditingConvention {
  if (/^(Mac|iPhone|iPad|iPod|iOS)/i.test(platform)) return "apple";
  if (/^(Win|Linux|X11|Android|Chrome OS|CrOS)/i.test(platform))
    return "desktop";
  return "unknownBrowser";
}

export function editingTextFits(value: unknown): value is string {
  return (
    typeof value === "string" &&
    fitsUTF8(value, EDITING_TEXT_BYTES) &&
    !/\p{Cs}/u.test(value)
  );
}

const segmenter =
  typeof Intl.Segmenter === "function"
    ? new Intl.Segmenter(undefined, { granularity: "grapheme" })
    : undefined;

export function isEditingCharacter(value: unknown): value is string {
  if (
    typeof value !== "string" ||
    !value ||
    !fitsUTF8(value, CELL_TEXT_BYTES) ||
    /[\p{Cc}\p{Cs}]/u.test(value)
  )
    return false;
  return segmenter
    ? segmenter.segment(value).containing(0)?.segment === value
    : Array.from(value).length === 1;
}

function hasOnly(value: unknown, allowed: readonly string[]): boolean {
  return (
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    Object.keys(value).every((key) => allowed.includes(key))
  );
}

function counter(value: unknown, positive = false): value is string {
  return (
    typeof value === "string" &&
    (!positive || value !== "0") &&
    normalizeWireUInt64(value) === value
  );
}

function capture(value: EditingCapture): boolean {
  return (
    hasOnly(value, EDITING_CAPTURE_FIELDS) &&
    EDITING_KEY_TOKENS.includes(value.key) &&
    Number.isInteger(value.modifiers) &&
    value.modifiers >= 0 &&
    value.modifiers <= 63 &&
    (value.key === "character"
      ? isEditingCharacter(value.character)
      : value.character === undefined)
  );
}

function clipboard(value: EditingClipboard, secure: boolean): boolean {
  return (
    hasOnly(value, EDITING_CLIPBOARD_FIELDS) &&
    counter(value.id) &&
    CLIPBOARD_OPERATION_TOKENS.includes(value.operation) &&
    (value.operation === "read"
      ? value.text === undefined
      : !secure && editingTextFits(value.text))
  );
}

function offset(value: number): boolean {
  return Number.isInteger(value) && value >= 0 && value <= 2147483647;
}

function rect(value: HostWireRect): boolean {
  return Array.isArray(value) && value.length === 4 && value.every(offset);
}

export function isBrowserEditingFrame(
  value: unknown,
): value is BrowserEditingFrame {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const frame = value as BrowserEditingFrame;
  const secure = frame.editor === "secureField";
  if (
    frame.typingTransformed !== undefined &&
    (frame.typingTransformed !== true ||
      !frame.accepted ||
      frame.acknowledged === "0" ||
      secure ||
      !frame.editable ||
      !frame.editor ||
      frame.panelActive)
  )
    return false;
  if (
    !frame.editor &&
    (frame.anchorBounds !== undefined ||
      frame.caret !== undefined ||
      frame.visibleRange !== undefined ||
      frame.selectionRects !== undefined ||
      frame.panelActive !== undefined)
  )
    return false;
  if (
    frame.panelActive !== undefined &&
    (typeof frame.panelActive !== "boolean" || (secure && frame.panelActive))
  )
    return false;
  return (
    counter(frame.generation, true) &&
    counter(frame.revision) &&
    counter(frame.acknowledged) &&
    typeof frame.accepted === "boolean" &&
    typeof frame.target === "string" &&
    frame.target.length > 0 &&
    fitsUTF8(frame.target, EDITING_TARGET_BYTES) &&
    !/\p{Cs}/u.test(frame.target) &&
    Array.isArray(frame.capture) &&
    frame.capture.length <= EDITING_CAPTURES &&
    frame.capture.every(capture) &&
    (frame.editor === undefined
      ? frame.editable === undefined && frame.clipboard === undefined
      : (secure ||
          frame.editor === "textField" ||
          frame.editor === "textEditor") &&
        typeof frame.editable === "boolean") &&
    (frame.clipboard === undefined || clipboard(frame.clipboard, secure)) &&
    (frame.anchorBounds === undefined ||
      (!secure && rect(frame.anchorBounds))) &&
    (frame.caret === undefined || (!secure && rect(frame.caret))) &&
    (frame.selectionRects === undefined ||
      (!secure &&
        Array.isArray(frame.selectionRects) &&
        frame.selectionRects.length <= METADATA_ENTRIES &&
        frame.selectionRects.every(rect))) &&
    (frame.visibleRange === undefined ||
      (!secure &&
        Array.isArray(frame.visibleRange) &&
        frame.visibleRange.length === 2 &&
        frame.visibleRange.every(offset) &&
        frame.visibleRange[0] <= frame.visibleRange[1]))
  );
}

const encoder = new TextEncoder();

/** Form one indivisible record. Input has already passed DOM-specific checks. */
export function encodeBrowserInput(
  frame: BrowserEditingFrame,
  sequence: string,
  input: BrowserInput,
): Uint8Array | undefined {
  const body = JSON.stringify({
    sequence,
    target: frame.target,
    generation: frame.generation,
    ...(input.name === "textEdit2" ? { revision: frame.revision } : {}),
    ...input.data,
  });
  // JSON escaping can exceed the record budget even for a small source string.
  const record = `\x1e${input.name}:${body}`;
  if (!fitsUTF8(record, RECORD_BYTES)) return undefined;
  return encoder.encode(`${record}\n`);
}
