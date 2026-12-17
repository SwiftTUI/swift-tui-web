import {
  BrowserEditingClipboard,
  type ClipboardAccess,
  type ClipboardGesture,
  clipboardShortcut,
} from "./BrowserEditingClipboard.ts";
import {
  applyingEdit,
  committedEdit,
  documentMirror,
  replacingSelection,
  sameMirror,
  selectionEdit,
  type TextMirror,
} from "./BrowserTextMirror.ts";
import {
  type BrowserEditingFrame,
  type BrowserInput,
  type BrowserKey,
  type BrowserTextEdit,
  browserEditingConvention,
  type EditingCommand,
  type EditingConvention,
  editingTextFits,
  encodeBrowserInput,
  isEditingCharacter,
} from "./EditingWire.ts";
import { EDITING_TEXT_BYTES, RECORD_BYTES } from "./HostContract.generated.ts";
import type {
  HostWireAccessibilityAction,
  HostWireAccessibilityNode,
  HostWireFrame,
} from "./HostWireTransport.ts";
import { browserKey, capturedShortcut } from "./InputEventEncoder.ts";

interface PendingInput {
  input: BrowserInput;
  gesture?: ClipboardGesture;
  /** A key command may move the caret. Resolve a subsequent typed insertion
   * against its acknowledged selection, never the pre-command caret. */
  useCurrentSelection?: boolean;
  /** Absolute native ranges belong to the text displayed when captured. */
  rangeEpoch?: symbol;
}

interface PendingControl {
  target: string;
  role: string;
  semanticFocus: boolean;
  focus?: PendingFocus;
  send: () => void;
}

/** A buffered press owns its drag and release, even when the queue fills.
 * Only the most recent drag sample is needed until its down is sent. */
interface PendingPress {
  focus?: never;
  down: Uint8Array;
  drag?: Uint8Array;
  up?: Uint8Array;
  current: (surface: HostWireFrame) => boolean;
}

interface PendingFocus {
  requestID: string;
  compositionEpoch: symbol;
  target: string;
  role: string;
  before?: TextMirror;
  projected?: TextMirror;
  edits: BrowserTextEdit[];
  units: number;
}

const maximumPendingInputs = 256;
const maximumWaitMilliseconds = 10_000;

/**
 * Exactly one transaction is outstanding. Every full and delta surface names
 * its last processed sequence so a coalesced paint still settles the FIFO.
 * A new focus generation or an unexpected reply retires every dependent edit.
 */
export class BrowserEditingSession {
  private frame?: BrowserEditingFrame;
  private epoch?: number;
  private hasPanelSurface = false;
  private sequence = 0n;
  private outstanding?: {
    sequence: string;
    expected?: TextMirror;
    typing: boolean;
    gesture?: ClipboardGesture;
  };
  private mirrorEpoch = Symbol();
  readonly clipboard: BrowserEditingClipboard;
  private queue: (PendingInput & { units: number })[] = [];
  private pendingUnits = 0;
  private authority?: TextMirror;
  private projected?: TextMirror;
  private waiting?: PendingFocus;
  private controls: (PendingControl | PendingPress)[] = [];
  private heldPress?: PendingPress;
  private focusTimer?: ReturnType<typeof setTimeout>;
  private commandPending = false;
  private followingTyping = false;
  private inputTimer?: ReturnType<typeof setTimeout>;

  constructor(
    private readonly send: (record: Uint8Array) => void,
    private readonly report: (description: string) => void,
    private readonly convention: EditingConvention = browserEditingConvention(),
    clipboard: () => ClipboardAccess | undefined = () =>
      globalThis.navigator?.clipboard,
  ) {
    this.clipboard = new BrowserEditingClipboard((data) => {
      this.enqueue({ input: { name: "clipboardResult2", data } });
    }, clipboard);
  }

  get negotiated(): boolean {
    return this.frame !== undefined;
  }
  get canPresentPanel(): boolean {
    return this.hasPanelSurface;
  }
  get panelActive(): boolean {
    return this.frame?.panelActive === true;
  }
  get caret(): BrowserEditingFrame["caret"] {
    return this.frame?.caret;
  }
  get editor(): BrowserEditingFrame["editor"] {
    return this.frame?.editor;
  }
  /** Acknowledging a predicted native edit preserves the following preedit.
   * External mutations, rejection and focus changes retire that local state. */
  compositionEpoch(target: string | undefined): symbol {
    return this.pendingFocus(target)?.compositionEpoch ?? this.mirrorEpoch;
  }

  private pendingFocus(target: string | undefined): PendingFocus | undefined {
    if (!target) return;
    // On A → B → A, subsequent native input belongs to the last visit.
    for (let index = this.controls.length - 1; index >= 0; index--) {
      const focus = this.controls[index]?.focus;
      if (focus?.target === target) return focus;
    }
    if (this.waiting?.target === target) return this.waiting;
  }

  matches(target: string | undefined): boolean {
    return (
      target !== undefined &&
      this.frame?.target === target &&
      !this.pendingFocus(target)
    );
  }

  projectedMirror(target: string | undefined): TextMirror | undefined {
    return (
      this.pendingFocus(target)?.projected ??
      (this.frame?.target === target ? this.projected : undefined)
    );
  }

  /** Paint may update ARIA attributes while a native value is optimistic. */
  preservesNativeValue(target: string | undefined): boolean {
    return (
      !!target &&
      ((this.frame?.target === target && !!this.outstanding) ||
        (this.waiting?.target === target && !!this.waiting.edits.length) ||
        this.controls.some(
          ({ focus }) => focus?.target === target && !!focus.edits.length,
        ))
    );
  }

  /** Native focus changes immediately. Keep its runtime request, subsequent
   * actions (including Save), and any early input in the user's order. */
  controlAction(
    node: HostWireAccessibilityNode,
    action: HostWireAccessibilityAction["action"],
    requestID: string,
    send: () => void,
  ): void {
    const target = node.actionTarget;
    if (
      !this.frame ||
      !target ||
      (!this.waiting &&
        !this.outstanding &&
        !this.controls.length &&
        (action !== "focus" || this.matches(target)))
    ) {
      send();
      return;
    }
    if (this.controls.length >= maximumPendingInputs) {
      this.report(
        "Editing input queue full. Wait for the application to catch up.",
      );
      return;
    }
    const role = node.role;
    const before =
      action === "focus"
        ? (this.projectedMirror(target) ?? documentMirror(node))
        : undefined;
    const focus =
      action === "focus"
        ? {
            requestID,
            compositionEpoch: Symbol(),
            target,
            role,
            before,
            projected: before,
            edits: [],
            units: 0,
          }
        : undefined;
    const semanticFocus =
      action === "accessibilityFocus" || action === "accessibilityBlur";
    this.controls.push({ target, role, focus, semanticFocus, send });
    this.flushControls();
  }

  /** A Canvas click can also move focus or invoke Save. Do not let its
   * down and up overtake keystrokes that are still waiting for a reply. */
  pointerDown(
    down: Uint8Array,
    surface: HostWireFrame | undefined,
    x: number,
    y: number,
  ): void {
    this.heldPress = undefined;
    if (
      !this.frame ||
      !surface ||
      (!this.outstanding &&
        !this.waiting?.edits.length &&
        !this.controls.some(
          (control) => "down" in control || control.focus?.edits.length,
        ))
    ) {
      this.send(down);
      return;
    }
    const hit = (frame: HostWireFrame) =>
      frame.accessibilityTree?.findLast((node) => {
        const [left, top, width, height] = node.rect;
        return (
          node.actionTarget &&
          !node.hidden &&
          x >= left &&
          x < left + width &&
          y >= top &&
          y < top + height
        );
      });
    const { epoch, geometryRevision, viewportRevision, width, height } =
      surface;
    const { actionTarget, role } = hit(surface) ?? {};
    const panel = this.panelActive;
    const press: PendingPress = {
      down,
      current: (frame) => {
        const node = hit(frame);
        return (
          epoch === frame.epoch &&
          geometryRevision === frame.geometryRevision &&
          viewportRevision === frame.viewportRevision &&
          width === frame.width &&
          height === frame.height &&
          panel === this.panelActive &&
          actionTarget === node?.actionTarget &&
          role === node?.role &&
          node?.isEnabled !== false
        );
      },
    };
    this.heldPress = press;
    if (this.controls.length >= maximumPendingInputs) {
      this.report(
        "Editing input queue full. Wait for the application to catch up.",
      );
      return;
    }
    this.controls.push(press);
  }

  pointerMove(record: Uint8Array): void {
    if (this.heldPress) this.heldPress.drag = record;
    else this.send(record);
  }

  pointerEnd(record: Uint8Array, cancelled = false): void {
    const press = this.heldPress;
    this.heldPress = undefined;
    if (!press) this.send(record);
    else if (cancelled)
      this.controls = this.controls.filter((item) => item !== press);
    else press.up = record;
  }

  private flushControls(): void {
    while (!this.waiting && !this.outstanding) {
      const next = this.controls.shift();
      if (!next) return;
      if ("down" in next) {
        if (this.heldPress === next) this.heldPress = undefined;
        this.send(next.down);
        if (next.drag) this.send(next.drag);
        if (next.up) this.send(next.up);
        continue;
      }
      const { focus, send } = next;
      if (
        focus &&
        this.frame?.target !== focus.target &&
        (this.frame?.editor ||
          focus.role === "textEditor" ||
          focus.role === "textField" ||
          focus.role === "secureField")
      ) {
        this.waiting = focus;
        this.focusTimer = setTimeout(() => {
          this.clearControls();
          this.report(
            "Editing focus timed out. The next frame will restore the current text.",
          );
        }, maximumWaitMilliseconds);
        send();
        return;
      }
      send();
      if (focus) this.acceptFocus(focus);
    }
  }

  private acceptFocus(focus: PendingFocus): void {
    const frame = this.frame;
    if (
      frame?.target !== focus.target ||
      frame.editor !== focus.role ||
      frame.panelActive ||
      !sameMirror(focus.before, this.authority) ||
      (!frame.editable &&
        focus.edits.some((edit) => edit.phase !== "selection"))
    )
      return;
    // The IME may have started on this native control before the grant.
    // Transfer its token only after validating the target and document.
    this.mirrorEpoch = focus.compositionEpoch;
    for (const edit of focus.edits) this.queueEdit(edit);
  }

  private clearControls(): void {
    clearTimeout(this.focusTimer);
    this.waiting = undefined;
    this.controls = [];
  }

  setVisible(visible: boolean): void {
    if (!visible) {
      if (this.outstanding) this.outstanding.gesture = undefined;
      for (const pending of this.queue) pending.gesture = undefined;
    }
    this.clipboard.setVisible(visible);
  }

  reset(): void {
    this.clearPending();
    this.frame = undefined;
    this.epoch = undefined;
    this.hasPanelSurface = false;
    this.sequence = 0n;
    this.authority = undefined;
    this.projected = undefined;
    this.clearControls();
    this.clipboard.reset();
    this.mirrorEpoch = Symbol();
  }

  private clearPending(): void {
    this.queue = [];
    this.outstanding = undefined;
    this.pendingUnits = 0;
    this.commandPending = false;
    this.followingTyping = false;
    this.projected = this.authority;
    clearTimeout(this.inputTimer);
  }

  present(surface: HostWireFrame): void {
    const frame = surface.editingInputV2;
    if (!frame) {
      // A legacy repaint must leave the native IME's preedit untouched.
      if (this.frame) this.reset();
      return;
    }
    // Renegotiation can restart the encoder without closing the socket.
    // Reused targets and counters cannot identify the previous session.
    if (this.frame && this.epoch !== surface.epoch) this.reset();
    this.epoch = surface.epoch;
    const node = frame.editor
      ? surface.accessibilityTree?.find(
          (item) =>
            item.actionTarget === frame.target && item.role === frame.editor,
        )
      : undefined;
    // An accessibility representation can own a native editing grant
    // without keyboard focus or a surface on which to draw a panel.
    this.hasPanelSurface =
      !!node && node.role !== "secureField" && node.isFocused !== false;
    const previous = this.frame;
    const changed =
      previous?.target !== frame.target ||
      frame.generation !== previous?.generation ||
      frame.editor !== previous?.editor ||
      frame.panelActive !== previous?.panelActive;
    const panelDismissed =
      previous?.target === frame.target &&
      previous.editor === frame.editor &&
      previous.panelActive &&
      !frame.panelActive;
    const grant =
      (!changed || panelDismissed) &&
      frame.accepted &&
      this.outstanding?.sequence === frame.acknowledged
        ? this.outstanding.gesture
        : undefined;
    this.frame = frame;
    this.authority = documentMirror(node);
    // A browser permission prompt can finish while an intervening edit is
    // still in flight. Once Swift retires that request, discard even a
    // locally completed reply before it can disclose text or reject typing.
    if (previous?.clipboard && previous.clipboard.id !== frame.clipboard?.id)
      this.queue = this.queue.filter(
        ({ input }) => input.name !== "clipboardResult2",
      );
    const ack = BigInt(frame.acknowledged);
    if (ack > this.sequence) this.sequence = ack;
    if (changed) {
      this.clearPending();
      if (!panelDismissed) this.clipboard.reset();
      this.mirrorEpoch = Symbol();
    } else if (this.outstanding && ack >= BigInt(this.outstanding.sequence)) {
      const { sequence, expected, typing } = this.outstanding;
      const diverged = expected && !sameMirror(expected, this.authority);
      clearTimeout(this.inputTimer);
      this.outstanding = undefined;
      if (
        frame.acknowledged !== sequence ||
        !frame.accepted ||
        (diverged &&
          !(typing && frame.typingTransformed && this.followTyping(node)))
      ) {
        this.clearPending();
        this.mirrorEpoch = Symbol();
      } else {
        if (diverged || (!expected && previous?.revision !== frame.revision))
          this.mirrorEpoch = Symbol();
        if (this.queue.length === 0) this.clearPending();
      }
    } else if (previous?.revision !== frame.revision) {
      this.mirrorEpoch = Symbol();
      this.clearPending();
    } else if (!this.outstanding) {
      this.projected = this.authority;
    }
    // A trusted paste can complete synchronously in this frame. Give that
    // reply its turn before typing, a second shortcut or Save changes focus.
    this.clipboard.present(frame, grant);
    this.flush();
    if (this.waiting || this.controls.length) {
      const available = (control: {
        target: string;
        role: string;
        semanticFocus?: boolean;
      }) =>
        surface.accessibilityTree?.some(
          (item) =>
            item.actionTarget === control.target &&
            item.role === control.role &&
            !item.hidden &&
            (control.semanticFocus || item.isEnabled !== false),
        );
      this.controls = this.controls.filter((control) =>
        "down" in control ? control.current(surface) : available(control),
      );
      const waiting = this.waiting;
      const reply = surface.accessibilityActionResponse;
      const answered =
        waiting &&
        reply?.requestID === waiting.requestID &&
        reply.target === waiting.target;
      if (waiting && (changed || answered || !available(waiting))) {
        this.waiting = undefined;
        clearTimeout(this.focusTimer);
        if (available(waiting) && (!answered || reply?.result === "accepted"))
          this.acceptFocus(waiting);
      }
      this.flushControls();
    }
  }

  /** Overwrite and writing tools can intentionally change a typed span.
   * Only follow the confirmed insertion point for plain typing. A native
   * selection, IME replacement or drop still addresses the old document. */
  private followTyping(node: HostWireAccessibilityNode | undefined): boolean {
    const selection = node?.textSelection;
    if (
      !selection ||
      node.value?.type !== "text" ||
      node.role === "secureField" ||
      node.hidden ||
      node.isEnabled === false ||
      !this.frame?.editable ||
      this.panelActive ||
      selection[0] !== selection[1] ||
      !Number.isInteger(selection[1]) ||
      selection[1] < 0 ||
      selection[1] > node.value.value.length
    )
      return false;
    for (const [index, pending] of this.queue.entries()) {
      const { input } = pending;
      if (input.name !== "textEdit2" || !("replacement" in input.data))
        continue;
      const edit = input.data;
      if (
        edit.phase !== "insert" ||
        (!pending.useCurrentSelection && edit.start !== edit.end) ||
        !isEditingCharacter(edit.replacement)
      ) {
        // Retire the stale range and its dependents, preserving the valid
        // prefix of typing the user entered before that range.
        for (const removed of this.queue.splice(index))
          this.pendingUnits -= removed.units;
        break;
      }
      pending.useCurrentSelection = true;
    }
    this.commandPending = true;
    this.followingTyping = true;
    return true;
  }

  private enqueue(pending: PendingInput): boolean {
    // A trusted paste can add a full payload to its key later in this task.
    // Reserve its maximum while the command waits for earlier responses.
    const units =
      typeof pending.gesture === "object"
        ? EDITING_TEXT_BYTES
        : "replacement" in pending.input.data
          ? pending.input.data.replacement.length
          : 0;
    if (
      (this.queue.length >= maximumPendingInputs &&
        pending.input.name !== "clipboardResult2") ||
      this.pendingUnits + units > RECORD_BYTES
    ) {
      this.report(
        "Editing input queue full. Wait for the application to catch up.",
      );
      return false;
    }
    this.pendingUnits += units;
    const item = { ...pending, units };
    if (pending.input.name === "clipboardResult2" && !this.outstanding)
      this.queue.unshift(item);
    else this.queue.push(item);
    if (
      !("replacement" in pending.input.data) ||
      pending.input.data.dropX !== undefined
    )
      this.commandPending = true;
    this.flush();
    return true;
  }

  private flush(): void {
    const frame = this.frame;
    if (!frame || this.outstanding) return;
    const pending = this.queue.shift();
    if (!pending) return;
    this.pendingUnits -= pending.units;
    if (
      pending.rangeEpoch &&
      pending.rangeEpoch !== this.mirrorEpoch &&
      !pending.useCurrentSelection
    ) {
      this.clearPending();
      return;
    }
    let input = pending.input;
    let expected: TextMirror | undefined;
    if (input.name === "textEdit2" && "replacement" in input.data) {
      const edit = input.data;
      if (pending.useCurrentSelection && edit.phase !== "selection") {
        input = {
          name: "textEdit2",
          data: replacingSelection(
            this.authority,
            edit.replacement,
            edit.phase,
          ),
        };
      }
      if (
        !this.panelActive &&
        this.authority &&
        "replacement" in input.data &&
        input.data.dropX === undefined
      )
        expected = applyingEdit(this.authority, input.data);
    }
    const sequence = String(++this.sequence);
    const bytes = encodeBrowserInput(frame, sequence, input);
    if (!bytes) {
      this.clearPending();
      this.report("The edit exceeds the browser input limit.");
      return;
    }
    this.outstanding = {
      sequence,
      expected,
      gesture: pending.gesture,
      typing:
        input.name === "textEdit2" &&
        "replacement" in input.data &&
        input.data.phase === "insert",
    };
    this.inputTimer = setTimeout(() => {
      this.clearPending();
      this.clearControls();
      this.report(
        "Editing timed out. The next frame will restore the current text.",
      );
    }, maximumWaitMilliseconds);
    this.send(bytes);
  }

  /** Only an owned, cancelable shortcut takes the browser default. */
  key(event: KeyboardEvent, target?: string, canvas = false): boolean {
    const frame = this.frame;
    if (!frame || (target !== undefined && !this.matches(target))) return false;
    const key = browserKey(event, this.convention);
    if (!key) return false;
    const binding = capturedShortcut(frame.capture, key);
    const captured =
      binding !== undefined ||
      (this.panelActive &&
        key.modifiers <= 1 &&
        (key.key === "character" || key.key === "space"));
    if (!captured && (!canvas || key.modifiers > 1 || key.key === "tab"))
      return false;
    const shortcut = binding && clipboardShortcut(binding);
    const gesture: ClipboardGesture | undefined =
      shortcut === "paste" &&
      event.isTrusted &&
      frame.editor &&
      !this.panelActive
        ? { operation: "paste" }
        : shortcut;
    if (captured) {
      // Let a trusted paste key produce the native clipboard event. Cancel
      // its insertion there, before Swift resolves this exact key binding.
      if (typeof gesture !== "object") event.preventDefault();
      event.stopPropagation();
    }
    if (gesture) this.clipboard.consume(gesture);
    this.enqueue({
      input: { name: "key2", data: key },
      gesture: gesture ?? (captured && event.isTrusted ? "command" : undefined),
    });
    return true;
  }

  command(command: EditingCommand, target = this.frame?.target): boolean {
    if (!this.matches(target) || !this.frame?.editor) return false;
    if (command === "menu" && !this.canPresentPanel) return false;
    const gesture =
      command === "copy" || command === "cut" || command === "paste"
        ? command
        : undefined;
    if (gesture) this.clipboard.consume(gesture);
    return this.enqueue({
      input: { name: "textEdit2", data: { command } },
      gesture,
    });
  }

  /** History and software keyboards can produce beforeinput without a key. */
  beforeInput(target: string, event: InputEvent): boolean {
    if (!this.matches(target) || event.defaultPrevented || event.isComposing)
      return false;
    if (this.panelActive) return this.panelInput(target, event);
    if (
      event.inputType === "historyUndo" ||
      event.inputType === "historyRedo"
    ) {
      return this.command(event.inputType === "historyUndo" ? "undo" : "redo");
    }
    if (!event.cancelable || !this.frame?.editable) return false;
    if (
      event.inputType === "insertText" &&
      event.data &&
      (this.commandPending || this.editor === "secureField")
    ) {
      return this.insert(
        target,
        event.data,
        isEditingCharacter(event.data) ? "insert" : "commit",
      );
    }
    return this.inputKey(event.inputType);
  }

  /** A software keyboard can send only input, without keydown or beforeinput.
   * The filter owns those events while open, even in a read-only document. */
  panelInput(target: string, event: InputEvent): boolean {
    if (!this.panelActive || !this.matches(target)) return false;
    if (event.data && event.inputType.startsWith("insert")) {
      const phase =
        event.inputType === "insertText" && isEditingCharacter(event.data)
          ? "insert"
          : event.inputType.startsWith("insertFromPaste") ||
              event.inputType === "insertFromDrop"
            ? "paste"
            : "commit";
      this.panelText(target, event.data, phase);
    } else this.inputKey(event.inputType);
    return true;
  }

  private inputKey(inputType: string): boolean {
    const key = (
      {
        insertParagraph: "return",
        insertLineBreak: "return",
        deleteContentBackward: "backspace",
        deleteContentForward: "delete",
      } as const
    )[
      inputType as
        | "insertParagraph"
        | "insertLineBreak"
        | "deleteContentBackward"
        | "deleteContentForward"
    ];
    if (!key || !this.frame) return false;
    const data: BrowserKey = { key, modifiers: 0, phase: "press" };
    if (!capturedShortcut(this.frame.capture, data)) return false;
    return this.enqueue({ input: { name: "key2", data } });
  }

  panelText(
    target: string,
    text: string,
    phase: "insert" | "commit" | "paste",
  ): void {
    if (
      !this.panelActive ||
      !this.matches(target) ||
      !text ||
      !editingTextFits(text)
    )
      return;
    this.enqueue({
      input: {
        name: "textEdit2",
        data: replacingSelection(undefined, text, phase),
      },
    });
  }

  private queueEdit(
    edit: BrowserTextEdit,
    useCurrentSelection = false,
  ): boolean {
    if (!editingTextFits(edit.replacement)) {
      this.report(
        "The inserted text is invalid or exceeds the browser input limit.",
      );
      return false;
    }
    const before = this.projected;
    if (before && !useCurrentSelection && edit.dropX === undefined)
      this.projected = applyingEdit(before, edit);
    const accepted = this.enqueue({
      input: { name: "textEdit2", data: edit },
      rangeEpoch: this.commandPending && before ? this.mirrorEpoch : undefined,
      useCurrentSelection:
        useCurrentSelection || (this.commandPending && edit.phase === "insert"),
    });
    if (!accepted) this.projected = before;
    return accepted;
  }

  private deferUntilFocus(waiting: PendingFocus, edit: BrowserTextEdit): void {
    let units = this.pendingUnits + (this.waiting?.units ?? 0);
    let count = this.queue.length + (this.waiting?.edits.length ?? 0);
    for (const { focus } of this.controls) {
      units += focus?.units ?? 0;
      count += focus?.edits.length ?? 0;
    }
    if (
      count >= maximumPendingInputs ||
      units + edit.replacement.length > RECORD_BYTES ||
      !editingTextFits(edit.replacement)
    ) {
      this.report("The pending focus edit exceeds the browser input limit.");
      return;
    }
    waiting.edits.push(edit);
    waiting.units += edit.replacement.length;
    if (waiting.projected && edit.dropX === undefined)
      waiting.projected = applyingEdit(waiting.projected, edit);
  }

  drop(target: string, text: string, x: number, y: number): void {
    const waiting = this.pendingFocus(target);
    const editor = waiting?.role ?? this.editor;
    if (
      editor === "secureField" ||
      this.panelActive ||
      !text ||
      (!waiting && (!this.matches(target) || !this.frame?.editable))
    )
      return;
    if (!editingTextFits(text)) {
      this.report(
        "Dropped text is invalid or exceeds the browser input limit.",
      );
      return;
    }
    const edit: BrowserTextEdit = {
      phase: "paste",
      replacement: text,
      start: 0,
      end: 0,
      anchor: 0,
      head: 0,
      dropX: Math.floor(x),
      dropY: Math.floor(y),
    };
    if (waiting) this.deferUntilFocus(waiting, edit);
    else this.queueEdit(edit);
  }

  paste(text: string): void {
    if (!this.frame?.editor) return;
    if (this.panelActive) this.panelText(this.frame.target, text, "paste");
    else this.insert(this.frame.target, text, "paste");
  }

  insert(
    target: string,
    text: string,
    phase: "insert" | "paste" | "commit",
  ): boolean {
    const waiting = this.pendingFocus(target);
    if (waiting && phase === "commit" && text) {
      this.deferUntilFocus(
        waiting,
        replacingSelection(waiting.projected, text, phase),
      );
      return true;
    }
    if (!text || !this.matches(target) || !this.frame?.editable) return false;
    if (phase === "paste") {
      // Match the control's line policy before deriving the result offsets.
      text =
        this.editor === "textEditor"
          ? text.replace(/\r\n?/g, "\n")
          : text.replace(/[\r\n\v\f\u0085\u2028\u2029]/g, "");
      if (!text) return false;
    }
    return this.queueEdit(
      replacingSelection(this.projected, text, phase),
      this.commandPending,
    );
  }

  nativeEdit(
    target: string,
    selection: TextMirror,
    phase: "insert" | "commit" | "paste" | "selection",
  ): void {
    const waiting = this.pendingFocus(target);
    if (!waiting && !this.matches(target)) return;
    if (!waiting && phase !== "selection" && !this.frame?.editable) return;
    const previous = waiting ? waiting.projected : this.projected;
    const secure = (waiting ? waiting.role : this.editor) === "secureField";
    const edit = previous
      ? phase === "selection"
        ? selectionEdit(previous, selection)
        : committedEdit(previous, selection, phase)
      : secure && phase !== "selection" && selection.text
        ? replacingSelection(undefined, selection.text, phase)
        : undefined;
    if (!edit) return;
    // Until the queue drains the DOM still contains the original optimistic
    // spelling. Its ranges cannot address the rewritten document.
    if (!waiting && this.followingTyping && edit.phase !== "insert") return;
    if (waiting) this.deferUntilFocus(waiting, edit);
    else {
      // An IME can commit while a paste is waiting for its reply. Only a
      // direct insertion at the selected range follows the resulting caret.
      const atSelection =
        this.commandPending &&
        !!previous &&
        !!edit.replacement &&
        edit.start === Math.min(previous.anchor, previous.head) &&
        edit.end === Math.max(previous.anchor, previous.head) &&
        edit.anchor === edit.head &&
        edit.head === edit.start + edit.replacement.length;
      this.queueEdit(edit, atSelection);
    }
  }
}
