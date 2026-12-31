import type { components } from "@linger/wire-contracts/teamhub-public/types";

type Schemas = components["schemas"];
type HubSearchFitGrade = Schemas["HubSearchFitGrade"];
type HubSearchMemoryBudget = Schemas["HubSearchMemoryBudget"];
type HubSearchResult = Schemas["HubSearchResult"];
type HubSearchWarning = Schemas["HubSearchWarning"];
type LocalModelsHubSearchResponse = Schemas["LocalModelsHubSearchResponse"];
type HubSearchModality = NonNullable<LocalModelsHubSearchResponse["modality"]>;
type LocalCustomModelCategory = Schemas["LocalCustomModelCategory"];
type LocalCustomModelView = Schemas["LocalCustomModelView"];

export interface NormalizedHubSearchResult extends HubSearchResult {
  readonly description?: string | null;
  readonly files?: string[];
  readonly quantizations?: string[];
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function asTrimmedString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function asNonNegativeFiniteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : undefined;
}

function asPositiveFiniteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? value
    : undefined;
}

export function normalizeStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const result: string[] = [];
  for (const entry of value) {
    const trimmed = asTrimmedString(entry);
    if (trimmed !== undefined) {
      result.push(trimmed);
    }
  }
  return result;
}

function isHubSearchFitGrade(value: unknown): value is HubSearchFitGrade {
  return (
    value === "fits_comfortably" ||
    value === "tight_fit" ||
    value === "exceeds_budget" ||
    value === "unknown"
  );
}

function normalizeHubKind(value: unknown): HubSearchResult["hub"] {
  if (
    typeof value === "string" &&
    value.trim().toLowerCase() === "modelscope"
  ) {
    return "modelscope";
  }
  return "huggingface";
}

function normalizeResponseHub(
  value: unknown,
): LocalModelsHubSearchResponse["hub"] {
  if (typeof value === "string") {
    const lowered = value.trim().toLowerCase();
    if (lowered === "huggingface" || lowered === "modelscope") {
      return lowered;
    }
  }
  return "all";
}

function normalizeResponseFormat(
  value: unknown,
): LocalModelsHubSearchResponse["format"] {
  switch (value) {
    case "auto":
    case "compatible":
    case "gguf":
    case "mlx":
    case "omlx":
    case "onnx":
    case "sherpa-onnx":
    case "all":
      return value;
    default:
      return "auto";
  }
}

function normalizeResponseModality(
  value: unknown,
): HubSearchModality | undefined {
  switch (value) {
    case "all":
    case "llm":
    case "vlm":
    case "embedding":
    case "reranker":
    case "asr":
    case "tts":
    case "ocr":
    case "image":
    case "video":
      return value;
    default:
      return undefined;
  }
}

export function safeExternalUrl(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === "https:" || parsed.protocol === "http:") {
      return parsed.toString();
    }
    return null;
  } catch {
    return null;
  }
}

export function normalizeHubSearchResult(
  raw: unknown,
): NormalizedHubSearchResult | null {
  if (!isPlainObject(raw)) return null;
  const repoId = asTrimmedString(raw.repo_id);
  if (!repoId) return null;

  const hub = normalizeHubKind(raw.hub);
  const title = asTrimmedString(raw.title) ?? asTrimmedString(raw.name) ?? "";
  const owner =
    asTrimmedString(raw.owner) ??
    asTrimmedString(raw.author) ??
    (repoId.includes("/") ? (repoId.split("/")[0] ?? "") : "");
  const format = asTrimmedString(raw.format) ?? "";
  const url = asTrimmedString(raw.url) ?? "";
  const quantizations = normalizeStringArray(raw.quantizations);
  const quantization =
    asTrimmedString(raw.quantization) ?? quantizations[0] ?? null;
  const tags = normalizeStringArray(raw.tags);
  const files = normalizeStringArray(raw.files);
  const compatibleEngines = normalizeStringArray(raw.compatible_engines);
  const estimatedMemoryBytes =
    asPositiveFiniteNumber(raw.estimated_memory_bytes) ?? null;
  const estimatedDiskBytes =
    asPositiveFiniteNumber(raw.estimated_disk_bytes) ??
    asPositiveFiniteNumber(raw.size_bytes) ??
    null;
  const downloads = asNonNegativeFiniteNumber(raw.downloads) ?? 0;
  const likes = asNonNegativeFiniteNumber(raw.likes) ?? 0;
  const fit: HubSearchFitGrade = isHubSearchFitGrade(raw.fit)
    ? raw.fit
    : "unknown";
  const compatible =
    typeof raw.compatible === "boolean" ? raw.compatible : true;
  const gated = typeof raw.gated === "boolean" ? raw.gated : false;
  const modality = asTrimmedString(raw.modality) ?? null;
  const family = asTrimmedString(raw.family) ?? null;
  const preferredEngine = asTrimmedString(raw.preferred_engine) ?? null;
  const suggestedEngine = asTrimmedString(raw.suggested_engine) ?? null;
  const updatedAt = asTrimmedString(raw.updated_at) ?? null;
  const license = asTrimmedString(raw.license) ?? null;
  const incompatibilityCode = asTrimmedString(raw.incompatibility_code) ?? null;
  const description = asTrimmedString(raw.description) ?? null;

  return {
    hub,
    repo_id: repoId,
    url,
    title,
    owner,
    format,
    modality,
    family,
    compatible,
    ...(compatibleEngines.length > 0
      ? { compatible_engines: compatibleEngines }
      : {}),
    preferred_engine: preferredEngine,
    suggested_engine: suggestedEngine,
    quantization,
    estimated_memory_bytes: estimatedMemoryBytes,
    estimated_disk_bytes: estimatedDiskBytes,
    fit,
    gated,
    downloads,
    likes,
    updated_at: updatedAt,
    ...(tags.length > 0 ? { tags } : {}),
    ...(files.length > 0 ? { files } : {}),
    ...(quantizations.length > 0 ? { quantizations } : {}),
    ...(description !== null ? { description } : {}),
    license,
    incompatibility_code: incompatibilityCode,
  };
}

export function normalizeHubSearchResults(
  raw: unknown,
): NormalizedHubSearchResult[] {
  if (!Array.isArray(raw)) return [];
  const normalized: NormalizedHubSearchResult[] = [];
  for (const entry of raw) {
    const item = normalizeHubSearchResult(entry);
    if (item !== null) {
      normalized.push(item);
    }
  }
  return normalized;
}

export function normalizeHubSearchWarnings(raw: unknown): HubSearchWarning[] {
  if (!Array.isArray(raw)) return [];
  const warnings: HubSearchWarning[] = [];
  for (const entry of raw) {
    if (!isPlainObject(entry)) continue;
    const hub = asTrimmedString(entry.hub) ?? "unknown";
    const code = asTrimmedString(entry.code) ?? "";
    const detail = asTrimmedString(entry.detail) ?? "";
    if (!code && !detail) continue;
    warnings.push({
      hub,
      code: code || "WARNING",
      detail,
    });
  }
  return warnings;
}

export function normalizeHubSearchBudget(
  raw: unknown,
): HubSearchMemoryBudget | undefined {
  if (!isPlainObject(raw)) return undefined;
  const totalBytes = asPositiveFiniteNumber(raw.total_bytes);
  const safeBudgetBytes = asNonNegativeFiniteNumber(raw.safe_budget_bytes);
  const comfortableBytes = asNonNegativeFiniteNumber(raw.comfortable_bytes);
  const systemReserveBytes = asNonNegativeFiniteNumber(
    raw.system_reserve_bytes,
  );
  if (
    totalBytes === undefined ||
    safeBudgetBytes === undefined ||
    comfortableBytes === undefined ||
    systemReserveBytes === undefined
  ) {
    return undefined;
  }
  const metalWorkingSetBytes = asNonNegativeFiniteNumber(
    raw.metal_working_set_bytes,
  );
  return {
    total_bytes: totalBytes,
    safe_budget_bytes: safeBudgetBytes,
    comfortable_bytes: comfortableBytes,
    system_reserve_bytes: systemReserveBytes,
    constrained_24gb: raw.constrained_24gb === true,
    ...(metalWorkingSetBytes !== undefined
      ? { metal_working_set_bytes: metalWorkingSetBytes }
      : {}),
  };
}

export function normalizeHubSearchResponse(
  raw: unknown,
  fallbackComputerId = "",
): LocalModelsHubSearchResponse {
  if (!isPlainObject(raw)) {
    return {
      computer_id: fallbackComputerId,
      online: false,
      supported: false,
      query: "",
      hub: "all",
      format: "auto",
      platform: "",
      arch: "",
      supported_formats: [],
      results: [],
      warnings: [],
    };
  }
  const budget = normalizeHubSearchBudget(raw.memory_budget);
  const supportedFormats = normalizeStringArray(raw.supported_formats);
  const platform = asTrimmedString(raw.platform) ?? "";
  const arch = asTrimmedString(raw.arch) ?? "";
  const modality = normalizeResponseModality(raw.modality);
  return {
    computer_id: asTrimmedString(raw.computer_id) ?? fallbackComputerId,
    online: raw.online !== false,
    supported: raw.supported !== false,
    query: typeof raw.query === "string" ? raw.query : "",
    hub: normalizeResponseHub(raw.hub),
    format: normalizeResponseFormat(raw.format),
    ...(modality !== undefined ? { modality } : {}),
    platform,
    arch,
    supported_formats: supportedFormats,
    ...(budget !== undefined ? { memory_budget: budget } : {}),
    results: normalizeHubSearchResults(raw.results),
    warnings: normalizeHubSearchWarnings(raw.warnings),
  };
}

export function buildHubSearchResultKeys(
  items: readonly Pick<HubSearchResult, "hub" | "repo_id">[],
): string[] {
  const counts = new Map<string, number>();
  return items.map((item) => {
    const base = `${item.hub}:${item.repo_id}`;
    const seen = counts.get(base) ?? 0;
    counts.set(base, seen + 1);
    return seen === 0 ? base : `${base}#${seen}`;
  });
}

export function isCustomModelObject(
  value: unknown,
): value is LocalCustomModelView {
  return isPlainObject(value);
}

export function matchCustomEntryForHubItem(
  models: readonly LocalCustomModelView[],
  item: Pick<HubSearchResult, "hub" | "repo_id">,
): LocalCustomModelView | undefined {
  const targetRepo = item.repo_id.trim().toLowerCase();
  if (!targetRepo) return undefined;
  return models.find((entry) => {
    if (!isCustomModelObject(entry) || entry.origin !== "remote") return false;
    const entryRepo =
      typeof entry.repo_id === "string"
        ? entry.repo_id.trim().toLowerCase()
        : "";
    if (entryRepo !== targetRepo) return false;
    if (entry.source && entry.source !== "auto" && entry.source !== item.hub) {
      return false;
    }
    return true;
  });
}

export function mapHubModalityToCategory(
  modality: string | null | undefined,
  activePill: HubSearchModality,
): LocalCustomModelCategory {
  const lowered = (modality ?? "").trim().toLowerCase();
  switch (lowered) {
    case "llm":
    case "vlm":
    case "embedding":
    case "reranker":
    case "asr":
    case "tts":
    case "ocr":
    case "image":
    case "video":
      return lowered;
    default:
      return activePill === "all" ? "other" : activePill;
  }
}

export function formatCompactCount(count: number, language: string): string {
  if (!Number.isFinite(count) || count < 0) return "0";
  try {
    return new Intl.NumberFormat(language === "zh-CN" ? "zh-CN" : "en-US", {
      notation: "compact",
      maximumFractionDigits: 1,
    }).format(count);
  } catch {
    return String(count);
  }
}

export function fitBadgeClass(
  fit: HubSearchFitGrade | null | undefined,
): string {
  switch (fit) {
    case "fits_comfortably":
      return "town-badge town-badge-success";
    case "tight_fit":
      return "town-badge town-badge-warning";
    case "exceeds_budget":
      return "town-badge town-badge-danger";
    default:
      return "town-badge town-badge-neutral";
  }
}
