export type AppearanceTheme = "graphite" | "light" | "high-contrast";

export const focusFonts = ["13", "15", "17", "19"] as const;
type FocusFont = typeof focusFonts[number];

type Appearance = {
  theme: AppearanceTheme;
  font: FocusFont;
  background: number;
  textVisibility: number;
};

export const DEFAULT_APPEARANCE: Readonly<Appearance> = {
  theme: "graphite", font: "15", background: 96, textVisibility: 100,
};

export function normalizeAppearanceTheme(value: unknown): AppearanceTheme {
  return value === "light" || value === "high-contrast" ? value : DEFAULT_APPEARANCE.theme;
}

export function normalizeVisibility(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 100 ? value : fallback;
}

export function normalizeAppearance(value: unknown): Appearance {
  const stored = value !== null && typeof value === "object" ? value as Record<string, unknown> : {};
  return {
    theme: normalizeAppearanceTheme(stored.theme),
    font: focusFonts.find((font) => font === stored.font) ?? DEFAULT_APPEARANCE.font,
    background: normalizeVisibility(stored.background, DEFAULT_APPEARANCE.background),
    textVisibility: normalizeVisibility(stored.textVisibility, DEFAULT_APPEARANCE.textVisibility),
  };
}
