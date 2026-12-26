/**
 * The overlay's public theming surface: two ambient palettes and two capsule appearances.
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
 * person cannot reach. Both are the same size (172×44 DIP) — a shape changes the shell's look,
 * never the silhouette.
 */
export const STYLES = Object.freeze([
  // `orb` is the persisted style id (settings.json and the gates use it); the label says what is
  // actually drawn (the DSH whale cut out of a near-black shell).
  Object.freeze({ id: 'orb', name: '深黑', hint: '深黑壳，白鲸直接画在壳上' }),
  Object.freeze({ id: 'inverse', name: '反白', hint: '白壳墨鲸，乌云层次' }),
]);

export const DEFAULT_THEME = 'brand';
export const DEFAULT_STYLE = 'orb';

export const TAKEOVER_MOTIONS = Object.freeze([
  Object.freeze({ id: 'fade', name: '简洁渐隐', hint: '鲸鱼脱壳，顶壳渐隐与底壳渐显柔和交接' }),
  Object.freeze({ id: 'droplet', name: '水滴形变', hint: '鲸鱼脱壳，顶部胶囊化为液滴飞抵受控窗口' }),
]);
export const DEFAULT_TAKEOVER_MOTION = 'fade';

export const BRAND_SIGNATURE_FONTS = Object.freeze([
  Object.freeze({ id: 'gabriola', name: '羽翎花体', hint: 'Gabriola 细锋花体，修长轻盈的钢笔手签质感（默认）' }),
  Object.freeze({ id: 'palatino-italic', name: '典藏斜衬', hint: 'Palatino Linotype 斜体衬线，柔墨浮现、克制书卷感' }),
  Object.freeze({ id: 'minimal-sans', name: '极简铭标', hint: 'Segoe UI Light 细体标题大小写，轻光掠现、工业极简风' }),
  Object.freeze({ id: 'segoe-script', name: '银毫手写', hint: 'Segoe Script 原款 22 笔顺写遮罩，温润手写签名' }),
]);
export const DEFAULT_BRAND_SIGNATURE_FONT = 'gabriola';

export function normalizeBrandSignatureFont(id) {
  return BRAND_SIGNATURE_FONTS.some((f) => f.id === id) ? id : null;
}

export function brandSignatureFontOf(id) {
  return BRAND_SIGNATURE_FONTS.find((f) => f.id === normalizeBrandSignatureFont(id)) ?? BRAND_SIGNATURE_FONTS[0];
}

export function normalizeTakeoverMotion(id) {
  return TAKEOVER_MOTIONS.some((m) => m.id === id) ? id : null;
}

export function takeoverMotionOf(id) {
  return TAKEOVER_MOTIONS.find((m) => m.id === normalizeTakeoverMotion(id)) ?? TAKEOVER_MOTIONS[0];
}

export function themeOf(id) {
  return THEMES.find((t) => t.id === id) ?? THEMES[0];
}

// Legacy saved or explicitly selected wave/mark values resolve to the existing dark style.
export function normalizeStyle(id) {
  return STYLES.some((s) => s.id === id) ? id
    : id === 'wave' || id === 'mark' ? DEFAULT_STYLE : null;
}

export function styleOf(id) {
  return STYLES.find((s) => s.id === normalizeStyle(id)) ?? STYLES[0];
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
