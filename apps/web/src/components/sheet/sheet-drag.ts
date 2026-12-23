/** Milliseconds of travel a release adds, so a flick lands where a scroll of the same speed would. */
const GLIDE_MS = 160;
/** Upward speed, in pixels per millisecond, that counts as throwing the sheet back open. */
const THROWN_BACK = -0.1;

/** How far a sheet follows the finger: exactly downward, and with growing resistance upward. */
export function sheetOffset(moved: number, height: number): number {
  if (moved >= 0) return moved;
  return (moved * height) / (height - moved) / 8;
}

/** True when a release at `offset` pixels, moving at `speed` pixels per millisecond, closes the sheet. */
export function sheetCloses(offset: number, speed: number, height: number): boolean {
  if (speed < THROWN_BACK) return false;
  return offset + speed * GLIDE_MS > height * 0.4;
}
