import { expect, test } from "bun:test";

import {
  CanvasSurfacePainter,
  MAX_IMAGE_DECODE_ATTEMPTS,
  MAX_UNRESOLVED_IMAGE_CACHE_ENTRIES,
} from "./CanvasSurfacePainter.ts";
import {
  type HostWireFrame,
  type HostWireImage,
  MAX_IMAGE_RECOVERY_ID_BYTES,
} from "./HostWireTransport.ts";
import type { SurfaceMetrics } from "./SurfaceRenderer.ts";
import { normalizeWebHostTerminalStyle } from "./WebHostTerminalStyle.ts";

test("overline covers the top of each text span, including wide glyphs and spaces", () => {
  const context = new RecordingCanvasContext();
  const painter = new CanvasSurfacePainter();
  painter.attach(fakeCanvas(context), () => {});
  const frame: HostWireFrame = {
    version: 4,
    width: 4,
    height: 2,
    styles: [{ fg: "#1accee", em: 32 }, { fg: "#123456", em: 32 | 4 }, null],
    rows: [
      [],
      [
        [0, " ", 1, 0],
        [1, "界", 2, 1],
        [3, "X", 1, 2],
      ],
    ],
  };
  try {
    painter.paint(metrics, frame);
    expect(context.fills.slice(1)).toEqual([
      [0, 18, 8, 1],
      [8, 18, 16, 1],
    ]);
    expect(context.fillColors.slice(1)).toEqual(["#1accee", "#123456"]);
    expect(context.fillOpacities.slice(1)).toEqual([1, 0.5]);
    painter.paint(metrics, frame, {
      textRows: [[1, [[0, 1]]]],
      requiresFullTextRepaint: false,
      requiresFullGraphicsReplay: false,
    });
    expect(context.fills.slice(-2)).toEqual([
      [0, 18, 8, 18],
      [0, 18, 8, 1],
    ]);
  } finally {
    painter.dispose();
  }
});

test("faint halves the ink alpha on full and partial paints while blink stays steady", () => {
  const context = new RecordingCanvasContext();
  const painter = new CanvasSurfacePainter();
  painter.attach(fakeCanvas(context), () => {});
  const frame: HostWireFrame = {
    version: 4,
    width: 4,
    height: 2,
    styles: [
      { em: 4 },
      {
        em: 4 | 1,
        opacity: 0.5,
        bg: "#123456",
        underline: { pattern: "solid" },
      },
      { em: 8 },
    ],
    rows: [
      [
        [0, "F", 1, 0],
        [1, "B", 1, 1],
        [2, "█", 1, 0],
        [3, "X", 1, 2],
      ],
      [],
    ],
  };
  painter.paint(metrics, frame);
  expect(context.textOpacities).toEqual([0.5, 0.25, 1]);
  // Surface, cell background, underline, full block.
  expect(context.fillOpacities).toEqual([1, 0.5, 0.25, 0.5]);
  expect(context.globalAlpha).toBe(1);

  context.textOpacities.length = 0;
  context.fillOpacities.length = 0;
  painter.paint(metrics, frame, {
    textRows: [[0, [[1, 2]]]],
    requiresFullTextRepaint: false,
    requiresFullGraphicsReplay: false,
  });
  expect(context.textOpacities).toEqual([0.25]);
  expect(context.fillOpacities).toEqual([1, 0.5, 0.25]);
  expect(context.globalAlpha).toBe(1);
  painter.dispose();
});

test("Canvas bounds new shade tiles per paint and reuses them only at integer scales", () => {
  const original = globalThis.OffscreenCanvas;
  class Tile {
    getContext() {
      return new RecordingCanvasContext();
    }
  }
  Reflect.set(globalThis, "OffscreenCanvas", Tile);
  const painter = new CanvasSurfacePainter();
  const context = new RecordingCanvasContext();
  painter.attach(fakeCanvas(context), () => {});
  const frame: HostWireFrame = {
    version: 4,
    width: 34,
    height: 1,
    styles: Array.from({ length: 33 }, (_, i) => ({
      fg: `#${i.toString(16).padStart(6, "0")}`,
    })),
    rows: [Array.from({ length: 34 }, (_, x) => [x, "▒", 1, x % 33])],
  };
  const grid = { ...metrics, columns: frame.width, rows: 1 };
  try {
    // The 33rd color falls back to dots. The final cell repeats the first.
    painter.paint({ ...grid, pixelScale: 1 }, frame);
    expect(new Set(context.drawnImages).size).toBe(32);
    expect(context.drawnImages).toHaveLength(33);
    expect(context.drawnImages.at(-1)).toBe(context.drawnImages[0]);
    expect(context.fillColors).toContain("#000020");

    const first = context.drawnImages[0];
    context.drawnImages.length = 0;
    painter.paint({ ...grid, pixelScale: 1.25 }, frame);
    expect(context.drawnImages).toHaveLength(0);
    painter.paint({ ...grid, pixelScale: 2 }, frame);
    expect(context.drawnImages).toHaveLength(34);
    expect(context.drawnImages[0]).toBe(first);
  } finally {
    painter.dispose();
    if (original) globalThis.OffscreenCanvas = original;
    else Reflect.deleteProperty(globalThis, "OffscreenCanvas");
  }
});

test("Canvas adopts forced system colors and repaints when the preference changes without cell damage", () => {
  const original = globalThis.matchMedia;
  let forced = false;
  globalThis.matchMedia = (() => ({ matches: forced })) as typeof matchMedia;
  try {
    const context = new RecordingCanvasContext();
    const painter = new CanvasSurfacePainter();
    painter.attach(fakeCanvas(context), () => {});
    const frame = imageFrame();
    frame.styles = [
      null,
      {
        fg: "#ff0000",
        bg: "#0000ff",
        underline: { color: "#00ff00", pattern: "solid" },
      },
    ];
    frame.rows = [[[0, "X", 1, 1]], []];
    painter.paint(metrics, frame);
    expect(context.textColors.at(-1)).toBe("#ff0000");
    const emptyDamage = {
      textRows: new Map(),
      requiresFullTextRepaint: false,
      requiresFullGraphicsReplay: false,
    } as Parameters<typeof painter.paint>[2];
    forced = true;
    context.fillColors.length = 0;
    painter.paint(metrics, frame, emptyDamage);
    expect(context.textColors.at(-1)).toBe("CanvasText");
    expect(context.fillColors).toContain("Canvas");
    expect(
      context.fillColors.every(
        (color) => color === "Canvas" || color === "CanvasText",
      ),
    ).toBe(true);
    expect(context.strokeStyle).toBe("CanvasText");
    forced = false;
    painter.paint(metrics, frame, emptyDamage);
    expect(context.textColors.at(-1)).toBe("#ff0000");
    painter.dispose();
  } finally {
    if (original) globalThis.matchMedia = original;
    else Reflect.deleteProperty(globalThis, "matchMedia");
  }
});

test("transient image decode failures retry on later paints up to three total attempts", async () => {
  const context = new RecordingCanvasContext();
  const misses: string[][] = [];
  let attempts = 0;
  let redraws = 0;
  const decodedImage = { decoded: true } as unknown as CanvasImageSource;
  const painter = new CanvasSurfacePainter({
    decodeImage: async () => {
      attempts += 1;
      if (attempts < MAX_IMAGE_DECODE_ATTEMPTS) {
        throw new Error("transient decode failure");
      }
      return decodedImage;
    },
    onImagePayloadMiss: (ids) => misses.push([...ids]),
  });
  painter.attach(fakeCanvas(context), () => {
    redraws += 1;
  });
  const frame = imageFrame(image({ dataBase64: "QUJD" }));

  painter.paint(metrics, frame);
  await flushPromises();
  painter.paint(metrics, frame);
  await flushPromises();
  painter.paint(metrics, frame);
  await flushPromises();
  painter.paint(metrics, imageFrame(image()));

  expect(MAX_IMAGE_DECODE_ATTEMPTS).toBe(3);
  expect(attempts).toBe(3);
  expect(redraws).toBe(3);
  expect(misses).toEqual([]);
  expect(context.drawnImages).toEqual([decodedImage]);
});

test("alpha-only updates reuse decoded image bytes and apply placement opacity", async () => {
  const context = new RecordingCanvasContext();
  const decodedImage = { decoded: true } as unknown as CanvasImageSource;
  let decodeAttempts = 0;
  const painter = new CanvasSurfacePainter({
    decodeImage: async () => {
      decodeAttempts += 1;
      return decodedImage;
    },
  });
  painter.attach(fakeCanvas(context), () => {});

  painter.paint(
    metrics,
    imageFrame(image({ dataBase64: "QUJD", opacity: 0.25 })),
  );
  await flushPromises();
  painter.paint(metrics, imageFrame(image({ opacity: 0.25 })));
  painter.paint(metrics, imageFrame(image({ opacity: 0.75 })));

  expect(decodeAttempts).toBe(1);
  expect(context.drawnImages).toEqual([decodedImage, decodedImage]);
  expect(context.drawnImageOpacities).toEqual([0.25, 0.75]);
});

test("permanent image decode failure requests exactly that image after three total attempts", async () => {
  const context = new RecordingCanvasContext();
  const misses: string[][] = [];
  let attempts = 0;
  const painter = new CanvasSurfacePainter({
    decodeImage: async () => {
      attempts += 1;
      throw new Error("permanent decode failure");
    },
    onImagePayloadMiss: (ids) => misses.push([...ids]),
  });
  painter.attach(fakeCanvas(context), () => {});
  const frame = imageFrame(image({ id: "png:broken", dataBase64: "%%%%" }));

  for (let attempt = 0; attempt < MAX_IMAGE_DECODE_ATTEMPTS; attempt += 1) {
    painter.paint(metrics, frame);
    await flushPromises();
  }
  painter.paint(metrics, frame);
  painter.paint(metrics, frame);
  await flushPromises();

  expect(attempts).toBe(3);
  expect(misses).toEqual([["png:broken"]]);
  expect(context.drawnImages).toEqual([]);
});

test("simultaneous exhausted Canvas images coalesce into one deterministic request", async () => {
  const misses: string[][] = [];
  const painter = new CanvasSurfacePainter({
    decodeImage: async () => {
      throw new Error("permanent decode failure");
    },
    onImagePayloadMiss: (ids) => misses.push([...ids]),
  });
  painter.attach(fakeCanvas(new RecordingCanvasContext()), () => {});
  const frame = imageFrame(
    image({ id: "png:z", dataBase64: "Wg==" }),
    image({ id: "png:a", dataBase64: "QQ==" }),
  );

  for (let attempt = 0; attempt < MAX_IMAGE_DECODE_ATTEMPTS; attempt += 1) {
    painter.paint(metrics, frame);
    await flushPromises();
  }

  expect(misses).toEqual([["png:a", "png:z"]]);
});

test("equivalent payloads across distinct frames share one three-attempt budget", async () => {
  const misses: string[][] = [];
  let attempts = 0;
  const painter = new CanvasSurfacePainter({
    decodeImage: async () => {
      attempts += 1;
      throw new Error("permanent decode failure");
    },
    onImagePayloadMiss: (ids) => misses.push([...ids]),
  });
  painter.attach(fakeCanvas(new RecordingCanvasContext()), () => {});

  for (let frameIndex = 0; frameIndex < 5; frameIndex += 1) {
    painter.paint(
      metrics,
      imageFrame(
        image({
          id: "png:stable",
          dataBase64: "QUJD",
        }),
      ),
    );
    await flushPromises();
  }

  expect(attempts).toBe(3);
  expect(misses).toEqual([["png:stable"]]);
});

test("an empty-damage recovery frame applies one acknowledged payload generation", async () => {
  const context = new RecordingCanvasContext();
  const misses: string[][] = [];
  let attempts = 0;
  const decodedImage = { recovered: true } as unknown as CanvasImageSource;
  const painter = new CanvasSurfacePainter({
    decodeImage: async () => {
      attempts += 1;
      if (attempts <= MAX_IMAGE_DECODE_ATTEMPTS) {
        throw new Error("decode failed before resync");
      }
      return decodedImage;
    },
    onImagePayloadMiss: (ids) => misses.push([...ids]),
  });
  painter.attach(fakeCanvas(context), () => {});
  const initial = imageFrame(image({ id: "png:recover", dataBase64: "QUJD" }));

  for (let attempt = 0; attempt < MAX_IMAGE_DECODE_ATTEMPTS; attempt += 1) {
    painter.paint(metrics, initial);
    await flushPromises();
  }
  expect(misses).toEqual([["png:recover"]]);

  const resynced = imageFrame(image({ id: "png:recover", dataBase64: "QUJD" }));
  resynced.damage = {
    textRows: [],
    requiresFullTextRepaint: false,
    requiresFullGraphicsReplay: false,
  };
  painter.paint(metrics, resynced, resynced.damage, ["png:recover"]);
  await flushPromises();
  painter.paint(metrics, imageFrame(image({ id: "png:recover" })));

  expect(attempts).toBe(4);
  expect(misses).toEqual([["png:recover"]]);
  expect(context.drawnImages).toEqual([decodedImage]);
});

test("one identical recovery response opens only one new bounded retry generation", async () => {
  const misses: string[][] = [];
  let attempts = 0;
  const painter = new CanvasSurfacePainter({
    decodeImage: async () => {
      attempts += 1;
      throw new Error("permanent decode failure");
    },
    onImagePayloadMiss: (ids) => misses.push([...ids]),
  });
  painter.attach(fakeCanvas(new RecordingCanvasContext()), () => {});
  const frame = imageFrame(
    image({
      id: "png:bounded-recovery",
      dataBase64: "QUJD",
    }),
  );

  for (let attempt = 0; attempt < 5; attempt += 1) {
    painter.paint(metrics, frame);
    await flushPromises();
  }
  painter.paint(metrics, frame, undefined, ["png:bounded-recovery"]);
  await flushPromises();
  for (let attempt = 0; attempt < 5; attempt += 1) {
    painter.paint(metrics, frame);
    await flushPromises();
  }

  expect(attempts).toBe(2 * MAX_IMAGE_DECODE_ATTEMPTS);
  expect(misses).toEqual([["png:bounded-recovery"], ["png:bounded-recovery"]]);
});

test("payload-less visible Canvas misses report immediately and reset with the wire epoch", () => {
  const misses: string[][] = [];
  const painter = new CanvasSurfacePainter({
    decodeImage: async () => ({}) as CanvasImageSource,
    onImagePayloadMiss: (ids) => misses.push([...ids]),
  });
  painter.attach(fakeCanvas(new RecordingCanvasContext()), () => {});

  const firstEpoch = imageFrame(image({ id: "png:z" }), image({ id: "png:a" }));
  firstEpoch.epoch = 7;
  painter.paint(metrics, firstEpoch);
  painter.paint(metrics, firstEpoch);

  const nextEpoch = imageFrame(image({ id: "png:a" }));
  nextEpoch.epoch = 8;
  painter.paint(metrics, nextEpoch);

  expect(misses).toEqual([["png:a", "png:z"], ["png:a"]]);
});

test("Canvas retries image payload IDs rejected by partial admission", () => {
  const admissionAttempts: Array<{
    candidates: string[];
    accepted: string[];
  }> = [];
  const painter = new CanvasSurfacePainter({
    onImagePayloadMiss: (ids) => {
      const accepted =
        admissionAttempts.length === 0
          ? ids.filter((id) => id === "png:a")
          : [...ids];
      admissionAttempts.push({
        candidates: [...ids],
        accepted: [...accepted],
      });
      return accepted;
    },
  });
  painter.attach(fakeCanvas(new RecordingCanvasContext()), () => {});
  const frame = imageFrame(image({ id: "png:b" }), image({ id: "png:a" }));

  painter.paint(metrics, frame);
  painter.paint(metrics, frame);
  painter.paint(metrics, frame);

  expect(admissionAttempts).toEqual([
    {
      candidates: ["png:a", "png:b"],
      accepted: ["png:a"],
    },
    {
      candidates: ["png:b"],
      accepted: ["png:b"],
    },
  ]);
});

test("Canvas ignores missing payloads for unsupported or non-positive-area images", () => {
  const misses: string[][] = [];
  let attempts = 0;
  const painter = new CanvasSurfacePainter({
    decodeImage: async () => {
      attempts += 1;
      return {} as CanvasImageSource;
    },
    onImagePayloadMiss: (ids) => misses.push([...ids]),
  });
  painter.attach(fakeCanvas(new RecordingCanvasContext()), () => {});

  painter.paint(
    metrics,
    imageFrame(
      image({ id: "future", format: "future-format" }),
      image({ id: "zero-bounds", bounds: [0, 0, 0, 1] }),
      image({ id: "invisible", visibleBounds: [0, 0, 1, 0] }),
    ),
  );

  expect(attempts).toBe(0);
  expect(misses).toEqual([]);
});

test("Canvas renders supplied payloads whose image ids exceed the recovery limit", async () => {
  const context = new RecordingCanvasContext();
  const misses: string[][] = [];
  const decodedImage = { decoded: true } as unknown as CanvasImageSource;
  let attempts = 0;
  const painter = new CanvasSurfacePainter({
    decodeImage: async () => {
      attempts += 1;
      return decodedImage;
    },
    onImagePayloadMiss: (ids) => misses.push([...ids]),
  });
  painter.attach(fakeCanvas(context), () => {});
  const longId = `png:${"x".repeat(MAX_IMAGE_RECOVERY_ID_BYTES + 1)}`;

  painter.paint(
    metrics,
    imageFrame(
      image({
        id: longId,
        dataBase64: "QUJD",
      }),
    ),
  );
  await flushPromises();
  painter.paint(metrics, imageFrame(image({ id: longId })));

  expect(attempts).toBe(1);
  expect(context.drawnImages).toEqual([decodedImage]);
  expect(misses).toEqual([]);
});

test("Canvas retains a pending long-id decode across a payload-less repeat", async () => {
  const context = new RecordingCanvasContext();
  const misses: string[][] = [];
  const decodedImage = { decoded: true } as unknown as CanvasImageSource;
  let resolveDecode: ((image: CanvasImageSource) => void) | undefined;
  const decode = new Promise<CanvasImageSource>((resolve) => {
    resolveDecode = resolve;
  });
  const painter = new CanvasSurfacePainter({
    decodeImage: () => decode,
    onImagePayloadMiss: (ids) => misses.push([...ids]),
  });
  painter.attach(fakeCanvas(context), () => {});
  const longId = `png:${"x".repeat(MAX_IMAGE_RECOVERY_ID_BYTES + 1)}`;

  painter.paint(
    metrics,
    imageFrame(
      image({
        id: longId,
        dataBase64: "QUJD",
      }),
    ),
  );
  painter.paint(metrics, imageFrame(image({ id: longId })));
  resolveDecode?.(decodedImage);
  await flushPromises();
  painter.paint(metrics, imageFrame(image({ id: longId })));

  expect(context.drawnImages).toEqual([decodedImage]);
  expect(misses).toEqual([]);
});

test("Canvas bounds unresolved entries and sweeps disappeared image ids", () => {
  const misses: string[][] = [];
  const painter = new CanvasSurfacePainter({
    onImagePayloadMiss: (ids) => misses.push([...ids]),
  });
  painter.attach(fakeCanvas(new RecordingCanvasContext()), () => {});
  const images = Array.from(
    { length: MAX_UNRESOLVED_IMAGE_CACHE_ENTRIES + 1 },
    (_, index) => image({ id: `png:${String(index).padStart(4, "0")}` }),
  );
  const overflow = images.at(-1)!;

  painter.paint(metrics, imageFrame(...images));
  expect(misses).toHaveLength(1);
  expect(misses[0]).toHaveLength(MAX_UNRESOLVED_IMAGE_CACHE_ENTRIES);
  expect(misses[0]).not.toContain(overflow.id);

  painter.paint(metrics, imageFrame(overflow));
  expect(misses.at(-1)).toEqual([overflow.id]);
});

test("Canvas unresolved sweeping preserves successfully decoded image cache entries", async () => {
  const decodedImage = { decoded: true } as unknown as CanvasImageSource;
  let attempts = 0;
  const context = new RecordingCanvasContext();
  const painter = new CanvasSurfacePainter({
    decodeImage: async () => {
      attempts += 1;
      return decodedImage;
    },
  });
  painter.attach(fakeCanvas(context), () => {});

  painter.paint(
    metrics,
    imageFrame(
      image({
        id: "png:successful",
        dataBase64: "QUJD",
      }),
    ),
  );
  await flushPromises();
  painter.paint(metrics, imageFrame());
  painter.paint(metrics, imageFrame(image({ id: "png:successful" })));

  expect(attempts).toBe(1);
  expect(context.drawnImages).toEqual([decodedImage]);
});

const metrics: SurfaceMetrics = {
  columns: 4,
  rows: 2,
  cellWidth: 8,
  cellHeight: 18,
  style: normalizeWebHostTerminalStyle({}),
};

function image(overrides: Partial<HostWireImage> = {}): HostWireImage {
  return {
    id: "png:test",
    format: "png",
    bounds: [0, 0, 1, 1],
    visibleBounds: [0, 0, 1, 1],
    scalingMode: "stretch",
    ...overrides,
  };
}

function imageFrame(...images: HostWireImage[]): HostWireFrame {
  return {
    version: 4,
    width: 4,
    height: 2,
    styles: [null],
    rows: [[], []],
    images,
  };
}

function fakeCanvas(context: RecordingCanvasContext): HTMLCanvasElement {
  return {
    width: 32,
    height: 36,
    getContext: (kind: string) => (kind === "2d" ? context : null),
  } as unknown as HTMLCanvasElement;
}

class RecordingCanvasContext {
  globalCompositeOperation = "source-over";
  fillStyle: string | CanvasGradient | CanvasPattern = "";
  strokeStyle: string | CanvasGradient | CanvasPattern = "";
  font = "";
  textBaseline: CanvasTextBaseline = "alphabetic";
  globalAlpha = 1;
  readonly drawnImages: CanvasImageSource[] = [];
  readonly drawnImageOpacities: number[] = [];
  readonly textOpacities: number[] = [];
  readonly fillOpacities: number[] = [];
  readonly fills: number[][] = [];
  readonly textColors: (string | CanvasGradient | CanvasPattern)[] = [];
  readonly fillColors: (string | CanvasGradient | CanvasPattern)[] = [];

  setTransform(): void {}
  clearRect(): void {}
  fillRect(...bounds: number[]): void {
    this.fills.push(bounds);
    this.fillColors.push(this.fillStyle);
    this.fillOpacities.push(this.globalAlpha);
  }
  fillText(): void {
    this.textColors.push(this.fillStyle);
    this.textOpacities.push(this.globalAlpha);
  }
  save(): void {}
  beginPath(): void {}
  rect(): void {}
  clip(): void {}
  restore(): void {}
  stroke(): void {}
  moveTo(): void {}
  lineTo(): void {}
  setLineDash(): void {}

  drawImage(image: CanvasImageSource): void {
    this.drawnImages.push(image);
    this.drawnImageOpacities.push(this.globalAlpha);
  }
}

async function flushPromises(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
}
