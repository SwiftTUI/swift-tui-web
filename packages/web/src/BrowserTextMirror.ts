import { type BrowserTextEdit, isEditingCharacter } from "./EditingWire.ts";
import type { HostWireAccessibilityNode } from "./HostWireTransport.ts";

/** Both the DOM and the bridge count UTF-16 units. A textarea normalizes any
 * CRLF (two units in the document) to one LF in its value and selection. */
export interface TextMirror {
  text: string;
  anchor: number;
  head: number;
}

export function sameMirror(
  a: TextMirror | undefined,
  b: TextMirror | undefined,
): boolean {
  return a?.text === b?.text && a?.anchor === b?.anchor && a?.head === b?.head;
}

export function documentMirror(
  node?: HostWireAccessibilityNode,
): TextMirror | undefined {
  if (!node || node.role === "secureField") return;
  const text = node.value?.type === "text" ? node.value.value : "";
  const [anchor, head] = node.textSelection ?? [text.length, text.length];
  return { text, anchor, head };
}

export function nativeMirror(document: TextMirror): TextMirror {
  const { text, anchor, head } = document;
  if (!text.includes("\r")) return document;
  const normalized = (value: string) => value.replace(/\r\n?/g, "\n");
  return {
    text: normalized(text),
    anchor: normalized(text.slice(0, anchor)).length,
    head: normalized(text.slice(0, head)).length,
  };
}

function documentOffset(text: string, offset: number): number {
  let index = text.indexOf("\r\n");
  while (index !== -1 && index < offset) {
    offset++;
    index = text.indexOf("\r\n", index + 2);
  }
  return offset;
}

export function selectionEdit(
  previous: TextMirror,
  selection: TextMirror,
): BrowserTextEdit | undefined {
  const native = nativeMirror(previous);
  if (native.text !== selection.text || sameMirror(native, selection)) return;
  return {
    phase: "selection",
    start: 0,
    end: 0,
    replacement: "",
    anchor: documentOffset(previous.text, selection.anchor),
    head: documentOffset(previous.text, selection.head),
  };
}

const segmenter =
  typeof Intl.Segmenter === "function"
    ? new Intl.Segmenter(undefined, { granularity: "grapheme" })
    : undefined;

/** Prefer the selected slice, including a collapsed insertion in a run of
 * equal characters. For autocorrect and IME, find the changed span and grow
 * it to the old document's enclosing grapheme boundaries. Swift validates
 * both boundaries and the new selection against its own Unicode tables. */
function changedSpan(before: TextMirror, after: string): [number, number] {
  const { text, anchor, head } = before;
  let start = Math.min(anchor, head);
  let end = Math.max(anchor, head);
  if (
    after.length >= start + text.length - end &&
    after.startsWith(text.slice(0, start)) &&
    after.endsWith(text.slice(end))
  ) {
    return [start, end];
  }
  if (!segmenter) return [0, text.length];
  start = 0;
  while (start < text.length && text[start] === after[start]) start++;
  end = text.length;
  let tail = after.length;
  while (end > start && tail > start && text[end - 1] === after[tail - 1]) {
    end--;
    tail--;
  }
  const segments = segmenter.segment(text);
  start = segments.containing(start)?.index ?? start;
  const last = segments.containing(end);
  if (last && last.index !== end) end = last.index + last.segment.length;
  return [start, end];
}

export function committedEdit(
  previous: TextMirror,
  selection: TextMirror,
  phase: "commit" | "insert" | "paste",
): BrowserTextEdit | undefined {
  const native = nativeMirror(previous);
  if (native.text === selection.text) return selectionEdit(previous, selection);
  const [lower, upper] = changedSpan(native, selection.text);
  const start = documentOffset(previous.text, lower);
  const end = documentOffset(previous.text, upper);
  const replacement = selection.text.slice(
    lower,
    selection.text.length - native.text.length + upper,
  );
  const text =
    previous.text.slice(0, start) + replacement + previous.text.slice(end);
  const typed =
    phase === "insert" &&
    isEditingCharacter(replacement) &&
    Math.min(previous.anchor, previous.head) === start &&
    Math.max(previous.anchor, previous.head) === end;
  return {
    phase: phase === "paste" ? "paste" : typed ? "insert" : "commit",
    start,
    end,
    replacement,
    anchor: documentOffset(text, selection.anchor),
    head: documentOffset(text, selection.head),
  };
}

export function replacingSelection(
  document: TextMirror | undefined,
  replacement: string,
  phase: "insert" | "commit" | "paste",
): BrowserTextEdit {
  // A secure field has no mirror. Swift supplies its private selection.
  const { anchor, head } = document ?? { anchor: 0, head: 0 };
  const start = Math.min(anchor, head);
  const end = Math.max(anchor, head);
  const caret = start + replacement.length;
  return { start, end, replacement, anchor: caret, head: caret, phase };
}

export function applyingEdit(
  document: TextMirror,
  edit: BrowserTextEdit,
): TextMirror {
  return {
    text:
      document.text.slice(0, edit.start) +
      edit.replacement +
      document.text.slice(edit.end),
    anchor: edit.anchor,
    head: edit.head,
  };
}
