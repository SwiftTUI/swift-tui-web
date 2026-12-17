import {
  type BrowserClipboardResult,
  type BrowserEditingFrame,
  type EditingCapture,
  type EditingClipboard,
  editingTextFits,
} from "./EditingWire.ts";

export type ClipboardAccess = Pick<Clipboard, "readText" | "writeText">;
export type ClipboardGesture =
  | "copy"
  | "cut"
  | "paste"
  | "command"
  | { operation: "paste"; text?: string | null };

// Finish before the runtime's own ten-second deadline. A suspended tab
// explicitly expires its pending operation before its run loop is parked.
const timeoutMilliseconds = 8_000;

/** User activation alone cannot authorize arbitrary requests from the wire.
 * Each clipboard operation needs its own acknowledged command, or a recent
 * trusted activation of the editor's menu or assistive actions. */
export class BrowserEditingClipboard {
  private lastID?: string;
  private expire?: () => void;
  private timer?: ReturnType<typeof setTimeout>;
  private actionDeadline = 0;
  private hidden = false;
  private consumed?: { gesture: ClipboardGesture };

  constructor(
    private readonly reply: (result: BrowserClipboardResult) => void,
    private readonly clipboard: () => ClipboardAccess | undefined,
  ) {}

  setVisible(visible: boolean): void {
    this.hidden = !visible;
    if (!visible) {
      this.actionDeadline = 0;
      this.expire?.();
    }
  }

  reset(): void {
    clearTimeout(this.timer);
    this.expire = undefined;
    this.lastID = undefined;
    this.actionDeadline = 0;
    this.consumed = undefined;
  }

  beginAction(event: Event): void {
    if (event.isTrusted && !this.hidden)
      this.actionDeadline = performance.now() + 1_500;
  }

  consume(gesture: ClipboardGesture): void {
    const token = { gesture };
    this.consumed = token;
    setTimeout(() => {
      if (this.consumed === token) this.consumed = undefined;
    }, 0);
  }

  consumedEvent(operation: string): boolean {
    const gesture = this.consumed?.gesture;
    return (
      (typeof gesture === "object" ? gesture.operation : gesture) === operation
    );
  }

  /** WebKit can supply a trusted paste while denying a later readText call.
   * Keep the payload on this gesture alone. Neither a shortcut override nor
   * an unrelated or rejected command is allowed to receive its contents. */
  capturePaste(event: ClipboardEvent): boolean {
    const gesture = this.consumed?.gesture;
    if (
      event.isTrusted &&
      typeof gesture === "object" &&
      gesture.text === undefined
    ) {
      const text = event.clipboardData?.getData("text/plain");
      gesture.text = editingTextFits(text) ? text : null;
    }
    return this.consumedEvent("paste");
  }

  present(frame: BrowserEditingFrame, gesture?: ClipboardGesture): void {
    const request = frame.clipboard;
    if (request?.id === this.lastID) return;
    clearTimeout(this.timer);
    this.lastID = request?.id;
    this.expire = undefined;
    if (!request) return;
    const requestID = request.id;
    const operation =
      request.operation === "read" ? "paste" : request.operation;
    const action =
      gesture === "command" || performance.now() < this.actionDeadline;
    this.actionDeadline = 0;
    if (
      this.hidden ||
      (operation !==
        (typeof gesture === "object" ? gesture.operation : gesture) &&
        !(action && globalThis.navigator?.userActivation?.isActive)) ||
      (frame.editor === "secureField" && request.operation !== "read")
    ) {
      this.reply({ requestID, outcome: "denied" });
      return;
    }
    if (
      request.operation === "read" &&
      typeof gesture === "object" &&
      gesture.text !== undefined
    ) {
      this.reply(
        gesture.text === null
          ? { requestID, outcome: "failed" }
          : { requestID, outcome: "text", text: gesture.text },
      );
      return;
    }
    // Object identity also guards reconnects that reuse the same request ID.
    const finish = (result: BrowserClipboardResult) => {
      if (this.expire !== expire) return;
      clearTimeout(this.timer);
      this.expire = undefined;
      this.reply(result);
    };
    const expire = () => finish({ requestID, outcome: "timeout" });
    this.expire = expire;
    this.timer = setTimeout(expire, timeoutMilliseconds);
    void this.access(request).then(finish);
  }

  private async access(
    request: EditingClipboard,
  ): Promise<BrowserClipboardResult> {
    const requestID = request.id;
    try {
      const api = this.clipboard();
      if (!api) return { requestID, outcome: "failed" };
      if (request.operation === "read") {
        const text = await api.readText();
        return editingTextFits(text)
          ? { requestID, outcome: "text", text }
          : { requestID, outcome: "failed" };
      }
      if (request.text === undefined) return { requestID, outcome: "failed" };
      await api.writeText(request.text);
      return { requestID, outcome: "confirmed" };
    } catch (error) {
      const denied =
        error instanceof Error &&
        (error.name === "NotAllowedError" || error.name === "SecurityError");
      return { requestID, outcome: denied ? "denied" : "failed" };
    }
  }
}

export function clipboardShortcut(
  key: EditingCapture,
): ClipboardGesture | undefined {
  if (key.modifiers === 1 && key.key === "insert") return "paste";
  if (key.modifiers === 1 && key.key === "delete") return "cut";
  if (key.modifiers === 4 && key.key === "insert") return "copy";
  if (key.modifiers !== 4 && key.modifiers !== 8) return;
  switch (key.character?.toLowerCase()) {
    case "v":
      return "paste";
    case "c":
      return "copy";
    case "x":
      return "cut";
    default:
      return;
  }
}
