import type {
  TeamHubLocalSpeechModel,
  TeamHubLocalSpeechRuntime,
  TeamHubLocalSpeechView,
  TeamHubLocalTtsModel,
  TeamHubLocalTtsRuntime,
  TeamHubLocalTtsView,
  TeamHubLocalTtsVoice,
} from "@/features/teamhub/teamhub-types";
import { formatSafeUiError, stripAnsiEscapes } from "@/lib/safe-error-detail";

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function asString(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

function asOptionalTrimmed(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function asFiniteNonNeg(value: unknown, fallback = 0): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : fallback;
}

export function normalizeLocalTtsVoices(
  entries: readonly TeamHubLocalTtsVoice[] | null | undefined,
): TeamHubLocalTtsVoice[] {
  if (!Array.isArray(entries)) return [];
  const out: TeamHubLocalTtsVoice[] = [];
  for (const raw of entries) {
    if (!isPlainObject(raw)) continue;
    const id = asOptionalTrimmed(raw.id);
    if (!id) continue;
    const name = asOptionalTrimmed(raw.name) ?? id;
    const language = asOptionalTrimmed(raw.language) ?? "";
    const gender = asOptionalTrimmed(raw.gender);
    out.push({
      ...(raw as unknown as TeamHubLocalTtsVoice),
      ...(gender !== undefined ? { gender } : { gender: undefined }),
      id,
      language,
      name,
    });
  }
  return out;
}

function asFinite(value: unknown, fallback = 0): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function asOptionalFiniteNonNeg(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : undefined;
}

function normalizeVoiceRuntime<
  TRuntime extends TeamHubLocalSpeechRuntime | TeamHubLocalTtsRuntime,
>(raw: unknown): TRuntime | undefined {
  if (!isPlainObject(raw)) return undefined;
  const activeModel = asOptionalTrimmed(raw.active_model);
  const effectiveDevice = asOptionalTrimmed(raw.effective_device);
  const engine = asOptionalTrimmed(raw.engine);
  const fallbackReason = asOptionalTrimmed(raw.fallback_reason);
  const idleRemainingSeconds = asOptionalFiniteNonNeg(
    raw.idle_remaining_seconds,
  );
  const requestedDevice = asOptionalTrimmed(raw.requested_device);
  return {
    ...(raw as unknown as TRuntime),
    ...(activeModel !== undefined
      ? { active_model: activeModel }
      : { active_model: undefined }),
    active_sessions: asFiniteNonNeg(raw.active_sessions),
    ...(effectiveDevice !== undefined
      ? { effective_device: effectiveDevice as TRuntime["effective_device"] }
      : { effective_device: undefined }),
    ...(engine !== undefined ? { engine } : { engine: undefined }),
    // Strip raw daemon/sidecar fallback_detail so host paths, Unix socket
    // addresses, and raw stack traces never reach the UI layer.
    fallback_detail: undefined,
    ...(fallbackReason !== undefined
      ? { fallback_reason: fallbackReason as TRuntime["fallback_reason"] }
      : { fallback_reason: undefined }),
    idle_remaining_seconds: idleRemainingSeconds,
    keep_loaded_seconds: asFinite(raw.keep_loaded_seconds),
    ram_used_bytes: asFiniteNonNeg(raw.ram_used_bytes),
    ...(requestedDevice !== undefined
      ? { requested_device: requestedDevice as TRuntime["requested_device"] }
      : { requested_device: undefined }),
    running: raw.running === true,
    state: asString(raw.state) as TRuntime["state"],
    vram_used_bytes: asFiniteNonNeg(raw.vram_used_bytes),
  };
}

const VOICE_SYSCALL_TAIL_RE =
  /\b(?:connect|dial|listen|bind|accept|read|write|open|stat|unlink|mkdir|rename):\s+(?:no such file or directory|connection refused|connection reset by peer|permission denied|broken pipe|network is unreachable|host is down|no route to host|operation timed out|i\/o timeout|address already in use|not a socket|file exists|is a directory|not a directory|invalid argument)\b/iu;

/**
 * Sanitizes a raw local voice model error message for UI display, rejecting
 * Unix sockets, host paths, Windows pipes, raw syscall/errno tails, and stack
 * frames while preserving clean human-readable messages.
 */
export function sanitizeVoiceErrorMessage(rawMessage: unknown): string {
  const stripped = stripAnsiEscapes(asString(rawMessage));
  const safe = formatSafeUiError({ message: stripped }, "");
  if (!safe || VOICE_SYSCALL_TAIL_RE.test(safe)) return "";
  return safe;
}

function normalizeModelError<TError>(raw: unknown): TError | undefined {
  if (!isPlainObject(raw)) return undefined;
  const code = asOptionalTrimmed(raw.code) ?? "";
  // Sanitize raw daemon/sidecar error messages at the inventory boundary so
  // Unix sockets, host paths, Windows pipes, errno tails, and stack frames
  // never reach the UI layer; consumers map empty messages via error.code.
  const message = sanitizeVoiceErrorMessage(raw.message);
  return {
    ...(raw as unknown as TError),
    code,
    message,
  };
}

export function normalizeLocalSpeechModels(
  entries: readonly TeamHubLocalSpeechModel[] | null | undefined,
): TeamHubLocalSpeechModel[] {
  if (!Array.isArray(entries)) return [];
  const out: TeamHubLocalSpeechModel[] = [];
  for (const raw of entries) {
    if (!isPlainObject(raw)) continue;
    const id = asOptionalTrimmed(raw.id);
    if (!id) continue;
    const license = asOptionalTrimmed(raw.license) ?? "";
    const licenseUrl = asOptionalTrimmed(raw.license_url) ?? "";
    const rawQuality = asOptionalTrimmed(raw.quality_rating);
    const qualityRating: TeamHubLocalSpeechModel["quality_rating"] =
      rawQuality === "fast-cjk" || rawQuality === "high-multilingual"
        ? rawQuality
        : "";
    const commercialNotice = asOptionalTrimmed(raw.commercial_notice) ?? null;
    const languages = Array.isArray(raw.languages)
      ? raw.languages.filter(
          (code): code is string =>
            typeof code === "string" && code.trim().length > 0,
        )
      : [];
    out.push({
      ...(raw as unknown as TeamHubLocalSpeechModel),
      commercial_notice: commercialNotice,
      disk_size_bytes: asFiniteNonNeg(raw.disk_size_bytes),
      engine: asString(raw.engine),
      error: normalizeModelError(raw.error),
      id,
      languages,
      license,
      license_url: licenseUrl,
      name: asOptionalTrimmed(raw.name) ?? id,
      quality_rating: qualityRating,
      ram_estimate_bytes: asFiniteNonNeg(raw.ram_estimate_bytes),
      state: asString(raw.state) as TeamHubLocalSpeechModel["state"],
      vram_estimate_bytes: asFiniteNonNeg(raw.vram_estimate_bytes),
    });
  }
  return out;
}

export function normalizeLocalTtsModels(
  entries: readonly TeamHubLocalTtsModel[] | null | undefined,
): TeamHubLocalTtsModel[] {
  if (!Array.isArray(entries)) return [];
  const out: TeamHubLocalTtsModel[] = [];
  for (const raw of entries) {
    if (!isPlainObject(raw)) continue;
    const id = asOptionalTrimmed(raw.id);
    if (!id) continue;
    const defaultVoice = asOptionalTrimmed(raw.default_voice);
    const license = asOptionalTrimmed(raw.license) ?? "";
    const licenseUrl = asOptionalTrimmed(raw.license_url) ?? "";
    const languages = Array.isArray(raw.languages)
      ? raw.languages.filter(
          (code): code is string =>
            typeof code === "string" && code.trim().length > 0,
        )
      : [];
    const voices = normalizeLocalTtsVoices(
      raw.voices as readonly TeamHubLocalTtsVoice[] | undefined,
    );
    out.push({
      ...(raw as unknown as TeamHubLocalTtsModel),
      ...(defaultVoice !== undefined
        ? { default_voice: defaultVoice }
        : { default_voice: undefined }),
      disk_size_bytes: asFiniteNonNeg(raw.disk_size_bytes),
      engine: asString(raw.engine),
      error: normalizeModelError(raw.error),
      id,
      languages,
      license,
      license_url: licenseUrl,
      name: asOptionalTrimmed(raw.name) ?? id,
      ram_estimate_bytes: asFiniteNonNeg(raw.ram_estimate_bytes),
      state: asString(raw.state) as TeamHubLocalTtsModel["state"],
      voices,
      vram_estimate_bytes: asFiniteNonNeg(raw.vram_estimate_bytes),
    });
  }
  return out;
}

export function normalizeLocalSpeechView(
  view: TeamHubLocalSpeechView,
): TeamHubLocalSpeechView {
  if (!isPlainObject(view)) return view;
  const runtime = normalizeVoiceRuntime<TeamHubLocalSpeechRuntime>(
    view.runtime,
  );
  return {
    ...view,
    models: normalizeLocalSpeechModels(view.models),
    ...(runtime !== undefined ? { runtime } : { runtime: undefined }),
  };
}

export function normalizeLocalTtsView(
  view: TeamHubLocalTtsView,
): TeamHubLocalTtsView {
  if (!isPlainObject(view)) return view;
  const runtime = normalizeVoiceRuntime<TeamHubLocalTtsRuntime>(view.runtime);
  return {
    ...view,
    models: normalizeLocalTtsModels(view.models),
    ...(runtime !== undefined ? { runtime } : { runtime: undefined }),
  };
}
