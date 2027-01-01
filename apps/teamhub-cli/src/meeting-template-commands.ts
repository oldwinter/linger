import type { components as MeetingApiComponents } from "@linger/wire-contracts/teamhub-agent-api/types";
import type {
  CommandArguments,
  CommandDefinition,
} from "./command-definition.js";
import { assertPositionals, option, requiredOption } from "./command-input.js";
import {
  dryRunCommandOptions,
  dryRunInputSchemaProperties,
  parseDryRunFlags,
  withDryRunOutputSchema,
} from "./dry-run-contract.js";
import { operationHeaders, teamHubData } from "./http-client.js";
import {
  conflictingFlags,
  inputIssue,
  invalidFlag,
  invalidInput,
} from "./input-issues.js";
import {
  parseAllowedVariablesCsv,
  parseLengthModeFlag,
  parseTemplateIdValue,
} from "./meeting-preferences-commands.js";
import {
  renderMeetingTemplateCreate,
  renderMeetingTemplatesList,
  renderMeetingTemplateUpdate,
} from "./meeting-template-formatters.js";
import {
  ALLOWED_LENGTH_MODES,
  ALLOWED_TEMPLATE_VARIABLES,
  MAX_SECTION_GUIDANCE_RUNES,
  MAX_SECTION_HEADING_RUNES,
  MAX_SECTION_KEY_RUNES,
  MAX_TEMPLATE_DESCRIPTION_RUNES,
  MAX_TEMPLATE_NAME_RUNES,
  MAX_TEMPLATE_PROMPT_RUNES,
  MAX_TEMPLATE_SECTIONS,
  MEETINGS_WORKSPACE_UNAVAILABLE_IN_TASK,
  TEMPLATE_ID_PATTERN,
  TEMPLATE_SLUG_PATTERN,
  meetingSummaryTemplateListOutputSchema,
  meetingSummaryTemplateOutputSchema,
  meetingTemplateSectionSchema,
} from "./meeting-template-schemas.js";

type LengthMode =
  MeetingApiComponents["schemas"]["AgentMeetingSummaryLengthMode"];
type TemplateSection =
  MeetingApiComponents["schemas"]["AgentMeetingSummaryTemplateSection"];

const SECTION_ALLOWED_KEYS = new Set([
  "key",
  "heading_en",
  "heading_zh_cn",
  "guidance",
]);

const hasFlag = (args: CommandArguments, name: string): boolean =>
  args.options[name] !== undefined;

function readOptionalString(
  input: Record<string, unknown>,
  key: string,
): string | undefined {
  const value = input[key];
  return typeof value === "string" ? value : undefined;
}

function readOptionalBoolean(
  input: Record<string, unknown>,
  key: string,
): boolean | undefined {
  const value = input[key];
  return typeof value === "boolean" ? value : undefined;
}

function readOptionalStringArray(
  input: Record<string, unknown>,
  key: string,
): string[] | undefined {
  const value = input[key];
  if (!Array.isArray(value)) return undefined;
  return value.filter((item): item is string => typeof item === "string");
}

function parseTemplateSlugFlag(raw: string): string {
  if (raw.includes("\0")) {
    throw invalidFlag("--slug", "invalid_value", "must not contain NUL bytes.");
  }
  const normalized = raw.trim().toLowerCase();
  if (!TEMPLATE_SLUG_PATTERN.test(normalized)) {
    throw invalidFlag(
      "--slug",
      "invalid_value",
      "must be 1 to 64 lowercase letters, digits, underscores, or hyphens starting with a letter or digit.",
    );
  }
  return normalized;
}

function parseBoundedText(
  raw: string,
  flagName: string,
  maxRunes: number,
  allowEmpty: boolean,
): string {
  if (raw.includes("\0")) {
    throw invalidFlag(flagName, "invalid_value", "must not contain NUL bytes.");
  }
  const trimmed = raw.trim();
  const len = [...trimmed].length;
  if ((!allowEmpty && len === 0) || len > maxRunes) {
    throw invalidFlag(
      flagName,
      "out_of_range",
      allowEmpty
        ? `must be at most ${maxRunes} characters.`
        : `must be 1 to ${maxRunes} characters.`,
    );
  }
  return trimmed;
}

function parseSectionsJsonFlag(raw: string): TemplateSection[] {
  if (raw.includes("\0")) {
    throw invalidFlag(
      "--sections-json",
      "invalid_value",
      "must not contain NUL bytes.",
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw invalidFlag(
      "--sections-json",
      "invalid_json",
      "must be a valid JSON array of section objects.",
    );
  }
  if (!Array.isArray(parsed)) {
    throw invalidFlag(
      "--sections-json",
      "invalid_type",
      "must be a JSON array of 0 to 12 section objects.",
    );
  }
  if (parsed.length > MAX_TEMPLATE_SECTIONS) {
    throw invalidFlag(
      "--sections-json",
      "out_of_range",
      `must contain at most ${MAX_TEMPLATE_SECTIONS} sections.`,
    );
  }
  const out: TemplateSection[] = [];
  for (let i = 0; i < parsed.length; i += 1) {
    const item = parsed[i];
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw invalidFlag(
        "--sections-json",
        "invalid_type",
        `section[${i}] must be a JSON object.`,
      );
    }
    const rec = item as Record<string, unknown>;
    for (const k of Object.keys(rec)) {
      if (!SECTION_ALLOWED_KEYS.has(k)) {
        throw invalidFlag(
          "--sections-json",
          "invalid_value",
          `section[${i}] contains unknown field "${k}".`,
        );
      }
      const val = rec[k];
      if (val === null || typeof val !== "string") {
        throw invalidFlag(
          "--sections-json",
          "invalid_type",
          `section[${i}].${k} must be a non-null string.`,
        );
      }
      if (val.includes("\0")) {
        throw invalidFlag(
          "--sections-json",
          "invalid_value",
          `section[${i}].${k} must not contain NUL bytes.`,
        );
      }
    }
    const key = typeof rec.key === "string" ? rec.key.trim() : "";
    const headingEn =
      typeof rec.heading_en === "string" ? rec.heading_en.trim() : "";
    if (!key || [...key].length > MAX_SECTION_KEY_RUNES) {
      throw invalidFlag(
        "--sections-json",
        "invalid_value",
        `section[${i}].key must be 1 to ${MAX_SECTION_KEY_RUNES} characters.`,
      );
    }
    if (!headingEn || [...headingEn].length > MAX_SECTION_HEADING_RUNES) {
      throw invalidFlag(
        "--sections-json",
        "invalid_value",
        `section[${i}].heading_en must be 1 to ${MAX_SECTION_HEADING_RUNES} characters.`,
      );
    }
    const headingZh =
      typeof rec.heading_zh_cn === "string"
        ? rec.heading_zh_cn.trim()
        : undefined;
    if (
      headingZh !== undefined &&
      [...headingZh].length > MAX_SECTION_HEADING_RUNES
    ) {
      throw invalidFlag(
        "--sections-json",
        "out_of_range",
        `section[${i}].heading_zh_cn exceeds ${MAX_SECTION_HEADING_RUNES} characters.`,
      );
    }
    const guidance =
      typeof rec.guidance === "string" ? rec.guidance.trim() : undefined;
    if (
      guidance !== undefined &&
      [...guidance].length > MAX_SECTION_GUIDANCE_RUNES
    ) {
      throw invalidFlag(
        "--sections-json",
        "out_of_range",
        `section[${i}].guidance exceeds ${MAX_SECTION_GUIDANCE_RUNES} characters.`,
      );
    }
    out.push({
      key,
      heading_en: headingEn,
      ...(headingZh !== undefined ? { heading_zh_cn: headingZh } : {}),
      ...(guidance !== undefined ? { guidance } : {}),
    });
  }
  return out;
}

export const meetingTemplateCommandDefinitions: readonly CommandDefinition[] = [
  {
    command: ["meetings", "templates", "list"],
    toolName: "meetings_templates_list",
    description:
      "List the 6 built-in bilingual summary templates, your Sponsor's custom templates, and recurring calendar series defaults.",
    readOnly: true,
    tier: "A",
    schema: true,
    operationId: false,
    unavailableInTask: MEETINGS_WORKSPACE_UNAVAILABLE_IN_TASK,
    discoveryTags: [
      "meetings",
      "templates",
      "summary",
      "series-defaults",
      "anarlog",
      "list",
    ],
    discoveryAliases: [
      "list meeting templates",
      "show summary templates",
      "list meeting series defaults",
    ],
    usage: ["[flags]"],
    arguments: [],
    options: {},
    examples: [
      "teamhub meetings templates list --json",
      "teamhub meetings templates list --fields items,series_defaults --json",
    ],
    notes: [
      "AnotherMe-only Tier A read backed by GET /api/agent/v1/meetings/templates (listAgentMeetingTemplates) with Cache-Control: no-store.",
      "Each template and series default carries a deterministic state_version token for optimistic-concurrency updates.",
    ],
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {},
    },
    outputSchema: meetingSummaryTemplateListOutputSchema,
    async normalize(args) {
      assertPositionals(args, 0);
      return { input: {} };
    },
    async execute(_input, { client }) {
      return await teamHubData(
        client.api.GET("/api/agent/v1/meetings/templates", {}),
      );
    },
    render: renderMeetingTemplatesList,
  },
  {
    command: ["meetings", "templates", "create"],
    toolName: "meetings_templates_create",
    description:
      "Create an owner-scoped custom meeting summary template with allowlisted variable validation.",
    readOnly: false,
    approval: "allow",
    tier: "B",
    schema: true,
    operationId: true,
    unavailableInTask: MEETINGS_WORKSPACE_UNAVAILABLE_IN_TASK,
    discoveryTags: [
      "meetings",
      "templates",
      "summary",
      "create",
      "custom",
      "anarlog",
    ],
    discoveryAliases: [
      "create meeting template",
      "add custom summary template",
      "new meeting note template",
    ],
    usage: [
      "--slug <slug> --name-en <text> [--name-zh-cn <text>] [--description-en <text>] [--description-zh-cn <text>] [--sections-json <json-array>] [--prompt <text>] [--allowed-variables <csv>] [--default-length <concise|standard|detailed>] [--favorite] [--dry-run] [--expected-version <token>] [--operation-id <id>] [flags]",
    ],
    arguments: [],
    options: {
      "--slug": {
        description:
          "Unique lowercase slug (1-64 chars, cannot collide with built-in or existing template slugs).",
        rejectLeadingHyphen: true,
      },
      "--name-en": {
        description: "English template display name (1-120 characters).",
        rejectLeadingHyphen: "separate-token",
      },
      "--name-zh-cn": {
        description: "Optional Simplified Chinese display name (0-120 chars).",
        rejectLeadingHyphen: "separate-token",
      },
      "--description-en": {
        description: "Optional English description (0-500 characters).",
        rejectLeadingHyphen: "separate-known-flag",
      },
      "--description-zh-cn": {
        description:
          "Optional Simplified Chinese description (0-500 characters).",
        rejectLeadingHyphen: "separate-known-flag",
      },
      "--sections-json": {
        description:
          "Optional JSON array of up to 12 section objects ({key, heading_en, heading_zh_cn?, guidance?}).",
        json: "sections_json",
        rejectLeadingHyphen: "separate-known-flag",
      },
      "--prompt": {
        description:
          "Optional custom prompt instructions (0-4000 characters; any {{placeholder}} must be in --allowed-variables).",
        rejectLeadingHyphen: "separate-known-flag",
      },
      "--allowed-variables": {
        description: `Comma-separated allowlisted placeholders (${ALLOWED_TEMPLATE_VARIABLES.join(", ")}).`,
        rejectLeadingHyphen: "separate-known-flag",
      },
      "--default-length": {
        description:
          "Default length mode: concise, standard (default), or detailed.",
        rejectLeadingHyphen: true,
      },
      "--favorite": {
        description: "Pin the created template as a favorite immediately.",
        boolean: true,
      },
      ...dryRunCommandOptions,
    },
    examples: [
      'teamhub meetings templates create --slug weekly_standup --name-en "Weekly Standup" --default-length concise --dry-run --json',
      'teamhub meetings templates create --slug eng_sync --name-en "Engineering Sync" --sections-json \'[{"key":"decisions","heading_en":"Decisions"}]\' --json',
    ],
    notes: [
      "AnotherMe-only Tier B write backed by POST /api/agent/v1/meetings/templates (createAgentMeetingTemplate).",
      "Supports Plan -> Verify -> Apply via --dry-run, --expected-version (mtplslug1:...), and --operation-id.",
    ],
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["slug", "name_en"],
      properties: {
        slug: {
          type: "string",
          minLength: 1,
          maxLength: 64,
          pattern: TEMPLATE_SLUG_PATTERN.source,
        },
        name_en: {
          type: "string",
          minLength: 1,
          maxLength: MAX_TEMPLATE_NAME_RUNES,
        },
        name_zh_cn: { type: "string", maxLength: MAX_TEMPLATE_NAME_RUNES },
        description_en: {
          type: "string",
          maxLength: MAX_TEMPLATE_DESCRIPTION_RUNES,
        },
        description_zh_cn: {
          type: "string",
          maxLength: MAX_TEMPLATE_DESCRIPTION_RUNES,
        },
        sections_json: {
          type: "array",
          maxItems: MAX_TEMPLATE_SECTIONS,
          items: meetingTemplateSectionSchema,
        },
        prompt: { type: "string", maxLength: MAX_TEMPLATE_PROMPT_RUNES },
        allowed_variables: {
          type: "array",
          maxItems: ALLOWED_TEMPLATE_VARIABLES.length,
          items: { enum: [...ALLOWED_TEMPLATE_VARIABLES] },
        },
        default_length: { enum: [...ALLOWED_LENGTH_MODES] },
        favorite: { type: "boolean", const: true },
        ...dryRunInputSchemaProperties,
      },
    },
    outputSchema: withDryRunOutputSchema(meetingSummaryTemplateOutputSchema),
    async normalize(args) {
      assertPositionals(args, 0);
      const slug = parseTemplateSlugFlag(requiredOption(args, "--slug"));
      const nameEn = parseBoundedText(
        requiredOption(args, "--name-en"),
        "--name-en",
        MAX_TEMPLATE_NAME_RUNES,
        false,
      );
      const rawNameZh = option(args, "--name-zh-cn");
      const nameZhCn =
        rawNameZh !== undefined
          ? parseBoundedText(
              rawNameZh,
              "--name-zh-cn",
              MAX_TEMPLATE_NAME_RUNES,
              true,
            )
          : undefined;
      const rawDescEn = option(args, "--description-en");
      const descEn =
        rawDescEn !== undefined
          ? parseBoundedText(
              rawDescEn,
              "--description-en",
              MAX_TEMPLATE_DESCRIPTION_RUNES,
              true,
            )
          : undefined;
      const rawDescZh = option(args, "--description-zh-cn");
      const descZh =
        rawDescZh !== undefined
          ? parseBoundedText(
              rawDescZh,
              "--description-zh-cn",
              MAX_TEMPLATE_DESCRIPTION_RUNES,
              true,
            )
          : undefined;
      const rawSections = option(args, "--sections-json");
      const sections =
        rawSections !== undefined
          ? parseSectionsJsonFlag(rawSections)
          : undefined;
      const rawPrompt = option(args, "--prompt");
      const promptInstructions =
        rawPrompt !== undefined
          ? parseBoundedText(
              rawPrompt,
              "--prompt",
              MAX_TEMPLATE_PROMPT_RUNES,
              true,
            )
          : undefined;
      const rawVars = option(args, "--allowed-variables");
      const allowedVariables =
        rawVars !== undefined
          ? parseAllowedVariablesCsv(rawVars, "--allowed-variables")
          : undefined;
      const rawLength = option(args, "--default-length");
      const defaultLengthMode =
        rawLength !== undefined
          ? parseLengthModeFlag(rawLength, "--default-length")
          : undefined;
      const isFavorite = hasFlag(args, "--favorite") ? true : undefined;
      const dryRunFlags = parseDryRunFlags(args);
      return {
        input: {
          slug,
          name_en: nameEn,
          ...(nameZhCn !== undefined ? { name_zh_cn: nameZhCn } : {}),
          ...(descEn !== undefined ? { description_en: descEn } : {}),
          ...(descZh !== undefined ? { description_zh_cn: descZh } : {}),
          ...(sections !== undefined ? { sections } : {}),
          ...(promptInstructions !== undefined
            ? { prompt_instructions: promptInstructions }
            : {}),
          ...(allowedVariables !== undefined
            ? { allowed_variables: allowedVariables }
            : {}),
          ...(defaultLengthMode !== undefined
            ? { default_length_mode: defaultLengthMode }
            : {}),
          ...(isFavorite !== undefined ? { is_favorite: isFavorite } : {}),
          ...dryRunFlags,
        },
      };
    },
    async execute(input, { client, operationId }) {
      const body: MeetingApiComponents["schemas"]["AgentMeetingSummaryTemplateCreateRequest"] =
        {
          slug: readOptionalString(input, "slug")!,
          name_en: readOptionalString(input, "name_en")!,
          ...(readOptionalString(input, "name_zh_cn") !== undefined
            ? { name_zh_cn: readOptionalString(input, "name_zh_cn") }
            : {}),
          ...(readOptionalString(input, "description_en") !== undefined
            ? { description_en: readOptionalString(input, "description_en") }
            : {}),
          ...(readOptionalString(input, "description_zh_cn") !== undefined
            ? {
                description_zh_cn: readOptionalString(
                  input,
                  "description_zh_cn",
                ),
              }
            : {}),
          ...(Array.isArray(input.sections)
            ? { sections: input.sections as TemplateSection[] }
            : {}),
          ...(readOptionalString(input, "prompt_instructions") !== undefined
            ? {
                prompt_instructions: readOptionalString(
                  input,
                  "prompt_instructions",
                ),
              }
            : {}),
          ...(readOptionalStringArray(input, "allowed_variables") !== undefined
            ? {
                allowed_variables: readOptionalStringArray(
                  input,
                  "allowed_variables",
                ),
              }
            : {}),
          ...(readOptionalString(input, "default_length_mode") !== undefined
            ? {
                default_length_mode: readOptionalString(
                  input,
                  "default_length_mode",
                ) as LengthMode,
              }
            : {}),
          ...(readOptionalBoolean(input, "is_favorite") !== undefined
            ? { is_favorite: readOptionalBoolean(input, "is_favorite") }
            : {}),
          ...(readOptionalBoolean(input, "dry_run") === true
            ? { dry_run: true }
            : {}),
          ...(readOptionalString(input, "expected_state_version") !== undefined
            ? {
                expected_state_version: readOptionalString(
                  input,
                  "expected_state_version",
                ),
              }
            : {}),
          ...(operationId ? { operation_id: operationId } : {}),
        };
      return await teamHubData(
        client.api.POST("/api/agent/v1/meetings/templates", {
          body,
          headers: operationHeaders(operationId),
        }),
      );
    },
    render: renderMeetingTemplateCreate,
  },
  {
    command: ["meetings", "templates", "update"],
    toolName: "meetings_templates_update",
    description:
      "Update an owner-scoped custom meeting summary template (built-in templates are immutable).",
    readOnly: false,
    approval: "allow",
    tier: "B",
    schema: true,
    operationId: true,
    unavailableInTask: MEETINGS_WORKSPACE_UNAVAILABLE_IN_TASK,
    discoveryTags: [
      "meetings",
      "templates",
      "summary",
      "update",
      "edit",
      "custom",
      "anarlog",
    ],
    discoveryAliases: [
      "update meeting template",
      "edit custom summary template",
      "modify meeting note template",
    ],
    usage: [
      "<template-id> [--name-en <text>] [--name-zh-cn <text>] [--description-en <text>] [--description-zh-cn <text>] [--sections-json <json-array>] [--prompt <text>] [--allowed-variables <csv>] [--default-length <concise|standard|detailed>] [--favorite | --no-favorite] [--dry-run] [--expected-version <token>] [--operation-id <id>] [flags]",
    ],
    arguments: [
      "<template-id>  Custom summary template ID from teamhub meetings templates list.",
    ],
    options: {
      "--name-en": {
        description: "Updated English display name (1-120 characters).",
        rejectLeadingHyphen: "separate-token",
      },
      "--name-zh-cn": {
        description:
          "Updated Simplified Chinese display name (0-120 characters).",
        rejectLeadingHyphen: "separate-token",
      },
      "--description-en": {
        description: "Updated English description (0-500 characters).",
        rejectLeadingHyphen: "separate-known-flag",
      },
      "--description-zh-cn": {
        description:
          "Updated Simplified Chinese description (0-500 characters).",
        rejectLeadingHyphen: "separate-known-flag",
      },
      "--sections-json": {
        description:
          "Updated JSON array of up to 12 section objects ({key, heading_en, heading_zh_cn?, guidance?}).",
        json: "sections_json",
        rejectLeadingHyphen: "separate-known-flag",
      },
      "--prompt": {
        description: "Updated custom prompt instructions (0-4000 characters).",
        rejectLeadingHyphen: "separate-known-flag",
      },
      "--allowed-variables": {
        description: `Updated comma-separated allowlisted placeholders (${ALLOWED_TEMPLATE_VARIABLES.join(", ")}).`,
        rejectLeadingHyphen: "separate-known-flag",
      },
      "--default-length": {
        description:
          "Updated default length mode: concise, standard, or detailed.",
        rejectLeadingHyphen: true,
      },
      "--favorite": {
        description:
          "Pin this template as a favorite (mutually exclusive with --no-favorite).",
        boolean: true,
      },
      "--no-favorite": {
        description:
          "Unpin this template from favorites (mutually exclusive with --favorite).",
        boolean: true,
      },
      ...dryRunCommandOptions,
    },
    examples: [
      'teamhub meetings templates update mstpl_01 --name-en "Updated Sync" --dry-run --json',
      "teamhub meetings templates update mstpl_01 --default-length detailed --expected-version mtpl1:mstpl_01:0123456789abcdef --json",
    ],
    notes: [
      "AnotherMe-only Tier B write backed by PATCH /api/agent/v1/meetings/templates/{templateId} (updateAgentMeetingTemplate).",
      "Built-in templates fail closed with HTTP 403 operation_forbidden; supports --dry-run, --expected-version (mtpl1:...), and --operation-id.",
    ],
    inputSchema: {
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
        name_en: {
          type: "string",
          minLength: 1,
          maxLength: MAX_TEMPLATE_NAME_RUNES,
        },
        name_zh_cn: { type: "string", maxLength: MAX_TEMPLATE_NAME_RUNES },
        description_en: {
          type: "string",
          maxLength: MAX_TEMPLATE_DESCRIPTION_RUNES,
        },
        description_zh_cn: {
          type: "string",
          maxLength: MAX_TEMPLATE_DESCRIPTION_RUNES,
        },
        sections_json: {
          type: "array",
          maxItems: MAX_TEMPLATE_SECTIONS,
          items: meetingTemplateSectionSchema,
        },
        prompt: { type: "string", maxLength: MAX_TEMPLATE_PROMPT_RUNES },
        allowed_variables: {
          type: "array",
          maxItems: ALLOWED_TEMPLATE_VARIABLES.length,
          items: { enum: [...ALLOWED_TEMPLATE_VARIABLES] },
        },
        default_length: { enum: [...ALLOWED_LENGTH_MODES] },
        favorite: { type: "boolean", const: true },
        no_favorite: { type: "boolean", const: true },
        ...dryRunInputSchemaProperties,
      },
    },
    outputSchema: withDryRunOutputSchema(meetingSummaryTemplateOutputSchema),
    async normalize(args) {
      assertPositionals(args, 1);
      const templateId = parseTemplateIdValue(
        args.positionals[0]!,
        "template_id",
        false,
      );
      const favOn = hasFlag(args, "--favorite");
      const favOff = hasFlag(args, "--no-favorite");
      if (favOn && favOff) {
        throw conflictingFlags(["--favorite", "--no-favorite"]);
      }
      const isFavorite = favOn ? true : favOff ? false : undefined;

      const rawNameEn = option(args, "--name-en");
      const nameEn =
        rawNameEn !== undefined
          ? parseBoundedText(
              rawNameEn,
              "--name-en",
              MAX_TEMPLATE_NAME_RUNES,
              false,
            )
          : undefined;
      const rawNameZh = option(args, "--name-zh-cn");
      const nameZhCn =
        rawNameZh !== undefined
          ? parseBoundedText(
              rawNameZh,
              "--name-zh-cn",
              MAX_TEMPLATE_NAME_RUNES,
              true,
            )
          : undefined;
      const rawDescEn = option(args, "--description-en");
      const descEn =
        rawDescEn !== undefined
          ? parseBoundedText(
              rawDescEn,
              "--description-en",
              MAX_TEMPLATE_DESCRIPTION_RUNES,
              true,
            )
          : undefined;
      const rawDescZh = option(args, "--description-zh-cn");
      const descZh =
        rawDescZh !== undefined
          ? parseBoundedText(
              rawDescZh,
              "--description-zh-cn",
              MAX_TEMPLATE_DESCRIPTION_RUNES,
              true,
            )
          : undefined;
      const rawSections = option(args, "--sections-json");
      const sections =
        rawSections !== undefined
          ? parseSectionsJsonFlag(rawSections)
          : undefined;
      const rawPrompt = option(args, "--prompt");
      const promptInstructions =
        rawPrompt !== undefined
          ? parseBoundedText(
              rawPrompt,
              "--prompt",
              MAX_TEMPLATE_PROMPT_RUNES,
              true,
            )
          : undefined;
      const rawVars = option(args, "--allowed-variables");
      const allowedVariables =
        rawVars !== undefined
          ? parseAllowedVariablesCsv(rawVars, "--allowed-variables")
          : undefined;
      const rawLength = option(args, "--default-length");
      const defaultLengthMode =
        rawLength !== undefined
          ? parseLengthModeFlag(rawLength, "--default-length")
          : undefined;

      if (
        nameEn === undefined &&
        nameZhCn === undefined &&
        descEn === undefined &&
        descZh === undefined &&
        sections === undefined &&
        promptInstructions === undefined &&
        allowedVariables === undefined &&
        defaultLengthMode === undefined &&
        isFavorite === undefined
      ) {
        throw invalidInput(
          "Specify at least one template field to update (--name-en, --name-zh-cn, --description-en, --description-zh-cn, --sections-json, --prompt, --allowed-variables, --default-length, --favorite, or --no-favorite).",
          [
            inputIssue(
              "template",
              "missing",
              "specify at least one field to update.",
            ),
          ],
        );
      }

      const dryRunFlags = parseDryRunFlags(args);
      return {
        input: {
          template_id: templateId,
          ...(nameEn !== undefined ? { name_en: nameEn } : {}),
          ...(nameZhCn !== undefined ? { name_zh_cn: nameZhCn } : {}),
          ...(descEn !== undefined ? { description_en: descEn } : {}),
          ...(descZh !== undefined ? { description_zh_cn: descZh } : {}),
          ...(sections !== undefined ? { sections } : {}),
          ...(promptInstructions !== undefined
            ? { prompt_instructions: promptInstructions }
            : {}),
          ...(allowedVariables !== undefined
            ? { allowed_variables: allowedVariables }
            : {}),
          ...(defaultLengthMode !== undefined
            ? { default_length_mode: defaultLengthMode }
            : {}),
          ...(isFavorite !== undefined ? { is_favorite: isFavorite } : {}),
          ...dryRunFlags,
        },
      };
    },
    async execute(input, { client, operationId }) {
      const templateId = readOptionalString(input, "template_id")!;
      const body: MeetingApiComponents["schemas"]["AgentMeetingSummaryTemplateUpdateRequest"] =
        {
          ...(readOptionalString(input, "name_en") !== undefined
            ? { name_en: readOptionalString(input, "name_en") }
            : {}),
          ...(readOptionalString(input, "name_zh_cn") !== undefined
            ? { name_zh_cn: readOptionalString(input, "name_zh_cn") }
            : {}),
          ...(readOptionalString(input, "description_en") !== undefined
            ? { description_en: readOptionalString(input, "description_en") }
            : {}),
          ...(readOptionalString(input, "description_zh_cn") !== undefined
            ? {
                description_zh_cn: readOptionalString(
                  input,
                  "description_zh_cn",
                ),
              }
            : {}),
          ...(Array.isArray(input.sections)
            ? { sections: input.sections as TemplateSection[] }
            : {}),
          ...(readOptionalString(input, "prompt_instructions") !== undefined
            ? {
                prompt_instructions: readOptionalString(
                  input,
                  "prompt_instructions",
                ),
              }
            : {}),
          ...(readOptionalStringArray(input, "allowed_variables") !== undefined
            ? {
                allowed_variables: readOptionalStringArray(
                  input,
                  "allowed_variables",
                ),
              }
            : {}),
          ...(readOptionalString(input, "default_length_mode") !== undefined
            ? {
                default_length_mode: readOptionalString(
                  input,
                  "default_length_mode",
                ) as LengthMode,
              }
            : {}),
          ...(readOptionalBoolean(input, "is_favorite") !== undefined
            ? { is_favorite: readOptionalBoolean(input, "is_favorite") }
            : {}),
          ...(readOptionalBoolean(input, "dry_run") === true
            ? { dry_run: true }
            : {}),
          ...(readOptionalString(input, "expected_state_version") !== undefined
            ? {
                expected_state_version: readOptionalString(
                  input,
                  "expected_state_version",
                ),
              }
            : {}),
          ...(operationId ? { operation_id: operationId } : {}),
        };
      return await teamHubData(
        client.api.PATCH("/api/agent/v1/meetings/templates/{templateId}", {
          params: { path: { templateId } },
          body,
          headers: operationHeaders(operationId),
        }),
      );
    },
    render: renderMeetingTemplateUpdate,
  },
];
