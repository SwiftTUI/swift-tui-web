import {
  type CanvasCellMeasurement,
  CanvasCellProbe,
} from "./CanvasCellMetrics.ts";
import {
  HOST_WIRE_MAX_GRID_CELLS,
  HOST_WIRE_MAX_GRID_DIMENSION,
} from "./HostWireBudget.ts";
import type { ResolvedWebHostTerminalStyle } from "./WebHostTerminalStyle.ts";

export interface CanvasContentBox {
  readonly width: number;
  readonly height: number;
  readonly left: number;
  readonly top: number;
  readonly scaleX: number;
  readonly scaleY: number;
  readonly offsetX: number;
  readonly offsetY: number;
}

/** CSS layout pitch is independent of device-pixel output scale. */
export interface CanvasGeometrySnapshot {
  readonly revision: number;
  /** Producer layout revision; differs during a user-font reprojection. */
  readonly sourceRevision?: number;
  readonly projected?: boolean;
  readonly fontIdentity: string;
  readonly fontSize: number;
  readonly cellWidth: number;
  readonly cellHeight: number;
  readonly baseline: number;
  readonly columns: number;
  readonly rows: number;
  readonly content: Readonly<CanvasContentBox>;
  readonly bounded: boolean;
}

export function makeCanvasGeometry(
  revision: number,
  fontIdentity: string,
  cells: CanvasCellMeasurement,
  content: CanvasContentBox,
): CanvasGeometrySnapshot | undefined {
  const numbers = [
    revision,
    cells.width,
    cells.height,
    cells.baseline,
    cells.fontSize,
    ...Object.values(content),
  ];
  if (
    !Number.isSafeInteger(revision) ||
    revision < 1 ||
    !numbers.every(Number.isFinite) ||
    content.width <= 0 ||
    content.height <= 0 ||
    cells.width <= 0 ||
    cells.height <= 0 ||
    content.scaleX <= 0 ||
    content.scaleY <= 0
  )
    return undefined;
  const cellWidth = Math.ceil(cells.width),
    cellHeight = Math.ceil(cells.height);
  const requestedColumns = Math.floor(content.width / cellWidth),
    requestedRows = Math.floor(content.height / cellHeight);
  if (requestedColumns < 1 || requestedRows < 1) return undefined;
  const columns = Math.min(HOST_WIRE_MAX_GRID_DIMENSION, requestedColumns);
  const rows = Math.min(
    HOST_WIRE_MAX_GRID_DIMENSION,
    requestedRows,
    Math.floor(HOST_WIRE_MAX_GRID_CELLS / columns),
  );
  return Object.freeze({
    revision,
    fontIdentity,
    fontSize: cells.fontSize,
    cellWidth,
    cellHeight,
    baseline: cells.baseline,
    columns,
    rows,
    content: Object.freeze({ ...content }),
    bounded: columns !== requestedColumns || rows !== requestedRows,
  });
}

/** Reject unsupported transforms instead of treating their bounding box as an inverse. */
function validateTransforms(mount: HTMLElement): void {
  const view = mount.ownerDocument?.defaultView;
  if (!view) return;
  for (let node: HTMLElement | null = mount; node; node = node.parentElement) {
    const css = view.getComputedStyle(node);
    if (
      css.perspective !== "none" ||
      (css.rotate && css.rotate !== "none" && css.rotate !== "0deg")
    )
      throw new Error(
        "Canvas host supports positive axis-aligned scale and translation; rotation, skew and perspective require a different embedding.",
      );
    if (
      css.scale &&
      css.scale !== "none" &&
      css.scale.split(/\s+/).some((v) => Number(v) <= 0)
    )
      throw new Error("Canvas host requires a positive embedding scale.");
    if (css.transform !== "none") {
      const matrix = new DOMMatrixReadOnly(css.transform);
      if (
        !matrix.is2D ||
        Math.abs(matrix.b) > 1e-8 ||
        Math.abs(matrix.c) > 1e-8 ||
        matrix.a <= 0 ||
        matrix.d <= 0
      )
        throw new Error(
          "Canvas host supports positive axis-aligned scale and translation; rotation, skew and perspective require a different embedding.",
        );
    }
  }
}

export function measureCanvasContentBox(
  mount: HTMLElement,
): CanvasContentBox | undefined {
  const rect = mount.getBoundingClientRect();
  if (!(rect.width > 0 && rect.height > 0)) return undefined;
  validateTransforms(mount);
  const css = mount.ownerDocument?.defaultView?.getComputedStyle(mount);
  const number = (value: string | undefined) =>
    Number.parseFloat(value ?? "") || 0;
  const pl = number(css?.paddingLeft),
    pr = number(css?.paddingRight),
    pt = number(css?.paddingTop),
    pb = number(css?.paddingBottom);
  const bl = number(css?.borderLeftWidth),
    br = number(css?.borderRightWidth),
    bt = number(css?.borderTopWidth),
    bb = number(css?.borderBottomWidth);
  const borderBox = css?.boxSizing === "border-box";
  const width = css
    ? number(css.width) - (borderBox ? pl + pr + bl + br : 0)
    : rect.width;
  const height = css
    ? number(css.height) - (borderBox ? pt + pb + bt + bb : 0)
    : rect.height;
  const scaleX = rect.width / (width + pl + pr + bl + br),
    scaleY = rect.height / (height + pt + pb + bt + bb);
  if (!(width > 0 && height > 0 && scaleX > 0 && scaleY > 0)) return undefined;
  return {
    width,
    height,
    scaleX,
    scaleY,
    left: rect.left + (bl + pl) * scaleX,
    top: rect.top + (bt + pt) * scaleY,
    offsetX: pl,
    offsetY: pt,
  };
}

/** Owns measurements; transport correlation is applied by the scene runtime. */
export class CanvasGeometryController {
  readonly probe: CanvasCellProbe;
  pending?: CanvasGeometrySnapshot;
  presented?: CanvasGeometrySnapshot;
  private typography?: { identity: string; cells: CanvasCellMeasurement };
  constructor(private readonly mount: HTMLElement) {
    this.probe = new CanvasCellProbe(mount);
  }
  measure(
    style: ResolvedWebHostTerminalStyle,
  ): CanvasGeometrySnapshot | undefined {
    const content = measureCanvasContentBox(this.mount);
    if (!content) return undefined;
    let cells = this.probe.measure(style, content.scaleX, content.scaleY);
    if (!cells) return undefined;
    // Round once per effective typography. Platform emoji strikes may change
    // their hinted advance under CSS zoom while the base font and line box do
    // not change. That raster variation must not renegotiate the app's grid.
    const prior = this.typography;
    if (
      prior?.identity === (cells.fontFamily ?? style.fontFamily) &&
      prior.cells.fontSize === cells.fontSize &&
      prior.cells.spacingKey === cells.spacingKey &&
      Math.abs(prior.cells.advance - cells.advance) <= 1 / 32 &&
      prior.cells.height === cells.height
    ) {
      cells = prior.cells;
    } else
      this.typography = {
        identity: cells.fontFamily ?? style.fontFamily,
        cells,
      };
    const previous = this.pending;
    const next = makeCanvasGeometry(
      previous?.revision ?? 1,
      cells.fontFamily ?? style.fontFamily,
      cells,
      content,
    );
    if (!next) return undefined;
    // Moving the page changes the client mapping, not the producer's layout.
    const layoutChanged =
      previous &&
      [
        "fontIdentity",
        "fontSize",
        "cellWidth",
        "cellHeight",
        "columns",
        "rows",
      ].some(
        (key) =>
          previous[key as keyof CanvasGeometrySnapshot] !==
          next[key as keyof CanvasGeometrySnapshot],
      );
    if (layoutChanged && previous.revision >= Number.MAX_SAFE_INTEGER)
      throw new Error("Canvas geometry revision exhausted; remount the scene.");
    this.pending = Object.freeze({
      ...next,
      revision: next.revision + (layoutChanged ? 1 : 0),
    });
    return this.pending;
  }
  present(snapshot: CanvasGeometrySnapshot): void {
    this.presented = snapshot;
  }
  dispose(): void {
    this.probe.dispose();
    this.pending = undefined;
    this.presented = undefined;
  }
}
