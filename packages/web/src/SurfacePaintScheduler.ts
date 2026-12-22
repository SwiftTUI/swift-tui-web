import type {
  HostWireAccessibilityAnnouncement,
  HostWireDamage,
  HostWireDamageRange,
  HostWireDamageTextRow,
  HostWireFrame,
  HostWireImage,
} from "./HostWireTransport.ts";

/**
 * The animation-frame pair the scene runtime paints through. The runtime
 * resolves the global `requestAnimationFrame`/`cancelAnimationFrame` by
 * default; tests inject a manually ticked pair, and a host without animation
 * frames (a non-browser test runner, server-side rendering) paints
 * synchronously on every presented frame instead.
 */
export interface WebHostAnimationFrameScheduler {
  requestAnimationFrame(callback: (time: number) => void): number;
  cancelAnimationFrame(handle: number): void;
}

/**
 * How the runtime schedules visual paints: an animation-frame pair, or
 * `"synchronous"` to paint every presented frame immediately (the behavior
 * before paint batching, kept for hosts that must observe each frame).
 */
export type WebHostPaintScheduling =
  | WebHostAnimationFrameScheduler
  | "synchronous";

/**
 * The global animation-frame pair, or `undefined` where the host has none.
 * Bound explicitly because both functions throw when detached from their
 * `window` receiver.
 */
export function defaultAnimationFrameScheduler():
  | WebHostAnimationFrameScheduler
  | undefined {
  const request = globalThis.requestAnimationFrame;
  const cancel = globalThis.cancelAnimationFrame;
  if (typeof request !== "function" || typeof cancel !== "function") {
    return undefined;
  }
  return {
    requestAnimationFrame: (callback) => request.call(globalThis, callback),
    cancelAnimationFrame: (handle) => cancel.call(globalThis, handle),
  };
}

/** One visual paint standing in for every frame presented since the last one. */
export interface SurfacePaintRequest {
  /**
   * The newest presented frame, with image payloads that only coalesced
   * (never painted) frames carried spliced into images that repeat the id
   * without bytes. `undefined` before the first frame clears the surface.
   */
  frame: HostWireFrame | undefined;
  /** Damage relative to the last painted frame; `undefined` repaints fully. */
  damage: HostWireDamage | undefined;
  /** Payload ids answering an outstanding recovery request in any coalesced frame. */
  recoveredImagePayloadIds: readonly string[];
  /** Imperative announcements from every coalesced frame, in transport order. */
  accessibilityAnnouncements: readonly HostWireAccessibilityAnnouncement[];
  /** Presented frames this paint replaces beyond the newest one. */
  coalescedFrameCount: number;
}

/** Paint-scheduler counters, for journeys and diagnostics. */
export interface WebHostPaintStatistics {
  /** Frames handed to `present`. */
  presentedFrames: number;
  /** Paints delivered to the painter, including repaint-only paints. */
  paints: number;
  /** Presented frames that never reached the painter individually. */
  coalescedFrames: number;
  /** Whether a paint is scheduled but not yet delivered. */
  pending: boolean;
  carriedImagePayloadBytes: number;
  queuedAnnouncements: number;
  queuedAnnouncementBytes: number;
  resourceLimitExceeded: boolean;
}

interface PendingPaint {
  frame: HostWireFrame | undefined;
  damage: HostWireDamage | undefined;
  /** `dataBase64` by image id from frames this paint superseded. */
  carriedImagePayloads: Map<string, string>;
  recoveredImagePayloadIds: Set<string>;
  accessibilityAnnouncements: HostWireAccessibilityAnnouncement[];
  coalescedFrameCount: number;
  announcementBytes: number;
}

/**
 * Coalesces presented surface frames into at most one visual paint per
 * animation frame while keeping every non-visual consequence of the skipped
 * frames.
 *
 * Records are still decoded and applied in transport order by the bridges;
 * only the paint is deferred. Between paints the scheduler keeps the newest
 * frame and folds the frames it supersedes into it:
 *
 * - **Damage** is unioned, because each frame's damage is relative to the
 *   frame before it on the wire, not to the frame last painted. A change of
 *   grid size or epoch, or a frame without damage, promotes to a full repaint.
 * - **Image payloads** carried only by a superseded frame are spliced into the
 *   painted frame's matching image, so a content-addressed image that arrived
 *   with bytes once is never reported missing merely because its record was
 *   coalesced. Recovered payload ids are unioned for the same reason.
 * - **Accessibility announcements** are concatenated in order, so none is
 *   lost; the tree itself is presented once, from the newest frame.
 *
 * Without an animation-frame scheduler every `present` paints synchronously,
 * which is the pre-batching behavior.
 */
export class SurfacePaintScheduler {
  private pending?: PendingPaint;
  private lastPaintedFrame?: HostWireFrame;
  private handle?: number;
  private disposed = false;
  private held = false;
  private presentedFrames = 0;
  private paints = 0;
  private coalescedFrames = 0;
  private resourceLimitExceeded = false;

  constructor(
    private readonly animationFrames:
      | WebHostAnimationFrameScheduler
      | undefined,
    private readonly paint: (request: SurfacePaintRequest) => void,
    private readonly canPresent: (
      frame: HostWireFrame | undefined,
    ) => boolean = () => true,
    private readonly onResourceLimit: (message: string) => void = () => {},
  ) {}

  get statistics(): WebHostPaintStatistics {
    return {
      presentedFrames: this.presentedFrames,
      paints: this.paints,
      coalescedFrames: this.coalescedFrames,
      pending: this.pending !== undefined,
      carriedImagePayloadBytes: [
        ...(this.pending?.carriedImagePayloads.values() ?? []),
      ].reduce((total, value) => total + value.length * 2, 0),
      queuedAnnouncements: this.pending?.accessibilityAnnouncements.length ?? 0,
      queuedAnnouncementBytes: this.pending?.announcementBytes ?? 0,
      resourceLimitExceeded: this.resourceLimitExceeded,
    };
  }

  /** Whether the scheduler defers paints to animation frames at all. */
  get batchesPaints(): boolean {
    return this.animationFrames !== undefined;
  }

  /** Queues a decoded frame for the next paint, superseding any frame still pending. */
  present(
    frame: HostWireFrame,
    recoveredImagePayloadIds: readonly string[] = [],
  ): void {
    if (this.disposed) {
      return;
    }
    this.presentedFrames += 1;
    const pending = this.pending;
    const keepEligibleCandidate =
      !this.canPresent(frame) &&
      pending?.frame !== undefined &&
      this.canPresent(pending.frame);
    const previous = pending ? pending.frame : this.lastPaintedFrame;
    const damage = promotesToFullRepaint(previous, frame)
      ? undefined
      : pending
        ? unionHostWireDamage(pending.damage, frame.damage)
        : frame.damage;

    const next: PendingPaint = pending ?? {
      frame: undefined,
      damage: undefined,
      carriedImagePayloads: new Map(),
      recoveredImagePayloadIds: new Set(),
      accessibilityAnnouncements: [],
      coalescedFrameCount: 0,
      announcementBytes: 0,
    };
    if (pending?.frame && pending.frame !== this.lastPaintedFrame) {
      // The superseded frame never reaches the painter: keep what only it
      // carried. Its announcements were already appended when it arrived.
      for (const image of pending.frame.images ?? []) {
        if (image.dataBase64 !== undefined) {
          next.carriedImagePayloads.set(image.id, image.dataBase64);
        }
      }
      next.coalescedFrameCount += 1;
      this.coalescedFrames += 1;
    }
    if (keepEligibleCandidate) {
      // Decode order and presentation eligibility are different: a late old
      // layout must not displace a frame already paired with requested metrics.
      for (const image of frame.images ?? []) {
        if (image.dataBase64 !== undefined)
          next.carriedImagePayloads.set(image.id, image.dataBase64);
      }
      next.damage = undefined;
    } else {
      next.frame = frame;
      next.damage = damage;
    }
    // Only payloads referenced by the candidate can be painted. A later
    // reappearance uses the existing bounded resend-on-miss protocol.
    const visibleIDs = new Set(next.frame?.images?.map((image) => image.id));
    let carriedBytes = 0;
    for (const [id, payload] of next.carriedImagePayloads) {
      const bytes = payload.length * 2;
      if (!visibleIDs.has(id) || carriedBytes + bytes > 64 * 1024 * 1024)
        next.carriedImagePayloads.delete(id);
      else carriedBytes += bytes;
    }
    for (const id of next.recoveredImagePayloadIds)
      if (!visibleIDs.has(id)) next.recoveredImagePayloadIds.delete(id);
    for (const id of recoveredImagePayloadIds) {
      if (next.recoveredImagePayloadIds.size >= 1024)
        next.recoveredImagePayloadIds.delete(
          next.recoveredImagePayloadIds.values().next().value!,
        );
      next.recoveredImagePayloadIds.add(id);
    }
    const announcements = frame.accessibilityAnnouncements ?? [];
    const bytes = announcements.reduce(
      (total, item) =>
        total + (item.message.length + item.politeness.length) * 2,
      0,
    );
    if (
      next.accessibilityAnnouncements.length + announcements.length > 1024 ||
      next.announcementBytes + bytes > 256 * 1024
    ) {
      // Do not silently lose imperative assistive output. Fail this session
      // visibly rather than retaining an unbounded hidden/suspended backlog.
      this.resourceLimitExceeded = true;
      this.dispose();
      this.onResourceLimit(
        "WebHost stopped: the pending announcement queue exceeded 1,024 messages or 256 KiB. Reload the scene to restart.",
      );
      return;
    }
    next.announcementBytes += bytes;
    // Retain only the two charged fields across frames. Unknown additive
    // fields belong to the current wire record and can be arbitrarily large.
    for (const { message, politeness } of announcements)
      next.accessibilityAnnouncements.push({ message, politeness });
    this.pending = next;
    this.schedule();
  }

  /**
   * Asks for a full repaint of the newest frame on the next animation frame —
   * after an image decode completes, for instance. Folds into a pending paint
   * rather than adding one.
   */
  requestRepaint(): void {
    if (this.disposed) {
      return;
    }
    this.promoteToFullRepaint();
    this.schedule();
  }

  /**
   * Paints the newest frame fully, now. For the moments a deferred paint
   * would leave the surface visibly wrong: a canvas whose backing store was
   * just resized (and therefore cleared), a restyle, or a document that has
   * just become visible after animation frames were paused.
   */
  repaintNow(): void {
    if (this.disposed) {
      return;
    }
    this.promoteToFullRepaint();
    this.flush();
  }

  /** Delivers the pending paint immediately, if there is one. */
  flush(): void {
    if (this.disposed || this.held) {
      return;
    }
    this.cancelScheduled();
    const pending = this.pending;
    if (!pending) {
      return;
    }
    if (!this.canPresent(pending.frame)) return;
    this.pending = undefined;
    const frame = pending.frame
      ? spliceCarriedImagePayloads(pending.frame, pending.carriedImagePayloads)
      : undefined;
    this.deliverPaint({
      frame,
      damage: pending.damage,
      recoveredImagePayloadIds: [...pending.recoveredImagePayloadIds].sort(),
      accessibilityAnnouncements: pending.accessibilityAnnouncements,
      coalescedFrameCount: pending.coalescedFrameCount,
    });
  }

  /** Reproject visible content without consuming the newer pending frame or side effects. */
  reprojectVisible(): void {
    if (this.disposed || !this.lastPaintedFrame) return;
    this.deliverPaint({
      frame: this.lastPaintedFrame,
      damage: undefined,
      recoveredImagePayloadIds: [],
      accessibilityAnnouncements: [],
      coalescedFrameCount: 0,
    });
  }

  private deliverPaint(request: SurfacePaintRequest): void {
    // A synchronous host callback may present another frame or reset the
    // session during paint. Publish the candidate before entering it.
    this.lastPaintedFrame = request.frame;
    this.paints += 1;
    try {
      this.paint(request);
    } catch {
      // The canvas may be partially drawn. Never replay a failed frame on
      // resize, or apply incremental damage on top of those pixels.
      if (this.lastPaintedFrame === request.frame)
        this.lastPaintedFrame = undefined;
      if (this.pending && this.pending.frame === request.frame) {
        // A redraw requested during the failing paint would retry it forever.
        this.cancelScheduled();
        this.pending = undefined;
      } else if (this.pending) this.pending.damage = undefined;
      console.error(
        "SwiftTUI could not paint the surface. The next frame will repaint it fully.",
      );
    }
  }

  /** Retire frames and side effects owned by a disconnected transport session. */
  resetSession(): void {
    this.cancelScheduled();
    this.pending = undefined;
    this.lastPaintedFrame = undefined;
  }

  /** Cancels any scheduled paint and ignores everything afterwards. */
  dispose(): void {
    if (this.disposed) {
      return;
    }
    this.cancelScheduled();
    this.pending = undefined;
    this.lastPaintedFrame = undefined;
    this.disposed = true;
  }

  /** Makes the pending paint full, creating one for the painted frame if needed. */
  private promoteToFullRepaint(): void {
    if (this.pending) {
      this.pending.damage = undefined;
      return;
    }
    this.pending = {
      frame: this.lastPaintedFrame,
      damage: undefined,
      carriedImagePayloads: new Map(),
      recoveredImagePayloadIds: new Set(),
      accessibilityAnnouncements: [],
      coalescedFrameCount: 0,
      announcementBytes: 0,
    };
  }

  private schedule(): void {
    if (this.held) return;
    if (this.pending && !this.canPresent(this.pending.frame)) return;
    if (!this.animationFrames) {
      this.flush();
      return;
    }
    if (this.handle !== undefined) {
      return;
    }
    this.handle = this.animationFrames.requestAnimationFrame(() => {
      this.handle = undefined;
      this.flush();
    });
  }

  private cancelScheduled(): void {
    if (this.handle === undefined) {
      return;
    }
    this.animationFrames?.cancelAnimationFrame(this.handle);
    this.handle = undefined;
  }

  /** Retains the latest frame, payloads and announcements until presentation is measurable. */
  setHeld(held: boolean): void {
    if (this.disposed || held === this.held) return;
    this.held = held;
    if (held) this.cancelScheduled();
    else if (this.pending) this.schedule();
  }
}

/**
 * Whether `frame`'s damage cannot be applied on top of `previous`: there is
 * no previous frame, the grid changed size, the epoch moved (a re-anchored
 * stream's first frame is not a delta of the old one), or the frame carries
 * no damage at all.
 */
function promotesToFullRepaint(
  previous: HostWireFrame | undefined,
  frame: HostWireFrame,
): boolean {
  return (
    previous === undefined ||
    previous.width !== frame.width ||
    previous.height !== frame.height ||
    previous.epoch !== frame.epoch ||
    previous.geometryRevision !== frame.geometryRevision ||
    frame.damage === undefined
  );
}

/**
 * The newest frame with `dataBase64` restored on images that repeat an id
 * whose bytes only a coalesced frame carried. Returns `frame` itself when
 * nothing needs splicing, so repaints of an unchanged frame keep its identity.
 */
function spliceCarriedImagePayloads(
  frame: HostWireFrame,
  carried: Map<string, string>,
): HostWireFrame {
  if (carried.size === 0 || !frame.images?.length) {
    return frame;
  }
  let spliced = false;
  const images: HostWireImage[] = frame.images.map((image) => {
    if (image.dataBase64 !== undefined) {
      return image;
    }
    const payload = carried.get(image.id);
    if (payload === undefined) {
      return image;
    }
    spliced = true;
    return { ...image, dataBase64: payload };
  });
  return spliced ? { ...frame, images } : frame;
}

/**
 * The damage covering both `a` and `b` applied in sequence. `undefined` on
 * either side already means "everything", so it absorbs. Per row, an empty
 * range list means the whole row and absorbs likewise; otherwise the ranges
 * are merged where they touch or overlap.
 */
export function unionHostWireDamage(
  a: HostWireDamage | undefined,
  b: HostWireDamage | undefined,
): HostWireDamage | undefined {
  if (!a || !b) {
    return undefined;
  }
  const rows = new Map<number, HostWireDamageRange[] | "full">();
  for (const [row, ranges] of [...a.textRows, ...b.textRows]) {
    const existing = rows.get(row);
    if (existing === "full") {
      continue;
    }
    if (ranges.length === 0) {
      rows.set(row, "full");
      continue;
    }
    rows.set(row, existing ? [...existing, ...ranges] : [...ranges]);
  }
  const textRows: HostWireDamageTextRow[] = [...rows.entries()]
    .sort(([left], [right]) => left - right)
    .map(([row, ranges]) => [
      row,
      ranges === "full" ? [] : mergeDamageRanges(ranges),
    ]);
  return {
    textRows,
    requiresFullTextRepaint:
      a.requiresFullTextRepaint || b.requiresFullTextRepaint,
    requiresFullGraphicsReplay:
      a.requiresFullGraphicsReplay || b.requiresFullGraphicsReplay,
  };
}

/** Sorted, non-overlapping `[start, end)` ranges; touching ranges join. */
function mergeDamageRanges(
  ranges: readonly HostWireDamageRange[],
): HostWireDamageRange[] {
  const sorted = [...ranges].sort(([left], [right]) => left - right);
  const merged: HostWireDamageRange[] = [];
  for (const [start, end] of sorted) {
    const last = merged[merged.length - 1];
    if (last && start <= last[1]) {
      merged[merged.length - 1] = [last[0], Math.max(last[1], end)];
    } else {
      merged.push([start, end]);
    }
  }
  return merged;
}
