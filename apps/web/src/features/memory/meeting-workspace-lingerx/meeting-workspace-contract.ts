/**
 * 1:1 TypeScript DTOs matching the frozen Anarlog Wave 1 Track B1 backend
 * contract (`docs/anarlog-wave1-contract.md` / `meeting-workspace-lingerx.yaml`).
 * Kept strictly local so `contracts/**` and `teamhub-types.ts` remain untouched.
 */

export type MeetingSummaryLengthMode = "concise" | "standard" | "detailed";

export type MeetingShareFormat = "markdown" | "json";

export type MeetingTranscriptEditOperation =
  | "edit_text"
  | "split_segment"
  | "merge_segments"
  | "assign_segment_speaker"
  | "reset_to_original";

export const MEETING_WORKSPACE_ERROR_CODES = [
  "INVALID_REQUEST",
  "INVALID_TEMPLATE_VARIABLE",
  "INVALID_TRANSCRIPT_EDIT",
  "UNAUTHENTICATED",
  "BUILTIN_TEMPLATE_IMMUTABLE",
  "ROOM_LEFT",
  "TENANT_NOT_FOUND",
  "MEETING_NOT_FOUND",
  "MEETING_MEMO_CONFLICT",
  "MEETING_TRANSCRIPT_CONFLICT",
  "TEMPLATE_SLUG_CONFLICT",
  "MEETING_SUMMARY_REGENERATION_UNAVAILABLE",
  "MEMORY_UNAVAILABLE",
] as const;

export type MeetingWorkspaceErrorCode =
  (typeof MEETING_WORKSPACE_ERROR_CODES)[number];

export const BUILTIN_MEETING_TEMPLATE_IDS = [
  "auto",
  "decisions_actions",
  "one_on_one",
  "product_review",
  "customer_interview",
  "course_podcast",
] as const;

export type BuiltinMeetingTemplateId =
  (typeof BUILTIN_MEETING_TEMPLATE_IDS)[number];

export const ALLOWED_TEMPLATE_VARIABLES = [
  "meeting_title",
  "meeting_date",
  "attendees",
  "duration",
  "length_mode",
  "output_language",
  "memo_outline",
] as const;

export type AllowedTemplateVariable =
  (typeof ALLOWED_TEMPLATE_VARIABLES)[number];

export const MAX_MEMO_MARKDOWN_LENGTH = 100_000;
export const MAX_AUTO_FORMAT_INSTRUCTIONS_LENGTH = 2_000;
export const MAX_TEMPLATE_PROMPT_LENGTH = 4_000;
export const MAX_TEMPLATE_SECTIONS = 12;
export const MAX_TEMPLATE_SLUG_LENGTH = 64;
export const MAX_SPEAKER_NAME_LENGTH = 120;
export const MAX_TRANSCRIPT_SEGMENT_TEXT_LENGTH = 20_000;

export interface MeetingMemo {
  capture_session_id: string;
  memo_markdown: string;
  version: number;
  updated_at?: string;
}

export interface UpdateMeetingMemoRequest {
  memo_markdown: string;
  expected_version: number;
  expected_updated_at?: string;
}

export interface MeetingShareRequest {
  format?: MeetingShareFormat;
  include_memo?: boolean;
  target_room_id?: string;
  summary_markdown?: string;
  title?: string;
}

export interface MeetingShareResult {
  capture_session_id: string;
  title: string;
  summary_markdown: string;
  memo_included: boolean;
  memo_excluded_from_summary?: boolean;
  exported_markdown: string;
  exported_json?: Record<string, unknown>;
  format: MeetingShareFormat;
  shared_message_id?: string;
}

export interface MeetingOriginalTranscriptSegment {
  id: string;
  start_offset_ms: number;
  end_offset_ms: number;
  speaker_id?: string;
  text: string;
}

export interface MeetingTranscriptSegment {
  id: string;
  source_segment_ids: string[];
  start_offset_ms: number;
  end_offset_ms: number;
  speaker_id?: string;
  speaker_name?: string;
  speaker_is_self: boolean;
  wiki_contact_id?: string;
  contact_document_id?: string;
  text: string;
  edited: boolean;
  split_from_id?: string;
  merged_from_ids?: string[];
}

export interface MeetingSpeakerBinding {
  speaker_id: string;
  fallback_label: string;
  display_name: string;
  wiki_contact_id?: string;
  contact_document_id?: string;
  is_self: boolean;
  segment_count: number;
  updated_at?: string;
}

export interface MeetingSelfSpeakerProfile {
  display_name?: string;
  default_speaker_id?: string;
  wiki_contact_id?: string;
}

export interface MeetingTranscriptWorkspace {
  capture_session_id: string;
  revision_version: number;
  updated_at?: string;
  base_offset_ms: number;
  has_edits: boolean;
  segments: MeetingTranscriptSegment[];
  original_segments: MeetingOriginalTranscriptSegment[];
  speakers: MeetingSpeakerBinding[];
  self_speaker_profile?: MeetingSelfSpeakerProfile;
  rendered_markdown: string;
  original_markdown: string;
}

export interface MeetingTranscriptEditRequest {
  operation: MeetingTranscriptEditOperation;
  expected_version: number;
  segment_id?: string;
  segment_ids?: string[];
  text?: string;
  split_offset_ms?: number;
  first_text?: string;
  second_text?: string;
  speaker_id?: string;
  first_speaker_id?: string;
  second_speaker_id?: string;
}

export interface UpsertMeetingSpeakerRequest {
  display_name: string;
  wiki_contact_id?: string;
  contact_document_id?: string;
  is_self?: boolean;
  save_as_self_profile?: boolean;
}

export interface UpsertMeetingSpeakerResponse {
  speaker: MeetingSpeakerBinding;
  self_speaker_profile?: MeetingSelfSpeakerProfile;
}

export interface MeetingLocalizedText {
  en: string;
  zh_cn: string;
}

export interface MeetingSummaryTemplateSection {
  key: string;
  heading_en: string;
  heading_zh_cn?: string;
  guidance?: string;
}

export interface MeetingSummaryTemplate {
  id: string;
  slug: string;
  is_builtin: boolean;
  is_favorite: boolean;
  name: MeetingLocalizedText;
  description: MeetingLocalizedText;
  sections: MeetingSummaryTemplateSection[];
  prompt_instructions: string;
  allowed_variables: string[];
  default_length_mode: MeetingSummaryLengthMode;
  created_at?: string;
  updated_at?: string;
}

export interface MeetingSeriesTemplateDefault {
  calendar_series_id: string;
  template_id: string;
  length_mode: MeetingSummaryLengthMode;
  updated_at: string;
}

export interface MeetingSummaryTemplateListResponse {
  items: MeetingSummaryTemplate[];
  series_defaults: MeetingSeriesTemplateDefault[];
  allowed_template_variables: string[];
}

export interface CreateMeetingSummaryTemplateRequest {
  slug: string;
  name_en: string;
  name_zh_cn?: string;
  description_en?: string;
  description_zh_cn?: string;
  sections?: MeetingSummaryTemplateSection[];
  prompt_instructions?: string;
  allowed_variables?: string[];
  default_length_mode?: MeetingSummaryLengthMode;
  is_favorite?: boolean;
}

export interface UpdateMeetingSummaryTemplateRequest {
  name_en?: string;
  name_zh_cn?: string;
  description_en?: string;
  description_zh_cn?: string;
  sections?: MeetingSummaryTemplateSection[];
  prompt_instructions?: string;
  allowed_variables?: string[];
  default_length_mode?: MeetingSummaryLengthMode;
  is_favorite?: boolean;
}

export interface SetMeetingSummaryTemplateFavoriteRequest {
  is_favorite: boolean;
}

export interface PutMeetingSeriesTemplateDefaultRequest {
  template_id: string;
  length_mode?: MeetingSummaryLengthMode;
}

export interface MeetingAutoFormatPreference {
  instructions: string;
  variables: string[];
}

export interface MeetingWorkspacePreferences {
  auto_summarize_meetings: boolean;
  default_template_id: string;
  default_length_mode: MeetingSummaryLengthMode;
  auto_format_preference: MeetingAutoFormatPreference;
  self_speaker_profile?: MeetingSelfSpeakerProfile;
  allowed_template_variables: string[];
  updated_at?: string;
}

export interface UpdateMeetingWorkspacePreferencesRequest {
  auto_summarize_meetings?: boolean;
  default_template_id?: string;
  default_length_mode?: MeetingSummaryLengthMode;
  auto_format_preference?: MeetingAutoFormatPreference;
  self_speaker_profile?: MeetingSelfSpeakerProfile;
}

export interface MeetingSummaryRegenerateOptionsRequest {
  template_id?: string;
  length_mode?: MeetingSummaryLengthMode;
  calendar_series_id?: string;
  force?: boolean;
}

export interface MeetingSummaryRegenerateResponse {
  capture_id: string;
  summary_status: "ready" | "pending" | "unavailable";
  template_id?: string;
  length_mode?: MeetingSummaryLengthMode;
  memo_fused?: boolean;
}

export interface TemplateVariableValidationResult {
  valid: boolean;
  variables: string[];
  unbalanced: boolean;
  unknownVariable?: string;
}

/**
 * Single-pass O(n) brace & allowlist scanner for `{{variable}}` placeholders.
 * Rejects nested or unbalanced `{{` / `}}` and any variable outside `allowed`.
 */
export function validateTemplateVariables(
  text: string,
  allowed: readonly string[] = ALLOWED_TEMPLATE_VARIABLES,
): TemplateVariableValidationResult {
  const allowedSet = new Set(allowed);
  const found: string[] = [];
  const seen = new Set<string>();
  const len = text.length;
  let index = 0;

  while (index < len) {
    const ch = text.charCodeAt(index);
    const next = index + 1 < len ? text.charCodeAt(index + 1) : -1;

    // `{{`
    if (ch === 123 && next === 123) {
      let cursor = index + 2;
      let closed = false;
      while (cursor + 1 < len) {
        const c1 = text.charCodeAt(cursor);
        const c2 = text.charCodeAt(cursor + 1);
        if (c1 === 123 && c2 === 123) {
          return { valid: false, variables: [], unbalanced: true };
        }
        if (c1 === 125 && c2 === 125) {
          const rawName = text.slice(index + 2, cursor).trim();
          if (rawName.length === 0 || !isIdentifierName(rawName)) {
            return {
              valid: false,
              variables: [],
              unbalanced: false,
              unknownVariable: rawName || "{{}}",
            };
          }
          if (!allowedSet.has(rawName)) {
            return {
              valid: false,
              variables: [],
              unbalanced: false,
              unknownVariable: rawName,
            };
          }
          if (!seen.has(rawName)) {
            seen.add(rawName);
            found.push(rawName);
          }
          index = cursor + 2;
          closed = true;
          break;
        }
        cursor += 1;
      }
      if (!closed) {
        return { valid: false, variables: [], unbalanced: true };
      }
      continue;
    }

    // Stray `}}`
    if (ch === 125 && next === 125) {
      return { valid: false, variables: [], unbalanced: true };
    }

    index += 1;
  }

  return { valid: true, variables: found, unbalanced: false };
}

function isIdentifierName(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    const isLower = code >= 97 && code <= 122;
    const isUpper = code >= 65 && code <= 90;
    const isDigit = code >= 48 && code <= 57;
    const isUnderscore = code === 95;
    if (!isLower && !isUpper && !isDigit && !isUnderscore) {
      return false;
    }
  }
  return value.length > 0;
}

/** Checks template slug syntax in O(n) without regex backtracking. */
export function isValidTemplateSlug(slug: string): boolean {
  const trimmed = slug.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_TEMPLATE_SLUG_LENGTH) {
    return false;
  }
  for (let i = 0; i < trimmed.length; i += 1) {
    const code = trimmed.charCodeAt(i);
    const isAlphaNum =
      (code >= 97 && code <= 122) ||
      (code >= 65 && code <= 90) ||
      (code >= 48 && code <= 57);
    const isSep = code === 45 || code === 95;
    if (!isAlphaNum && !isSep) return false;
  }
  return true;
}

/** Coerces unknown runtime values (including Go nil/null) to a string. */
export function coerceWorkspaceString(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

/** Filters Go nil slices (`null`), non-arrays, and `null` array elements. */
export function filterWorkspaceObjects<T extends object>(value: unknown): T[] {
  if (!Array.isArray(value)) return [];
  return value.filter(
    (item): item is T => Boolean(item) && typeof item === "object",
  );
}

/**
 * Resolves a localized template field without throwing when `text`, `zh_cn`,
 * or `en` is null, missing, or non-string.
 */
export function resolveLocalizedWorkspaceText(
  text: Partial<MeetingLocalizedText> | null | undefined,
  language: string,
  fallback = "",
): string {
  const zh = typeof text?.zh_cn === "string" ? text.zh_cn : "";
  const en = typeof text?.en === "string" ? text.en : "";
  if (language.startsWith("zh")) {
    if (zh.trim().length > 0) return zh;
    if (en.trim().length > 0) return en;
    return fallback;
  }
  if (en.trim().length > 0) return en;
  if (zh.trim().length > 0) return zh;
  return fallback;
}

function filterStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === "string");
}

function normalizeLengthMode(value: unknown): MeetingSummaryLengthMode {
  if (value === "concise" || value === "detailed") return value;
  return "standard";
}

function normalizeFiniteNumber(value: unknown, fallback = 0): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

/** Normalizes a memo payload at the API boundary against Go nil/null fields. */
export function normalizeMeetingMemo(raw: MeetingMemo): MeetingMemo {
  return {
    capture_session_id: coerceWorkspaceString(raw?.capture_session_id),
    memo_markdown: coerceWorkspaceString(raw?.memo_markdown),
    version: normalizeFiniteNumber(raw?.version, 0),
    ...(typeof raw?.updated_at === "string"
      ? { updated_at: raw.updated_at }
      : {}),
  };
}

/** Normalizes a transcript workspace payload against Go nil slices and null items. */
export function normalizeMeetingTranscriptWorkspace(
  raw: MeetingTranscriptWorkspace,
): MeetingTranscriptWorkspace {
  return {
    capture_session_id: coerceWorkspaceString(raw?.capture_session_id),
    revision_version: normalizeFiniteNumber(raw?.revision_version, 0),
    ...(typeof raw?.updated_at === "string"
      ? { updated_at: raw.updated_at }
      : {}),
    base_offset_ms: normalizeFiniteNumber(raw?.base_offset_ms, 0),
    has_edits: Boolean(raw?.has_edits),
    segments: filterWorkspaceObjects<MeetingTranscriptSegment>(
      raw?.segments,
    ).map((segment) => ({
      ...segment,
      id: coerceWorkspaceString(segment.id),
      source_segment_ids: filterStringArray(segment.source_segment_ids),
      text: coerceWorkspaceString(segment.text),
      speaker_is_self: Boolean(segment.speaker_is_self),
      edited: Boolean(segment.edited),
    })),
    original_segments: filterWorkspaceObjects<MeetingOriginalTranscriptSegment>(
      raw?.original_segments,
    ).map((segment) => ({
      ...segment,
      id: coerceWorkspaceString(segment.id),
      text: coerceWorkspaceString(segment.text),
    })),
    speakers: filterWorkspaceObjects<MeetingSpeakerBinding>(raw?.speakers),
    ...(raw?.self_speaker_profile &&
    typeof raw.self_speaker_profile === "object"
      ? { self_speaker_profile: raw.self_speaker_profile }
      : {}),
    rendered_markdown: coerceWorkspaceString(raw?.rendered_markdown),
    original_markdown: coerceWorkspaceString(raw?.original_markdown),
  };
}

/** Normalizes a single summary template against null localized strings or nil sections. */
export function normalizeMeetingSummaryTemplate(
  raw: MeetingSummaryTemplate,
): MeetingSummaryTemplate {
  return {
    ...raw,
    id: coerceWorkspaceString(raw?.id),
    slug: coerceWorkspaceString(raw?.slug),
    is_builtin: Boolean(raw?.is_builtin),
    is_favorite: Boolean(raw?.is_favorite),
    name: {
      en: coerceWorkspaceString(raw?.name?.en),
      zh_cn: coerceWorkspaceString(raw?.name?.zh_cn),
    },
    description: {
      en: coerceWorkspaceString(raw?.description?.en),
      zh_cn: coerceWorkspaceString(raw?.description?.zh_cn),
    },
    sections: filterWorkspaceObjects<MeetingSummaryTemplateSection>(
      raw?.sections,
    ),
    prompt_instructions: coerceWorkspaceString(raw?.prompt_instructions),
    allowed_variables: filterStringArray(raw?.allowed_variables),
    default_length_mode: normalizeLengthMode(raw?.default_length_mode),
  };
}

/** Normalizes template list responses against Go nil slices and null elements. */
export function normalizeMeetingTemplateListResponse(
  raw: MeetingSummaryTemplateListResponse,
): MeetingSummaryTemplateListResponse {
  const allowed = filterStringArray(raw?.allowed_template_variables);
  return {
    items: filterWorkspaceObjects<MeetingSummaryTemplate>(raw?.items).map(
      normalizeMeetingSummaryTemplate,
    ),
    series_defaults: filterWorkspaceObjects<MeetingSeriesTemplateDefault>(
      raw?.series_defaults,
    ),
    allowed_template_variables:
      allowed.length > 0 ? allowed : [...ALLOWED_TEMPLATE_VARIABLES],
  };
}

/** Normalizes workspace preferences against null auto_format_preference or nil slices. */
export function normalizeMeetingWorkspacePreferences(
  raw: MeetingWorkspacePreferences,
): MeetingWorkspacePreferences {
  const allowed = filterStringArray(raw?.allowed_template_variables);
  const autoPref = raw?.auto_format_preference;
  return {
    auto_summarize_meetings: raw?.auto_summarize_meetings ?? true,
    default_template_id:
      coerceWorkspaceString(raw?.default_template_id, "auto") || "auto",
    default_length_mode: normalizeLengthMode(raw?.default_length_mode),
    auto_format_preference: {
      instructions: coerceWorkspaceString(autoPref?.instructions),
      variables: filterStringArray(autoPref?.variables),
    },
    ...(raw?.self_speaker_profile &&
    typeof raw.self_speaker_profile === "object"
      ? { self_speaker_profile: raw.self_speaker_profile }
      : {}),
    allowed_template_variables:
      allowed.length > 0 ? allowed : [...ALLOWED_TEMPLATE_VARIABLES],
    ...(typeof raw?.updated_at === "string"
      ? { updated_at: raw.updated_at }
      : {}),
  };
}

/** True when two adjacent transcript segments share the same non-empty speaker_id. */
export function canMergeAdjacentSegments(
  first: MeetingTranscriptSegment | null | undefined,
  second: MeetingTranscriptSegment | null | undefined,
): boolean {
  if (!first || !second) return false;
  const s1 =
    typeof first.speaker_id === "string" ? first.speaker_id.trim() : "";
  const s2 =
    typeof second.speaker_id === "string" ? second.speaker_id.trim() : "";
  return s1.length > 0 && s1 === s2;
}

/** Builds a prototype-safe speaker lookup map keyed by speaker_id. */
export function buildSpeakerMap(
  speakers:
    | readonly (MeetingSpeakerBinding | null | undefined)[]
    | null
    | undefined,
): Map<string, MeetingSpeakerBinding> {
  const map = new Map<string, MeetingSpeakerBinding>();
  if (!Array.isArray(speakers)) return map;
  for (const speaker of speakers) {
    if (!speaker || typeof speaker !== "object") continue;
    if (
      typeof speaker.speaker_id !== "string" ||
      speaker.speaker_id.length === 0
    ) {
      continue;
    }
    map.set(speaker.speaker_id, speaker);
  }
  return map;
}

/** Builds a prototype-safe template lookup map keyed by template id. */
export function buildTemplateMap(
  templates:
    | readonly (MeetingSummaryTemplate | null | undefined)[]
    | null
    | undefined,
): Map<string, MeetingSummaryTemplate> {
  const map = new Map<string, MeetingSummaryTemplate>();
  if (!Array.isArray(templates)) return map;
  for (const template of templates) {
    if (!template || typeof template !== "object") continue;
    if (typeof template.id !== "string" || template.id.length === 0) {
      continue;
    }
    map.set(template.id, template);
  }
  return map;
}

/** Formats milliseconds into `[MM:SS]` or `[HH:MM:SS]` for tabular timestamp buttons. */
export function formatOffsetTimestamp(offsetMs: number): string {
  if (!Number.isFinite(offsetMs) || offsetMs < 0) return "00:00";
  const totalSeconds = Math.floor(offsetMs / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  const pad = (n: number) => String(n).padStart(2, "0");
  return hours > 0
    ? `${pad(hours)}:${pad(minutes)}:${pad(seconds)}`
    : `${pad(minutes)}:${pad(seconds)}`;
}
