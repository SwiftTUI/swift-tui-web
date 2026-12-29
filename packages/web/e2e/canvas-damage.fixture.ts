import {
  CanvasSurfacePainter,
  fontForStyle,
} from "../src/CanvasSurfacePainter.ts";
import type {
  HostWireDamage,
  HostWireFrame,
  HostWireImage,
} from "../src/HostWireTransport.ts";
import { normalizeWebHostTerminalStyle } from "../src/WebHostTerminalStyle.ts";
import { glyphsByMask } from "../test-support/MosaicGlyphs.ts";

export interface CanvasDamageResult {
  incremental: number[];
  full: number[];
  unchangedBefore: number[];
  unchangedAfter: number[];
}

declare global {
  interface Window {
    runCanvasGifAudit(dataBase64: string): Promise<number[][]>;
    runCanvasDamageAudit(overlapping: boolean): Promise<CanvasDamageResult>;
    runCanvasGlyphDamageAudit(
      previous: string,
      next: string,
    ): {
      incremental: number[];
      full: number[];
      outsideSpanInk: number;
    };
    runCanvasMosaicAudit(rows: 3 | 4): number[];
    runBlockSeamAudit(): {
      blended: number;
      drift: number;
      wrongOwnership: number;
    };
    runCanvasShadeAudit(pixelScale?: number): {
      fullDifferences: number;
      partialDifferences: number;
      tiles: number;
    };
    runCanvasClipQualification(): {
      clippedMs: number;
      unclippedMs: number;
      clips: number;
      pixelDifferences: number;
    };
  }
}

// Paint each mask at the column with that number. Compare every backing
// pixel with the corresponding bit, including the blank and unified blocks.
window.runCanvasMosaicAudit = (rows) => {
  const glyphs = glyphsByMask(rows);
  const scale = window.devicePixelRatio;
  const metrics = {
    columns: glyphs.length,
    rows: 1,
    cellWidth: 10,
    cellHeight: 24,
    style: normalizeWebHostTerminalStyle(),
  };
  const canvas = document.createElement("canvas");
  canvas.width = metrics.cellWidth * glyphs.length * scale;
  canvas.height = metrics.cellHeight * scale;
  const context = canvas.getContext("2d");
  if (!context) throw new Error("No 2D context for the mosaic audit");
  context.fillText = (text) => {
    throw new Error(
      `Unexpected font fallback for ${text.codePointAt(0)?.toString(16)}`,
    );
  };
  const painter = new CanvasSurfacePainter();
  painter.attach(canvas, () => {});
  try {
    painter.paint(metrics, {
      version: 4,
      width: glyphs.length,
      height: 1,
      styles: [{ fg: "#ffffff", bg: "#000000" }],
      rows: [glyphs.map((glyph, x) => [x, glyph, 1, 0])],
    });
    const { data } = context.getImageData(0, 0, canvas.width, canvas.height);
    const width = metrics.cellWidth * scale;
    const mismatches = new Set<number>();
    for (let y = 0; y < canvas.height; y++) {
      const row = Math.floor((y * rows) / canvas.height);
      for (let x = 0; x < canvas.width; x++) {
        const mask = Math.floor(x / width);
        const col = x % width < width / 2 ? 0 : 1;
        const expected = mask & (1 << (2 * row + col)) ? 255 : 0;
        if (data[(y * canvas.width + x) * 4] !== expected) mismatches.add(mask);
      }
    }
    return [...mismatches];
  } finally {
    painter.dispose();
  }
};

window.runCanvasShadeAudit = (pixelScale) => {
  const scale = pixelScale ?? window.devicePixelRatio;
  const metrics = {
    columns: 9,
    rows: 2,
    cellWidth: 7,
    cellHeight: 11,
    pixelScale,
    style: normalizeWebHostTerminalStyle({ theme: { background: "#102030" } }),
  };
  const frame: HostWireFrame = {
    version: 4,
    width: metrics.columns,
    height: metrics.rows,
    styles: [
      { fg: "#35d7a3ff", bg: "#b92179" },
      { fg: "#35d7a3ff", bg: "#080400" },
      { fg: "#35d7a3ff", bg: "#b92179", em: 16 },
      { fg: "#35d7a3ff", opacity: 0.375 },
      { fg: "#35d7a378" },
      { fg: "#35d7a3ff", bg: "#482417" },
    ],
    rows: [
      [],
      [
        [0, "░", 1, 0],
        [1, "▒", 1, 0],
        [2, "▓", 1, 0],
        [3, "░", 1, 1], // Same ink at an odd origin over a new background.
        [4, "▒", 2, 5],
        [6, "▓", 1, 2],
        [7, "▓", 1, 3],
        [8, "▒", 1, 4],
      ],
    ],
  };
  // Replace only the right half of the wide shade. Its phase is relative
  // to the cell's left edge, not the start of the damaged region.
  const damage: HostWireDamage = {
    textRows: [[1, [[5, 6]]]],
    requiresFullTextRepaint: false,
    requiresFullGraphicsReplay: false,
  };
  const changed = { ...frame, styles: [...frame.styles] };
  changed.styles[5] = { fg: "#fe6301" };
  function render() {
    const canvas = document.createElement("canvas");
    canvas.width = Math.ceil(metrics.columns * metrics.cellWidth * scale);
    canvas.height = Math.ceil(metrics.rows * metrics.cellHeight * scale);
    const context = canvas.getContext("2d");
    if (!context) throw new Error("Missing 2D context for shade audit");
    const pixels = () =>
      context.getImageData(0, 0, canvas.width, canvas.height).data;
    const painter = new CanvasSurfacePainter();
    painter.attach(canvas, () => {});
    try {
      painter.paint(metrics, frame);
      const full = pixels();
      painter.paint(metrics, changed, damage);
      return { full, partial: pixels() };
    } finally {
      painter.dispose();
    }
  }

  // Without OffscreenCanvas the painter emits the original individual dots.
  // Compare all RGBA channels, including untouched pixels and clipped edges.
  const original = window.OffscreenCanvas;
  let tiles = 0;
  try {
    Reflect.set(window, "OffscreenCanvas", undefined);
    const reference = render();
    window.OffscreenCanvas = new Proxy(original, {
      construct(target, args) {
        tiles++;
        return Reflect.construct(target, args);
      },
    });
    const actual = render();
    return {
      fullDifferences: actual.full.filter((v, i) => v !== reference.full[i])
        .length,
      partialDifferences: actual.partial.filter(
        (v, i) => v !== reference.partial[i],
      ).length,
      tiles,
    };
  } finally {
    window.OffscreenCanvas = original;
  }
};

// Qualification-only counterfactual: disable the per-cell save/clip/restore
// calls on a full, image-free paint. Production clipping is unchanged.
window.runCanvasClipQualification = () => {
  const canvas = document.createElement("canvas");
  const style = normalizeWebHostTerminalStyle({
    fontSize: 20,
    fontFamily: "monospace",
  });
  const context = canvas.getContext("2d", { willReadFrequently: true })!;
  context.font = fontForStyle(style);
  const glyphAscent = context.measureText("W").actualBoundingBoxAscent;
  // The counterfactual needs real overhang. Fixed 10x24 cells happened to
  // clip macOS's fallback font but fit Ubuntu's. A cell shorter than half
  // the measured ascent forces ink above its row on every tested engine.
  const cellHeight = Math.max(1, Math.floor(glyphAscent / 2));
  const metrics = { columns: 160, rows: 60, cellWidth: 10, cellHeight, style };
  canvas.width = 1600 * window.devicePixelRatio;
  canvas.height = 60 * cellHeight * window.devicePixelRatio;
  const frame: HostWireFrame = {
    version: 4,
    width: 160,
    height: 60,
    styles: [null],
    rows: Array.from({ length: 60 }, () =>
      Array.from({ length: 160 }, (_, x) => [x, "W", 1, 0]),
    ),
  };
  const painter = new CanvasSurfacePainter();
  painter.attach(canvas, () => {});
  const save = context.save.bind(context),
    restore = context.restore.bind(context),
    clip = context.clip.bind(context);
  let enabled = true,
    clips = 0;
  context.save = () => {
    if (enabled) save();
  };
  context.restore = () => {
    if (enabled) restore();
  };
  context.clip = () => {
    clips++;
    if (enabled) clip();
  };
  function measure(clipped: boolean) {
    enabled = clipped;
    const samples: number[] = [];
    for (let index = 0; index < 25; index++) {
      clips = 0;
      const start = performance.now();
      painter.paint(metrics, frame);
      context.getImageData(0, 0, 1, 1); // include completion of the paint
      if (index >= 5) samples.push(performance.now() - start);
    }
    return samples.sort((a, b) => a - b)[Math.floor(samples.length / 2)];
  }
  try {
    const clippedMs = measure(true);
    const clipped = context.getImageData(
      0,
      0,
      canvas.width,
      canvas.height,
    ).data;
    const unclippedMs = measure(false);
    const unclipped = context.getImageData(
      0,
      0,
      canvas.width,
      canvas.height,
    ).data;
    let pixelDifferences = 0;
    for (let index = 0; index < clipped.length; index += 4) {
      if (
        clipped[index] !== unclipped[index] ||
        clipped[index + 1] !== unclipped[index + 1] ||
        clipped[index + 2] !== unclipped[index + 2] ||
        clipped[index + 3] !== unclipped[index + 3]
      )
        pixelDifferences++;
    }
    return { clippedMs, unclippedMs, clips, pixelDifferences };
  } finally {
    context.save = save;
    context.restore = restore;
    context.clip = clip;
    painter.dispose();
  }
};

window.runCanvasDamageAudit = async (overlapping) => {
  const scale = window.devicePixelRatio;
  const metrics = {
    columns: 8,
    rows: 4,
    cellWidth: 1,
    cellHeight: 1,
    style: normalizeWebHostTerminalStyle({ theme: { background: "#000000" } }),
  };
  const images: HostWireImage[] = [
    {
      id: "white",
      format: "png",
      bounds: [1, 1, 5, 2],
      visibleBounds: [1, 1, 5, 2],
      scalingMode: "stretch",
      opacity: 0.5,
      dataBase64: "QQ==",
    },
  ];
  if (overlapping) {
    images.push({
      id: "red",
      format: "png",
      bounds: [2, 1, 4, 2],
      visibleBounds: [3, 1, 2, 2],
      scalingMode: "stretch",
      opacity: 0.5,
      dataBase64: "QQ==",
    });
  }
  const initial: HostWireFrame = {
    version: 4,
    width: 8,
    height: 4,
    styles: [null, { bg: "#0000ff" }],
    rows: [[], [], [], []],
    images,
  };
  const next: HostWireFrame = {
    ...initial,
    rows: [
      [],
      [
        [1, " ", 1, 1],
        [5, " ", 1, 1],
      ],
      [[3, " ", 1, 1]],
      [],
    ],
  };
  const damage: HostWireDamage = {
    textRows: [
      [
        1,
        [
          [1, 2],
          [5, 6],
        ],
      ],
      [2, [[3, 4]]],
    ],
    requiresFullTextRepaint: false,
    requiresFullGraphicsReplay: false,
  };

  async function preparedPainter() {
    const canvas = document.createElement("canvas");
    canvas.width = 8 * scale;
    canvas.height = 4 * scale;
    document.body.append(canvas);
    let completed = 0;
    let ready!: () => void;
    const decoded = new Promise<void>((resolve) => {
      ready = resolve;
    });
    const painter = new CanvasSurfacePainter({
      decodeImage: async (_payload, _format, id) =>
        createImageBitmap(
          new ImageData(
            new Uint8ClampedArray(
              id === "red" ? [255, 0, 0, 255] : [255, 255, 255, 255],
            ),
            1,
            1,
          ),
        ),
    });
    painter.attach(canvas, () => {
      if (++completed === images.length) ready();
    });
    painter.paint(metrics, initial);
    await decoded;
    painter.paint(metrics, initial);
    const context = canvas.getContext("2d")!;
    return { painter, canvas, context };
  }
  const actual = await preparedPainter();
  const reference = await preparedPainter();
  try {
    const unchangedBefore = Array.from(
      actual.context.getImageData(3 * scale, scale, 1, 1).data,
    );
    for (let repeat = 0; repeat < 3; repeat++)
      actual.painter.paint(metrics, next, damage);
    reference.painter.paint(metrics, next);
    return {
      incremental: Array.from(
        actual.context.getImageData(
          0,
          0,
          actual.canvas.width,
          actual.canvas.height,
        ).data,
      ),
      full: Array.from(
        reference.context.getImageData(
          0,
          0,
          reference.canvas.width,
          reference.canvas.height,
        ).data,
      ),
      unchangedBefore,
      unchangedAfter: Array.from(
        actual.context.getImageData(3 * scale, scale, 1, 1).data,
      ),
    };
  } finally {
    actual.painter.dispose();
    reference.painter.dispose();
    actual.canvas.remove();
    reference.canvas.remove();
  }
};

window.runCanvasGlyphDamageAudit = (previous, next) => {
  const scale = window.devicePixelRatio;
  const style = normalizeWebHostTerminalStyle({
    fontSize: 20,
    fontFamily: "monospace",
    theme: { background: "#000000", foreground: "#ffffff" },
  });
  const measure = document.createElement("canvas").getContext("2d")!;
  measure.font = fontForStyle(style);
  const cellWidth = Math.ceil(measure.measureText("W").width);
  const cellHeight = 27;
  const metrics = { columns: 4, rows: 1, cellWidth, cellHeight, style };
  const frame = (text: string): HostWireFrame => ({
    version: 4,
    width: 4,
    height: 1,
    styles: [{ em: 2 }],
    rows: [[[1, text, 1, 0]]],
  });
  const damage: HostWireDamage = {
    textRows: [[0, [[1, 2]]]],
    requiresFullTextRepaint: false,
    requiresFullGraphicsReplay: false,
  };
  function preparedPainter(text: string) {
    const canvas = document.createElement("canvas");
    canvas.width = 4 * cellWidth * scale;
    canvas.height = cellHeight * scale;
    const painter = new CanvasSurfacePainter();
    painter.attach(canvas, () => {});
    painter.paint(metrics, frame(text));
    return { canvas, painter, context: canvas.getContext("2d")! };
  }
  const actual = preparedPainter(previous);
  const reference = preparedPainter(next);
  try {
    actual.painter.paint(metrics, frame(next), damage);
    const pixels = reference.context.getImageData(
      0,
      0,
      reference.canvas.width,
      reference.canvas.height,
    ).data;
    let outsideSpanInk = 0;
    for (let y = 0; y < reference.canvas.height; y++) {
      for (let x = 0; x < reference.canvas.width; x++) {
        if (x >= cellWidth * scale && x < 2 * cellWidth * scale) continue;
        const offset = (y * reference.canvas.width + x) * 4;
        if (pixels[offset] || pixels[offset + 1] || pixels[offset + 2])
          outsideSpanInk++;
      }
    }
    return {
      incremental: Array.from(
        actual.context.getImageData(
          0,
          0,
          actual.canvas.width,
          actual.canvas.height,
        ).data,
      ),
      full: Array.from(pixels),
      outsideSpanInk,
    };
  } finally {
    actual.painter.dispose();
    reference.painter.dispose();
  }
};

window.runCanvasGifAudit = async (dataBase64) => {
  const canvas = document.createElement("canvas");
  const metrics = {
    columns: 1,
    rows: 1,
    cellWidth: 10,
    cellHeight: 24,
    pixelScale: 1,
    style: normalizeWebHostTerminalStyle({}),
  };
  canvas.width = metrics.cellWidth;
  canvas.height = metrics.cellHeight;
  const frame: HostWireFrame = {
    version: 4,
    width: 1,
    height: 1,
    styles: [null],
    rows: [[]],
    images: [
      {
        id: "raw-gif",
        format: "gif",
        bounds: [0, 0, 1, 1],
        visibleBounds: [0, 0, 1, 1],
        scalingMode: "stretch",
        dataBase64,
      },
    ],
  };
  const context = canvas.getContext("2d", { willReadFrequently: true })!;
  const painter = new CanvasSurfacePainter();
  try {
    const decoded = new Promise<void>((resolve) =>
      painter.attach(canvas, resolve),
    );
    painter.paint(metrics, frame);
    await decoded;
    const pixels: number[][] = [];
    for (let i = 0; i < 6; i++) {
      if (i > 0) await new Promise((resolve) => setTimeout(resolve, 75));
      painter.paint(metrics, frame);
      pixels.push(Array.from(context.getImageData(5, 12, 1, 1).data));
    }
    return pixels;
  } finally {
    painter.dispose();
  }
};

// At a fractional scale, both the rows and the columns have fractional
// boundaries. An unaligned fill, clip or one-cell damage replay leaves
// partially covered pixels even between two identical blocks.
window.runBlockSeamAudit = () => {
  const scale = window.devicePixelRatio;
  const metrics = {
    columns: 16,
    rows: 8,
    cellWidth: 9,
    cellHeight: 19,
    style: normalizeWebHostTerminalStyle({ theme: { background: "#000000" } }),
  };
  const canvas = document.createElement("canvas");
  canvas.width = metrics.columns * metrics.cellWidth * scale;
  canvas.height = metrics.rows * metrics.cellHeight * scale;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("Missing 2D context for block seams");
  const pixels = () => ctx.getImageData(0, 0, canvas.width, canvas.height).data;
  const lines = [
    "████████████████",
    "████████████████",
    "█▏█▎█▍█▌█▋█▊█▉██",
    "█▁█▂█▃█▄█▅█▆█▇██",
    "🭽▔▔▔▔▔▔🭾🭼▁▁▁▁▁▁🭿",
    "█🮂█🮃█🮄█🮅█🮆█🮇█🮈█🮉",
    "█🮊█🮋█▐█▕█▔█▀█▄██",
    "▛▜▟▙⣿⣿▛▜▟▙⣿⣿▛▜▟▙",
  ];
  const frame: HostWireFrame = {
    version: 4,
    width: metrics.columns,
    height: metrics.rows,
    styles: [
      { fg: "#ffffff", bg: "#000000" },
      { fg: "#000000", bg: "#ffffff" },
    ],
    rows: lines.map((line) => Array.from(line, (glyph, x) => [x, glyph, 1, 0])),
  };
  const painter = new CanvasSurfacePainter();
  painter.attach(canvas, () => {});
  try {
    painter.paint(metrics, frame);
    const first = pixels();
    let blended = 0,
      wrongOwnership = 0;
    for (let i = 0; i < first.length; i += 4) {
      if (first[i] !== 0 && first[i] !== 255) blended++;
      if (
        i < 4 * canvas.width * Math.round(2 * metrics.cellHeight * scale) &&
        first[i] !== 255
      )
        wrongOwnership++;
    }
    frame.rows[1][1] = [1, "█", 1, 1];
    frame.rows[5][5] = [5, "🮃", 1, 1];
    painter.paint(metrics, frame, {
      textRows: [
        [1, [[1, 2]]],
        [5, [[5, 6]]],
      ],
      requiresFullTextRepaint: false,
      requiresFullGraphicsReplay: false,
    });
    const incremental = pixels();
    painter.paint(metrics, frame);
    const full = pixels();
    const drift = full.filter((v, i) => v !== incremental[i]).length;
    return { blended, drift, wrongOwnership };
  } finally {
    painter.dispose();
  }
};
