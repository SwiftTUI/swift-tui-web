import { expect, test } from "bun:test";

import {
  normalizeLiveRegion,
  normalizePoliteness,
  normalizeSemantics,
} from "./normalizeWireTokens.ts";

test("wire token normalizers preserve every frozen token", () => {
  expect(
    ["none", "automatic", "activate", "edit"].map(normalizeSemantics),
  ).toEqual(["none", "automatic", "activate", "edit"]);
  expect(["off", "polite", "assertive"].map(normalizePoliteness)).toEqual([
    "off",
    "polite",
    "assertive",
  ]);
  expect(["off", "polite", "assertive"].map(normalizeLiveRegion)).toEqual([
    "off",
    "polite",
    "assertive",
  ]);
});

test("wire token normalizers apply the open-world defaults", () => {
  expect(normalizeSemantics("future-focus")).toBe("automatic");
  expect(normalizePoliteness("future-politeness")).toBe("polite");
  expect(normalizeLiveRegion("future-live")).toBeUndefined();
  expect(normalizeLiveRegion(undefined)).toBeUndefined();
});
