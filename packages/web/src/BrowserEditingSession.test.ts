import { expect, test } from "bun:test";
import { BrowserEditingSession } from "./BrowserEditingSession.ts";
import {
  applyingEdit,
  committedEdit,
  nativeMirror,
  selectionEdit,
} from "./BrowserTextMirror.ts";
import {
  type BrowserEditingFrame,
  browserEditingConvention,
  editingTextFits,
  isBrowserEditingFrame,
} from "./EditingWire.ts";
import {
  encodeKeyInputMessage,
  encodeMouseInputMessage,
  type HostWireAccessibilityNode,
  type HostWireFrame,
  WebHostOutputDecoder,
} from "./HostWireTransport.ts";
import { browserKey, InputEventEncoder } from "./InputEventEncoder.ts";
import { BrowserWASIBridge } from "./wasi/BrowserWASIBridge.ts";

const decode = (data: Uint8Array) => new TextDecoder().decode(data);
const base: BrowserEditingFrame = {
  target: "notes",
  generation: "4",
  revision: "8",
  acknowledged: "0",
  accepted: true,
  editor: "textEditor",
  editable: true,
  capture: [
    { key: "character", character: "a", modifiers: 8 },
    { key: "character", character: "z", modifiers: 9 },
    { key: "arrowLeft", modifiers: 0 },
    { key: "arrowRight", modifiers: 12 },
    { key: "character", character: "r", modifiers: 8 },
  ],
};
type EditorFrame = HostWireFrame & {
  editingInputV2: BrowserEditingFrame;
  accessibilityTree: [HostWireAccessibilityNode];
};
function frame(
  editing: Partial<BrowserEditingFrame> = {},
  text = "",
  selection: [number, number] = [text.length, text.length],
): EditorFrame {
  const input = { ...base, ...editing };
  return {
    version: 4,
    width: 24,
    height: 1,
    styles: [],
    rows: [[]],
    editingInputV2: input,
    accessibilityTree: [
      {
        id: "editor",
        actionTarget: input.target,
        rect: [0, 0, 24, 1],
        role: input.editor ?? "textEditor",
        actions: ["focus", "editText", "selectText"],
        value: { type: "text", value: text },
        textSelection: selection,
      },
    ],
  };
}
function key(
  value: string,
  options: Partial<KeyboardEvent> = {},
): KeyboardEvent {
  return {
    key: value,
    cancelable: true,
    code: "",
    preventDefault() {
      Object.assign(this, { defaultPrevented: true });
    },
    stopPropagation() {},
    ...options,
  } as KeyboardEvent;
}

function harness(clipboard?: Pick<Clipboard, "writeText" | "readText">) {
  const records: string[] = [];
  const issues: string[] = [];
  const session = new BrowserEditingSession(
    (record) => records.push(decode(record)),
    (issue) => issues.push(issue),
    "apple",
    () => clipboard,
  );
  return {
    session,
    records,
    issues,
    data(index: number) {
      const record = records[index] ?? "";
      return JSON.parse(record.slice(record.indexOf(":") + 1));
    },
  };
}

test("WASI advertises a local editing convention, with explicit environment overrides", () => {
  expect(browserEditingConvention("MacIntel")).toBe("apple");
  expect(browserEditingConvention("iPhone")).toBe("apple");
  expect(browserEditingConvention("iOS")).toBe("apple");
  expect(browserEditingConvention("Linux x86_64")).toBe("desktop");
  expect(browserEditingConvention("Win32")).toBe("desktop");
  expect(browserEditingConvention("unknown")).toBe("unknownBrowser");
  const options = { sceneId: "notes", rows: 10, columns: 20 };
  const bridge = new BrowserWASIBridge(options);
  expect(bridge.environment.SWIFTTUI_HOST_WIRE_EDITING_INPUT_V2).toBe("1");
  expect(bridge.environment.SWIFTTUI_HOST_WIRE_EDITING_CONVENTION).toBe(
    "unknownBrowser",
  );
  const optedOut = new BrowserWASIBridge({
    ...options,
    environment: { SWIFTTUI_HOST_WIRE_EDITING_INPUT_V2: "0" },
  });
  expect(optedOut.environment.SWIFTTUI_HOST_WIRE_EDITING_INPUT_V2).toBe("0");
});

test("the decoder validates a full and a delta acknowledgement and does not inherit a lost lease", () => {
  const decoder = new WebHostOutputDecoder();
  function deliver(value: unknown) {
    const result = decoder.feed(
      new TextEncoder().encode(`\x1esurface:${JSON.stringify(value)}\n`),
    );
    return result[0]?.type === "surface" ? result[0].frame : undefined;
  }
  expect(deliver(frame())?.editingInputV2).toEqual(base);
  const delta = {
    version: 4,
    encoding: "delta",
    width: 24,
    height: 1,
    styles: [],
    deltaRows: [],
  };
  const ack = {
    ...base,
    acknowledged: "1",
    revision: "9",
    typingTransformed: true,
  };
  expect(deliver({ ...delta, editingInputV2: ack })?.editingInputV2).toEqual(
    ack,
  );
  expect(deliver(delta)?.editingInputV2).toBeUndefined();
  for (const invalid of [
    { generation: "0" },
    { acknowledged: "01" },
    { revision: "18446744073709551616" },
    { target: "" },
    { accepted: 1 },
    { capture: [{}] },
    { capture: [{ key: "character", modifiers: 8, character: "ab" }] },
    { capture: [{ key: "space", modifiers: 64 }] },
    { clipboard: { id: "1", operation: "read", text: "" } },
    {
      editor: "secureField",
      clipboard: { id: "2", operation: "cut", text: "" },
    },
    { editor: "secureField", visibleRange: [0, 1] },
    { editor: "secureField", selectionRects: [[0, 0, 1, 1]] },
    { panelActive: 1 },
    { typingTransformed: true },
    { ...ack, typingTransformed: 1 },
    { ...ack, accepted: false },
    { ...ack, editor: "secureField" },
    { ...ack, panelActive: true },
    { ...ack, editable: false },
    { ...ack, editor: undefined, editable: undefined },
    { caret: [0, "0", 1, 1] },
  ]) {
    expect(isBrowserEditingFrame({ ...base, ...invalid })).toBe(false);
    expect(
      deliver({ ...frame(), editingInputV2: { ...base, ...invalid } }),
    ).toBeUndefined();
  }
  expect(editingTextFits("a".repeat(1_048_576))).toBe(true);
  expect(editingTextFits("ü".repeat(524_289))).toBe(false);
  expect(editingTextFits("\ud800")).toBe(false);
});

test("old servers receive representable keys only, versioned pointers never widen legacy masks", () => {
  const encoder = new InputEventEncoder();
  expect(encoder.encodeKey(key("A", { metaKey: true }))).toBeUndefined();
  expect(() =>
    encodeKeyInputMessage({ key: "character", character: "A", modifiers: 8 }),
  ).toThrow();
  expect(() =>
    encodeMouseInputMessage({ kind: "up", x: 0, y: 0, modifiers: 8 }),
  ).toThrow();
  for (const name of ["Insert", "Delete", "PageDown", "PageUp", "F1", "F24"]) {
    expect(encoder.encodeKey(key(name))).toBeDefined();
  }
  expect(encoder.encodeKey(key("F25"))).toBeUndefined();
  const pointer = {
    pointerId: 7,
    detail: 2,
    pointerType: "touch",
    ctrlKey: true,
    metaKey: true,
  } as PointerEvent;
  encoder.editingInputV2 = true;
  expect(
    decode(encoder.encodePointerDown({ x: 1, y: 2 }, "primary", pointer, 3, 5)),
  ).toBe("\x1emouse2:3:5:7:2:1:down:1:2:primary:0:0:12\n");
});

test("only captured and cancelable keys own the default, preserving alternate layout, repeat and locks", () => {
  const { session, records, data } = harness();
  expect(session.key(key("a", { metaKey: true }), "notes")).toBe(false);
  session.present(frame());
  const localized = key("я", {
    code: "KeyZ",
    metaKey: true,
    shiftKey: true,
    repeat: true,
    getModifierState: (name) => name === "CapsLock",
  });
  expect(session.key(localized, "notes")).toBe(true);
  expect(localized.defaultPrevented).toBe(true);
  expect(records[0]?.startsWith("\x1ekey2:")).toBe(true);
  expect(data(0)).toEqual({
    sequence: "1",
    target: "notes",
    generation: "4",
    modifiers: 9,
    key: "character",
    character: "я",
    alternate: "z",
    phase: "repeat",
    capsLock: true,
  });
  for (const event of [
    key("r", { metaKey: true }),
    key("к", { metaKey: true, code: "KeyR" }),
    key("m", { metaKey: true }),
    key("Tab", { altKey: true }),
    key("q", { metaKey: true }),
    key("a", { metaKey: true, cancelable: false }),
    key("a", { metaKey: true, isComposing: true }),
    key("a", { ctrlKey: true }),
    key("a", {
      metaKey: true,
      getModifierState: (name) => name === "AltGraph",
    }),
  ]) {
    expect(session.key(event, "notes")).toBe(false);
    expect(event.defaultPrevented).toBeFalsy();
  }
  expect(session.key(key("a", { metaKey: true }), "other")).toBe(false);
  expect(browserKey(key("å", { altKey: true }), "apple")).toBeUndefined();
  expect(
    browserKey(key("ArrowLeft", { altKey: true }), "apple")?.modifiers,
  ).toBe(2);
  expect(
    browserKey(key("ArrowLeft", { altKey: true }), "desktop"),
  ).toBeUndefined();
  session.present(frame({ acknowledged: "1" }));
  expect(
    session.key(key("ArrowRight", { ctrlKey: true, metaKey: true }), "notes"),
  ).toBe(true);
  expect(data(1).modifiers).toBe(12);
  session.reset();
  expect(session.key(key("a", { metaKey: true }), "notes")).toBe(false);
});

test("queued optimistic native edits advance only when each authoritative value and direction agree", () => {
  const { session, records, data } = harness();
  session.present(frame());
  session.nativeEdit("notes", { text: "a", anchor: 1, head: 1 }, "insert");
  session.nativeEdit("notes", { text: "a😀", anchor: 3, head: 3 }, "insert");
  session.nativeEdit("notes", { text: "a😀", anchor: 3, head: 1 }, "selection");
  session.present(frame());
  expect(records).toHaveLength(1);
  expect(session.preservesNativeValue("notes")).toBe(true);
  expect(data(0)).toMatchObject({
    revision: "8",
    phase: "insert",
    replacement: "a",
    start: 0,
    end: 0,
  });
  session.present(frame({ revision: "9", acknowledged: "1" }, "a"));
  expect(data(1)).toMatchObject({
    sequence: "2",
    revision: "9",
    replacement: "😀",
    start: 1,
    anchor: 3,
    head: 3,
  });
  session.present(frame({ revision: "10", acknowledged: "2" }, "a😀"));
  expect(data(2)).toMatchObject({
    sequence: "3",
    revision: "10",
    phase: "selection",
    anchor: 3,
    head: 1,
  });
  session.present(frame({ revision: "11", acknowledged: "3" }, "a😀", [3, 1]));
  expect(session.preservesNativeValue("notes")).toBe(false);
  session.nativeEdit("notes", { text: "a日", anchor: 2, head: 2 }, "commit");
  expect(data(3)).toMatchObject({
    phase: "commit",
    replacement: "日",
    start: 1,
    end: 3,
  });
  session.reset();
});

test("rejection, external divergence and focus changes discard every dependent edit", () => {
  for (const response of [
    frame({ acknowledged: "1", accepted: false }),
    frame({ acknowledged: "1", revision: "9" }, "external"),
    frame({ acknowledged: "1", revision: "9" }, "a", [0, 0]),
    frame({ target: "other", generation: "5" }),
    frame({ generation: "6" }),
  ]) {
    const { session, records } = harness();
    session.present(frame());
    session.nativeEdit("notes", { text: "a", anchor: 1, head: 1 }, "insert");
    session.nativeEdit("notes", { text: "ab", anchor: 2, head: 2 }, "insert");
    session.present(response);
    expect(records).toHaveLength(1);
    expect(session.preservesNativeValue("notes")).toBe(false);
  }
});

test("typing after a captured movement resolves against the acknowledged caret", () => {
  const { session, records, data } = harness();
  session.present(frame({}, "ab"));
  session.key(key("ArrowLeft"), "notes");
  session.beforeInput("notes", {
    cancelable: true,
    inputType: "insertText",
    data: "c",
  } as InputEvent);
  expect(records).toHaveLength(1);
  session.present(frame({ revision: "9", acknowledged: "1" }, "ab", [1, 1]));
  expect(data(1)).toMatchObject({
    replacement: "c",
    revision: "9",
    start: 1,
    end: 1,
    anchor: 2,
    head: 2,
  });
  session.reset();
});

test("overwrite advances by a source grapheme and stops at a line break", () => {
  const { session, records, data } = harness();
  const original = "👩🏽‍🚀a\r\nb";
  const show = (count: number, text: string) =>
    session.present(
      frame(
        {
          typingTransformed: count === 1 || count === 2 ? true : undefined,
          acknowledged: String(count),
          revision: String(8 + count),
        },
        text,
        [count, count],
      ),
    );
  show(0, original);
  for (const typed of ["x", "xy", "xyZ"]) {
    session.nativeEdit(
      "notes",
      {
        text: typed.concat("👩🏽‍🚀a\nb"),
        anchor: typed.length,
        head: typed.length,
      },
      "insert",
    );
  }
  expect(records).toHaveLength(1);
  show(1, "xa\r\nb");
  expect(data(1)).toMatchObject({ start: 1, end: 1, replacement: "y" });
  show(2, "xy\r\nb");
  expect(data(2)).toMatchObject({ start: 2, end: 2, replacement: "Z" });
  show(3, "xyZ\r\nb");
  expect(session.preservesNativeValue("notes")).toBe(false);
  session.reset();
});

test("an unexpected overwrite result retires the dependent edits", () => {
  const { session, records } = harness();
  session.present(frame({}, "abc", [0, 0]));
  session.nativeEdit("notes", { text: "xabc", anchor: 1, head: 1 }, "insert");
  session.nativeEdit("notes", { text: "xyabc", anchor: 2, head: 2 }, "insert");
  session.present(frame({ revision: "9", acknowledged: "1" }, "xbc!", [1, 1]));
  expect(records).toHaveLength(1);
  expect(session.preservesNativeValue("notes")).toBe(false);
  session.reset();
});

test("a confirmed substitution moves queued typing to Swift's resulting caret", () => {
  const { session, data, records } = harness();
  session.present(frame({}, "brb"));
  session.nativeEdit("notes", { text: "brb ", anchor: 4, head: 4 }, "insert");
  session.nativeEdit("notes", { text: "brb a", anchor: 5, head: 5 }, "insert");
  const result = "be right back ";
  session.present(
    frame(
      { acknowledged: "1", typingTransformed: true, revision: "10" },
      result,
    ),
  );
  expect(records).toHaveLength(2);
  expect(data(1)).toMatchObject({
    start: result.length,
    end: result.length,
    replacement: "a",
    revision: "10",
  });
  session.nativeEdit("notes", { text: "brb ab", anchor: 6, head: 6 }, "insert");
  session.present(
    frame({ acknowledged: "2", revision: "11" }, result.concat("a")),
  );
  expect(data(2)).toMatchObject({
    start: result.length + 1,
    end: result.length + 1,
    replacement: "b",
  });
  session.reset();
});

test("typing acknowledgements never retarget stale, missing or complex ranges", () => {
  for (const reason of [
    "stale",
    "rejected",
    "generation",
    "missing",
    "outside",
    "selected",
    "composition",
    "selection",
    "paste",
    "non-typing",
  ]) {
    const { session, records } = harness();
    session.present(frame({}, "teh"));
    session.nativeEdit(
      "notes",
      { text: "teh ", anchor: 4, head: 4 },
      reason === "non-typing" ? "commit" : "insert",
    );
    if (reason === "selection")
      session.nativeEdit(
        "notes",
        { text: "teh ", anchor: 0, head: 3 },
        "selection",
      );
    else
      session.nativeEdit(
        "notes",
        { text: "teh x", anchor: 5, head: 5 },
        reason === "composition"
          ? "commit"
          : reason === "paste"
            ? "paste"
            : "insert",
      );
    const next = frame(
      {
        acknowledged: reason === "stale" ? "2" : "1",
        revision: "10",
        typingTransformed: true,
        accepted: reason !== "rejected",
        generation: reason === "generation" ? "5" : "4",
      },
      "the ",
    );
    const node = next.accessibilityTree[0];
    if (reason === "missing") delete node.textSelection;
    if (reason === "outside") node.textSelection = [7, 7];
    if (reason === "selected") node.textSelection = [1, 2];
    session.present(next);
    expect(records).toHaveLength(1);
    expect(session.preservesNativeValue("notes")).toBe(false);
    session.reset();
  }
});

test("a subsequent native range cannot cancel earlier typing or select stale offsets", () => {
  for (const selectEarly of [true, false]) {
    const { session, records, data } = harness();
    session.present(frame({}, "brb"));
    session.nativeEdit("notes", { text: "brb ", anchor: 4, head: 4 }, "insert");
    session.nativeEdit(
      "notes",
      { text: "brb a", anchor: 5, head: 5 },
      "insert",
    );
    const select = () =>
      session.nativeEdit(
        "notes",
        { text: "brb a", anchor: 1, head: 3 },
        "selection",
      );
    if (selectEarly) select();
    session.present(
      frame(
        { acknowledged: "1", typingTransformed: true, revision: "10" },
        "be right back ",
      ),
    );
    if (!selectEarly) select();
    expect(records).toHaveLength(2);
    expect(data(1)).toMatchObject({ start: 14, end: 14, replacement: "a" });
    session.present(
      frame({ acknowledged: "2", revision: "11" }, "be right back a"),
    );
    expect(records).toHaveLength(2);
    expect(session.preservesNativeValue("notes")).toBe(false);
    session.reset();
  }
});

test("software keyboard and Canvas panel input keep typing, commits and paste distinct", () => {
  const panel = { panelActive: true, editable: false };
  for (const [inputType, text, phase] of [
    ["insertText", "x", "insert"],
    ["insertText", "word", "commit"],
    ["insertReplacementText", "é", "commit"],
    ["insertFromComposition", "漢", "commit"],
    ["insertFromPaste", "y", "paste"],
    ["insertFromDrop", "😀", "paste"],
    ["canvas", "literal", "paste"],
  ] as const) {
    const { session, records, data } = harness();
    session.present(frame(panel, "abc"));
    if (inputType === "canvas") session.paste(text);
    else session.panelInput("notes", { inputType, data: text } as InputEvent);
    expect(data(0)).toMatchObject({
      phase,
      replacement: text,
      start: 0,
      end: 0,
      anchor: text.length,
      head: text.length,
    });
    session.paste("queued filter input");
    session.present(
      frame({ generation: "5", acknowledged: "1", panelActive: false }, "abc"),
    );
    expect(records).toHaveLength(1);
    session.reset();
  }
});

test("a Canvas press cannot cross a lost lease, cancellation or changed target", () => {
  const encode = (text: string) => new TextEncoder().encode(text);
  for (const reason of [
    "drag",
    "whileHeld",
    "cancel",
    "reset",
    "removed",
    "disabled",
    "resized",
    "epoch",
    "geometry",
    "viewport",
  ]) {
    const { session, records } = harness();
    const first = frame();
    session.present(first);
    session.nativeEdit("notes", { text: "a", anchor: 1, head: 1 }, "insert");
    session.pointerDown(encode("down"), first, 1.5, 0.5);
    session.pointerMove(encode("drag1"));
    session.pointerMove(encode("drag2"));
    if (reason !== "whileHeld")
      session.pointerEnd(encode("up"), reason === "cancel");
    expect(records).toHaveLength(1);
    const next = frame({ acknowledged: "1", revision: "9" }, "a");
    if (reason === "reset") session.reset();
    if (reason === "epoch") next.epoch = 1;
    if (reason === "removed") next.accessibilityTree[0].actionTarget = "other";
    if (reason === "disabled") next.accessibilityTree[0].isEnabled = false;
    if (reason === "geometry") next.geometryRevision = 2;
    if (reason === "viewport") next.viewportRevision = 3;
    if (reason === "resized") next.width = 26;
    session.present(next);
    if (reason === "whileHeld") session.pointerEnd(encode("up"));
    expect(records.slice(1)).toEqual(
      reason === "drag" || reason === "whileHeld"
        ? ["down", "drag2", "up"]
        : [],
    );
    session.reset();
  }
});

test("a new encoding epoch cannot acknowledge edits or controls from its predecessor", () => {
  const { session, records } = harness();
  session.present({ ...frame(), epoch: 1 });
  session.nativeEdit("notes", { text: "a", anchor: 1, head: 1 }, "insert");
  session.nativeEdit("notes", { text: "ab", anchor: 2, head: 2 }, "insert");
  session.controlAction(frame().accessibilityTree[0], "activate", "1", () =>
    records.push("activate"),
  );
  session.present({
    ...frame({ acknowledged: "1", revision: "9" }, "a"),
    epoch: 2,
  });
  expect(records).toHaveLength(1);
  expect(session.preservesNativeValue("notes")).toBe(false);
  session.reset();
});

test("DOM CRLF normalization preserves untouched source and both endpoints of a backward range", () => {
  const original = { text: "a\r\n😀e\u0301", anchor: 5, head: 3 };
  expect(nativeMirror(original)).toEqual({
    text: "a\n😀e\u0301",
    anchor: 4,
    head: 2,
  });
  const replacement = committedEdit(
    original,
    { text: "a\n漢e\u0301", anchor: 3, head: 3 },
    "commit",
  );
  expect(replacement).toMatchObject({
    start: 3,
    end: 5,
    replacement: "漢",
    anchor: 4,
    head: 4,
  });
  if (!replacement) throw new Error("Expected replacement");
  expect(applyingEdit(original, replacement).text).toBe("a\r\n漢e\u0301");
  expect(
    selectionEdit(original, { text: "a\n😀e\u0301", anchor: 6, head: 2 }),
  ).toMatchObject({ phase: "selection", anchor: 7, head: 3 });
  expect(
    committedEdit(
      { text: "e\u0301", anchor: 2, head: 2 },
      { text: "e", anchor: 1, head: 1 },
      "commit",
    ),
  ).toMatchObject({ start: 0, end: 2, replacement: "e" });
});

test("confirmed cuts, denied reads and reconnect discard are tied to one request on one lease", async () => {
  let writes = 0;
  const { session, data, records } = harness({
    writeText: async () => {
      writes++;
    },
    readText: async () => {
      throw Object.assign(new Error("denied"), { name: "NotAllowedError" });
    },
  });
  session.present(frame({}, "abc", [0, 3]));
  session.command("cut");
  const cut = frame(
    {
      acknowledged: "1",
      clipboard: { id: "5", operation: "cut", text: "abc" },
    },
    "abc",
    [0, 3],
  );
  session.present(cut);
  session.present(cut);
  await Bun.sleep(0);
  expect(writes).toBe(1);
  expect(data(1)).toMatchObject({ requestID: "5", outcome: "confirmed" });
  session.present(frame({ acknowledged: "2", revision: "9" }));
  session.command("paste");
  const paste = frame({
    acknowledged: "3",
    revision: "9",
    clipboard: { id: "6", operation: "read" },
  });
  session.present(paste);
  await Bun.sleep(0);
  expect(data(3)).toMatchObject({ requestID: "6", outcome: "denied" });
  session.present(paste);
  await Bun.sleep(0);
  expect(records).toHaveLength(4);
  session.reset();
  const { promise, resolve } = Promise.withResolvers<string>();
  const stale = harness({ writeText: async () => {}, readText: () => promise });
  stale.session.present(frame());
  stale.session.command("paste");
  stale.session.present(
    frame({ acknowledged: "1", clipboard: { id: "2", operation: "read" } }),
  );
  stale.session.reset();
  stale.session.present(frame({ clipboard: { id: "2", operation: "read" } }));
  resolve("retired client data");
  await Bun.sleep(0);
  expect(stale.records).toHaveLength(2);
  expect(stale.data(1).outcome).toBe("denied");
  expect(stale.records.join("")).not.toContain("retired client data");
  stale.session.reset();
});

test("clipboard authority is single-use, tied to the acknowledging command and expires on hide", async () => {
  let reads = 0;
  const pending = Promise.withResolvers<string>();
  const { session, records, data } = harness({
    readText: () => {
      reads++;
      return pending.promise;
    },
    writeText: async () => {},
  });
  session.present(frame());
  session.command("paste");
  session.present(frame({ acknowledged: "1" }));
  session.present(
    frame({ acknowledged: "1", clipboard: { id: "1", operation: "read" } }),
  );
  expect(reads).toBe(0);
  expect(data(1)).toMatchObject({ requestID: "1", outcome: "denied" });
  session.present(frame({ acknowledged: "2" }));
  session.command("paste");
  session.present(
    frame({
      acknowledged: "3",
      accepted: false,
      clipboard: { id: "2", operation: "read" },
    }),
  );
  expect(reads).toBe(0);
  expect(data(3)).toMatchObject({ requestID: "2", outcome: "denied" });
  session.present(frame({ acknowledged: "4" }));
  session.command("paste");
  session.present(
    frame({ acknowledged: "5", clipboard: { id: "3", operation: "read" } }),
  );
  expect(reads).toBe(1);
  session.setVisible(false);
  expect(data(5)).toMatchObject({ requestID: "3", outcome: "timeout" });
  session.setVisible(true);
  pending.resolve("late clipboard value");
  await Bun.sleep(0);
  expect(records).toHaveLength(6);
  expect(records.join("")).not.toContain("late clipboard value");
  session.reset();
});

test("clipboard gestures use the captured logical key before its layout alternative", () => {
  const capture = ["c", "x", "v"].flatMap((character) =>
    [4, 8].map((modifiers) => ({
      key: "character" as const,
      character,
      modifiers,
    })),
  );
  for (const modifiers of [4, 8]) {
    for (const [character, code, operation] of [
      ["с", "KeyC", "copy"],
      ["ч", "KeyX", "cut"],
      ["м", "KeyV", "paste"],
      ["v", "KeyC", "paste"],
    ] as const) {
      const { session, data } = harness();
      session.present(frame({ capture }));
      const press = key(character, {
        code,
        ctrlKey: modifiers === 4,
        metaKey: modifiers === 8,
        isTrusted: true,
      });
      expect(session.key(press, "notes")).toBe(true);
      expect(session.clipboard.consumedEvent(operation)).toBe(true);
      expect(data(0)).toMatchObject({
        character,
        alternate: code.slice(-1).toLowerCase(),
      });
      if (operation === "paste") {
        expect(press.defaultPrevented).toBeFalsy();
        session.clipboard.capturePaste({
          isTrusted: true,
          clipboardData: { getData: () => "literal" },
        } as unknown as ClipboardEvent);
        session.present(
          frame({
            capture,
            acknowledged: "1",
            clipboard: { id: "5", operation: "read" },
          }),
        );
        expect(data(1)).toMatchObject({
          requestID: "5",
          outcome: "text",
          text: "literal",
        });
      } else expect(press.defaultPrevented).toBe(true);
      session.reset();
    }
  }
  const { session } = harness();
  session.present(
    frame({
      capture: [...capture, { key: "character", character: "м", modifiers: 8 }],
    }),
  );
  const overridden = key("м", { code: "KeyV", metaKey: true, isTrusted: true });
  expect(session.key(overridden, "notes")).toBe(true);
  expect(overridden.defaultPrevented).toBe(true);
  expect(session.clipboard.consumedEvent("paste")).toBe(false);
  session.reset();
});

const pasteCapture = [
  { key: "character" as const, character: "v", modifiers: 8 },
];

function trustedPaste(session: BrowserEditingSession, text: string) {
  const press = key("v", { metaKey: true, isTrusted: true });
  expect(session.key(press, "notes")).toBe(true);
  expect(press.defaultPrevented).toBeFalsy();
  const deliver = (value: string, isTrusted: boolean) =>
    session.clipboard.capturePaste({
      isTrusted,
      clipboardData: { getData: () => value },
    } as unknown as ClipboardEvent);
  expect(deliver("untrusted", false)).toBe(true);
  expect(deliver(text, true)).toBe(true);
  expect(deliver("duplicate", true)).toBe(true);
}

test("a captured paste finishes before later typing, a second paste or Canvas Save", () => {
  const capture = pasteCapture;
  for (const next of ["typing", "paste", "save", "ime", "range", "selection"]) {
    const { session, records, data } = harness();
    const surface = frame({ capture }, "abc", [1, 2]);
    session.present(surface);
    trustedPaste(session, "東京");
    if (next === "typing") session.insert("notes", "b", "insert");
    else if (next === "paste") trustedPaste(session, "大阪");
    else if (next === "ime")
      session.nativeEdit(
        "notes",
        { text: "a漢c", anchor: 2, head: 2 },
        "commit",
      );
    else if (next === "range")
      session.nativeEdit("notes", { text: "aa", anchor: 2, head: 2 }, "commit");
    else if (next === "selection")
      session.nativeEdit(
        "notes",
        { text: "abc", anchor: 0, head: 3 },
        "selection",
      );
    else {
      session.pointerDown(new TextEncoder().encode("down"), surface, 1, 0);
      session.pointerEnd(new TextEncoder().encode("up"));
    }
    expect(records).toHaveLength(1);
    session.present(
      frame(
        {
          capture,
          acknowledged: "1",
          clipboard: { id: "7", operation: "read" },
        },
        "abc",
        [1, 2],
      ),
    );
    expect(records).toHaveLength(2);
    expect(data(1)).toMatchObject({
      requestID: "7",
      outcome: "text",
      text: "東京",
    });
    session.present(
      frame({ capture, acknowledged: "2", revision: "9" }, "a東京c", [3, 3]),
    );
    if (next === "typing" || next === "ime") {
      expect(data(2)).toMatchObject({
        start: 3,
        end: 3,
        phase: next === "typing" ? "insert" : "commit",
        replacement: next === "typing" ? "b" : "漢",
        revision: "9",
      });
    } else if (next === "paste") {
      expect(data(2)).toMatchObject({ character: "v" });
      session.present(
        frame(
          {
            capture,
            acknowledged: "3",
            revision: "9",
            clipboard: { id: "8", operation: "read" },
          },
          "a東京c",
          [3, 3],
        ),
      );
      expect(data(3)).toMatchObject({
        requestID: "8",
        outcome: "text",
        text: "大阪",
      });
    } else if (next === "save")
      expect(records.slice(2)).toEqual(["down", "up"]);
    else expect(records).toHaveLength(2);
    session.reset();
  }
});

test("an intervening edit retires a clipboard read that already finished locally", async () => {
  const pending = Promise.withResolvers<string>();
  const { session, data, records } = harness({
    readText: () => pending.promise,
    writeText: async () => {},
  });
  session.present(frame());
  session.command("paste");
  session.present(
    frame({
      acknowledged: "1",
      clipboard: { id: "8", operation: "read" },
    }),
  );
  session.insert("notes", "a", "insert");
  pending.resolve("expired");
  await Bun.sleep(0);
  session.insert("notes", "b", "insert");
  session.present(frame({ acknowledged: "2", revision: "9" }, "a"));
  expect(records.join("")).not.toContain("expired");
  expect(data(2)).toMatchObject({ replacement: "b", start: 1, end: 1 });
  session.reset();
});

test("native paste data stays with its trusted command through the FIFO", () => {
  const { session, records, data } = harness();
  const capture = pasteCapture;
  const paste = (text: string) => trustedPaste(session, text);
  session.present(frame({ capture }));
  paste("blocked by an override");
  paste("the second action");
  expect(records).toHaveLength(1);
  session.present(frame({ capture, acknowledged: "1" }));
  expect(records).toHaveLength(2);
  session.present(
    frame({
      capture,
      acknowledged: "2",
      clipboard: { id: "7", operation: "read" },
    }),
  );
  expect(data(2)).toMatchObject({
    requestID: "7",
    outcome: "text",
    text: "the second action",
  });
  expect(records.join("")).not.toContain("blocked by an override");
  session.present(frame({ capture, acknowledged: "3" }));
  paste("stale after a focus change");
  session.present(
    frame({
      capture,
      generation: "5",
      acknowledged: "4",
      clipboard: { id: "9", operation: "read" },
    }),
  );
  expect(data(4)).toMatchObject({ requestID: "9", outcome: "denied" });
  expect(records.join("")).not.toContain("stale after a focus change");
  session.reset();
});

test("clipboard unavailability and mismatched operations receive explicit responses", async () => {
  const { session, data } = harness();
  session.present(frame());
  session.command("cut");
  session.present(
    frame({ acknowledged: "1", clipboard: { id: "1", operation: "read" } }),
  );
  expect(data(1)).toMatchObject({ requestID: "1", outcome: "denied" });
  session.present(frame({ acknowledged: "2" }));
  session.command("paste");
  session.present(
    frame({ acknowledged: "3", clipboard: { id: "2", operation: "read" } }),
  );
  await Bun.sleep(0);
  expect(data(3)).toMatchObject({ requestID: "2", outcome: "failed" });
  session.reset();
});

test("a clipboard gesture pending acknowledgement does not survive hiding a scene", async () => {
  let reads = 0;
  const { session, data } = harness({
    readText: async () => {
      reads++;
      return "late";
    },
    writeText: async () => {},
  });
  session.present(frame());
  session.command("paste");
  session.setVisible(false);
  session.setVisible(true);
  session.present(
    frame({ acknowledged: "1", clipboard: { id: "1", operation: "read" } }),
  );
  await Bun.sleep(0);
  expect(reads).toBe(0);
  expect(data(1)).toMatchObject({ requestID: "1", outcome: "denied" });
  session.reset();
});

test("a Canvas press also waits for edits typed before focus was granted", () => {
  const { session, records, data } = harness();
  const notes = frame();
  const name = {
    ...notes.accessibilityTree[0],
    id: "name",
    role: "textField",
    actionTarget: "next",
  };
  const first = {
    ...notes,
    accessibilityTree: [...notes.accessibilityTree, name],
  };
  session.present(first);
  session.controlAction(name, "focus", "1", () => records.push("focus"));
  session.nativeEdit("next", { text: "a", anchor: 1, head: 1 }, "insert");
  session.pointerDown(new TextEncoder().encode("down"), first, 1, 0);
  session.pointerEnd(new TextEncoder().encode("up"));
  expect(records).toEqual(["focus"]);
  const second = {
    target: "next",
    generation: "5",
    editor: "textField" as const,
  };
  session.present(frame(second));
  expect(data(1)).toMatchObject({ target: "next", replacement: "a" });
  expect(records).toHaveLength(2);
  session.present(frame({ ...second, acknowledged: "1", revision: "9" }, "a"));
  expect(records.slice(2)).toEqual(["down", "up"]);
  session.reset();
});

test("a fast return to the first field waits for earlier edits and uses the new generation", () => {
  const { session, records, data } = harness();
  const first = frame();
  const second = frame({
    target: "name",
    generation: "5",
    editor: "textField",
  });
  const notes = first.accessibilityTree[0];
  const name = { ...second.accessibilityTree[0], id: "name" };
  const show = (surface: EditorFrame) => {
    const current = surface.accessibilityTree[0];
    const editingName = current.actionTarget === "name";
    session.present({
      ...surface,
      accessibilityTree: [
        editingName ? notes : current,
        editingName ? { ...current, id: "name" } : name,
      ],
    });
  };
  show(first);
  session.nativeEdit("notes", { text: "a", anchor: 1, head: 1 }, "insert");
  session.controlAction(name, "focus", "1", () => records.push("focus name"));
  session.nativeEdit("name", { text: "b", anchor: 1, head: 1 }, "insert");
  session.nativeEdit("name", { text: "bc", anchor: 2, head: 2 }, "insert");
  session.controlAction(notes, "focus", "2", () => records.push("focus notes"));
  session.nativeEdit("notes", { text: "ad", anchor: 2, head: 2 }, "insert");
  expect(records).toHaveLength(1);
  expect(session.preservesNativeValue("notes")).toBe(true);
  expect(session.preservesNativeValue("name")).toBe(true);
  show(frame({ acknowledged: "1", revision: "9" }, "a"));
  expect(records[1]).toBe("focus name");
  show(second);
  expect(data(2)).toMatchObject({
    target: "name",
    generation: "5",
    replacement: "b",
  });
  show(
    frame({ ...second.editingInputV2, acknowledged: "2", revision: "9" }, "b"),
  );
  expect(data(3)).toMatchObject({
    target: "name",
    generation: "5",
    replacement: "c",
  });
  show(
    frame(
      { ...second.editingInputV2, acknowledged: "3", revision: "10" },
      "bc",
    ),
  );
  expect(records[4]).toBe("focus notes");
  show(frame({ generation: "6", acknowledged: "3", revision: "9" }, "a"));
  expect(data(5)).toMatchObject({
    target: "notes",
    generation: "6",
    replacement: "d",
    start: 1,
  });
  expect(records).toHaveLength(6);
  session.reset();
});

test("stale, denied and removed editors never replay a queued native value", () => {
  for (const reason of ["denied", "changed", "removed", "readOnly", "reset"]) {
    const { session, records } = harness();
    const first = frame();
    const second = frame({
      target: "name",
      generation: "5",
      editor: "textField",
    });
    const notes = first.accessibilityTree[0];
    const name = { ...second.accessibilityTree[0], id: "name" };
    const both = [notes, name];
    session.present({ ...first, accessibilityTree: both });
    session.controlAction(name, "focus", "1", () => records.push("focus name"));
    session.nativeEdit("name", { text: "b", anchor: 1, head: 1 }, "insert");
    session.controlAction(notes, "focus", "2", () =>
      records.push("focus notes"),
    );
    expect(records).toEqual(["focus name"]);
    if (reason === "reset") session.reset();
    else if (reason === "removed") session.present(first);
    else if (reason === "denied")
      session.present({
        ...first,
        accessibilityTree: both,
        accessibilityActionResponse: {
          target: "name",
          requestID: "1",
          result: "outOfScope",
        },
      });
    else
      session.present({
        ...second,
        editingInputV2: {
          ...second.editingInputV2,
          editable: reason !== "readOnly",
        },
        accessibilityTree: [
          notes,
          reason === "changed"
            ? { ...name, value: { type: "text", value: "external" } }
            : name,
        ],
      });
    session.present({ ...second, accessibilityTree: both });
    expect(records).toEqual(
      reason === "reset" ? ["focus name"] : ["focus name", "focus notes"],
    );
    expect(session.preservesNativeValue("name")).toBe(false);
    session.reset();
  }
});

test("a fast Save runs after the edit settles, even when the edit was rejected", () => {
  for (const accepted of [true, false]) {
    const { session, records } = harness();
    const save: HostWireAccessibilityNode = {
      id: "save",
      actionTarget: "save",
      role: "button",
      rect: [0, 1, 8, 1],
      actions: ["focus", "activate"],
    };
    const show = (surface: EditorFrame) => {
      session.present({
        ...surface,
        accessibilityTree: [...surface.accessibilityTree, save],
      });
    };
    show(frame());
    session.nativeEdit("notes", { text: "a", anchor: 1, head: 1 }, "insert");
    session.controlAction(save, "focus", "1", () => records.push("focus"));
    session.controlAction(save, "activate", "2", () =>
      records.push("activate"),
    );
    expect(records).toHaveLength(1);
    show(
      frame(
        { acknowledged: "1", revision: "9", accepted },
        accepted ? "a" : "",
      ),
    );
    expect(records.slice(1)).toEqual(["focus"]);
    session.present({
      ...frame({
        target: "save",
        generation: "5",
        editor: undefined,
        acknowledged: "1",
        accepted,
      }),
      accessibilityTree: [save],
    });
    expect(records.slice(1)).toEqual(["focus", "activate"]);
    session.reset();
  }
});

test("a pending password edit cannot follow a replaced document or enter diagnostics", () => {
  const { session, records, issues } = harness();
  const notes = frame();
  const password: HostWireAccessibilityNode = {
    id: "password",
    actionTarget: "secret#1",
    role: "secureField",
    rect: [0, 1, 16, 1],
    actions: ["focus", "editText"],
  };
  session.present({
    ...notes,
    accessibilityTree: [...notes.accessibilityTree, password],
  });
  session.controlAction(password, "focus", "1", () => {});
  const text = crypto.randomUUID();
  const edit = { text, anchor: text.length, head: text.length };
  session.nativeEdit("secret#1", edit, "commit");
  session.nativeEdit("secret#1", { ...edit, text: `${text}\ud800` }, "commit");
  expect(session.preservesNativeValue("secret#1")).toBe(true);
  expect(session.projectedMirror("secret#1") === undefined).toBe(true);
  expect(issues.length).toBe(1);
  expect(issues.some((message) => message.includes(text))).toBe(false);
  for (const [generation, target] of [
    ["5", "secret#2"],
    ["6", "secret#1"],
  ] as const) {
    session.present({
      ...frame({ target, generation, editor: "secureField" }),
      accessibilityTree: [{ ...password, actionTarget: target }],
    });
    // Report only counts and flags, including when the test fails.
    expect(records.length).toBe(0);
    expect(session.preservesNativeValue(target)).toBe(false);
  }
  session.reset();
});
