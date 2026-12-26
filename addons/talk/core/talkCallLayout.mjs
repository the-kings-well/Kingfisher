/*
 * The tile layout of the call window (call/call.mjs), as pure functions, so that the unit tests can check it.
 * - The grid: all tiles at the same size, 16:9, as large as the grid allows.
 * - Presenting: a screen share fills the stage on the left. The other tiles are in a column (the rail) on the right.
 */

export const TILE_GAP = 8; // the gap of #grid and #rail in call/call.css
const RAIL_PART = 0.2;
const RAIL_MIN = 160;
const RAIL_MAX = 280;
const TILE_MIN = 48;

/**
 * Columns and the tile size, so that `count` tiles fit into width x height at 16:9. The size is in pixels: with CSS
 * sizes only, a low window makes the tiles wider than 16:9.
 * @returns {{cols: number, tileW: number, tileH: number}}
 */
export function gridLayout({ count, width, height, gap = TILE_GAP }) {
  const cells = Math.max(1, count);
  let best = { cols: 1, width: 0 };
  for (let cols = 1; cols <= cells; cols++) {
    const rows = Math.ceil(cells / cols);
    const w = Math.min((width - gap * (cols - 1)) / cols, (((height - gap * (rows - 1)) / rows) * 16) / 9);
    if (w > best.width) {
      best = { cols, width: w };
    }
  }
  const tileW = Math.max(TILE_MIN, Math.floor(best.width));
  return { cols: best.cols, tileW, tileH: Math.floor((tileW * 9) / 16) };
}

/**
 * The width of the rail. The rail takes a part of the width, in limits; the stage keeps at least one half. The tiles
 * in the rail are 16:9 at the full rail width (CSS aspect-ratio, also when a scroll bar takes some width).
 */
export function railWidth({ width, gap = TILE_GAP }) {
  const wanted = Math.min(RAIL_MAX, Math.max(RAIL_MIN, Math.round(width * RAIL_PART)));
  return Math.max(TILE_MIN, Math.min(wanted, Math.floor((width - gap) / 2)));
}

/**
 * The tile on the stage: the newest screen share of the others, else the own screen. null: no screen share, the grid.
 * @param {{key: string, screen: boolean, local: boolean}[]} tiles  in the order in which they came
 */
export function stageKey(tiles) {
  const screens = tiles.filter(t => t.screen);
  return (screens.findLast(t => !t.local) ?? screens[0])?.key ?? null;
}
