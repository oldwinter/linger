import type { Variant } from "./layout";

// Only finite choices cross this boundary, never roster, tenant, search or free text.
export function layoutFinding(variant: Variant, reveal: boolean) {
  return {
    schema_version: 1,
    id: `agent-sidebar-${variant.toLowerCase()}-${reveal ? "reveal" : "quiet"}`,
    source: "ux-audit",
    severity: "p3",
    autonomy_tier: "yellow",
    owner_role: "feature-ideation",
    change_kind: "feature",
    title: `Agent sidebar preference: layout ${variant}${reveal ? " with Option/Alt" : ""}`,
    summary: `A labels only duplicate Agent names. B groups duplicates by computer. I prefer ${variant}. Hold Option/Alt to reveal all computers: ${reveal ? "on" : "off"}.`,
  };
}
