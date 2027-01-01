import type { components as MeetingApiComponents } from "@linger/wire-contracts/teamhub-agent-api/types";
import type {
  CommandArguments,
  CommandDefinition,
} from "./command-definition.js";
import { assertPositionals, option } from "./command-input.js";
import { pendingConfirmationOutputSchema } from "./confirmation-contract.js";
import {
  dryRunCommandOptions,
  dryRunInputSchemaProperties,
  parseDryRunFlags,
  withDryRunOutputSchema,
} from "./dry-run-contract.js";
import { operationHeaders, teamHubData } from "./http-client.js";
import { conflictingFlags, invalidFlag, missingFlag } from "./input-issues.js";
import { parseTemplateIdValue } from "./meeting-preferences-commands.js";
import {
  renderMeetingTemplateDelete,
  renderMeetingTemplateFavorite,
} from "./meeting-template-formatters.js";
import {
  MAX_RATIONALE_RUNES,
  MEETINGS_WORKSPACE_UNAVAILABLE_IN_TASK,
  TEMPLATE_ID_PATTERN,
  meetingSummaryTemplateOutputSchema,
  meetingTemplateFavoriteInputSchema,
} from "./meeting-template-schemas.js";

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

function parseOptionalRationale(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  if (raw.includes("\0")) {
    throw invalidFlag(
      "--rationale",
      "invalid_value",
      "must not contain NUL bytes.",
    );
  }
  const trimmed = raw.trim();
  const len = [...trimmed].length;
  if (len === 0 || len > MAX_RATIONALE_RUNES) {
    throw invalidFlag(
      "--rationale",
      "out_of_range",
      `must be 1 to ${MAX_RATIONALE_RUNES} characters.`,
    );
  }
  return trimmed;
}

export const meetingTemplateActionCommandDefinitions: readonly CommandDefinition[] =
  [
    {
      command: ["meetings", "templates", "delete"],
      toolName: "meetings_templates_delete",
      description:
        "Request permanent deletion of an owner-scoped custom meeting summary template behind a Sponsor confirmation card (Tier C, exits with code 6).",
      readOnly: false,
      approval: "confirm",
      tier: "C",
      schema: true,
      operationId: true,
      unavailableInTask: MEETINGS_WORKSPACE_UNAVAILABLE_IN_TASK,
      discoveryTags: [
        "meetings",
        "templates",
        "summary",
        "delete",
        "remove",
        "custom",
        "anarlog",
      ],
      discoveryAliases: [
        "delete meeting template",
        "remove custom summary template",
        "permanently delete summary template",
      ],
      usage: [
        "<template-id> [--rationale <reason>] [--dry-run] [--expected-version <token>] [--operation-id <id>] [flags]",
      ],
      arguments: [
        "<template-id>  Custom summary template ID to permanently delete (built-in templates cannot be deleted).",
      ],
      options: {
        "--rationale": {
          description:
            "Optional reason shown on the Sponsor's confirmation card (1-240 characters).",
          rejectLeadingHyphen: true,
        },
        ...dryRunCommandOptions,
      },
      examples: [
        "teamhub meetings templates delete mstpl_01 --dry-run --json",
        'teamhub meetings templates delete mstpl_01 --rationale "Retired quarterly format" --json',
      ],
      notes: [
        "AnotherMe-only Tier C action backed by DELETE /api/agent/v1/meetings/templates/{templateId} (deleteAgentMeetingTemplate).",
        "Requires explicit Sponsor approval on a cli_action_confirmation card (action_code: meetings.templates.delete, exits with code 6).",
        "Use --dry-run to inspect cascading preference/series-default cleanup and expected_state_version (mtpl1:...) without opening a card (exits with code 0).",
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
          rationale: {
            type: "string",
            minLength: 1,
            maxLength: MAX_RATIONALE_RUNES,
          },
          ...dryRunInputSchemaProperties,
        },
      },
      outputSchema: withDryRunOutputSchema(pendingConfirmationOutputSchema),
      async normalize(args) {
        assertPositionals(args, 1);
        const templateId = parseTemplateIdValue(
          args.positionals[0]!,
          "template_id",
          false,
        );
        const rationale = parseOptionalRationale(option(args, "--rationale"));
        const dryRunFlags = parseDryRunFlags(args);
        return {
          input: {
            template_id: templateId,
            ...(rationale !== undefined ? { rationale } : {}),
            ...dryRunFlags,
          },
        };
      },
      async execute(input, { client, operationId }) {
        const templateId = readOptionalString(input, "template_id")!;
        const body: MeetingApiComponents["schemas"]["AgentMeetingSummaryTemplateDeleteRequest"] =
          {
            ...(readOptionalString(input, "rationale") !== undefined
              ? { rationale: readOptionalString(input, "rationale") }
              : {}),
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
          client.api.DELETE("/api/agent/v1/meetings/templates/{templateId}", {
            params: { path: { templateId } },
            ...(Object.keys(body).length > 0 ? { body } : {}),
            headers: operationHeaders(operationId),
          }),
        );
      },
      render: renderMeetingTemplateDelete,
    },
    {
      command: ["meetings", "templates", "favorite"],
      toolName: "meetings_templates_favorite",
      description:
        "Pin or unpin any built-in or custom meeting summary template as a favorite.",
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
        "favorite",
        "pin",
        "star",
        "anarlog",
      ],
      discoveryAliases: [
        "favorite meeting template",
        "pin summary template",
        "unpin summary template",
        "star meeting template",
      ],
      usage: [
        "<template-id> (--favorite | --no-favorite) [--dry-run] [--expected-version <token>] [--operation-id <id>] [flags]",
      ],
      arguments: [
        "<template-id>  Built-in or custom summary template ID to pin or unpin.",
      ],
      options: {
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
        "teamhub meetings templates favorite one_on_one --favorite --dry-run --json",
        "teamhub meetings templates favorite mstpl_01 --no-favorite --json",
      ],
      notes: [
        "AnotherMe-only Tier B write backed by PUT /api/agent/v1/meetings/templates/{templateId}/favorite (setAgentMeetingTemplateFavorite).",
        "Works on both built-in templates and owner custom templates; supports --dry-run, --expected-version (mtpl1:...), and --operation-id.",
      ],
      inputSchema: meetingTemplateFavoriteInputSchema,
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
        if (!favOn && !favOff) {
          throw missingFlag(["--favorite", "--no-favorite"]);
        }
        const dryRunFlags = parseDryRunFlags(args);
        return {
          input: {
            template_id: templateId,
            is_favorite: favOn,
            ...dryRunFlags,
          },
        };
      },
      async execute(input, { client, operationId }) {
        const templateId = readOptionalString(input, "template_id")!;
        const body: MeetingApiComponents["schemas"]["AgentMeetingSummaryTemplateFavoriteRequest"] =
          {
            is_favorite: readOptionalBoolean(input, "is_favorite") === true,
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
            "/api/agent/v1/meetings/templates/{templateId}/favorite",
            {
              params: { path: { templateId } },
              body,
              headers: operationHeaders(operationId),
            },
          ),
        );
      },
      render: renderMeetingTemplateFavorite,
    },
  ];
