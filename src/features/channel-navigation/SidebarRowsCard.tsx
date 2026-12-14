import { useCallback, useSyncExternalStore } from "react";
import type {
  SidebarCardBodyProps,
  SidebarCardContribution,
  SidebarSectionContribution,
} from "./sidebar-sections-service";

/** A rows section is a card whose body lists its rows with the host's row. */
export function sidebarRowsCard(
  section: SidebarSectionContribution,
): SidebarCardContribution {
  function SidebarRowsBody({ Row }: SidebarCardBodyProps) {
    const subscribe = useCallback(
      (listener: () => void) => section.rows.subscribe(listener),
      [],
    );
    const snapshot = useCallback(() => section.rows.snapshot(), []);
    const rows = useSyncExternalStore(subscribe, snapshot, snapshot);
    if (!Array.isArray(rows)) throw new Error("Sidebar rows must be an array");
    const ids = new Set<string>();
    for (const row of rows) {
      if (
        !row ||
        typeof row.id !== "string" ||
        !row.id ||
        ids.has(row.id) ||
        typeof row.label !== "string" ||
        !row.label.trim()
      )
        throw new Error("Sidebar rows need unique ids and non-empty labels");
      ids.add(row.id);
    }
    return rows.map((row) => (
      <Row
        key={row.id}
        label={row.label}
        icon={row.icon}
        trailing={
          [
            row.badge,
            typeof row.count === "number" && Number.isFinite(row.count)
              ? new Intl.NumberFormat().format(row.count)
              : undefined,
            row.status,
          ]
            .filter((value) => typeof value === "string" && value.trim())
            .join(" · ") || undefined
        }
        destination={section.select(row)}
      />
    ));
  }
  return {
    id: section.id,
    title: section.title,
    icon: section.icon,
    ...(section.actions ? { actions: section.actions } : {}),
    component: SidebarRowsBody,
  };
}
