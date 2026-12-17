import {
  type BrowserKey,
  type EditingCapture,
  type EditingConvention,
  type EditingKey,
  isEditingCharacter,
} from "./EditingWire.ts";
import {
  encodeKeyInputMessage,
  encodeMouseInputMessage,
  encodePasteInputMessage,
  type WebHostKeyInput,
} from "./HostWireTransport.ts";

/** A resolved cell-grid location (fractional cell coordinates). */
export interface CellLocation {
  x: number;
  y: number;
}

/**
 * Pointer button identity in the wire vocabulary. Mirrors the values the Swift
 * host expects on `mouse:` records.
 */
export type PointerButton = "primary" | "middle" | "secondary";

/**
 * The presented cell pitch (CSS pixels) and grid extent (cells) that convert a
 * wheel's pixel, line or page deltas into whole terminal cells.
 */
export interface WheelCellMetrics {
  cellWidth: number;
  cellHeight: number;
  columns: number;
  rows: number;
}

/**
 * The most cells one encoded wheel record carries on each axis. Larger
 * per-event travel (an accelerated spin, a page delta on a tall grid, events
 * the browser coalesced) is clamped to it and the excess is discarded rather
 * than deferred, so no single wheel event can scroll farther.
 */
export const MAX_WHEEL_CELL_DELTA = 16;

const DOM_DELTA_LINE = 1;
const DOM_DELTA_PAGE = 2;

/**
 * One axis of wheel travel in the device unit of the wheel that produced it:
 * CSS pixels for pixel deltas, cells for line and page deltas (a line is one
 * cell and a page is the presented grid).
 */
interface WheelTravel {
  /** Travel in device units. */
  travel: number;
  /** Device units in one cell: the presented pitch for pixels, else 1. */
  unitsPerCell: number;
}

const noWheelTravel: WheelTravel = { travel: 0, unitsPerCell: 1 };

/**
 * Encodes DOM keyboard/pointer/wheel/paste events into the host wire
 * messages the SwiftTUI host consumes. This collaborator owns the translation
 * from browser event vocabulary (key names, button indices, wheel deltas,
 * modifier flags) to the transport's message vocabulary; it produces raw byte
 * chunks and holds no DOM or geometry state. Its only state is the sub-cell
 * wheel travel (under one cell per axis) carried to the next wheel event, kept
 * in the device unit of the wheel that left it so that travel adding up to an
 * exact multiple of the pitch sends that cell on the wheel that completes it.
 *
 * Hit-testing (pixel → cell) lives in the host, which passes already-resolved
 * {@link CellLocation}s and {@link WheelCellMetrics} here so the encoder stays
 * free of layout concerns.
 */
export class InputEventEncoder {
  /** Resets until the first acknowledged surface of each connection. */
  editingInputV2 = false;
  private wheelCarryX = noWheelTravel;
  private wheelCarryY = noWheelTravel;

  /**
   * Builds the key message for a keyboard event, or `undefined` when the event
   * does not map to a forwarded key (e.g. a multi-codepoint composed string).
   * Returning `undefined` lets the host leave the event unhandled.
   */
  encodeKey(event: KeyboardEvent): Uint8Array | undefined {
    if (event.metaKey || nativeCompositionKey(event)) return undefined;
    const key = keyInputFromKeyboardEvent(event);
    if (!key) {
      return undefined;
    }
    return encodeKeyInputMessage({
      ...key,
      modifiers: modifierMask(event),
    });
  }

  encodePaste(text: string): Uint8Array {
    return encodePasteInputMessage(text);
  }

  private pointerSample(event: PointerEvent) {
    if (!this.editingInputV2) return;
    return {
      id: Math.max(0, event.pointerId ?? 0),
      count: Math.min(255, Math.max(0, event.detail || 0)),
      touch: event.pointerType === "touch",
    };
  }

  encodePointerDown(
    location: CellLocation,
    button: PointerButton,
    event: PointerEvent,
    geometryRevision?: number,
    viewportRevision?: number,
  ): Uint8Array {
    return encodeMouseInputMessage(
      {
        kind: "down",
        x: location.x,
        y: location.y,
        button,
        pointer: this.pointerSample(event),
        modifiers: modifierMask(event),
      },
      geometryRevision,
      viewportRevision,
    );
  }

  encodePointerUp(
    location: CellLocation,
    button: PointerButton,
    event: PointerEvent,
    geometryRevision?: number,
    viewportRevision?: number,
  ): Uint8Array {
    return encodeMouseInputMessage(
      {
        kind: "up",
        x: location.x,
        y: location.y,
        button,
        pointer: this.pointerSample(event),
        modifiers: modifierMask(event),
      },
      geometryRevision,
      viewportRevision,
    );
  }

  encodePointerCancel(
    location: CellLocation,
    geometryRevision?: number,
    viewportRevision?: number,
    pointerID = 0,
  ): Uint8Array {
    return encodeMouseInputMessage(
      {
        kind: "cancelled",
        x: location.x,
        y: location.y,
        pointer: this.editingInputV2
          ? { id: Math.max(0, pointerID), count: 0, touch: false }
          : undefined,
      },
      geometryRevision,
      viewportRevision,
    );
  }

  encodePointerMove(
    location: CellLocation,
    button: PointerButton,
    event: PointerEvent,
    geometryRevision?: number,
    viewportRevision?: number,
  ): Uint8Array {
    return encodeMouseInputMessage(
      {
        kind: event.buttons ? "dragged" : "moved",
        x: location.x,
        y: location.y,
        button,
        pointer: this.pointerSample(event),
        modifiers: modifierMask(event),
      },
      geometryRevision,
      viewportRevision,
    );
  }

  /**
   * Builds the scrolled record for a wheel the host captured, in whole
   * terminal cells: pixel deltas divide by the presented cell pitch, line
   * deltas are one cell per line, and page deltas are the presented grid.
   * Sub-cell travel carries to the next wheel; a delta opposing the carried
   * travel drops it first. Each axis is bounded by
   * {@link MAX_WHEEL_CELL_DELTA}: when the carried and new travel exceed it,
   * the record carries the bound and nothing is carried. Returns `undefined`
   * when neither axis has reached a whole cell; the host still consumes the
   * event.
   */
  encodeWheel(
    location: CellLocation,
    event: WheelEvent,
    metrics: WheelCellMetrics,
    geometryRevision?: number,
    viewportRevision?: number,
  ): Uint8Array | undefined {
    // Read the mode before the deltas: Firefox may report line units only to a
    // page that has read `deltaMode` first.
    const mode = event.deltaMode;
    const [deltaX, carryX] = wholeWheelCells(
      this.wheelCarryX,
      wheelTravel(event.deltaX, mode, metrics.cellWidth, metrics.columns),
    );
    const [deltaY, carryY] = wholeWheelCells(
      this.wheelCarryY,
      wheelTravel(event.deltaY, mode, metrics.cellHeight, metrics.rows),
    );
    this.wheelCarryX = carryX;
    this.wheelCarryY = carryY;
    if (deltaX === 0 && deltaY === 0) {
      return undefined;
    }
    return encodeMouseInputMessage(
      {
        kind: "scrolled",
        x: location.x,
        y: location.y,
        deltaX,
        deltaY,
        pointer: this.editingInputV2
          ? { id: 0, count: 0, touch: false }
          : undefined,
        modifiers: modifierMask(event),
      },
      geometryRevision,
      viewportRevision,
    );
  }

  /**
   * Applies the reversal rule to a wheel the host sees but does not forward
   * (Ctrl/Command+wheel left to the browser, passive mode, a pointer outside
   * the grid, a chain-mode fall-through): a delta opposing an axis's carried
   * travel drops that carry. The wheel adds no travel, and a carry in its own
   * direction stays.
   */
  observeUnforwardedWheel(event: WheelEvent): void {
    this.wheelCarryX = droppingReversedCarry(this.wheelCarryX, event.deltaX);
    this.wheelCarryY = droppingReversedCarry(this.wheelCarryY, event.deltaY);
  }

  /** Translates a DOM `MouseEvent.button` index into the wire button identity. */
  pointerButton(button: number): PointerButton {
    return pointerButton(button);
  }
}

function keyInputFromKeyboardEvent(
  event: KeyboardEvent,
): Pick<WebHostKeyInput, "key" | "character"> | undefined {
  switch (event.key) {
    case "Enter":
      return { key: "return" };
    case " ":
      return { key: "space" };
    case "Tab":
      return { key: "tab" };
    case "ArrowLeft":
      return { key: "arrowLeft" };
    case "ArrowRight":
      return { key: "arrowRight" };
    case "ArrowUp":
      return { key: "arrowUp" };
    case "ArrowDown":
      return { key: "arrowDown" };
    case "Backspace":
      return { key: "backspace" };
    case "Escape":
      return { key: "escape" };
    case "Home":
      return { key: "home" };
    case "End":
      return { key: "end" };
    case "Delete":
      return { key: "delete" };
    case "Insert":
      return { key: "insert" };
    case "PageUp":
      return { key: "pageUp" };
    case "PageDown":
      return { key: "pageDown" };
    default: {
      if (/^F(?:[1-9]|1[0-9]|2[0-4])$/.test(event.key))
        return { key: event.key.toLowerCase() as EditingKey };
      if (!isEditingCharacter(event.key)) return undefined;
      return { key: "character", character: event.key };
    }
  }
}

export function nativeCompositionKey(event: KeyboardEvent): boolean {
  return (
    event.isComposing ||
    (event.key === "Enter" && event.keyCode === 229) ||
    event.key === "Dead" ||
    event.key === "Process" ||
    (event.getModifierState?.("AltGraph") && isEditingCharacter(event.key))
  );
}

/** The logical character belongs to the active keyboard layout. Only include
 * a physical letter as an alternative for a modified shortcut. */
export function browserKey(
  event: KeyboardEvent,
  convention: EditingConvention,
): BrowserKey | undefined {
  if (
    event.defaultPrevented ||
    event.cancelable === false ||
    nativeCompositionKey(event)
  )
    return;
  const key = keyInputFromKeyboardEvent(event);
  if (!key || reservedBrowserKey(event, convention)) return;
  if (
    convention === "apple" &&
    event.altKey &&
    !event.ctrlKey &&
    !event.metaKey &&
    (key.key === "character" || key.key === "space")
  )
    return;
  const modifiers = modifierMask(event);
  const alternate =
    key.key === "character" && modifiers > 1 && /^Key[A-Z]$/.test(event.code)
      ? event.code.slice(3).toLowerCase()
      : undefined;
  return {
    ...key,
    modifiers,
    phase: event.repeat ? "repeat" : "press",
    ...(alternate && alternate !== key.character ? { alternate } : {}),
    ...(event.getModifierState?.("CapsLock") ? { capsLock: true } : {}),
    ...(event.getModifierState?.("NumLock") ? { numLock: true } : {}),
  };
}

/** The localized key takes priority over an alternative from the physical
 * layout. Match the clipboard gesture to the same binding Swift will see. */
export function capturedShortcut(
  capture: EditingCapture[],
  key: BrowserKey,
): EditingCapture | undefined {
  const character = key.character;
  const primary =
    character && key.modifiers > 1 && /^[A-Z]$/.test(character)
      ? character.toLowerCase()
      : character;
  const find = (value: string | undefined) =>
    capture.find(
      (binding) =>
        binding.modifiers === key.modifiers &&
        binding.key === key.key &&
        binding.character === value,
    );
  return (
    find(primary) ??
    (key.alternate === undefined ? undefined : find(key.alternate))
  );
}

/** Never claim window, navigation, tab, developer tools and system chords,
 * even when an application registered the same combination. */
function reservedBrowserKey(
  event: KeyboardEvent,
  convention: EditingConvention,
): boolean {
  const logical = event.key.toLowerCase();
  // A shortcut reported in a non-Latin layout can match the physical
  // alternative. Apply browser reservations before that fallback, too.
  const key =
    (logical.codePointAt(0) ?? 0) > 127 && /^Key[A-Z]$/.test(event.code)
      ? event.code.slice(3).toLowerCase()
      : logical;
  if (["f5", "f6", "f11", "f12"].includes(key)) return true;
  if (
    event.altKey &&
    (["f4", "tab", "escape"].includes(key) ||
      (convention !== "apple" && ["arrowleft", "arrowright"].includes(key)))
  )
    return true;
  if (event.ctrlKey && ["tab", "pageup", "pagedown", "escape"].includes(key))
    return true;
  if (event.ctrlKey && event.altKey && key === "delete") return true;
  if (
    event.metaKey &&
    (["m", "escape", "`", "~"].includes(key) || (event.ctrlKey && key === "f"))
  )
    return true;
  if (!event.metaKey && !(event.ctrlKey && convention !== "apple"))
    return false;
  return (
    [
      "tab",
      " ",
      "q",
      "w",
      "t",
      "n",
      "r",
      "l",
      "h",
      "j",
      "d",
      "u",
      "o",
      "p",
      "[",
      "]",
      "{",
      "}",
      "=",
      "+",
      "-",
      "_",
      ",",
      ".",
    ].includes(key) ||
    /^[0-9]$/.test(key) ||
    (event.shiftKey && ["i", "c", "b"].includes(key)) ||
    (event.altKey && ["i", "j", "c"].includes(key))
  );
}

function pointerButton(button: number): PointerButton {
  switch (button) {
    case 1:
      return "middle";
    case 2:
      return "secondary";
    default:
      return "primary";
  }
}

function modifierMask(event: MouseEvent | KeyboardEvent): number {
  let mask = 0;
  if (event.shiftKey) {
    mask |= 1;
  }
  if (event.altKey) {
    mask |= 2;
  }
  if (event.ctrlKey) {
    mask |= 4;
  }
  if (event.metaKey) {
    mask |= 8;
  }
  return mask;
}

/**
 * One axis of a wheel's travel in its device unit, or `undefined` for no
 * travel. Pixel mode, and any unrecognized mode, counts CSS pixels against the
 * cell pitch; line and page deltas count cells. A pitch that is not a finite
 * positive number falls back to one cell in the delta's direction.
 */
function wheelTravel(
  delta: number,
  mode: number,
  pitch: number,
  extent: number,
): WheelTravel | undefined {
  if (!Number.isFinite(delta) || delta === 0) {
    return undefined;
  }
  switch (mode) {
    case DOM_DELTA_LINE:
      return { travel: delta, unitsPerCell: 1 };
    case DOM_DELTA_PAGE:
      return {
        travel: delta * (Number.isFinite(extent) && extent >= 1 ? extent : 1),
        unitsPerCell: 1,
      };
    default:
      return Number.isFinite(pitch) && pitch > 0
        ? { travel: delta, unitsPerCell: pitch }
        : { travel: Math.sign(delta), unitsPerCell: 1 };
  }
}

/**
 * Adds `next` to the carried sub-cell travel and splits the total into the
 * whole cells to send now and the remainder to carry, both in `next`'s unit.
 * A reversal drops the carry first; a carry in another unit (a mode change, or
 * a pitch change after a resize) keeps its fraction of a cell. A total beyond
 * {@link MAX_WHEEL_CELL_DELTA} cells sends the bound and carries nothing.
 */
function wholeWheelCells(
  carry: WheelTravel,
  next: WheelTravel | undefined,
): [number, WheelTravel] {
  if (!next) return [0, carry];
  const unit = next.unitsPerCell;
  const kept = droppingReversedCarry(carry, next.travel);
  const carried =
    kept.unitsPerCell === unit
      ? kept.travel
      : (kept.travel / kept.unitsPerCell) * unit;
  const total = carried + next.travel;
  // Scaling by 16 is exact, so the bound applies to the travel itself rather
  // than to its truncation.
  if (Math.abs(total) > MAX_WHEEL_CELL_DELTA * unit) {
    return [
      Math.sign(total) * MAX_WHEEL_CELL_DELTA,
      { travel: 0, unitsPerCell: unit },
    ];
  }
  // `%` is exact, so travel that sums to a whole number of cells carries
  // nothing and sends them now.
  const remainder = total % unit;
  // `|| 0` normalizes -0 so a record never spells a negative zero.
  const whole = Math.round((total - remainder) / unit) || 0;
  return [whole, { travel: remainder, unitsPerCell: unit }];
}

/** Drops `carry` when `delta` travels the other way. */
function droppingReversedCarry(carry: WheelTravel, delta: number): WheelTravel {
  return Number.isFinite(delta) &&
    delta !== 0 &&
    Math.sign(delta) !== Math.sign(carry.travel)
    ? { travel: 0, unitsPerCell: carry.unitsPerCell }
    : carry;
}
