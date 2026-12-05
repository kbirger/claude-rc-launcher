const CONFETTI_COLORS = ["--primary", "--ok", "--warn", "--destructive"];
const FALLBACK_PRIMARY = "#e97050";

export type Palette = { primary: string; danger: string; eye: string; confetti: string[] };

const colorOf = (style: CSSStyleDeclaration, name: string, fallback: string) =>
  style.getPropertyValue(name).trim() || fallback;

/** The colours of the crab come from the CSS variables of the theme. */
export function readPalette(style: CSSStyleDeclaration): Palette {
  return {
    primary: colorOf(style, "--primary", FALLBACK_PRIMARY),
    danger: colorOf(style, "--destructive", "#c62828"),
    eye: colorOf(style, "--background", "#080808"),
    confetti: CONFETTI_COLORS.map((name) => colorOf(style, name, FALLBACK_PRIMARY)),
  };
}

/** The body fades to the error colour as the crab sags. */
export function bodyColor(palette: Palette, sag: number): string {
  if (sag <= 0) return palette.primary;
  return `color-mix(in srgb, ${palette.danger} ${Math.round(sag * 100)}%, ${palette.primary})`;
}
