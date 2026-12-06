import { describe, expect, it } from "vitest";
import { DEFAULT_APPEARANCE, normalizeAppearance, normalizeAppearanceTheme, normalizeVisibility } from "../frontend/appearance.js";

describe("desktop appearance", () => {
  it.each(["graphite", "light", "high-contrast"])("accepts theme %s", (theme) => {
    expect(normalizeAppearanceTheme(theme)).toBe(theme);
  });

  it("rejects invalid themes without coercion", () => {
    for (const value of [undefined, null, {}, ["light"], "Light", "<style>", "light; color:red"]) {
      expect(normalizeAppearanceTheme(value)).toBe("graphite");
    }
  });

  it("accepts only integer percentages", () => {
    for (const value of [0, 1, 96, 100]) expect(normalizeVisibility(value, 50)).toBe(value);
    for (const value of [-1, 101, 1.5, "0", NaN, null, Infinity]) {
      expect(normalizeVisibility(value, 50)).toBe(50);
    }
  });

  it("normalizes old and partially corrupt settings per field", () => {
    expect(normalizeAppearance(null)).toEqual(DEFAULT_APPEARANCE);
    expect(DEFAULT_APPEARANCE).toEqual({ theme: "graphite", font: "15", background: 96, textVisibility: 100 });
    const saved = { font: "19", background: 0, textVisibility: "0", expanded: true, attachScreenshot: true };
    expect({ ...saved, ...normalizeAppearance(saved) }).toEqual({
      theme: "graphite", font: "19", background: 0, textVisibility: 100, expanded: true, attachScreenshot: true,
    });
  });
});
