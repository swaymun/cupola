import type { ComponentType } from "react";

/**
 * Rows an embedding app adds to the welcome page's Projects step, above the project scan's own
 * row (for example, bringing chats over from another app). Each row renders inside the step's band
 * and shows the step even when the scan finds nothing. With nothing registered the step is as before.
 */
export interface WelcomeProjectsRowDefinition {
  readonly id: string;
  readonly Row: ComponentType;
}

const rows: Array<WelcomeProjectsRowDefinition> = [];

export function registerWelcomeProjectsRow(definition: WelcomeProjectsRowDefinition): void {
  if (rows.some((row) => row.id === definition.id)) return;
  rows.push(definition);
}

export function welcomeProjectsRows(): ReadonlyArray<WelcomeProjectsRowDefinition> {
  return rows;
}
