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

/** True when two adjacent transcript segments share the same non-empty speaker_id. */
export function canMergeAdjacentSegments(
  first: MeetingTranscriptSegment | undefined,
  second: MeetingTranscriptSegment | undefined,
): boolean {
  if (!first || !second) return false;
  const s1 = first.speaker_id?.trim() ?? "";
  const s2 = second.speaker_id?.trim() ?? "";
  return s1.length > 0 && s1 === s2;
}

/** Builds a prototype-safe speaker lookup map keyed by speaker_id. */
export function buildSpeakerMap(
  speakers: readonly MeetingSpeakerBinding[],
): Map<string, MeetingSpeakerBinding> {
  const map = new Map<string, MeetingSpeakerBinding>();
  for (const speaker of speakers) {
    map.set(speaker.speaker_id, speaker);
  }
  return map;
}

/** Builds a prototype-safe template lookup map keyed by template id. */
export function buildTemplateMap(
  templates: readonly MeetingSummaryTemplate[],
): Map<string, MeetingSummaryTemplate> {
  const map = new Map<string, MeetingSummaryTemplate>();
  for (const template of templates) {
    map.set(template.id, template);
  }
  return map;
}

/** Formats milliseconds into `[MM:SS]` or `[HH:MM:SS]` for tabular timestamp buttons. */
export function formatOffsetTimestamp(offsetMs: number): string {
  const totalSeconds = Math.max(0, Math.floor(offsetMs / 1000));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  const pad = (n: number) => String(n).padStart(2, "0");
  return hours > 0
    ? `${pad(hours)}:${pad(minutes)}:${pad(seconds)}`
    : `${pad(minutes)}:${pad(seconds)}`;
}
