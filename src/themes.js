/**
 * The overlay's public theming surface: two ambient palettes, one capsule shape.
 *
 * Colour lives here, not in the renderer and not in the panel: the panel draws names and swatches
 * from this list, the activity window sends the chosen palette with every overlay command, and the
 * indicator worker only consumes what it is handed.
 *
 * For now a theme changes the AMBIENT only. The capsule shell keeps the same black body and silver
 * hairline in both themes, because the shell colour is not up for change yet.
 */

/** Two palettes. `ring*` paints the screen-edge glow; `pill*` stays identical in both. */
export const THEMES = Object.freeze([
  Object.freeze({ id: 'brand', name: '品牌黑', ringFrom: '#2A2E34', ringTo: '#000000', pillBg: '#0B0D10', pillBorder: '#A9B4C4', pillText: '#F2F5FA' }),
  Object.freeze({ id: 'graphite', name: '石墨银', ringFrom: '#E6EBF2', ringTo: '#93A1B5', pillBg: '#0B0D10', pillBorder: '#A9B4C4', pillText: '#F2F5FA' }),
]);

/** The capsule shape the worker builds. One shape for now; the orb is the selected compact form. */
export const STYLES = Object.freeze([
  Object.freeze({ id: 'orb', name: '光球 · 单行', hint: '44 DIP 单行，银白光球呼吸 + 高光绕行' }),
]);

export const DEFAULT_THEME = 'brand';
export const DEFAULT_STYLE = 'orb';

export function themeOf(id) {
  return THEMES.find((t) => t.id === id) ?? THEMES[0];
}

export function styleOf(id) {
  return STYLES.find((s) => s.id === id) ?? STYLES[0];
}

/** The exact five colours the indicator's Apply-Palette understands. */
export function paletteOf(id) {
  const t = themeOf(id);
  return {
    ringFrom: t.ringFrom,
    ringTo: t.ringTo,
    pillBg: t.pillBg,
    pillBorder: t.pillBorder,
    pillText: t.pillText,
  };
}
