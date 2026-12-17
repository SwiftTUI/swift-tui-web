import { expect, test } from "@playwright/test";
import type {} from "./AccessibilityActions.browser.ts";
import type {} from "./compiled-wasm.fixture.ts";

test("a compiled live update announces its value and retains control focus", async ({
  page,
}) => {
  await page.goto("/compiled-wasm.html");
  await page.getByRole("button", { name: "Start accessibility scene" }).click();
  const activate = page.getByRole("button", { name: "Activate", exact: true });
  for (const count of [1, 2]) {
    await activate.press("Enter");
    const message = `Activated ${count}`;
    await expect
      .poll(() =>
        page.evaluate(() => window.__compiledWasm.paintedText("accessibility")),
      )
      .toContain(message);
    await expect(activate).toBeFocused();
    const announcer = page.locator(".webhost-scene__accessibility-announcer");
    await expect(announcer).toHaveAttribute("aria-live", "polite");
    await expect(announcer).toHaveText("");
    const alternative = announcer.getByRole("img");
    await expect(alternative).toHaveAccessibleName(message);
    await expect(alternative).toHaveAttribute("alt", message);
    await expect(alternative).not.toHaveAttribute("src");
    await expect(alternative).not.toHaveAttribute("role");
  }
  await page.evaluate(() => window.__compiledWasm.dispose());
});

test("live alternatives preserve Unicode, priority and repeated delivery without replaying idle frames", async ({
  page,
}) => {
  await page.goto("/health");
  await page.addScriptTag({ url: "/accessibility-actions.js", type: "module" });
  await page.waitForFunction(() => !!window.accessibilityActions);
  const result = await page.evaluate(() => {
    const api = window.accessibilityActions;
    const announcements = [
      { message: "Café 漢字 🙂", politeness: "polite" },
      { message: "Urgent Ångström", politeness: "assertive" },
      { message: "Café 漢字 🙂", politeness: "polite" },
    ];
    const announcer = document.querySelector(
      ".webhost-scene__accessibility-announcer",
    )!;
    api.present([], undefined, announcements);
    const first = announcer.firstElementChild!;
    const firstLabel = first.getAttribute("aria-label");
    const priority = announcer.getAttribute("aria-live");
    api.present([], undefined, announcements);
    const second = announcer.firstElementChild!;
    const secondLabel = second.getAttribute("aria-label");
    api.present([]);
    const unchanged = announcer.firstElementChild === second;
    const text = announcer.textContent;
    const selection = window.getSelection();
    selection?.selectAllChildren(document.body);
    const copiedAnnouncement = selection
      ?.toString()
      .includes("Urgent Ångström");
    selection?.removeAllRanges();
    api.present([], undefined, [{ message: "", politeness: "polite" }]);
    const emptyChildren = announcer.childElementCount;
    api.present([], undefined, [{ message: " \n ", politeness: "polite" }]);
    const blankChildren = announcer.childElementCount;
    api.dispose();
    return {
      firstLabel,
      secondLabel,
      priority,
      replaced: first !== second,
      unchanged,
      text,
      copiedAnnouncement,
      emptyChildren,
      blankChildren,
    };
  });
  expect(result).toEqual({
    firstLabel: "Urgent Ångström\nCafé 漢字 🙂\nCafé 漢字 🙂",
    secondLabel: "Urgent Ångström\nCafé 漢字 🙂\nCafé 漢字 🙂",
    priority: "assertive",
    replaced: true,
    unchanged: true,
    text: "",
    copiedAnnouncement: false,
    emptyChildren: 0,
    blankChildren: 0,
  });
});
