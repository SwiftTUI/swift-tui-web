import { firstGifFrame } from "./StaticGif.ts";
import { fontForStyle } from "./SurfaceTypography.ts";
import { emitTextDecoration } from "./TextDecorationGeometry.ts";

export { fontForStyle } from "./SurfaceTypography.ts";

import { canRenderGeometricGlyph, emitGlyphGeometry } from "./GlyphGeometry.ts";
import {
  type HostWireDamage,
  type HostWireFrame,
  type HostWireImage,
  type HostWireStyle,
  isWebHostImageRecoveryId,
  type WebHostImagePayloadRequestHandler,
} from "./HostWireTransport.ts";
import { admitsImageBytes } from "./ImageAllocationBudget.ts";
import {
  isSupportedImageFormat,
  type NormalizedHostWireImageFormat,
} from "./normalizeWireTokens.ts";
import { registerCanvasSurfacePainterConformanceControl } from "./SurfacePainterConformanceControl.ts";
import {
  resolvedSurfaceBackground,
  resolvedSurfaceForeground,
  type SurfaceMetrics,
} from "./SurfaceRenderer.ts";
import { webTUITerminalBackgroundColor } from "./WebHostTerminalStyle.ts";

interface CachedWebHostImage {
  image?: CanvasImageSource;
  decodedBytes?: number;
  promise?: Promise<CanvasImageSource>;
  payload?: string;
  /** Total decode attempts already started; bounded by MAX_IMAGE_DECODE_ATTEMPTS. */
  retries?: number;
  missReported?: boolean;
}

export const MAX_IMAGE_DECODE_ATTEMPTS = 3;
export const MAX_UNRESOLVED_IMAGE_CACHE_ENTRIES = 256;
export const MAX_UNRESOLVED_IMAGE_PAYLOAD_CHARACTERS = 64 * 1024 * 1024;
export const MAX_DECODED_IMAGE_CACHE_ENTRIES = 256;
export const MAX_DECODED_IMAGE_CACHE_BYTES = 64 * 1024 * 1024;

export interface CanvasSurfacePainterOptions {
  /**
   * Transfers ownership of each decoded result to the painter. Results must
   * not be shared with another owner: closable images are closed on eviction,
   * disposal, or when an obsolete decode completes.
   */
  decodeImage?: (
    dataBase64: string,
    format: NormalizedHostWireImageFormat,
    imageID: string,
  ) => Promise<CanvasImageSource>;
  /**
   * Reports supported, positive-area images whose payload cannot be resolved
   * locally. Returning the admitted subset keeps rejected IDs eligible for a
   * later paint; `void` preserves legacy all-accepted behavior.
   */
  onImagePayloadMiss?: WebHostImagePayloadRequestHandler;
  /** Soft retention limits; the current paintable working set stays pinned. */
  maxDecodedImageCacheEntries?: number;
  maxDecodedImageCacheBytes?: number;
}

interface DirtyRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

interface DirtyCellRange {
  start: number;
  end: number;
}

type DirtyRowRanges = "full" | DirtyCellRange[];

interface DirtyRegion {
  rects: DirtyRect[];
  rows: Map<number, DirtyRowRanges>;
}

// Bound retained RGBA pixels to 2 MiB and limit new canvases on a paint
// with many distinct foreground colors.
const MAX_SHADE_TILES = 128;
const MAX_SHADE_TILE_PIXELS = 4096;
const MAX_NEW_SHADE_TILES_PER_PAINT = 32;

/**
 * Draws SwiftTUI surface frames onto a 2D canvas: background fills, per-cell
 * text/box-drawing/decorations, surface images, and damage-scoped dirty-region
 * painting. The painter caches decoded images and asks the host to repaint once
 * an image finishes decoding (via the `requestRedraw` callback).
 *
 * Geometry and style are supplied per paint via {@link SurfaceMetrics};
 * the painter retains the canvas handle, the image and shade caches, and
 * the redraw callback.
 */
export class CanvasSurfacePainter {
  private readonly shadeTiles = new Map<string, OffscreenCanvas>();
  private remainingNewShadeTiles?: number;
  private readonly imageCache = new Map<string, CachedWebHostImage>();
  private readonly unresolvedImageIds = new Set<string>();
  private unresolvedImagePayloadCharacters = 0;
  private readonly imageDecoder: NonNullable<
    CanvasSurfacePainterOptions["decodeImage"]
  >;
  private readonly onImagePayloadMiss: WebHostImagePayloadRequestHandler;
  private readonly maxDecodedImageCacheEntries: number;
  private readonly maxDecodedImageCacheBytes: number;
  private decodedImageCount = 0;
  private decodedImageBytes = 0;
  private visibleImageIds = new Set<string>();
  private readonly inactiveDecodedImageIds = new Set<string>();
  private disposed = false;
  private canvas?: HTMLCanvasElement;
  private requestRedraw: () => void = () => {};
  private lastEpoch?: number;
  private forcedColors = false;
  private readonly pendingImagePayloadMissIds = new Set<string>();
  private imagePayloadMissScheduled = false;

  constructor(options: CanvasSurfacePainterOptions = {}) {
    this.imageDecoder = options.decodeImage ?? decodeImage;
    this.onImagePayloadMiss = options.onImagePayloadMiss ?? (() => {});
    this.maxDecodedImageCacheEntries = cacheLimit(
      options.maxDecodedImageCacheEntries,
      MAX_DECODED_IMAGE_CACHE_ENTRIES,
    );
    this.maxDecodedImageCacheBytes = cacheLimit(
      options.maxDecodedImageCacheBytes,
      MAX_DECODED_IMAGE_CACHE_BYTES,
    );
    registerCanvasSurfacePainterConformanceControl(this, {
      evictImages: (ids) => {
        for (const id of ids) {
          this.removeCachedImage(id);
        }
      },
      visibleImageIDs: (images) =>
        [
          ...new Set(
            images
              .filter(isPaintableHostWireImage)
              .filter(
                (image) => this.imageCache.get(image.id)?.image !== undefined,
              )
              .map((image) => image.id),
          ),
        ].sort(),
    });
  }

  /**
   * Binds the canvas the painter draws into and the callback used to request a
   * full repaint after an asynchronous image decode completes.
   */
  attach(canvas: HTMLCanvasElement, requestRedraw: () => void): void {
    if (this.disposed) {
      return;
    }
    this.canvas = canvas;
    this.requestRedraw = requestRedraw;
  }

  paint(
    metrics: SurfaceMetrics,
    frame: HostWireFrame | undefined,
    damage?: HostWireDamage,
    recoveredImagePayloadIds: readonly string[] = [],
  ): void {
    if (this.disposed) {
      return;
    }
    const canvas = this.canvas;
    const context = canvas?.getContext("2d");
    if (!canvas || !context) {
      return;
    }

    if (frame?.epoch !== undefined && frame.epoch !== this.lastEpoch) {
      this.lastEpoch = frame.epoch;
      for (const cached of this.imageCache.values()) {
        if (!cached.image) {
          cached.missReported = false;
        }
      }
    }
    this.sweepUnresolvedImages(frame?.images);
    this.visibleImageIds = new Set(
      (frame?.images ?? [])
        .filter(isPaintableHostWireImage)
        .map((image) => image.id),
    );
    this.inactiveDecodedImageIds.clear();
    for (const [id, cached] of this.imageCache) {
      // An image whose id exceeds the recovery limit cannot be requested
      // again after eviction, so it stays retained like the visible set.
      if (
        cached.image &&
        !this.visibleImageIds.has(id) &&
        isWebHostImageRecoveryId(id)
      ) {
        this.inactiveDecodedImageIds.add(id);
      }
    }
    this.trimDecodedImages();

    const forcedColors =
      globalThis.matchMedia?.("(forced-colors: active)").matches ?? false;
    const colorsChanged = forcedColors !== this.forcedColors;
    this.forcedColors = forcedColors;
    const scale =
      metrics.pixelScale ?? (globalThis.window?.devicePixelRatio || 1);
    if (metrics.pixelScale === undefined)
      metrics = { ...metrics, pixelScale: scale };
    const dirtyRegion =
      frame && !colorsChanged
        ? this.dirtyRegionForDamage(damage, frame, metrics)
        : undefined;
    const recoveredPayloadIds = new Set(recoveredImagePayloadIds);
    if (dirtyRegion?.rects.length === 0) {
      this.prepareImages(frame?.images ?? [], recoveredPayloadIds);
      return;
    }

    context.setTransform(scale, 0, 0, scale, 0, 0);
    this.remainingNewShadeTiles =
      scale > 0 && Number.isInteger(scale)
        ? MAX_NEW_SHADE_TILES_PER_PAINT
        : undefined;
    context.textBaseline = "alphabetic";

    context.fillStyle = forcedColors
      ? "Canvas"
      : webTUITerminalBackgroundColor(metrics.style);
    if (dirtyRegion) {
      for (const rect of dirtyRegion.rects) {
        context.clearRect(rect.x, rect.y, rect.width, rect.height);
        context.fillRect(rect.x, rect.y, rect.width, rect.height);
      }
    } else {
      context.clearRect(0, 0, canvas.width / scale, canvas.height / scale);
      context.fillRect(0, 0, canvas.width / scale, canvas.height / scale);
    }

    if (!frame) {
      return;
    }

    if (dirtyRegion) {
      context.save();
      context.beginPath();
      for (const rect of dirtyRegion.rects) {
        context.rect(rect.x, rect.y, rect.width, rect.height);
      }
      context.clip();
    }
    try {
      this.drawRows(context, frame, metrics, dirtyRegion);
      this.drawImages(
        context,
        frame.images ?? [],
        metrics,
        dirtyRegion,
        recoveredPayloadIds,
      );
    } finally {
      if (dirtyRegion) {
        context.restore();
      }
    }
  }

  dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this.canvas = undefined;
    this.shadeTiles.clear();
    this.requestRedraw = () => {};
    for (const id of this.imageCache.keys()) {
      this.removeCachedImage(id);
    }
    this.visibleImageIds.clear();
    this.inactiveDecodedImageIds.clear();
    this.pendingImagePayloadMissIds.clear();
  }

  private drawRows(
    context: CanvasRenderingContext2D,
    frame: HostWireFrame,
    metrics: SurfaceMetrics,
    dirtyRegion?: DirtyRegion,
  ): void {
    if (dirtyRegion) {
      for (const [y, ranges] of dirtyRegion.rows) {
        const row = frame.rows[y] ?? [];
        this.drawRow(context, frame, metrics, row, y, ranges);
      }
      return;
    }

    for (let y = 0; y < frame.rows.length; y += 1) {
      const row = frame.rows[y] ?? [];
      this.drawRow(context, frame, metrics, row, y);
    }
  }

  private drawRow(
    context: CanvasRenderingContext2D,
    frame: HostWireFrame,
    metrics: SurfaceMetrics,
    row: HostWireFrame["rows"][number],
    y: number,
    ranges?: DirtyRowRanges,
  ): void {
    for (const cell of row) {
      const [x, text, span, styleIndex] = cell;
      if (ranges !== undefined && !cellIntersectsRanges(x, span, ranges)) {
        continue;
      }
      const style = frame.styles[styleIndex] ?? undefined;
      this.drawCell(context, metrics, x, y, text, span, style);
    }
  }

  private drawImages(
    context: CanvasRenderingContext2D,
    images: HostWireImage[],
    metrics: SurfaceMetrics,
    dirtyRegion: DirtyRegion | undefined,
    recoveredPayloadIds: Set<string>,
  ): void {
    const missingPayloadIds = new Set<string>();
    for (const image of images) {
      if (!isPaintableHostWireImage(image)) {
        continue;
      }
      this.drawImage(
        context,
        image,
        metrics,
        dirtyRegion,
        missingPayloadIds,
        recoveredPayloadIds,
      );
    }
    this.reportImagePayloadMisses(missingPayloadIds);
  }

  private prepareImages(
    images: HostWireImage[],
    recoveredPayloadIds: Set<string>,
  ): void {
    const missingPayloadIds = new Set<string>();
    for (const image of images) {
      if (!isPaintableHostWireImage(image)) {
        continue;
      }
      this.cachedImage(image, missingPayloadIds, recoveredPayloadIds);
    }
    this.reportImagePayloadMisses(missingPayloadIds);
  }

  private drawImage(
    context: CanvasRenderingContext2D,
    image: HostWireImage,
    metrics: SurfaceMetrics,
    dirtyRegion: DirtyRegion | undefined,
    missingPayloadIds: Set<string>,
    recoveredPayloadIds: Set<string>,
  ): void {
    const [boundsX, boundsY, boundsWidth, boundsHeight] = image.bounds;
    const [clipX, clipY, clipWidth, clipHeight] = image.visibleBounds;
    if (
      boundsWidth <= 0 ||
      boundsHeight <= 0 ||
      clipWidth <= 0 ||
      clipHeight <= 0
    ) {
      return;
    }

    const decodedImage = this.cachedImage(
      image,
      missingPayloadIds,
      recoveredPayloadIds,
    );
    if (!decodedImage) {
      return;
    }

    if (
      dirtyRegion &&
      !dirtyRegionIntersectsCellRect(
        dirtyRegion,
        clipX,
        clipY,
        clipWidth,
        clipHeight,
      )
    ) {
      return;
    }

    context.save();
    context.beginPath();
    context.rect(
      clipX * metrics.cellWidth,
      clipY * metrics.cellHeight,
      clipWidth * metrics.cellWidth,
      clipHeight * metrics.cellHeight,
    );
    context.clip();
    // Opacity is placement state, not image-content identity. Keep the decoded
    // payload cached by id and apply alpha for every replay so alpha-only frame
    // updates neither decode nor retransmit the image bytes.
    context.globalAlpha = normalizedImageOpacity(image.opacity);
    context.drawImage(
      decodedImage,
      boundsX * metrics.cellWidth,
      boundsY * metrics.cellHeight,
      boundsWidth * metrics.cellWidth,
      boundsHeight * metrics.cellHeight,
    );
    context.restore();
  }

  private cachedImage(
    image: HostWireImage,
    missingPayloadIds: Set<string>,
    recoveredPayloadIds: Set<string>,
  ): CanvasImageSource | undefined {
    if (!isSupportedImageFormat(image.format)) {
      return undefined;
    }
    let cached = this.imageCache.get(image.id);
    if (cached?.image) {
      // Map insertion order records last use without another LRU structure.
      this.imageCache.delete(image.id);
      this.imageCache.set(image.id, cached);
      return cached.image;
    }

    const beginsRecoveredGeneration =
      image.dataBase64 !== undefined && recoveredPayloadIds.delete(image.id);
    if (
      image.dataBase64 !== undefined &&
      (cached?.payload === undefined || beginsRecoveredGeneration)
    ) {
      if (!this.canTrackUnresolvedImage(image.id, image.dataBase64)) {
        return undefined;
      }
      cached = {
        payload: image.dataBase64,
        retries: 0,
      };
      this.setUnresolvedImage(image.id, cached);
    } else if (!cached) {
      if (!isWebHostImageRecoveryId(image.id)) {
        return undefined;
      }
      if (!this.canTrackUnresolvedImage(image.id)) {
        return undefined;
      }
      cached = { missReported: false };
      this.setUnresolvedImage(image.id, cached);
      missingPayloadIds.add(image.id);
      return undefined;
    }

    const attempts = cached.retries ?? 0;
    if (cached.payload === undefined) {
      if (!cached.missReported) {
        cached.missReported = true;
        missingPayloadIds.add(image.id);
      }
      return undefined;
    }
    if (attempts >= MAX_IMAGE_DECODE_ATTEMPTS) {
      if (!cached.missReported) {
        cached.missReported = true;
        missingPayloadIds.add(image.id);
      }
      return undefined;
    }

    if (!cached.promise) {
      const nextAttempts = attempts + 1;
      const promise = this.imageDecoder(cached.payload, image.format, image.id);
      cached.promise = promise;
      cached.retries = nextAttempts;
      void promise
        .then((decodedImage) => {
          const latest = this.imageCache.get(image.id);
          if (latest?.promise !== promise) {
            closeDecodedImage(decodedImage);
            return;
          }
          this.removeUnresolvedImage(image.id);
          const decodedBytes = estimatedDecodedImageBytes(decodedImage);
          this.imageCache.delete(image.id);
          this.imageCache.set(image.id, { image: decodedImage, decodedBytes });
          this.decodedImageCount += 1;
          this.decodedImageBytes += decodedBytes;
          this.trimDecodedImages();
          this.requestRedraw();
        })
        .catch(() => {
          const latest = this.imageCache.get(image.id);
          if (latest?.promise !== promise) {
            return;
          }
          latest.promise = undefined;
          if (
            (latest.retries ?? 0) >= MAX_IMAGE_DECODE_ATTEMPTS &&
            !latest.missReported
          ) {
            latest.missReported = true;
            if (isWebHostImageRecoveryId(image.id)) {
              this.scheduleImagePayloadMiss(image.id);
            }
          }
          this.requestRedraw();
        });
    }

    return undefined;
  }

  private canTrackUnresolvedImage(id: string, payload?: string): boolean {
    const existing = this.imageCache.get(id);
    const existingPayloadCharacters = existing?.image
      ? 0
      : (existing?.payload?.length ?? 0);
    const nextPayloadCharacters =
      this.unresolvedImagePayloadCharacters -
      existingPayloadCharacters +
      (payload?.length ?? 0);
    return (
      (this.unresolvedImageIds.has(id) ||
        this.unresolvedImageIds.size < MAX_UNRESOLVED_IMAGE_CACHE_ENTRIES) &&
      nextPayloadCharacters <= MAX_UNRESOLVED_IMAGE_PAYLOAD_CHARACTERS
    );
  }

  private removeCachedImage(id: string): void {
    const cached = this.imageCache.get(id);
    if (cached?.image) {
      this.decodedImageCount -= 1;
      this.decodedImageBytes -= cached.decodedBytes ?? 0;
      closeDecodedImage(cached.image);
    }
    this.removeUnresolvedImage(id);
    this.imageCache.delete(id);
    this.inactiveDecodedImageIds.delete(id);
    this.pendingImagePayloadMissIds.delete(id);
  }

  private trimDecodedImages(): void {
    // The candidate set follows LRU order, rebuilt when the visible set
    // changes. Completion of many pinned decodes never rescans that set.
    for (const id of this.inactiveDecodedImageIds) {
      if (
        this.decodedImageCount <= this.maxDecodedImageCacheEntries &&
        this.decodedImageBytes <= this.maxDecodedImageCacheBytes
      ) {
        break;
      }
      // Never evict the visible working set into a decode/resync/redraw loop.
      // It may exceed either soft limit until those images leave the frame.
      this.removeCachedImage(id);
    }
  }

  private setUnresolvedImage(id: string, cached: CachedWebHostImage): void {
    const existing = this.imageCache.get(id);
    if (this.unresolvedImageIds.has(id)) {
      this.unresolvedImagePayloadCharacters -= existing?.payload?.length ?? 0;
    }
    this.imageCache.set(id, cached);
    this.unresolvedImageIds.add(id);
    this.unresolvedImagePayloadCharacters += cached.payload?.length ?? 0;
    this.pendingImagePayloadMissIds.delete(id);
  }

  private removeUnresolvedImage(id: string): void {
    if (!this.unresolvedImageIds.delete(id)) {
      return;
    }
    this.unresolvedImagePayloadCharacters -=
      this.imageCache.get(id)?.payload?.length ?? 0;
    this.pendingImagePayloadMissIds.delete(id);
  }

  private sweepUnresolvedImages(images: HostWireImage[] | undefined): void {
    const presentedIds = new Set<string>();
    for (const image of images ?? []) {
      if (!this.unresolvedImageIds.has(image.id)) {
        continue;
      }
      if (isPaintableHostWireImage(image)) {
        presentedIds.add(image.id);
      }
    }
    for (const id of this.unresolvedImageIds) {
      if (presentedIds.has(id)) {
        continue;
      }
      this.removeUnresolvedImage(id);
      this.imageCache.delete(id);
    }
  }

  private reportImagePayloadMisses(ids: Set<string>): void {
    if (ids.size === 0) {
      return;
    }
    const candidateIds = [...ids].sort();
    this.applyImagePayloadMissAdmission(
      candidateIds,
      this.onImagePayloadMiss(candidateIds),
    );
  }

  private scheduleImagePayloadMiss(id: string): void {
    this.pendingImagePayloadMissIds.add(id);
    if (this.imagePayloadMissScheduled) {
      return;
    }
    this.imagePayloadMissScheduled = true;
    queueMicrotask(() => {
      this.imagePayloadMissScheduled = false;
      if (this.disposed) {
        return;
      }
      const ids = [...this.pendingImagePayloadMissIds].sort();
      this.pendingImagePayloadMissIds.clear();
      if (ids.length > 0) {
        this.applyImagePayloadMissAdmission(ids, this.onImagePayloadMiss(ids));
      }
    });
  }

  private applyImagePayloadMissAdmission(
    candidateIds: readonly string[],
    admittedIds: readonly string[] | void,
  ): void {
    // Callbacks authored against the former void contract commonly use a
    // concise `array.push(...)` body, whose runtime result is a number.
    const acceptedIds = new Set(
      Array.isArray(admittedIds) ? admittedIds : candidateIds,
    );
    for (const id of candidateIds) {
      const cached = this.imageCache.get(id);
      if (cached && !cached.image) {
        cached.missReported = acceptedIds.has(id);
      }
    }
  }

  private drawCell(
    context: CanvasRenderingContext2D,
    metrics: SurfaceMetrics,
    x: number,
    y: number,
    text: string,
    span: number,
    style?: HostWireStyle | null,
  ): void {
    const rect = cellRect(metrics, x, y, span);
    const { x: rectX, y: rectY, width, height } = rect;
    const emphasis = style?.em ?? 0;
    const reversed = !!(emphasis & 16);
    const background = this.forcedColors
      ? reversed
        ? "CanvasText"
        : "Canvas"
      : resolvedSurfaceBackground(style, metrics.style);
    const foreground = this.forcedColors
      ? reversed
        ? "Canvas"
        : "CanvasText"
      : resolvedSurfaceForeground(style, metrics.style);
    const opacity = style?.opacity ?? 1;

    if (background) {
      context.globalAlpha = opacity;
      context.fillStyle = background;
      context.fillRect(rectX, rectY, width, height);
    }

    if (
      text !== " " ||
      style?.underline ||
      style?.strikethrough ||
      emphasis & 32
    ) {
      // A cell's declared span owns its ink on every paint. Font overhang
      // (notably italic glyphs) must not escape only on full paints, because
      // later damage for that cell cannot erase ink outside its span.
      context.save();
      context.beginPath();
      context.rect(rectX, rectY, width, height);
      context.clip();
      try {
        // Faint affects glyphs and decorations together, leaving the cell
        // background at its original opacity. Blink stays steady on Canvas.
        context.globalAlpha = emphasis & 4 ? opacity * 0.5 : opacity;
        if (
          text !== " " &&
          !this.drawShadeTile(
            context,
            text,
            foreground,
            rectX,
            rectY,
            width,
            height,
          )
        ) {
          context.fillStyle = foreground;
          context.strokeStyle = foreground;
          if (
            !canRenderGeometricGlyph(text) ||
            !emitGlyphGeometry(context, text, rect, metrics.pixelScale)
          ) {
            context.font = fontForStyle(metrics.style, style);
            context.fillText(
              text,
              x * metrics.cellWidth,
              y * metrics.cellHeight +
                Math.floor((metrics.cellHeight + metrics.style.fontSize) / 2) -
                2,
            );
          }
        }
        // Overline is a single solid rule in the effective foreground,
        // including spaces and the full span of wide characters.
        if (emphasis & 32) {
          context.fillStyle = foreground;
          const scale = metrics.pixelScale ?? 1;
          context.fillRect(
            rectX,
            rectY,
            width,
            Math.max(1, Math.round(scale)) / scale,
          );
        }
        this.drawTextLine(
          context,
          metrics,
          rectX,
          rectY,
          width,
          style?.underline,
          "underline",
          foreground,
        );
        this.drawTextLine(
          context,
          metrics,
          rectX,
          rectY,
          width,
          style?.strikethrough,
          "strike",
          foreground,
        );
      } finally {
        context.restore();
      }
    }
    context.globalAlpha = 1;
  }

  // Reuse the glyph's transparent, cell-local ink. The caller has already
  // painted the background and installed the cell and damage clips. Fractional
  // edges need the original per-dot antialiasing, and image alpha can round
  // differently from fillRect, so leave those cases on the geometry path.
  private drawShadeTile(
    context: CanvasRenderingContext2D,
    text: string,
    foreground: string,
    x: number,
    y: number,
    width: number,
    height: number,
  ): boolean {
    if (
      (text !== "░" && text !== "▒" && text !== "▓") ||
      this.remainingNewShadeTiles === undefined ||
      !Number.isInteger(x) ||
      !Number.isInteger(y) ||
      !Number.isInteger(width) ||
      !Number.isInteger(height) ||
      width <= 0 ||
      height <= 0 ||
      width * height > MAX_SHADE_TILE_PIXELS ||
      context.globalAlpha !== 1 ||
      context.globalCompositeOperation !== "source-over" ||
      !/^#[\da-f]{6}(?:ff)?$/i.test(foreground) ||
      typeof OffscreenCanvas === "undefined"
    ) {
      return false;
    }

    const key = `${text}:${width}:${height}:${foreground}`;
    let tile = this.shadeTiles.get(key);
    if (!tile) {
      if (this.remainingNewShadeTiles === 0) return false;
      this.remainingNewShadeTiles--;
      tile = new OffscreenCanvas(width, height);
      const ink = tile.getContext("2d");
      if (!ink) return false;
      ink.fillStyle = foreground;
      emitGlyphGeometry(ink, text, { x: 0, y: 0, width, height });
      if (this.shadeTiles.size >= MAX_SHADE_TILES) {
        const oldest = this.shadeTiles.keys().next().value;
        if (oldest !== undefined) this.shadeTiles.delete(oldest);
      }
      this.shadeTiles.set(key, tile);
    }

    context.imageSmoothingEnabled = false;
    context.drawImage(tile, x, y);
    return true;
  }

  private dirtyRegionForDamage(
    damage: HostWireDamage | undefined,
    frame: HostWireFrame,
    metrics: SurfaceMetrics,
  ): DirtyRegion | undefined {
    if (
      !damage ||
      damage.requiresFullTextRepaint ||
      damage.requiresFullGraphicsReplay
    ) {
      return undefined;
    }

    const rects: DirtyRect[] = [];
    const rows = new Map<number, DirtyRowRanges>();
    for (const [row, ranges] of damage.textRows) {
      if (row < 0 || row >= frame.height) {
        continue;
      }
      if (ranges.length === 0) {
        rects.push(cellRect(metrics, 0, row, frame.width));
        rows.set(row, "full");
        continue;
      }
      const rowRanges: DirtyCellRange[] =
        rows.get(row) === "full"
          ? []
          : [...((rows.get(row) as DirtyCellRange[] | undefined) ?? [])];
      for (const [start, end] of ranges) {
        const lowerBound = Math.max(
          0,
          Math.min(frame.width, Math.floor(start)),
        );
        const upperBound = Math.max(
          lowerBound,
          Math.min(frame.width, Math.ceil(end)),
        );
        if (lowerBound >= upperBound) {
          continue;
        }
        rects.push(cellRect(metrics, lowerBound, row, upperBound - lowerBound));
        rowRanges.push({ start: lowerBound, end: upperBound });
      }
      if (rows.get(row) !== "full" && rowRanges.length > 0) {
        rows.set(row, normalizeCellRanges(rowRanges));
      }
    }
    return { rects, rows };
  }

  private drawTextLine(
    context: CanvasRenderingContext2D,
    metrics: SurfaceMetrics,
    x: number,
    y: number,
    width: number,
    line: HostWireStyle["underline"],
    placement: "underline" | "strike",
    fallbackColor: string,
  ): void {
    if (!line) {
      return;
    }
    context.strokeStyle = this.forcedColors
      ? fallbackColor
      : (line.color ?? fallbackColor);
    context.fillStyle = this.forcedColors
      ? fallbackColor
      : (line.color ?? fallbackColor);
    const lineY =
      placement === "underline"
        ? y + metrics.cellHeight - 2
        : y + Math.floor(metrics.cellHeight / 2);
    emitTextDecoration(context, line.pattern, x, lineY, width);
  }
}

function cacheLimit(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isFinite(value)
    ? Math.max(0, Math.floor(value))
    : fallback;
}

function estimatedDecodedImageBytes(image: CanvasImageSource): number {
  const dimensions = image as {
    naturalWidth?: number;
    naturalHeight?: number;
    width?: unknown;
    height?: unknown;
  };
  const width = dimensions.naturalWidth ?? dimensions.width;
  const height = dimensions.naturalHeight ?? dimensions.height;
  if (
    typeof width !== "number" ||
    typeof height !== "number" ||
    !Number.isFinite(width) ||
    !Number.isFinite(height) ||
    width < 0 ||
    height < 0
  ) {
    return 0;
  }
  return Math.min(
    Number.MAX_SAFE_INTEGER,
    Math.ceil(width) * Math.ceil(height) * 4,
  );
}

function closeDecodedImage(image: CanvasImageSource): void {
  const closable = image as { close?: () => void };
  closable.close?.();
}

function normalizedImageOpacity(opacity: number | undefined): number {
  if (opacity === undefined || !Number.isFinite(opacity)) {
    return 1;
  }
  return Math.max(0, Math.min(1, opacity));
}

function isPaintableHostWireImage(image: HostWireImage): boolean {
  const [, , boundsWidth, boundsHeight] = image.bounds;
  const [, , clipWidth, clipHeight] = image.visibleBounds;
  return (
    isSupportedImageFormat(image.format) &&
    boundsWidth > 0 &&
    boundsHeight > 0 &&
    clipWidth > 0 &&
    clipHeight > 0
  );
}

function cellRect(
  metrics: SurfaceMetrics,
  x: number,
  y: number,
  span: number,
): DirtyRect {
  // A cell, its neighbour and a later damage clip must agree on ownership
  // of the same backing pixel. Round both edges, never a width in isolation.
  const scale = metrics.pixelScale ?? 1;
  const column = metrics.cellWidth * scale;
  const row = metrics.cellHeight * scale;
  const left = Math.round(x * column);
  const top = Math.round(y * row);
  return {
    x: left / scale,
    y: top / scale,
    width: (Math.round((x + Math.max(1, span)) * column) - left) / scale,
    height: (Math.round((y + 1) * row) - top) / scale,
  };
}

async function decodeImage(
  dataBase64: string,
  format: NormalizedHostWireImageFormat,
): Promise<CanvasImageSource> {
  let bytes = decodeBase64Bytes(dataBase64);
  if (!admitsImageBytes(bytes))
    throw new Error(
      "Image exceeds the raster budget or has an unsupported container",
    );
  if (format === "gif") bytes = firstGifFrame(bytes);
  const blob = new Blob([bytes], { type: `image/${format}` });

  if (typeof createImageBitmap === "function") {
    // Both decoder paths receive a static first-frame GIF container.
    return createImageBitmap(blob);
  }

  return new Promise((resolve, reject) => {
    const image = new Image();
    const url = URL.createObjectURL(blob);
    image.onload = () => {
      URL.revokeObjectURL(url);
      resolve(image);
    };
    image.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error(`Failed to decode ${format} image`));
    };
    image.src = url;
  });
}

function decodeBase64Bytes(value: string): Uint8Array<ArrayBuffer> {
  if (typeof atob === "function") {
    const binary = atob(value);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) {
      bytes[index] = binary.charCodeAt(index);
    }
    return bytes;
  }

  return new Uint8Array(Buffer.from(value, "base64"));
}

function normalizeCellRanges(ranges: DirtyCellRange[]): DirtyCellRange[] {
  const sorted = ranges
    .filter((range) => range.end > range.start)
    .sort((lhs, rhs) => lhs.start - rhs.start || lhs.end - rhs.end);
  const normalized: DirtyCellRange[] = [];
  for (const range of sorted) {
    const previous = normalized[normalized.length - 1];
    if (previous && range.start <= previous.end) {
      previous.end = Math.max(previous.end, range.end);
      continue;
    }
    normalized.push({ ...range });
  }
  return normalized;
}

function cellIntersectsRanges(
  x: number,
  span: number,
  ranges: DirtyRowRanges,
): boolean {
  if (ranges === "full") {
    return true;
  }
  const start = Math.floor(x);
  const end = start + Math.max(1, Math.ceil(span));
  return ranges.some((range) => start < range.end && end > range.start);
}

function dirtyRegionIntersectsCellRect(
  region: DirtyRegion,
  x: number,
  y: number,
  width: number,
  height: number,
): boolean {
  const startRow = Math.max(0, Math.floor(y));
  const endRow = Math.max(startRow, Math.ceil(y + height));
  const rectRange = {
    start: Math.floor(x),
    end: Math.floor(x) + Math.max(1, Math.ceil(width)),
  };
  for (let row = startRow; row < endRow; row += 1) {
    const ranges = region.rows.get(row);
    if (!ranges) {
      continue;
    }
    if (
      cellIntersectsRanges(
        rectRange.start,
        rectRange.end - rectRange.start,
        ranges,
      )
    ) {
      return true;
    }
  }
  return false;
}
