import {
  CREW_LIFE_AREA_IDS,
  lifeAreasSignature,
  normalizeSelectedLifeAreas,
  toggleLifeAreaSelection,
  type CrewLifeWheelArea,
  type CrewOverview,
  type CrewProposedOperation,
  type CrewSuggestion,
} from "./crew-model";
import { crewMessages as m } from "./crew.messages";

export {
  CREW_LIFE_AREA_IDS,
  lifeAreasSignature,
  normalizeSelectedLifeAreas,
  toggleLifeAreaSelection,
  type CrewLifeWheelArea,
};

export function lifeAreaMessage(areaId: CrewLifeWheelArea) {
  switch (areaId) {
    case "health":
      return m.lifeAreaHealth;
    case "career":
      return m.lifeAreaCareer;
    case "finances":
      return m.lifeAreaFinances;
    case "growth":
      return m.lifeAreaGrowth;
    case "family":
      return m.lifeAreaFamily;
    case "intimacy":
      return m.lifeAreaIntimacy;
    case "friends":
      return m.lifeAreaFriends;
    case "leisure":
      return m.lifeAreaLeisure;
  }
}

export interface CrewLifeAreaPetal {
  readonly id: CrewLifeWheelArea;
  readonly index: number;
  readonly angleDeg: number;
  readonly petalPath: string;
  readonly dotX: number;
  readonly dotY: number;
}

const WHEEL_CENTER = 110;
const INNER_RADIUS = 24;
const OUTER_RADIUS = 92;
const HALF_SPREAD_DEG = 19;

function polar(radius: number, angleDeg: number): readonly [number, number] {
  const rad = (angleDeg * Math.PI) / 180;
  return [
    Number((WHEEL_CENTER + radius * Math.cos(rad)).toFixed(2)),
    Number((WHEEL_CENTER + radius * Math.sin(rad)).toFixed(2)),
  ];
}

function buildPetalPath(angleDeg: number): string {
  const [sx, sy] = polar(INNER_RADIUS, angleDeg - HALF_SPREAD_DEG * 0.65);
  const [c1x, c1y] = polar(
    OUTER_RADIUS * 0.72,
    angleDeg - HALF_SPREAD_DEG * 1.15,
  );
  const [tx, ty] = polar(OUTER_RADIUS, angleDeg);
  const [c2x, c2y] = polar(
    OUTER_RADIUS * 0.72,
    angleDeg + HALF_SPREAD_DEG * 1.15,
  );
  const [ex, ey] = polar(INNER_RADIUS, angleDeg + HALF_SPREAD_DEG * 0.65);
  return `M ${sx} ${sy} Q ${c1x} ${c1y} ${tx} ${ty} Q ${c2x} ${c2y} ${ex} ${ey} Z`;
}

export function buildLifeWheelPetals(
  orderedAreas: readonly CrewLifeWheelArea[] = CREW_LIFE_AREA_IDS,
): readonly CrewLifeAreaPetal[] {
  return orderedAreas.map((id, index) => {
    const angleDeg = -90 + (index * 360) / orderedAreas.length;
    const [dotX, dotY] = polar(60, angleDeg);
    return {
      angleDeg,
      dotX,
      dotY,
      id,
      index,
      petalPath: buildPetalPath(angleDeg),
    };
  });
}

const LIFE_AREA_ORDER_SET = new Set<CrewLifeWheelArea>(CREW_LIFE_AREA_IDS);

/**
 * Resolves the canonical ordered list of life wheel areas from server
 * `overview.templates` (`default_focus_areas`) with safe canonical fallback.
 */
export function resolveOrderedLifeAreas(
  overview?: CrewOverview,
): readonly CrewLifeWheelArea[] {
  const serverAreas = overview?.templates.find(
    (template) => template.id === "life_wheel",
  )?.default_focus_areas;
  if (!serverAreas || serverAreas.length === 0) {
    return CREW_LIFE_AREA_IDS;
  }
  const seen = new Set<CrewLifeWheelArea>();
  const ordered: CrewLifeWheelArea[] = [];
  for (const area of serverAreas) {
    if (LIFE_AREA_ORDER_SET.has(area) && !seen.has(area)) {
      seen.add(area);
      ordered.push(area);
    }
  }
  for (const area of CREW_LIFE_AREA_IDS) {
    if (!seen.has(area)) ordered.push(area);
  }
  return ordered;
}

export type CrewLifeAreaEvidenceStatus = "observed" | "insufficient";

function verifiableEvidenceSet(
  suggestion: CrewSuggestion | undefined,
): ReadonlySet<string> {
  return new Set(
    suggestion?.evidence_items.map((item) => item.evidence_id) ?? [],
  );
}

function hasVerifiableEvidence(
  operation: CrewProposedOperation,
  verifiableIds: ReadonlySet<string>,
): boolean {
  if (verifiableIds.size === 0 || operation.evidence_ids.length === 0) {
    return false;
  }
  return operation.evidence_ids.some((id) => verifiableIds.has(id));
}

/**
 * Determines per-area evidence status strictly from formal `payload.focus_area`
 * operations that cite verifiable `evidence_items` IDs. Never guesses from key
 * substrings and never scores or penalizes areas without records.
 */
export function resolveLifeAreaEvidenceMap(
  suggestion: CrewSuggestion | undefined,
): Readonly<Record<CrewLifeWheelArea, CrewLifeAreaEvidenceStatus>> {
  const result: Record<CrewLifeWheelArea, CrewLifeAreaEvidenceStatus> = {
    career: "insufficient",
    family: "insufficient",
    finances: "insufficient",
    friends: "insufficient",
    growth: "insufficient",
    health: "insufficient",
    intimacy: "insufficient",
    leisure: "insufficient",
  };
  if (!suggestion) return result;
  const verifiableIds = verifiableEvidenceSet(suggestion);
  if (verifiableIds.size === 0) return result;

  for (const op of suggestion.operations) {
    const area = op.payload.focus_area;
    if (
      area &&
      LIFE_AREA_ORDER_SET.has(area) &&
      hasVerifiableEvidence(op, verifiableIds)
    ) {
      result[area] = "observed";
    }
  }
  return result;
}

/**
 * Filters operations strictly by `payload.focus_area` when viewing `life_wheel`
 * with explicit selected areas. Never displays an unselected area's operation.
 */
export function filterOperationsByFocusAreas(
  operations: readonly CrewProposedOperation[],
  selectedAreas: readonly CrewLifeWheelArea[],
): readonly CrewProposedOperation[] {
  if (selectedAreas.length === 0) return [];
  const selectedSet = new Set(selectedAreas);
  return operations.filter(
    (op) =>
      op.payload.focus_area !== undefined &&
      selectedSet.has(op.payload.focus_area),
  );
}

/**
 * Returns one concrete small adjustment ONLY when an operation explicitly
 * targets one of the user's `selectedAreas` via formal `payload.focus_area` AND
 * cites verifiable `evidence_items`. Returns `undefined` when nothing matches
 * (never falls back to unrelated or unselected operations).
 */
export function findSmallLifeWheelAdjustment(
  suggestion: CrewSuggestion | undefined,
  selectedAreas: readonly CrewLifeWheelArea[],
): CrewProposedOperation | undefined {
  if (!suggestion || selectedAreas.length === 0) return undefined;
  const verifiableIds = verifiableEvidenceSet(suggestion);
  if (verifiableIds.size === 0) return undefined;
  const selectedSet = new Set(selectedAreas);
  return suggestion.operations.find(
    (op) =>
      op.payload.focus_area !== undefined &&
      selectedSet.has(op.payload.focus_area) &&
      hasVerifiableEvidence(op, verifiableIds),
  );
}
