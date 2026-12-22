import { hasCyclicAccessibilityParents } from "./AccessibilityParents.ts";
import {
  type BrowserEditingFrame,
  browserEditingConvention,
  type EditingKey,
  isBrowserEditingFrame,
} from "./EditingWire.ts";
import {
  CELL_ARITY,
  DELTA_ROW_ARITY,
  LINK_ROW_ARITY,
  LINK_RUN_ARITY,
  POINT_ARITY,
  RECT_ARITY,
  RELATIVE_ACCESSIBILITY_PATH_ARITY,
  RESULT_TOKENS,
  SIZE_ARITY,
  TEXT_RANGE_ARITY,
  TEXT_ROW_ARITY,
} from "./HostContract.generated.ts";
import { WireJSONAdmission } from "./HostWireJSON.ts";
/**
 * Browser consumer for SwiftTUI's host wire. The normative cross-host
 * contract lives upstream:
 * https://github.com/SwiftTUI/swift-tui/blob/main/docs/HOST-WIRE-CONTRACT.md
 */

import { isGeometryRevision } from "./HostGeometryProtocol.ts";
import {
  fitsHostWireBudget,
  fitsUTF8,
  HOST_WIRE_MAX_METADATA_ENTRIES,
  HOST_WIRE_MAX_RECORD_BYTES,
  utf8ByteLength,
} from "./HostWireBudget.ts";
import {
  encodeWebHostTerminalRenderStyleBase64,
  type WebHostTerminalStyle,
} from "./WebHostTerminalStyle.ts";
import { normalizeWireUInt64 } from "./WireUInt64.ts";

const noRecoveredImagePayloads: readonly string[] = Object.freeze([]);
const streamingDecodeOptions: TextDecodeOptions = Object.freeze({
  stream: true,
});

export interface HostWireStyle {
  fg?: string;
  bg?: string;
  em?: number;
  underline?: HostWireLineStyle;
  strikethrough?: HostWireLineStyle;
  opacity?: number;
}

export interface HostWireLineStyle {
  pattern:
    | "solid"
    | "dot"
    | "dash"
    | "dashDot"
    | "dashDotDot"
    | "double"
    | "curly";
  color?: string;
}

export type HostWireCell = [
  x: number,
  text: string,
  span: number,
  styleIndex: number,
];

export type HostWireRect = [
  x: number,
  y: number,
  width: number,
  height: number,
];

export type HostWireSize = [width: number, height: number];

export type HostWireAccessibilityPoint = [x: number, y: number];

export type HostWireAccessibilityLiveRegion = string;

export type HostWireAccessibilityActionKind =
  | "focus"
  | "accessibilityFocus"
  | "accessibilityBlur"
  | "activate"
  | "increment"
  | "decrement"
  | "setValue"
  | "editText"
  | "selectText"
  | "custom";

export type HostWireAccessibilityValue =
  | { type: "boolean"; value: boolean }
  | { type: "number"; value: number }
  | { type: "text"; value: string };

export type HostWireAccessibilityAction =
  | {
      action: Exclude<
        HostWireAccessibilityActionKind,
        "setValue" | "custom" | "editText" | "selectText"
      >;
    }
  | { action: "setValue"; value: HostWireAccessibilityValue }
  | { action: "custom"; name: string }
  | {
      action: "editText" | "selectText";
      text: string;
      anchor: number;
      head: number;
    };

function invalidAccessibilityField(field: string): never {
  throw new TypeError(`invalid accessibility ${field}`);
}
function escapedAccessibilityField(
  value: unknown,
  field: string,
  nonempty = false,
): string {
  if (typeof value !== "string" || (nonempty && !value.length))
    return invalidAccessibilityField(field);
  try {
    return encodeURIComponent(value);
  } catch {
    return invalidAccessibilityField(field);
  }
}

export function encodeAccessibilityActionMessage(
  target: string,
  request: HostWireAccessibilityAction,
  requestID?: string,
): Uint8Array {
  const encodedTarget = escapedAccessibilityField(target, "target", true);
  const id =
    requestID === undefined ? undefined : normalizeWireUInt64(requestID);
  if (requestID !== undefined && id === undefined)
    invalidAccessibilityField("requestID");
  if (!request || typeof request !== "object")
    invalidAccessibilityField("request");
  // JavaScript callers may supply getters. Serialize exactly the values that
  // were checked, without reading a property again after validation.
  const action = request.action;
  let value = "";
  switch (action) {
    case "focus":
    case "accessibilityFocus":
    case "accessibilityBlur":
    case "activate":
    case "increment":
    case "decrement":
      break;
    case "custom":
      value = `:name:${escapedAccessibilityField(request.name, "name", true)}`;
      break;
    case "editText":
    case "selectText": {
      const sourceText = request.text;
      const anchor = request.anchor;
      const head = request.head;
      const text = escapedAccessibilityField(sourceText, "text");
      for (const offset of [anchor, head]) {
        if (
          !Number.isSafeInteger(offset) ||
          offset < 0 ||
          offset > sourceText.length
        )
          invalidAccessibilityField("UTF-16 selection");
      }
      value = `:text:${text}:${anchor}:${head}`;
      break;
    }
    case "setValue": {
      const payload = request.value;
      if (!payload || typeof payload !== "object")
        invalidAccessibilityField("value");
      const payloadValue = payload.value;
      switch (payload.type) {
        case "text":
          value = `:text:${escapedAccessibilityField(payloadValue, "value")}`;
          break;
        case "boolean":
          if (typeof payloadValue !== "boolean")
            invalidAccessibilityField("boolean value");
          value = `:boolean:${payloadValue}`;
          break;
        case "number":
          if (
            typeof payloadValue !== "number" ||
            !Number.isFinite(payloadValue)
          )
            invalidAccessibilityField("number value");
          value = `:number:${payloadValue}`;
          break;
        default:
          invalidAccessibilityField("value type");
      }
      break;
    }
    default:
      invalidAccessibilityField("action");
  }
  // Percent encoding makes the entire command ASCII, so length is its byte size.
  const command = `\u001Eaccessibility:${id === undefined ? "" : `${id}:`}${encodedTarget}:${action}${value}\n`;
  if (command.length > HOST_WIRE_MAX_RECORD_BYTES)
    invalidAccessibilityField("record size");
  return textEncoder.encode(command);
}

/** An app-origin semantic focus request, applied once per session generation. */
export interface HostWireAccessibilityFocusRequest {
  generation: string;
  target?: string;
}

export interface HostWireAccessibilityActionResponse {
  requestID: string;
  target: string;
  result:
    | "accepted"
    | "staleTarget"
    | "disabled"
    | "outOfScope"
    | "unsupported"
    | "invalidValue";
}

/** Additive widget semantics. Omitted fields retain the legacy presentation. */
export interface HostWireAccessibilityProperties {
  selected?: boolean;
  expanded?: boolean;
  popup?: "menu" | "listbox" | "tree" | "grid" | "dialog";
  modal?: boolean;
  required?: boolean;
  invalid?: boolean;
  busy?: boolean;
  readOnly?: boolean;
  description?: string;
  valueDescription?: string;
  language?: string;
  headingLevel?: number;
  level?: number;
  positionInSet?: number;
  setSize?: number;
  rowIndex?: number;
  columnIndex?: number;
  rowCount?: number;
  columnCount?: number;
  rowSpan?: number;
  columnSpan?: number;
  textKind?: "plain" | "paragraph" | "code" | "quotation";
  sort?: "none" | "ascending" | "descending" | "other";
  labelledBy?: string[];
  describedBy?: string[];
  errorMessage?: string[];
  controls?: string[];
  owns?: string[];
  flowTo?: string[];
  activeDescendant?: string;
}

export interface HostWireAccessibilityNode {
  /** The primitive's default link opener may be handled by this browser. */
  opensLink?: boolean;
  customActions?: string[];
  selection?: HostWireAccessibilitySelection;
  /** Directed UTF-16 selection [anchor, head]; never published for secure fields. */
  textSelection?: [number, number];
  properties?: HostWireAccessibilityProperties;
  /** Opaque token for one live control in this scene; absent on older runtimes. */
  actionTarget?: string;
  actions?: HostWireAccessibilityActionKind[];
  isEnabled?: boolean;
  value?: HostWireAccessibilityValue;
  valueMin?: number;
  valueMax?: number;
  valueStep?: number;
  id: string;
  parentId?: string;
  rect: HostWireRect;
  role: string;
  label?: string;
  hint?: string;
  /** omitted when false */
  hidden?: boolean;
  liveRegion?: HostWireAccessibilityLiveRegion;
  cursorAnchor?: HostWireAccessibilityPoint;
  isFocused?: boolean;
  isAccessibilityFocused?: boolean;
  navigationCategories?: string[];
}

export interface HostWireAccessibilitySelection {
  pattern: "menu" | "list" | "radioGroup" | "segmented";
  options: {
    id: string;
    label: string;
    isEnabled: boolean;
    /** Visible option route in scene cells; absent on older producers. */
    rect?: HostWireRect;
  }[];
}

/**
 * One hyperlink run within a row: [x, spanWidth, linkTargetIndex]. The index
 * points into the frame's deduplicated `linkTargets` table.
 */
export type HostWireLinkRun = [x: number, span: number, targetIndex: number];

/** Hyperlink runs for one row: [rowIndex, runs]. */
export type HostWireLinkRow = [row: number, runs: HostWireLinkRun[]];

export type HostWireFocusSemantics = string;

/**
 * The settled focus indicator for a committed frame. `prefersTextInput`
 * tells the host when a focused control expects text entry.
 */
export interface HostWireFocusIndicator {
  focusedIdentity?: string;
  semantics: HostWireFocusSemantics;
  prefersTextInput: boolean;
  hasFocusedRegion: boolean;
}

export interface HostWireAccessibilityAnnouncement {
  message: string;
  politeness: HostWireAccessibilityLiveRegion;
}

export type HostWireImageFormat = string;

/**
 * Reports locally unresolved image IDs to a recovery-capable host. The first
 * branch lets bounded hosts return the admitted subset; the explicit legacy
 * void branch preserves contextual typing for concise callbacks that return
 * incidental values such as `array.push(...)`.
 */
export type WebHostImagePayloadRequestHandler =
  | ((ids: readonly string[]) => readonly string[])
  | ((ids: readonly string[]) => void);

export interface HostWireImage {
  id: string;
  format: HostWireImageFormat;
  bounds: HostWireRect;
  visibleBounds: HostWireRect;
  scalingMode: string;
  /** Effective placement alpha. Absent on legacy records and therefore 1. */
  opacity?: number;
  pixelSize?: HostWireSize;
  dataBase64?: string;
}

export type HostWireDamageRange = [start: number, end: number];

export type HostWireDamageTextRow = [
  row: number,
  ranges: HostWireDamageRange[],
];

export interface HostWireDamage {
  textRows: HostWireDamageTextRow[];
  requiresFullTextRepaint: boolean;
  requiresFullGraphicsReplay: boolean;
}

/**
 * Per-region scroll extent published with each frame so the host can implement
 * scroll-chaining: capture the wheel only while the region under the pointer can
 * still scroll in the wheel's direction, otherwise let it fall through to the
 * page. The host recomputes the per-direction headroom from `offset`/`content`/
 * the viewport `rect`, mirroring SwiftTUI's
 * `min(max(0, offset), max(0, content - viewport))` clamp.
 */
export interface HostWireScrollRegion {
  /** identity path — same key space as accessibility node ids */
  id: string;
  /** viewport rect in cells: [x, y, width, height] */
  rect: HostWireRect;
  /** current clamped scroll offset in cells: [x, y] */
  offset: HostWireAccessibilityPoint;
  /** total content size in cells: [width, height] */
  content: HostWireSize;
}

export interface HostWireFrame {
  version: 4;
  epoch?: number;
  gen?: number;
  sequence?: number;
  /** Captured layout revision; zero acknowledges support before a correlated layout. */
  geometryRevision?: number;
  /** Producer-constrained common viewport; pointer input must echo this revision. */
  viewportRevision?: number;
  /**
   * Whether the application is a debug build. Only a full frame on the wire
   * carries it. The page shows the application's runtime issues then.
   */
  debugBuild?: boolean;
  width: number;
  height: number;
  styles: Array<HostWireStyle | null>;
  rows: HostWireCell[][];
  images?: HostWireImage[];
  damage?: HostWireDamage;
  editingInputV2?: BrowserEditingFrame;
  accessibilityTree?: HostWireAccessibilityNode[];
  accessibilityActionResponse?: HostWireAccessibilityActionResponse;
  accessibilityFocusRequest?: HostWireAccessibilityFocusRequest;
  accessibilityAnnouncements?: HostWireAccessibilityAnnouncement[];
  scrollRegions?: HostWireScrollRegion[];
  /** Visible cells whose hit target captures a drag independently of scrolling. */
  dragRegions?: HostWireRect[];
  links?: HostWireLinkRow[];
  linkTargets?: string[];
  focusIndicator?: HostWireFocusIndicator;
  preferredGridWidth?: number;
  preferredGridHeight?: number;
}

export type HostWireDeltaRow = [row: number, cells: HostWireCell[]];

export interface HostWireDeltaFrame {
  version: 4;
  encoding: "delta";
  epoch?: number;
  gen?: number;
  baselineGen?: number;
  sequence?: number;
  geometryRevision?: number;
  /** Producer-constrained common viewport; pointer input must echo this revision. */
  viewportRevision?: number;
  width: number;
  height: number;
  /**
   * With `stylesBase` present, only the styles this record *added*: index `i`
   * of this array is table index `stylesBase + i`. Absent `stylesBase`, the
   * complete accumulated table, as deployed decoders expect.
   */
  styles: Array<HostWireStyle | null>;
  /**
   * Where `styles` splices onto the retained table. Present only when the
   * client declared `styleAppend`, which is why it is negotiated rather than
   * additive: reading `styles` as a whole table when this is present
   * mis-indexes every style in the record.
   */
  stylesBase?: number;
  deltaRows: HostWireDeltaRow[];
  images?: HostWireImage[];
  damage?: HostWireDamage;
  editingInputV2?: BrowserEditingFrame;
  accessibilityTree?: HostWireAccessibilityNode[];
  accessibilityActionResponse?: HostWireAccessibilityActionResponse;
  accessibilityFocusRequest?: HostWireAccessibilityFocusRequest;
  accessibilityAnnouncements?: HostWireAccessibilityAnnouncement[];
  scrollRegions?: HostWireScrollRegion[];
  /** Visible cells whose hit target captures a drag independently of scrolling. */
  dragRegions?: HostWireRect[];
  links?: HostWireLinkRow[];
  linkTargets?: string[];
  focusIndicator?: HostWireFocusIndicator;
  preferredGridWidth?: number;
  preferredGridHeight?: number;
}

export interface HostWireRuntimeIssue {
  severity: "warning" | "error";
  code: string;
  message: string;
  description: string;
  /** Who caused the issue: app, terminal, host, system or framework. */
  origin?: string;
  identity?: string;
  /** The type of the view whose body raised the issue. */
  viewType?: string;
}

export interface HostWireFrameDiagnosticRecord {
  format: "swift-tui-frame-diagnostics-v1";
  header: string[];
  fields: string[];
}

export type WebHostOutputRecord =
  | { type: "surface"; frame: HostWireFrame }
  | { type: "clipboard"; text: string }
  | {
      type: "runtimeIssue";
      issue: HostWireRuntimeIssue;
      /** Set when this decoder raised the issue, and not the application. */
      raisedByPage?: true;
    }
  | { type: "frameDiagnostic"; diagnostic: HostWireFrameDiagnosticRecord }
  | {
      type: "surfaceDropped";
      reason: "noBaseline" | "staleBaseline" | "budgetExceeded";
    }
  | { type: "text"; text: string };

export type HostWireResyncRequest =
  | { scope: "keyframe" }
  | { scope: "images"; ids?: string[] };

export interface WebHostOutputSink {
  /** Invalidates presentation/input correlation when a transport connection ends. */
  resetSurfaceSession?(): void;
  presentSurface(
    frame: HostWireFrame,
    recoveredImagePayloadIds?: readonly string[],
  ): void;
  writeClipboard?(text: string): void | Promise<void>;
  notifyRuntimeIssue?(issue: HostWireRuntimeIssue, raisedByPage?: true): void;
  recordFrameDiagnostic?(diagnostic: HostWireFrameDiagnosticRecord): void;
  writeOutput?(text: string): void;
  writeError?(text: string): void;
}

export interface WebHostKeyInput {
  key: EditingKey;
  character?: string;
  modifiers?: number;
}

export interface WebHostMouseInput {
  kind: "down" | "up" | "moved" | "dragged" | "scrolled" | "cancelled";
  x: number;
  y: number;
  button?: "primary" | "middle" | "secondary";
  deltaX?: number;
  deltaY?: number;
  modifiers?: number;
  /** Present only after acknowledgement on this connection. */
  pointer?: { id: number; count: number; touch: boolean };
}

const recordPrefix = "\u001E";
const textEncoder = new TextEncoder();

/** Limits wire-derived recovery state and keeps every single-ID WASI request bounded. */
export const MAX_IMAGE_RECOVERY_ID_BYTES = 1_024;
export const MAX_OUTSTANDING_IMAGE_RECOVERY_IDS = 1_024;

export function isWebHostImageRecoveryId(id: string): boolean {
  return (
    id.length > 0 &&
    id.length <= MAX_IMAGE_RECOVERY_ID_BYTES &&
    fitsUTF8(id, MAX_IMAGE_RECOVERY_ID_BYTES)
  );
}

/**
 * The one `surface` record version this runtime understands, for full frames
 * and deltas. Unknown additive object keys are ignored by design (older
 * runtimes render newer frames), but a frame declaring ANOTHER version, newer
 * or older, is surfaced as an error-severity runtime issue instead of silently
 * degrading to a text diagnostic — silent version skew is the failure mode
 * this guards against (F57).
 */
export const SUPPORTED_HOST_WIRE_VERSION = 4;

export class WebHostOutputDecoder {
  private readonly jsonAdmission = new WireJSONAdmission();
  private textDecoder = new TextDecoder("utf-8", { fatal: true });
  private bufferedText = "";
  private bufferedBytes = 0;
  private discardingLine = false;
  private lastSurfaceFrame?: HostWireFrame;
  private lastEpoch?: number;
  private lastGen?: number;
  private lastPresentedEpoch?: number;
  private keyframeResyncOutstanding = false;
  private keyframeResyncPending = false;
  private readonly imageResyncOutstandingIds = new Set<string>();
  private readonly imageResyncPendingIds = new Set<string>();

  feed(chunk: Uint8Array): WebHostOutputRecord[] {
    const records: WebHostOutputRecord[] = [];
    let offset = 0;
    while (offset < chunk.length) {
      const newline = chunk.indexOf(10, offset);
      const end = newline < 0 ? chunk.length : newline;
      if (!this.discardingLine) {
        if (end - offset > HOST_WIRE_MAX_RECORD_BYTES - this.bufferedBytes) {
          this.bufferedText = "";
          this.bufferedBytes = 0;
          this.textDecoder = new TextDecoder("utf-8", { fatal: true });
          this.discardingLine = true;
          records.push(this.refuseBudget());
        } else {
          this.bufferedBytes += end - offset;
          try {
            this.bufferedText += this.textDecoder.decode(
              chunk.subarray(offset, end),
              newline < 0 ? streamingDecodeOptions : undefined,
            );
          } catch {
            records.push(this.refuseUTF8());
          }
        }
      }
      if (newline >= 0) {
        if (!this.discardingLine) {
          try {
            records.push(this.decodeLine(this.bufferedText));
          } catch {
            records.push(this.refuseUTF8());
          }
        }
        this.bufferedText = "";
        this.bufferedBytes = 0;
        this.discardingLine = false;
      }
      offset = end + 1;
    }

    if (
      this.bufferedText.length > 4096 &&
      !this.bufferedText.startsWith(recordPrefix)
    ) {
      records.push({ type: "text", text: this.bufferedText });
      this.bufferedText = "";
      this.bufferedBytes = 0;
    }

    return records;
  }

  flush(): WebHostOutputRecord[] {
    try {
      this.bufferedText += this.textDecoder.decode();
    } catch {
      const refused = this.refuseUTF8();
      this.discardingLine = false;
      return [refused];
    }
    this.bufferedBytes = 0;
    this.discardingLine = false;
    if (!this.bufferedText) {
      return [];
    }
    const text = this.bufferedText;
    this.bufferedText = "";
    return [this.decodeLine(text)];
  }

  /** A whole WebSocket message was refused before conversion to a byte copy. */
  rejectOversizedMessage(): WebHostOutputRecord {
    this.bufferedText = "";
    this.bufferedBytes = 0;
    this.discardingLine = false;
    this.textDecoder = new TextDecoder("utf-8", { fatal: true });
    return this.refuseBudget();
  }

  takeResyncRequest(
    maximumEncodedBytes?: number,
  ): HostWireResyncRequest | undefined {
    if (this.keyframeResyncPending) {
      this.keyframeResyncPending = false;
      return { scope: "keyframe" };
    }
    if (this.imageResyncPendingIds.size === 0) {
      return undefined;
    }

    const sortedIds = [...this.imageResyncPendingIds].sort();
    const { ids, rejectedIds } = boundedImageResyncIds(
      sortedIds,
      maximumEncodedBytes,
    );
    for (const id of rejectedIds) {
      this.imageResyncPendingIds.delete(id);
      this.imageResyncOutstandingIds.delete(id);
    }
    for (const id of ids) {
      this.imageResyncPendingIds.delete(id);
    }
    if (ids.length === 0) {
      return undefined;
    }
    return { scope: "images", ids };
  }

  /**
   * Adds locally unresolved image IDs to this epoch's recovery set. IDs remain
   * outstanding after delivery, so repeat painter misses cannot create storms;
   * a payload-bearing record or epoch re-anchor releases them. Returns the IDs
   * now tracked (new or already outstanding); callers should suppress repeats
   * only for this admitted subset.
   */
  requestImagePayloads(ids: Iterable<string>): readonly string[] {
    const firstAccepted: string[] = [];
    let acceptedIds: Set<string> | undefined;
    for (const id of ids) {
      if (!isWebHostImageRecoveryId(id)) {
        continue;
      }
      if (!this.imageResyncOutstandingIds.has(id)) {
        if (
          this.imageResyncOutstandingIds.size >=
          MAX_OUTSTANDING_IMAGE_RECOVERY_IDS
        )
          continue;
        this.imageResyncOutstandingIds.add(id);
        this.imageResyncPendingIds.add(id);
      }
      // A single-ID painter miss needs only the result array. Promote to a
      // set only when a second distinct ID needs general deduplication.
      if (acceptedIds) acceptedIds.add(id);
      else if (firstAccepted.length === 0) firstAccepted.push(id);
      else if (firstAccepted[0] !== id)
        acceptedIds = new Set([firstAccepted[0]!, id]);
    }
    return acceptedIds ? [...acceptedIds] : firstAccepted;
  }

  /**
   * Advances image recovery immediately before one decoded surface reaches its
   * presenter. Payload arrival and epoch reset therefore follow delivery order
   * rather than `feed`'s parse-ahead order across a multi-record chunk. The
   * return value identifies payloads that answer an outstanding image request,
   * so presenters can open exactly one fresh local decode generation even when
   * content-addressed retransmission uses identical bytes.
   */
  prepareToPresentSurface(frame: HostWireFrame): readonly string[] {
    if (this.imageResyncOutstandingIds.size === 0) {
      if (frame.epoch !== undefined) this.lastPresentedEpoch = frame.epoch;
      return noRecoveredImagePayloads;
    }
    return this.preparePendingImageRepairs(frame);
  }

  private preparePendingImageRepairs(frame: HostWireFrame): string[] {
    const recoveredImagePayloadIds: string[] = [];
    // Deleting on arrival both deduplicates the result and retires the request.
    // No temporary set is needed, and later duplicate placements are harmless.
    if (this.imageResyncOutstandingIds.size > 0) {
      for (const image of frame.images ?? []) {
        if (
          image.dataBase64 !== undefined &&
          this.imageResyncOutstandingIds.delete(image.id)
        ) {
          recoveredImagePayloadIds.push(image.id);
          this.imageResyncPendingIds.delete(image.id);
        }
      }
    }
    this.resetImageResyncForEpoch(frame.epoch);
    // Only unresolved requests need the disappeared-image sweep. Most frames
    // have none, and a successful repair has already retired its request above.
    if (this.imageResyncOutstandingIds.size > 0) {
      const presentedIds = new Set<string>();
      for (const image of frame.images ?? []) {
        if (this.imageResyncOutstandingIds.has(image.id))
          presentedIds.add(image.id);
      }
      for (const id of this.imageResyncOutstandingIds) {
        if (!presentedIds.has(id)) {
          this.imageResyncOutstandingIds.delete(id);
          this.imageResyncPendingIds.delete(id);
        }
      }
    }
    if (frame.epoch !== undefined) this.lastPresentedEpoch = frame.epoch;
    return recoveredImagePayloadIds.sort();
  }

  resyncRequestDeliveryFailed(request: HostWireResyncRequest): void {
    if (request.scope === "keyframe") {
      if (this.keyframeResyncOutstanding) {
        this.keyframeResyncPending = true;
      }
      return;
    }

    for (const id of request.ids ?? []) {
      if (this.imageResyncOutstandingIds.has(id)) {
        this.imageResyncPendingIds.add(id);
      }
    }
  }

  private decodeLine(line: string): WebHostOutputRecord {
    if (line.startsWith(recordPrefix)) {
      const admission = this.jsonAdmission.check(line, line.indexOf(":") + 1);
      if (admission === "depth") return this.refuseBudget();
      if (admission !== "admitted") {
        if (line.startsWith(`${recordPrefix}surface:`))
          return this.refuseInvalidRecord(line);
        return { type: "text", text: `${line}\n` };
      }
    }
    if (line.startsWith(`${recordPrefix}clipboard:`)) {
      try {
        const record = JSON.parse(
          line.slice(`${recordPrefix}clipboard:`.length),
        );
        if (isHostWireClipboardRecord(record)) {
          return { type: "clipboard", text: record.text };
        }
      } catch {
        // Fall through to the text path below so malformed output remains visible.
      }

      return { type: "text", text: `${line}\n` };
    }

    if (line.startsWith(`${recordPrefix}runtimeIssue:`)) {
      try {
        const record = JSON.parse(
          line.slice(`${recordPrefix}runtimeIssue:`.length),
        );
        if (isHostWireRuntimeIssue(record)) {
          return { type: "runtimeIssue", issue: record };
        }
      } catch {
        // Fall through to the text path below so malformed output remains visible.
      }

      return { type: "text", text: `${line}\n` };
    }

    if (line.startsWith(`${recordPrefix}frameDiagnostic:`)) {
      try {
        const record = JSON.parse(
          line.slice(`${recordPrefix}frameDiagnostic:`.length),
        );
        if (isHostWireFrameDiagnosticRecord(record)) {
          return { type: "frameDiagnostic", diagnostic: record };
        }
      } catch {
        // Fall through to the text path below so malformed output remains visible.
      }

      return { type: "text", text: `${line}\n` };
    }

    if (!line.startsWith(`${recordPrefix}surface:`)) {
      return { type: "text", text: `${line}\n` };
    }

    try {
      const frame = JSON.parse(line.slice(`${recordPrefix}surface:`.length));
      if (declaresUnsupportedHostWireVersion(frame)) {
        return {
          type: "runtimeIssue",
          raisedByPage: true,
          issue: {
            severity: "error",
            origin: "host",
            code: "surface.unsupportedVersion",
            message: `SwiftTUI surface version ${frame.version} is not the supported ${SUPPORTED_HOST_WIRE_VERSION}`,
            description:
              "The app emitted a surface record with version " +
              `${frame.version}, but this @swifttui/web runtime understands ` +
              `version ${SUPPORTED_HOST_WIRE_VERSION} only. Use a SwiftTUI release ` +
              "and an @swifttui/web release that share a version.",
          },
        };
      }
      const paths = expandRelativeAccessibilityPaths(frame?.accessibilityTree);
      if (paths === "budgetExceeded") return this.refuseBudget();
      if (paths === "invalid") return this.refuseInvalidRecord(line);
      // Optional replies cannot invalidate otherwise usable committed state.
      if (
        frame &&
        typeof frame === "object" &&
        "accessibilityActionResponse" in frame
      ) {
        if (!isAccessibilityActionResponse(frame.accessibilityActionResponse))
          delete frame.accessibilityActionResponse;
        else
          frame.accessibilityActionResponse.requestID = normalizeWireUInt64(
            frame.accessibilityActionResponse.requestID,
          );
      }
      if (isHostWireFrame(frame)) {
        if (!fitsHostWireBudget(frame)) return this.refuseBudget();
        this.lastSurfaceFrame = frame;
        this.lastEpoch = frame.epoch;
        this.lastGen = frame.gen;
        this.keyframeResyncOutstanding = false;
        this.keyframeResyncPending = false;
        return { type: "surface", frame };
      }
      if (isHostWireDeltaFrame(frame)) {
        if (!fitsHostWireBudget(frame)) return this.refuseBudget();
        const carriesDeliveryStamps =
          frame.epoch !== undefined ||
          frame.gen !== undefined ||
          frame.baselineGen !== undefined;
        if (
          !this.lastSurfaceFrame ||
          this.lastSurfaceFrame.width !== frame.width ||
          this.lastSurfaceFrame.height !== frame.height
        ) {
          if (carriesDeliveryStamps) {
            this.requestKeyframeResync();
          }
          return { type: "surfaceDropped", reason: "noBaseline" };
        }
        if (
          this.keyframeResyncOutstanding ||
          (carriesDeliveryStamps &&
            (frame.epoch === undefined ||
              frame.gen === undefined ||
              frame.baselineGen === undefined ||
              frame.epoch !== this.lastEpoch ||
              frame.baselineGen !== this.lastGen))
        ) {
          this.requestKeyframeResync();
          return { type: "surfaceDropped", reason: "staleBaseline" };
        }
        const materialized = this.materializeDeltaFrame(frame);
        if (materialized) {
          this.lastSurfaceFrame = materialized;
          this.lastEpoch = frame.epoch;
          this.lastGen = frame.gen;
          return { type: "surface", frame: materialized };
        }
        this.requestKeyframeResync();
      }
    } catch {
      // Fall through to the text path below so malformed output remains visible.
    }

    return this.refuseInvalidRecord(line);
  }

  private refuseInvalidRecord(line: string): WebHostOutputRecord {
    this.requestKeyframeResync();
    return { type: "text", text: `${line}\n` };
  }

  private requestKeyframeResync(): void {
    if (this.keyframeResyncOutstanding) {
      return;
    }
    this.keyframeResyncOutstanding = true;
    this.keyframeResyncPending = true;
  }

  private refuseUTF8(): WebHostOutputRecord {
    this.bufferedText = "";
    this.bufferedBytes = 0;
    this.discardingLine = true;
    this.textDecoder = new TextDecoder("utf-8", { fatal: true });
    this.requestKeyframeResync();
    return { type: "text", text: "host.wire.invalidUTF8: record discarded\n" };
  }

  private refuseBudget(): WebHostOutputRecord {
    this.requestKeyframeResync();
    return { type: "surfaceDropped", reason: "budgetExceeded" };
  }

  private resetImageResyncForEpoch(epoch: number | undefined): void {
    if (epoch === undefined || epoch === this.lastPresentedEpoch) {
      return;
    }
    this.imageResyncOutstandingIds.clear();
    this.imageResyncPendingIds.clear();
  }

  private materializeDeltaFrame(
    frame: HostWireDeltaFrame,
  ): HostWireFrame | undefined {
    const baseline = this.lastSurfaceFrame;
    if (!baseline) {
      return undefined;
    }

    const styles = this.materializeDeltaStyles(frame, baseline);
    if (!styles) {
      return undefined;
    }

    const rows = baseline.rows.slice();
    for (const [row, cells] of frame.deltaRows) {
      if (!Number.isSafeInteger(row) || row < 0 || row >= frame.height) {
        return undefined;
      }
      rows[row] = cells;
    }

    return {
      version: baseline.version,
      epoch: frame.epoch,
      gen: frame.gen,
      sequence: frame.sequence,
      geometryRevision: frame.geometryRevision,
      viewportRevision: frame.viewportRevision,
      width: frame.width,
      height: frame.height,
      styles,
      rows,
      images: frame.images,
      damage: frame.damage,
      editingInputV2: frame.editingInputV2,
      accessibilityTree: frame.accessibilityTree,
      accessibilityActionResponse: frame.accessibilityActionResponse,
      accessibilityFocusRequest: frame.accessibilityFocusRequest,
      accessibilityAnnouncements: frame.accessibilityAnnouncements,
      scrollRegions: frame.scrollRegions,
      dragRegions: frame.dragRegions,
      links: frame.links,
      linkTargets: frame.linkTargets,
      focusIndicator: frame.focusIndicator,
      preferredGridWidth: frame.preferredGridWidth,
      preferredGridHeight: frame.preferredGridHeight,
    };
  }

  /**
   * The delta's style table: either the record's own complete table, or the
   * negotiated append spliced onto the baseline's.
   *
   * A `stylesBase` that does not name the end of the retained table is a
   * structural break, not a recoverable one — splicing at the wrong offset
   * silently repaints cells in the wrong style, which is worse than refusing
   * the record and asking for a keyframe.
   */
  private materializeDeltaStyles(
    frame: HostWireDeltaFrame,
    baseline: HostWireFrame,
  ): Array<HostWireStyle | null> | undefined {
    if (frame.stylesBase === undefined) {
      return frame.styles;
    }
    if (frame.stylesBase !== baseline.styles.length) {
      return undefined;
    }
    return baseline.styles.concat(frame.styles);
  }
}

function boundedImageResyncIds(
  sortedIds: string[],
  maximumEncodedBytes: number | undefined,
): {
  ids: string[];
  rejectedIds: string[];
} {
  if (
    maximumEncodedBytes === undefined ||
    !Number.isFinite(maximumEncodedBytes)
  ) {
    return { ids: sortedIds, rejectedIds: [] };
  }

  const emptyRequestBytes = encodeResyncControlMessage({
    scope: "images",
    ids: [],
  }).byteLength;
  const normalizedMaximum = Math.max(0, Math.floor(maximumEncodedBytes));
  const ids: string[] = [];
  const rejectedIds: string[] = [];
  let encodedBytes = emptyRequestBytes;
  for (const id of sortedIds) {
    const separatorBytes = ids.length === 0 ? 0 : 1;
    const idBytes = textEncoder.encode(JSON.stringify(id)).byteLength;
    if (encodedBytes + separatorBytes + idBytes > normalizedMaximum) {
      if (ids.length === 0) {
        rejectedIds.push(id);
        continue;
      }
      break;
    }
    ids.push(id);
    encodedBytes += separatorBytes + idBytes;
    if (encodedBytes >= normalizedMaximum) {
      break;
    }
  }
  return { ids, rejectedIds };
}

function declaresUnsupportedHostWireVersion(
  value: unknown,
): value is { version: number } {
  if (!value || typeof value !== "object") {
    return false;
  }
  const version = (value as { version?: unknown }).version;
  return (
    typeof version === "number" &&
    Number.isSafeInteger(version) &&
    version !== SUPPORTED_HOST_WIRE_VERSION
  );
}

function isHostWireClipboardRecord(value: unknown): value is { text: string } {
  return (
    !!value &&
    typeof value === "object" &&
    typeof (value as { text?: unknown }).text === "string"
  );
}

function isHostWireRuntimeIssue(value: unknown): value is HostWireRuntimeIssue {
  if (!value || typeof value !== "object") {
    return false;
  }
  const record = value as Partial<HostWireRuntimeIssue>;
  return (
    (record.severity === "warning" || record.severity === "error") &&
    typeof record.code === "string" &&
    typeof record.message === "string" &&
    typeof record.description === "string" &&
    (record.origin === undefined || typeof record.origin === "string") &&
    (record.identity === undefined || typeof record.identity === "string") &&
    (record.viewType === undefined || typeof record.viewType === "string")
  );
}

function isHostWireFrameDiagnosticRecord(
  value: unknown,
): value is HostWireFrameDiagnosticRecord {
  if (!value || typeof value !== "object") {
    return false;
  }
  const record = value as Partial<HostWireFrameDiagnosticRecord>;
  return (
    record.format === "swift-tui-frame-diagnostics-v1" &&
    Array.isArray(record.header) &&
    record.header.every((field) => typeof field === "string") &&
    Array.isArray(record.fields) &&
    record.fields.every((field) => typeof field === "string")
  );
}

export function encodeResizeControlMessage(
  columns: number,
  rows: number,
  cellWidth?: number,
  cellHeight?: number,
): Uint8Array {
  const normalizedColumns = Math.max(1, Math.round(columns));
  const normalizedRows = Math.max(1, Math.round(rows));
  if (cellWidth && cellHeight) {
    return textEncoder.encode(
      `${recordPrefix}resize:${normalizedColumns}:${normalizedRows}:${Math.max(1, Math.round(cellWidth))}:${Math.max(1, Math.round(cellHeight))}\n`,
    );
  }

  return textEncoder.encode(
    `${recordPrefix}resize:${normalizedColumns}:${normalizedRows}\n`,
  );
}

export function encodeRenderStyleControlMessage(
  style: WebHostTerminalStyle,
): Uint8Array {
  const encoded = encodeWebHostTerminalRenderStyleBase64(style);
  return textEncoder.encode(`${recordPrefix}style:${encoded}\n`);
}

export function encodeCapabilitiesControlMessage(): Uint8Array {
  // The client's wire-capability declaration, sent once after the socket
  // opens. The declaration is truthful today: this decoder materializes
  // delta frames (`materializeDeltaFrame`). Byte shape and key order are
  // pinned by the cross-repo fixture Fixtures/Transport/web-caps-record.txt
  // — swift-tui's input parser consumes the identical bytes, and the
  // coordination root's transport_fixture_sync gate keeps the copies in
  // lockstep. Servers that predate the record drop it silently, so the
  // session degrades to today's full-frame defaults.
  //
  // Capabilities are named feature bits. The retired `maxWebSurfaceVersion`
  // key declared a decoder version ceiling, which was only ever read as
  // "accepts delta or not" and duplicated — more weakly — the version check
  // this decoder already performs on every record (SUPPORTED_HOST_WIRE_VERSION).
  // Servers still expecting it skip unknown keys, so dropping it is safe in
  // both directions.
  //
  // `styleAppend` is declared here because `materializeDeltaStyles` splices a
  // delta's `styles` onto the retained table when `stylesBase` is present.
  // Declaring it is truthful by construction: this decoder and this record are
  // the same release. Measured at Stage SV, the full retransmit it replaces was
  // 69.7% of late-record bytes in a style-churning epoch.
  // `relativeAccessibilityPaths` lets both frame forms refer to an earlier
  // parent in their own tree. The decoder expands them before validation.
  return textEncoder.encode(
    `${recordPrefix}caps:{"acceptsDeltaFrames":true,"styleAppend":true,"geometryRevisions":true,"sharedViewport":true,"relativeAccessibilityPaths":true,"editingInputV2":true,"editingConvention":"${browserEditingConvention()}"}\n`,
  );
}

/**
 * The page's pointer-paradigm declaration.
 *
 * `panning=1` tells the app that this client scrolls by dragging content
 * directly, which is how touch devices and coarse-pointer browsers behave and
 * is not how a desktop mouse behaves. The app uses it to decide whether a drag
 * on a scroll view's background pans it, and whether a drag that starts on a
 * control may be taken over by an enclosing scroll view.
 *
 * Payload is `key=value` tokens rather than positional fields so a later
 * pointer fact can join the record without changing its arity; the Swift
 * parser skips keys it does not know. Unlike `caps:`, this record is not a
 * once-per-connection epoch marker — the device can change (a tablet docked to
 * a mouse), so it may be sent again at any time. Servers that predate the
 * record drop it and keep the desktop paradigm.
 */
export function encodePointerCapabilitiesControlMessage(
  supportsScrollPanning: boolean,
): Uint8Array {
  return textEncoder.encode(
    `${recordPrefix}pointer:panning=${supportsScrollPanning ? 1 : 0}\n`,
  );
}

export function encodeResyncControlMessage(
  request: HostWireResyncRequest,
): Uint8Array {
  const payload =
    request.scope === "keyframe"
      ? { scope: "keyframe" }
      : {
          scope: "images",
          ...(request.ids === undefined ? {} : { ids: request.ids }),
        };
  return textEncoder.encode(
    `${recordPrefix}resync:${JSON.stringify(payload)}\n`,
  );
}

export function encodeKeyInputMessage(input: WebHostKeyInput): Uint8Array {
  const modifiers = input.modifiers ?? 0;
  if (!Number.isInteger(modifiers) || modifiers < 0 || modifiers > 7)
    throw new RangeError("Legacy key modifiers must fit in three bits");
  if (input.key === "character") {
    return textEncoder.encode(
      `${recordPrefix}key:character:${encodeURIComponent(input.character ?? "")}:${modifiers}\n`,
    );
  }
  return textEncoder.encode(`${recordPrefix}key:${input.key}:${modifiers}\n`);
}

export function encodePasteInputMessage(text: string): Uint8Array {
  return textEncoder.encode(
    `${recordPrefix}paste:${encodeURIComponent(text)}\n`,
  );
}

export function encodeMouseInputMessage(
  input: WebHostMouseInput,
  geometryRevision?: number,
  viewportRevision?: number,
): Uint8Array {
  if (
    viewportRevision !== undefined &&
    (!isGeometryRevision(viewportRevision) ||
      geometryRevision === undefined ||
      !isGeometryRevision(geometryRevision, true))
  )
    throw new RangeError("Invalid shared viewport pointer revision");
  if (
    viewportRevision === undefined &&
    geometryRevision !== undefined &&
    !isGeometryRevision(geometryRevision)
  )
    throw new RangeError("Invalid pointer geometry revision");
  const { pointer, modifiers = 0 } = input;
  if (
    !Number.isInteger(modifiers) ||
    modifiers < 0 ||
    modifiers > (pointer ? 63 : 7)
  )
    throw new RangeError("Invalid mouse modifiers");
  if (
    pointer &&
    (!Number.isInteger(pointer.id) ||
      pointer.id < 0 ||
      pointer.id > 2147483647 ||
      !Number.isInteger(pointer.count) ||
      pointer.count < 0 ||
      pointer.count > 255)
  )
    throw new RangeError("Invalid pointer identity or click count");
  return textEncoder.encode(
    recordPrefix +
      [
        ...(pointer
          ? [
              "mouse2",
              geometryRevision ?? 0,
              viewportRevision ?? 0,
              pointer.id,
              pointer.count,
              pointer.touch ? 1 : 0,
            ]
          : viewportRevision !== undefined
            ? ["mouseViewport", geometryRevision, viewportRevision]
            : geometryRevision === undefined
              ? ["mouse"]
              : ["mouseGeometry", geometryRevision]),
        input.kind,
        formatCellCoordinate(input.x),
        formatCellCoordinate(input.y),
        input.button ?? "none",
        Math.round(input.deltaX ?? 0),
        Math.round(input.deltaY ?? 0),
        modifiers,
      ].join(":") +
      "\n",
  );
}

function formatCellCoordinate(value: number): string {
  return Number.isFinite(value) ? String(value) : "0";
}

function isHostWireLineStyle(value: unknown): value is HostWireLineStyle {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const line = value as Partial<HostWireLineStyle>;
  return (
    typeof line.pattern === "string" &&
    (line.color === undefined || typeof line.color === "string")
  );
}

function isHostWireStyle(value: unknown): value is HostWireStyle | null {
  if (value === null) return true;
  if (typeof value !== "object" || Array.isArray(value)) return false;
  const style = value as HostWireStyle;
  return (
    (style.fg === undefined || typeof style.fg === "string") &&
    (style.bg === undefined || typeof style.bg === "string") &&
    isOptionalFiniteNumber(style.em) &&
    isOptionalFiniteNumber(style.opacity) &&
    (style.underline === undefined || isHostWireLineStyle(style.underline)) &&
    (style.strikethrough === undefined ||
      isHostWireLineStyle(style.strikethrough))
  );
}

function isHostWireFrame(value: unknown): value is HostWireFrame {
  if (!value || typeof value !== "object") {
    return false;
  }
  const frame = value as Partial<HostWireFrame> & { encoding?: unknown };
  return (
    frame.version === SUPPORTED_HOST_WIRE_VERSION &&
    frame.encoding === undefined &&
    (frame.epoch === undefined) === (frame.gen === undefined) &&
    (frame.sequence === undefined ||
      (Number.isSafeInteger(frame.sequence) && frame.sequence >= 0)) &&
    isSurfaceGridDimension(frame.width) &&
    isSurfaceGridDimension(frame.height) &&
    Array.isArray(frame.styles) &&
    frame.styles.every(isHostWireStyle) &&
    Array.isArray(frame.rows) &&
    frame.rows.every(isHostWireRow) &&
    (frame.images === undefined || isHostWireImages(frame.images)) &&
    (frame.damage === undefined || isHostWireDamage(frame.damage)) &&
    (frame.accessibilityActionResponse === undefined ||
      isAccessibilityActionResponse(frame.accessibilityActionResponse)) &&
    (frame.accessibilityTree === undefined ||
      isHostWireAccessibilityNodes(frame.accessibilityTree)) &&
    (frame.accessibilityAnnouncements === undefined ||
      isHostWireAccessibilityAnnouncements(frame.accessibilityAnnouncements)) &&
    (frame.scrollRegions === undefined ||
      isHostWireScrollRegions(frame.scrollRegions)) &&
    hasValidAdditiveFrameFields(frame)
  );
}

function isHostWireDeltaFrame(value: unknown): value is HostWireDeltaFrame {
  if (!value || typeof value !== "object") {
    return false;
  }
  const frame = value as Partial<HostWireDeltaFrame>;
  return (
    frame.version === SUPPORTED_HOST_WIRE_VERSION &&
    frame.encoding === "delta" &&
    (frame.sequence === undefined ||
      (Number.isSafeInteger(frame.sequence) && frame.sequence >= 0)) &&
    isSurfaceGridDimension(frame.width) &&
    isSurfaceGridDimension(frame.height) &&
    Array.isArray(frame.styles) &&
    frame.styles.every(isHostWireStyle) &&
    Array.isArray(frame.deltaRows) &&
    frame.deltaRows.every(isHostWireDeltaRow) &&
    isOptionalSafeInteger(frame.baselineGen) &&
    isOptionalSafeInteger(frame.stylesBase) &&
    (frame.images === undefined || isHostWireImages(frame.images)) &&
    (frame.damage === undefined || isHostWireDamage(frame.damage)) &&
    (frame.accessibilityActionResponse === undefined ||
      isAccessibilityActionResponse(frame.accessibilityActionResponse)) &&
    (frame.accessibilityTree === undefined ||
      isHostWireAccessibilityNodes(frame.accessibilityTree)) &&
    (frame.accessibilityAnnouncements === undefined ||
      isHostWireAccessibilityAnnouncements(frame.accessibilityAnnouncements)) &&
    (frame.scrollRegions === undefined ||
      isHostWireScrollRegions(frame.scrollRegions)) &&
    hasValidAdditiveFrameFields(frame)
  );
}

function isSurfaceGridDimension(value: unknown): value is number {
  // Structural validation precedes the shared practical allocation budget.
  return (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= 0 &&
    value <= 2_147_483_647
  );
}

/**
 * The F19 additive fields shared by the full and delta record shapes. Absent
 * means "feature not present" — servers older than the field omit it.
 */
function hasValidAdditiveFrameFields(
  frame: Partial<HostWireFrame> | Partial<HostWireDeltaFrame>,
): boolean {
  return (
    (frame.editingInputV2 === undefined ||
      isBrowserEditingFrame(frame.editingInputV2)) &&
    (frame.accessibilityFocusRequest === undefined ||
      isAccessibilityFocusRequest(frame.accessibilityFocusRequest)) &&
    isOptionalSafeInteger(frame.epoch) &&
    isOptionalSafeInteger(frame.gen) &&
    (frame.geometryRevision === undefined ||
      isGeometryRevision(frame.geometryRevision, true)) &&
    (frame.viewportRevision === undefined ||
      (isGeometryRevision(frame.viewportRevision) &&
        frame.geometryRevision !== undefined)) &&
    (frame.dragRegions === undefined ||
      (Array.isArray(frame.dragRegions) &&
        frame.dragRegions.length <= HOST_WIRE_MAX_METADATA_ENTRIES &&
        frame.dragRegions.every(
          (rect) =>
            isHostWireRect(rect) &&
            rect.every(Number.isSafeInteger) &&
            rect[0] >= 0 &&
            rect[1] >= 0 &&
            rect[2] > 0 &&
            rect[3] > 0 &&
            rect[0] + rect[2] <= (frame.width ?? 0) &&
            rect[1] + rect[3] <= (frame.height ?? 0),
        ))) &&
    (frame.links === undefined || isHostWireLinks(frame.links)) &&
    (frame.linkTargets === undefined ||
      isHostWireLinkTargets(frame.linkTargets)) &&
    (frame.focusIndicator === undefined ||
      isHostWireFocusIndicator(frame.focusIndicator)) &&
    (frame.preferredGridWidth === undefined ||
      (Number.isSafeInteger(frame.preferredGridWidth) &&
        frame.preferredGridWidth >= 0)) &&
    (frame.preferredGridHeight === undefined ||
      (Number.isSafeInteger(frame.preferredGridHeight) &&
        frame.preferredGridHeight >= 0))
  );
}

function isAccessibilityFocusRequest(
  value: unknown,
): value is HostWireAccessibilityFocusRequest {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const request = value as Partial<HostWireAccessibilityFocusRequest>;
  return (
    typeof request.generation === "string" &&
    normalizeWireUInt64(request.generation) === request.generation &&
    (request.target === undefined || typeof request.target === "string")
  );
}

function isOptionalSafeInteger(value: unknown): boolean {
  return value === undefined || Number.isSafeInteger(value);
}

function isHostWireLinks(value: unknown): value is HostWireLinkRow[] {
  return Array.isArray(value) && value.every(isHostWireLinkRow);
}

function isHostWireLinkRow(value: unknown): value is HostWireLinkRow {
  return (
    Array.isArray(value) &&
    value.length === LINK_ROW_ARITY &&
    Number.isSafeInteger(value[0]) &&
    value[0] >= 0 &&
    Array.isArray(value[1]) &&
    value[1].every(isHostWireLinkRun)
  );
}

function isHostWireLinkRun(value: unknown): value is HostWireLinkRun {
  if (!Array.isArray(value) || value.length !== LINK_RUN_ARITY) {
    return false;
  }
  const [x, span, targetIndex] = value as number[];
  return (
    Number.isSafeInteger(x) &&
    x >= 0 &&
    Number.isSafeInteger(span) &&
    span >= 1 &&
    Number.isSafeInteger(targetIndex) &&
    targetIndex >= 0
  );
}

function isHostWireLinkTargets(value: unknown): value is string[] {
  return (
    Array.isArray(value) && value.every((entry) => typeof entry === "string")
  );
}

function isHostWireFocusIndicator(
  value: unknown,
): value is HostWireFocusIndicator {
  if (!value || typeof value !== "object") {
    return false;
  }
  const indicator = value as Partial<HostWireFocusIndicator>;
  return (
    (indicator.focusedIdentity === undefined ||
      typeof indicator.focusedIdentity === "string") &&
    typeof indicator.semantics === "string" &&
    typeof indicator.prefersTextInput === "boolean" &&
    typeof indicator.hasFocusedRegion === "boolean"
  );
}

function isHostWireDeltaRow(value: unknown): value is HostWireDeltaRow {
  return (
    Array.isArray(value) &&
    value.length === DELTA_ROW_ARITY &&
    Number.isSafeInteger(value[0]) &&
    value[0] >= 0 &&
    isHostWireRow(value[1])
  );
}

function isHostWireRow(value: unknown): value is HostWireCell[] {
  return Array.isArray(value) && value.every(isHostWireCell);
}

function isHostWireCell(value: unknown): value is HostWireCell {
  return (
    Array.isArray(value) &&
    value.length === CELL_ARITY &&
    Number.isSafeInteger(value[0]) &&
    value[0] >= 0 &&
    typeof value[1] === "string" &&
    Number.isSafeInteger(value[2]) &&
    value[2] >= 1 &&
    Number.isSafeInteger(value[3]) &&
    value[3] >= 0
  );
}

/**
 * Only the parsed record sees [parentIndex, "/suffix"]. Validate and charge
 * the entire tree before concatenating anything. Parent indices point back
 * within this record, so the two passes need neither recursion nor a baseline.
 */
function expandRelativeAccessibilityPaths(
  tree: unknown,
): "admitted" | "invalid" | "budgetExceeded" {
  if (!Array.isArray(tree)) return "admitted";
  if (tree.length > HOST_WIRE_MAX_METADATA_ENTRIES) return "budgetExceeded";
  if (!tree.some((node) => Array.isArray(node?.id))) return "admitted";

  const idBytes: number[] = [];
  let remaining = HOST_WIRE_MAX_RECORD_BYTES;
  for (const node of tree) {
    const id = node?.id;
    let length: number;
    if (typeof id === "string") {
      if (node.parentId !== undefined) {
        if (typeof node.parentId !== "string") return "invalid";
        remaining -= utf8ByteLength(node.parentId, remaining);
      }
      length = utf8ByteLength(id, remaining);
    } else {
      if (
        !Array.isArray(id) ||
        id.length !== RELATIVE_ACCESSIBILITY_PATH_ARITY ||
        node.parentId !== undefined
      )
        return "invalid";
      const [parentIndex, suffix] = id;
      if (
        !Number.isSafeInteger(parentIndex) ||
        parentIndex < 0 ||
        parentIndex >= idBytes.length ||
        typeof suffix !== "string" ||
        !suffix.startsWith("/")
      )
        return "invalid";
      // The parent occurs twice, once as parentId and once in the expanded id.
      const parentBytes = idBytes[parentIndex]!;
      remaining -= parentBytes;
      length = parentBytes + utf8ByteLength(suffix, remaining);
    }
    remaining -= length;
    if (remaining < 0) return "budgetExceeded";
    idBytes.push(length);
  }
  for (const node of tree) {
    if (!Array.isArray(node.id)) continue;
    const [parentIndex, suffix] = node.id;
    node.parentId = tree[parentIndex].id;
    node.id = node.parentId + suffix;
  }
  return "admitted";
}

function isHostWireAccessibilityNodes(
  value: unknown,
): value is HostWireAccessibilityNode[] {
  return (
    Array.isArray(value) &&
    value.every(isHostWireAccessibilityNode) &&
    !hasCyclicAccessibilityParents(value)
  );
}

function isHostWireAccessibilityNode(
  value: unknown,
): value is HostWireAccessibilityNode {
  if (!value || typeof value !== "object") {
    return false;
  }
  const node = value as Partial<HostWireAccessibilityNode>;
  return (
    (node.opensLink === undefined || typeof node.opensLink === "boolean") &&
    (node.customActions === undefined ||
      (Array.isArray(node.customActions) &&
        node.customActions.length <= 65536 &&
        node.customActions.every(
          (name) => typeof name === "string" && name.trim().length > 0,
        ) &&
        new Set(node.customActions).size === node.customActions.length)) &&
    (node.selection === undefined ||
      isAccessibilitySelection(node.selection)) &&
    (node.textSelection === undefined ||
      (Array.isArray(node.textSelection) &&
        node.textSelection.length === 2 &&
        node.textSelection.every(
          (offset) => Number.isSafeInteger(offset) && offset >= 0,
        ))) &&
    (node.properties === undefined ||
      isAccessibilityProperties(node.properties)) &&
    typeof node.id === "string" &&
    (node.parentId === undefined || typeof node.parentId === "string") &&
    isHostWireRect(node.rect) &&
    typeof node.role === "string" &&
    (node.label === undefined || typeof node.label === "string") &&
    (node.hint === undefined || typeof node.hint === "string") &&
    (node.hidden === undefined || typeof node.hidden === "boolean") &&
    (node.liveRegion === undefined || typeof node.liveRegion === "string") &&
    (node.cursorAnchor === undefined ||
      isHostWireAccessibilityPoint(node.cursorAnchor)) &&
    (node.isFocused === undefined || typeof node.isFocused === "boolean") &&
    (node.isAccessibilityFocused === undefined ||
      typeof node.isAccessibilityFocused === "boolean") &&
    (node.navigationCategories === undefined ||
      (Array.isArray(node.navigationCategories) &&
        node.navigationCategories.length <= 65536 &&
        node.navigationCategories.every(
          (name) => typeof name === "string" && name.trim().length > 0,
        ) &&
        new Set(node.navigationCategories).size ===
          node.navigationCategories.length)) &&
    (node.actionTarget === undefined ||
      typeof node.actionTarget === "string") &&
    (node.actions === undefined ||
      (Array.isArray(node.actions) &&
        node.actions.every((action) => typeof action === "string"))) &&
    (node.isEnabled === undefined || typeof node.isEnabled === "boolean") &&
    (node.value === undefined || isAccessibilityValue(node.value)) &&
    isOptionalFiniteNumber(node.valueMin) &&
    isOptionalFiniteNumber(node.valueMax) &&
    isOptionalFiniteNumber(node.valueStep)
  );
}

function isOptionalFiniteNumber(value: unknown): boolean {
  return (
    value === undefined || (typeof value === "number" && Number.isFinite(value))
  );
}

function isAccessibilitySelection(
  value: unknown,
): value is HostWireAccessibilitySelection {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const selection = value as HostWireAccessibilitySelection;
  if (
    !["menu", "list", "radioGroup", "segmented"].includes(selection.pattern) ||
    !Array.isArray(selection.options) ||
    selection.options.length > 65536
  )
    return false;
  const ids = new Set<string>();
  return selection.options.every((option) => {
    if (
      !option ||
      typeof option !== "object" ||
      typeof option.id !== "string" ||
      option.id === "" ||
      ids.has(option.id) ||
      typeof option.label !== "string" ||
      typeof option.isEnabled !== "boolean" ||
      (option.rect !== undefined &&
        (!isHostWireRect(option.rect) ||
          !option.rect.every(Number.isFinite) ||
          option.rect[2] <= 0 ||
          option.rect[3] <= 0))
    )
      return false;
    ids.add(option.id);
    return true;
  });
}

function isAccessibilityProperties(
  value: unknown,
): value is HostWireAccessibilityProperties {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const properties = value as HostWireAccessibilityProperties;
  return (
    (properties.selected === undefined ||
      typeof properties.selected === "boolean") &&
    (properties.expanded === undefined ||
      typeof properties.expanded === "boolean") &&
    (properties.popup === undefined ||
      ["menu", "listbox", "tree", "grid", "dialog"].includes(
        properties.popup,
      )) &&
    (properties.modal === undefined || typeof properties.modal === "boolean") &&
    (properties.required === undefined ||
      typeof properties.required === "boolean") &&
    (properties.invalid === undefined ||
      typeof properties.invalid === "boolean") &&
    (properties.busy === undefined || typeof properties.busy === "boolean") &&
    (properties.readOnly === undefined ||
      typeof properties.readOnly === "boolean") &&
    (properties.description === undefined ||
      typeof properties.description === "string") &&
    (properties.valueDescription === undefined ||
      typeof properties.valueDescription === "string") &&
    (properties.language === undefined ||
      typeof properties.language === "string") &&
    (properties.headingLevel === undefined ||
      (Number.isSafeInteger(properties.headingLevel) &&
        properties.headingLevel > 0)) &&
    (properties.level === undefined ||
      (Number.isSafeInteger(properties.level) && properties.level > 0)) &&
    (properties.positionInSet === undefined ||
      (Number.isSafeInteger(properties.positionInSet) &&
        properties.positionInSet > 0)) &&
    (properties.setSize === undefined ||
      (Number.isSafeInteger(properties.setSize) &&
        (properties.setSize === -1 || properties.setSize >= 0))) &&
    (properties.rowIndex === undefined ||
      (Number.isSafeInteger(properties.rowIndex) && properties.rowIndex > 0)) &&
    (properties.columnIndex === undefined ||
      (Number.isSafeInteger(properties.columnIndex) &&
        properties.columnIndex > 0)) &&
    (properties.rowCount === undefined ||
      (Number.isSafeInteger(properties.rowCount) &&
        (properties.rowCount === -1 || properties.rowCount >= 0))) &&
    (properties.columnCount === undefined ||
      (Number.isSafeInteger(properties.columnCount) &&
        (properties.columnCount === -1 || properties.columnCount >= 0))) &&
    (properties.rowSpan === undefined ||
      (Number.isSafeInteger(properties.rowSpan) && properties.rowSpan > 0)) &&
    (properties.columnSpan === undefined ||
      (Number.isSafeInteger(properties.columnSpan) &&
        properties.columnSpan > 0)) &&
    (properties.textKind === undefined ||
      ["plain", "paragraph", "code", "quotation"].includes(
        properties.textKind,
      )) &&
    (properties.sort === undefined ||
      ["none", "ascending", "descending", "other"].includes(properties.sort)) &&
    (properties.labelledBy === undefined ||
      (Array.isArray(properties.labelledBy) &&
        properties.labelledBy.every((id) => typeof id === "string"))) &&
    (properties.describedBy === undefined ||
      (Array.isArray(properties.describedBy) &&
        properties.describedBy.every((id) => typeof id === "string"))) &&
    (properties.errorMessage === undefined ||
      (Array.isArray(properties.errorMessage) &&
        properties.errorMessage.every((id) => typeof id === "string"))) &&
    (properties.controls === undefined ||
      (Array.isArray(properties.controls) &&
        properties.controls.every((id) => typeof id === "string"))) &&
    (properties.owns === undefined ||
      (Array.isArray(properties.owns) &&
        properties.owns.every((id) => typeof id === "string"))) &&
    (properties.flowTo === undefined ||
      (Array.isArray(properties.flowTo) &&
        properties.flowTo.every((id) => typeof id === "string"))) &&
    (properties.activeDescendant === undefined ||
      typeof properties.activeDescendant === "string")
  );
}

function isAccessibilityActionResponse(
  value: unknown,
): value is HostWireAccessibilityActionResponse {
  if (!value || typeof value !== "object") return false;
  const response = value as Partial<HostWireAccessibilityActionResponse>;
  return (
    typeof response.requestID === "string" &&
    normalizeWireUInt64(response.requestID) !== undefined &&
    typeof response.target === "string" &&
    response.target.length > 0 &&
    typeof response.result === "string" &&
    (RESULT_TOKENS as readonly string[]).includes(response.result)
  );
}

function isAccessibilityValue(
  value: unknown,
): value is HostWireAccessibilityValue {
  if (!value || typeof value !== "object") return false;
  const candidate = value as { type?: unknown; value?: unknown };
  switch (candidate.type) {
    case "text":
      return typeof candidate.value === "string";
    case "boolean":
      return typeof candidate.value === "boolean";
    case "number":
      return (
        typeof candidate.value === "number" && Number.isFinite(candidate.value)
      );
    default:
      return false;
  }
}

function isHostWireAccessibilityPoint(
  value: unknown,
): value is HostWireAccessibilityPoint {
  return (
    Array.isArray(value) &&
    value.length === POINT_ARITY &&
    value.every((entry) => typeof entry === "number")
  );
}

function isHostWireAccessibilityAnnouncements(
  value: unknown,
): value is HostWireAccessibilityAnnouncement[] {
  return (
    Array.isArray(value) && value.every(isHostWireAccessibilityAnnouncement)
  );
}

function isHostWireAccessibilityAnnouncement(
  value: unknown,
): value is HostWireAccessibilityAnnouncement {
  if (!value || typeof value !== "object") {
    return false;
  }
  const announcement = value as Partial<HostWireAccessibilityAnnouncement>;
  return (
    typeof announcement.message === "string" &&
    typeof announcement.politeness === "string"
  );
}

function isHostWireImages(value: unknown): value is HostWireImage[] {
  return Array.isArray(value) && value.every(isHostWireImage);
}

function isHostWireImage(value: unknown): value is HostWireImage {
  if (!value || typeof value !== "object") {
    return false;
  }
  const image = value as Partial<HostWireImage>;
  return (
    typeof image.id === "string" &&
    isHostWireImageFormat(image.format) &&
    isHostWireRect(image.bounds) &&
    isHostWireRect(image.visibleBounds) &&
    isHostWireScalingMode(image.scalingMode) &&
    (image.opacity === undefined ||
      (typeof image.opacity === "number" && Number.isFinite(image.opacity))) &&
    (image.pixelSize === undefined || isHostWireSize(image.pixelSize)) &&
    (image.dataBase64 === undefined || typeof image.dataBase64 === "string")
  );
}

function isHostWireDamage(value: unknown): value is HostWireDamage {
  if (!value || typeof value !== "object") {
    return false;
  }
  const damage = value as Partial<HostWireDamage>;
  return (
    Array.isArray(damage.textRows) &&
    damage.textRows.every(isHostWireDamageTextRow) &&
    typeof damage.requiresFullTextRepaint === "boolean" &&
    typeof damage.requiresFullGraphicsReplay === "boolean"
  );
}

function isHostWireDamageTextRow(
  value: unknown,
): value is HostWireDamageTextRow {
  return (
    Array.isArray(value) &&
    value.length === TEXT_ROW_ARITY &&
    typeof value[0] === "number" &&
    Array.isArray(value[1]) &&
    value[1].every(isHostWireDamageRange)
  );
}

function isHostWireDamageRange(value: unknown): value is HostWireDamageRange {
  return (
    Array.isArray(value) &&
    value.length === TEXT_RANGE_ARITY &&
    typeof value[0] === "number" &&
    typeof value[1] === "number"
  );
}

function isHostWireImageFormat(value: unknown): value is HostWireImageFormat {
  return typeof value === "string";
}

function isHostWireScrollRegions(
  value: unknown,
): value is HostWireScrollRegion[] {
  return Array.isArray(value) && value.every(isHostWireScrollRegion);
}

function isHostWireScrollRegion(value: unknown): value is HostWireScrollRegion {
  if (!value || typeof value !== "object") {
    return false;
  }
  const region = value as Partial<HostWireScrollRegion>;
  return (
    typeof region.id === "string" &&
    isHostWireRect(region.rect) &&
    isHostWireSize(region.offset) &&
    isHostWireSize(region.content)
  );
}

function isHostWireRect(value: unknown): value is HostWireRect {
  return (
    Array.isArray(value) &&
    value.length === RECT_ARITY &&
    value.every((entry) => typeof entry === "number")
  );
}

function isHostWireSize(value: unknown): value is HostWireSize {
  return (
    Array.isArray(value) &&
    value.length === SIZE_ARITY &&
    value.every((entry) => typeof entry === "number")
  );
}

function isHostWireScalingMode(
  value: unknown,
): value is HostWireImage["scalingMode"] {
  return typeof value === "string";
}
