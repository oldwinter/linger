import type { Translate } from "@/i18n/language";

import type {
  ResultSection,
  SearchCommand,
  SearchResult,
} from "../global-search-model";
import { commandPaletteLingerxMessages as cpm } from "./command-palette-lingerx.messages";

/**
 * Resolves stored per-tenant pin IDs against the currently visible commands,
 * settings, and navigation places. Any item hidden by Simple/Expert mode,
 * Desktop/Web platform, Core Modules, Labs, Airgap, or RBAC is automatically
 * suppressed so dead entries never appear.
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
  for (const pinId of pinnedIds) {
    const matched = visibleById.get(pinId);
    if (!matched) continue;
    if (matched.kind === "command") {
      items.push({
        command: matched.command,
        id: `pinned:${pinId}`,
        kind: "command",
        startView: true,
      });
    } else if (matched.kind === "place") {
      items.push({
        id: `pinned:${pinId}`,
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
