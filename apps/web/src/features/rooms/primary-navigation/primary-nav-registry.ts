/**
 * Declarative registry and pure state transitions for the customizable left
 * primary navigation rail.
 *
 * Schema v1 is deliberately shaped as a plain serializable object (`version`,
 * `order`, `utilityIds`, `hiddenIds`) so a future TeamHub cloud sync field can
 * persist the exact same payload without migrating client state.
 */

export const PRIMARY_NAV_ITEM_IDS = [
  "messages",
  "action-center",
  "library",
  "dashboard",
  "routines",
  "settings",
  "pulse",
  "wiki",
  "connectors",
  "briefing",
  "studio",
] as const;

export type PrimaryNavItemId = (typeof PRIMARY_NAV_ITEM_IDS)[number];

const LEGACY_PULSE_NAV_ITEM_IDS = ["moments", "ideas", "goals"] as const;
type LegacyPulseNavItemId = (typeof LEGACY_PULSE_NAV_ITEM_IDS)[number];

export type PrimaryNavPlacement = "primary" | "utility" | "hidden";

export type PrimaryNavItemKind = "route" | "panel";

export interface PrimaryNavItemDefinition {
  readonly id: PrimaryNavItemId;
  readonly kind: PrimaryNavItemKind;
  readonly defaultPlacement: PrimaryNavPlacement;
  /** Core destinations stay visible in the rail and cannot be hidden into More. */
  readonly lockedVisible: boolean;
}

const DEFINITION_BY_ID: Readonly<
  Record<PrimaryNavItemId, PrimaryNavItemDefinition>
> = {
  messages: {
    id: "messages",
    kind: "route",
    defaultPlacement: "primary",
    lockedVisible: true,
  },
  library: {
    id: "library",
    kind: "route",
    defaultPlacement: "primary",
    lockedVisible: false,
  },
  pulse: {
    id: "pulse",
    kind: "route",
    defaultPlacement: "hidden",
    lockedVisible: false,
  },
  wiki: {
    id: "wiki",
    kind: "route",
    defaultPlacement: "hidden",
    lockedVisible: false,
  },
  dashboard: {
    id: "dashboard",
    kind: "route",
    defaultPlacement: "primary",
    lockedVisible: false,
  },
  routines: {
    id: "routines",
    kind: "route",
    defaultPlacement: "primary",
    lockedVisible: false,
  },
  connectors: {
    id: "connectors",
    kind: "route",
    defaultPlacement: "hidden",
    lockedVisible: false,
  },
  briefing: {
    id: "briefing",
    kind: "route",
    defaultPlacement: "hidden",
    lockedVisible: false,
  },
  studio: {
    id: "studio",
    kind: "route",
    defaultPlacement: "hidden",
    lockedVisible: false,
  },
  "action-center": {
    id: "action-center",
    kind: "panel",
    defaultPlacement: "primary",
    lockedVisible: false,
  },
  settings: {
    id: "settings",
    kind: "route",
    defaultPlacement: "utility",
    lockedVisible: false,
  },
};

export const PRIMARY_NAV_ITEMS: readonly PrimaryNavItemDefinition[] =
  PRIMARY_NAV_ITEM_IDS.map((id) => DEFINITION_BY_ID[id]);

const VALID_ITEM_ID_SET = new Set<string>(PRIMARY_NAV_ITEM_IDS);
const LEGACY_PULSE_ITEM_ID_SET = new Set<string>(LEGACY_PULSE_NAV_ITEM_IDS);

export function isPrimaryNavItemId(value: unknown): value is PrimaryNavItemId {
  return typeof value === "string" && VALID_ITEM_ID_SET.has(value);
}

function isLegacyPulseNavItemId(value: unknown): value is LegacyPulseNavItemId {
  return typeof value === "string" && LEGACY_PULSE_ITEM_ID_SET.has(value);
}

export function getPrimaryNavDefinition(
  id: PrimaryNavItemId,
): PrimaryNavItemDefinition {
  return DEFINITION_BY_ID[id];
}

export interface PrimaryNavPreferences {
  readonly version: 1;
  /** Canonical ordering of every known rail destination. */
  readonly order: readonly PrimaryNavItemId[];
  /** Destinations docked in the lower utility section above Account. */
  readonly utilityIds: readonly PrimaryNavItemId[];
  /** Non-core destinations tucked into the More overflow menu. */
  readonly hiddenIds: readonly PrimaryNavItemId[];
}

export const DEFAULT_PRIMARY_NAV_PREFERENCES: PrimaryNavPreferences = {
  version: 1,
  order: [...PRIMARY_NAV_ITEM_IDS],
  utilityIds: PRIMARY_NAV_ITEMS.filter(
    (item) => item.defaultPlacement === "utility",
  ).map((item) => item.id),
  hiddenIds: PRIMARY_NAV_ITEMS.filter(
    (item) => item.defaultPlacement === "hidden",
  ).map((item) => item.id),
};

function uniqueValidIds(raw: unknown): PrimaryNavItemId[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<PrimaryNavItemId>();
  const result: PrimaryNavItemId[] = [];
  for (const candidate of raw) {
    if (!isPrimaryNavItemId(candidate) || seen.has(candidate)) continue;
    seen.add(candidate);
    result.push(candidate);
  }
  return result;
}

function uniqueLegacyPulseIds(raw: unknown): LegacyPulseNavItemId[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<LegacyPulseNavItemId>();
  const result: LegacyPulseNavItemId[] = [];
  for (const candidate of raw) {
    if (!isLegacyPulseNavItemId(candidate) || seen.has(candidate)) continue;
    seen.add(candidate);
    result.push(candidate);
  }
  return result;
}

function uniqueValidOrderIds(raw: unknown): PrimaryNavItemId[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<PrimaryNavItemId>();
  const result: PrimaryNavItemId[] = [];
  for (const candidate of raw) {
    const mapped: PrimaryNavItemId | null = isPrimaryNavItemId(candidate)
      ? candidate
      : isLegacyPulseNavItemId(candidate)
        ? "pulse"
        : null;
    if (!mapped || seen.has(mapped)) continue;
    seen.add(mapped);
    result.push(mapped);
  }
  return result;
}

interface LegacyDefaultSnapshot {
  readonly order: readonly PrimaryNavItemId[];
  readonly utilityIds: readonly PrimaryNavItemId[];
  readonly hiddenIds: readonly PrimaryNavItemId[];
}

const LEGACY_DEFAULT_SNAPSHOTS: readonly LegacyDefaultSnapshot[] = [
  {
    order: [
      "messages",
      "library",
      "pulse",
      "wiki",
      "dashboard",
      "connectors",
      "briefing",
      "studio",
      "action-center",
    ],
    utilityIds: ["action-center"],
    hiddenIds: ["briefing", "studio"],
  },
  {
    order: [
      "messages",
      "library",
      "pulse",
      "wiki",
      "dashboard",
      "briefing",
      "studio",
      "connectors",
      "action-center",
    ],
    utilityIds: ["action-center"],
    hiddenIds: ["briefing", "studio"],
  },
  {
    order: [
      "messages",
      "action-center",
      "library",
      "pulse",
      "wiki",
      "dashboard",
      "routines",
      "connectors",
      "briefing",
      "studio",
    ],
    utilityIds: [],
    hiddenIds: [
      "pulse",
      "wiki",
      "dashboard",
      "routines",
      "connectors",
      "briefing",
      "studio",
    ],
  },
];

function isLegacyDefaultSnapshot(
  order: readonly PrimaryNavItemId[],
  utilityIds: readonly PrimaryNavItemId[],
  hiddenIds: readonly PrimaryNavItemId[],
): boolean {
  return LEGACY_DEFAULT_SNAPSHOTS.some(
    (snapshot) =>
      sameIdList(order, snapshot.order) &&
      sameIdList(utilityIds, snapshot.utilityIds) &&
      sameIdList(hiddenIds, snapshot.hiddenIds),
  );
}

/**
 * Validates and normalizes untrusted stored preferences.
 *
 * Unknown IDs from future releases are dropped safely, legacy Personal Pulse
 * entries (`moments`, `ideas`, `goals`) migrate into the unified `pulse` item
 * at the first encountered position, untouched legacy default snapshots promote
 * `action-center` into slot 2 beside Messages, and any newly introduced
 * registry items missing from an older saved `order` are appended using their
 * registry default placement.
 */
export function normalizePrimaryNavPreferences(
  raw: unknown,
): PrimaryNavPreferences {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return {
      version: 1,
      order: [...DEFAULT_PRIMARY_NAV_PREFERENCES.order],
      utilityIds: [...DEFAULT_PRIMARY_NAV_PREFERENCES.utilityIds],
      hiddenIds: [...DEFAULT_PRIMARY_NAV_PREFERENCES.hiddenIds],
    };
  }

  const rawOrder: unknown = Reflect.get(raw, "order");
  const rawHidden: unknown = Reflect.get(raw, "hiddenIds");
  const rawUtility: unknown = Reflect.get(raw, "utilityIds");

  const savedOrder = uniqueValidOrderIds(rawOrder);
  const savedOrderSet = new Set<PrimaryNavItemId>(savedOrder);
  const newlyIntroduced = PRIMARY_NAV_ITEM_IDS.filter(
    (id) => !savedOrderSet.has(id),
  );
  const order: PrimaryNavItemId[] = [...savedOrder, ...newlyIntroduced];

  const validHiddenIds = uniqueValidIds(rawHidden);
  const validUtilityIds = uniqueValidIds(rawUtility);
  const hiddenSet = new Set<PrimaryNavItemId>(
    validHiddenIds.filter((id) => !DEFINITION_BY_ID[id].lockedVisible),
  );
  const utilitySet = new Set<PrimaryNavItemId>(
    validUtilityIds.filter((id) => !hiddenSet.has(id)),
  );

  // Migrate legacy Moments / Ideas / Goals placement into unified Pulse when
  // the saved snapshot predates the `"pulse"` item.
  const hasExplicitPulse =
    (Array.isArray(rawOrder) && rawOrder.includes("pulse")) ||
    validHiddenIds.includes("pulse") ||
    validUtilityIds.includes("pulse");
  if (!hasExplicitPulse) {
    const legacyOrderIds = uniqueLegacyPulseIds(rawOrder);
    const legacyHiddenSet = new Set<LegacyPulseNavItemId>(
      uniqueLegacyPulseIds(rawHidden),
    );
    const legacyUtilitySet = new Set<LegacyPulseNavItemId>(
      uniqueLegacyPulseIds(rawUtility).filter((id) => !legacyHiddenSet.has(id)),
    );
    const allLegacyPulseIds = [
      ...new Set<LegacyPulseNavItemId>([
        ...legacyOrderIds,
        ...legacyHiddenSet,
        ...legacyUtilitySet,
      ]),
    ];
    if (allLegacyPulseIds.length > 0) {
      if (allLegacyPulseIds.every((id) => legacyHiddenSet.has(id))) {
        hiddenSet.add("pulse");
        utilitySet.delete("pulse");
      } else if (allLegacyPulseIds.every((id) => legacyUtilitySet.has(id))) {
        utilitySet.add("pulse");
        hiddenSet.delete("pulse");
      } else {
        hiddenSet.delete("pulse");
        utilitySet.delete("pulse");
      }
    }
  }

  // Newly introduced items that were not present when this snapshot was saved
  // inherit their registry default placement instead of all flooding Main.
  for (const id of newlyIntroduced) {
    const def = DEFINITION_BY_ID[id];
    if (def.defaultPlacement === "hidden" && !def.lockedVisible) {
      hiddenSet.add(id);
      utilitySet.delete(id);
    } else if (def.defaultPlacement === "utility") {
      utilitySet.add(id);
      hiddenSet.delete(id);
    }
  }

  // Respect canonical `order` inside `utilityIds` and `hiddenIds` for stability.
  const hiddenIds = order.filter((id) => hiddenSet.has(id));
  const utilityIds = order.filter((id) => utilitySet.has(id));

  // Promote an untouched legacy default snapshot to the current default so
  // users who never reordered the rail automatically get Live Center at #2
  // and newly introduced primary destinations at their canonical positions.
  const savedUtilityIds = savedOrder.filter((id) => utilitySet.has(id));
  const savedHiddenIds = savedOrder.filter((id) => hiddenSet.has(id));
  if (isLegacyDefaultSnapshot(savedOrder, savedUtilityIds, savedHiddenIds)) {
    return {
      version: 1,
      order: [...DEFAULT_PRIMARY_NAV_PREFERENCES.order],
      utilityIds: [...DEFAULT_PRIMARY_NAV_PREFERENCES.utilityIds],
      hiddenIds: [...DEFAULT_PRIMARY_NAV_PREFERENCES.hiddenIds],
    };
  }

  return {
    version: 1,
    order,
    utilityIds,
    hiddenIds,
  };
}

export function arePrimaryNavPreferencesEqual(
  left: PrimaryNavPreferences,
  right: PrimaryNavPreferences,
): boolean {
  return (
    left.version === right.version &&
    sameIdList(left.order, right.order) &&
    sameIdList(left.utilityIds, right.utilityIds) &&
    sameIdList(left.hiddenIds, right.hiddenIds)
  );
}

export function isDefaultPrimaryNavPreferences(
  prefs: PrimaryNavPreferences,
): boolean {
  return arePrimaryNavPreferencesEqual(prefs, DEFAULT_PRIMARY_NAV_PREFERENCES);
}

function sameIdList(
  a: readonly PrimaryNavItemId[],
  b: readonly PrimaryNavItemId[],
): boolean {
  if (a.length !== b.length) return false;
  for (let index = 0; index < a.length; index += 1) {
    if (a[index] !== b[index]) return false;
  }
  return true;
}

export function getPrimaryNavPlacement(
  prefs: PrimaryNavPreferences,
  id: PrimaryNavItemId,
): PrimaryNavPlacement {
  if (prefs.hiddenIds.includes(id)) return "hidden";
  if (prefs.utilityIds.includes(id)) return "utility";
  return "primary";
}

export function setPrimaryNavItemPlacement(
  prefs: PrimaryNavPreferences,
  id: PrimaryNavItemId,
  placement: PrimaryNavPlacement,
): PrimaryNavPreferences {
  const def = DEFINITION_BY_ID[id];
  const effectivePlacement: PrimaryNavPlacement =
    placement === "hidden" && def.lockedVisible ? "primary" : placement;

  const hiddenSet = new Set(prefs.hiddenIds);
  const utilitySet = new Set(prefs.utilityIds);
  hiddenSet.delete(id);
  utilitySet.delete(id);

  if (effectivePlacement === "hidden") {
    hiddenSet.add(id);
  } else if (effectivePlacement === "utility") {
    utilitySet.add(id);
  }

  return normalizePrimaryNavPreferences({
    version: 1,
    order: [...prefs.order],
    utilityIds: prefs.order.filter((item) => utilitySet.has(item)),
    hiddenIds: prefs.order.filter((item) => hiddenSet.has(item)),
  });
}

export function reorderPrimaryNavItem(
  prefs: PrimaryNavPreferences,
  {
    position,
    sourceId,
    targetId,
    targetPlacement,
  }: {
    position: "before" | "after";
    sourceId: PrimaryNavItemId;
    targetId: PrimaryNavItemId;
    /** Optional zone override when dropping onto another rail zone. */
    targetPlacement?: PrimaryNavPlacement;
  },
): PrimaryNavPreferences {
  if (sourceId === targetId) {
    return targetPlacement
      ? setPrimaryNavItemPlacement(prefs, sourceId, targetPlacement)
      : prefs;
  }

  const withoutSource = prefs.order.filter((id) => id !== sourceId);
  const targetIndex = withoutSource.indexOf(targetId);
  if (targetIndex < 0) return prefs;

  const insertIndex = position === "before" ? targetIndex : targetIndex + 1;
  const nextOrder = [
    ...withoutSource.slice(0, insertIndex),
    sourceId,
    ...withoutSource.slice(insertIndex),
  ];

  const effectivePlacement =
    targetPlacement ?? getPrimaryNavPlacement(prefs, targetId);
  const reordered = normalizePrimaryNavPreferences({
    version: 1,
    order: nextOrder,
    utilityIds: prefs.utilityIds,
    hiddenIds: prefs.hiddenIds,
  });

  return setPrimaryNavItemPlacement(reordered, sourceId, effectivePlacement);
}

/**
 * Moves an item up or down by one step within its current zone (`primary`,
 * `utility`, or `hidden`), leaving items in other zones untouched.
 */
export function movePrimaryNavItemByOffset(
  prefs: PrimaryNavPreferences,
  id: PrimaryNavItemId,
  delta: -1 | 1,
): PrimaryNavPreferences {
  const placement = getPrimaryNavPlacement(prefs, id);
  const peers = prefs.order.filter(
    (candidate) => getPrimaryNavPlacement(prefs, candidate) === placement,
  );
  const currentIndex = peers.indexOf(id);
  const nextIndex = currentIndex + delta;
  if (currentIndex < 0 || nextIndex < 0 || nextIndex >= peers.length) {
    return prefs;
  }
  const targetId = peers[nextIndex]!;
  return reorderPrimaryNavItem(prefs, {
    position: delta < 0 ? "before" : "after",
    sourceId: id,
    targetId,
    targetPlacement: placement,
  });
}

export interface ResolvedPrimaryNavZones {
  readonly primaryItems: readonly PrimaryNavItemId[];
  /**
   * When the user navigates via URL or Search to a hidden route item, keep it
   * visibly anchored as a temporary active pill until they leave that route.
   */
  readonly temporaryActiveItem: PrimaryNavItemId | null;
  readonly utilityItems: readonly PrimaryNavItemId[];
  readonly hiddenItems: readonly PrimaryNavItemId[];
}

export function resolvePrimaryNavZones(
  prefs: PrimaryNavPreferences,
  activeRouteItemId: PrimaryNavItemId | null,
): ResolvedPrimaryNavZones {
  const hiddenSet = new Set(prefs.hiddenIds);
  const utilitySet = new Set(prefs.utilityIds);

  const primaryItems: PrimaryNavItemId[] = [];
  const utilityItems: PrimaryNavItemId[] = [];
  const hiddenItems: PrimaryNavItemId[] = [];

  for (const id of prefs.order) {
    if (hiddenSet.has(id)) {
      hiddenItems.push(id);
    } else if (utilitySet.has(id)) {
      utilityItems.push(id);
    } else {
      primaryItems.push(id);
    }
  }

  const temporaryActiveItem =
    activeRouteItemId &&
    hiddenSet.has(activeRouteItemId) &&
    DEFINITION_BY_ID[activeRouteItemId].kind === "route"
      ? activeRouteItemId
      : null;

  return {
    primaryItems,
    temporaryActiveItem,
    utilityItems,
    hiddenItems,
  };
}
