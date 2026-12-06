import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { DEFAULT_APPEARANCE } from "../frontend/appearance.js";

function read(name: string): string {
  return readFileSync(new URL(`../frontend/${name}`, import.meta.url), "utf8");
}

function rgb(hex: string): number[] {
  return [1, 3, 5].map((offset) => parseInt(hex.slice(offset, offset + 2), 16) / 255);
}

function luminance(channels: number[]): number {
  return channels.reduce((sum, channel, index) => sum + [0.2126, 0.7152, 0.0722][index] *
    (channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4), 0);
}

function contrast(first: number[], second: number[]): number {
  const a = luminance(first);
  const b = luminance(second);
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

const style = read("style.css");
it.each(["graphite", "light", "high-contrast"])("checks contrast in %s", (theme) => {
  const selector = theme === "graphite" ? ":root" : `:root[data-theme="${theme}"]`;
  const palette = style.split(selector + " {")[1]?.split("}")[0] ?? "";
  const color = (token: string) => {
    const value = palette.match(new RegExp(`--${token}: (#[\\da-f]{6});`, "i"))?.[1];
    expect(value, token).toBeDefined();
    return rgb(value!);
  };
  for (const background of ["background", "rail", "input", "hover", "active"]) {
    for (const ink of ["ink", "muted", "accent", "success", "warn", "danger"]) {
      expect(contrast(color(ink), color(background)), `${ink}/${background}`).toBeGreaterThanOrEqual(4.5);
    }
    for (const edge of ["control-border", "focus-ring"]) {
      expect(contrast(color(edge), color(background)), `${edge}/${background}`).toBeGreaterThanOrEqual(3);
    }
  }
  expect(contrast(color("on-accent"), color("accent"))).toBeGreaterThanOrEqual(4.5);
  const alpha = DEFAULT_APPEARANCE.background / 100;
  for (const backing of [0, 1]) {
    const composite = color("background").map((channel) => channel * alpha + backing * (1 - alpha));
    for (const ink of ["ink", "muted", "accent", "warn"]) {
      expect(contrast(color(ink), composite)).toBeGreaterThanOrEqual(4.5);
    }
  }
});

it("uses labeled controls and the shared dialog palette", () => {
  const html = read("index.html");
  for (const id of ["appearance-theme", "reset-appearance", "focus-background-value", "focus-text-visibility-value"]) {
    expect(html.match(new RegExp(`id="${id}"`, "g"))).toHaveLength(1);
  }
  expect(html).toMatch(/<label[^>]*>Цветовая тема\s*<select id="appearance-theme">/);
  for (const [value, label] of [["graphite", "Графитовая"], ["light", "Светлая"], ["high-contrast", "Высокий контраст"]]) {
    expect(html).toContain(`<option value="${value}">${label}</option>`);
  }
  expect(html).toMatch(/id="reset-appearance"[^>]*type="button"/);
  for (const id of ["focus-background", "focus-text-visibility"]) {
    expect(html).toMatch(new RegExp(`id="${id}" type="range" min="0" max="100"`));
    expect(html).toContain(`<output id="${id}-value" for="${id}"`);
  }
  const guide = read("guide.css");
  expect(guide).toContain("background: var(--rail)");
  expect(guide).toContain("background: var(--backdrop)");
  expect(guide).not.toMatch(/#[\da-f]{3,8}\b/i);
});
