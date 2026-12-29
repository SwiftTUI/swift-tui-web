import { expect, type Page, test } from "@playwright/test";
import type {
  HostWireAccessibilityNode,
  HostWireFrame,
} from "../dist/index.js";
import type {} from "./AccessibilityActions.browser.ts";

test.use({ trace: "off", screenshot: "off", video: "off" });

type Editing = NonNullable<HostWireFrame["editingInputV2"]>;
const binding: Editing = {
  target: "notes:1",
  generation: "3",
  revision: "1",
  acknowledged: "0",
  accepted: true,
  editor: "textEditor",
  editable: true,
  capture: [
    { key: "arrowLeft", modifiers: 0 },
    { key: "arrowRight", modifiers: 8 },
    { key: "character", character: "a", modifiers: 8 },
    { key: "character", character: "a", modifiers: 4 },
    { key: "character", character: "r", modifiers: 8 },
    { key: "character", character: "v", modifiers: 8 },
    { key: "return", modifiers: 0 },
  ],
  caret: [0, 0, 1, 1],
};
const node: HostWireAccessibilityNode = {
  id: "notes",
  actionTarget: "notes:1",
  role: "textEditor",
  label: "Notes",
  rect: [0, 0, 30, 4],
  actions: ["focus", "editText", "selectText"],
  isFocused: true,
  value: { type: "text", value: "" },
  textSelection: [0, 0],
};

async function paint(
  page: Page,
  changes: Partial<Editing> = {},
  text = "",
  fields: Partial<HostWireAccessibilityNode> = {},
) {
  await page.evaluate(
    ({ node, binding }) => {
      window.accessibilityActions.present(
        [node],
        undefined,
        undefined,
        undefined,
        undefined,
        binding,
      );
    },
    {
      node: {
        ...node,
        value: { type: "text", value: text },
        textSelection: [text.length, text.length],
        ...fields,
      } as HostWireAccessibilityNode,
      binding: { ...binding, ...changes },
    },
  );
}

async function inputs(page: Page) {
  return page.evaluate(() =>
    window.accessibilityActions.inputRecords
      .filter(
        (line) =>
          line.startsWith("\x1e") &&
          /^(?:key2|textEdit2|clipboardResult2):/.test(line.slice(1)),
      )
      .map((line) => JSON.parse(line.slice(line.indexOf(":") + 1))),
  );
}

test.describe("Negotiated browser editing", () => {
  test.beforeEach(async ({ page }) => {
    await page.goto("/health");
    await page.addScriptTag({
      url: "/accessibility-actions.js",
      type: "module",
    });
    await page.waitForFunction(() => !!window.accessibilityActions);
    await paint(page);
    await page.getByRole("textbox", { name: "Notes" }).focus();
    await page.evaluate(() => {
      window.accessibilityActions.inputRecords.length = 0;
    });
  });

  test("real native typing commits once in order, including a directed selection and a divergent repaint", async ({
    page,
  }) => {
    const editor = page.getByRole("textbox", { name: "Notes" });
    await page.keyboard.type("ab");
    await expect(editor).toHaveValue("ab");
    expect(await inputs(page)).toMatchObject([
      { phase: "insert", sequence: "1", revision: "1", replacement: "a" },
    ]);
    await paint(page);
    await expect(editor).toHaveValue("ab");
    await paint(page, { acknowledged: "1", revision: "2" }, "a");
    expect(await inputs(page)).toMatchObject([
      {},
      {
        phase: "insert",
        sequence: "2",
        revision: "2",
        start: 1,
        replacement: "b",
      },
    ]);
    await paint(page, { acknowledged: "2", revision: "3" }, "ab");
    await editor.evaluate((element) =>
      (element as HTMLTextAreaElement).setSelectionRange(0, 2, "backward"),
    );
    await expect.poll(() => inputs(page)).toHaveLength(3);
    expect((await inputs(page))[2]).toMatchObject({
      phase: "selection",
      anchor: 2,
      head: 0,
    });
    await paint(
      page,
      { acknowledged: "3", revision: "4", accepted: false },
      "other client",
    );
    await expect(editor).toHaveValue("other client");
    await page.waitForTimeout(40);
    expect(await inputs(page)).toHaveLength(3);
  });

  for (const selector of ["textarea", ".webhost-scene__terminal"]) {
    test(
      selector +
        " cancels only captured chords and respects system and IME priority",
      async ({ page }) => {
        const result = await page.locator(selector).evaluate((element) => {
          const press = (init: KeyboardEventInit) => {
            const event = new KeyboardEvent("keydown", {
              cancelable: true,
              bubbles: true,
              ...init,
            });
            element.dispatchEvent(event);
            return event.defaultPrevented;
          };
          return [
            press({ key: "r", metaKey: true }),
            press({ key: "a", metaKey: true, cancelable: false }),
            press({ key: "a", metaKey: true, isComposing: true }),
            press({ key: "Enter", metaKey: true }),
            press({ key: "ArrowRight", metaKey: true, repeat: true }),
          ];
        });
        expect(result).toEqual([false, false, false, false, true]);
        expect(await inputs(page)).toMatchObject([
          { key: "arrowRight", modifiers: 8, phase: "repeat" },
        ]);
        await paint(page, { acknowledged: "1" });
        await page.locator(selector).evaluate((element) =>
          element.dispatchEvent(
            new KeyboardEvent("keydown", {
              key: "a",
              ctrlKey: true,
              bubbles: true,
              cancelable: true,
            }),
          ),
        );
        expect((await inputs(page))[1]).toMatchObject({
          key: "character",
          modifiers: 4,
        });
      },
    );
  }

  test("preedit survives paints, confirmation is one transaction, history uses the shared command", async ({
    page,
  }) => {
    const editor = page.locator("textarea");
    await editor.evaluate((element) => {
      const input = element as HTMLTextAreaElement;
      input.dispatchEvent(
        new CompositionEvent("compositionstart", { bubbles: true }),
      );
      input.value = "東京";
      input.setSelectionRange(2, 2);
      input.dispatchEvent(
        new CompositionEvent("compositionupdate", {
          data: "東京",
          bubbles: true,
        }),
      );
      input.dispatchEvent(
        new InputEvent("input", {
          isComposing: true,
          inputType: "insertCompositionText",
          bubbles: true,
        }),
      );
    });
    await paint(page);
    await expect(editor).toHaveValue("東京");
    await expect(page.locator(".webhost-scene__preedit")).toHaveText("東京");
    expect(await inputs(page)).toHaveLength(0);
    await editor.evaluate((element) => {
      element.dispatchEvent(
        new CompositionEvent("compositionend", { bubbles: true, data: "東京" }),
      );
      element.dispatchEvent(
        new InputEvent("input", {
          bubbles: true,
          inputType: "insertFromComposition",
        }),
      );
    });
    expect(await inputs(page)).toMatchObject([
      { phase: "commit", start: 0, end: 0, replacement: "東京", head: 2 },
    ]);
    await expect(page.locator(".webhost-scene__preedit")).toHaveCount(0);
    await paint(page, { acknowledged: "1", revision: "2" }, "東京");
    const prevented = await editor.evaluate(
      (element) =>
        !element.dispatchEvent(
          new InputEvent("beforeinput", {
            bubbles: true,
            cancelable: true,
            inputType: "historyUndo",
          }),
        ),
    );
    expect(prevented).toBe(true);
    expect(await inputs(page)).toMatchObject([
      {},
      { revision: "2", command: "undo" },
    ]);
  });

  test("native paste is literal and a repeated input event cannot duplicate it", async ({
    page,
  }) => {
    await page.locator("textarea").evaluate((element) => {
      const paste = new Event("paste", { bubbles: true, cancelable: true });
      Object.defineProperty(paste, "clipboardData", {
        value: { getData: () => "\n\x1b[A:😀" },
      });
      element.dispatchEvent(paste);
      element.dispatchEvent(
        new InputEvent("input", {
          bubbles: true,
          inputType: "insertFromPaste",
        }),
      );
    });
    expect(await inputs(page)).toMatchObject([
      { phase: "paste", replacement: "\n\x1b[A:😀" },
    ]);
  });

  test("a paste in the same task as a native selection replaces the new range", async ({
    page,
  }) => {
    await paint(page, {}, "before");
    await page.locator("textarea").evaluate((element) => {
      (element as HTMLTextAreaElement).setSelectionRange(0, 6, "backward");
      const paste = new Event("paste", { bubbles: true, cancelable: true });
      Object.defineProperty(paste, "clipboardData", {
        value: { getData: () => "after" },
      });
      element.dispatchEvent(paste);
    });
    expect(await inputs(page)).toMatchObject([
      { phase: "selection", anchor: 6, head: 0 },
    ]);
    await paint(page, { acknowledged: "1" }, "before", {
      textSelection: [6, 0],
    });
    expect(await inputs(page)).toMatchObject([
      { phase: "selection" },
      { phase: "paste", start: 0, end: 6, replacement: "after" },
    ]);
    await paint(page, { acknowledged: "2", revision: "2" }, "after");
    await expect(page.locator("textarea")).toHaveValue("after");
  });

  test("a Canvas Save waits for both characters of a rapid edit", async ({
    page,
  }) => {
    const save: HostWireAccessibilityNode = {
      id: "save",
      actionTarget: "save:2",
      role: "button",
      label: "Save",
      rect: [0, 6, 10, 1],
      actions: ["focus", "activate"],
    };
    const show = (text: string) =>
      page.evaluate(
        ({ node, binding, save, text }) => {
          window.accessibilityActions.present(
            [
              {
                ...node,
                value: { type: "text", value: text },
                textSelection: [text.length, text.length],
              },
              save,
            ],
            undefined,
            undefined,
            undefined,
            undefined,
            {
              ...binding,
              acknowledged: String(text.length),
              revision: String(text.length + 1),
            },
          );
        },
        { node, binding, save, text },
      );
    const order = () =>
      page.evaluate(() =>
        window.accessibilityActions.inputRecords.flatMap((record) => {
          if (record.startsWith("\x1etextEdit2:"))
            return [
              JSON.parse(record.slice(record.indexOf(":") + 1)).replacement,
            ];
          if (record.startsWith("\x1emouse2:") && /:(down|up):/.test(record))
            return [record.split(":")[6]];
          return [];
        }),
      );
    await show("");
    await page.keyboard.type("ab");
    const box = await page.locator("canvas").boundingBox();
    if (!box) throw new Error("Expected a canvas");
    const { cellWidth, cellHeight } = await page.evaluate(
      () => window.accessibilityActions.metrics,
    );
    await page.mouse.click(box.x + cellWidth * 3, box.y + cellHeight * 6.5);
    expect(await order()).toEqual(["a"]);
    await show("a");
    expect(await order()).toEqual(["a", "b"]);
    await show("ab");
    expect(await order()).toEqual(["a", "b", "down", "up"]);
  });

  test("Insert immediately followed by typing waits for the new overwrite mode", async ({
    page,
  }) => {
    const capture: Editing["capture"] = [{ key: "insert", modifiers: 0 }];
    await paint(page, { capture }, "abc", { textSelection: [0, 0] });
    await page.keyboard.press("Insert");
    await page.keyboard.type("xy");
    expect(await inputs(page)).toMatchObject([{ key: "insert" }]);
    await paint(page, { capture, acknowledged: "1" }, "abc", {
      textSelection: [0, 0],
    });
    expect((await inputs(page))[1]).toMatchObject({
      phase: "insert",
      replacement: "x",
      start: 0,
    });
    await paint(
      page,
      { capture, typingTransformed: true, acknowledged: "2", revision: "2" },
      "xbc",
      { textSelection: [1, 1] },
    );
    expect((await inputs(page))[2]).toMatchObject({
      phase: "insert",
      replacement: "y",
      start: 1,
    });
    await paint(
      page,
      { capture, typingTransformed: true, acknowledged: "3", revision: "3" },
      "xyc",
      { textSelection: [2, 2] },
    );
    await expect(page.locator("textarea")).toHaveValue("xyc");
  });

  test("moving focus away from a field keeps the Canvas and pointer targets in place", async ({
    page,
  }) => {
    const edit = page.getByRole("button", { name: "Edit", exact: true });
    const surface = page.locator("canvas.webhost-scene__surface");
    await expect(edit).toBeVisible();
    const bounds = await surface.boundingBox();
    expect(bounds).not.toBeNull();

    await paint(
      page,
      {
        generation: "4",
        target: "scene",
        editor: undefined,
        editable: undefined,
        caret: undefined,
      },
      "",
      { isFocused: false },
    );
    await expect(edit).toBeHidden();
    expect(await surface.boundingBox()).toEqual(bounds);

    await paint(page, { generation: "5" });
    await expect(edit).toBeVisible();
    expect(await surface.boundingBox()).toEqual(bounds);
  });

  test("an unpainted editor keeps native editing without an invisible Edit panel", async ({
    page,
  }) => {
    const edit = page.getByRole("button", { name: "Edit", exact: true });
    const input = page.locator("textarea");
    await paint(page, { generation: "4" }, "", { isFocused: false });
    await expect(edit).toBeHidden();
    await expect(input).toBeFocused();
    const nativeMenu = await input.evaluate((element) =>
      element.dispatchEvent(
        new MouseEvent("contextmenu", { bubbles: true, cancelable: true }),
      ),
    );
    expect(nativeMenu).toBe(true);
    await page.locator(".webhost-scene__edit").evaluate((element) => {
      (element as HTMLButtonElement).click();
    });
    expect(await inputs(page)).toEqual([]);
    await page.keyboard.type("a");
    expect(await inputs(page)).toMatchObject([{ replacement: "a" }]);
    await paint(
      page,
      { generation: "5", acknowledged: "1", revision: "2", editable: false },
      "a",
      { isFocused: true, actions: ["focus", "selectText"] },
    );
    await expect(edit).toBeVisible();
    await edit.click();
    expect(await inputs(page)).toMatchObject([
      { replacement: "a" },
      { command: "menu" },
    ]);
  });

  for (const replaced of [true, false]) {
    test(
      "a password typed before focus reaches only the original field, replaced = " +
        replaced,
      async ({ page }) => {
        const password: HostWireAccessibilityNode = {
          id: "pass",
          role: "secureField",
          label: "Password",
          rect: [0, 6, 24, 1],
          actions: ["focus", "editText"],
        };
        // Generate the sentinel inside the browser and assert only flags and
        // counts. Failure output must never include the original input.
        const observed = await page.evaluate(
          ({ node, password, binding, replaced }) => {
            const api = window.accessibilityActions;
            const show = (target: string, focused: boolean) =>
              api.present(
                [
                  { ...node, isFocused: !focused },
                  { ...password, actionTarget: target, isFocused: focused },
                ],
                undefined,
                undefined,
                undefined,
                undefined,
                focused
                  ? {
                      ...binding,
                      generation: "4",
                      caret: undefined,
                      target,
                      editor: "secureField",
                    }
                  : binding,
              );
            show("pass:1", false);
            const field = document.querySelector<HTMLInputElement>(
              "input[type=password]",
            );
            if (!field) throw new Error("Missing password field");
            const sentinel = crypto.randomUUID();
            const clean = () =>
              field.value === "" &&
              !document.documentElement.outerHTML.includes(sentinel);
            field.focus();
            field.value = sentinel;
            field.dispatchEvent(
              new InputEvent("input", {
                bubbles: true,
                inputType: "insertText",
              }),
            );
            const immediate =
              clean() && api.inputRecords.every((s) => !s.includes(sentinel));
            show(replaced ? "pass:2" : "pass:1", true);
            const sent = api.inputRecords.filter((s) => s.includes(sentinel));
            const routed = sent.every(
              (s) =>
                s.startsWith("\x1etextEdit2:") &&
                s.includes('"target":"pass:1"'),
            );
            api.inputRecords.length = 0;
            return { immediate, routed, count: sent.length, clean: clean() };
          },
          { node, password, binding, replaced },
        );
        expect(observed).toEqual({
          immediate: true,
          routed: true,
          count: replaced ? 0 : 1,
          clean: true,
        });
      },
    );
  }

  test("a password preedit never enters a native menu, copy or cut", async ({
    page,
  }) => {
    await paint(
      page,
      { editor: "secureField", generation: "4", caret: undefined },
      "",
      {
        role: "secureField",
        isFocused: false,
        actions: ["focus", "editText"],
        textSelection: undefined,
        value: undefined,
      },
    );
    const accepted = await page
      .locator("input[type=password]")
      .evaluate((el) => {
        const input = el as HTMLInputElement;
        input.dispatchEvent(new CompositionEvent("compositionstart"));
        input.value = "private";
        input.select();
        return ["contextmenu", "copy", "cut"].map((name) =>
          input.dispatchEvent(
            new Event(name, { bubbles: true, cancelable: true }),
          ),
        );
      });
    expect(accepted).toEqual([false, false, false]);
    expect(await inputs(page)).toEqual([]);
    await expect(page.getByRole("button", { name: "Edit" })).toBeHidden();
  });

  test("Edit opens the active panel and its filter receives printable keys, IME and paste once", async ({
    page,
  }) => {
    await page.getByRole("button", { name: "Edit", exact: true }).click();
    expect(await inputs(page)).toMatchObject([
      { command: "menu", revision: "1" },
    ]);
    await paint(page, {
      generation: "4",
      acknowledged: "1",
      panelActive: true,
    });
    await expect(page.locator("textarea")).toBeFocused();
    await page.keyboard.type("a");
    await expect(page.locator("textarea")).toHaveValue("");
    expect((await inputs(page))[1]).toMatchObject({
      key: "character",
      character: "a",
      generation: "4",
    });
    await paint(page, {
      generation: "4",
      acknowledged: "2",
      panelActive: true,
    });
    await page.locator("textarea").evaluate((element) => {
      element.dispatchEvent(
        new CompositionEvent("compositionstart", { bubbles: true }),
      );
      (element as HTMLTextAreaElement).value = "日本";
      element.dispatchEvent(
        new CompositionEvent("compositionend", { bubbles: true, data: "日本" }),
      );
    });
    await paint(page, {
      generation: "4",
      acknowledged: "3",
      panelActive: true,
    });
    await page.locator("textarea").evaluate((element) => {
      const paste = new Event("paste", { bubbles: true, cancelable: true });
      Object.defineProperty(paste, "clipboardData", {
        value: { getData: () => "語" },
      });
      element.dispatchEvent(paste);
    });
    expect((await inputs(page)).slice(2)).toMatchObject([
      { phase: "commit", start: 0, end: 0, replacement: "日本" },
      { phase: "paste", start: 0, end: 0, replacement: "語" },
    ]);
    await expect(page.locator("textarea")).toHaveValue("");
  });

  test("Tab skips auxiliary review commands and preserves early input on the next field", async ({
    page,
  }) => {
    const second: HostWireAccessibilityNode = {
      id: "next",
      actionTarget: "next:2",
      role: "textField",
      rect: [0, 6, 24, 1],
      label: "Name",
      actions: ["focus", "editText", "selectText"],
      value: { type: "text", value: "" },
      textSelection: [0, 0],
    };
    const first: HostWireAccessibilityNode = {
      ...node,
      properties: { readOnly: true },
      actions: ["focus", "selectText", "custom"],
      customActions: ["Copy", "Find"],
    };
    const show = async (focused: boolean) => {
      await page.evaluate(
        ({ first, second, binding, focused }) => {
          window.accessibilityActions.present(
            [
              { ...first, isFocused: !focused },
              { ...second, isFocused: focused },
            ],
            undefined,
            undefined,
            undefined,
            undefined,
            focused
              ? {
                  ...binding,
                  generation: "4",
                  target: "next:2",
                  editor: "textField",
                }
              : { ...binding, editable: false },
          );
        },
        { first, second, binding, focused },
      );
    };
    await show(false);
    const copy = page.getByRole("button", { name: "Copy", exact: true });
    await expect(copy).toBeEnabled();
    await expect(copy).toHaveAttribute("tabindex", "-1");
    await page.keyboard.press("Tab");
    const field = page.getByRole("textbox", { name: "Name" });
    await expect(field).toBeFocused();
    await page.keyboard.type("n");
    expect(await inputs(page)).toHaveLength(0);
    await show(true);
    await expect(field).toHaveValue("n");
    expect(await inputs(page)).toMatchObject([
      { target: "next:2", generation: "4", phase: "insert", replacement: "n" },
    ]);
  });

  function paintName(
    page: Page,
    focused: boolean,
    text = "",
    head = text.length,
    changes: Partial<Editing> = {},
  ) {
    const name: HostWireAccessibilityNode = {
      ...node,
      id: "name",
      role: "textField",
      label: "Name",
      actionTarget: "name:2",
      rect: [0, 6, 24, 1],
      value: { type: "text", value: text },
      textSelection: [head, head],
    };
    return page.evaluate(
      ({ node, binding, name, focused, changes }) => {
        window.accessibilityActions.present(
          [
            { ...node, isFocused: !focused },
            { ...name, isFocused: focused },
          ],
          undefined,
          undefined,
          undefined,
          undefined,
          focused
            ? {
                ...binding,
                target: "name:2",
                generation: "4",
                editor: "textField",
                ...changes,
              }
            : binding,
        );
      },
      { node, binding, name, focused, changes },
    );
  }

  for (const result of ["accepted", "outOfScope"] as const) {
    test(`assistive-only editing waits for a focus grant (${result})`, async ({
      page,
    }) => {
      const field: HostWireAccessibilityNode = {
        ...node,
        role: "textField",
        id: "child",
        label: "Child input",
        actionTarget: "child:2",
        rect: [0, 6, 24, 1],
        isFocused: false,
        isAccessibilityFocused: true,
      };
      const show = (requestID?: string) =>
        page.evaluate(
          ({ node, binding, field, result, requestID }) => {
            const target = field.actionTarget;
            if (!target)
              throw new Error("The child input needs an action target");
            window.accessibilityActions.present(
              [node, field],
              requestID ? { requestID, target, result } : undefined,
              undefined,
              { generation: "11", target },
              undefined,
              requestID && result === "accepted"
                ? { ...binding, target, generation: "4", editor: "textField" }
                : binding,
            );
          },
          { node, binding, field, result, requestID },
        );
      await show();
      const input = page.getByRole("textbox", { name: "Child input" });
      await expect(input).toBeFocused();
      await input.fill("hello界");
      await show();
      expect(await inputs(page)).toEqual([]);
      const records = await page.evaluate(
        () => window.accessibilityActions.records,
      );
      const focus = records.filter((line) => line.endsWith(":child%3A2:focus"));
      expect(focus).toHaveLength(1);
      expect(records.some((line) => /:(editText|setValue):/.test(line))).toBe(
        false,
      );
      const requestID = focus[0]?.split(":")[1];
      expect(requestID).toBeTruthy();
      await show(requestID);
      if (result === "accepted") {
        expect(await inputs(page)).toMatchObject([
          { target: "child:2", generation: "4", replacement: "hello界" },
        ]);
      } else {
        expect(await inputs(page)).toEqual([]);
        await expect(input).toHaveValue("");
      }
    });
  }

  test("assistive focus on the granted editor never reissues focus", async ({
    page,
  }) => {
    await page.evaluate(
      ({ node, binding }) => {
        window.accessibilityActions.records.length = 0;
        window.accessibilityActions.present(
          [{ ...node, isAccessibilityFocused: true }],
          undefined,
          undefined,
          { generation: "1", target: node.actionTarget },
          undefined,
          binding,
        );
      },
      { node, binding },
    );
    await page.keyboard.type("z");
    expect(await inputs(page)).toMatchObject([
      { target: "notes:1", replacement: "z" },
    ]);
    expect(
      await page.evaluate(() => window.accessibilityActions.records),
    ).toEqual([]);
  });

  test("typing immediately after Tab follows the confirmed overwrite caret", async ({
    page,
  }) => {
    await paintName(page, false, "abc", 0);
    await page.keyboard.press("Tab");
    const field = page.getByRole("textbox", { name: "Name" });
    await expect(field).toBeFocused();
    await page.keyboard.type("xy");
    expect(await inputs(page)).toHaveLength(0);
    await paintName(page, true, "abc", 0);
    expect(await inputs(page)).toMatchObject([
      { target: "name:2", phase: "insert", replacement: "x", start: 0 },
    ]);
    await paintName(page, true, "xbc", 1, {
      acknowledged: "1",
      revision: "2",
      typingTransformed: true,
    });
    expect((await inputs(page))[1]).toMatchObject({
      target: "name:2",
      phase: "insert",
      replacement: "y",
      start: 1,
    });
    await paintName(page, true, "xyc", 2, {
      acknowledged: "2",
      revision: "3",
      typingTransformed: true,
    });
    await expect(field).toHaveValue("xyc");
  });

  test("a composition started just after Tab survives its matching focus grant", async ({
    page,
  }) => {
    await paintName(page, false);
    await page.keyboard.press("Tab");
    const field = page.getByRole("textbox", { name: "Name" });
    await expect(field).toBeFocused();
    await field.evaluate((element) => {
      element.dispatchEvent(
        new CompositionEvent("compositionstart", { bubbles: true }),
      );
      (element as HTMLInputElement).value = "漢";
    });
    await paintName(page, true);
    expect(await inputs(page)).toEqual([]);
    await field.evaluate((element) =>
      element.dispatchEvent(
        new CompositionEvent("compositionend", { bubbles: true, data: "漢" }),
      ),
    );
    expect(await inputs(page)).toMatchObject([
      { target: "name:2", generation: "4", phase: "commit", replacement: "漢" },
    ]);
  });

  test("immediately tabbing away from a newly filled field retains the committed text", async ({
    page,
  }) => {
    const notes = page.getByRole("textbox", { name: "Notes" });
    const field = page.getByRole("textbox", { name: "Name" });
    await paintName(page, false);
    await page.keyboard.press("Tab");
    await field.fill("Ada");
    await page.keyboard.press("Shift+Tab");
    await expect(notes).toBeFocused();
    expect(await inputs(page)).toHaveLength(0);
    await paintName(page, true);
    await expect(field).toHaveValue("Ada");
    await expect(notes).toBeFocused();
    expect(await inputs(page)).toMatchObject([
      { target: "name:2", generation: "4", replacement: "Ada" },
    ]);
    await paintName(page, true, "Ada", 3, { acknowledged: "1", revision: "2" });
    await expect(notes).toBeFocused();
    const order = await page.evaluate(() =>
      window.accessibilityActions.inputRecords
        .filter(
          (record) =>
            record.endsWith(":focus") || record.includes("textEdit2:"),
        )
        .map((record) => record.split(":")[0]),
    );
    expect(order).toEqual([
      "\x1eaccessibility",
      "\x1etextEdit2",
      "\x1eaccessibility",
    ]);
  });

  test("read-only deletion cannot navigate away while a focus grant is pending", async ({
    page,
  }) => {
    const editor = page.getByRole("textbox", { name: "Notes" });
    const fields: Partial<HostWireAccessibilityNode> = {
      properties: { readOnly: true },
      actions: ["focus", "selectText"],
      isFocused: false,
    };
    await paint(
      page,
      {
        target: "scene",
        generation: "4",
        editor: undefined,
        editable: undefined,
        caret: undefined,
        capture: [],
      },
      "Review",
      fields,
    );
    await editor.focus();
    const canceled = await editor.evaluate((element) =>
      [
        { key: "Backspace" },
        { key: "Delete" },
        { key: "Backspace", shiftKey: true },
        { key: "Backspace", isComposing: true },
        { key: "c", ctrlKey: true },
        { key: "ArrowLeft", altKey: true },
      ].map(
        (key) =>
          !element.dispatchEvent(
            new KeyboardEvent("keydown", {
              ...key,
              bubbles: true,
              cancelable: true,
            }),
          ),
      ),
    );
    expect(canceled).toEqual([true, true, true, false, false, false]);
    await editor.press("Backspace");
    await expect(editor).toHaveValue("Review");
    expect(await inputs(page)).toEqual([]);
  });

  test("a selectable-only editor supports named Find, software input and IME in its filter", async ({
    page,
  }) => {
    const fields: Partial<HostWireAccessibilityNode> = {
      properties: { readOnly: true },
      actions: ["focus", "selectText", "custom"],
      customActions: ["Find (Ctrl+F)", "Copy (Ctrl+C)"],
    };
    const editor = page.getByRole("textbox", { name: "Notes" });
    await paint(page, { editable: false }, "Review", fields);
    await expect(editor).toHaveJSProperty("readOnly", true);
    await page
      .getByRole("button", { name: "Find (Ctrl+F)", exact: true })
      .evaluate((button) => (button as HTMLButtonElement).click());
    const names = await page.evaluate(() =>
      window.accessibilityActions.records.filter((record) =>
        record.includes(":custom:name:"),
      ),
    );
    expect(names.map(decodeURIComponent)).toEqual([
      expect.stringContaining(":custom:name:Find (Ctrl+F)"),
    ]);
    const panel: Partial<Editing> = {
      generation: "4",
      panelActive: true,
      editable: false,
      capture: [{ key: "backspace", modifiers: 0 }],
    };
    await paint(page, panel, "Review", fields);
    await expect(editor).toHaveJSProperty("readOnly", false);
    await expect(editor).toHaveAttribute("aria-readonly", "true");
    await editor.evaluate((element) => {
      const event = new InputEvent("beforeinput", {
        data: "a",
        inputType: "insertText",
        bubbles: true,
        cancelable: true,
      });
      element.dispatchEvent(event);
      if (!event.defaultPrevented) throw new Error("filter input escaped");
      element.dispatchEvent(
        new InputEvent("input", {
          data: "a",
          inputType: "insertText",
          bubbles: true,
        }),
      );
    });
    await paint(page, { ...panel, acknowledged: "1" }, "Review", fields);
    await editor.evaluate((element) => {
      (element as HTMLTextAreaElement).value = "Revie";
      element.dispatchEvent(
        new InputEvent("input", {
          inputType: "deleteContentBackward",
          bubbles: true,
        }),
      );
    });
    await paint(page, { ...panel, acknowledged: "2" }, "Review", fields);
    await editor.evaluate((element) => {
      element.dispatchEvent(
        new CompositionEvent("compositionstart", { bubbles: true }),
      );
      (element as HTMLTextAreaElement).value = "Review語";
      element.dispatchEvent(
        new CompositionEvent("compositionend", { data: "語", bubbles: true }),
      );
    });
    await expect(editor).toHaveValue("Review");
    expect(await inputs(page)).toMatchObject([
      { phase: "insert", start: 0, end: 0, replacement: "a" },
      { key: "backspace", modifiers: 0 },
      { phase: "commit", start: 0, end: 0, replacement: "語" },
    ]);
    await paint(
      page,
      { generation: "5", editable: false, acknowledged: "3" },
      "Review",
      fields,
    );
    await expect(editor).toHaveJSProperty("readOnly", true);
    await expect(editor).toHaveValue("Review");
  });

  test("a canceled key and a native history echo never execute twice", async ({
    page,
  }) => {
    const editor = page.locator("textarea");
    await editor.evaluate((element) => {
      element.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Enter",
          bubbles: true,
          cancelable: true,
        }),
      );
      element.dispatchEvent(
        new InputEvent("beforeinput", {
          inputType: "insertLineBreak",
          bubbles: true,
          cancelable: true,
        }),
      );
      (element as HTMLTextAreaElement).value = "unexpected";
      element.dispatchEvent(
        new InputEvent("input", {
          inputType: "insertLineBreak",
          bubbles: true,
        }),
      );
    });
    await expect(editor).toHaveValue("");
    await paint(page, { acknowledged: "1", revision: "2" }, "a");
    expect(await inputs(page)).toMatchObject([{ key: "return" }]);
    await editor.evaluate((element) => {
      element.dispatchEvent(
        new InputEvent("beforeinput", {
          inputType: "historyUndo",
          bubbles: true,
          cancelable: false,
        }),
      );
      (element as HTMLTextAreaElement).value = "obsolete";
      element.dispatchEvent(
        new InputEvent("input", { inputType: "historyUndo", bubbles: true }),
      );
    });
    await expect(editor).toHaveValue("a");
    await paint(page, { acknowledged: "2", revision: "3" });
    expect(await inputs(page)).toMatchObject([
      {},
      { command: "undo", revision: "2" },
    ]);
  });

  test("composition can follow an unacknowledged edit and can be canceled after local preedit", async ({
    page,
  }) => {
    const editor = page.locator("textarea");
    await page.keyboard.type("a");
    const start = async (text: string) =>
      editor.evaluate((element, text) => {
        const input = element as HTMLTextAreaElement;
        input.dispatchEvent(
          new CompositionEvent("compositionstart", { bubbles: true }),
        );
        input.value += text;
        input.dispatchEvent(
          new CompositionEvent("compositionupdate", {
            bubbles: true,
            data: text,
          }),
        );
      }, text);
    await start("日");
    await paint(page, { acknowledged: "1", revision: "2" }, "a");
    await editor.evaluate((element) =>
      element.dispatchEvent(
        new CompositionEvent("compositionend", { bubbles: true, data: "日" }),
      ),
    );
    expect(await inputs(page)).toMatchObject([
      {},
      { phase: "commit", revision: "2", start: 1, replacement: "日" },
    ]);
    await paint(page, { acknowledged: "2", revision: "3" }, "a日");
    await start("本");
    await editor.evaluate((element) =>
      element.dispatchEvent(
        new CompositionEvent("compositionend", { bubbles: true, data: "" }),
      ),
    );
    await expect(editor).toHaveValue("a日");
    expect(await inputs(page)).toHaveLength(2);
  });

  test("clipboard denial consumes one paste gesture and a fresh command can retry", async ({
    page,
  }) => {
    await page.evaluate(() => {
      let reads = 0;
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: {
          async readText() {
            if (++reads === 1)
              throw new DOMException("denied", "NotAllowedError");
            return "new value";
          },
        },
      });
    });
    const paste = () =>
      page.locator("textarea").evaluate((element) => {
        element.dispatchEvent(
          new KeyboardEvent("keydown", {
            key: "v",
            metaKey: true,
            cancelable: true,
            bubbles: true,
          }),
        );
        const event = new Event("paste", { cancelable: true, bubbles: true });
        Object.defineProperty(event, "clipboardData", {
          value: { getData: () => "duplicate" },
        });
        element.dispatchEvent(event);
      });
    await paste();
    const denied: Partial<Editing> = {
      acknowledged: "1",
      clipboard: { id: "7", operation: "read" },
    };
    await paint(page, denied);
    await expect
      .poll(() => inputs(page))
      .toMatchObject([
        { sequence: "1" },
        { requestID: "7", outcome: "denied" },
      ]);
    await paint(page, denied);
    await paint(page, { acknowledged: "2" });
    expect(await inputs(page)).toHaveLength(2);
    await paste();
    await paint(page, {
      acknowledged: "3",
      clipboard: { id: "8", operation: "read" },
    });
    await expect
      .poll(() => inputs(page))
      .toMatchObject([
        {},
        {},
        { sequence: "3" },
        { requestID: "8", outcome: "text", text: "new value" },
      ]);
  });

  test("a secure composition cannot cross a change to a plain input with the same target", async ({
    page,
  }) => {
    await paint(
      page,
      { editor: "secureField", generation: "4", caret: undefined },
      "",
      {
        role: "secureField",
        actions: ["focus", "editText"],
        textSelection: undefined,
        value: undefined,
      },
    );
    const password = page.locator("input[type=password]");
    await password.focus();
    const previous = await password.evaluateHandle((element) => {
      const input = element as HTMLInputElement;
      input.dispatchEvent(
        new CompositionEvent("compositionstart", { bubbles: true }),
      );
      input.value = "draft";
      input.dispatchEvent(
        new CompositionEvent("compositionupdate", {
          bubbles: true,
          data: "draft",
        }),
      );
      return input;
    });
    await expect(page.locator(".webhost-scene__preedit")).toHaveCount(0);
    await paint(page, { editor: "textField", generation: "5" }, "public", {
      role: "textField",
    });
    expect(
      await previous.evaluate((input) => {
        input.dispatchEvent(
          new CompositionEvent("compositionend", {
            bubbles: true,
            data: "draft",
          }),
        );
        input.dispatchEvent(
          new InputEvent("input", {
            bubbles: true,
            inputType: "insertFromComposition",
          }),
        );
        return {
          connected: input.isConnected,
          clear: input.value === "",
          password: input.type === "password",
        };
      }),
    ).toEqual({ connected: false, clear: true, password: true });
    await previous.dispose();
    await expect(page.getByRole("textbox", { name: "Notes" })).toHaveValue(
      "public",
    );
    expect(await inputs(page)).toHaveLength(0);
  });

  test("a stale composition never mutates another focus generation", async ({
    page,
  }) => {
    await page.locator("textarea").evaluate((element) => {
      element.dispatchEvent(
        new CompositionEvent("compositionstart", { bubbles: true }),
      );
      (element as HTMLTextAreaElement).value = "draft";
    });
    await paint(page, { generation: "4", revision: "2" }, "authoritative");
    await page.locator("textarea").evaluate((element) => {
      element.dispatchEvent(
        new CompositionEvent("compositionend", {
          bubbles: true,
          data: "draft",
        }),
      );
    });
    await expect(page.locator("textarea")).toHaveValue("authoritative");
    expect(await inputs(page)).toHaveLength(0);
  });
});

test.describe("Browser editing pointers", () => {
  test.use({ hasTouch: true });

  test.beforeEach(async ({ page }) => {
    await page.goto("/health");
    await page.addScriptTag({
      url: "/accessibility-actions.js",
      type: "module",
    });
    await page.waitForFunction(() => !!window.accessibilityActions);
  });

  test("a plain-text drop includes the hit cell and rejects a secure proxy", async ({
    page,
  }) => {
    await paint(page);
    const drop = () =>
      page.locator("canvas").evaluate((canvas) => {
        const { cellWidth, cellHeight } = window.accessibilityActions.metrics;
        const bounds = canvas.getBoundingClientRect();
        const event = new Event("drop", { bubbles: true, cancelable: true });
        Object.defineProperties(event, {
          clientX: { value: bounds.left + cellWidth * 3.25 },
          clientY: { value: bounds.top + cellHeight * 0.5 },
          dataTransfer: {
            value: { types: ["text/plain"], getData: () => "literal\ntext" },
          },
        });
        canvas.dispatchEvent(event);
        return event.defaultPrevented;
      });
    expect(await drop()).toBe(true);
    expect(await inputs(page)).toMatchObject([
      {
        phase: "paste",
        replacement: "literal\ntext",
        dropX: 3,
        dropY: 0,
        start: 0,
        end: 0,
        anchor: 0,
        head: 0,
      },
    ]);
    await paint(
      page,
      { editor: "secureField", generation: "4", caret: undefined },
      "",
      {
        role: "secureField",
        actions: ["focus", "editText"],
        textSelection: undefined,
        value: undefined,
      },
    );
    expect(await drop()).toBe(true);
    expect(await inputs(page)).toHaveLength(1);
  });

  test("touch selection handles use the directed caret geometry and a finger-sized hit area", async ({
    page,
  }) => {
    await paint(
      page,
      {
        anchorBounds: [3, 1, 1, 1],
        caret: [12, 2, 1, 1],
        selectionRects: [
          [3, 1, 6, 1],
          [0, 2, 12, 1],
        ],
      },
      "some sample text",
      { textSelection: [3, 12] },
    );
    await page.locator("textarea").focus();
    const box = await page.locator("canvas").boundingBox();
    if (!box) throw new Error("Expected a canvas");
    const { cellWidth, cellHeight } = await page.evaluate(
      () => window.accessibilityActions.metrics,
    );
    await page.touchscreen.tap(box.x + cellWidth * 22, box.y + cellHeight * 2);
    const handles = page.locator(".webhost-scene__selection-handle");
    await expect(handles).toHaveCount(2);
    // A repaint replaces both handles. Read the visible handle's geometry
    // in one page task so a detached element cannot lose its bounding box.
    await expect(handles.last()).toBeVisible();
    const handle = await handles.last().evaluate((element) => {
      const { x, y, width } = element.getBoundingClientRect();
      return { x, y, width };
    });
    expect(handle.width).toBeGreaterThan(0);
    await page.evaluate(() => {
      window.accessibilityActions.inputRecords.length = 0;
    });
    await page.touchscreen.tap(handle.x + handle.width + 4, handle.y + 7);
    const pointer = await page.evaluate(() =>
      window.accessibilityActions.inputRecords
        .find((r) => r.startsWith("\x1emouse2:") && r.includes(":down:"))
        ?.split(":"),
    );
    expect(pointer?.[5]).toBe("1");
    expect(Number(pointer?.[7])).toBeCloseTo(12.01, 1);
    expect(Number(pointer?.[8])).toBeCloseTo(2.5, 1);
  });
});
