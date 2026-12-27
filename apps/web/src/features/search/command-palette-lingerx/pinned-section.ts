import type { Translate } from "@/i18n/language";

import type {
  ResultSection,
  SearchCommand,
  SearchResult,
} from "../global-search-model";
import { commandPaletteLingerxMessages as cpm } from "./command-palette-lingerx.messages";

const LEGACY_RETIRED_TOOL_PIN_CANDIDATES: Readonly<
  Record<string, readonly string[]>
> = {
  "settings-tool-connectors": ["connectors"],
  "tools-connectors": ["connectors"],
  "settings-tool-web-search": [
    "settings-tool-web-search",
    "settings-web-search",
  ],
  "tools-web-search": ["settings-tool-web-search", "settings-web-search"],
  "settings-tool-ui-widgets": ["settings-modules", "modules"],
  "tools-ui-widgets": ["settings-modules", "modules"],
  "settings-tool-browser": ["computers", "settings-computers"],
  "tools-browser": ["computers", "settings-computers"],
  "settings-tool-computer-use": ["computers", "settings-computers"],
  "tools-computer-use": ["computers", "settings-computers"],
};

function resolvePinnedItem(
  pinId: string,
  visibleById: ReadonlyMap<string, SearchResult>,
): { readonly canonicalId: string; readonly item: SearchResult } | null {
  const direct = visibleById.get(pinId);
  if (direct) return { canonicalId: pinId, item: direct };
  const candidates = LEGACY_RETIRED_TOOL_PIN_CANDIDATES[pinId];
  if (!candidates) return null;
  for (const candidateId of candidates) {
    const matched = visibleById.get(candidateId);
    if (matched) return { canonicalId: candidateId, item: matched };
  }
  return null;
}

/**
 * Resolves stored per-tenant pin IDs against the currently visible commands,
 * settings, and navigation places. Any item hidden by Simple/Expert mode,
 * Desktop/Web platform, Core Modules, Labs, Airgap, or RBAC is automatically
 * suppressed so dead entries never appear, and retired tool pin IDs gracefully
 * resolve to their canonical visible replacement without duplicates.
 */
export function buildPinnedResultSection({
  pinnedIds,
  t,
  visiblePlacesGroupItems,
  visibleStartActions,
  visibleStartNavigation,
}: {
  pinnedIds: readonly string[];
  t: Translate;
  visiblePlacesGroupItems: readonly SearchResult[];
  visibleStartActions: readonly SearchCommand[];
  visibleStartNavigation: readonly SearchCommand[];
}): ResultSection | null {
  if (pinnedIds.length === 0) return null;

  const visibleById = new Map<string, SearchResult>();
  for (const item of visiblePlacesGroupItems) {
    if (item.kind === "place") {
      visibleById.set(item.place.id, item);
    } else if (item.kind === "command") {
      visibleById.set(item.command.id, item);
    }
  }
  for (const command of [...visibleStartActions, ...visibleStartNavigation]) {
    if (!visibleById.has(command.id)) {
      visibleById.set(command.id, {
        command,
        id: `command:${command.id}`,
        kind: "command",
        startView: true,
      });
    }
  }

  const items: SearchResult[] = [];
  const emittedCanonicalIds = new Set<string>();
  for (const pinId of pinnedIds) {
    const resolved = resolvePinnedItem(pinId, visibleById);
    if (!resolved || emittedCanonicalIds.has(resolved.canonicalId)) continue;
    emittedCanonicalIds.add(resolved.canonicalId);
    const matched = resolved.item;
    if (matched.kind === "command") {
      items.push({
        command: matched.command,
        id: `pinned:${resolved.canonicalId}`,
        kind: "command",
        startView: true,
      });
    } else if (matched.kind === "place") {
      items.push({
        id: `pinned:${resolved.canonicalId}`,
        kind: "place",
        place: matched.place,
      });
    }
  }

  if (items.length === 0) return null;
  return {
    items,
    key: "pinned-actions",
    label: t(cpm.pinnedSection),
    layout: "rows",
  };
}
