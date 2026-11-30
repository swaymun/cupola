/**
 * Sections Cupola adds to T3's settings pages, registered from the prelude. The settings page
 * container (settingsLayout.tsx, standing in for upstream's) shows a page's sections after
 * upstream's own, in registration order. Each section loads on first show, so the prelude stays
 * small.
 */
import type { ComponentType } from "react";

export interface SettingsSectionRegistration {
  /** The settings page, as its address reads: `/settings/threads`. */
  readonly page: string;
  /** Unique among the page's sections. */
  readonly id: string;
  readonly load: () => Promise<{ readonly default: ComponentType }>;
}

const registered: Array<SettingsSectionRegistration> = [];

export function registerSettingsSection(section: SettingsSectionRegistration): void {
  if (registered.some((entry) => entry.page === section.page && entry.id === section.id)) {
    throw new Error(`Cupola: settings section ${section.id} is already registered on ${section.page}.`);
  }
  registered.push(section);
}

export function settingsSectionsFor(page: string): ReadonlyArray<SettingsSectionRegistration> {
  return registered.filter((entry) => entry.page === page);
}
