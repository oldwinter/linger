import { dryRunInputSchemaProperties } from "./dry-run-contract.js";
import { meetingSelfSpeakerProfileSchema } from "./meeting-workspace-schemas.js";

export const MEETINGS_WORKSPACE_UNAVAILABLE_IN_TASK =
  "Anarlog Meeting Workspace commands are unavailable inside a Task context; ask your Sponsor's AnotherMe in its Meta chat instead.";

export const TEMPLATE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/u;
export const TEMPLATE_SLUG_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/u;
export const CALENDAR_SERIES_ID_PATTERN =
  /^[A-Za-z0-9][A-Za-z0-9._:@+=-]{0,255}$/u;
export const SPEAKER_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/u;

export const ALLOWED_LENGTH_MODES = [
  "concise",
  "standard",
  "detailed",
] as const;

export const ALLOWED_TEMPLATE_VARIABLES = [
  "meeting_title",
  "meeting_date",
  "attendees",
  "duration",
  "length_mode",
  "output_language",
  "memo_outline",
] as const;

export const MAX_AUTO_FORMAT_INSTRUCTION_RUNES = 2_000;
export const MAX_TEMPLATE_NAME_RUNES = 120;
export const MAX_TEMPLATE_DESCRIPTION_RUNES = 500;
export const MAX_TEMPLATE_PROMPT_RUNES = 4_000;
export const MAX_TEMPLATE_SECTIONS = 12;
export const MAX_SECTION_KEY_RUNES = 64;
export const MAX_SECTION_HEADING_RUNES = 120;
export const MAX_SECTION_GUIDANCE_RUNES = 500;
export const MAX_SPEAKER_DISPLAY_NAME_RUNES = 120;
export const MAX_WIKI_CONTACT_ID_RUNES = 256;
export const MAX_RATIONALE_RUNES = 240;

export const meetingLocalizedTextSchema = {
  type: "object",
  additionalProperties: false,
  required: ["en", "zh_cn"],
  properties: {
    en: { type: "string", maxLength: MAX_TEMPLATE_DESCRIPTION_RUNES },
    zh_cn: { type: "string", maxLength: MAX_TEMPLATE_DESCRIPTION_RUNES },
  },
} as const;

export const meetingTemplateSectionSchema = {
  type: "object",
  additionalProperties: false,
  required: ["key", "heading_en"],
  properties: {
    key: { type: "string", minLength: 1, maxLength: MAX_SECTION_KEY_RUNES },
    heading_en: {
      type: "string",
      minLength: 1,
      maxLength: MAX_SECTION_HEADING_RUNES,
    },
    heading_zh_cn: { type: "string", maxLength: MAX_SECTION_HEADING_RUNES },
    guidance: { type: "string", maxLength: MAX_SECTION_GUIDANCE_RUNES },
  },
} as const;

export const meetingAutoFormatPreferenceSchema = {
  type: "object",
  additionalProperties: false,
  required: ["instructions", "variables"],
  properties: {
    instructions: {
      type: "string",
      maxLength: MAX_AUTO_FORMAT_INSTRUCTION_RUNES,
    },
    variables: {
      type: "array",
      maxItems: ALLOWED_TEMPLATE_VARIABLES.length,
      items: { type: "string", minLength: 1, maxLength: 64 },
    },
  },
} as const;

export const meetingWorkspacePreferencesOutputSchema = {
  type: "object",
  additionalProperties: false,
  required: [
    "auto_summarize_meetings",
    "default_template_id",
    "default_length_mode",
    "auto_format_preference",
    "allowed_template_variables",
    "state_version",
  ],
  properties: {
    auto_summarize_meetings: { type: "boolean" },
    default_template_id: { type: "string", minLength: 1, maxLength: 128 },
    default_length_mode: { enum: [...ALLOWED_LENGTH_MODES] },
    auto_format_preference: meetingAutoFormatPreferenceSchema,
    self_speaker_profile: meetingSelfSpeakerProfileSchema,
    allowed_template_variables: {
      type: "array",
      items: { type: "string" },
    },
    updated_at: { type: "string", format: "date-time" },
    state_version: { type: "string", minLength: 1, maxLength: 256 },
  },
} as const;

export const meetingSummaryTemplateOutputSchema = {
  type: "object",
  additionalProperties: false,
  required: [
    "id",
    "slug",
    "is_builtin",
    "is_favorite",
    "name",
    "description",
    "sections",
    "prompt_instructions",
    "allowed_variables",
    "default_length_mode",
    "state_version",
  ],
  properties: {
    id: { type: "string", minLength: 1, maxLength: 128 },
    slug: { type: "string", minLength: 1, maxLength: 64 },
    is_builtin: { type: "boolean" },
    is_favorite: { type: "boolean" },
    name: meetingLocalizedTextSchema,
    description: meetingLocalizedTextSchema,
    sections: {
      type: "array",
      maxItems: MAX_TEMPLATE_SECTIONS,
      items: meetingTemplateSectionSchema,
    },
    prompt_instructions: {
      type: "string",
      maxLength: MAX_TEMPLATE_PROMPT_RUNES,
    },
    allowed_variables: {
      type: "array",
      items: { type: "string" },
    },
    default_length_mode: { enum: [...ALLOWED_LENGTH_MODES] },
    created_at: { type: "string", format: "date-time" },
    updated_at: { type: "string", format: "date-time" },
    state_version: { type: "string", minLength: 1, maxLength: 256 },
  },
} as const;

export const meetingSeriesTemplateDefaultOutputSchema = {
  type: "object",
  additionalProperties: false,
  required: [
    "calendar_series_id",
    "template_id",
    "length_mode",
    "updated_at",
    "state_version",
  ],
  properties: {
    calendar_series_id: { type: "string", minLength: 1, maxLength: 256 },
    template_id: { type: "string", minLength: 1, maxLength: 128 },
    length_mode: { enum: [...ALLOWED_LENGTH_MODES] },
    updated_at: { type: "string", format: "date-time" },
    state_version: { type: "string", minLength: 1, maxLength: 256 },
  },
} as const;

export const meetingSummaryTemplateListOutputSchema = {
  type: "object",
  additionalProperties: false,
  required: [
    "items",
    "series_defaults",
    "allowed_template_variables",
    "state_version",
  ],
  properties: {
    items: {
      type: "array",
      items: meetingSummaryTemplateOutputSchema,
    },
    series_defaults: {
      type: "array",
      items: meetingSeriesTemplateDefaultOutputSchema,
    },
    allowed_template_variables: {
      type: "array",
      items: { type: "string" },
    },
    state_version: { type: "string", minLength: 1, maxLength: 256 },
  },
} as const;

export const meetingSeriesDefaultDeleteResultOutputSchema = {
  type: "object",
  additionalProperties: false,
  required: ["calendar_series_id", "deleted"],
  properties: {
    calendar_series_id: { type: "string", minLength: 1, maxLength: 256 },
    deleted: { type: "boolean" },
  },
} as const;

export const meetingTemplateFavoriteInputSchema = {
  type: "object",
  additionalProperties: false,
  required: ["template_id"],
  properties: {
    template_id: {
      type: "string",
      minLength: 1,
      maxLength: 128,
      pattern: TEMPLATE_ID_PATTERN.source,
    },
    favorite: {
      type: "boolean",
      const: true,
      description:
        "Pin this template as a favorite (mutually exclusive with no_favorite).",
    },
    no_favorite: {
      type: "boolean",
      const: true,
      description:
        "Unpin this template from favorites (mutually exclusive with favorite).",
    },
    ...dryRunInputSchemaProperties,
  },
  oneOf: [
    {
      required: ["favorite"],
      properties: { favorite: { const: true } },
      not: { required: ["no_favorite"] },
    },
    {
      required: ["no_favorite"],
      properties: { no_favorite: { const: true } },
      not: { required: ["favorite"] },
    },
  ],
} as const;
