import { expect, type Page, test } from "@playwright/test";
import type {
  HostWireAccessibilityActionResponse,
  HostWireAccessibilityAnnouncement,
  HostWireAccessibilityFocusRequest,
  HostWireAccessibilityNode,
} from "../dist/index.js";

declare global {
  interface Window {
    accessibilityActions: {
      records: string[];
      inputRecords: string[];
      geometry: import("../dist/index.js").WebHostSceneRuntime["geometrySnapshot"];
      dispose(): void;
      metrics: { cellWidth: number; cellHeight: number };
      present(
        nodes: HostWireAccessibilityNode[],
        response?: HostWireAccessibilityActionResponse,
        announcements?: HostWireAccessibilityAnnouncement[],
        focusRequest?: HostWireAccessibilityFocusRequest,
        epoch?: number,
      ): void;
    };
  }
}

const nodes: HostWireAccessibilityNode[] = [
  {
    id: "button",
    actionTarget: "1:button",
    role: "button",
    label: "Increment",
    rect: [0, 0, 10, 1],
    actions: ["focus", "activate"],
  },
  {
    id: "toggle",
    actionTarget: "2:toggle",
    role: "toggle",
    label: "Enabled",
    rect: [0, 1, 10, 1],
    actions: ["focus", "activate", "setValue"],
    value: { type: "boolean", value: false },
  },
  {
    id: "slider",
    actionTarget: "3:slider",
    role: "slider",
    label: "Gain",
    rect: [0, 2, 10, 1],
    actions: ["focus", "increment", "decrement", "setValue"],
    value: { type: "number", value: 2 },
    valueMin: 0,
    valueMax: 10,
    valueStep: 1,
  },
  {
    id: "text",
    actionTarget: "4:text",
    role: "textField",
    label: "Name",
    rect: [0, 3, 10, 1],
    actions: ["focus", "setValue"],
    value: { type: "text", value: "" },
  },
  {
    id: "disabled",
    actionTarget: "5:disabled",
    role: "button",
    label: "Unavailable",
    rect: [0, 4, 10, 1],
    actions: ["focus", "activate"],
    isEnabled: false,
  },
];

async function present(
  page: Page,
  next = nodes,
  response?: HostWireAccessibilityActionResponse,
) {
  await page.evaluate(
    ({ next, response }) => window.accessibilityActions.present(next, response),
    { next, response },
  );
}
async function records(page: Page) {
  return page.evaluate(() => [...window.accessibilityActions.records]);
}

test("a rejected hierarchy does not leave existing controls action-suppressed", async ({
  page,
}) => {
  await page.goto("/health");
  await page.addScriptTag({ url: "/accessibility-actions.js", type: "module" });
  await page.waitForFunction(() => !!window.accessibilityActions);
  await present(page, [nodes[0]]);
  const error = await page.evaluate((button) => {
    try {
      window.accessibilityActions.present([
        button,
        {
          id: "invalid",
          parentId: "invalid",
          role: "group",
          label: "Invalid hierarchy",
          rect: [0, 1, 1, 1],
        },
      ]);
    } catch (error) {
      return String(error);
    }
    return "";
  }, nodes[0]);
  expect(error).toMatch(/HierarchyRequestError|ancestor|itself/);
  await page
    .getByRole("button", { name: "Increment", exact: true })
    .press("Space");
  expect(
    (await records(page)).filter((record) => record.endsWith(":activate")),
  ).toHaveLength(1);
  await present(page, [nodes[0]]);
  await page
    .getByRole("button", { name: "Increment", exact: true })
    .press("Enter");
  expect(
    (await records(page)).filter((record) => record.endsWith(":activate")),
  ).toHaveLength(2);
});

test("row selection buttons expose authoritative pressed state without duplicate actions", async ({
  page,
}) => {
  await page.goto("/health");
  await page.addScriptTag({ url: "/accessibility-actions.js", type: "module" });
  await page.waitForFunction(() => !!window.accessibilityActions);
  const row: HostWireAccessibilityNode = {
    id: "row-selection",
    actionTarget: "row-lifetime",
    role: "button",
    label: "Select row 2",
    rect: [0, 0, 2, 1],
    actions: ["activate"],
    value: { type: "boolean", value: false },
  };
  await present(page, [row]);
  const button = page.getByRole("button", {
    name: "Select row 2",
    pressed: false,
  });
  await button.press("Space");
  expect(await records(page)).toHaveLength(1);
  expect((await records(page))[0]).toContain(":activate");
  await present(page, [{ ...row, value: { type: "boolean", value: true } }]);
  await expect(
    page.getByRole("button", { name: "Select row 2", pressed: true }),
  ).toBeFocused();
  await present(page, [{ ...row, value: undefined }]);
  await expect(
    page.getByRole("button", { name: "Select row 2" }),
  ).not.toHaveAttribute("aria-pressed");
});

test("assistive controls return typed requests and retain pending edits until acknowledgement", async ({
  page,
}) => {
  await page.goto("/health");
  await page.addScriptTag({ url: "/accessibility-actions.js", type: "module" });
  await page.waitForFunction(() => !!window.accessibilityActions);
  await present(page);
  const button = page.getByRole("button", { name: "Increment" });
  await button.focus();
  await button.press("Enter");
  expect(
    (await records(page)).map((record) => record.split(":").slice(2).join(":")),
  ).toEqual(["1%3Abutton:focus", "1%3Abutton:activate"]);
  await page.getByRole("checkbox", { name: "Enabled" }).press("Space");
  await expect(page.getByRole("checkbox", { name: "Enabled" })).toHaveAttribute(
    "aria-checked",
    "false",
  );
  const slider = page.getByRole("slider", { name: "Gain" });
  await slider.press("ArrowUp");
  await slider.press("ArrowDown");
  await slider.press("End");
  expect(
    (await records(page)).some((record) => record.endsWith(":increment")),
  ).toBe(true);
  expect(
    (await records(page)).some((record) => record.endsWith(":decrement")),
  ).toBe(true);
  expect(
    (await records(page)).some((record) =>
      record.endsWith(":setValue:number:10"),
    ),
  ).toBe(true);

  const text = page.getByRole("textbox", { name: "Name" });
  await text.fill("A");
  const firstEdit = (await records(page)).at(-1)!;
  await text.fill("Ada");
  const lastEdit = (await records(page)).at(-1)!;
  const updated = structuredClone(nodes);
  updated[3]!.value = { type: "text", value: "A" };
  await present(page, updated, {
    requestID: firstEdit.split(":")[1]!,
    target: "4:text",
    result: "accepted",
  });
  await expect(text).toHaveValue("Ada");
  const before = await records(page);
  updated[3]!.value = { type: "text", value: "Ada" };
  await present(page, updated, {
    requestID: lastEdit.split(":")[1]!,
    target: "4:text",
    result: "accepted",
  });
  await expect(text).toHaveValue("Ada");
  expect(await records(page)).toEqual(before);
  await expect(text).toBeFocused();

  await text.fill("rejected");
  const rejected = (await records(page)).at(-1)!;
  await present(page, updated, {
    requestID: rejected.split(":")[1]!,
    target: "4:text",
    result: "invalidValue",
  });
  await expect(text).toHaveValue("Ada");
  const beforeDisabled = await records(page);
  await page
    .getByRole("button", { name: "Unavailable" })
    .dispatchEvent("click");
  expect(await records(page)).toEqual(beforeDisabled);
  await page.evaluate(() => {
    const stale = document.querySelector('[data-accessibility-id="button"]')!;
    window.accessibilityActions.present([]);
    stale.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
  expect(await records(page)).toEqual(beforeDisabled);
});

test("unchanged frames preserve navigation past a field and reconcile rejected focus once", async ({
  page,
}) => {
  await page.goto("/health");
  await page.addScriptTag({ url: "/accessibility-actions.js", type: "module" });
  await page.waitForFunction(() => !!window.accessibilityActions);
  const snapshot = structuredClone(nodes);
  snapshot.push({
    id: "password",
    actionTarget: "6:password",
    role: "secureField",
    label: "Password",
    rect: [0, 5, 10, 1],
    actions: ["focus", "setValue"],
    isFocused: true,
  });
  await present(page, snapshot);
  const password = page.getByLabel("Password", { exact: true });
  await expect(password).toHaveAttribute("type", "password");
  await expect(password).not.toHaveAttribute("role");
  const disabled = page.getByRole("button", { name: "Unavailable" });
  await expect(password).toBeFocused();
  await disabled.focus();
  await present(page, snapshot);
  await expect(disabled).toBeFocused();
  await page.evaluate(() => {
    const outside = document.createElement("button");
    outside.textContent = "Outside scene";
    document.body.appendChild(outside);
    outside.focus();
  });
  await present(page, snapshot);
  await expect(
    page.getByRole("button", { name: "Outside scene" }),
  ).toBeFocused();

  // A real runtime focus transition still reaches the browser.
  snapshot.at(-1)!.isFocused = false;
  snapshot[3]!.isFocused = true;
  await present(page, snapshot);
  const name = page.getByRole("textbox", { name: "Name" });
  await expect(name).toBeFocused();
  const button = page.getByRole("button", { name: "Increment" });
  await button.focus();
  const requestID = (await records(page)).at(-1)!.split(":")[1]!;
  await present(page, snapshot);
  await expect(button).toBeFocused();
  const rejected = {
    requestID,
    target: "1:button",
    result: "outOfScope" as const,
  };
  await present(page, snapshot, rejected);
  await expect(name).toBeFocused();
  await disabled.focus();
  await present(page, snapshot, rejected);
  await expect(disabled).toBeFocused();

  // A late acknowledgement must not undo navigation that sent no focus action.
  await button.focus();
  const lateID = (await records(page)).at(-1)!.split(":")[1]!;
  await disabled.focus();
  snapshot[3]!.isFocused = false;
  snapshot[0]!.isFocused = true;
  await present(page, snapshot, {
    requestID: lateID,
    target: "1:button",
    result: "accepted",
  });
  await expect(disabled).toBeFocused();
  await present(page, snapshot);
  await expect(disabled).toBeFocused();
});

for (const renderer of ["canvas", "dom"]) {
  test(`${renderer} assistive bounds match scene coordinates through nested and hidden parents`, async ({
    page,
  }) => {
    await page.goto(`/health?renderer=${renderer}`);
    await page.addScriptTag({
      url: "/accessibility-actions.js",
      type: "module",
    });
    await page.waitForFunction(
      () => window.accessibilityActions?.metrics.cellWidth > 0,
    );
    const group: HostWireAccessibilityNode = {
      id: "group",
      parentId: "root",
      role: "group",
      rect: [7, 3, 25, 8],
    };
    const nested: HostWireAccessibilityNode[] = [
      { id: "root", role: "group", rect: [3, 2, 35, 10] },
      group,
      ...nodes.map((node, index) => ({
        ...node,
        parentId: "group",
        isFocused: node.id === "button",
        rect: [9, 4 + index, 10, 1] as [number, number, number, number],
      })),
      {
        id: "editor",
        parentId: "group",
        role: "textEditor",
        label: "Notes",
        actionTarget: "6:editor",
        actions: ["focus", "setValue"],
        rect: [9, 9, 10, 2],
      },
    ];
    const assertBounds = async () => {
      const surface = await page
        .locator(".webhost-scene__surface")
        .boundingBox();
      if (!surface) throw new Error("Missing painted surface bounds");
      const metrics = await page.evaluate(
        () => window.accessibilityActions.metrics,
      );
      for (const node of nested.filter((node) => !node.hidden)) {
        const box = await page
          .locator(`[data-accessibility-id="${node.id}"]`)
          .boundingBox();
        if (!box) throw new Error(`Missing semantic bounds for ${node.id}`);
        expect(box.x, `${node.id} x`).toBeCloseTo(
          surface.x + node.rect[0] * metrics.cellWidth,
          1,
        );
        expect(box.y, `${node.id} y`).toBeCloseTo(
          surface.y + node.rect[1] * metrics.cellHeight,
          1,
        );
        expect(box.width, `${node.id} width`).toBeCloseTo(
          node.rect[2] * metrics.cellWidth,
          1,
        );
        expect(box.height, `${node.id} height`).toBeCloseTo(
          node.rect[3] * metrics.cellHeight,
          1,
        );
      }
    };
    await present(page, nested);
    await assertBounds();
    const tree = page.locator(".webhost-scene__accessibility-tree");
    const projection = await page
      .locator(
        renderer === "dom"
          ? ".webhost-scene__surface"
          : ".webhost-scene__terminal",
      )
      .boundingBox();
    expect(await tree.boundingBox()).toEqual(projection);
    await expect(tree).toHaveCSS("clip-path", "none");
    await expect(tree).toHaveCSS("overflow", "visible");
    const button = page.getByRole("button", { name: "Increment" });
    await button.focus();
    await button.press("Enter");
    expect((await records(page)).at(-1)).toContain("1%3Abutton:activate");
    // The invisible semantic overlay must not intercept painted-surface clicks.
    expect(
      await button.evaluate((element) => {
        const box = element.getBoundingClientRect();
        return !!document
          .elementFromPoint(box.x + box.width / 2, box.y + box.height / 2)
          ?.closest(".webhost-scene__surface");
      }),
    ).toBe(true);
    // Moving an ancestor must not add its offset to scene-space child bounds.
    group.rect = [5, 1, 25, 8];
    await present(page, nested);
    await assertBounds();
    // A child reparented past a hidden node keeps the same scene-space origin.
    group.hidden = true;
    await present(page, nested);
    await assertBounds();
    await expect(button).toBeFocused();
  });
}

for (const renderer of ["canvas", "dom"]) {
  test(`${renderer} widget properties update in place and resolve only current scene relationships`, async ({
    page,
  }) => {
    await page.goto(`/health?renderer=${renderer}`);
    await page.addScriptTag({
      url: "/accessibility-actions.js",
      type: "module",
    });
    await page.waitForFunction(() => !!window.accessibilityActions);
    const related: HostWireAccessibilityNode[] = [
      {
        id: "label/é",
        role: "group",
        label: "Authored name",
        rect: [0, 1, 20, 1],
      },
      // These IDs collided in the former DOM ID encoding.
      {
        id: "label-2f-é",
        role: "group",
        label: "Other name",
        rect: [0, 2, 20, 1],
      },
      {
        id: "help",
        role: "group",
        label: "Helpful description",
        rect: [0, 3, 20, 1],
      },
      {
        id: "error",
        role: "group",
        label: "Correct this",
        rect: [0, 4, 20, 1],
      },
      {
        id: "hidden",
        role: "group",
        label: "Private",
        hidden: true,
        rect: [0, 5, 20, 1],
      },
    ];
    const field: HostWireAccessibilityNode = {
      ...nodes[3]!,
      properties: {
        selected: false,
        expanded: true,
        required: true,
        invalid: true,
        busy: true,
        readOnly: true,
        description: "Detailed help",
        language: "fr",
        positionInSet: 2,
        setSize: 5,
        labelledBy: ["label/é"],
        describedBy: ["help", "missing", "hidden", "text", "help"],
        errorMessage: ["error"],
        controls: ["help"],
        flowTo: ["error"],
        activeDescendant: "help",
      },
    };
    await present(page, [field, ...related]);
    const input = page.locator('[data-accessibility-id="text"]');
    await expect(input).toHaveAccessibleName("Authored name");
    await expect(input).toHaveAttribute("aria-selected", "false");
    await expect(input).toHaveAttribute("aria-expanded", "true");
    await expect(input).toHaveAttribute("aria-required", "true");
    await expect(input).toHaveAttribute("aria-invalid", "true");
    await expect(input).toHaveAttribute("aria-busy", "true");
    await expect(input).toHaveAttribute("aria-readonly", "true");
    await expect(input).toHaveAttribute("lang", "fr");
    await expect(input).toHaveAttribute("aria-posinset", "2");
    await expect(input).toHaveAttribute("aria-setsize", "5");
    const helpID = await page
      .locator('[data-accessibility-id="help"]')
      .getAttribute("id");
    await expect(input).toHaveAttribute("aria-describedby", helpID!);
    const ids = await page
      .locator("[data-accessibility-id]")
      .evaluateAll((elements) => elements.map((e) => e.id));
    expect(new Set(ids).size).toBe(ids.length);
    await input.focus();
    const url = page.url();
    await input.press("Backspace");
    expect(page.url()).toBe(url);
    await input.evaluate((element) => {
      (element as HTMLInputElement).value = "rejected";
      element.dispatchEvent(new Event("input", { bubbles: true }));
      (element as HTMLElement).dataset.retained = "yes";
    });
    expect((await records(page)).filter((r) => r.includes("setValue"))).toEqual(
      [],
    );
    await present(page, [{ ...field, properties: undefined }, ...related]);
    await expect(input).toHaveAttribute("data-retained", "yes");
    await expect(input).toHaveAccessibleName("Name");
    for (const name of [
      "aria-selected",
      "aria-expanded",
      "aria-required",
      "aria-invalid",
      "aria-busy",
      "aria-readonly",
      "lang",
      "aria-posinset",
      "aria-setsize",
      "aria-labelledby",
      "aria-describedby",
      "aria-errormessage",
      "aria-controls",
      "aria-flowto",
      "aria-activedescendant",
    ]) {
      expect(await input.getAttribute(name)).toBeNull();
    }
    expect(await input.evaluate((e) => (e as HTMLInputElement).readOnly)).toBe(
      false,
    );
    await present(page, [field]);
    expect(await input.getAttribute("aria-describedby")).toBeNull();
    expect(await input.getAttribute("aria-labelledby")).toBeNull();
  });

  test(`${renderer} authored reading and table structure retains one element per identity`, async ({
    page,
  }) => {
    await page.goto(`/health?renderer=${renderer}`);
    await page.addScriptTag({
      url: "/accessibility-actions.js",
      type: "module",
    });
    await page.waitForFunction(() => !!window.accessibilityActions);
    const reading: HostWireAccessibilityNode[] = [
      {
        id: "title",
        role: "group",
        label: "Results",
        rect: [0, 0, 20, 1],
        properties: { headingLevel: 3 },
      },
      {
        id: "paragraph",
        role: "group",
        label: "Bonjour le monde.",
        rect: [0, 1, 20, 2],
        properties: { textKind: "paragraph", language: "fr" },
      },
      {
        id: "table",
        role: "table",
        rect: [0, 3, 20, 5],
        properties: { rowCount: 10, columnCount: 4 },
      },
      {
        id: "row",
        parentId: "table",
        role: "tableRow",
        rect: [0, 3, 20, 1],
        properties: { rowIndex: 2 },
      },
      {
        id: "cell",
        parentId: "row",
        role: "columnHeader",
        label: "Score",
        rect: [0, 3, 10, 1],
        properties: {
          columnIndex: 3,
          rowSpan: 2,
          columnSpan: 1,
          sort: "descending",
        },
      },
    ];
    await present(page, reading);
    await expect(
      page.getByRole("heading", { name: "Results", level: 3 }),
    ).toHaveCount(1);
    const paragraph = page.getByRole("paragraph");
    await expect(paragraph).toHaveText("Bonjour le monde.");
    expect(await paragraph.getAttribute("aria-label")).toBeNull();
    await expect(page.getByRole("table")).toHaveAttribute(
      "aria-rowcount",
      "10",
    );
    await expect(page.getByRole("table")).toHaveAttribute("aria-colcount", "4");
    await expect(page.getByRole("row")).toHaveAttribute("aria-rowindex", "2");
    const cell = page.getByRole("columnheader", { name: "Score" });
    await expect(cell).toHaveAttribute("aria-colindex", "3");
    await expect(cell).toHaveAttribute("aria-rowspan", "2");
    await expect(cell).toHaveAttribute("aria-colspan", "1");
    await expect(cell).toHaveAttribute("aria-sort", "descending");
    await present(
      page,
      reading.map((node) =>
        node.id === "paragraph" ? { ...node, label: "Au revoir." } : node,
      ),
    );
    await expect(paragraph).toHaveText("Au revoir.");
    await expect(
      page.locator('[data-accessibility-id="paragraph"]'),
    ).toHaveCount(1);
    await present(
      page,
      reading.map((node) => ({ ...node, properties: undefined })),
    );
    await expect(page.getByRole("paragraph")).toHaveCount(0);
    expect(
      await page.locator('[data-accessibility-id="paragraph"]').textContent(),
    ).toBe("");
  });
}

for (const renderer of ["canvas", "dom"]) {
  for (const presentation of [
    "menu",
    "list",
    "radioGroup",
    "segmented",
  ] as const) {
    test(`${renderer} ${presentation} picker keeps typed choices and native focus`, async ({
      page,
    }) => {
      await page.goto(`/health?renderer=${renderer}`);
      await page.addScriptTag({
        url: "/accessibility-actions.js",
        type: "module",
      });
      await page.waitForFunction(() => !!window.accessibilityActions);
      const picker: HostWireAccessibilityNode = {
        id: "picker",
        actionTarget: "8:picker",
        role: "picker",
        label: "Mode",
        rect: [0, 0, 24, 6],
        actions: ["focus", "setValue"],
        value: { type: "text", value: "one" },
        selection: {
          presentation,
          options: [
            { id: "one", label: "One", isEnabled: true },
            { id: "two", label: "Two", isEnabled: true },
            { id: "three", label: "Unavailable", isEnabled: false },
          ],
        },
      };
      await present(page, [
        picker,
        { ...nodes[0], id: "after", rect: [0, 7, 10, 1] },
      ]);
      const radio =
        presentation === "radioGroup" || presentation === "segmented";
      const control = radio
        ? page.getByRole("radio", { name: "Two", exact: true })
        : page.getByRole(presentation === "menu" ? "combobox" : "listbox", {
            name: "Mode",
          });
      if (radio) {
        await page.getByRole("radio", { name: "One", exact: true }).focus();
        await page
          .getByRole("radio", { name: "One", exact: true })
          .press("ArrowRight");
        await expect(control).toBeChecked();
      } else {
        await control.focus();
        await control.selectOption("two");
        await expect(control).toHaveValue("two");
      }
      const sent = await records(page);
      expect(
        sent.filter((record) => record.includes(":setValue:")),
      ).toHaveLength(1);
      expect(sent.find((record) => record.includes(":setValue:"))).toContain(
        ":setValue:text:two",
      );
      const requestID = sent
        .find((record) => record.includes(":setValue:"))!
        .split(":")[1];
      // A frame before the action acknowledgement cannot roll back native selection.
      await present(page, [picker]);
      if (radio) await expect(control).toBeChecked();
      else await expect(control).toHaveValue("two");
      picker.value = { type: "text", value: "two" };
      picker.isFocused = true;
      await present(page, [picker], {
        requestID,
        target: picker.actionTarget!,
        result: "accepted",
      });
      await expect(control).toBeFocused();
      const disabled = page.getByRole(radio ? "radio" : "option", {
        name: "Unavailable",
      });
      await expect(disabled).toBeDisabled();
      // Reorder and relabel without replacing the selected DOM choice.
      const handle = await control.elementHandle();
      picker.selection!.options = [
        picker.selection!.options[1],
        picker.selection!.options[0],
      ];
      await present(page, [picker]);
      expect(await control.evaluate((node, old) => node === old, handle)).toBe(
        true,
      );
      await expect(control).toBeFocused();
      picker.selection!.options = picker.selection!.options.filter(
        (option) => option.id !== "two",
      );
      picker.value = { type: "text", value: "one" };
      await present(page, [picker]);
      if (radio)
        await expect(
          page.getByRole("radio", { name: "One", exact: true }),
        ).toBeFocused();
      else await expect(control).toHaveValue("one");
      expect(
        (await records(page)).filter((record) => record.includes(":setValue:")),
      ).toHaveLength(1);
    });
  }
}

for (const renderer of ["canvas", "dom"]) {
  for (const presentation of ["radioGroup", "segmented"] as const) {
    test(`${renderer} ${presentation} options use placed bounds and own pointer activation`, async ({
      page,
    }) => {
      await page.goto(`/health?renderer=${renderer}`);
      await page.addScriptTag({
        url: "/accessibility-actions.js",
        type: "module",
      });
      await page.waitForFunction(() => !!window.accessibilityActions);
      const picker: HostWireAccessibilityNode = {
        id: "placed-picker",
        parentId: "container",
        actionTarget: "9:placed-picker",
        role: "picker",
        label: "Placed choices",
        rect: [5, 2, 24, 7],
        actions: ["focus", "setValue"],
        value: { type: "text", value: "first" },
        selection: {
          presentation,
          options: [
            {
              id: "first",
              label: "First",
              isEnabled: true,
              rect: [6, 4, 4, 1],
            },
            {
              id: "second",
              label: "Second",
              isEnabled: true,
              rect:
                presentation === "radioGroup" ? [6, 5, 20, 1] : [11, 4, 15, 1],
            },
            {
              id: "disabled",
              label: "Unavailable",
              isEnabled: false,
              rect: [6, 6, 20, 1],
            },
          ],
        },
      };
      const container: HostWireAccessibilityNode = {
        id: "container",
        role: "group",
        rect: [3, 1, 30, 10],
      };
      await present(page, [container, picker]);
      const owner = page.getByRole("radiogroup", { name: "Placed choices" });
      const first = page.getByRole("radio", { name: "First", exact: true });
      const second = page.getByRole("radio", { name: "Second", exact: true });
      const assertBounds = async () => {
        const ownerBox = (await owner.boundingBox())!;
        for (const option of picker.selection!.options) {
          const box = (await page
            .getByRole("radio", { name: option.label, exact: true })
            .boundingBox())!;
          const [x, y, width, height] = option.rect!;
          expect(box.x).toBeCloseTo(
            ownerBox.x +
              ((x - picker.rect[0]) * ownerBox.width) / picker.rect[2],
            0,
          );
          expect(box.y).toBeCloseTo(
            ownerBox.y +
              ((y - picker.rect[1]) * ownerBox.height) / picker.rect[3],
            0,
          );
          expect(box.width).toBeCloseTo(
            (width * ownerBox.width) / picker.rect[2],
            0,
          );
          expect(box.height).toBeCloseTo(
            (height * ownerBox.height) / picker.rect[3],
            0,
          );
        }
      };
      await assertBounds();
      await second.click();
      await expect(second).toBeChecked();
      expect(
        (await records(page)).filter((r) => r.includes(":setValue:")),
      ).toHaveLength(1);
      await second.click();
      expect(
        (await records(page)).filter((r) => r.includes(":setValue:")),
      ).toHaveLength(1);
      const unavailable = (await page
        .getByRole("radio", { name: "Unavailable" })
        .boundingBox())!;
      await page.mouse.click(
        unavailable.x + unavailable.width / 2,
        unavailable.y + unavailable.height / 2,
      );
      await expect(second).toBeChecked();
      expect(
        (await records(page)).filter((r) => r.includes(":setValue:")),
      ).toHaveLength(1);
      expect(
        await page.evaluate(() =>
          window.accessibilityActions.inputRecords.filter((r) =>
            r.startsWith("\u001epointer:"),
          ),
        ),
      ).toEqual([]);
      // A later layout moves the same choices. Bounds must not be cached by ID.
      picker.rect[1]++;
      for (const option of picker.selection!.options) option.rect![1]++;
      await present(page, [container, picker]);
      await assertBounds();
      await first.focus();
      await first.press("Space");
      await expect(first).toBeChecked();
      expect(
        (await records(page)).filter((r) => r.includes(":setValue:")),
      ).toHaveLength(2);
    });
  }
}

for (const renderer of ["canvas", "dom"]) {
  test(`${renderer} links retain destinations and activation uses one typed route`, async ({
    page,
  }) => {
    await page.goto(`/health?renderer=${renderer}`);
    await page.addScriptTag({
      url: "/accessibility-actions.js",
      type: "module",
    });
    await page.waitForFunction(() => !!window.accessibilityActions);
    const link: HostWireAccessibilityNode = {
      id: "guide",
      actionTarget: "1:guide",
      role: "link",
      label: "Guide",
      rect: [1, 1, 12, 1],
      actions: ["focus", "activate"],
      value: { type: "text", value: "https://example.com/guide" },
    };
    const pair: HostWireAccessibilityNode = {
      id: "name",
      role: "group",
      label: "Full name",
      rect: [1, 3, 20, 1],
      properties: {
        valueDescription: "Ada Lovelace",
        description: "Profile owner",
      },
    };
    await present(page, [link, pair]);
    const guide = page.getByRole("link", { name: "Guide", exact: true });
    await expect(guide).toHaveAttribute("href", "https://example.com/guide");
    const url = page.url();
    await guide.click();
    await guide.press("Enter");
    expect(
      (await records(page)).filter((record) => record.endsWith(":activate")),
    ).toHaveLength(2);
    expect(page.url()).toBe(url);
    expect(
      await page.evaluate(() =>
        window.accessibilityActions.inputRecords.filter(
          (record) =>
            record.startsWith("\u001epointer:") || !record.startsWith("\u001e"),
        ),
      ),
    ).toEqual([]);
    const name = page.getByRole("group", { name: "Full name", exact: true });
    await expect(name).toHaveAttribute(
      "aria-description",
      "Ada Lovelace; Profile owner",
    );
    await expect(name).not.toHaveAttribute("aria-valuetext");
    await present(page, [{ ...link, isEnabled: false }]);
    await expect(guide).not.toHaveAttribute("href");
    await guide.dispatchEvent("click");
    expect(
      (await records(page)).filter((record) => record.endsWith(":activate")),
    ).toHaveLength(2);
    await present(page, [
      { ...link, value: { type: "text", value: "javascript:alert(1)" } },
    ]);
    await expect(guide).not.toHaveAttribute("href");
    await page
      .context()
      .route("https://example.com/guide", (route) =>
        route.fulfill({ body: "Guide" }),
      );
    await present(page, [{ ...link, opensLink: true }]);
    const opened = page.waitForEvent("popup");
    await guide.press("Enter");
    const popup = await opened;
    await popup.waitForLoadState();
    expect(popup.url()).toBe("https://example.com/guide");
    await popup.close();
    expect(
      (await records(page)).filter((record) => record.endsWith(":activate")),
    ).toHaveLength(2);
    await page.goto(`/health?renderer=${renderer}&capture-links=1`);
    await page.addScriptTag({
      url: "/accessibility-actions.js",
      type: "module",
    });
    await page.waitForFunction(() => !!window.accessibilityActions);
    await present(page, [{ ...link, opensLink: true }]);
    await guide.press("Enter");
    expect(
      (await records(page)).filter((record) => record.startsWith("host-link:")),
    ).toEqual(["host-link:https://example.com/guide"]);
    expect(
      (await records(page)).filter((record) => record.endsWith(":activate")),
    ).toHaveLength(0);
  });

  test(`${renderer} custom adjustments and named actions preserve focus and retire removed operations`, async ({
    page,
  }) => {
    await page.goto(`/health?renderer=${renderer}`);
    await page.addScriptTag({
      url: "/accessibility-actions.js",
      type: "module",
    });
    await page.waitForFunction(() => !!window.accessibilityActions);
    const rating: HostWireAccessibilityNode = {
      id: "rating",
      actionTarget: "1:rating",
      role: "stepper",
      label: "Rating",
      rect: [1, 1, 20, 1],
      actions: ["focus", "increment", "decrement", "custom"],
      customActions: ["Reset: ★", "Maximum"],
      value: { type: "number", value: 2 },
      valueMin: 0,
      valueMax: 5,
      properties: { valueDescription: "2 stars" },
    };
    await present(page, [rating]);
    const control = page.getByRole("spinbutton", {
      name: "Rating",
      exact: true,
    });
    await control.press("ArrowUp");
    const reset = page.getByRole("button", { name: "Reset: ★", exact: true });
    await reset.press("Space");
    const events = (await records(page)).filter(
      (record) => record.includes(":custom:") || record.includes(":increment"),
    );
    expect(events).toHaveLength(2);
    expect(events[0]).toContain(":increment");
    expect(events[1]).toContain(":custom:name:Reset%3A%20%E2%98%85");
    await present(page, [{ ...rating, value: { type: "number", value: 0 } }]);
    await expect(reset).toBeFocused();
    await present(page, [{ ...rating, isEnabled: false }]);
    await expect(reset).toBeDisabled();
    await present(page, [{ ...rating, customActions: ["Maximum"] }]);
    await expect(reset).toHaveCount(0);
    await expect(
      page.getByRole("button", { name: "Maximum", exact: true }),
    ).toHaveCount(1);
    await present(page, []);
    await expect(
      page.getByRole("group", { name: "Rating actions", exact: true }),
    ).toHaveCount(0);
  });
}

for (const renderer of ["canvas", "dom"]) {
  test(`${renderer} native menu pointer activation cannot expand the terminal menu`, async ({
    page,
  }) => {
    await page.goto(`/health?renderer=${renderer}`);
    await page.addScriptTag({
      url: "/accessibility-actions.js",
      type: "module",
    });
    await page.waitForFunction(() => !!window.accessibilityActions);
    await present(page, [
      {
        id: "menu",
        actionTarget: "1:menu",
        role: "picker",
        label: "Menu mode",
        rect: [2, 2, 18, 1],
        actions: ["focus", "setValue"],
        value: { type: "text", value: "first" },
        selection: {
          presentation: "menu",
          options: [
            { id: "first", label: "First", isEnabled: true },
            { id: "second", label: "Second", isEnabled: true },
          ],
        },
      },
    ]);
    const menu = page.getByRole("combobox", { name: "Menu mode", exact: true });
    const before = await menu.boundingBox();
    await menu.click();
    await menu.press("Escape");
    expect(await menu.boundingBox()).toEqual(before);
    expect(
      (await records(page)).every((record) => record.endsWith(":focus")),
    ).toBe(true);
    expect(
      await page.evaluate(() =>
        window.accessibilityActions.inputRecords.filter(
          (record) =>
            record.startsWith("\u001epointer:") || !record.startsWith("\u001e"),
        ),
      ),
    ).toEqual([]);
    await expect(menu).toHaveValue("first");
  });
}

test("app assistive focus is applied once and remains separate from keyboard focus", async ({
  page,
}) => {
  await page.goto("/health");
  await page.addScriptTag({ url: "/accessibility-actions.js", type: "module" });
  await page.waitForFunction(() => !!window.accessibilityActions);
  const targets: HostWireAccessibilityNode[] = [
    { ...nodes[0], isFocused: true },
    {
      id: "heading",
      role: "group",
      label: "Chapter",
      rect: [0, 2, 10, 1],
      actionTarget: "2:heading",
      actions: ["accessibilityFocus", "accessibilityBlur"],
      properties: { headingLevel: 2 },
    },
    {
      id: "disabled",
      role: "button",
      label: "Disabled review target",
      rect: [0, 3, 10, 1],
      actionTarget: "3:disabled",
      isEnabled: false,
      actions: ["focus", "activate", "accessibilityFocus", "accessibilityBlur"],
    },
  ];
  await present(page, targets);
  await expect(
    page.getByRole("button", { name: "Increment", exact: true }),
  ).toBeFocused();
  await page.evaluate(
    (targets) =>
      window.accessibilityActions.present(targets, undefined, undefined, {
        generation: "1",
        target: "2:heading",
      }),
    targets,
  );
  await expect(page.getByRole("heading", { name: "Chapter" })).toBeFocused();
  expect(await records(page)).toHaveLength(0);
  await present(page, targets);
  await expect(page.getByRole("heading", { name: "Chapter" })).toBeFocused();

  await page.getByRole("button", { name: "Disabled review target" }).focus();
  expect(
    (await records(page)).map((record) => record.split(":").at(-1)),
  ).toEqual(["accessibilityBlur", "accessibilityFocus"]);
  await page.evaluate(
    (targets) =>
      window.accessibilityActions.present(targets, undefined, undefined, {
        generation: "1",
        target: "2:heading",
      }),
    targets,
  );
  await expect(
    page.getByRole("button", { name: "Disabled review target" }),
  ).toBeFocused();
  await page.evaluate(
    (targets) =>
      window.accessibilityActions.present(targets, undefined, undefined, {
        generation: "2",
      }),
    targets,
  );
  await expect(
    page.getByRole("button", { name: "Disabled review target" }),
  ).not.toBeFocused();
  await expect(
    page.getByRole("button", { name: "Increment", exact: true }),
  ).not.toBeFocused();
  expect(await records(page)).toHaveLength(2);
});

test("named navigation reaches a destination without changing keyboard focus", async ({
  page,
}) => {
  await page.goto("/health");
  // The packaged standalone page hides only scene titles. Its navigation must remain usable.
  await page.addStyleTag({
    content: ".webhost-scene__header { display:none }",
  });
  await page.addScriptTag({ url: "/accessibility-actions.js", type: "module" });
  await page.waitForFunction(() => !!window.accessibilityActions);
  const targets: HostWireAccessibilityNode[] = [
    { ...nodes[0], isFocused: true },
    ...["North", "South"].map(
      (label, index): HostWireAccessibilityNode => ({
        id: label,
        role: "group",
        label,
        rect: [0, index + 2, 10, 1],
        actionTarget: `2:${label}`,
        navigationCategories: ["Regions"],
        actions: ["accessibilityFocus", "accessibilityBlur"],
      }),
    ),
  ];
  await present(page, targets);
  await page.getByText("Navigate content", { exact: true }).click();
  await page
    .getByRole("combobox", { name: "Content group" })
    .selectOption("Regions");
  await page
    .getByRole("combobox", { name: "Destination" })
    .selectOption("South");
  await page.getByRole("button", { name: "Go to content" }).click();
  await expect(
    page.getByRole("group", { name: "South", exact: true }),
  ).toBeFocused();
  expect(
    (await records(page)).map((record) => record.split(":").at(-1)),
  ).toEqual(["accessibilityFocus"]);
  await present(page, targets);
  await expect(
    page.getByRole("group", { name: "South", exact: true }),
  ).toBeFocused();
  await present(page, [targets[0]]);
  await expect(
    page.getByText("Navigate content", { exact: true }),
  ).toBeHidden();
});

test("tabs expose panel relationships and manual arrow navigation with removal recovery", async ({
  page,
}) => {
  await page.goto("/health");
  await page.addScriptTag({ url: "/accessibility-actions.js", type: "module" });
  await page.waitForFunction(() => !!window.accessibilityActions);
  const tabs: HostWireAccessibilityNode[] = [
    { id: "tabs", role: "tabView", label: "Workspace", rect: [0, 0, 30, 1] },
    ...["Overview", "Details", "Unavailable"].map(
      (label, index): HostWireAccessibilityNode => ({
        id: `tab-${index}`,
        parentId: "tabs",
        role: "tab",
        label,
        rect: [index * 10, 0, 10, 1],
        actionTarget: `tab-token-${index}`,
        actions: ["activate", "accessibilityFocus", "accessibilityBlur"],
        isEnabled: index !== 2,
        properties: { selected: index === 0, controls: ["panel"] },
      }),
    ),
    {
      id: "panel",
      role: "tabPanel",
      rect: [0, 1, 30, 5],
      properties: { labelledBy: ["tab-0"] },
    },
  ];
  await present(page, tabs);
  const overview = page.getByRole("tab", { name: "Overview", exact: true });
  const details = page.getByRole("tab", { name: "Details", exact: true });
  await expect(overview).toHaveAttribute(
    "aria-controls",
    (await page.getByRole("tabpanel").getAttribute("id")) ?? "missing",
  );
  await expect(page.getByRole("tabpanel")).toHaveAccessibleName("Overview");
  await overview.focus();
  await overview.press("ArrowRight");
  await expect(details).toBeFocused();
  await expect(overview).toHaveAttribute("aria-selected", "true");
  expect(
    (await records(page)).filter((value) => value.endsWith(":activate")),
  ).toEqual([]);
  await details.press("Enter");
  expect(
    (await records(page)).filter((value) => value.endsWith(":activate")),
  ).toHaveLength(1);
  const updated = tabs.map((node) =>
    node.role === "tab"
      ? {
          ...node,
          properties: { ...node.properties, selected: node.id === "tab-1" },
        }
      : node.id === "panel"
        ? { ...node, properties: { labelledBy: ["tab-1"] } }
        : node,
  );
  await present(page, updated);
  await expect(details).toBeFocused();
  await expect(page.getByRole("tabpanel")).toHaveAccessibleName("Details");
  await details.press("ArrowRight");
  await expect(overview).toBeFocused();
  await overview.press("End");
  await expect(details).toBeFocused();
  await present(
    page,
    tabs.filter((node) => node.id !== "tab-1"),
  );
  await expect(overview).toBeFocused();
  await expect(overview).toHaveAttribute("tabindex", "0");
  expect((await records(page)).some((value) => value.endsWith(":focus"))).toBe(
    false,
  );
});

test("menus expose popup state, arrow navigation, nested scope and return targets", async ({
  page,
}) => {
  await page.goto("/health");
  await page.addScriptTag({ url: "/accessibility-actions.js", type: "module" });
  await page.waitForFunction(() => !!window.accessibilityActions);
  const trigger: HostWireAccessibilityNode = {
    id: "menu-trigger",
    role: "button",
    label: "Commands",
    rect: [0, 0, 20, 1],
    actionTarget: "1:menu-trigger",
    actions: ["focus", "activate", "setValue"],
    value: { type: "boolean", value: false },
    properties: { popup: "menu", expanded: false, controls: [] },
  };
  const open: HostWireAccessibilityNode[] = [
    {
      ...trigger,
      value: { type: "boolean", value: true },
      properties: { ...trigger.properties, expanded: true, controls: ["menu"] },
    },
    {
      id: "menu",
      role: "menu",
      rect: [0, 1, 20, 5],
      properties: { labelledBy: [trigger.id] },
    },
    ...["Copy", "Paste", "Unavailable"].map(
      (label, index): HostWireAccessibilityNode => ({
        id: `item-${index}`,
        role: "menuItem",
        label,
        rect: [0, index + 1, 20, 1],
        parentId: "menu",
        actionTarget: `2:item-${index}`,
        actions: ["focus", "activate"],
        isEnabled: index !== 2,
      }),
    ),
  ];
  await present(page, [trigger]);
  const button = page.getByRole("button", { name: "Commands", exact: true });
  await expect(button).toHaveAttribute("aria-haspopup", "menu");
  await expect(button).not.toHaveAttribute("aria-pressed");
  await button.focus();
  await button.press("ArrowDown");
  expect(
    (await records(page)).filter((value) =>
      value.includes(":setValue:boolean:true"),
    ),
  ).toHaveLength(1);
  await present(page, open);
  const menu = page.getByRole("menu", { name: "Commands", exact: true });
  await expect(button).toHaveAttribute(
    "aria-controls",
    (await menu.getAttribute("id")) ?? "missing",
  );
  const copy = page.getByRole("menuitem", { name: "Copy", exact: true });
  const paste = page.getByRole("menuitem", { name: "Paste", exact: true });
  await expect(copy).toBeFocused();
  await copy.press("ArrowDown");
  await expect(paste).toBeFocused();
  await paste.press("ArrowDown");
  await expect(copy).toBeFocused();
  await copy.press("End");
  await expect(paste).toBeFocused();
  await paste.press("Enter");
  expect(
    (await records(page)).filter((value) => value.endsWith(":activate")),
  ).toHaveLength(1);
  await paste.press("Escape");
  expect(
    (await records(page)).filter((value) =>
      value.includes(":setValue:boolean:false"),
    ),
  ).toHaveLength(1);
  await present(page, [trigger]);
  await expect(button).toBeFocused();
  await expect(menu).toHaveCount(0);
  await present(page, open);
  await copy.focus();
  // Programmatic closure must also return to the surviving trigger.
  await present(page, [trigger]);
  await expect(button).toBeFocused();
});

test("nested menus keep arrow and dismissal scope inside the current popup", async ({
  page,
}) => {
  await page.goto("/health");
  await page.addScriptTag({ url: "/accessibility-actions.js", type: "module" });
  await page.waitForFunction(() => !!window.accessibilityActions);
  const base: HostWireAccessibilityNode[] = [
    {
      id: "outer",
      role: "button",
      label: "Commands",
      rect: [0, 0, 10, 1],
      actionTarget: "outer-token",
      actions: ["focus", "activate", "setValue"],
      value: { type: "boolean", value: true },
      properties: { popup: "menu", expanded: true, controls: ["outer-menu"] },
    },
    {
      id: "outer-menu",
      role: "menu",
      rect: [0, 1, 10, 4],
      properties: { labelledBy: ["outer"] },
    },
    {
      id: "more",
      parentId: "outer-menu",
      role: "menuItem",
      label: "More",
      rect: [0, 1, 10, 1],
      actionTarget: "more-token",
      actions: ["focus", "activate", "setValue"],
      value: { type: "boolean", value: false },
      properties: { popup: "menu", expanded: false, controls: [] },
    },
  ];
  await present(page, base);
  const more = page.getByRole("menuitem", { name: "More", exact: true });
  await more.focus();
  await more.press("ArrowRight");
  const expanded: HostWireAccessibilityNode[] = [
    base[0],
    base[1],
    {
      ...base[2],
      value: { type: "boolean", value: true },
      properties: { popup: "menu", expanded: true, controls: ["inner-menu"] },
    },
    {
      id: "inner-menu",
      role: "menu",
      rect: [10, 1, 10, 4],
      properties: { labelledBy: ["more"] },
    },
    ...["First nested", "Last nested"].map(
      (label, index): HostWireAccessibilityNode => ({
        id: `nested-${index}`,
        parentId: "inner-menu",
        role: "menuItem",
        label,
        rect: [10, index + 1, 10, 1],
        actionTarget: `nested-token-${index}`,
        actions: ["focus", "activate"],
      }),
    ),
  ];
  await present(page, expanded);
  const first = page.getByRole("menuitem", {
    name: "First nested",
    exact: true,
  });
  await expect(first).toBeFocused();
  await first.press("ArrowUp");
  const last = page.getByRole("menuitem", { name: "Last nested", exact: true });
  await expect(last).toBeFocused();
  await last.press("ArrowLeft");
  await present(page, base);
  await expect(more).toBeFocused();
  await expect(
    page.getByRole("menu", { name: "Commands", exact: true }),
  ).toHaveCount(1);
  expect(
    (await records(page)).filter((value) =>
      value.includes(":setValue:boolean:false"),
    ),
  ).toHaveLength(1);
});

test("modal alert properties expose an alert dialog and a separate dismiss operation", async ({
  page,
}) => {
  await page.goto("/health");
  await page.addScriptTag({ url: "/accessibility-actions.js", type: "module" });
  await page.waitForFunction(() => !!window.accessibilityActions);
  await present(page, [
    {
      id: "alert",
      role: "alert",
      label: "Review payment",
      rect: [0, 0, 30, 10],
      actionTarget: "alert-token",
      actions: ["accessibilityFocus", "accessibilityBlur", "custom"],
      customActions: ["Dismiss"],
      properties: { modal: true },
    },
  ]);
  await expect(
    page.getByRole("alertdialog", { name: "Review payment", exact: true }),
  ).toHaveAttribute("aria-modal", "true");
  await page
    .getByRole("button", { name: "Dismiss", exact: true })
    .press("Enter");
  expect(
    (await records(page)).filter((value) => value.includes(":custom:")),
  ).toHaveLength(1);
});

test("unissued, mismatched and repeated replies never settle a pending edit", async ({
  page,
}) => {
  await page.goto("/health");
  await page.addScriptTag({ url: "/accessibility-actions.js", type: "module" });
  await page.waitForFunction(() => !!window.accessibilityActions);
  await present(page);
  const text = page.getByRole("textbox", { name: "Name" });
  await text.fill("pending");
  const requestID = (await records(page)).at(-1)!.split(":")[1]!;
  const updated = structuredClone(nodes);
  updated[3]!.value = { type: "text", value: "authoritative" };
  for (const response of [
    {
      requestID: "18446744073709551615",
      target: "4:text",
      result: "accepted" as const,
    },
    { requestID, target: "different-target", result: "accepted" as const },
    {
      requestID: "18446744073709551616",
      target: "4:text",
      result: "accepted" as const,
    },
  ]) {
    await present(page, updated, response);
    await expect(text).toHaveValue("pending");
  }
  await present(page, updated, {
    requestID,
    target: "4:text",
    result: "invalidValue",
  });
  await expect(text).toHaveValue("authoritative");
  await text.fill("new pending");
  await present(page, updated, {
    requestID,
    target: "4:text",
    result: "accepted",
  });
  await expect(text).toHaveValue("new pending");
});

test("epoch replacement retires pending edits and late replies for reused targets", async ({
  page,
}) => {
  await page.goto("/health");
  await page.addScriptTag({ url: "/accessibility-actions.js", type: "module" });
  await page.waitForFunction(() => !!window.accessibilityActions);
  await present(page);
  const text = page.getByRole("textbox", { name: "Name" });
  await text.fill("old pending");
  const oldID = (await records(page)).at(-1)!.split(":")[1]!;
  const updated = structuredClone(nodes);
  updated[3]!.value = { type: "text", value: "new session" };
  await page.evaluate(
    (next) =>
      window.accessibilityActions.present(
        next,
        undefined,
        undefined,
        undefined,
        42,
      ),
    updated,
  );
  await expect(text).toHaveValue("new session");
  await text.fill("current pending");
  const currentID = (await records(page)).at(-1)!.split(":")[1]!;
  expect(BigInt(currentID)).toBeGreaterThan(BigInt(oldID));
  await page.evaluate(
    ({ next, oldID }) =>
      window.accessibilityActions.present(
        next,
        { requestID: oldID, target: "4:text", result: "invalidValue" },
        undefined,
        undefined,
        42,
      ),
    { next: updated, oldID },
  );
  await expect(text).toHaveValue("current pending");
  await page.evaluate(
    ({ next, currentID }) =>
      window.accessibilityActions.present(
        next,
        { requestID: currentID, target: "4:text", result: "invalidValue" },
        undefined,
        undefined,
        42,
      ),
    { next: updated, currentID },
  );
  await expect(text).toHaveValue("new session");
});

test("a coalesced activation reply redirects focus only while its button owns it", async ({
  page,
}) => {
  await page.goto("/health");
  await page.addScriptTag({ url: "/accessibility-actions.js", type: "module" });
  await page.waitForFunction(() => !!window.accessibilityActions);
  const button = page.getByRole("button", { name: "Increment" });
  const name = page.getByRole("textbox", { name: "Name" });
  const unavailable = page.getByRole("button", { name: "Unavailable" });
  const redirected = nodes.map((node) => ({
    ...node,
    isFocused: node.id === "text",
  }));

  for (const navigateAway of [false, true]) {
    await present(page);
    await button.focus();
    await button.press("Enter");
    const [focus, activate] = (await records(page)).slice(-2);
    expect(focus).toMatch(/:focus$/);
    expect(activate).toMatch(/:activate$/);
    const response = {
      requestID: activate!.split(":")[1]!,
      target: "1:button",
      result: "accepted" as const,
    };
    // Neither the previous focus reply nor a different control acknowledges
    // this activation. A producer is allowed to present only the final reply.
    await present(page, redirected, {
      ...response,
      requestID: focus!.split(":")[1]!,
    });
    await present(page, redirected, { ...response, target: "4:text" });
    await expect(button).toBeFocused();
    if (navigateAway) await unavailable.focus();
    await present(page, redirected, response);
    await expect(navigateAway ? unavailable : name).toBeFocused();
  }
});
