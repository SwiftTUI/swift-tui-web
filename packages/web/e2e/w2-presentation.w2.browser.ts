// W2 presentation checks for Canvas pixels, assistive reading order and focus.
import { expect, test } from "@playwright/test";
import type { HostWireAccessibilityNode } from "./w2-adversarial.fixture.ts";

test.beforeEach(async ({ page }) => {
  await page.goto("/");
  await page.addScriptTag({ url: "/w2-adversarial.js", type: "module" });
  await page.waitForFunction(() => !!window.__w2);
});
test.afterEach(async ({ page }) => {
  await page.evaluate(() => window.__w2?.disposeAll()).catch(() => {});
});

const tree: HostWireAccessibilityNode[] = [
  { id: "root", role: "group", label: "Root", rect: [0, 0, 40, 12] },
  {
    id: "root/title",
    parentId: "root",
    role: "heading(level: 1)",
    label: "Title",
    rect: [0, 0, 20, 1],
  },
  {
    id: "root/button",
    parentId: "root",
    role: "button",
    label: "Press",
    rect: [0, 2, 8, 1],
    actionTarget: "b:1",
    actions: ["focus", "activate"],
  },
  {
    id: "root/status",
    parentId: "root",
    role: "status",
    label: "Ready",
    rect: [0, 4, 20, 1],
    liveRegion: "polite",
  },
  {
    id: "root/hidden",
    parentId: "root",
    role: "group",
    label: "Secret",
    rect: [0, 6, 20, 1],
    hidden: true,
  },
];

test("the semantic tree exposes the expected reading order without hidden nodes (w2s044, w2s045)", async ({
  page,
}) => {
  const result = await page.evaluate(async (nodes) => {
    const id = await window.__w2.create();
    window.__w2.presentAccessibility(id, nodes);
    await window.__w2.settle();
    return window.__w2.accessibility(id);
  }, tree);
  expect(result.order).toEqual([
    "root",
    "root/title",
    "root/button",
    "root/status",
  ]);
  expect(result.roles["root/title"]).toBe("heading");
  expect(result.roles["root/button"]).toBe("button");
  expect(result.labels["root/button"]).toBe("Press");
  expect(result.labels["root/status"]).toBe("Ready");
});

test("the focus ring occupies the focused cell rectangle (w2s046)", async ({
  page,
}) => {
  const ring = await page.evaluate(async () => {
    const focused: HostWireAccessibilityNode[] = [
      {
        id: "field",
        role: "textField",
        label: "Field",
        rect: [2, 1, 6, 2],
        isFocused: true,
        cursorAnchor: [3, 1],
      },
    ];
    const id = await window.__w2.create();
    window.__w2.presentAccessibility(id, focused);
    await window.__w2.settle();
    document.querySelector<HTMLElement>(".webhost-scene__terminal")!.focus();
    await window.__w2.settle();
    return window.__w2.focusRingCells(id);
  });
  expect(ring).toEqual([2, 1, 6, 2]);
});

test("the caret shows only for text-input roles (w2s047)", async ({ page }) => {
  const result = await page.evaluate(async () => {
    const make = async (role: string) => {
      const id = await window.__w2.create();
      window.__w2.presentAccessibility(id, [
        {
          id: "n",
          role,
          label: "N",
          rect: [0, 0, 6, 1],
          isFocused: true,
          cursorAnchor: [1, 0],
        },
      ]);
      await window.__w2.settle();
      const terminals = document.querySelectorAll<HTMLElement>(
        ".webhost-scene__terminal",
      );
      terminals[terminals.length - 1]?.focus();
      await window.__w2.settle();
      return window.__w2.caretVisible(id);
    };
    return { textField: await make("textField"), button: await make("button") };
  });
  expect(result.textField).toBe(true);
  expect(result.button).toBe(false);
});

test("a reverse-video cell swaps foreground and background (w2s050)", async ({
  page,
}) => {
  const result = await page.evaluate(async () => {
    const frame = {
      width: 4,
      height: 1,
      styles: [null, { fg: "#ff0000", bg: "#0000ff", em: 16 }] as (null | {
        fg: string;
        bg: string;
        em: number;
      })[],
      rows: [[[0, " ", 1, 1]]] as [number, string, number, number][][],
    };
    const canvas = await window.__w2.create({
      mountWidth: 200,
      mountHeight: 80,
    });
    window.__w2.present(canvas, frame);
    await window.__w2.settle();
    return window.__w2.canvasPixel(canvas, 0, 0);
  });
  expect(result).toEqual([255, 0, 0, 255]);
});
