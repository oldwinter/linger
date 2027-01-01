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
  missingFlag,
} from "./input-issues.js";
import {
  renderMeetingPreferences,
  renderMeetingPreferencesSet,
  renderMeetingSeriesDefaultDelete,
  renderMeetingSeriesDefaultSet,
} from "./meeting-template-formatters.js";
import {
  ALLOWED_LENGTH_MODES,
  ALLOWED_TEMPLATE_VARIABLES,
  CALENDAR_SERIES_ID_PATTERN,
  MAX_AUTO_FORMAT_INSTRUCTION_RUNES,
  MAX_SPEAKER_DISPLAY_NAME_RUNES,
  MAX_WIKI_CONTACT_ID_RUNES,
  MEETINGS_WORKSPACE_UNAVAILABLE_IN_TASK,
  SPEAKER_ID_PATTERN,
  TEMPLATE_ID_PATTERN,
  meetingSeriesDefaultDeleteResultOutputSchema,
  meetingSeriesTemplateDefaultOutputSchema,
  meetingWorkspacePreferencesOutputSchema,
} from "./meeting-template-schemas.js";

type LengthMode =
  MeetingApiComponents["schemas"]["AgentMeetingSummaryLengthMode"];

const LENGTH_MODE_SET = new Set<string>(ALLOWED_LENGTH_MODES);
const ALLOWED_VAR_SET = new Set<string>(ALLOWED_TEMPLATE_VARIABLES);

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

export function parseTemplateIdValue(
  raw: string,
  sourceLabel: string,
  isFlag: boolean,
): string {
  if (raw.includes("\0")) {
    throw isFlag
      ? invalidFlag(sourceLabel, "invalid_value", "must not contain NUL bytes.")
      : invalidInput(`${sourceLabel} must not contain NUL bytes.`, [
          inputIssue(
            sourceLabel,
            "invalid_value",
            "must not contain NUL bytes.",
          ),
        ]);
  }
  const trimmed = raw.trim();
  if (!trimmed || trimmed !== raw || !TEMPLATE_ID_PATTERN.test(trimmed)) {
    const detail =
      "must be 1 to 128 ASCII letters, digits, underscores, or hyphens starting with a letter or digit.";
    throw isFlag
      ? invalidFlag(sourceLabel, "invalid_value", detail)
      : invalidInput(`Provide a valid ${sourceLabel}.`, [
          inputIssue(sourceLabel, "invalid_value", detail),
        ]);
  }
  return trimmed;
}

export function parseCalendarSeriesIdPositional(raw: string): string {
  if (
    raw.includes("\0") ||
    raw.includes("..") ||
    raw !== raw.trim() ||
    !CALENDAR_SERIES_ID_PATTERN.test(raw)
  ) {
    throw invalidInput(
      "Provide a valid 1-256 character calendar_series_id without whitespace or path traversal.",
      [
        inputIssue(
          "calendar_series_id",
          "invalid_value",
          "must be 1 to 256 safe ASCII identifier characters without '..' or path separators.",
        ),
      ],
    );
  }
  return raw;
}

export function parseLengthModeFlag(raw: string, flagName: string): LengthMode {
  if (raw.includes("\0")) {
    throw invalidFlag(flagName, "invalid_value", "must not contain NUL bytes.");
  }
  const trimmed = raw.trim();
  if (!LENGTH_MODE_SET.has(trimmed)) {
    throw invalidFlag(
      flagName,
      "invalid_value",
      "must be one of: concise, standard, detailed.",
    );
  }
  return trimmed as LengthMode;
}

export function parseAllowedVariablesCsv(
  raw: string,
  flagName: string,
): string[] {
  if (raw.includes("\0")) {
    throw invalidFlag(flagName, "invalid_value", "must not contain NUL bytes.");
  }
  const trimmed = raw.trim();
  if (trimmed === "") {
    return [];
  }
  const parts = trimmed.split(",");
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of parts) {
    const item = part.trim();
    if (!item || !ALLOWED_VAR_SET.has(item)) {
      throw invalidFlag(
        flagName,
        "invalid_value",
        `must contain only allowlisted variable names: ${ALLOWED_TEMPLATE_VARIABLES.join(", ")}.`,
      );
    }
    if (!seen.has(item)) {
      seen.add(item);
      out.push(item);
    }
  }
  return out;
}

function parseBoundedTextFlag(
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

export const meetingPreferencesCommandDefinitions: readonly CommandDefinition[] =
  [
    {
      command: ["meetings", "preferences", "get"],
      toolName: "meetings_preferences_get",
      description:
        "Read your Sponsor's Meeting Workspace preferences (auto-summarize, default template/length, Auto format, and self speaker profile).",
      readOnly: true,
      tier: "A",
      schema: true,
      operationId: false,
      unavailableInTask: MEETINGS_WORKSPACE_UNAVAILABLE_IN_TASK,
      discoveryTags: [
        "meetings",
        "preferences",
        "settings",
        "auto-summarize",
        "default-template",
        "anarlog",
        "read",
      ],
      discoveryAliases: [
        "get meeting preferences",
        "meeting workspace settings",
        "auto summarize setting",
        "default meeting template",
      ],
      usage: ["[flags]"],
      arguments: [],
      options: {},
      examples: ["teamhub meetings preferences get --json"],
      notes: [
        "AnotherMe-only Tier A read backed by GET /api/agent/v1/meetings/preferences (getAgentMeetingPreferences) with Cache-Control: no-store.",
        "Returns state_version (mpref1:...) for optimistic-locking updates via teamhub meetings preferences set.",
      ],
      inputSchema: {
        type: "object",
        additionalProperties: false,
        properties: {},
      },
      outputSchema: meetingWorkspacePreferencesOutputSchema,
      async normalize(args) {
        assertPositionals(args, 0);
        return { input: {} };
      },
      async execute(_input, { client }) {
        return await teamHubData(
          client.api.GET("/api/agent/v1/meetings/preferences", {}),
        );
      },
      render: renderMeetingPreferences,
    },
    {
      command: ["meetings", "preferences", "set"],
      toolName: "meetings_preferences_set",
      description:
        "Update your Sponsor's Meeting Workspace preferences with optimistic-concurrency and dry-run planning.",
      readOnly: false,
      approval: "allow",
      tier: "B",
      schema: true,
      operationId: true,
      unavailableInTask: MEETINGS_WORKSPACE_UNAVAILABLE_IN_TASK,
      discoveryTags: [
        "meetings",
        "preferences",
        "settings",
        "auto-summarize",
        "default-template",
        "auto-format",
        "anarlog",
        "update",
      ],
      discoveryAliases: [
        "update meeting preferences",
        "set default meeting template",
        "configure auto summarize",
        "set meeting summary length",
      ],
      usage: [
        "[--auto-summarize | --no-auto-summarize] [--default-template <id>] [--default-length <concise|standard|detailed>] [--auto-format-instructions <text> [--auto-format-variables <csv>]] [--self-display-name <name>] [--self-speaker-id <id>] [--self-wiki-contact-id <id>] [--clear-self-speaker-profile] [--dry-run] [--expected-version <token>] [--operation-id <id>] [flags]",
      ],
      arguments: [],
      options: {
        "--auto-summarize": {
          description:
            "Enable automatic post-meeting summarization (mutually exclusive with --no-auto-summarize).",
          boolean: true,
        },
        "--no-auto-summarize": {
          description:
            "Disable automatic post-meeting summarization (mutually exclusive with --auto-summarize).",
          boolean: true,
        },
        "--default-template": {
          description:
            "Default summary template ID (built-in slug such as auto/one_on_one or custom template ID).",
          rejectLeadingHyphen: true,
        },
        "--default-length": {
          description:
            "Default summary length mode: concise, standard, or detailed.",
          rejectLeadingHyphen: true,
        },
        "--auto-format-instructions": {
          description:
            "Custom Auto-template formatting instructions (0-2000 characters; empty string clears instructions).",
          rejectLeadingHyphen: "separate-known-flag",
        },
        "--auto-format-variables": {
          description:
            "Comma-separated allowlisted {{variable}} names permitted in --auto-format-instructions.",
          rejectLeadingHyphen: "separate-known-flag",
        },
        "--self-display-name": {
          description:
            "Default display name for your Sponsor's self speaker profile (0-120 characters).",
          rejectLeadingHyphen: "separate-token",
        },
        "--self-speaker-id": {
          description:
            "Default diarized speaker_id for your Sponsor's self speaker profile (e.g. speaker_0).",
          rejectLeadingHyphen: true,
        },
        "--self-wiki-contact-id": {
          description:
            "Personal Wiki contact page key linked to your Sponsor's self speaker profile.",
          rejectLeadingHyphen: true,
        },
        "--clear-self-speaker-profile": {
          description:
            "Clear the stored self speaker profile (mutually exclusive with --self-* flags).",
          boolean: true,
        },
        ...dryRunCommandOptions,
      },
      examples: [
        "teamhub meetings preferences set --default-template decisions_actions --default-length concise --dry-run --json",
        "teamhub meetings preferences set --no-auto-summarize --expected-version mpref1:0123456789abcdef --json",
      ],
      notes: [
        "AnotherMe-only Tier B write backed by PUT /api/agent/v1/meetings/preferences (updateAgentMeetingPreferences).",
        "Supports Plan -> Verify -> Apply via --dry-run, --expected-version (mpref1:...), and --operation-id.",
      ],
      inputSchema: {
        type: "object",
        additionalProperties: false,
        properties: {
          auto_summarize: { type: "boolean", const: true },
          no_auto_summarize: { type: "boolean", const: true },
          default_template: {
            type: "string",
            minLength: 1,
            maxLength: 128,
            pattern: TEMPLATE_ID_PATTERN.source,
          },
          default_length: { enum: [...ALLOWED_LENGTH_MODES] },
          auto_format_instructions: {
            type: "string",
            maxLength: MAX_AUTO_FORMAT_INSTRUCTION_RUNES,
          },
          auto_format_variables: {
            type: "array",
            maxItems: ALLOWED_TEMPLATE_VARIABLES.length,
            items: { enum: [...ALLOWED_TEMPLATE_VARIABLES] },
          },
          self_display_name: {
            type: "string",
            maxLength: MAX_SPEAKER_DISPLAY_NAME_RUNES,
          },
          self_speaker_id: {
            type: "string",
            maxLength: 64,
            pattern: SPEAKER_ID_PATTERN.source,
          },
          self_wiki_contact_id: {
            type: "string",
            maxLength: MAX_WIKI_CONTACT_ID_RUNES,
          },
          clear_self_speaker_profile: { type: "boolean", const: true },
          ...dryRunInputSchemaProperties,
        },
      },
      outputSchema: withDryRunOutputSchema(
        meetingWorkspacePreferencesOutputSchema,
      ),
      async normalize(args) {
        assertPositionals(args, 0);
        const autoOn = hasFlag(args, "--auto-summarize");
        const autoOff = hasFlag(args, "--no-auto-summarize");
        if (autoOn && autoOff) {
          throw conflictingFlags(["--auto-summarize", "--no-auto-summarize"]);
        }
        const autoSummarize = autoOn ? true : autoOff ? false : undefined;

        const rawTemplate = option(args, "--default-template");
        const defaultTemplate =
          rawTemplate !== undefined
            ? parseTemplateIdValue(rawTemplate, "--default-template", true)
            : undefined;

        const rawLength = option(args, "--default-length");
        const defaultLength =
          rawLength !== undefined
            ? parseLengthModeFlag(rawLength, "--default-length")
            : undefined;

        const rawAutoInstr = option(args, "--auto-format-instructions");
        const rawAutoVars = option(args, "--auto-format-variables");
        if (rawAutoVars !== undefined && rawAutoInstr === undefined) {
          throw missingFlag(["--auto-format-instructions"]);
        }
        const autoFormatInstructions =
          rawAutoInstr !== undefined
            ? parseBoundedTextFlag(
                rawAutoInstr,
                "--auto-format-instructions",
                MAX_AUTO_FORMAT_INSTRUCTION_RUNES,
                true,
              )
            : undefined;
        const autoFormatVariables =
          rawAutoVars !== undefined
            ? parseAllowedVariablesCsv(rawAutoVars, "--auto-format-variables")
            : rawAutoInstr !== undefined
              ? []
              : undefined;

        const clearSelf = hasFlag(args, "--clear-self-speaker-profile");
        const rawSelfName = option(args, "--self-display-name");
        const rawSelfSpeaker = option(args, "--self-speaker-id");
        const rawSelfWiki = option(args, "--self-wiki-contact-id");
        const hasAnySelf =
          rawSelfName !== undefined ||
          rawSelfSpeaker !== undefined ||
          rawSelfWiki !== undefined;
        if (clearSelf && hasAnySelf) {
          throw conflictingFlags([
            "--clear-self-speaker-profile",
            ...(rawSelfName !== undefined ? ["--self-display-name"] : []),
            ...(rawSelfSpeaker !== undefined ? ["--self-speaker-id"] : []),
            ...(rawSelfWiki !== undefined ? ["--self-wiki-contact-id"] : []),
          ]);
        }
        const selfDisplayName =
          rawSelfName !== undefined
            ? parseBoundedTextFlag(
                rawSelfName,
                "--self-display-name",
                MAX_SPEAKER_DISPLAY_NAME_RUNES,
                true,
              )
            : undefined;
        let selfSpeakerId: string | undefined;
        if (rawSelfSpeaker !== undefined) {
          const trimmed = rawSelfSpeaker.trim();
          if (
            rawSelfSpeaker.includes("\0") ||
            (trimmed !== "" && !SPEAKER_ID_PATTERN.test(trimmed))
          ) {
            throw invalidFlag(
              "--self-speaker-id",
              "invalid_value",
              "must be 1 to 64 lowercase letters, digits, underscores, or hyphens.",
            );
          }
          selfSpeakerId = trimmed;
        }
        const selfWikiContactId =
          rawSelfWiki !== undefined
            ? parseBoundedTextFlag(
                rawSelfWiki,
                "--self-wiki-contact-id",
                MAX_WIKI_CONTACT_ID_RUNES,
                true,
              )
            : undefined;

        if (
          autoSummarize === undefined &&
          defaultTemplate === undefined &&
          defaultLength === undefined &&
          autoFormatInstructions === undefined &&
          !hasAnySelf &&
          !clearSelf
        ) {
          throw invalidInput(
            "Specify at least one preference field to update (--auto-summarize, --no-auto-summarize, --default-template, --default-length, --auto-format-instructions, --self-*, or --clear-self-speaker-profile).",
            [
              inputIssue(
                "preferences",
                "missing",
                "specify at least one preference field to change.",
              ),
            ],
          );
        }

        const dryRunFlags = parseDryRunFlags(args);
        return {
          input: {
            ...(autoSummarize !== undefined
              ? { auto_summarize_meetings: autoSummarize }
              : {}),
            ...(defaultTemplate !== undefined
              ? { default_template_id: defaultTemplate }
              : {}),
            ...(defaultLength !== undefined
              ? { default_length_mode: defaultLength }
              : {}),
            ...(autoFormatInstructions !== undefined
              ? {
                  auto_format_instructions: autoFormatInstructions,
                  auto_format_variables: autoFormatVariables ?? [],
                }
              : {}),
            ...(hasAnySelf
              ? {
                  self_speaker_profile: {
                    ...(selfDisplayName !== undefined
                      ? { display_name: selfDisplayName }
                      : {}),
                    ...(selfSpeakerId !== undefined
                      ? { default_speaker_id: selfSpeakerId }
                      : {}),
                    ...(selfWikiContactId !== undefined
                      ? { wiki_contact_id: selfWikiContactId }
                      : {}),
                  },
                }
              : {}),
            ...(clearSelf ? { clear_self_speaker_profile: true } : {}),
            ...dryRunFlags,
          },
        };
      },
      async execute(input, { client, operationId }) {
        const autoSummarize = readOptionalBoolean(
          input,
          "auto_summarize_meetings",
        );
        const defaultTemplate = readOptionalString(
          input,
          "default_template_id",
        );
        const defaultLength = readOptionalString(
          input,
          "default_length_mode",
        ) as LengthMode | undefined;
        const autoFormatInstr = readOptionalString(
          input,
          "auto_format_instructions",
        );
        const autoFormatVars = readOptionalStringArray(
          input,
          "auto_format_variables",
        );
        const selfProfile =
          input.self_speaker_profile &&
          typeof input.self_speaker_profile === "object"
            ? (input.self_speaker_profile as MeetingApiComponents["schemas"]["AgentMeetingSelfSpeakerProfile"])
            : undefined;
        const clearSelf = readOptionalBoolean(
          input,
          "clear_self_speaker_profile",
        );
        const body: MeetingApiComponents["schemas"]["AgentMeetingWorkspacePreferencesUpdateRequest"] =
          {
            ...(autoSummarize !== undefined
              ? { auto_summarize_meetings: autoSummarize }
              : {}),
            ...(defaultTemplate !== undefined
              ? { default_template_id: defaultTemplate }
              : {}),
            ...(defaultLength !== undefined
              ? { default_length_mode: defaultLength }
              : {}),
            ...(autoFormatInstr !== undefined
              ? {
                  auto_format_preference: {
                    instructions: autoFormatInstr,
                    variables: autoFormatVars ?? [],
                  },
                }
              : {}),
            ...(selfProfile !== undefined
              ? { self_speaker_profile: selfProfile }
              : {}),
            ...(clearSelf === true ? { clear_self_speaker_profile: true } : {}),
            ...(readOptionalBoolean(input, "dry_run") === true
              ? { dry_run: true }
              : {}),
            ...(readOptionalString(input, "expected_state_version") !==
            undefined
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
          client.api.PUT("/api/agent/v1/meetings/preferences", {
            body,
            headers: operationHeaders(operationId),
          }),
        );
      },
      render: renderMeetingPreferencesSet,
    },
    {
      command: ["meetings", "series-defaults", "set"],
      toolName: "meetings_series_defaults_set",
      description:
        "Set the default summary template and optional length mode for a recurring calendar series.",
      readOnly: false,
      approval: "allow",
      tier: "B",
      schema: true,
      operationId: true,
      unavailableInTask: MEETINGS_WORKSPACE_UNAVAILABLE_IN_TASK,
      discoveryTags: [
        "meetings",
        "series",
        "series-defaults",
        "calendar",
        "recurring",
        "template",
        "anarlog",
        "set",
      ],
      discoveryAliases: [
        "set recurring meeting template",
        "bind series default template",
        "calendar series template override",
      ],
      usage: [
        "<calendar-series-id> --template <template-id> [--length <concise|standard|detailed>] [--dry-run] [--expected-version <token>] [--operation-id <id>] [flags]",
      ],
      arguments: [
        "<calendar-series-id>  Recurring calendar series ID (1-256 safe ASCII characters).",
      ],
      options: {
        "--template": {
          description:
            "Built-in or custom summary template ID to apply by default for this series.",
          rejectLeadingHyphen: true,
        },
        "--length": {
          description:
            "Optional summary length mode override: concise, standard, or detailed.",
          rejectLeadingHyphen: true,
        },
        ...dryRunCommandOptions,
      },
      examples: [
        "teamhub meetings series-defaults set cal_weekly_eng --template decisions_actions --length concise --dry-run --json",
        "teamhub meetings series-defaults set cal_weekly_eng --template one_on_one --json",
      ],
      notes: [
        "AnotherMe-only Tier B write backed by PUT /api/agent/v1/meetings/series-defaults/{calendarSeriesId} (setAgentMeetingSeriesDefault).",
        "Supports Plan -> Verify -> Apply via --dry-run, --expected-version (mser1:...), and --operation-id.",
      ],
      inputSchema: {
        type: "object",
        additionalProperties: false,
        required: ["calendar_series_id", "template"],
        properties: {
          calendar_series_id: {
            type: "string",
            minLength: 1,
            maxLength: 256,
            pattern: CALENDAR_SERIES_ID_PATTERN.source,
          },
          template: {
            type: "string",
            minLength: 1,
            maxLength: 128,
            pattern: TEMPLATE_ID_PATTERN.source,
          },
          length: { enum: [...ALLOWED_LENGTH_MODES] },
          ...dryRunInputSchemaProperties,
        },
      },
      outputSchema: withDryRunOutputSchema(
        meetingSeriesTemplateDefaultOutputSchema,
      ),
      async normalize(args) {
        assertPositionals(args, 1);
        const calendarSeriesId = parseCalendarSeriesIdPositional(
          args.positionals[0]!,
        );
        const templateId = parseTemplateIdValue(
          requiredOption(args, "--template"),
          "--template",
          true,
        );
        const rawLength = option(args, "--length");
        const lengthMode =
          rawLength !== undefined
            ? parseLengthModeFlag(rawLength, "--length")
            : undefined;
        const dryRunFlags = parseDryRunFlags(args);
        return {
          input: {
            calendar_series_id: calendarSeriesId,
            template_id: templateId,
            ...(lengthMode !== undefined ? { length_mode: lengthMode } : {}),
            ...dryRunFlags,
          },
        };
      },
      async execute(input, { client, operationId }) {
        const calendarSeriesId = readOptionalString(
          input,
          "calendar_series_id",
        )!;
        const templateId = readOptionalString(input, "template_id")!;
        const lengthMode = readOptionalString(input, "length_mode") as
          | LengthMode
          | undefined;
        const body: MeetingApiComponents["schemas"]["AgentMeetingSeriesDefaultSetRequest"] =
          {
            template_id: templateId,
            ...(lengthMode !== undefined ? { length_mode: lengthMode } : {}),
            ...(readOptionalBoolean(input, "dry_run") === true
              ? { dry_run: true }
              : {}),
            ...(readOptionalString(input, "expected_state_version") !==
            undefined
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
          client.api.PUT(
            "/api/agent/v1/meetings/series-defaults/{calendarSeriesId}",
            {
              params: { path: { calendarSeriesId } },
              body,
              headers: operationHeaders(operationId),
            },
          ),
        );
      },
      render: renderMeetingSeriesDefaultSet,
    },
    {
      command: ["meetings", "series-defaults", "delete"],
      toolName: "meetings_series_defaults_delete",
      description:
        "Remove the custom summary template override for a recurring calendar series.",
      readOnly: false,
      approval: "allow",
      tier: "B",
      schema: true,
      operationId: true,
      unavailableInTask: MEETINGS_WORKSPACE_UNAVAILABLE_IN_TASK,
      discoveryTags: [
        "meetings",
        "series",
        "series-defaults",
        "calendar",
        "recurring",
        "delete",
        "remove",
        "anarlog",
      ],
      discoveryAliases: [
        "delete recurring meeting template default",
        "remove series template override",
        "clear calendar series default",
      ],
      usage: [
        "<calendar-series-id> [--dry-run] [--expected-version <token>] [--operation-id <id>] [flags]",
      ],
      arguments: [
        "<calendar-series-id>  Recurring calendar series ID whose override should be removed.",
      ],
      options: {
        ...dryRunCommandOptions,
      },
      examples: [
        "teamhub meetings series-defaults delete cal_weekly_eng --dry-run --json",
        "teamhub meetings series-defaults delete cal_weekly_eng --json",
      ],
      notes: [
        "AnotherMe-only Tier B write backed by DELETE /api/agent/v1/meetings/series-defaults/{calendarSeriesId} (deleteAgentMeetingSeriesDefault).",
        "Supports Plan -> Verify -> Apply via --dry-run, --expected-version (mser1:...), and --operation-id.",
      ],
      inputSchema: {
        type: "object",
        additionalProperties: false,
        required: ["calendar_series_id"],
        properties: {
          calendar_series_id: {
            type: "string",
            minLength: 1,
            maxLength: 256,
            pattern: CALENDAR_SERIES_ID_PATTERN.source,
          },
          ...dryRunInputSchemaProperties,
        },
      },
      outputSchema: withDryRunOutputSchema(
        meetingSeriesDefaultDeleteResultOutputSchema,
      ),
      async normalize(args) {
        assertPositionals(args, 1);
        const calendarSeriesId = parseCalendarSeriesIdPositional(
          args.positionals[0]!,
        );
        const dryRunFlags = parseDryRunFlags(args);
        return {
          input: {
            calendar_series_id: calendarSeriesId,
            ...dryRunFlags,
          },
        };
      },
      async execute(input, { client, operationId }) {
        const calendarSeriesId = readOptionalString(
          input,
          "calendar_series_id",
        )!;
        const body: MeetingApiComponents["schemas"]["AgentMeetingSeriesDefaultDeleteRequest"] =
          {
            ...(readOptionalBoolean(input, "dry_run") === true
              ? { dry_run: true }
              : {}),
            ...(readOptionalString(input, "expected_state_version") !==
            undefined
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
          client.api.DELETE(
            "/api/agent/v1/meetings/series-defaults/{calendarSeriesId}",
            {
              params: { path: { calendarSeriesId } },
              ...(Object.keys(body).length > 0 ? { body } : {}),
              headers: operationHeaders(operationId),
            },
          ),
        );
      },
      render: renderMeetingSeriesDefaultDelete,
    },
  ];
