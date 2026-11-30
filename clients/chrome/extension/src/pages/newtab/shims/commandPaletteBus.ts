/** Stands in for upstream's `commandPaletteBus.ts` on the new tab page: there is no command palette. */
export function isCommandPaletteOpen(): boolean {
  return false;
}

export function openCommandPalette(): void {}
