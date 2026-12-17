import type { HostWireFrame } from "./HostWireTransport.ts";
import type { CellLocation } from "./InputEventEncoder.ts";
import type { SurfaceMetrics } from "./SurfaceRenderer.ts";

/** Paint-only focus/caret geometry; browser focus stays with the semantic adapter. */
export class CanvasFocusIndicator {
  readonly element = document.createElement("div");
  private readonly ring = document.createElement("div");
  private readonly caret = document.createElement("div");
  private hasFocus = false;
  private touch = false;
  private handles: {
    label: HTMLSpanElement;
    position: CellLocation;
    center: CellLocation;
  }[] = [];

  setTouchInput(active: boolean): void {
    if (this.touch === active) return;
    this.touch = active;
    this.refresh();
  }

  /** Map a press within a 44px touch target back to its exact insertion
   * point. Retain the same finger offset for the full pointer capture. */
  touchHandleOffset(
    location: CellLocation,
    cellWidth: number,
    cellHeight: number,
  ): CellLocation | undefined {
    if (!this.touch || this.element.hidden) return;
    let closest = 22;
    let result: CellLocation | undefined;
    for (const { position, center } of this.handles) {
      const distance = Math.hypot(
        (center.x - location.x) * cellWidth,
        (center.y - location.y) * cellHeight,
      );
      if (distance < closest) {
        closest = distance;
        result = { x: position.x - location.x, y: position.y - location.y };
      }
    }
    return result;
  }
  private presentation?: {
    frame: HostWireFrame | undefined;
    metrics: SurfaceMetrics;
    offsetX: number;
    offsetY: number;
  };

  constructor(private readonly terminal: HTMLElement) {
    this.element.className = "webhost-scene__focus-layer";
    this.element.setAttribute("aria-hidden", "true");
    Object.assign(this.element.style, {
      position: "absolute",
      pointerEvents: "none",
      userSelect: "none",
      zIndex: "3",
      boxSizing: "border-box",
      margin: "0",
      padding: "0",
      border: "0",
    });
    this.ring.className = "webhost-scene__focus-ring";
    this.caret.className = "webhost-scene__caret";
    for (const item of [this.ring, this.caret])
      Object.assign(item.style, {
        position: "absolute",
        boxSizing: "border-box",
        margin: "0",
        padding: "0",
        border: "0",
        minWidth: "0",
        maxWidth: "none",
        minHeight: "0",
        maxHeight: "none",
        pointerEvents: "none",
      });
    this.element.append(this.ring, this.caret);
    this.element.hidden = true;
    terminal.appendChild(this.element);
    terminal.addEventListener("focusin", this.refresh);
    terminal.addEventListener("focusout", this.refresh);
  }

  readonly refresh = () => {
    if (this.presentation) this.paintFocus();
    this.element.hidden =
      !this.hasFocus || !this.terminal.contains?.(document.activeElement);
    this.element.style.display = this.element.hidden ? "none" : "block";
  };

  present(
    frame: HostWireFrame | undefined,
    metrics: SurfaceMetrics,
    offsetX = 0,
    offsetY = 0,
  ): void {
    this.presentation = { frame, metrics, offsetX, offsetY };
    this.refresh();
  }

  private paintFocus(): void {
    const { frame, metrics, offsetX, offsetY } = this.presentation!;
    const active = document.activeElement?.closest<HTMLElement>(
      "[data-accessibility-id]",
    );
    const activeID =
      active && this.terminal.contains(active)
        ? active.dataset.accessibilityId
        : undefined;
    const focused = frame?.accessibilityTree?.find(
      (node) =>
        !node.hidden && (activeID ? node.id === activeID : node.isFocused),
    );
    this.hasFocus = focused !== undefined;
    for (const handle of this.handles) handle.label.remove();
    this.handles.length = 0;
    this.element.style.left = `${offsetX}px`;
    this.element.style.top = `${offsetY}px`;
    this.element.style.width = `${metrics.columns * metrics.cellWidth}px`;
    this.element.style.height = `${metrics.rows * metrics.cellHeight}px`;
    this.element.style.overflow = "hidden";
    if (focused) {
      const [x, y, width, height] = focused.rect;
      const forced = globalThis.matchMedia?.("(forced-colors: active)").matches;
      const color = forced
        ? "CanvasText"
        : focusColor(metrics.style.theme.background);
      const companionColor = forced
        ? "Canvas"
        : color === "#000000"
          ? "#ffffff"
          : "#000000";
      Object.assign(this.ring.style, {
        left: `${x * metrics.cellWidth}px`,
        top: `${y * metrics.cellHeight}px`,
        width: `${Math.max(1, width) * metrics.cellWidth}px`,
        height: `${Math.max(1, height) * metrics.cellHeight}px`,
        outline: `2px solid ${color}`,
        outlineOffset: "-2px",
        boxShadow: `inset 0 0 0 4px ${companionColor}`,
        forcedColorAdjust: "none",
      });
      const editing = frame?.editingInputV2;
      const selection = focused.textSelection;
      if (
        this.touch &&
        editing &&
        !editing.panelActive &&
        editing.editor !== "secureField" &&
        editing.target === focused.actionTarget &&
        selection &&
        selection[0] !== selection[1]
      ) {
        const backward = selection[1] < selection[0];
        for (const [bounds, above] of [
          [editing.anchorBounds, !backward],
          [editing.caret, backward],
        ] as const) {
          if (!bounds) continue;
          const [x, y] = bounds;
          const ball = document.createElement("span");
          const px = Math.max(
            7,
            Math.min(
              metrics.columns * metrics.cellWidth - 7,
              x * metrics.cellWidth,
            ),
          );
          const py = Math.max(
            7,
            Math.min(
              metrics.rows * metrics.cellHeight - 7,
              above
                ? y * metrics.cellHeight - 4
                : (y + 1) * metrics.cellHeight + 4,
            ),
          );
          ball.className = "webhost-scene__selection-handle";
          Object.assign(ball.style, {
            position: "absolute",
            pointerEvents: "none",
            boxSizing: "border-box",
            left: `${px - 7}px`,
            top: `${py - 7}px`,
            width: "14px",
            height: "14px",
            background: forced ? "Highlight" : "#2078e6",
            border: `2px solid ${color}`,
            borderRadius: "50%",
            boxShadow: `0 0 0 1px ${companionColor}`,
            forcedColorAdjust: "none",
          });
          this.element.appendChild(ball);
          this.handles.push({
            label: ball,
            center: { x: px / metrics.cellWidth, y: py / metrics.cellHeight },
            position: { x: x + 0.01, y: y + 0.5 },
          });
        }
      }
      const anchor = focused.cursorAnchor;
      this.caret.hidden =
        !anchor ||
        !focused.isFocused ||
        focused.isEnabled === false ||
        !["textField", "textEditor", "secureField"].includes(focused.role);
      this.caret.style.display = this.caret.hidden ? "none" : "block";
      if (anchor)
        Object.assign(this.caret.style, {
          left: `${anchor[0] * metrics.cellWidth}px`,
          top: `${anchor[1] * metrics.cellHeight}px`,
          width: "2px",
          height: `${metrics.cellHeight}px`,
          background: color,
          boxShadow: `1px 0 0 ${companionColor}`,
          forcedColorAdjust: "none",
        });
    }
  }

  dispose(): void {
    this.terminal.removeEventListener("focusin", this.refresh);
    this.terminal.removeEventListener("focusout", this.refresh);
    this.hasFocus = false;
    this.presentation = undefined;
    this.element.remove();
  }
}

// Black or white always supplies at least 4.5:1 against an opaque sRGB color.
// The adjacent opposite band also keeps the outline visible over a selected
// cell or custom graphic whose background differs from the host theme.
function focusColor(background: string): string {
  const hex = background.match(/^#([\da-f]{6})/i)?.[1];
  if (!hex) return "#ffffff";
  const channels = [0, 2, 4]
    .map((offset) => parseInt(hex.slice(offset, offset + 2), 16) / 255)
    .map((value) =>
      value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4,
    );
  const luminance =
    channels[0]! * 0.2126 + channels[1]! * 0.7152 + channels[2]! * 0.0722;
  return (luminance + 0.05) / 0.05 >= 1.05 / (luminance + 0.05)
    ? "#000000"
    : "#ffffff";
}
