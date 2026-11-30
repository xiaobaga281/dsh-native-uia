/**
 * The overlay's public theming surface: two ambient palettes and four capsule shapes.
 *
 * Colour lives here, not in the renderer and not in the panel: the panel draws names and swatches
 * from this list, the activity window sends the chosen palette with every overlay command, and the
 * indicator worker only consumes what it is handed.
 *
 * The shape is a separate axis and is chosen from STYLES; a theme changes the AMBIENT only, so the
 * capsule shell keeps the same black body and silver hairline in both themes, because the shell
 * colour is not up for change yet.
 */

/**
 * Two palettes. `ring*` paints the screen-edge glow; `pill*` is identical in both, because the
 * capsule shell colour is not part of what a theme changes.
 *
 * `brand` is the brand black: a near-black ramp that reads as a vignette on a light wallpaper, not
 * as a bright line. `graphite` is the cool blue-silver one, for a dark desktop where a dark rim
 * would vanish. The renderer must paint the ring from `ringFrom`/`ringTo` only — `pillBorder` is
 * identical in both palettes, so a ring built from it makes the switch look dead.
 */
export const THEMES = Object.freeze([
  Object.freeze({ id: 'brand', name: '品牌黑', ringFrom: '#2A2E34', ringTo: '#000000', pillBg: '#0B0D10', pillBorder: '#A9B4C4', pillText: '#F2F5FA' }),
  // Cool blue-silver: the bright one, for a dark desktop where a dark rim would vanish.
  Object.freeze({ id: 'graphite', name: '石墨银', ringFrom: '#E6EBF2', ringTo: '#8593AA', pillBg: '#0B0D10', pillBorder: '#A9B4C4', pillText: '#F2F5FA' }),
]);

/**
 * The capsule shapes the worker can actually build.
 *
 * This list is the panel's catalog, so it has to match the worker's style switch exactly: an id the
 * worker cannot build is a switch that silently does nothing, and an id missing here is a shape the
 * person cannot reach. All four are the same size (172×44 DIP) — a shape changes the shell's look,
 * never the silhouette.
 */
export const STYLES = Object.freeze([
  // `orb` keeps its historical id because settings.json persists it and the gates pin it; the label
  // says what is actually drawn (the DSH whale cut out of a near-black shell).
  Object.freeze({ id: 'orb', name: '深黑', hint: '深黑壳，白鲸直接画在壳上' }),
  Object.freeze({ id: 'wave', name: '声波', hint: '三根声波条' }),
  Object.freeze({ id: 'mark', name: '标块', hint: '浅色圆角块 + 深鲸' }),
  Object.freeze({ id: 'inverse', name: '反白', hint: '白壳黑字，浅色壁纸' }),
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
