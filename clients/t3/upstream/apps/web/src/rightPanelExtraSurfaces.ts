import type { ScopedThreadRef } from "@t3tools/contracts";
import type { ComponentType, ReactNode } from "react";

/**
 * Right-panel surfaces an embedding app registers beside T3's own kinds. A registered surface
 * is stored as `{ id: "extra:<kind>", kind: "extra", extraKind: "<kind>" }`, gets a tab, an entry
 * in the "Open a surface" lists and its own content. Built-in launcher entries can be hidden by
 * label (for an app whose runtime cannot serve them).
 */
export interface RightPanelExtraSurfaceDefinition {
  readonly kind: string;
  readonly label: string;
  readonly description?: string;
  /** One letter for the launcher; must not repeat a built-in shortcut. */
  readonly shortcut: string;
  readonly icon: ComponentType<{ className?: string }>;
  readonly render: (props: {
    readonly threadRef: ScopedThreadRef;
    readonly visible: boolean;
    readonly onClose: () => void;
  }) => ReactNode;
}

const definitions = new Map<string, RightPanelExtraSurfaceDefinition>();
const hiddenLabels = new Set<string>();

export function registerRightPanelSurface(definition: RightPanelExtraSurfaceDefinition): void {
  definitions.set(definition.kind, definition);
}

export function rightPanelExtraSurface(kind: string): RightPanelExtraSurfaceDefinition | undefined {
  return definitions.get(kind);
}

export function rightPanelExtraSurfaces(): ReadonlyArray<RightPanelExtraSurfaceDefinition> {
  return [...definitions.values()];
}

/** Hides built-in launcher entries by their label, e.g. "Browser". */
export function hideRightPanelLaunchers(labels: ReadonlyArray<string>): void {
  for (const label of labels) hiddenLabels.add(label);
}

export function isRightPanelLauncherHidden(label: string): boolean {
  return hiddenLabels.has(label);
}
