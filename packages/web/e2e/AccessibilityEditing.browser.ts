import { expect, test } from "@playwright/test";
import type { HostWireAccessibilityNode } from "../dist/index.js";
import type {} from "./AccessibilityActions.browser.ts";

// Fixtures contain public sample text; secure-field checks retain no payloads.
test.use({ trace: "off", screenshot: "off", video: "off" });
const editor: HostWireAccessibilityNode = {
  id: "editor",
  actionTarget: "editor:1",
  role: "textEditor",
  label: "Notes",
  rect: [0, 0, 30, 4],
  actions: ["focus", "setValue", "editText", "selectText"],
  value: { type: "text", value: "alpha mistake\nsecond line" },
  textSelection: [0, 0],
};
for (const renderer of ["canvas", "dom"] as const) {
  test.describe(renderer, () => {
    test.beforeEach(async ({ page }) => {
      await page.goto(`/health?renderer=${renderer}`);
      await page.addScriptTag({
        url: "/accessibility-actions.js",
        type: "module",
      });
      await page.waitForFunction(() => !!window.accessibilityActions);
      await page.evaluate(
        (node) => window.accessibilityActions.present([node]),
        editor,
      );
    });

    test("surface IME Enter is ignored without dropping ordinary mobile character keys", async ({
      page,
    }) => {
      const result = await page
        .locator(".webhost-scene__terminal")
        .evaluate((element) => {
          const api = window.accessibilityActions;
          api.inputRecords.length = 0;
          const confirming = new KeyboardEvent("keydown", {
            key: "Enter",
            keyCode: 229,
            bubbles: true,
            cancelable: true,
          });
          element.dispatchEvent(confirming);
          const confirmingKeys = [...api.inputRecords];
          element.dispatchEvent(
            new KeyboardEvent("keydown", {
              key: "a",
              keyCode: 229,
              bubbles: true,
              cancelable: true,
            }),
          );
          return {
            confirmingKeys,
            prevented: confirming.defaultPrevented,
            keys: api.inputRecords,
          };
        });
      expect(result.confirmingKeys).toEqual([]);
      expect(result.prevented).toBe(false);
      expect(result.keys).toHaveLength(1);
      expect(result.keys[0]).toContain("key:character:");
    });

    for (const role of ["textField", "secureField"] as const) {
      test(`${role} leaves IME confirmation to the editor and forwards ordinary Enter`, async ({
        page,
      }) => {
        await page.evaluate(
          (role) =>
            window.accessibilityActions.present([
              {
                id: "field",
                actionTarget: "field:1",
                role,
                label: "Input",
                rect: [0, 0, 30, 1],
                actions: ["focus", "editText", "selectText"],
                value: { type: "text", value: "" },
                textSelection: [0, 0],
              },
            ]),
          role,
        );
        const input = page.locator("input[data-accessibility-id='field']");
        await input.focus();
        const result = await input.evaluate((element) => {
          const api = window.accessibilityActions;
          const keys = () =>
            api.inputRecords.filter((r) => r.startsWith("\u001ekey:"));
          const dispatch = (init: KeyboardEventInit) => {
            const event = new KeyboardEvent("keydown", {
              bubbles: true,
              cancelable: true,
              ...init,
            });
            element.dispatchEvent(event);
            return event.defaultPrevented;
          };
          api.inputRecords.length = 0;
          element.dispatchEvent(
            new CompositionEvent("compositionstart", { bubbles: true }),
          );
          // Candidate selection and Tab must stay with the editor, even when
          // the keyboard event omits isComposing but composition is active.
          const prevented = [
            dispatch({ key: "Enter", isComposing: true }),
            dispatch({ key: "Enter" }),
            dispatch({ key: "Tab" }),
            dispatch({ key: "Escape" }),
          ];
          element.dispatchEvent(
            new CompositionEvent("compositionend", { bubbles: true }),
          );
          prevented.push(dispatch({ key: "Enter", keyCode: 229 }));
          const confirmingKeys = [...keys()];
          const ordinaryPrevented = dispatch({ key: "Enter", keyCode: 13 });
          return {
            prevented,
            confirmingKeys,
            ordinaryPrevented,
            keys: keys(),
            focused: document.activeElement === element,
          };
        });
        expect(result.prevented).toEqual([false, false, false, false, false]);
        expect(result.confirmingKeys).toEqual([]);
        expect(result.ordinaryPrevented).toBe(true);
        expect(result.keys).toHaveLength(1);
        expect(result.keys[0]).toContain("key:return:");
        expect(result.focused).toBe(true);
      });
    }

    test("composition survives incoming frames and commits text and caret once", async ({
      page,
    }) => {
      const input = page.getByRole("textbox", { name: "Notes" });
      await input.focus();
      const result = await input.evaluate((element, model) => {
        const input = element as HTMLTextAreaElement;
        const api = window.accessibilityActions;
        api.records.length = 0;
        input.dispatchEvent(
          new CompositionEvent("compositionstart", { bubbles: true }),
        );
        input.value = "café";
        input.setSelectionRange(4, 4);
        input.dispatchEvent(
          new InputEvent("input", {
            bubbles: true,
            isComposing: true,
            inputType: "insertCompositionText",
          }),
        );
        api.present([model]);
        const during = {
          value: input.value,
          head: input.selectionEnd,
          requests: api.records.length,
        };
        input.dispatchEvent(
          new CompositionEvent("compositionend", { bubbles: true, data: "é" }),
        );
        input.dispatchEvent(
          new InputEvent("input", {
            bubbles: true,
            inputType: "insertFromComposition",
          }),
        );
        api.present([model]);
        return { during, after: input.value, requests: [...api.records] };
      }, editor);
      expect(result.during).toEqual({ value: "café", head: 4, requests: 0 });
      expect(result.after).toBe("café");
      expect(result.requests).toHaveLength(1);
      expect(result.requests[0]).toContain(":editText:text:caf%C3%A9:4:4");
      await page.evaluate(
        ({ model, request }) =>
          window.accessibilityActions.present(
            [
              {
                ...model,
                value: { type: "text", value: "café" },
                textSelection: [4, 4],
              },
            ],
            {
              requestID: request.split(":")[1]!,
              target: model.actionTarget!,
              result: "accepted",
            },
          ),
        { model: editor, request: result.requests[0]! },
      );
      await expect(input).toHaveValue("café");
      await input.evaluate((element) =>
        (element as HTMLTextAreaElement).setSelectionRange(1, 4, "backward"),
      );
      await expect
        .poll(() =>
          page.evaluate(() =>
            window.accessibilityActions.records
              .filter((record) => record.includes(":selectText:"))
              .at(-1),
          ),
        )
        .toContain(":selectText:text:caf%C3%A9:4:1");
    });

    test("an unacknowledged caret selection cannot hold replacement text", async ({
      page,
    }) => {
      const notes = page.getByRole("textbox", { name: "Notes" });
      await notes.focus();
      await notes.evaluate((element) =>
        (element as HTMLTextAreaElement).setSelectionRange(2, 5, "backward"),
      );
      await expect
        .poll(() =>
          page.evaluate(() =>
            window.accessibilityActions.records.some((r) =>
              r.includes(":selectText:"),
            ),
          ),
        )
        .toBe(true);
      const state = await notes.evaluate((element, model) => {
        const input = element as HTMLTextAreaElement;
        window.accessibilityActions.present([model]);
        const retained = [
          input.selectionStart,
          input.selectionEnd,
          input.selectionDirection,
        ];
        window.accessibilityActions.present([
          {
            ...model,
            value: { type: "text", value: "new text" },
            textSelection: [3, 3],
          },
        ]);
        return {
          retained,
          value: input.value,
          caret: [input.selectionStart, input.selectionEnd],
        };
      }, editor);
      expect(state).toEqual({
        retained: [2, 5, "backward"],
        value: "new text",
        caret: [3, 3],
      });
    });

    test("middle correction and native undo preserve selection through acknowledgements", async ({
      page,
    }) => {
      const input = page.getByRole("textbox", { name: "Notes" });
      await input.focus();
      await input.evaluate((element) =>
        (element as HTMLTextAreaElement).setSelectionRange(6, 13),
      );
      await expect
        .poll(() =>
          page.evaluate(() =>
            window.accessibilityActions.records.some((record) =>
              record.includes(
                ":selectText:text:alpha%20mistake%0Asecond%20line:6:13",
              ),
            ),
          ),
        )
        .toBe(true);
      await input.pressSequentially("fixed");
      await expect(input).toHaveValue("alpha fixed\nsecond line");
      const selection = await input.evaluate((element) => ({
        start: (element as HTMLTextAreaElement).selectionStart,
        end: (element as HTMLTextAreaElement).selectionEnd,
      }));
      expect(selection).toEqual({ start: 11, end: 11 });
      await page.evaluate((model) => {
        const api = window.accessibilityActions;
        const request = api.records
          .filter((record) => record.includes(":editText:"))
          .at(-1)!;
        api.present(
          [
            {
              ...model,
              value: { type: "text", value: "alpha fixed\nsecond line" },
              textSelection: [11, 11],
            },
          ],
          {
            requestID: request.split(":")[1]!,
            target: model.actionTarget!,
            result: "accepted",
          },
        );
      }, editor);
      await expect(input).toBeFocused();
      await input.press(process.platform === "darwin" ? "Meta+z" : "Control+z");
      await expect(input).toHaveValue("alpha mistake\nsecond line");
      await expect
        .poll(() =>
          page.evaluate(() =>
            window.accessibilityActions.records
              .filter((record) => record.includes(":editText:"))
              .at(-1),
          ),
        )
        .toContain(":editText:text:alpha%20mistake%0Asecond%20line:");
    });

    test("authoritative selection preserves direction and retired composition cannot edit a replacement", async ({
      page,
    }) => {
      const input = page.getByRole("textbox", { name: "Notes" });
      await input.focus();
      await page.evaluate(
        (model) =>
          window.accessibilityActions.present([
            { ...model, textSelection: [13, 6] },
          ]),
        editor,
      );
      expect(
        await input.evaluate((element) => {
          const input = element as HTMLTextAreaElement;
          return [
            input.selectionStart,
            input.selectionEnd,
            input.selectionDirection,
          ];
        }),
      ).toEqual([6, 13, "backward"]);
      const counts = await input.evaluate((element, model) => {
        const api = window.accessibilityActions;
        element.dispatchEvent(
          new CompositionEvent("compositionstart", { bubbles: true }),
        );
        (element as HTMLTextAreaElement).value = "intermediate";
        api.present([{ ...model, actionTarget: "editor:2" }]);
        const before = api.records.length;
        element.dispatchEvent(
          new CompositionEvent("compositionend", { bubbles: true }),
        );
        element.dispatchEvent(new InputEvent("input", { bubbles: true }));
        return [
          before,
          api.records.length,
          (element as HTMLTextAreaElement).value,
        ];
      }, editor);
      expect(counts[1]).toBe(counts[0]);
      expect(counts[2]).toBe("");
    });

    test("heading and paragraph text remain selectable across unchanged frames", async ({
      page,
    }) => {
      const result = await page.evaluate(() => {
        // The packaged native host disables surface selection globally.
        document.body.style.userSelect = "none";
        document.body.style.setProperty("-webkit-user-select", "none");
        const api = window.accessibilityActions;
        const nodes: HostWireAccessibilityNode[] = [
          {
            id: "heading",
            role: "heading(level: 2)",
            label: "Résumé",
            rect: [0, 0, 20, 1],
            properties: { language: "fr" },
          },
          {
            id: "ordinary",
            role: "group",
            label: "Ordinary source text.",
            rect: [0, 3, 30, 1],
            properties: { textKind: "plain" },
          },
          {
            id: "prose",
            role: "group",
            label: "Bonjour le monde.",
            rect: [0, 1, 30, 2],
            properties: { textKind: "paragraph", language: "fr" },
          },
        ];
        api.present(nodes);
        const heading = document.querySelector(
          '[data-accessibility-id="heading"]',
        )!;
        const text = heading.firstChild!;
        const range = document.createRange();
        range.setStart(text, 0);
        range.setEnd(text, 6);
        const selection = window.getSelection()!;
        selection.removeAllRanges();
        selection.addRange(range);
        api.present(nodes);
        return {
          selected: selection.toString(),
          textRetained: heading.firstChild === text,
          labels: heading.getAttribute("aria-label"),
          language: heading.getAttribute("lang"),
        };
      });
      expect(result).toEqual({
        selected: "Résumé",
        textRetained: true,
        labels: null,
        language: "fr",
      });
      await expect(
        page.getByRole("heading", { name: "Résumé", level: 2 }),
      ).toHaveCount(1);
      await expect(page.getByRole("paragraph")).toHaveText("Bonjour le monde.");
      const ordinary = page.locator('[data-accessibility-id="ordinary"]');
      await expect(ordinary).toHaveText("Ordinary source text.");
      await expect(ordinary).not.toHaveAttribute("aria-label");
    });
  });
}
