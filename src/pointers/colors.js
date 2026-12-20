/**
 * The eight-colour palette shared by every virtual pointer (official cua overlay cues and the
 * gain-layer `computer_mouse` pointers). Index 0 is the official cobalt, kept first so a single
 * pointer still looks like the stock DSH pointer.
 *
 * Pure data + tiny lookup helpers; `registry.js` owns slot allocation, this module only names
 * and validates colours.
 */
export const POINTER_COLORS = [
  { name: 'cobalt', label: '钴蓝', dark: '#2855A1', base: '#3972CB', light: '#6096E4' }, // 0 官方原色
  { name: 'teal', label: '松石', dark: '#0E6F73', base: '#17959A', light: '#4BC4C8' },
  { name: 'amber', label: '琥珀', dark: '#9A5A0B', base: '#D98A19', light: '#F2B957' },
  { name: 'coral', label: '珊瑚', dark: '#A63C3C', base: '#D95B5B', light: '#F08C8C' },
  { name: 'violet', label: '紫罗兰', dark: '#5E3FA6', base: '#8A64D9', light: '#B49AF0' },
  { name: 'rose', label: '玫粉', dark: '#A63C70', base: '#D95B9A', light: '#F08CC0' },
  { name: 'lime', label: '青柠', dark: '#557D1B', base: '#7DAF2E', light: '#A8D65A' },
  { name: 'sky', label: '天青', dark: '#1D6F91', base: '#2D9AC7', light: '#62C0E6' },
];

export const POINTER_COLOR_COUNT = POINTER_COLORS.length;

/** Palette entry for a numeric slot, or null when the index is not a valid slot. */
export function colorOf(index) {
  const n = Number(index);
  if (!Number.isInteger(n) || n < 0 || n >= POINTER_COLOR_COUNT) return null;
  return POINTER_COLORS[n];
}

/** Slot index for a colour name (case-insensitive), or -1 when unknown. */
export function colorIndexOf(name) {
  const key = String(name ?? '').trim().toLowerCase();
  if (key === '') return -1;
  return POINTER_COLORS.findIndex((color) => color.name === key);
}
