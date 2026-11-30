/**
 * Stands in for upstream's `components/settings/settingsLayout.tsx` (standIns.ts): the same
 * module, except that a settings page's container also shows the sections Cupola registered for
 * that page (settingsSections.ts), after upstream's own, and a row or section whose search id is in
 * `HIDDEN_SETTINGS_ITEMS` does not show.
 */
import { useLocation } from "@tanstack/react-router";
import { lazy, Suspense, type ComponentProps, type ComponentType } from "react";

import {
  SettingsPageContainer as UpstreamSettingsPageContainer,
  SettingsRow as UpstreamSettingsRow,
  SettingsSection as UpstreamSettingsSection,
} from "~/components/settings/settingsLayout";

import { HIDDEN_SETTINGS_ITEMS } from "./standIns.ts";

import { settingsSectionsFor, type SettingsSectionRegistration } from "./settingsSections.ts";

export * from "~/components/settings/settingsLayout";

const hiddenItems: ReadonlySet<string> = new Set(HIDDEN_SETTINGS_ITEMS.map((item) => item.id));

export function SettingsRow(props: ComponentProps<typeof UpstreamSettingsRow>) {
  if (props.id !== undefined && hiddenItems.has(props.id)) return null;
  return <UpstreamSettingsRow {...props} />;
}

export function SettingsSection(props: ComponentProps<typeof UpstreamSettingsSection>) {
  if (props.id !== undefined && hiddenItems.has(props.id)) return null;
  return <UpstreamSettingsSection {...props} />;
}

const loaded = new Map<SettingsSectionRegistration, ComponentType>();
const sectionComponent = (section: SettingsSectionRegistration): ComponentType => {
  let component = loaded.get(section);
  if (component === undefined) {
    component = lazy(section.load);
    loaded.set(section, component);
  }
  return component;
};

export function SettingsPageContainer(props: ComponentProps<typeof UpstreamSettingsPageContainer>) {
  const page = useLocation({ select: (location) => location.pathname });
  const sections = settingsSectionsFor(page);
  if (sections.length === 0) return <UpstreamSettingsPageContainer {...props} />;
  return (
    <UpstreamSettingsPageContainer {...props}>
      {props.children}
      {sections.map((section) => {
        const Section = sectionComponent(section);
        return (
          <Suspense key={section.id} fallback={null}>
            <Section />
          </Suspense>
        );
      })}
    </UpstreamSettingsPageContainer>
  );
}
