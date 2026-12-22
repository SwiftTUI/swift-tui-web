import { expect, test } from "bun:test";

import {
  encodeAccessibilityActionMessage,
  encodeCapabilitiesControlMessage,
  encodeMouseInputMessage,
  encodePointerCapabilitiesControlMessage,
  encodeResyncControlMessage,
  type HostWireAccessibilityNode,
  type HostWireFrame,
  MAX_OUTSTANDING_IMAGE_RECOVERY_IDS,
  SUPPORTED_HOST_WIRE_VERSION,
  WebHostOutputDecoder,
  type WebHostOutputRecord,
} from "./HostWireTransport.ts";
import { transportFixture } from "./WebHostTestFixtures.ts";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

test("decoder reads shared host wire fixtures across chunk boundaries", () => {
  const decoder = new WebHostOutputDecoder();
  const fixture = transportFixture("host-wire-basic");
  const split = Math.floor(fixture.length / 2);

  expect(decoder.feed(encoder.encode(fixture.slice(0, split)))).toEqual([]);

  const records = decoder.feed(encoder.encode(fixture.slice(split)));
  expect(records).toHaveLength(1);
  expect(records[0]?.type).toBe("surface");

  const frame = surfaceFrame(records[0]);
  expect(frame.width).toBe(2);
  expect(frame.height).toBe(2);
  expect(frame.styles).toEqual([null]);
  expect(frame.rows[0]).toEqual([
    [0, "O", 1, 0],
    [1, "K", 1, 0],
  ]);
});

test("decoder returns multiple records from one stdout chunk", () => {
  const decoder = new WebHostOutputDecoder();
  const records = decoder.feed(
    encoder.encode(
      transportFixture("host-wire-basic") +
        "legacy text\n" +
        transportFixture("host-wire-styled"),
    ),
  );

  expect(records.map((record) => record.type)).toEqual([
    "surface",
    "text",
    "surface",
  ]);
  expect(records[1]).toEqual({ type: "text", text: "legacy text\n" });
  expect(surfaceFrame(records[2]).styles).toHaveLength(4);
});

test("decoder preserves typed image records", () => {
  const decoder = new WebHostOutputDecoder();
  const records = decoder.feed(
    encoder.encode(
      '\u001Esurface:{"version":4,"width":2,"height":1,"styles":[null],"rows":[[]],' +
        '"images":[{"id":"png:test","format":"png","bounds":[0,0,1,1],' +
        '"visibleBounds":[0,0,1,1],"scalingMode":"stretch","opacity":0.4,' +
        '"pixelSize":[1,1],' +
        '"dataBase64":"iVBORw=="}]}\n',
    ),
  );

  const frame = surfaceFrame(records[0]);
  expect(frame.images).toEqual([
    {
      id: "png:test",
      format: "png",
      bounds: [0, 0, 1, 1],
      visibleBounds: [0, 0, 1, 1],
      scalingMode: "stretch",
      opacity: 0.4,
      pixelSize: [1, 1],
      dataBase64: "iVBORw==",
    },
  ]);
});

test("decoder preserves presentation damage records", () => {
  const decoder = new WebHostOutputDecoder();
  const records = decoder.feed(
    encoder.encode(
      '\u001Esurface:{"version":4,"width":2,"height":2,"styles":[null],"rows":[[],[]],' +
        '"images":[],"damage":{"textRows":[[1,[[0,2]]]],' +
        '"requiresFullTextRepaint":false,"requiresFullGraphicsReplay":false}}\n',
    ),
  );

  const frame = surfaceFrame(records[0]);
  expect(frame.damage).toEqual({
    textRows: [[1, [[0, 2]]]],
    requiresFullTextRepaint: false,
    requiresFullGraphicsReplay: false,
  });
});

test("decoder accepts accessibility trees", () => {
  const decoder = new WebHostOutputDecoder();
  const records = decoder.feed(
    encoder.encode(
      '\u001Esurface:{"version":4,"sequence":9,"width":2,"height":1,' +
        '"styles":[null],"rows":[[]],' +
        '"accessibilityTree":[{"id":"root/button","parentId":"root","rect":[0,0,2,1],' +
        '"role":"button","label":"Save","hint":"Writes the file",' +
        '"cursorAnchor":[1,0],"isFocused":true},' +
        '{"id":"root/status","rect":[0,1,2,1],"role":"status","label":"Saved",' +
        '"liveRegion":"polite","isFocused":false}]}\n',
    ),
  );

  const frame = surfaceFrame(records[0]);
  expect(frame.version).toBe(4);
  expect(frame.sequence).toBe(9);
  expect(frame.accessibilityTree).toEqual([
    {
      id: "root/button",
      parentId: "root",
      rect: [0, 0, 2, 1],
      role: "button",
      label: "Save",
      hint: "Writes the file",
      cursorAnchor: [1, 0],
      isFocused: true,
    },
    {
      id: "root/status",
      rect: [0, 1, 2, 1],
      role: "status",
      label: "Saved",
      liveRegion: "polite",
      isFocused: false,
    },
  ]);
});

function accessibilityFrame(
  tree: unknown[],
  delta = false,
  styles: unknown[] = [null],
) {
  return encoder.encode(
    `\u001esurface:${JSON.stringify({
      version: 4,
      epoch: 1,
      width: 1,
      height: 1,
      styles,
      ...(delta
        ? { encoding: "delta", gen: 2, baselineGen: 1, deltaRows: [] }
        : { gen: 1, rows: [[]] }),
      accessibilityTree: tree,
    })}\n`,
  );
}

test("full and delta records refuse cyclic visible parent chains and recover", () => {
  const node = (id: unknown, parentId?: string) => ({
    id,
    parentId,
    role: "group",
    rect: [0, 0, 1, 1],
  });
  const valid = accessibilityFrame([
    node("a"),
    node("b", "a"),
    node("a", "b"),
    node("c", "missing"),
  ]);
  for (const tree of [
    [node("a", "a")],
    [node("a", "b"), node("b", "a")],
    [node("a", "a/b"), node([0, "/b"])],
    [{ ...node("a"), hidden: true }, node("b", "a"), node("a", "b")],
  ]) {
    for (const delta of [false, true]) {
      const output = new WebHostOutputDecoder();
      expect(output.feed(valid)[0]?.type).toBe("surface");
      const bad = accessibilityFrame(tree, delta);
      expect(output.feed(bad)).toEqual([
        { type: "text", text: decoder.decode(bad) },
      ]);
      expect(output.takeResyncRequest()).toEqual({ scope: "keyframe" });
      expect(output.feed(valid)[0]?.type).toBe("surface");
    }
  }
});

test("long forward parent chains validate iteratively", () => {
  const nodes = Array.from({ length: 16000 }, (_, index) => ({
    id: String(index),
    parentId: String(index + 1),
    role: "group",
    rect: [0, 0, 1, 1],
  }));
  const output = new WebHostOutputDecoder();
  expect(output.feed(accessibilityFrame(nodes))[0]?.type).toBe("surface");
  nodes.push({
    id: String(nodes.length),
    parentId: "0",
    role: "group",
    rect: [0, 0, 1, 1],
  });
  expect(output.feed(accessibilityFrame(nodes, true))[0]?.type).toBe("text");
});

test("full and delta style tables reject malformed known fields before retaining them", () => {
  const valid = accessibilityFrame([], false, [
    null,
    {
      fg: "red",
      bg: "white",
      em: 1,
      opacity: 0.5,
      underline: { pattern: "dash", color: "yellow" },
      strikethrough: { pattern: "future" },
      future: [1],
    },
  ]);
  for (const bad of [["red"], 0, { color: "red" }, null]) {
    for (const style of [
      { fg: bad },
      { bg: bad },
      { underline: { pattern: bad } },
      { strikethrough: { pattern: "solid", color: bad } },
    ]) {
      for (const delta of [false, true]) {
        const output = new WebHostOutputDecoder();
        expect(output.feed(valid)[0]?.type).toBe("surface");
        const bytes = accessibilityFrame([], delta, [style]);
        expect(output.feed(bytes)).toEqual([
          { type: "text", text: decoder.decode(bytes) },
        ]);
        expect(output.takeResyncRequest()).toEqual({ scope: "keyframe" });
        expect(output.feed(valid)[0]?.type).toBe("surface");
      }
    }
  }
});

test("full and delta trees expand nested paths within each record and keep literal nodes", () => {
  const output = new WebHostOutputDecoder();
  const group = { role: "group", rect: [0, 0, 1, 1] } satisfies Pick<
    HostWireAccessibilityNode,
    "role" | "rect"
  >;
  const control = {
    ...group,
    role: "button",
    actionTarget: "opaque#1",
    actions: ["activate"],
    properties: { labelledBy: ["label"] },
  } satisfies Omit<HostWireAccessibilityNode, "id">;
  for (const delta of [false, true]) {
    const root = delta ? "new" : "original";
    const parent = `${root}/é/🪴`;
    const suffix = "/a%2Fb/e\u0301//";
    const label = { ...group, id: "label", parentId: root };
    const bytes = accessibilityFrame(
      [
        { ...group, id: root },
        { ...group, id: [0, "/é/🪴"] },
        label,
        { ...control, id: [1, suffix] },
        { ...group, id: [0, "/"] },
      ],
      delta,
    );
    const split = bytes.indexOf(0xf0) + 1;
    expect(output.feed(bytes.subarray(0, split))).toEqual([]);
    const frame = surfaceFrame(output.feed(bytes.subarray(split))[0]);
    expect(frame.accessibilityTree).toEqual([
      { ...group, id: root },
      { ...group, id: parent, parentId: root },
      label,
      { ...control, id: parent + suffix, parentId: parent },
      { ...group, id: `${root}/`, parentId: root },
    ]);
  }
});

test("invalid relative paths request one repair without committing a partial frame", () => {
  const group = { role: "group", rect: [0, 0, 1, 1] };
  const root = { ...group, id: "root" };
  const child = { ...group, id: [0, "/child"] };
  const full = accessibilityFrame([root, child]);
  const delta = accessibilityFrame([root, child], true);
  for (const bad of [
    { id: [] },
    { id: [0] },
    { id: [0, "/a", "extra"] },
    { id: [-1, "/a"] },
    { id: [0.5, "/a"] },
    { id: ["0", "/a"] },
    { id: [Number.MAX_SAFE_INTEGER + 1, "/a"] },
    { id: [2, "/self"] },
    { id: [3, "/forward"] },
    { id: [0, null] },
    { id: [0, ["/a"]] },
    { id: [0, ""] },
    { id: [0, "no slash"] },
    { id: [0, "/a"], parentId: "root" },
    { id: [0, "/a"], parentId: null },
    { id: "literal", parentId: 0 },
    { id: [1, "/valid"], role: null },
  ]) {
    const output = new WebHostOutputDecoder();
    const baseline = surfaceFrame(output.feed(full)[0]);
    const tree = [root, child, { ...group, ...bad }, root];
    for (const isDelta of [true, false]) {
      const malformed = accessibilityFrame(tree, isDelta);
      expect(output.feed(malformed)).toEqual([
        { type: "text", text: decoder.decode(malformed) },
      ]);
    }
    expect(output.takeResyncRequest()).toEqual({ scope: "keyframe" });
    expect(output.feed(delta)).toEqual([
      { type: "surfaceDropped", reason: "staleBaseline" },
    ]);
    expect(output.takeResyncRequest()).toBeUndefined();
    expect(baseline.accessibilityTree?.[1]?.id).toBe("root/child");
    expect(output.feed(full)[0]?.type).toBe("surface");
    expect(output.feed(delta)[0]?.type).toBe("surface");
  }
});

test("a delta cannot resolve its first relative ID against the retained tree", () => {
  const output = new WebHostOutputDecoder();
  const group = { role: "group", rect: [0, 0, 1, 1] };
  output.feed(accessibilityFrame([{ ...group, id: "root" }]));
  const orphan = accessibilityFrame([{ ...group, id: [0, "/child"] }], true);
  expect(output.feed(orphan)[0]?.type).toBe("text");
  expect(output.takeResyncRequest()).toEqual({ scope: "keyframe" });
});

test("decoder accepts imperative accessibility announcements", () => {
  const decoder = new WebHostOutputDecoder();
  const records = decoder.feed(
    encoder.encode(
      '\u001Esurface:{"version":4,"width":2,"height":1,"styles":[null],"rows":[[]],' +
        '"accessibilityAnnouncements":[{"message":"Saved","politeness":"assertive"},' +
        '{"message":"Queued","politeness":"polite"}]}\n',
    ),
  );

  const frame = surfaceFrame(records[0]);
  expect(frame.accessibilityAnnouncements).toEqual([
    { message: "Saved", politeness: "assertive" },
    { message: "Queued", politeness: "polite" },
  ]);
});

test("decoder preserves structurally valid unknown wire tokens for consumer normalization", () => {
  const decoder = new WebHostOutputDecoder();
  const records = decoder.feed(
    encoder.encode(transportFixture("host-wire-open-world-tokens")),
  );

  expect(records).toHaveLength(1);
  const frame = surfaceFrame(records[0]);
  expect(frame.rows[0]).toEqual([[0, "A", 1, 0]]);
  expect(frame.focusIndicator?.semantics).toBe("future-focus");
  expect(frame.accessibilityTree?.[0]?.liveRegion).toBe("future-live");
  expect(frame.accessibilityAnnouncements?.[0]?.politeness).toBe(
    "future-politeness",
  );
  expect(frame.images?.[0]?.format).toBe("future-format");
  expect(frame.images?.[0]?.scalingMode).toBe("future-scaling");
});

test("decoder rejects malformed accessibility trees as diagnostic text", () => {
  const decoder = new WebHostOutputDecoder();
  const line =
    '\u001Esurface:{"version":4,"width":2,"height":1,"styles":[null],"rows":[[]],' +
    '"accessibilityTree":[{"id":"missing-rect","role":"button"}]}\n';

  expect(decoder.feed(encoder.encode(line))).toEqual([
    {
      type: "text",
      text: line,
    },
  ]);
});

test("decoder keeps malformed surface output visible as text", () => {
  const decoder = new WebHostOutputDecoder();
  const records = decoder.feed(
    encoder.encode('\u001Esurface:{"version":4,"width":2}\n'),
  );

  expect(records).toEqual([
    {
      type: "text",
      text: '\u001Esurface:{"version":4,"width":2}\n',
    },
  ]);
});

test("decoder reads typed clipboard records", () => {
  const decoder = new WebHostOutputDecoder();
  const records = decoder.feed(
    encoder.encode('\u001Eclipboard:{"text":"copy \\"this\\""}\n'),
  );

  expect(records).toEqual([
    {
      type: "clipboard",
      text: 'copy "this"',
    },
  ]);
});

test("decoder reads typed runtime issue records", () => {
  const decoder = new WebHostOutputDecoder();
  const records = decoder.feed(
    encoder.encode(
      '\u001EruntimeIssue:{"severity":"warning","code":"toolbar.unhostedItems",' +
        '"message":"Toolbar item was not rendered",' +
        '"description":"SwiftTUI runtime warning [toolbar.unhostedItems] Toolbar item was not rendered",' +
        '"origin":"app","identity":"root/body","viewType":"App.Body"}\n',
    ),
  );

  expect(records).toEqual([
    {
      type: "runtimeIssue",
      issue: {
        severity: "warning",
        code: "toolbar.unhostedItems",
        message: "Toolbar item was not rendered",
        description:
          "SwiftTUI runtime warning [toolbar.unhostedItems] Toolbar item was not rendered",
        origin: "app",
        identity: "root/body",
        viewType: "App.Body",
      },
    },
  ]);
});

test("decoder keeps malformed runtime issue records visible as text", () => {
  const decoder = new WebHostOutputDecoder();
  const line =
    '\u001EruntimeIssue:{"severity":"warning","code":"toolbar.unhostedItems",' +
    '"message":7,' +
    '"description":"SwiftTUI runtime warning [toolbar.unhostedItems] Toolbar item was not rendered"}\n';

  expect(decoder.feed(encoder.encode(line))).toEqual([
    {
      type: "text",
      text: line,
    },
  ]);
});

test("decoder reads typed frame diagnostic records", () => {
  const decoder = new WebHostOutputDecoder();
  const records = decoder.feed(
    encoder.encode(
      '\u001EframeDiagnostic:{"format":"swift-tui-frame-diagnostics-v1",' +
        '"header":["frame","total_ms"],"fields":["7","14.20"]}\n',
    ),
  );

  expect(records).toEqual([
    {
      type: "frameDiagnostic",
      diagnostic: {
        format: "swift-tui-frame-diagnostics-v1",
        header: ["frame", "total_ms"],
        fields: ["7", "14.20"],
      },
    },
  ]);
});

test("decoder keeps malformed frame diagnostic records visible as text", () => {
  const decoder = new WebHostOutputDecoder();
  const line =
    '\u001EframeDiagnostic:{"format":"swift-tui-frame-diagnostics-v1",' +
    '"header":["frame"],"fields":[7]}\n';

  expect(decoder.feed(encoder.encode(line))).toEqual([
    {
      type: "text",
      text: line,
    },
  ]);
});

test("decoder materializes delta surface frames from a full baseline", () => {
  const decoder = new WebHostOutputDecoder();
  const records = decoder.feed(
    encoder.encode(
      '\u001Esurface:{"version":4,"width":2,"height":2,"styles":[null],' +
        '"rows":[[[0,"A",1,0]],[[0,"B",1,0]]],"images":[]}\n' +
        '\u001Esurface:{"version":4,"encoding":"delta","width":2,"height":2,' +
        '"sequence":7,"styles":[null],"deltaRows":[[1,[[0,"C",1,0]]]],"images":[],' +
        '"damage":{"textRows":[[1,[[0,1]]]],' +
        '"requiresFullTextRepaint":false,"requiresFullGraphicsReplay":false}}\n',
    ),
  );

  expect(records.map((record) => record.type)).toEqual(["surface", "surface"]);
  expect(surfaceFrame(records[1])).toEqual({
    version: 4,
    sequence: 7,
    width: 2,
    height: 2,
    styles: [null],
    rows: [[[0, "A", 1, 0]], [[0, "C", 1, 0]]],
    images: [],
    damage: {
      textRows: [[1, [[0, 1]]]],
      requiresFullTextRepaint: false,
      requiresFullGraphicsReplay: false,
    },
  });
});

test("each delta replaces the presented drag targets, including when omitted", () => {
  const decoder = new WebHostOutputDecoder();
  const feed = (record: object) =>
    surfaceFrame(
      decoder.feed(
        encoder.encode(`\u001esurface:${JSON.stringify(record)}\n`),
      )[0],
    );
  const base = { width: 2, height: 1, styles: [null] };
  feed({ ...base, version: 4, rows: [], dragRegions: [[0, 0, 1, 1]] });
  const delta = { ...base, version: 4, encoding: "delta", deltaRows: [] };
  expect(feed({ ...delta, dragRegions: [[1, 0, 1, 1]] }).dragRegions).toEqual([
    [1, 0, 1, 1],
  ]);
  expect(feed(delta).dragRegions).toBeUndefined();
});

test("delta frames update image opacity without repeating payload bytes", () => {
  const decoder = new WebHostOutputDecoder();
  const records = decoder.feed(
    encoder.encode(
      '\u001Esurface:{"version":4,"width":1,"height":1,"styles":[null],' +
        '"rows":[[[0," ",1,0]]],"images":[{"id":"png:same","format":"png",' +
        '"bounds":[0,0,1,1],"visibleBounds":[0,0,1,1],' +
        '"scalingMode":"stretch","opacity":0.2,"dataBase64":"eA=="}]}\n' +
        '\u001Esurface:{"version":4,"encoding":"delta","width":1,"height":1,' +
        '"styles":[null],"deltaRows":[],"images":[{"id":"png:same",' +
        '"format":"png","bounds":[0,0,1,1],"visibleBounds":[0,0,1,1],' +
        '"scalingMode":"stretch","opacity":0.8}]}\n',
    ),
  );

  const image = surfaceFrame(records[1]).images?.[0];
  expect(image?.opacity).toBe(0.8);
  expect(image?.dataBase64).toBeUndefined();
});

test("decoder splices an appended style table onto its retained one", () => {
  const decoder = new WebHostOutputDecoder();
  const records = decoder.feed(
    encoder.encode(
      '\u001Esurface:{"version":4,"epoch":5,"gen":1,"width":2,"height":1,' +
        '"styles":[null,{"fg":"#FF0000FF"}],' +
        '"rows":[[[0,"A",1,1],[1,"B",1,0]]],"images":[]}\n' +
        // Negotiated append shape: `stylesBase` names the end of the retained
        // table, and `styles` carries only what this record added.
        '\u001Esurface:{"version":4,"encoding":"delta","epoch":5,"gen":2,' +
        '"baselineGen":1,"width":2,"height":1,"stylesBase":2,' +
        '"styles":[{"fg":"#0000FFFF"}],' +
        '"deltaRows":[[0,[[0,"C",1,2],[1,"D",1,1]]]],"images":[]}\n',
    ),
  );

  expect(records.map((record) => record.type)).toEqual(["surface", "surface"]);
  const frame = surfaceFrame(records[1]);
  expect(frame.styles).toEqual([
    null,
    { fg: "#FF0000FF" },
    { fg: "#0000FFFF" },
  ]);
  // Style index 2 is the appended entry and index 1 is the retained one, so a
  // wrong splice offset would repaint both cells in the wrong colour.
  expect(frame.rows).toEqual([
    [
      [0, "C", 1, 2],
      [1, "D", 1, 1],
    ],
  ]);
});

test("decoder refuses an appended style table whose base does not match", () => {
  const decoder = new WebHostOutputDecoder();
  const records = decoder.feed(
    encoder.encode(
      '\u001Esurface:{"version":4,"epoch":6,"gen":1,"width":1,"height":1,' +
        '"styles":[null,{"fg":"#FF0000FF"}],' +
        '"rows":[[[0,"A",1,1]]],"images":[]}\n' +
        // A base of 1 claims the retained table has one entry; it has two.
        // Splicing anyway would silently paint every cell in the wrong style.
        '\u001Esurface:{"version":4,"encoding":"delta","epoch":6,"gen":2,' +
        '"baselineGen":1,"width":1,"height":1,"stylesBase":1,' +
        '"styles":[{"fg":"#0000FFFF"}],' +
        '"deltaRows":[[0,[[0,"C",1,2]]]],"images":[]}\n',
    ),
  );

  expect(records.map((record) => record.type)).toEqual([
    "surface",
    "surfaceDropped",
  ]);
});

test("decoder rebaselines a full frame received after a delta", () => {
  const decoder = new WebHostOutputDecoder();
  const records = decoder.feed(
    encoder.encode(
      '\u001Esurface:{"version":4,"width":2,"height":1,' +
        '"styles":[null,{"fg":"#FF0000FF"},{"fg":"#0000FFFF"}],' +
        '"rows":[[[0,"A",1,1],[1,"B",1,2]]],"images":[]}\n' +
        '\u001Esurface:{"version":4,"encoding":"delta","width":2,"height":1,' +
        '"sequence":2,"styles":[null,{"fg":"#FF0000FF"},{"fg":"#0000FFFF"}],' +
        '"deltaRows":[[0,[[0,"C",1,2],[1,"D",1,1]]]],"images":[]}\n' +
        '\u001Esurface:{"version":4,"width":2,"height":1,"sequence":3,' +
        '"styles":[null,{"fg":"#0000FFFF"},{"fg":"#FF0000FF"}],' +
        '"rows":[[[0,"E",1,1],[1,"F",1,2]]],"images":[]}\n' +
        '\u001Esurface:{"version":4,"encoding":"delta","width":2,"height":1,' +
        '"sequence":4,"styles":[null,{"fg":"#0000FFFF"},{"fg":"#FF0000FF"}],' +
        '"deltaRows":[[0,[[0,"G",1,2],[1,"H",1,1]]]],"images":[]}\n',
    ),
  );

  expect(records.map((record) => record.type)).toEqual([
    "surface",
    "surface",
    "surface",
    "surface",
  ]);
  expect(surfaceFrame(records[3])).toMatchObject({
    sequence: 4,
    styles: [null, { fg: "#0000FFFF" }, { fg: "#FF0000FF" }],
    rows: [
      [
        [0, "G", 1, 2],
        [1, "H", 1, 1],
      ],
    ],
  });
});

test("decoder dedupes stale-baseline resync until a keyframe recovers", () => {
  const decoder = new WebHostOutputDecoder();
  const records = decoder.feed(
    encoder.encode(
      "\u001Esurface:" +
        JSON.stringify({
          version: 4,
          epoch: 17,
          gen: 1,
          width: 2,
          height: 1,
          styles: [null],
          rows: [[[0, "A", 1, 0]]],
        }) +
        "\n" +
        "\u001Esurface:" +
        JSON.stringify({
          version: 4,
          encoding: "delta",
          epoch: 17,
          gen: 3,
          baselineGen: 2,
          width: 2,
          height: 1,
          styles: [null],
          deltaRows: [[0, [[0, "stale", 1, 0]]]],
        }) +
        "\n",
    ),
  );

  expect(records.map((record) => record.type)).toEqual([
    "surface",
    "surfaceDropped",
  ]);
  expect(records[1]).toEqual({
    type: "surfaceDropped",
    reason: "staleBaseline",
  });
  expect(decoder.takeResyncRequest()).toEqual({ scope: "keyframe" });
  expect(decoder.takeResyncRequest()).toBeUndefined();

  const repeatedDrop = decoder.feed(
    encoder.encode(
      "\u001Esurface:" +
        JSON.stringify({
          version: 4,
          encoding: "delta",
          epoch: 17,
          gen: 3,
          baselineGen: 2,
          width: 2,
          height: 1,
          styles: [null],
          deltaRows: [[0, [[0, "still-stale", 1, 0]]]],
        }) +
        "\n",
    ),
  );
  expect(repeatedDrop).toEqual([
    { type: "surfaceDropped", reason: "staleBaseline" },
  ]);
  expect(decoder.takeResyncRequest()).toBeUndefined();

  const recovery = decoder.feed(
    encoder.encode(
      "\u001Esurface:" +
        JSON.stringify({
          version: 4,
          epoch: 17,
          gen: 4,
          width: 2,
          height: 1,
          styles: [null],
          rows: [[[0, "B", 1, 0]]],
        }) +
        "\n" +
        "\u001Esurface:" +
        JSON.stringify({
          version: 4,
          encoding: "delta",
          epoch: 17,
          gen: 5,
          baselineGen: 4,
          width: 2,
          height: 1,
          styles: [null],
          deltaRows: [[0, [[0, "C", 1, 0]]]],
        }) +
        "\n",
    ),
  );

  expect(recovery.map((record) => record.type)).toEqual(["surface", "surface"]);
  expect(surfaceFrame(recovery[0])).toMatchObject({
    epoch: 17,
    gen: 4,
    rows: [[[0, "B", 1, 0]]],
  });
  expect(surfaceFrame(recovery[1])).toMatchObject({
    epoch: 17,
    gen: 5,
    rows: [[[0, "C", 1, 0]]],
  });
  expect(decoder.takeResyncRequest()).toBeUndefined();

  const nextLoss = decoder.feed(
    encoder.encode(
      "\u001Esurface:" +
        JSON.stringify({
          version: 4,
          encoding: "delta",
          epoch: 17,
          gen: 7,
          baselineGen: 6,
          width: 2,
          height: 1,
          styles: [null],
          deltaRows: [[0, [[0, "new-loss", 1, 0]]]],
        }) +
        "\n",
    ),
  );
  expect(nextLoss).toEqual([
    { type: "surfaceDropped", reason: "staleBaseline" },
  ]);
  expect(decoder.takeResyncRequest()).toEqual({ scope: "keyframe" });
});

test("decoder coalesces deterministic per-epoch image resync without request storms", () => {
  const decoder = new WebHostOutputDecoder();
  decoder.feed(
    encoder.encode(
      "\u001Esurface:" +
        JSON.stringify({
          version: 4,
          epoch: 31,
          gen: 1,
          width: 2,
          height: 1,
          styles: [null],
          rows: [[]],
        }) +
        "\n",
    ),
  );

  decoder.requestImagePayloads(["png:z", "png:a", "png:z", ""]);
  decoder.requestImagePayloads(["png:a", "png:m"]);
  expect(decoder.takeResyncRequest()).toEqual({
    scope: "images",
    ids: ["png:a", "png:m", "png:z"],
  });
  expect(decoder.takeResyncRequest()).toBeUndefined();

  decoder.requestImagePayloads(["png:a", "png:z"]);
  expect(decoder.takeResyncRequest()).toBeUndefined();
});

test("decoder keeps keyframe and image recovery independently pending", () => {
  const decoder = new WebHostOutputDecoder();
  decoder.feed(
    encoder.encode(
      "\u001Esurface:" +
        JSON.stringify({
          version: 4,
          epoch: 32,
          gen: 1,
          width: 2,
          height: 1,
          styles: [null],
          rows: [[]],
        }) +
        "\n" +
        "\u001Esurface:" +
        JSON.stringify({
          version: 4,
          encoding: "delta",
          epoch: 32,
          gen: 3,
          baselineGen: 2,
          width: 2,
          height: 1,
          styles: [null],
          deltaRows: [],
        }) +
        "\n",
    ),
  );
  decoder.requestImagePayloads(["png:b", "png:a"]);

  expect(decoder.takeResyncRequest()).toEqual({ scope: "keyframe" });
  expect(decoder.takeResyncRequest()).toEqual({
    scope: "images",
    ids: ["png:a", "png:b"],
  });
  expect(decoder.takeResyncRequest()).toBeUndefined();
});

test("decoder clears only payload-arrived image ids and resets outstanding ids on epoch change", () => {
  const decoder = new WebHostOutputDecoder();
  const initial = decoder.feed(
    encoder.encode(
      "\u001Esurface:" +
        JSON.stringify({
          version: 4,
          epoch: 40,
          gen: 1,
          width: 2,
          height: 1,
          styles: [null],
          rows: [[]],
        }) +
        "\n",
    ),
  );
  expect(decoder.prepareToPresentSurface(surfaceFrame(initial[0]))).toEqual([]);
  decoder.requestImagePayloads(["png:a", "png:b"]);
  expect(decoder.takeResyncRequest()).toMatchObject({ scope: "images" });

  const payloadArrival = decoder.feed(
    encoder.encode(
      "\u001Esurface:" +
        JSON.stringify({
          version: 4,
          epoch: 40,
          gen: 2,
          width: 2,
          height: 1,
          styles: [null],
          rows: [[]],
          images: [
            {
              id: "png:a",
              format: "png",
              bounds: [0, 0, 1, 1],
              visibleBounds: [0, 0, 1, 1],
              scalingMode: "stretch",
              dataBase64: "QUJD",
            },
            {
              id: "png:b",
              format: "png",
              bounds: [1, 0, 1, 1],
              visibleBounds: [1, 0, 1, 1],
              scalingMode: "stretch",
            },
          ],
        }) +
        "\n",
    ),
  );
  expect(
    decoder.prepareToPresentSurface(surfaceFrame(payloadArrival[0])),
  ).toEqual(["png:a"]);
  decoder.requestImagePayloads(["png:a", "png:b"]);
  expect(decoder.takeResyncRequest()).toEqual({
    scope: "images",
    ids: ["png:a"],
  });

  const nextEpoch = decoder.feed(
    encoder.encode(
      "\u001Esurface:" +
        JSON.stringify({
          version: 4,
          epoch: 41,
          gen: 1,
          width: 2,
          height: 1,
          styles: [null],
          rows: [[]],
        }) +
        "\n",
    ),
  );
  expect(decoder.prepareToPresentSurface(surfaceFrame(nextEpoch[0]))).toEqual(
    [],
  );
  decoder.requestImagePayloads(["png:b"]);
  expect(decoder.takeResyncRequest()).toEqual({
    scope: "images",
    ids: ["png:b"],
  });
});

test("one image repair deduplicates payloads, preserves a miss, and releases a disappeared ID", () => {
  const decoder = new WebHostOutputDecoder();
  const frame: HostWireFrame = {
    version: 4,
    epoch: 44,
    gen: 1,
    width: 2,
    height: 1,
    styles: [null],
    rows: [[]],
  };
  const image = {
    id: "png:a",
    format: "png" as const,
    bounds: [0, 0, 1, 1] as [number, number, number, number],
    visibleBounds: [0, 0, 1, 1] as [number, number, number, number],
    scalingMode: "stretch" as const,
  };
  decoder.prepareToPresentSurface(frame);
  decoder.requestImagePayloads(["png:a"]);
  expect(decoder.takeResyncRequest()).toEqual({
    scope: "images",
    ids: ["png:a"],
  });
  expect(
    decoder.prepareToPresentSurface({ ...frame, images: [image] }),
  ).toEqual([]);
  decoder.requestImagePayloads(["png:a"]);
  expect(decoder.takeResyncRequest()).toBeUndefined();
  expect(
    decoder.prepareToPresentSurface({
      ...frame,
      images: [
        image,
        { ...image, dataBase64: "QUJD" },
        { ...image, dataBase64: "QUJD" },
      ],
    }),
  ).toEqual(["png:a"]);
  decoder.requestImagePayloads(["png:a"]);
  expect(decoder.takeResyncRequest()).toEqual({
    scope: "images",
    ids: ["png:a"],
  });
  expect(decoder.prepareToPresentSurface(frame)).toEqual([]);
  decoder.requestImagePayloads(["png:a"]);
  expect(decoder.takeResyncRequest()).toEqual({
    scope: "images",
    ids: ["png:a"],
  });
});

test("decoder bounds outstanding image recovery and sweeps disappeared ids", () => {
  const decoder = new WebHostOutputDecoder();
  const visible = decoder.feed(
    encoder.encode(
      "\u001Esurface:" +
        JSON.stringify({
          version: 4,
          epoch: 45,
          gen: 1,
          width: 2,
          height: 1,
          styles: [null],
          rows: [[]],
          images: [
            {
              id: "png:gone",
              format: "png",
              bounds: [0, 0, 1, 1],
              visibleBounds: [0, 0, 1, 1],
              scalingMode: "stretch",
            },
          ],
        }) +
        "\n",
    ),
  );
  decoder.prepareToPresentSurface(surfaceFrame(visible[0]));

  const ids = Array.from(
    { length: MAX_OUTSTANDING_IMAGE_RECOVERY_IDS + 2 },
    (_, index) => `png:${String(index).padStart(4, "0")}`,
  );
  decoder.requestImagePayloads(["png:gone", ...ids]);
  const bounded = decoder.takeResyncRequest();
  expect(bounded?.scope).toBe("images");
  expect(bounded?.scope === "images" ? bounded.ids : []).toHaveLength(
    MAX_OUTSTANDING_IMAGE_RECOVERY_IDS,
  );

  const disappeared = decoder.feed(
    encoder.encode(
      "\u001Esurface:" +
        JSON.stringify({
          version: 4,
          epoch: 45,
          gen: 2,
          width: 2,
          height: 1,
          styles: [null],
          rows: [[]],
          images: [],
        }) +
        "\n",
    ),
  );
  decoder.prepareToPresentSurface(surfaceFrame(disappeared[0]));
  decoder.requestImagePayloads(["png:gone"]);

  expect(decoder.takeResyncRequest()).toEqual({
    scope: "images",
    ids: ["png:gone"],
  });
});

test("decoder requeues failed keyframe and image resync deliveries independently", () => {
  const decoder = new WebHostOutputDecoder();
  decoder.feed(
    encoder.encode(
      "\u001Esurface:" +
        JSON.stringify({
          version: 4,
          encoding: "delta",
          epoch: 51,
          gen: 2,
          baselineGen: 1,
          width: 2,
          height: 1,
          styles: [null],
          deltaRows: [],
        }) +
        "\n",
    ),
  );
  decoder.requestImagePayloads(["png:missing"]);

  const keyframe = decoder.takeResyncRequest();
  const images = decoder.takeResyncRequest();
  expect(keyframe).toEqual({ scope: "keyframe" });
  expect(images).toEqual({ scope: "images", ids: ["png:missing"] });
  decoder.resyncRequestDeliveryFailed(keyframe!);
  decoder.resyncRequestDeliveryFailed(images!);

  expect(decoder.takeResyncRequest()).toEqual({ scope: "keyframe" });
  expect(decoder.takeResyncRequest()).toEqual({
    scope: "images",
    ids: ["png:missing"],
  });
});

test("decoder refuses a partial delivery stamp tuple and requests resync", () => {
  const decoder = new WebHostOutputDecoder();
  const records = decoder.feed(
    encoder.encode(
      "\u001Esurface:" +
        JSON.stringify({
          version: 4,
          epoch: 23,
          gen: 1,
          width: 2,
          height: 1,
          styles: [null],
          rows: [[[0, "A", 1, 0]]],
        }) +
        "\n" +
        "\u001Esurface:" +
        JSON.stringify({
          version: 4,
          encoding: "delta",
          epoch: 23,
          baselineGen: 1,
          width: 2,
          height: 1,
          styles: [null],
          deltaRows: [[0, [[0, "B", 1, 0]]]],
        }) +
        "\n",
    ),
  );

  expect(records.map((record) => record.type)).toEqual([
    "surface",
    "surfaceDropped",
  ]);
  expect(records[1]).toEqual({
    type: "surfaceDropped",
    reason: "staleBaseline",
  });
  expect(decoder.takeResyncRequest()).toEqual({ scope: "keyframe" });
});

test("decoder preserves legacy unstamped delta behavior", () => {
  const decoder = new WebHostOutputDecoder();
  const records = decoder.feed(
    encoder.encode(
      '\u001Esurface:{"version":4,"width":2,"height":1,"styles":[null],' +
        '"rows":[[[0,"A",1,0]]]}\n' +
        '\u001Esurface:{"version":4,"encoding":"delta","width":2,"height":1,' +
        '"styles":[null],"deltaRows":[[0,[[0,"B",1,0]]]]}\n',
    ),
  );

  expect(records.map((record) => record.type)).toEqual(["surface", "surface"]);
  expect(surfaceFrame(records[1]).rows).toEqual([[[0, "B", 1, 0]]]);
  expect(decoder.takeResyncRequest()).toBeUndefined();
});

test("decoder drops a delta received before any full baseline", () => {
  const decoder = new WebHostOutputDecoder();
  const line =
    '\u001Esurface:{"version":4,"encoding":"delta","width":2,"height":2,' +
    '"styles":[null],"deltaRows":[[1,[[0,"C",1,0]]]],"images":[]}\n';

  expect(decoder.feed(encoder.encode(line))).toEqual([
    {
      type: "surfaceDropped",
      reason: "noBaseline",
    },
  ]);
  expect(decoder.takeResyncRequest()).toBeUndefined();
});

test("decoder requests a keyframe for a stamped delta received without a baseline", () => {
  const decoder = new WebHostOutputDecoder();
  const line =
    "\u001Esurface:" +
    JSON.stringify({
      version: 4,
      encoding: "delta",
      epoch: 9,
      gen: 2,
      baselineGen: 1,
      width: 2,
      height: 1,
      styles: [null],
      deltaRows: [[0, [[0, "B", 1, 0]]]],
    }) +
    "\n";

  expect(decoder.feed(encoder.encode(line))).toEqual([
    {
      type: "surfaceDropped",
      reason: "noBaseline",
    },
  ]);
  expect(decoder.takeResyncRequest()).toEqual({ scope: "keyframe" });
});

test("decoder drops a delta whose dimensions have no compatible baseline", () => {
  const decoder = new WebHostOutputDecoder();
  const baseline =
    '\u001Esurface:{"version":4,"width":2,"height":2,"styles":[null],' +
    '"rows":[[[0,"A",1,0]],[[0,"B",1,0]]]}\n';
  const delta =
    '\u001Esurface:{"version":4,"encoding":"delta","width":3,"height":2,' +
    '"styles":[null],"deltaRows":[[1,[[0,"C",1,0]]]],"images":[]}\n';

  const records = decoder.feed(encoder.encode(baseline + delta));

  expect(records).toEqual([
    {
      type: "surface",
      frame: {
        version: 4,
        width: 2,
        height: 2,
        styles: [null],
        rows: [[[0, "A", 1, 0]], [[0, "B", 1, 0]]],
      },
    },
    {
      type: "surfaceDropped",
      reason: "noBaseline",
    },
  ]);
  expect(decoder.takeResyncRequest()).toBeUndefined();
});

test("decoder requests a keyframe when a stamped delta has incompatible dimensions", () => {
  const decoder = new WebHostOutputDecoder();
  const baseline =
    "\u001Esurface:" +
    JSON.stringify({
      version: 4,
      epoch: 11,
      gen: 1,
      width: 2,
      height: 1,
      styles: [null],
      rows: [[[0, "A", 1, 0]]],
    }) +
    "\n";
  const delta =
    "\u001Esurface:" +
    JSON.stringify({
      version: 4,
      encoding: "delta",
      epoch: 11,
      gen: 2,
      baselineGen: 1,
      width: 3,
      height: 1,
      styles: [null],
      deltaRows: [[0, [[0, "B", 1, 0]]]],
    }) +
    "\n";

  const records = decoder.feed(encoder.encode(baseline + delta));

  expect(records.map((record) => record.type)).toEqual([
    "surface",
    "surfaceDropped",
  ]);
  expect(records[1]).toEqual({
    type: "surfaceDropped",
    reason: "noBaseline",
  });
  expect(decoder.takeResyncRequest()).toEqual({ scope: "keyframe" });
});

test("decoder refuses delta surface output with out-of-range row indexes", () => {
  const decoder = new WebHostOutputDecoder();
  const baseline =
    '\u001Esurface:{"version":4,"width":2,"height":2,"styles":[null],' +
    '"rows":[[[0,"A",1,0]],[[0,"B",1,0]]]}\n';
  const delta =
    '\u001Esurface:{"version":4,"encoding":"delta","width":2,"height":2,' +
    '"styles":[null],"deltaRows":[[2,[[0,"C",1,0]]]],"images":[]}\n';

  const records = decoder.feed(encoder.encode(baseline + delta));

  expect(records.map((record) => record.type)).toEqual([
    "surface",
    "surfaceDropped",
  ]);
  expect(records[1]).toEqual({
    type: "surfaceDropped",
    reason: "budgetExceeded",
  });
});

test("decoder keeps delta surface output with malformed cells visible as text", () => {
  const decoder = new WebHostOutputDecoder();
  const baseline =
    '\u001Esurface:{"version":4,"width":2,"height":2,"styles":[null],' +
    '"rows":[[[0,"A",1,0]],[[0,"B",1,0]]]}\n';
  const delta =
    '\u001Esurface:{"version":4,"encoding":"delta","width":2,"height":2,' +
    '"styles":[null],"deltaRows":[[1,[["not-a-cell"],[1,"C",1,"bad-style"]]]],"images":[]}\n';

  const records = decoder.feed(encoder.encode(baseline + delta));

  expect(records.map((record) => record.type)).toEqual(["surface", "text"]);
  expect(records[1]).toEqual({ type: "text", text: delta });
});

test("decoder flushes partial buffered text as diagnostic output", () => {
  const decoder = new WebHostOutputDecoder();

  expect(decoder.feed(encoder.encode("partial diagnostic"))).toEqual([]);
  expect(decoder.flush()).toEqual([
    {
      type: "text",
      text: "partial diagnostic\n",
    },
  ]);
});

test("mouse input encoder preserves fractional cell coordinates", () => {
  expect(
    decoder.decode(
      encodeMouseInputMessage({
        kind: "dragged",
        x: 2.125,
        y: 1.75,
        button: "primary",
      }),
    ),
  ).toBe("\u001Emouse:dragged:2.125:1.75:primary:0:0:0\n");

  expect(
    decoder.decode(
      encodeMouseInputMessage({
        kind: "moved",
        x: -0.25,
        y: 99.5,
      }),
    ),
  ).toBe("\u001Emouse:moved:-0.25:99.5:none:0:0:0\n");
});

test("decoder parses hyperlink runs, focus indicator, and preferred grid size", () => {
  const decoder = new WebHostOutputDecoder();
  const records = decoder.feed(
    encoder.encode(
      "\u001Esurface:" +
        JSON.stringify({
          version: 4,
          sequence: 9,
          width: 4,
          height: 2,
          styles: [null],
          rows: [
            [
              [0, "a", 1, 0],
              [1, "b", 1, 0],
            ],
            [],
          ],
          links: [
            [
              0,
              [
                [0, 2, 0],
                [2, 1, 1],
              ],
            ],
          ],
          linkTargets: ["https://a.example/docs", "https://b.example"],
          focusIndicator: {
            focusedIdentity: "root/field",
            semantics: "edit",
            prefersTextInput: true,
            hasFocusedRegion: true,
          },
          preferredGridWidth: 9,
          preferredGridHeight: 8,
          accessibilityTree: [
            { id: "root", rect: [0, 0, 4, 2], role: "group" },
            {
              id: "root/ghost",
              parentId: "root",
              rect: [0, 0, 1, 1],
              role: "group",
              hidden: true,
            },
          ],
        }) +
        "\n",
    ),
  );

  expect(records).toHaveLength(1);
  const frame = surfaceFrame(records[0]);
  expect(frame.links).toEqual([
    [
      0,
      [
        [0, 2, 0],
        [2, 1, 1],
      ],
    ],
  ]);
  expect(frame.linkTargets).toEqual([
    "https://a.example/docs",
    "https://b.example",
  ]);
  expect(frame.focusIndicator).toEqual({
    focusedIdentity: "root/field",
    semantics: "edit",
    prefersTextInput: true,
    hasFocusedRegion: true,
  });
  expect(frame.preferredGridWidth).toBe(9);
  expect(frame.preferredGridHeight).toBe(8);
  expect(frame.accessibilityTree?.[1]?.hidden).toBe(true);
});

test("delta frames carry the additive fields onto the materialized frame", () => {
  const decoder = new WebHostOutputDecoder();
  decoder.feed(
    encoder.encode(
      "\u001Esurface:" +
        JSON.stringify({
          version: 4,
          sequence: 1,
          width: 2,
          height: 1,
          styles: [null],
          rows: [[[0, "x", 1, 0]]],
        }) +
        "\n",
    ),
  );

  const records = decoder.feed(
    encoder.encode(
      "\u001Esurface:" +
        JSON.stringify({
          version: 4,
          encoding: "delta",
          sequence: 2,
          width: 2,
          height: 1,
          styles: [null],
          deltaRows: [[0, [[0, "y", 1, 0]]]],
          links: [[0, [[0, 1, 0]]]],
          linkTargets: ["https://a.example"],
          focusIndicator: {
            semantics: "activate",
            prefersTextInput: false,
            hasFocusedRegion: true,
            focusedIdentity: "root/button",
          },
          preferredGridWidth: 5,
          preferredGridHeight: 3,
        }) +
        "\n",
    ),
  );

  expect(records).toHaveLength(1);
  const frame = surfaceFrame(records[0]);
  expect(frame.rows[0]).toEqual([[0, "y", 1, 0]]);
  expect(frame.links).toEqual([[0, [[0, 1, 0]]]]);
  expect(frame.linkTargets).toEqual(["https://a.example"]);
  expect(frame.focusIndicator?.semantics).toBe("activate");
  expect(frame.preferredGridWidth).toBe(5);
  expect(frame.preferredGridHeight).toBe(3);
});

test("decoder parses the shared canonical totality fixture from swift-tui's encoder", () => {
  // host-wire-totality.txt is generated by swift-tui's
  // HostWireTotalityTests and byte-compared across repos by the
  // coordination root's transport_fixture_sync gate — this is the test that
  // runs the REAL swift-tui encoder output through this decoder.
  const decoder = new WebHostOutputDecoder();
  const records = decoder.feed(
    encoder.encode(transportFixture("host-wire-totality")),
  );

  expect(records).toHaveLength(1);
  const frame = surfaceFrame(records[0]);
  expect(frame.version).toBe(4);
  expect(frame.sequence).toBe(99);
  expect(frame.links).toEqual([
    [
      0,
      [
        [0, 2, 0],
        [2, 1, 1],
      ],
    ],
    [1, [[0, 2, 0]]],
  ]);
  expect(frame.linkTargets).toEqual([
    "https://a.example/docs",
    "https://b.example",
  ]);
  expect(frame.focusIndicator?.semantics).toBe("edit");
  expect(frame.focusIndicator?.prefersTextInput).toBe(true);
  expect(frame.preferredGridWidth).toBe(9);
  expect(frame.preferredGridHeight).toBe(8);
  expect(frame.accessibilityTree?.[0]?.hidden).toBe(true);
  expect(frame.scrollRegions).toHaveLength(1);
  expect(frame.dragRegions).toEqual([[0, 0, 2, 1]]);
  expect(frame.images?.[0]?.format).toBe("png");
  expect(frame.damage?.requiresFullTextRepaint).toBe(false);
});

test("decoder parses the canonical composited-image fixture from swift-tui's encoder", () => {
  // host-wire-composited-image.txt byte-pins the image pre-blend contract:
  // a compositing-tagged attachment reaches the wire as the blended PNG
  // payload under its stable `blend:png:` content-hash ID. Generated by
  // swift-tui's HostWireTotalityTests and byte-compared across repos by
  // the coordination root's transport_fixture_sync gate.
  const decoder = new WebHostOutputDecoder();
  const records = decoder.feed(
    encoder.encode(transportFixture("host-wire-composited-image")),
  );

  expect(records).toHaveLength(1);
  const frame = surfaceFrame(records[0]);
  expect(frame.version).toBe(4);
  expect(frame.sequence).toBe(41);
  const image = frame.images?.[0];
  expect(image?.id).toMatch(/^blend:png:/);
  expect(image?.format).toBe("png");
  expect(image?.dataBase64).toBeDefined();
  expect(image?.scalingMode).toBe("fit");
  expect(image?.pixelSize).toEqual([2, 2]);
  expect(image?.bounds).toEqual([0, 0, 1, 1]);
});

test("the capability declaration matches the canonical cross-repo record fixture", () => {
  // web-caps-record.txt is the cross-repo canonical caps record: swift-tui's
  // HostWireInputParser parses a byte-identical copy in its own suite, and
  // the coordination root's transport_fixture_sync gate keeps the copies in
  // lockstep — so the client cannot change its declaration bytes without the
  // Swift parse side re-proving them.
  const decoderText = new TextDecoder();
  expect(decoderText.decode(encodeCapabilitiesControlMessage())).toBe(
    transportFixture("web-caps-record"),
  );
});

test("the pointer paradigm declaration has a stable key=value record shape", () => {
  // Byte-pinned because swift-tui's HostWireInputParser reads exactly these
  // bytes: `pointer:` plus `key=value` tokens, so a later pointer fact can
  // join the record without changing its arity.
  expect(decoder.decode(encodePointerCapabilitiesControlMessage(true))).toBe(
    "\u001Epointer:panning=1\n",
  );
  expect(decoder.decode(encodePointerCapabilitiesControlMessage(false))).toBe(
    "\u001Epointer:panning=0\n",
  );
});

test("resync control messages have deterministic keyframe and image shapes", () => {
  expect(
    decoder.decode(encodeResyncControlMessage({ scope: "keyframe" })),
  ).toBe('\u001Eresync:{"scope":"keyframe"}\n');
  expect(
    decoder.decode(
      encodeResyncControlMessage({
        scope: "images",
        ids: ["png:a", "png:b"],
      }),
    ),
  ).toBe('\u001Eresync:{"scope":"images","ids":["png:a","png:b"]}\n');
  expect(decoder.decode(encodeResyncControlMessage({ scope: "images" }))).toBe(
    '\u001Eresync:{"scope":"images"}\n',
  );
});

test("unsafe generation stamps make a surface record visible as text", () => {
  const outputDecoder = new WebHostOutputDecoder();
  const line =
    "\u001Esurface:" +
    JSON.stringify({
      version: 4,
      epoch: Number.MAX_SAFE_INTEGER + 1,
      gen: 1,
      width: 2,
      height: 1,
      styles: [null],
      rows: [[]],
    }) +
    "\n";

  expect(outputDecoder.feed(encoder.encode(line))).toEqual([
    { type: "text", text: line },
  ]);
});

test.each([1, 2, 3, SUPPORTED_HOST_WIRE_VERSION + 1])(
  "a surface record of version %d surfaces an error-severity issue",
  (version) => {
    const decoder = new WebHostOutputDecoder();
    const records = decoder.feed(
      encoder.encode(
        "\u001Esurface:" +
          JSON.stringify({
            version,
            width: 2,
            height: 1,
            styles: [null],
            rows: [[]],
          }) +
          "\n",
      ),
    );

    expect(records).toHaveLength(1);
    const record = records[0];
    if (record?.type !== "runtimeIssue") {
      throw new Error(
        `expected runtimeIssue record, got ${record?.type ?? "undefined"}`,
      );
    }
    expect(record.issue.severity).toBe("error");
    expect(record.issue.code).toBe("surface.unsupportedVersion");
    expect(record.issue.message).toContain(`${version}`);
    expect(record.issue.description).toContain("@swifttui/web");
  },
);

test("a surface record with an unknown encoding is refused, not read as a full frame", () => {
  const decoder = new WebHostOutputDecoder();
  const line =
    "\u001Esurface:" +
    JSON.stringify({
      version: SUPPORTED_HOST_WIRE_VERSION,
      encoding: "other",
      width: 2,
      height: 1,
      styles: [null],
      rows: [[]],
    }) +
    "\n";

  expect(decoder.feed(encoder.encode(line))).toEqual([
    { type: "text", text: line },
  ]);
  expect(decoder.takeResyncRequest()).toEqual({ scope: "keyframe" });
});

test("malformed same-version surface records still degrade to text", () => {
  const decoder = new WebHostOutputDecoder();
  const line =
    "\u001Esurface:" + JSON.stringify({ version: 4, width: 2 }) + "\n";

  expect(decoder.feed(encoder.encode(line))).toEqual([
    { type: "text", text: line },
  ]);
});

test("malformed hyperlink runs degrade the record to a text diagnostic", () => {
  const decoder = new WebHostOutputDecoder();
  const line =
    "\u001Esurface:" +
    JSON.stringify({
      version: 4,
      width: 2,
      height: 1,
      styles: [null],
      rows: [[]],
      links: [[0, [[0, 2]]]],
      linkTargets: ["https://a.example"],
    }) +
    "\n";

  const records = decoder.feed(encoder.encode(line));
  expect(records).toEqual([{ type: "text", text: line }]);
});

function surfaceFrame(record: WebHostOutputRecord | undefined): HostWireFrame {
  if (record?.type !== "surface") {
    throw new Error(
      `expected surface record, got ${record?.type ?? "undefined"}`,
    );
  }
  return record.frame;
}

test("grid dimensions reject malformed full and delta frames without replacing the baseline", () => {
  for (const invalid of [-1, 1.5, 2_147_483_648, 1e100, null, "1"]) {
    for (const axis of ["width", "height"]) {
      const output = new WebHostOutputDecoder();
      const baseline = {
        version: 4,
        epoch: 7,
        gen: 1,
        width: 1,
        height: 1,
        styles: [null],
        rows: [[[0, "a", 1, 0]]],
      };
      const encode = (value: unknown) =>
        encoder.encode(`\u001esurface:${JSON.stringify(value)}\n`);
      expect(output.feed(encode(baseline))[0]?.type).toBe("surface");
      expect(
        output.feed(encode({ ...baseline, [axis]: invalid }))[0]?.type,
      ).toBe("text");
      const delta = {
        version: 4,
        encoding: "delta",
        epoch: 7,
        gen: 2,
        baselineGen: 1,
        width: 1,
        height: 1,
        styles: [null],
        deltaRows: [[0, [[0, "b", 1, 0]]]],
      };
      expect(output.feed(encode({ ...delta, [axis]: invalid }))[0]?.type).toBe(
        "text",
      );
      expect(output.takeResyncRequest()).toEqual({ scope: "keyframe" });
      expect(output.feed(encode(delta))[0]?.type).toBe("surfaceDropped");
      expect(output.takeResyncRequest()).toBeUndefined();
      // Only a full replacement completes repair; the old committed rows were
      // preserved throughout the malformed records and matching-base delta.
      const repaired = surfaceFrame(
        output.feed(encode({ ...baseline, gen: 3 }))[0],
      );
      expect(repaired.rows).toEqual([[[0, "a", 1, 0]]]);
    }
  }
});

test("zero-sized grid is structurally valid", () => {
  const output = new WebHostOutputDecoder();
  expect(
    output.feed(
      encoder.encode(
        '\u001esurface:{"version":4,"width":0,"height":0,"styles":[],"rows":[]}\n',
      ),
    )[0]?.type,
  ).toBe("surface");
});

test("accessibility input keeps tokens and text framed and typed", () => {
  expect(
    decoder.decode(
      encodeAccessibilityActionMessage(
        "x",
        { action: "custom", name: "Reset: ★" },
        "9",
      ),
    ),
  ).toBe("\u001eaccessibility:9:x:custom:name:Reset%3A%20%E2%98%85\n");
  expect(
    decoder.decode(
      encodeAccessibilityActionMessage("3:root/名前", { action: "focus" }, "7"),
    ),
  ).toBe("\u001eaccessibility:7:3%3Aroot%2F%E5%90%8D%E5%89%8D:focus\n");
  expect(
    decoder.decode(
      encodeAccessibilityActionMessage(
        "x",
        { action: "setValue", value: { type: "text", value: "a:b\n😀" } },
        "8",
      ),
    ),
  ).toBe("\u001eaccessibility:8:x:setValue:text:a%3Ab%0A%F0%9F%98%80\n");
  expect(
    decoder.decode(
      encodeAccessibilityActionMessage("x", {
        action: "setValue",
        value: { type: "boolean", value: false },
      }),
    ),
  ).toBe("\u001eaccessibility:x:setValue:boolean:false\n");
});

test("editor wire carries directed UTF-16 ranges and validates optional selection", () => {
  for (const action of ["editText", "selectText"] as const) {
    expect(
      decoder.decode(
        encodeAccessibilityActionMessage(
          "field:1",
          {
            action,
            text: "a😀bc",
            anchor: 3,
            head: 1,
          },
          "42",
        ),
      ),
    ).toBe(
      `\u001eaccessibility:42:field%3A1:${action}:text:a%F0%9F%98%80bc:3:1\n`,
    );
  }
  const decodeSelection = (textSelection: unknown) =>
    new WebHostOutputDecoder().feed(
      encoder.encode(
        `\u001esurface:${JSON.stringify({
          version: 4,
          width: 1,
          height: 1,
          styles: [null],
          rows: [[]],
          accessibilityTree: [
            {
              id: "field",
              role: "textField",
              rect: [0, 0, 1, 1],
              textSelection,
            },
          ],
        })}\n`,
      ),
    );
  expect(
    surfaceFrame(decodeSelection([3, 1])[0]).accessibilityTree?.[0]
      ?.textSelection,
  ).toEqual([3, 1]);
  expect(
    surfaceFrame(decodeSelection(undefined)[0]).accessibilityTree?.[0]
      ?.textSelection,
  ).toBeUndefined();
  for (const invalid of [
    null,
    [],
    [0],
    [1, 2, 3],
    [-1, 0],
    [0.5, 1],
    ["0", 1],
    [0, Number.MAX_SAFE_INTEGER + 1],
  ]) {
    expect(
      decodeSelection(invalid).some((record) => record.type === "surface"),
    ).toBe(false);
  }
});

test("accessibility state and acknowledgement survive decoding with validation", () => {
  const node = {
    id: "control",
    rect: [0, 0, 1, 1],
    role: "slider",
    actionTarget: "3:control",
    actions: ["focus", "increment", "setValue"],
    isEnabled: true,
    value: { type: "number", value: 2 },
    valueMin: 0,
    valueMax: 10,
    valueStep: 1,
  };
  const response = {
    requestID: "18446744073709551615",
    target: "3:control",
    result: "accepted",
  };
  const frame = {
    version: 4,
    width: 1,
    height: 1,
    styles: [null],
    rows: [[]],
    accessibilityTree: [node],
    accessibilityActionResponse: response,
  };
  const decode = (value: unknown) =>
    new WebHostOutputDecoder().feed(
      encoder.encode(`\u001esurface:${JSON.stringify(value)}\n`),
    );
  expect(surfaceFrame(decode(frame)[0]).accessibilityTree).toEqual([node]);
  expect(surfaceFrame(decode(frame)[0]).accessibilityActionResponse).toEqual(
    response,
  );
  for (const invalid of [
    { value: { type: "boolean", value: "yes" } },
    { actions: [42] },
    { isEnabled: 1 },
    { valueMax: "10" },
  ]) {
    expect(
      decode({ ...frame, accessibilityTree: [{ ...node, ...invalid }] })[0]
        ?.type,
    ).toBe("text");
  }
  for (const invalid of [
    { requestID: 1 },
    { requestID: "18446744073709551616" },
    { requestID: "+1" },
    { target: "" },
    { result: "unknown" },
  ]) {
    const decoded = surfaceFrame(
      decode({
        ...frame,
        accessibilityActionResponse: { ...response, ...invalid },
      })[0],
    );
    expect(decoded.accessibilityActionResponse).toBeUndefined();
    expect(decoded.accessibilityTree).toEqual([node]);
  }
});

test("optional widget properties survive decoding and reject malformed known fields", () => {
  const properties = {
    selected: false,
    expanded: true,
    popup: "menu",
    modal: false,
    required: true,
    invalid: true,
    busy: false,
    readOnly: true,
    description: "Correct this value",
    valueDescription: "two kilograms",
    language: "fr",
    headingLevel: 2,
    level: 3,
    positionInSet: 4,
    setSize: -1,
    rowIndex: 2,
    columnIndex: 3,
    rowCount: -1,
    columnCount: 5,
    rowSpan: 2,
    columnSpan: 1,
    textKind: "paragraph",
    sort: "ascending",
    labelledBy: ["label"],
    describedBy: ["help"],
    errorMessage: ["error"],
    controls: ["popup"],
    owns: ["option"],
    flowTo: ["next"],
    activeDescendant: "option",
    futureProperty: { ignored: true },
  };
  const frame = (properties: unknown) => ({
    version: 4,
    width: 1,
    height: 1,
    styles: [null],
    rows: [[]],
    accessibilityTree: [
      { id: "field", role: "textField", rect: [0, 0, 1, 1], properties },
    ],
  });
  const decode = (properties: unknown) =>
    new WebHostOutputDecoder().feed(
      encoder.encode(`\u001esurface:${JSON.stringify(frame(properties))}\n`),
    );
  expect(
    surfaceFrame(decode(properties)[0]).accessibilityTree?.[0]?.properties,
  ).toEqual(properties);
  expect(
    surfaceFrame(decode(undefined)[0]).accessibilityTree?.[0]?.properties,
  ).toBeUndefined();
  for (const invalid of [
    null,
    [],
    { selected: "true" },
    { popup: "window" },
    { modal: "true" },
    { required: 1 },
    { controls: [1] },
    { activeDescendant: [] },
    { language: 3 },
    { headingLevel: 0 },
    { rowSpan: -1 },
    { rowCount: -2 },
    { positionInSet: 1.5 },
    { columnIndex: Number.MAX_SAFE_INTEGER + 1 },
    { textKind: "unknown" },
    { sort: "sideways" },
  ]) {
    expect(decode(invalid)[0]?.type).toBe("text");
  }
});

test("delta semantics replace widget properties and clear an absent tree", () => {
  const decoder = new WebHostOutputDecoder();
  const feed = (frame: unknown) =>
    surfaceFrame(
      decoder.feed(
        encoder.encode(`\u001esurface:${JSON.stringify(frame)}\n`),
      )[0],
    );
  const node = { id: "field", role: "textField", rect: [0, 0, 1, 1] };
  const initial = {
    version: 4,
    epoch: 1,
    gen: 1,
    width: 1,
    height: 1,
    styles: [null],
    rows: [[]],
    accessibilityTree: [
      {
        ...node,
        properties: { required: true, invalid: true, describedBy: ["help"] },
      },
    ],
  };
  expect(feed(initial).accessibilityTree?.[0]?.properties?.invalid).toBe(true);
  const delta = {
    version: 4,
    encoding: "delta",
    epoch: 1,
    gen: 2,
    baselineGen: 1,
    width: 1,
    height: 1,
    styles: [null],
    deltaRows: [],
    accessibilityTree: [node],
  };
  expect(feed(delta).accessibilityTree).toEqual([node]);
  expect(
    feed({ ...delta, gen: 3, baselineGen: 2, accessibilityTree: undefined })
      .accessibilityTree,
  ).toBeUndefined();
});

test("picker choices retain opaque IDs and reject malformed selection metadata", () => {
  const selection = {
    pattern: "menu",
    options: [
      { id: "a", label: "Same", isEnabled: true, rect: [1, 2, 8, 1] },
      { id: "b", label: "Same", isEnabled: false },
    ],
  };
  const node = { id: "picker", role: "picker", rect: [0, 0, 10, 3], selection };
  const decode = (selection: unknown) =>
    new WebHostOutputDecoder().feed(
      encoder.encode(
        `\u001esurface:${JSON.stringify({
          version: 4,
          width: 10,
          height: 3,
          styles: [null],
          rows: [[], [], []],
          accessibilityTree: [{ ...node, selection }],
        })}\n`,
      ),
    );
  expect(surfaceFrame(decode(selection)[0]).accessibilityTree).toEqual([node]);
  for (const invalid of [
    null,
    {},
    { ...selection, pattern: "unknown" },
    { ...selection, options: [selection.options[0], selection.options[0]] },
    { ...selection, options: [{ id: "", label: "Empty", isEnabled: true }] },
    { ...selection, options: [{ id: "a", label: 3, isEnabled: true }] },
    { ...selection, options: [{ id: "a", label: "A", isEnabled: "true" }] },
    ...[
      [0, 0, 1],
      [0, 0, 0, 1],
      [0, 0, 1, -1],
      [0, 0, null, 1],
    ].map((rect) => ({
      ...selection,
      options: [{ id: "a", label: "A", isEnabled: true, rect }],
    })),
  ])
    expect(decode(invalid)[0]?.type).toBe("text");
  expect(
    surfaceFrame(decode({ ...selection, future: true })[0])
      .accessibilityTree?.[0].selection,
  ).toMatchObject(selection);
});

test("assistive focus requests round-trip full and delta frames with lossless generations", () => {
  const request = { generation: "18446744073709551615", target: "9:heading#2" };
  const base = {
    version: 4,
    sequence: 1,
    width: 1,
    height: 1,
    styles: [null],
    rows: [[]],
    accessibilityFocusRequest: request,
  };
  const decode = (value: unknown) =>
    new WebHostOutputDecoder().feed(
      encoder.encode(`\u001esurface:${JSON.stringify(value)}\n`),
    );
  expect(surfaceFrame(decode(base)[0]).accessibilityFocusRequest).toEqual(
    request,
  );
  for (const generation of [
    "-1",
    "1.2",
    "01",
    "18446744073709551616",
    1,
    null,
  ]) {
    expect(
      decode({ ...base, accessibilityFocusRequest: { generation } }).some(
        (record) => record.type === "surface",
      ),
    ).toBe(false);
  }
  const stream = new WebHostOutputDecoder();
  stream.feed(encoder.encode(`\u001esurface:${JSON.stringify(base)}\n`));
  const next = stream.feed(
    encoder.encode(
      `\u001esurface:${JSON.stringify({
        version: 4,
        encoding: "delta",
        sequence: 2,
        width: 1,
        height: 1,
        styles: [null],
        deltaRows: [],
        accessibilityFocusRequest: { generation: "2" },
      })}\n`,
    ),
  );
  expect(surfaceFrame(next[0]).accessibilityFocusRequest).toEqual({
    generation: "2",
  });
  for (const action of ["accessibilityFocus", "accessibilityBlur"] as const) {
    expect(
      decoder.decode(
        encodeAccessibilityActionMessage("9:heading#2", { action }, "3"),
      ),
    ).toBe(`\u001eaccessibility:3:9%3Aheading%232:${action}\n`);
  }
});

test("accessibility encoder rejects malformed runtime arguments before returning bytes", () => {
  const valid = { action: "activate" } as const;
  const invalidIDs = [
    "",
    "+1",
    "-1",
    "1_0",
    "１",
    "18446744073709551616",
    "1\n\u001ekey:enter",
    1,
    null,
  ];
  for (const id of invalidIDs) {
    expect(() =>
      encodeAccessibilityActionMessage("target", valid, id as string),
    ).toThrow("requestID");
  }
  for (const action of [
    null,
    {},
    { action: "activate\n\u001ekey:enter" },
    { action: "setValue", value: { type: "text\n", value: "x" } },
    { action: "setValue", value: { type: "boolean", value: "false" } },
    { action: "setValue", value: { type: "number", value: Infinity } },
    { action: "setValue", value: { type: "number", value: NaN } },
    { action: "setValue", value: { type: "text", value: "\ud800" } },
    { action: "custom", name: "" },
    { action: "editText", text: "😀", anchor: -1, head: 2 },
    { action: "editText", text: "😀", anchor: 0, head: 3 },
    { action: "selectText", text: "a", anchor: 0.5, head: 1 },
  ])
    expect(() =>
      encodeAccessibilityActionMessage("target", action as never),
    ).toThrow();
  for (const target of ["", "\ud800", null, 42])
    expect(() =>
      encodeAccessibilityActionMessage(target as string, valid),
    ).toThrow("target");
  for (const id of ["0", "18446744073709551615", "00042"]) {
    const bytes = encodeAccessibilityActionMessage(
      "target:\n\u001e",
      valid,
      id,
    );
    const command = decoder.decode(bytes);
    expect(command.split("\n").length).toBe(2);
    expect(command.split("\u001e").length).toBe(2);
    expect(command).toContain(
      `accessibility:${BigInt(id)}:target%3A%0A%1E:activate`,
    );
  }
});

test("accessibility encoder serializes each checked getter value exactly once", () => {
  const injected =
    "activate\n\u001eresize:19:7\n\u001eaccessibility:2:T:activate";
  const cases = [
    {
      request: { action: "activate" },
      field: "action",
      safe: "activate",
      expected: "activate",
    },
    {
      request: { action: "setValue", value: { type: "boolean", value: true } },
      field: "value",
      safe: true,
      expected: "setValue:boolean:true",
      nested: true,
    },
    {
      request: { action: "setValue", value: { type: "number", value: 1 } },
      field: "value",
      safe: 1,
      expected: "setValue:number:1",
      nested: true,
    },
    {
      request: { action: "editText", text: "a", anchor: 0, head: 1 },
      field: "anchor",
      safe: 0,
      expected: "editText:text:a:0:1",
    },
    {
      request: { action: "selectText", text: "a", anchor: 0, head: 1 },
      field: "head",
      safe: 1,
      expected: "selectText:text:a:0:1",
    },
    {
      request: { action: "editText", text: "a", anchor: 0, head: 1 },
      field: "text",
      safe: "a",
      expected: "editText:text:a:0:1",
    },
  ];
  for (const entry of cases) {
    let reads = 0;
    const owner = entry.nested ? entry.request.value! : entry.request;
    Object.defineProperty(owner, entry.field, {
      get() {
        return ++reads === 1 ? entry.safe : injected;
      },
    });
    const command = decoder.decode(
      encodeAccessibilityActionMessage("T", entry.request as never, "1"),
    );
    expect(command).toBe(`\u001eaccessibility:1:T:${entry.expected}\n`);
    expect(command.split("\n")).toHaveLength(2);
    expect(command.split("\u001e")).toHaveLength(2);
    expect(reads).toBe(1);
  }
});

test("ambiguous state records preserve the baseline and request one repair", () => {
  const full = {
    version: 4,
    epoch: 7,
    gen: 1,
    width: 1,
    height: 1,
    styles: [null],
    rows: [[[0, "A", 1, 0]]],
    images: [],
  };
  const line = (value: unknown) =>
    encoder.encode(`\u001esurface:${JSON.stringify(value)}\n`);
  for (const malformed of [
    JSON.stringify(full).replace('"version":4', '"version":4,"version":4'),
    JSON.stringify(full).replace('"version":4', '"unknown":1e999,"version":4'),
    JSON.stringify({ ...full, gen: undefined }),
  ]) {
    const d = new WebHostOutputDecoder();
    expect(d.feed(line(full))[0]?.type).toBe("surface");
    expect(
      d.feed(encoder.encode(`\u001esurface:${malformed}\n`))[0]?.type,
    ).toBe("text");
    expect(d.takeResyncRequest()).toEqual({ scope: "keyframe" });
    d.feed(encoder.encode(`\u001esurface:${malformed}\n`));
    expect(d.takeResyncRequest()).toBeUndefined();
    expect(d.feed(line({ ...full, gen: 2 }))[0]?.type).toBe("surface");
  }
});

test("invalid UTF-8 never becomes committed replacement characters at any stream split", () => {
  const fixture = encoder.encode(transportFixture("host-wire-basic"));
  const bad = fixture.slice();
  bad[bad.indexOf(79)] = 255; // corrupt the O cell
  for (let split = 0; split <= bad.length; split++) {
    const d = new WebHostOutputDecoder();
    const records = [
      ...d.feed(bad.subarray(0, split)),
      ...d.feed(bad.subarray(split)),
    ];
    expect(records).toEqual([
      { type: "text", text: "host.wire.invalidUTF8: record discarded\n" },
    ]);
    expect(d.takeResyncRequest()).toEqual({ scope: "keyframe" });
    expect(d.feed(fixture)[0]?.type).toBe("surface");
  }
  const d = new WebHostOutputDecoder();
  d.feed(new Uint8Array([0xe2]));
  expect(d.flush()[0]?.type).toBe("text");
  expect(d.feed(fixture)[0]?.type).toBe("surface");
});

test("request IDs ending in a line terminator fail before any bytes are emitted", () => {
  for (const id of ["1\n", "1\r", "1\r\n", "1\u2028", "1\u2029", "1\u001e"]) {
    expect(() =>
      encodeAccessibilityActionMessage("target", { action: "activate" }, id),
    ).toThrow("requestID");
  }
});
