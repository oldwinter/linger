import { isInkling2MiniModelId } from "@linger/service-kit/featured-models";

import { computePositiveMemoryDisplay } from "@/features/system-monitor/system-monitor-format";
import type { Translate } from "@/i18n/language";

import { isAcceleratedEngine, stripEngineSuffix } from "./local-model-engine";
import { localModelsMessages as m } from "./local-models.messages";
import type {
  LocalModel,
  LocalModelPool,
  LocalModelsView,
  LocalModelView,
} from "./local-models-queries";

/**
 * Presentation rules of the Local models page. The Computer decides fit,
 * availability, placement, the recommendation and every memory figure; these
 * rules only order, label and add up what it reported.
 */

/**
 * Every status a model has on one Computer, in list order. The first five
 * are on the Computer (or downloading to it); the last three are not.
 */
export const modelStatuses = [
  "loaded",
  "loading",
  "failed",
  "idle",
  "downloading",
  "available",
  "unavailable",
] as const;

export type ModelStatus = (typeof modelStatuses)[number];

export type ModelRecommendation =
  | "recommended"
  | "fits_now"
  | "best_for_hardware";

export interface ModelEntry extends LocalModelView {
  recommendation?: ModelRecommendation;
  status: ModelStatus;
}

/** Whether the Computer reports a memory/VRAM fit shortfall on this model. */
export function hasMemoryFitShortfall(model: LocalModel): boolean {
  return (
    model.fit === "none" ||
    model.availability?.reason?.code === "MEMORY_INSUFFICIENT"
  );
}

/**
 * Whether an installed `idle` model is waiting in standby because memory/VRAM
 * is currently insufficient to load it.
 */
export function isStandbyNoRoomModel(model: LocalModel): boolean {
  return (
    model.state === "idle" &&
    (model.note?.code === "NO_ROOM_TO_LOAD" || hasMemoryFitShortfall(model))
  );
}

/**
 * An absent model can be downloaded unless the Computer refuses it or it is
 * larger than this computer could ever hold (`fit` is judged on total
 * capacity). Memory that is merely in use right now does not block a download.
 */
export function modelStatus(model: LocalModel): ModelStatus {
  if (model.state !== "absent") return model.state;
  if (!model.availability?.downloadable || model.fit === "none")
    return "unavailable";
  return "available";
}

export type BlockedReason = "disk" | "too_large" | "unsupported";

// The Computer cannot run these whatever their size, and says why.
const unsupportedReasons: ReadonlySet<string> = new Set([
  "PLATFORM_UNSUPPORTED",
  "GPU_UNSUPPORTED",
  "DRIVER_UPDATE_REQUIRED",
  "RUNTIME_DEPENDENCY_MISSING",
  "UNAVAILABLE",
]);

/**
 * Why an unavailable model cannot be downloaded. A reason the person cannot
 * fix comes first: freeing disk space for a model this computer can never run
 * would only mislead, so short of disk is reported only for a model that fits.
 * A stated hardware or software reason wins over size, since such a model has
 * no fit either.
 */
export function blockedReason(model: LocalModel): BlockedReason {
  const code = model.availability?.reason?.code;
  if (code && unsupportedReasons.has(code)) return "unsupported";
  if (model.fit === "none" || code === "MEMORY_INSUFFICIENT")
    return "too_large";
  if (code === "DISK_INSUFFICIENT") return "disk";
  return "unsupported";
}

/**
 * Whether a failed model is a download that stopped rather than a load that
 * failed. The library reports a failed model without a record only for a
 * download job that ended and kept its partial, and gives it one of these
 * download codes; such a model resumes with download and is discarded with
 * cancel, while load and remove are refused. Decided by the structured code,
 * never by the error detail.
 */
export function downloadStopped(model: LocalModel): boolean {
  return (
    model.state === "failed" &&
    (model.error?.code === "DOWNLOAD_FAILED" ||
      model.error?.code === "NETWORK_UNAVAILABLE" ||
      model.error?.code === "DISK_INSUFFICIENT")
  );
}

/**
 * Whether the Computer currently holds a model record (loaded, loading, idle,
 * or a failed load, excluding absent rows and stopped partial downloads).
 */
export function isModelOnComputer(
  model: LocalModel,
  status: ModelStatus,
): boolean {
  // A download in progress holds only part of the files.
  return (
    status !== "available" &&
    status !== "unavailable" &&
    status !== "downloading" &&
    !downloadStopped(model)
  );
}

const fitOrder: Record<LocalModel["fit"], number> = {
  gpu: 0,
  none: 2,
  system: 1,
  unified: 0,
};

const PREFERRED_POLY_GSQ_IQ3S_INKLING_ID =
  "inkling-2-mini-gsq-iq3s-poly:gsq-rco-iq3_s";
const PREFERRED_GSQ_IQ3S_INKLING_ID = "inkling-2-mini-gsq-iq3s:gsq-rco-iq3_s";
const PREFERRED_GSQ_IQ3S_QUANT = "GSQ-RCO-IQ3_S";
const PREFERRED_POLY_Q4_INKLING_ID = "inkling-2-mini-q4-poly:ud-q4_k_xl";
const PREFERRED_POLY_Q4_INKLING_QUANT = "UD-Q4_K_XL";
const PREFERRED_INKLING_Q4_ID = "inkling-2-mini:ud-q4_k_m";
const PREFERRED_INKLING_Q4_QUANT = "UD-Q4_K_M";
const PREFERRED_POLY_Q3_INKLING_ID = "inkling-2-mini-q3-poly:ud-q3_k_xl";
const PREFERRED_POLY_Q3_INKLING_QUANT = "UD-Q3_K_XL";
const PREFERRED_INKLING_IQ3_ID = "inkling-2-mini-iq3xxs:ud-iq3_xxs";
const PREFERRED_INKLING_IQ3_QUANT = "UD-IQ3_XXS";
const PREFERRED_POLY_Q2_INKLING_ID = "inkling-2-mini-q2-poly:ud-q2_k_xl";
const PREFERRED_POLY_Q2_INKLING_QUANT = "UD-Q2_K_XL";

/**
 * Fallback Inkling 2 Mini tier order used only when an older Computer does not
 * report structured `suitability_rank` / `best_for_host`. Keeps GSQ-RCO IQ3_S
 * on PolyStrata ahead of legacy tiers rather than falling to rank 0.
 */
function fallbackInklingRank(model: LocalModel): number {
  const id = model.id.toLowerCase();
  const isPoly = isAcceleratedEngine(model);
  const isGsqIq3s =
    id === PREFERRED_POLY_GSQ_IQ3S_INKLING_ID ||
    id === PREFERRED_GSQ_IQ3S_INKLING_ID ||
    model.quant === PREFERRED_GSQ_IQ3S_QUANT ||
    (model.quant_method === "gsq_rco" &&
      model.quant_fidelity === "high_fidelity_compact");
  if (isPoly && isGsqIq3s) return 7;
  if (
    id === PREFERRED_POLY_Q4_INKLING_ID ||
    (isPoly && model.quant === PREFERRED_POLY_Q4_INKLING_QUANT)
  ) {
    return 6;
  }
  if (
    id === PREFERRED_INKLING_Q4_ID ||
    model.quant === PREFERRED_INKLING_Q4_QUANT
  ) {
    return 5;
  }
  if (isGsqIq3s) return 4;
  if (
    id === PREFERRED_POLY_Q3_INKLING_ID ||
    (isPoly && model.quant === PREFERRED_POLY_Q3_INKLING_QUANT)
  ) {
    return 3;
  }
  if (
    id === PREFERRED_INKLING_IQ3_ID ||
    model.quant === PREFERRED_INKLING_IQ3_QUANT
  ) {
    return 2;
  }
  if (
    id === PREFERRED_POLY_Q2_INKLING_ID ||
    (isPoly && model.quant === PREFERRED_POLY_Q2_INKLING_QUANT)
  ) {
    return 1;
  }
  return 0;
}

/** Compares structured `suitability_rank` values (1-based; lower wins). */
function compareSuitabilityRank(left: LocalModel, right: LocalModel): number {
  const aRank = left.suitability_rank;
  const bRank = right.suitability_rank;
  if (aRank !== undefined && bRank !== undefined) return aRank - bRank;
  if (aRank !== undefined) return -1;
  if (bRank !== undefined) return 1;
  return 0;
}

function groupVariantTier(entry: ModelEntry): number {
  switch (entry.status) {
    case "loaded":
      return 0;
    case "loading":
      return 1;
    case "failed":
      return 2;
    case "idle":
      return 3;
    case "downloading":
      return 4;
    case "available":
      return 5;
    case "unavailable":
      // Short of disk only: freeing space makes it downloadable, so it leads
      // the versions this computer can never run.
      if (blockedReason(entry.model) === "disk") return 6;
      return isActionableUnavailableReason(entry.model) ? 7 : 8;
  }
}

function compareGroupVariants(
  a: ModelEntry,
  b: ModelEntry,
  isInklingGroup: boolean,
): number {
  const tierDiffByStatus = groupVariantTier(a) - groupVariantTier(b);
  if (tierDiffByStatus !== 0) return tierDiffByStatus;
  if (a.status === "unavailable" && b.status === "unavailable") {
    if (
      isActionableUnavailableReason(a.model) &&
      isActionableUnavailableReason(b.model)
    ) {
      return compareSuitabilityRank(a.model, b.model);
    }
    const shortfallDiff =
      memoryShortfallBytes(a.model) - memoryShortfallBytes(b.model);
    if (shortfallDiff !== 0) return shortfallDiff;
    const aNeed =
      a.model.availability?.reason?.need_bytes ?? a.model.memory_bytes;
    const bNeed =
      b.model.availability?.reason?.need_bytes ?? b.model.memory_bytes;
    if (aNeed !== bNeed) return aNeed - bNeed;
  }
  const fitDiff = fitOrder[a.model.fit] - fitOrder[b.model.fit];
  if (fitDiff !== 0) return fitDiff;
  // The catalog's per-tier presentation pick (an 8-16 GiB card's compact
  // build) outranks the one-click default, which stays `recommended`; older
  // Computers omit the field, so the order below is theirs unchanged.
  const tierDiff =
    Number(Boolean(b.model.best_for_tier)) -
    Number(Boolean(a.model.best_for_tier));
  if (tierDiff !== 0) return tierDiff;
  const bestDiff =
    Number(Boolean(b.model.best_for_host)) -
    Number(Boolean(a.model.best_for_host));
  if (bestDiff !== 0) return bestDiff;
  const recDiff = Number(b.model.recommended) - Number(a.model.recommended);
  if (recDiff !== 0) return recDiff;
  const rankDiff = compareSuitabilityRank(a.model, b.model);
  if (rankDiff !== 0) return rankDiff;
  if (isInklingGroup) {
    return fallbackInklingRank(b.model) - fallbackInklingRank(a.model);
  }
  return 0;
}

function isActionableUnavailableReason(model: LocalModel): boolean {
  const code = model.availability?.reason?.code;
  return (
    code === "DRIVER_UPDATE_REQUIRED" || code === "RUNTIME_DEPENDENCY_MISSING"
  );
}

function memoryShortfallBytes(model: LocalModel): number {
  const reason = model.availability?.reason;
  if (
    reason?.code === "MEMORY_INSUFFICIENT" &&
    reason.need_bytes !== undefined &&
    reason.have_bytes !== undefined
  ) {
    return Math.max(0, reason.need_bytes - reason.have_bytes);
  }
  return reason?.need_bytes ?? model.memory_bytes;
}

function orderGroupVariants(members: ModelEntry[], isInklingGroup: boolean) {
  members.sort((a, b) => compareGroupVariants(a, b, isInklingGroup));
  const first = members[0];
  if (
    first?.status !== "unavailable" ||
    first.model.availability?.downloadable ||
    blockedReason(first.model) !== "unsupported"
  )
    return members;

  // A driver or runtime error alone doesn't establish that an upgrade
  // would suffice. Ranks are comparable only within one reported group.
  const leaders = members.filter(({ model }) => model.suitability_rank === 1);
  const [preferred] = leaders;
  if (
    leaders.length === 1 &&
    preferred?.model.group_id &&
    preferred.model.availability?.downloadable &&
    preferred.model.availability?.reason?.code === "MEMORY_INSUFFICIENT" &&
    members.every(
      ({ model }) =>
        model.group_id === preferred.model.group_id &&
        model.suitability_rank !== undefined &&
        model.fit === "none",
    )
  ) {
    return [preferred, ...members.filter((entry) => entry !== preferred)];
  }
  return members;
}

/**
 * Picks the best Inkling 2 Mini entry from a Computer's library for the
 * featured spotlight: highest status first, then better hardware fit, then the
 * catalog's per-tier pick (`best_for_tier`), then Computer `best_for_host` /
 * `recommended` / `suitability_rank`, falling back to `fallbackInklingRank`
 * only for older Computers that omit structured ranks. Blocked variants use
 * the same explanation as other Model Market cards.
 */
export function featuredInklingEntry(
  entries: readonly ModelEntry[],
): ModelEntry | undefined {
  const matching = entries.filter(
    (entry) =>
      isInkling2MiniModelId(entry.model.id) ||
      entry.model.group_id === "inkling-2-mini",
  );
  return orderGroupVariants(matching, true)[0];
}

/**
 * Whether a model is active on the Computer (installed, loading, downloading,
 * or failed), as opposed to absent from disk (`available` or `unavailable`).
 */
export function isActiveOnComputer(status: ModelStatus): boolean {
  return status !== "available" && status !== "unavailable";
}

/**
 * My Models holds what is installed: loaded, loading, standby, or a failed
 * load. Downloads, including stopped ones, belong to the Model Market.
 */
function isInstalled(entry: ModelEntry): boolean {
  return (
    entry.status === "loaded" ||
    entry.status === "loading" ||
    entry.status === "idle" ||
    (entry.status === "failed" && !downloadStopped(entry.model))
  );
}

const FEATURED_INKLING_GROUP_KEY = "featured:inkling-2-mini";

/**
 * Stable grouping key uniting sibling quantizations or engines of the same
 * logical model. Prefers `localmodels`'s structured `group_id`, uniting the
 * featured Inkling 2 Mini family under its spotlight key, and falls back to
 * validated `source_url` or full `id` for older Computers.
 */
export function modelGroupKey(model: LocalModel): string {
  if (isInkling2MiniModelId(model.id) || model.group_id === "inkling-2-mini") {
    return FEATURED_INKLING_GROUP_KEY;
  }
  if (model.group_id) return `group:${model.group_id.toLowerCase()}`;
  const sourceUrl = safeModelSourceUrl(model.source_url);
  if (sourceUrl) return `source:${sourceUrl.toLowerCase()}`;
  return `id:${model.id.toLowerCase()}`;
}

/**
 * Clean model title for a grouped multi-version card: prefers `display_name`
 * from localmodels when present, else removes the trailing `(<quant>)` suffix
 * (tolerating hyphen/space differences such as `GSQ-RCO-IQ3_S` vs
 * `GSQ-RCO IQ3_S`) and any ` · <engine>` suffix.
 */
export function modelBaseName(
  model: Pick<
    LocalModel,
    "display_name" | "engine" | "engine_display_name" | "id" | "name" | "quant"
  >,
): string {
  const explicit = model.display_name?.trim();
  if (explicit) return explicit;
  const name = stripEngineSuffix(model.name.trim(), model);
  if (model.quant) {
    const suffix = ` (${model.quant})`;
    if (
      name.length > suffix.length &&
      name.toLowerCase().endsWith(suffix.toLowerCase())
    ) {
      return name.slice(0, -suffix.length).trimEnd();
    }
    const open = name.lastIndexOf(" (");
    if (open > 0 && name.endsWith(")")) {
      const trailing = name.slice(open + 2, -1);
      const normalize = (value: string) =>
        value.toLowerCase().replace(/[\s_-]+/g, "");
      if (normalize(trailing) === normalize(model.quant)) {
        return name.slice(0, open).trimEnd();
      }
    }
  }
  if (
    isInkling2MiniModelId(model.id) &&
    name.startsWith("Inkling 2 Mini (") &&
    name.endsWith(")")
  ) {
    return "Inkling 2 Mini";
  }
  return name;
}

export interface ModelCardGroup {
  /** Stable key for React rendering, expand state, and variant selection. */
  key: string;
  /** Best-fit variant for this Computer, shown by default. */
  defaultEntry: ModelEntry;
  /** All selectable variants in descending suitability order. */
  variants: ModelEntry[];
}

export interface LibrarySections {
  /** Pinned at the top of the Model Market until it is installed. */
  spotlight?: ModelCardGroup;
  /** The featured model is installed, so it is listed in My Models. */
  featuredInstalled: boolean;
  /** Installed: loaded, loading, standby, or a failed load. */
  myModels: ModelCardGroup[];
  /** Downloadable, downloading, a stopped download, or short of disk space. */
  market: ModelCardGroup[];
  /** Can never be downloaded on this computer: too large or not supported. */
  blocked: ModelCardGroup[];
}

/**
 * Groups ordered entries into logical model cards and page sections:
 * Spotlight (Inkling 2 Mini), My Models, Model Market, and the models this
 * computer cannot download. Extra active variants of the same model stay
 * visible as their own cards so nothing installed or downloading is hidden.
 */
export function buildModelGroups(
  entries: readonly ModelEntry[],
): LibrarySections {
  const grouped = new Map<string, ModelEntry[]>();
  for (const entry of entries) {
    const key = modelGroupKey(entry.model);
    const list = grouped.get(key);
    if (list) list.push(entry);
    else grouped.set(key, [entry]);
  }

  let spotlight: ModelCardGroup | undefined;
  let featuredInstalled = false;
  const myModels: ModelCardGroup[] = [];
  const market: ModelCardGroup[] = [];
  const blocked: ModelCardGroup[] = [];
  const place = (group: ModelCardGroup) => {
    const entry = group.defaultEntry;
    if (isInstalled(entry)) myModels.push(group);
    // Freeing disk space makes a model downloadable, so it stays in the Market.
    else if (
      entry.status === "unavailable" &&
      blockedReason(entry.model) !== "disk"
    )
      blocked.push(group);
    else market.push(group);
  };

  for (const [key, members] of grouped.entries()) {
    const isInklingGroup = key === FEATURED_INKLING_GROUP_KEY;
    const ordered = orderGroupVariants(members, isInklingGroup);
    const best = ordered[0]!;
    const extraActive = ordered
      .slice(1)
      .filter((item) => isActiveOnComputer(item.status));
    const extraSet = new Set(extraActive);
    const primaryVariants = extraActive.length
      ? ordered.filter((item) => !extraSet.has(item))
      : ordered;
    const primaryGroup: ModelCardGroup = {
      defaultEntry: best,
      key,
      variants: primaryVariants,
    };

    if (key === FEATURED_INKLING_GROUP_KEY && !isInstalled(best)) {
      spotlight = primaryGroup;
    } else {
      if (key === FEATURED_INKLING_GROUP_KEY) featuredInstalled = true;
      place(primaryGroup);
    }

    for (const extra of extraActive) {
      place({
        defaultEntry: extra,
        key: `active:${extra.model.id}`,
        variants: [extra],
      });
    }
  }

  return {
    blocked,
    featuredInstalled,
    market,
    myModels,
    spotlight,
  };
}

function recommendationRank(
  recommendation: ModelRecommendation | undefined,
): number {
  switch (recommendation) {
    case "recommended":
      return 3;
    case "fits_now":
      return 2;
    case "best_for_hardware":
      return 1;
    default:
      return 0;
  }
}

function objectItems<T>(entries: readonly T[] | null | undefined): T[] {
  return Array.isArray(entries)
    ? entries.filter(
        (entry): entry is T =>
          entry !== null && typeof entry === "object" && !Array.isArray(entry),
      )
    : [];
}

function safeBytes(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : 0;
}

function poolLoadedModelBytes(pool: LocalModelPool): number {
  return objectItems(pool?.holders).reduce(
    (sum, holder) =>
      holder.kind === "model" ? sum + safeBytes(holder.bytes) : sum,
    0,
  );
}

/** Whether a model's memory footprint fits within its assigned pool's total capacity. */
export function modelFitsPoolCapacity(
  view: LocalModelsView,
  model: LocalModel,
): boolean {
  const pools = objectItems(view?.pools);
  if (model.pool === undefined) return pools.length === 0;
  const pool = poolOf(view, model.pool);
  if (!pool) return true;
  if (model.memory_bytes > safeBytes(pool.total_bytes)) return false;
  if (model.host_ram_bytes && model.host_ram_bytes > 0) {
    const systemPool = pools.find((item) => item.kind === "system");
    if (
      systemPool &&
      model.host_ram_bytes > safeBytes(systemPool.total_bytes)
    ) {
      return false;
    }
  }
  return true;
}

/**
 * Whether a model can load in its pool without closing external apps (counting
 * free memory plus memory held by Linger's own loaded models that Make room
 * can unload).
 */
export function modelFitsCurrentMemory(
  view: LocalModelsView,
  model: LocalModel,
): boolean {
  if (!modelFitsPoolCapacity(view, model)) return false;
  const pools = objectItems(view?.pools);
  if (model.pool === undefined) return pools.length === 0;
  const pool = poolOf(view, model.pool);
  if (!pool) return true;
  const roomNow = Math.min(
    safeBytes(pool.total_bytes),
    poolFreeBytes(pool) + poolLoadedModelBytes(pool),
  );
  if (model.memory_bytes > roomNow) return false;
  if (model.host_ram_bytes && model.host_ram_bytes > 0) {
    const systemPool = pools.find((item) => item.kind === "system");
    if (systemPool) {
      const systemRoomNow = Math.min(
        safeBytes(systemPool.total_bytes),
        poolFreeBytes(systemPool) + poolLoadedModelBytes(systemPool),
      );
      if (model.host_ram_bytes > systemRoomNow) return false;
    }
  }
  return true;
}

function pickStrongestFitting(
  candidates: readonly { entry: ModelEntry; index: number }[],
): ModelEntry | undefined {
  return [...candidates].sort(
    (a, b) =>
      fitOrder[a.entry.model.fit] - fitOrder[b.entry.model.fit] ||
      Number(isInkling2MiniModelId(b.entry.model.id)) -
        Number(isInkling2MiniModelId(a.entry.model.id)) ||
      b.entry.model.memory_bytes - a.entry.model.memory_bytes ||
      a.index - b.index,
  )[0]?.entry;
}

function assignRecommendations(
  view: LocalModelsView,
  entries: readonly ModelEntry[],
): Map<string, ModelRecommendation> {
  const result = new Map<string, ModelRecommendation>();
  const available: { entry: ModelEntry; index: number }[] = [];
  for (const [index, entry] of entries.entries()) {
    if (entry.status === "available") available.push({ entry, index });
  }
  const upstreamRecommended = available.find(
    ({ entry }) => entry.model.recommended,
  )?.entry;
  if (!upstreamRecommended) return result;

  if (modelFitsCurrentMemory(view, upstreamRecommended.model)) {
    result.set(upstreamRecommended.model.id, "recommended");
    return result;
  }

  const capacityCandidates = available.filter(({ entry }) =>
    modelFitsPoolCapacity(view, entry.model),
  );
  const hardwareBest = modelFitsPoolCapacity(view, upstreamRecommended.model)
    ? upstreamRecommended
    : pickStrongestFitting(capacityCandidates);
  const fitsNowBest = pickStrongestFitting(
    capacityCandidates.filter(({ entry }) =>
      modelFitsCurrentMemory(view, entry.model),
    ),
  );

  if (hardwareBest && fitsNowBest) {
    if (hardwareBest.model.id === fitsNowBest.model.id) {
      result.set(hardwareBest.model.id, "recommended");
    } else {
      result.set(hardwareBest.model.id, "best_for_hardware");
      result.set(fitsNowBest.model.id, "fits_now");
    }
    return result;
  }
  if (hardwareBest) {
    result.set(hardwareBest.model.id, "best_for_hardware");
  } else if (fitsNowBest) {
    result.set(fitsNowBest.model.id, "fits_now");
  }
  return result;
}

function modelRecord(entry: unknown): entry is LocalModelView {
  if (!entry || typeof entry !== "object") return false;
  const model = (entry as { model?: unknown }).model;
  return Boolean(model) && typeof model === "object" && !Array.isArray(model);
}

/** The library as one list: by status, then memory-aware recommendation / best_for_host, then featured, then fit. */
export function modelEntries(view: LocalModelsView): ModelEntry[] {
  const models = (Array.isArray(view?.models) ? view.models : []).filter(
    modelRecord,
  );
  const baseEntries: ModelEntry[] = models.map((item) => ({
    ...item,
    status: modelStatus(item.model),
  }));
  const recommendations = assignRecommendations(view, baseEntries);
  return baseEntries
    .map((entry) => {
      const recommendation = recommendations.get(entry.model.id);
      return recommendation ? { ...entry, recommendation } : entry;
    })
    .sort(
      (a, b) =>
        modelStatuses.indexOf(a.status) - modelStatuses.indexOf(b.status) ||
        recommendationRank(b.recommendation) -
          recommendationRank(a.recommendation) ||
        Number(Boolean(b.model.best_for_host)) -
          Number(Boolean(a.model.best_for_host)) ||
        Number(
          isInkling2MiniModelId(b.model.id) ||
            b.model.group_id === "inkling-2-mini",
        ) -
          Number(
            isInkling2MiniModelId(a.model.id) ||
              a.model.group_id === "inkling-2-mini",
          ) ||
        fitOrder[a.model.fit] - fitOrder[b.model.fit],
    );
}

/** The pool a model lives in; none when it fits nowhere or the pool is unreported. */
export function poolOf(view: LocalModelsView, poolId: string | undefined) {
  if (poolId === undefined) return undefined;
  return objectItems(view?.pools).find((pool) => pool.id === poolId);
}

function gpuName(view: LocalModelsView, pool: LocalModelPool) {
  const gpus = objectItems(view.computer?.host?.gpus);
  const name = gpus.find((gpu) => gpu.index === pool.gpu_index)?.name;
  return typeof name === "string" ? name : undefined;
}

/** A pool's full name: "GPU 0 · RTX 4090", "System memory", "Unified memory". */
export function poolLabel(
  view: LocalModelsView,
  pool: LocalModelPool,
  t: Translate,
) {
  if (pool.kind === "system") return t(m.poolSystem);
  if (pool.kind === "unified") return t(m.poolUnified);
  const name = gpuName(view, pool);
  return name
    ? t(m.gpuIndexNamed, { index: gpuIndex(pool), name })
    : t(m.gpuIndex, { index: gpuIndex(pool) });
}

/** A GPU's number as the Computer reports it, never grouped like a count. */
function gpuIndex(pool: LocalModelPool) {
  return String(pool.gpu_index);
}

/**
 * A pool's short name for status lines: "GPU 0", "system memory", "memory".
 * Undefined without a pool, so no placement is shown.
 */
export function placeName(
  view: LocalModelsView,
  poolId: string | undefined,
  t: Translate,
) {
  const pool = poolOf(view, poolId);
  if (!pool) return undefined;
  if (pool.kind === "gpu") return t(m.gpuIndex, { index: gpuIndex(pool) });
  return t(pool.kind === "system" ? m.placeSystem : m.placeMemory);
}

/**
 * Formats memory and model sizes consistently with System Monitor: sizes >= 0.1
 * GiB display in GB with at most one decimal (e.g. 0.6 GB, 46 GB), zero displays
 * as 0 GB, and positive footprints below 0.1 GiB (e.g. 32 MiB) display in MB so
 * non-zero resident allocations never round down to 0 GB.
 */
export function formatGigabytes(bytes: number, t: Translate) {
  const display = computePositiveMemoryDisplay(bytes);
  if (display.unit === "MB") {
    return t(m.megabytes, { value: display.value });
  }
  return t(m.gigabytes, { value: Math.round(display.value * 10) / 10 });
}

export function poolFreeBytes(pool: LocalModelPool) {
  return Math.max(
    0,
    safeBytes(pool?.total_bytes) - safeBytes(pool?.used_bytes),
  );
}

/** Memory held by known models and foundation components in one pool. */
export function poolHolderBytes(pool: LocalModelPool) {
  return objectItems(pool?.holders).reduce(
    (sum, holder) => sum + safeBytes(holder.bytes),
    0,
  );
}

function poolResidualBytes(pool: LocalModelPool) {
  return Math.max(0, safeBytes(pool?.used_bytes) - poolHolderBytes(pool));
}

/**
 * Memory in the pool held by other apps (games, browsers, video players)
 * that the user could close. When localmodels lists those apps, only they
 * count; an older localmodels lists none, so the whole residual counts.
 */
export function poolOtherBytes(pool: LocalModelPool) {
  const residual = poolResidualBytes(pool);
  if (!Array.isArray(pool?.external_holders)) return residual;
  const listed = objectItems(pool.external_holders).reduce(
    (sum, holder) => sum + safeBytes(holder.bytes),
    0,
  );
  return Math.min(residual, listed);
}

/**
 * Used memory that no holder or listed app accounts for, such as an engine
 * holding more than its catalog estimate or the driver and desktop. Closing
 * other apps does not free it.
 */
export function poolUnaccountedBytes(pool: LocalModelPool) {
  return poolResidualBytes(pool) - poolOtherBytes(pool);
}

/** Free memory plus memory currently held by external apps in one pool. */
export function poolReclaimableBytes(pool: LocalModelPool) {
  return poolFreeBytes(pool) + poolOtherBytes(pool);
}

function maxHardwareCapacity(view: LocalModelsView) {
  const pools = objectItems(view?.pools);
  const gpus = pools.filter((pool) => pool.kind === "gpu");
  if (gpus.length) {
    const hostGpus = objectItems(view.computer?.host?.gpus);
    return Math.max(
      ...gpus.map((pool) => safeBytes(pool.total_bytes)),
      ...(hostGpus.length
        ? hostGpus.map((gpu) => safeBytes(gpu.total_bytes))
        : [0]),
    );
  }
  const unifiedOrSystem = pools.map((pool) => safeBytes(pool.total_bytes));
  if (unifiedOrSystem.length) return Math.max(...unifiedOrSystem);
  return safeBytes(view.computer?.host?.ram_total_bytes);
}

const GIB = 1024 ** 3;
const MAX_RESERVED_RAM_BYTES = 2 * GIB;
const MAX_RESERVED_RAM_FRACTION = 0.05;
const STANDARD_RAM_TIERS_GIB = [
  16, 24, 32, 36, 48, 64, 96, 128, 192, 256, 384, 512,
] as const;

/**
 * Snaps OS-usable system RAM up to a standard physical tier when BIOS or an
 * integrated GPU carves out a small reservation just below that tier.
 */
function nominalRamCapacityBytes(usableBytes: number): number {
  if (usableBytes <= 0) return 0;
  for (const tierGiB of STANDARD_RAM_TIERS_GIB) {
    const tierBytes = tierGiB * GIB;
    if (usableBytes >= tierBytes) continue;
    const tolerance = Math.min(
      MAX_RESERVED_RAM_BYTES,
      Math.round(tierBytes * MAX_RESERVED_RAM_FRACTION),
    );
    if (tierBytes - usableBytes <= tolerance) return tierBytes;
    break;
  }
  return usableBytes;
}

/**
 * Whether an unavailable model failed only because external apps currently
 * hold memory on hardware that could otherwise fit it.
 */
export function memoryReclaimable(
  view: LocalModelsView,
  model: LocalModel,
): boolean {
  const reason = model.availability?.reason;
  if (
    reason?.code !== "MEMORY_INSUFFICIENT" ||
    reason.need_bytes === undefined
  ) {
    return false;
  }
  const viewPools = objectItems(view?.pools);
  if (reason.memory_kind === "ram") {
    const systemPools = viewPools.filter((pool) => pool.kind === "system");
    const ramCapacity = Math.max(
      safeBytes(view.computer?.host?.ram_total_bytes),
      ...systemPools.map((pool) => safeBytes(pool.total_bytes)),
      0,
    );
    return (
      systemPools.some((pool) => poolOtherBytes(pool) > 0) &&
      (reason.have_bytes === undefined || reason.have_bytes < ramCapacity) &&
      reason.need_bytes <= nominalRamCapacityBytes(ramCapacity)
    );
  }
  const gpus = viewPools.filter((pool) => pool.kind === "gpu");
  const pools = gpus.length ? gpus : viewPools;
  return (
    pools.some((pool) => poolOtherBytes(pool) > 0) &&
    reason.need_bytes <= maxHardwareCapacity(view)
  );
}

export type HostBlockerReason = NonNullable<
  LocalModel["availability"]["reason"]
> & {
  code:
    | "DRIVER_UPDATE_REQUIRED"
    | "RUNTIME_DEPENDENCY_MISSING"
    | "GPU_UNSUPPORTED";
};

const hostBlockerPriority = [
  "DRIVER_UPDATE_REQUIRED",
  "RUNTIME_DEPENDENCY_MISSING",
  "GPU_UNSUPPORTED",
] as const;

/**
 * Host-wide blocker explaining why no local model can be downloaded on this
 * Computer right now (outdated NVIDIA driver, missing runtime library, or
 * unsupported GPU). Null once any model is downloadable or active.
 */
export function hostBlocker(view: LocalModelsView): HostBlockerReason | null {
  const models = (Array.isArray(view?.models) ? view.models : []).filter(
    modelRecord,
  );
  if (!view.available || !models.length) return null;
  const hasDownloadableOrActive = models.some(({ model }) => {
    const status = modelStatus(model);
    return (
      status === "available" ||
      status === "loaded" ||
      status === "loading" ||
      status === "downloading"
    );
  });
  if (hasDownloadableOrActive) return null;
  for (const code of hostBlockerPriority) {
    const match = models.find(
      ({ model }) => model.availability?.reason?.code === code,
    )?.model.availability?.reason;
    if (match && match.code === code) {
      return match as HostBlockerReason;
    }
  }
  return null;
}

export interface LocalModelRefusalDetails {
  canForce?: boolean;
  detail?: string;
  freeBytes?: number;
  needBytes?: number;
  pool?: string;
  shortfallBytes?: number;
}

/** Extracts structured refusal fields from TeamHub error details. */
export function parseLocalModelRefusalDetails(
  details: readonly { field: string; reason: string }[] | undefined,
): LocalModelRefusalDetails | undefined {
  if (!details?.length) return undefined;
  const parsed: LocalModelRefusalDetails = {};
  let hasAny = false;
  for (const entry of details) {
    if (entry.field === "pool" && entry.reason.trim()) {
      parsed.pool = entry.reason.trim();
      hasAny = true;
    } else if (entry.field === "detail" && entry.reason.trim()) {
      parsed.detail = entry.reason.trim();
      hasAny = true;
    } else if (
      entry.field === "need_bytes" ||
      entry.field === "free_bytes" ||
      entry.field === "shortfall_bytes"
    ) {
      const value = Number(entry.reason);
      if (Number.isSafeInteger(value) && value >= 0) {
        if (entry.field === "need_bytes") parsed.needBytes = value;
        else if (entry.field === "free_bytes") parsed.freeBytes = value;
        else parsed.shortfallBytes = value;
        hasAny = true;
      }
    } else if (entry.field === "can_force") {
      if (entry.reason === "true") {
        parsed.canForce = true;
        hasAny = true;
      } else if (entry.reason === "false") {
        parsed.canForce = false;
        hasAny = true;
      }
    }
  }
  return hasAny ? parsed : undefined;
}

/** Additional free memory required to load a model, from structured error or refusal fields. */
export function loadNoRoomShortfallBytes(input?: {
  freeBytes?: number;
  needBytes?: number;
  shortfallBytes?: number;
}): number | undefined {
  if (!input) return undefined;
  if (input.shortfallBytes !== undefined && input.shortfallBytes > 0) {
    return input.shortfallBytes;
  }
  if (
    input.needBytes !== undefined &&
    input.freeBytes !== undefined &&
    input.needBytes > input.freeBytes
  ) {
    return input.needBytes - input.freeBytes;
  }
  return undefined;
}

/** Minimum memory needed for the elastic posture ladder to load a model. */
export function requiredLoadBytes(
  model: Pick<LocalModel, "memory_bytes" | "minimum_memory_bytes">,
): number {
  if (
    model.minimum_memory_bytes !== undefined &&
    model.minimum_memory_bytes > 0
  ) {
    return model.minimum_memory_bytes;
  }
  return model.memory_bytes;
}

export interface LoadCheck {
  canForce?: boolean;
  pool: LocalModelPool;
  needBytes: number;
  freeBytes: number;
  /** Loaded models in the same pool, the ones the user could unload. */
  loaded: ModelEntry[];
  /**
   * What else holds the pool that Make room cannot unload: components and
   * models in another state, by holder.
   */
  kept: LocalModelPool["holders"];
  shortfallBytes?: number;
}

/**
 * Why a model cannot load now, or `null` when its pool reports room for at
 * least its lowest elastic posture rung (`minimum_memory_bytes ?? memory_bytes`).
 */
export function loadCheck(
  view: LocalModelsView,
  model: LocalModel,
): LoadCheck | null {
  const pool = poolOf(view, model.pool);
  const needBytes = requiredLoadBytes(model);
  if (!pool || poolFreeBytes(pool) >= needBytes) return null;
  const loaded = modelEntries(view).filter(
    (entry) =>
      entry.status === "loaded" &&
      entry.model.pool === pool.id &&
      entry.model.id !== model.id,
  );
  return {
    ...(model.error?.can_force !== undefined
      ? { canForce: model.error.can_force }
      : {}),
    freeBytes: poolFreeBytes(pool),
    kept: objectItems(pool.holders).filter(
      (holder) => !loaded.some((entry) => entry.model.id === holder.id),
    ),
    loaded,
    needBytes,
    pool,
    ...(model.error?.shortfall_bytes !== undefined
      ? { shortfallBytes: model.error.shortfall_bytes }
      : {}),
  };
}

/** Memory freed by unloading these models. */
export function freedBytes(entries: ModelEntry[]) {
  return entries.reduce((sum, entry) => sum + entry.model.memory_bytes, 0);
}

/**
 * The models Make room preselects: the fewest that free enough memory, and
 * among those the fewest an Agent uses. Empty when unloading all of them is
 * still not enough.
 */
export function makeRoomSelection(check: LoadCheck): string[] {
  const loaded = Array.isArray(check.loaded) ? check.loaded : [];
  const deficit = check.needBytes - check.freeBytes;
  const largestFirst = (a: ModelEntry, b: ModelEntry) =>
    b.model.memory_bytes - a.model.memory_bytes;
  const usedByLength = (entry: ModelEntry) =>
    Array.isArray(entry.used_by) ? entry.used_by.length : 0;
  const unused = loaded
    .filter((entry) => usedByLength(entry) === 0)
    .sort(largestFirst);
  const used = loaded
    .filter((entry) => usedByLength(entry) > 0)
    .sort(largestFirst);
  // For a count and a number of used models, the largest of each group free
  // the most, so checking those picks is exhaustive.
  for (let count = 1; count <= loaded.length; count += 1) {
    for (let usedCount = 0; usedCount <= count; usedCount += 1) {
      const pick = [
        ...unused.slice(0, count - usedCount),
        ...used.slice(0, usedCount),
      ];
      if (pick.length === count && freedBytes(pick) >= deficit)
        return pick.map((entry) => entry.model.id);
    }
  }
  return [];
}

/** Whether unloading the selected models makes room. */
export function makesRoom(check: LoadCheck, selectedIds: ReadonlySet<string>) {
  const freed = freedBytes(
    check.loaded.filter((entry) => selectedIds.has(entry.model.id)),
  );
  return check.freeBytes + freed >= check.needBytes;
}

/** Whole-percent download progress. */
export interface DownloadProgressInfo {
  readonly bytes_per_second?: number;
  readonly done_bytes: number;
  readonly source?: string;
  readonly step?: string;
  readonly total_bytes: number;
}

export function downloadProgressPercent(
  download:
    | Pick<DownloadProgressInfo, "done_bytes" | "step" | "total_bytes">
    | undefined,
): number {
  if (!download) return 0;
  if (download.step === "verify" && !download.total_bytes) return 100;
  if (!download.total_bytes) return 0;
  return Math.min(
    100,
    Math.max(0, Math.floor((download.done_bytes / download.total_bytes) * 100)),
  );
}

export function downloadPercent(model: LocalModel) {
  return downloadProgressPercent(model.download);
}

/** Context length in thousands of tokens, or undefined below 1K, so every context label rounds alike. */
export function contextThousands(tokens: number) {
  return tokens < 1024 ? undefined : Math.round(tokens / 1024);
}

/** Context length in thousands of tokens, as model cards write it: 128K. */
export function contextLabel(tokens: number, t: Translate) {
  const thousands = contextThousands(tokens);
  return thousands === undefined
    ? t(m.contextTokens, { tokens })
    : t(m.contextKiloTokens, { thousands });
}

/** Compact slot and context summary for an elastic posture: "1 slot · 32K". */
export function postureSummary(
  posture: NonNullable<LocalModel["effective_posture"]>,
  t: Translate,
) {
  const thousands = contextThousands(posture.context_tokens);
  return t(m.postureSummary, {
    context:
      thousands === undefined
        ? String(posture.context_tokens)
        : t(m.postureContext, { thousands }),
    slots: t(m.postureSlotCount, { count: posture.slots }),
  });
}

/** Names in one line, separated the way the language lists them. */
export function joinList(items: readonly string[], t: Translate) {
  return items.join(t(m.listSeparator));
}

/** Compact Agent count chip for a model on the Computer, or undefined when unused. */
export function usedByBadge(
  entry: Pick<ModelEntry, "model" | "status" | "used_by">,
  t: Translate,
  names?: readonly string[],
): string | undefined {
  const count = names
    ? names.length
    : Array.isArray(entry.used_by)
      ? entry.used_by.length
      : 0;
  if (!isModelOnComputer(entry.model, entry.status) || !count) {
    return undefined;
  }
  return t(m.agentCount, { count });
}

/** Time left as the Models page words it: "45s left", "5m left", "1h 5m left". */
export function formatRemainingTime(seconds: number, t: Translate) {
  if (seconds < 60) return t(m.secondsLeft, { seconds });
  const totalMinutes = Math.ceil(seconds / 60);
  if (totalMinutes < 60) return t(m.minutesLeft, { minutes: totalMinutes });
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  return minutes > 0
    ? t(m.hoursMinutesLeft, { hours, minutes })
    : t(m.hoursLeft, { hours });
}

/** Returns `url` only when it parses as an `https:` URL. */
export function safeModelSourceUrl(url: string | undefined) {
  if (!url) return undefined;
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" ? parsed.href : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Candidate local models on disk ordered loaded-first, then host pick
 * (`best_for_host` / `recommended`), then `suitability_rank`, then accelerated
 * engine (`PolyStrata` / `Strata`), falling back to largest memory footprint
 * only for legacy snapshots without structured ranks.
 */
export function localSwitchTargets(view: LocalModelsView): LocalModel[] {
  if (!Array.isArray(view?.models)) return [];
  return view.models
    .map((item) => item?.model)
    .filter(
      (model): model is LocalModel =>
        Boolean(model) && (model.state === "loaded" || model.state === "idle"),
    )
    .sort((left, right) => {
      if (left.state !== right.state) {
        return left.state === "loaded" ? -1 : 1;
      }
      const leftFits = left.fit !== "none";
      const rightFits = right.fit !== "none";
      if (leftFits !== rightFits) {
        return leftFits ? -1 : 1;
      }
      const leftPick = Boolean(left.best_for_host || left.recommended);
      const rightPick = Boolean(right.best_for_host || right.recommended);
      if (leftPick !== rightPick) {
        return leftPick ? -1 : 1;
      }
      const rankDiff = compareSuitabilityRank(left, right);
      if (rankDiff !== 0) return rankDiff;
      const leftAccel = isAcceleratedEngine(left);
      const rightAccel = isAcceleratedEngine(right);
      if (leftAccel !== rightAccel) {
        return leftAccel ? -1 : 1;
      }
      return right.memory_bytes - left.memory_bytes;
    });
}

/**
 * The model a switch to Local model runs by default: a loaded one, else one
 * on disk. None when the Computer has no model downloaded yet.
 */
export function localSwitchTarget(view: LocalModelsView) {
  return localSwitchTargets(view)[0];
}

const LOW_DISK_THRESHOLD_BYTES = 10 * 1024 ** 3;

export interface DiskStorageSummary {
  diskFreeBytes?: number;
  downloadedBytes: number;
  downloadedCount: number;
  reclaimable: ModelEntry[];
  reclaimableBytes: number;
  lowDisk: boolean;
}

/**
 * Summarizes disk space and reclaimable downloaded models (unused idle models
 * and failed loads that still hold files on disk).
 */
export function diskStorageSummary(
  view: LocalModelsView,
  entries: readonly ModelEntry[] = view.available ? modelEntries(view) : [],
  isUnused: (entry: ModelEntry) => boolean = (entry) =>
    !Array.isArray(entry.used_by) || entry.used_by.length === 0,
): DiskStorageSummary {
  const diskFreeBytes = view.computer?.host?.disk_free_bytes;
  const onDisk = entries.filter(
    (entry) =>
      entry.status === "loaded" ||
      entry.status === "loading" ||
      entry.status === "idle" ||
      (entry.status === "failed" && !downloadStopped(entry.model)),
  );
  const downloadedBytes = onDisk.reduce(
    (sum, entry) => sum + entry.model.download_bytes,
    0,
  );
  const reclaimable = onDisk
    .filter(
      (entry) =>
        (entry.status === "idle" && isUnused(entry)) ||
        (entry.status === "failed" && !downloadStopped(entry.model)),
    )
    .sort((a, b) => b.model.download_bytes - a.model.download_bytes);
  const reclaimableBytes = reclaimable.reduce(
    (sum, entry) => sum + entry.model.download_bytes,
    0,
  );
  // An unavailable catalog model can exceed an otherwise healthy disk.
  const lowDisk =
    entries.some((entry) => entry.model.error?.code === "DISK_INSUFFICIENT") ||
    (diskFreeBytes !== undefined && diskFreeBytes < LOW_DISK_THRESHOLD_BYTES);

  return {
    diskFreeBytes,
    downloadedBytes,
    downloadedCount: onDisk.length,
    lowDisk,
    reclaimable,
    reclaimableBytes,
  };
}

/** Parses display parameter counts like "30B", "3.4B", or "600M" into billions. */
export function parseParameterBillions(
  raw: string | undefined,
): number | undefined {
  if (!raw) return undefined;
  const match = /^\s*([0-9]+(?:\.[0-9]+)?)\s*([bmBM])\s*$/u.exec(raw);
  if (!match) return undefined;
  const value = Number.parseFloat(match[1]!);
  if (!Number.isFinite(value) || value <= 0) return undefined;
  return match[2]!.toLowerCase() === "m" ? value / 1000 : value;
}

/** Formats download transfer throughput as MB/s or KB/s, or undefined when inactive. */
export function formatDownloadTransferSpeed(
  bytesPerSecond: number | undefined,
  t: Translate,
): string | undefined {
  if (
    !bytesPerSecond ||
    !Number.isFinite(bytesPerSecond) ||
    bytesPerSecond <= 0
  ) {
    return undefined;
  }
  const mbPerSec = bytesPerSecond / (1024 * 1024);
  if (mbPerSec >= 1) {
    return t(m.downloadSpeedMb, { speed: mbPerSec.toFixed(1) });
  }
  const kbPerSec = Math.max(1, Math.round(bytesPerSecond / 1024));
  return t(m.downloadSpeedKb, { speed: kbPerSec });
}

/** Computes remaining download seconds from live progress bytes and speed. */
export function computeDownloadEtaSeconds(
  download:
    | Pick<
        DownloadProgressInfo,
        "bytes_per_second" | "done_bytes" | "step" | "total_bytes"
      >
    | undefined,
): number | undefined {
  if (!download || download.step === "verify") return undefined;
  const speed = download.bytes_per_second;
  if (!speed || !Number.isFinite(speed) || speed <= 0) return undefined;
  const remaining = download.total_bytes - download.done_bytes;
  if (!Number.isFinite(remaining) || remaining <= 0) return undefined;
  return Math.max(1, Math.ceil(remaining / speed));
}

export function quantMethodLabel(
  method: LocalModel["quant_method"],
  t: Translate,
): string | undefined {
  switch (method) {
    case "gsq_rco":
      return t(m.quantMethodGsqRco);
    case "unsloth_dynamic":
      return t(m.quantMethodUnslothDynamic);
    case "qat":
      return t(m.quantMethodQat);
    case "mlx":
      return t(m.quantMethodMlx);
    case "standard":
      return t(m.quantMethodStandard);
    default:
      return undefined;
  }
}

export function quantFidelityMeta(
  fidelity: LocalModel["quant_fidelity"],
  t: Translate,
): { readonly label: string; readonly level: number } | undefined {
  switch (fidelity) {
    case "near_lossless":
      return { label: t(m.quantFidelityNearLossless), level: 5 };
    case "high_fidelity_compact":
      return { label: t(m.quantFidelityHighFidelityCompact), level: 4 };
    case "balanced":
      return { label: t(m.quantFidelityBalanced), level: 3 };
    case "compact":
      return { label: t(m.quantFidelityCompact), level: 2 };
    case "ultra_compact":
      return { label: t(m.quantFidelityUltraCompact), level: 1 };
    default:
      return undefined;
  }
}

export function offloadModeLabel(
  mode: LocalModel["offload_mode"],
  t: Translate,
): string | undefined {
  switch (mode) {
    case "gpu_resident":
      return t(m.offloadGpuResident);
    case "hybrid_gpu_ram":
      return t(m.offloadHybridGpuRam);
    case "unified":
      return t(m.offloadUnified);
    case "cpu":
      return t(m.offloadCpu);
    default:
      return undefined;
  }
}

export function recommendationReasonLabel(
  reason: NonNullable<LocalModel["recommendation_reasons"]>[number],
  t: Translate,
): string | undefined {
  switch (reason) {
    case "polystrata_engine":
      return t(m.recReasonPolystrataEngine);
    case "high_fidelity_compact_quant":
      return t(m.recReasonHighFidelityCompactQuant);
    case "near_lossless_quant":
      return t(m.recReasonNearLosslessQuant);
    case "hybrid_gpu_ram_offload":
      return t(m.recReasonHybridGpuRamOffload);
    case "fits_low_vram":
      return t(m.recReasonFitsLowVram);
    case "smaller_footprint":
      return t(m.recReasonSmallerFootprint);
    case "long_context":
      return t(m.recReasonLongContext);
    case "best_quality_for_hardware":
      return t(m.recReasonBestQualityForHardware);
    case "prefix_cache":
      return t(m.recReasonPrefixCache);
    default:
      return undefined;
  }
}

export function degradationReasonLabel(
  reason: LocalModel["degradation_reason"],
  t: Translate,
): string | undefined {
  switch (reason) {
    case "reduced_slots":
      return t(m.degradationReducedSlots);
    case "reduced_context":
      return t(m.degradationReducedContext);
    case "above_soft_budget":
      return t(m.degradationAboveSoftBudget);
    case "oom_retry":
      return t(m.degradationOomRetry);
    case "forced_overcommit":
      return t(m.degradationForcedOvercommit);
    default:
      return undefined;
  }
}

/** Full posture string including optional KV-cache quantization: "2 slots · 32K · KV q8_0". */
export function formatPostureFull(
  posture: NonNullable<LocalModel["effective_posture"]>,
  t: Translate,
): string {
  const base = postureSummary(posture, t);
  if (!posture.kv_cache_quant) return base;
  return `${base} · ${t(m.postureKvQuant, { quant: posture.kv_cache_quant })}`;
}

/** Compact delta tags derived from `model.baseline_comparison`. */
export function baselineDeltaChips(
  comparison: LocalModel["baseline_comparison"],
  t: Translate,
): readonly string[] {
  if (!comparison) return [];
  const chips: string[] = [];
  if (comparison.memory_saved_bytes > 0) {
    chips.push(
      t(m.variantsBaselineRamSaved, {
        quant: comparison.reference_quant,
        size: formatGigabytes(comparison.memory_saved_bytes, t),
      }),
    );
  }
  if (comparison.download_saved_bytes > 0) {
    chips.push(
      t(m.variantsBaselineDiskSaved, {
        size: formatGigabytes(comparison.download_saved_bytes, t),
      }),
    );
  }
  if (comparison.context_delta_tokens !== 0) {
    const absK = Math.round(Math.abs(comparison.context_delta_tokens) / 1024);
    if (absK > 0) {
      chips.push(
        t(
          comparison.context_delta_tokens > 0
            ? m.variantsBaselineContextDelta
            : m.variantsBaselineContextDeltaMinus,
          { thousands: absK },
        ),
      );
    }
  }
  return chips;
}
