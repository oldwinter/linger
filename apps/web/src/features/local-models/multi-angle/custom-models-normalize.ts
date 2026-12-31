import type { components } from "@linger/wire-contracts/teamhub-public/types";

type Schemas = components["schemas"];
type HubSearchFitGrade = Schemas["HubSearchFitGrade"];
type LocalCustomModelCategory = Schemas["LocalCustomModelCategory"];
type LocalCustomModelInstallResponse =
  Schemas["LocalCustomModelInstallResponse"];
type LocalCustomModelListResponse = Schemas["LocalCustomModelListResponse"];
type LocalCustomModelOrigin = Schemas["LocalCustomModelOrigin"];
type LocalCustomModelProbeResponse = Schemas["LocalCustomModelProbeResponse"];
type LocalCustomModelRemoveResponse = Schemas["LocalCustomModelRemoveResponse"];
type LocalCustomModelView = Schemas["LocalCustomModelView"];
type LocalMultimodalError = Schemas["LocalMultimodalError"];
type LocalMultimodalJobStatus = Schemas["LocalMultimodalJobStatus"];

const VALID_CATEGORIES = new Set<LocalCustomModelCategory>([
  "llm",
  "vlm",
  "embedding",
  "reranker",
  "asr",
  "tts",
  "ocr",
  "image",
  "video",
  "other",
]);

const VALID_STATES = new Set<LocalCustomModelView["state"]>([
  "absent",
  "downloading",
  "installed",
  "removing",
  "failed",
  "missing",
]);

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

function normalizeStringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const items: string[] = [];
  for (const entry of value) {
    const trimmed = asTrimmedString(entry);
    if (trimmed !== undefined) {
      items.push(trimmed);
    }
  }
  return items;
}

export function normalizeCustomModelCategory(
  value: unknown,
): LocalCustomModelCategory {
  if (typeof value === "string") {
    const normalized = value.trim().toLowerCase() as LocalCustomModelCategory;
    if (VALID_CATEGORIES.has(normalized)) {
      return normalized;
    }
  }
  return "other";
}

function normalizeCustomModelOrigin(value: unknown): LocalCustomModelOrigin {
  return value === "local_import" ? "local_import" : "remote";
}

function normalizeCustomModelState(
  value: unknown,
  installed: boolean,
): LocalCustomModelView["state"] {
  if (typeof value === "string") {
    const normalized = value
      .trim()
      .toLowerCase() as LocalCustomModelView["state"];
    if (VALID_STATES.has(normalized)) {
      return normalized;
    }
  }
  return installed ? "installed" : "absent";
}

function isHubSearchFitGrade(value: unknown): value is HubSearchFitGrade {
  return (
    value === "fits_comfortably" ||
    value === "tight_fit" ||
    value === "exceeds_budget" ||
    value === "unknown"
  );
}

function normalizeCustomJob(
  rawJob: unknown,
  rawProgress?: unknown,
): LocalMultimodalJobStatus | undefined {
  const progressPct = asNonNegativeFiniteNumber(rawProgress);
  if (!isPlainObject(rawJob)) {
    if (progressPct === undefined) return undefined;
    const clamped = Math.min(100, progressPct);
    return {
      action: "download",
      done_bytes: clamped,
      id: "",
      phase: "downloading",
      status: "running",
      total_bytes: 100,
    };
  }
  const status =
    rawJob.status === "running" ||
    rawJob.status === "completed" ||
    rawJob.status === "failed"
      ? rawJob.status
      : undefined;
  const id = asTrimmedString(rawJob.id) ?? "";
  const action = asTrimmedString(rawJob.action) ?? "";
  const phase = asTrimmedString(rawJob.phase) ?? "";
  const message = asTrimmedString(rawJob.message);
  let doneBytes = asNonNegativeFiniteNumber(rawJob.done_bytes);
  let totalBytes = asNonNegativeFiniteNumber(rawJob.total_bytes);
  if (
    doneBytes === undefined &&
    totalBytes === undefined &&
    progressPct !== undefined
  ) {
    doneBytes = Math.min(100, progressPct);
    totalBytes = 100;
  }
  const bytesPerSecond = asNonNegativeFiniteNumber(rawJob.bytes_per_second);
  const source = asTrimmedString(rawJob.source);
  const startedAt = asTrimmedString(rawJob.started_at);
  if (
    !status &&
    !id &&
    !action &&
    !phase &&
    message === undefined &&
    doneBytes === undefined &&
    totalBytes === undefined &&
    bytesPerSecond === undefined &&
    source === undefined &&
    startedAt === undefined
  ) {
    return undefined;
  }
  return {
    action,
    id,
    phase,
    status: status ?? "running",
    ...(message !== undefined ? { message } : {}),
    ...(doneBytes !== undefined ? { done_bytes: doneBytes } : {}),
    ...(totalBytes !== undefined ? { total_bytes: totalBytes } : {}),
    ...(bytesPerSecond !== undefined
      ? { bytes_per_second: bytesPerSecond }
      : {}),
    ...(source !== undefined ? { source } : {}),
    ...(startedAt !== undefined ? { started_at: startedAt } : {}),
  };
}

function normalizeCustomError(raw: unknown): LocalMultimodalError | undefined {
  if (typeof raw === "string") {
    const message = raw.trim();
    return message ? { code: "", message } : undefined;
  }
  if (!isPlainObject(raw)) return undefined;
  const code = asTrimmedString(raw.code) ?? "";
  const message = asTrimmedString(raw.message) ?? "";
  if (!code && !message) return undefined;
  return { code, message };
}

export function normalizeCustomModelEntry(
  raw: unknown,
  fallbackIndex = 0,
): LocalCustomModelView | null {
  if (!isPlainObject(raw)) return null;

  const explicitId = asTrimmedString(raw.id);
  const repoId = asTrimmedString(raw.repo_id);
  const localPath = asTrimmedString(raw.local_path);
  const rawName = asTrimmedString(raw.name);
  const fallbackBasis = rawName ?? repoId ?? localPath;
  const id =
    explicitId ??
    (fallbackBasis
      ? `custom-fallback:${fallbackBasis}`
      : `custom-anon-${fallbackIndex}`);
  const name = rawName ?? repoId ?? localPath ?? id;
  const origin = normalizeCustomModelOrigin(raw.origin);
  const category = normalizeCustomModelCategory(raw.category);
  const format = asTrimmedString(raw.format) ?? "";
  const engine = asTrimmedString(raw.engine) ?? "";
  const source = asTrimmedString(raw.source);
  const fallbackSizeBytes = asNonNegativeFiniteNumber(raw.size_bytes);
  const diskBytes =
    asNonNegativeFiniteNumber(raw.disk_bytes) ?? fallbackSizeBytes ?? 0;
  const estimatedDiskBytes =
    asNonNegativeFiniteNumber(raw.estimated_disk_bytes) ??
    fallbackSizeBytes ??
    diskBytes;
  const estimatedPeakBytes = asNonNegativeFiniteNumber(
    raw.estimated_peak_bytes,
  );
  const fileCount = asNonNegativeFiniteNumber(raw.file_count);
  const installedFlag = raw.installed === true;
  const state = normalizeCustomModelState(raw.state, installedFlag);
  const installed =
    typeof raw.installed === "boolean" ? raw.installed : state === "installed";
  const job = normalizeCustomJob(raw.job, raw.progress);
  const error = normalizeCustomError(raw.error);
  const busy =
    state === "downloading" ||
    state === "removing" ||
    job?.status === "running";
  const canRemove =
    explicitId !== undefined &&
    !busy &&
    state !== "absent" &&
    raw.can_remove === true;
  const createdAt = asTrimmedString(raw.created_at);

  return {
    can_remove: canRemove,
    category,
    disk_bytes: diskBytes,
    engine,
    estimated_disk_bytes: estimatedDiskBytes,
    format,
    id,
    installed,
    name,
    origin,
    state,
    ...(source !== undefined ? { source } : {}),
    ...(repoId !== undefined ? { repo_id: repoId } : {}),
    ...(localPath !== undefined ? { local_path: localPath } : {}),
    ...(estimatedPeakBytes !== undefined
      ? { estimated_peak_bytes: estimatedPeakBytes }
      : {}),
    ...(fileCount !== undefined ? { file_count: fileCount } : {}),
    ...(typeof raw.deletes_files_on_remove === "boolean"
      ? { deletes_files_on_remove: raw.deletes_files_on_remove }
      : {}),
    ...(createdAt !== undefined ? { created_at: createdAt } : {}),
    ...(job !== undefined ? { job } : {}),
    ...(error !== undefined ? { error } : {}),
  };
}

export function normalizeCustomModelList(raw: unknown): LocalCustomModelView[] {
  if (!Array.isArray(raw)) return [];
  const normalized: LocalCustomModelView[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const entry = normalizeCustomModelEntry(raw[i], i);
    if (entry !== null) {
      normalized.push(entry);
    }
  }
  return normalized;
}

export function buildCustomModelRowKeys(
  models: readonly Pick<LocalCustomModelView, "id" | "origin">[],
): string[] {
  const counts = new Map<string, number>();
  return models.map((model, index) => {
    const base = model.id ? `${model.origin}:${model.id}` : `anon:${index}`;
    const seen = counts.get(base) ?? 0;
    counts.set(base, seen + 1);
    return seen === 0 ? base : `${base}#${seen}`;
  });
}

export function normalizeCustomModelListResponse(
  raw: unknown,
  fallbackComputerId = "",
): LocalCustomModelListResponse {
  if (!isPlainObject(raw)) {
    return {
      computer_id: fallbackComputerId,
      models: [],
      online: false,
    };
  }
  return {
    computer_id: asTrimmedString(raw.computer_id) ?? fallbackComputerId,
    models: normalizeCustomModelList(raw.models),
    online: raw.online !== false,
  };
}

export function normalizeCustomModelProbeResponse(
  raw: unknown,
  fallbackComputerId = "",
  fallbackRepoId = "",
): LocalCustomModelProbeResponse {
  if (!isPlainObject(raw)) {
    return {
      computer_id: fallbackComputerId,
      detected_format: "",
      estimated_disk_bytes: 0,
      estimated_peak_bytes: 0,
      file_count: 0,
      fit: null,
      has_weights: false,
      repo_id: fallbackRepoId,
      source: "auto",
      suggested_category: "other",
      suggested_engine: "",
      suggested_id: "",
      suggested_name: "",
      weight_file_count: 0,
    };
  }
  const sampleFiles = normalizeStringList(raw.sample_files ?? raw.files);
  const sourceHost = asTrimmedString(raw.source_host);
  const fallbackSizeBytes = asNonNegativeFiniteNumber(raw.size_bytes);
  const estimatedDiskBytes =
    asNonNegativeFiniteNumber(raw.estimated_disk_bytes) ??
    fallbackSizeBytes ??
    0;
  const estimatedPeakBytes =
    asNonNegativeFiniteNumber(raw.estimated_peak_bytes) ?? 0;
  const fileCount =
    asNonNegativeFiniteNumber(raw.file_count) ?? sampleFiles.length;
  const weightFileCount = asNonNegativeFiniteNumber(raw.weight_file_count) ?? 0;
  const hasWeights =
    typeof raw.has_weights === "boolean"
      ? raw.has_weights
      : weightFileCount > 0;
  const hasRawCategory = asTrimmedString(raw.suggested_category) !== undefined;

  return {
    computer_id: asTrimmedString(raw.computer_id) ?? fallbackComputerId,
    detected_format: asTrimmedString(raw.detected_format) ?? "",
    estimated_disk_bytes: estimatedDiskBytes,
    estimated_peak_bytes: estimatedPeakBytes,
    file_count: fileCount,
    fit: isHubSearchFitGrade(raw.fit) ? raw.fit : null,
    has_weights: hasWeights,
    repo_id: asTrimmedString(raw.repo_id) ?? fallbackRepoId,
    source: asTrimmedString(raw.source) ?? "auto",
    ...(sourceHost !== undefined ? { source_host: sourceHost } : {}),
    ...(sampleFiles.length > 0 ? { sample_files: sampleFiles } : {}),
    suggested_category: hasRawCategory
      ? normalizeCustomModelCategory(raw.suggested_category)
      : "other",
    suggested_engine: asTrimmedString(raw.suggested_engine) ?? "",
    suggested_id: asTrimmedString(raw.suggested_id) ?? "",
    suggested_name: asTrimmedString(raw.suggested_name) ?? "",
    weight_file_count: weightFileCount,
  };
}

export function normalizeCustomModelInstallResponse(
  raw: unknown,
  fallbackComputerId = "",
): LocalCustomModelInstallResponse {
  if (!isPlainObject(raw)) {
    return {
      accepted: false,
      computer_id: fallbackComputerId,
      models: [],
    };
  }
  const model = normalizeCustomModelEntry(raw.model);
  return {
    accepted: raw.accepted === true,
    computer_id: asTrimmedString(raw.computer_id) ?? fallbackComputerId,
    ...(model !== null ? { model } : {}),
    models: normalizeCustomModelList(raw.models),
  };
}

export function normalizeCustomModelRemoveResponse(
  raw: unknown,
  fallbackComputerId = "",
  fallbackId = "",
): LocalCustomModelRemoveResponse {
  if (!isPlainObject(raw)) {
    return {
      computer_id: fallbackComputerId,
      deleted_files: false,
      id: fallbackId,
      models: [],
      removed: false,
    };
  }
  const origin = asTrimmedString(raw.origin);
  return {
    computer_id: asTrimmedString(raw.computer_id) ?? fallbackComputerId,
    deleted_files: raw.deleted_files === true,
    id: asTrimmedString(raw.id) ?? fallbackId,
    models: normalizeCustomModelList(raw.models),
    removed: raw.removed === true,
    ...(origin !== undefined ? { origin } : {}),
    ...(typeof raw.cancelled === "boolean" ? { cancelled: raw.cancelled } : {}),
    ...(typeof raw.already_installed === "boolean"
      ? { already_installed: raw.already_installed }
      : {}),
  };
}
