import type { components as WidgetApiComponents } from "@linger/wire-contracts/teamhub-agent-api/types";
import type { CommandDefinition } from "./command-definition.js";
import {
  assertPositionals,
  oneOf,
  option,
  requiredOption,
} from "./command-input.js";
import { pendingConfirmationOutputSchema } from "./confirmation-contract.js";
import { displayText } from "./display-text.js";
import {
  dryRunCommandOptions,
  dryRunInputSchemaProperties,
  isDryRunPlanResult,
  parseDryRunFlags,
  renderDryRunPlan,
  withDryRunOutputSchema,
} from "./dry-run-contract.js";
import { operationHeaders, teamHubData } from "./http-client.js";
import {
  conflictingFlags,
  inputIssue,
  invalidFlag,
  invalidInput,
} from "./input-issues.js";

type WidgetJson = Record<string, unknown>;
type WidgetPreset = WidgetApiComponents["schemas"]["AgentWidgetSizePreset"];

const WIDGETS_UNAVAILABLE_IN_TASK =
  "Pinned widget mutations are unavailable inside a Task context; ask your Sponsor's AnotherMe in its Meta chat instead.";

const VALID_PRESETS = new Set<WidgetPreset>(["compact", "medium", "wide"]);

const widgetText = (value: unknown) =>
  displayText(value ?? "")
    .replace(/\s+/gu, " ")
    .trim();

function validateWidgetIdentifier(raw: string, field: string): string {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 128 || /\s/u.test(trimmed)) {
    throw invalidInput(
      `Provide a valid ${field} (1-128 non-whitespace chars).`,
      [
        inputIssue(
          field,
          "invalid_value",
          "must be 1 to 128 non-whitespace characters.",
        ),
      ],
    );
  }
  return trimmed;
}

function parseSummaryJsonFlag(
  raw: string | undefined,
): Record<string, unknown> | undefined {
  if (raw === undefined) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw invalidFlag(
      "--summary-json",
      "invalid_json",
      "Expected a valid JSON object for widget summary.",
    );
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw invalidFlag(
      "--summary-json",
      "invalid_type",
      "Expected a JSON object for widget summary.",
    );
  }
  return parsed as Record<string, unknown>;
}

function parseRationaleFlag(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (!trimmed || [...trimmed].length > 240) {
    throw invalidFlag(
      "--rationale",
      "out_of_range",
      "Widget confirmation rationale must be 1 to 240 characters.",
    );
  }
  return trimmed;
}

function renderWidgetList(result: WidgetJson): string {
  const items = Array.isArray(result.items)
    ? (result.items as WidgetJson[])
    : [];
  const header = `Pinned Widgets: ${items.length}/${widgetText(result.max_widgets)}  desktop_pinned=${widgetText(result.desktop_pinned_count)}/${widgetText(result.max_desktop_pinned)}`;
  if (items.length === 0) {
    return `${header}\nNo pinned widgets found.`;
  }
  const rows = [header];
  for (const w of items) {
    rows.push(
      `- ${widgetText(w.id)}  "${widgetText(w.title)}"  size=${widgetText(w.size_preset)}  desktop_pinned=${widgetText(w.desktop_pinned)}  html_bytes=${widgetText(w.html_bytes)}`,
    );
  }
  return rows.join("\n");
}

export const widgetsCommandDefinitions: readonly CommandDefinition[] = [
  {
    command: ["widgets", "list"],
    toolName: "widgets_list",
    description:
      "List your Sponsor's pinned live cards and Desktop floating pin capacity counts.",
    readOnly: true,
    tier: "A",
    schema: true,
    operationId: false,
    discoveryTags: [
      "widgets",
      "pinned-widgets",
      "list",
      "cards",
      "live-cards",
      "desktop",
      "dashboard",
    ],
    discoveryAliases: [
      "list pinned widgets",
      "show live cards",
      "pinned desktop widgets",
    ],
    usage: ["[--include-html] [flags]"],
    arguments: [],
    options: {
      "--include-html": {
        description:
          "Include each widget's raw html_fragment payload (omitted by default for compact context).",
        boolean: true,
      },
    },
    examples: [
      "teamhub widgets list --json",
      "teamhub widgets list --include-html --json",
    ],
    notes: [
      "Defaults to metadata + summary_json + html_bytes without raw HTML.",
    ],
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        include_html: { type: "boolean" },
      },
    },
    outputSchema: {
      type: "object",
      additionalProperties: false,
      required: [
        "items",
        "max_widgets",
        "max_desktop_pinned",
        "desktop_pinned_count",
      ],
      properties: {
        items: { type: "array", items: { type: "object" } },
        max_widgets: { type: "integer" },
        max_desktop_pinned: { type: "integer" },
        desktop_pinned_count: { type: "integer" },
      },
    },
    async normalize(args) {
      assertPositionals(args, 0);
      const includeHtml = args.options["--include-html"] !== undefined;
      return {
        input: includeHtml ? { include_html: true } : {},
      };
    },
    async execute(input, { client }) {
      const query: { include_html?: boolean } = {};
      if (input.include_html === true) query.include_html = true;
      return await teamHubData(
        client.api.GET("/api/agent/v1/widgets", {
          params: { query },
        }),
      );
    },
    render: renderWidgetList,
  },
  {
    command: ["widgets", "create"],
    toolName: "widgets_create",
    description:
      "Request creating a pinned live card behind secret scanning and a Sponsor confirmation card (Tier C, exits with code 6).",
    readOnly: false,
    approval: "confirm",
    tier: "C",
    schema: true,
    operationId: true,
    unavailableInTask: WIDGETS_UNAVAILABLE_IN_TASK,
    discoveryTags: ["widgets", "create", "pin", "card", "desktop", "html"],
    discoveryAliases: [
      "create pinned widget",
      "pin live card",
      "pin widget to desktop",
    ],
    usage: [
      "--room-id <room-id> --message-id <message-id> --title <title> (--html <fragment> | --html-file <path>) [--size <compact|medium|wide>] [--desktop-pinned] [--summary-json <json>] [--rationale <reason>] [flags]",
    ],
    arguments: [],
    options: {
      "--room-id": {
        description: "Source Room ID containing the live card message.",
      },
      "--message-id": {
        description: "Source Message ID anchoring the live card.",
      },
      "--title": {
        description: "Pinned widget display title (1-120 characters).",
      },
      "--html": {
        description:
          "Sandboxed HTML/SVG fragment (1-24576 UTF-8 bytes; secret-scanned server-side).",
      },
      "--html-file": {
        description:
          "Read the HTML/SVG fragment from a UTF-8 file or - for stdin.",
      },
      "--size": {
        description: "Floating card size preset: compact, medium, or wide.",
      },
      "--desktop-pinned": {
        description:
          "Also request pinning the card as a floating Desktop window.",
        boolean: true,
      },
      "--summary-json": {
        description:
          "Optional structured secret-free JSON summary object (headline, metrics, updated_label, briefing).",
      },
      "--rationale": {
        description:
          "Optional reason shown on the Sponsor widget creation confirmation card (1-240 characters).",
      },
    },
    examples: [
      'teamhub widgets create --room-id room_1 --message-id msg_1 --title "Sprint Status" --html "<section>Green</section>" --size medium --json',
    ],
    notes: [
      "Runs server-side ScanContent secret checks on title, html_fragment, and summary_json before posting a Sponsor confirmation card (exits with code 6).",
    ],
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: [
        "source_room_id",
        "source_message_id",
        "title",
        "html_fragment",
      ],
      properties: {
        source_room_id: { type: "string", minLength: 1, maxLength: 128 },
        source_message_id: { type: "string", minLength: 1, maxLength: 128 },
        title: { type: "string", minLength: 1, maxLength: 120 },
        html_fragment: { type: "string", minLength: 1, maxLength: 24576 },
        summary_json: { type: "object" },
        size_preset: { enum: ["compact", "medium", "wide"] },
        desktop_pinned: { type: "boolean" },
        rationale: { type: "string", maxLength: 240 },
      },
    },
    outputSchema: pendingConfirmationOutputSchema,
    async normalize(args, reader) {
      assertPositionals(args, 0);
      const sourceRoomId = validateWidgetIdentifier(
        requiredOption(args, "--room-id"),
        "source_room_id",
      );
      const sourceMessageId = validateWidgetIdentifier(
        requiredOption(args, "--message-id"),
        "source_message_id",
      );
      const title = requiredOption(args, "--title").trim();
      if (!title || [...title].length > 120) {
        throw invalidFlag(
          "--title",
          "out_of_range",
          "Title must be 1 to 120 characters.",
        );
      }
      const inlineHtml = option(args, "--html");
      const htmlFile = option(args, "--html-file");
      oneOf(args, ["--html", "--html-file"]);
      const htmlFragment = (
        inlineHtml ?? (await reader.text(htmlFile!, "--html-file"))
      ).trim();
      if (!htmlFragment || Buffer.byteLength(htmlFragment, "utf8") > 24576) {
        throw invalidFlag(
          inlineHtml !== undefined ? "--html" : "--html-file",
          "out_of_range",
          "HTML fragment must be 1 to 24576 UTF-8 bytes.",
        );
      }
      const rawSize = option(args, "--size");
      let sizePreset: WidgetPreset | undefined;
      if (rawSize !== undefined) {
        const trimmed = rawSize.trim() as WidgetPreset;
        if (!VALID_PRESETS.has(trimmed)) {
          throw invalidFlag(
            "--size",
            "invalid_value",
            "Expected compact, medium, or wide.",
          );
        }
        sizePreset = trimmed;
      }
      const desktopPinned =
        args.options["--desktop-pinned"] !== undefined ? true : undefined;
      const summaryJson = parseSummaryJsonFlag(option(args, "--summary-json"));
      const rationale = parseRationaleFlag(option(args, "--rationale"));
      return {
        input: {
          source_room_id: sourceRoomId,
          source_message_id: sourceMessageId,
          title,
          html_fragment: htmlFragment,
          ...(sizePreset !== undefined ? { size_preset: sizePreset } : {}),
          ...(desktopPinned !== undefined
            ? { desktop_pinned: desktopPinned }
            : {}),
          ...(summaryJson !== undefined ? { summary_json: summaryJson } : {}),
          ...(rationale !== undefined ? { rationale } : {}),
        },
      };
    },
    async execute(input, { client, operationId }) {
      return await teamHubData(
        client.api.POST("/api/agent/v1/widgets", {
          body: {
            ...(input as WidgetApiComponents["schemas"]["AgentWidgetCreateRequest"]),
            ...(operationId ? { operation_id: operationId } : {}),
          },
          headers: operationHeaders(operationId),
        }),
      );
    },
    render(result) {
      return `Pinned widget creation requested (${widgetText(result.approval_request_id)}).`;
    },
  },
  {
    command: ["widgets", "update"],
    toolName: "widgets_update",
    description:
      "Request updating a pinned live card behind secret scanning and a Sponsor confirmation card (Tier C, exits with code 6).",
    readOnly: false,
    approval: "confirm",
    tier: "C",
    schema: true,
    operationId: true,
    unavailableInTask: WIDGETS_UNAVAILABLE_IN_TASK,
    discoveryTags: ["widgets", "update", "edit", "resize", "desktop", "pin"],
    discoveryAliases: [
      "update pinned widget",
      "pin widget on desktop",
      "unpin desktop widget",
      "resize live card",
    ],
    usage: [
      "<widget-id> [--title <title>] [--size <compact|medium|wide>] [--desktop-pinned | --no-desktop-pinned] [--summary-json <json>] [--rationale <reason>] [flags]",
    ],
    arguments: ["<widget-id>  Pinned widget ID to update."],
    options: {
      "--title": {
        description: "Updated widget title (1-120 characters).",
      },
      "--size": {
        description: "Updated size preset: compact, medium, or wide.",
      },
      "--desktop-pinned": {
        description: "Pin this card as a floating Desktop window.",
        boolean: true,
      },
      "--no-desktop-pinned": {
        description: "Unpin this card from the floating Desktop overlay.",
        boolean: true,
      },
      "--summary-json": {
        description: "Updated structured secret-free JSON summary object.",
      },
      "--rationale": {
        description:
          "Optional reason shown on the Sponsor widget update confirmation card (1-240 characters).",
      },
    },
    examples: [
      'teamhub widgets update pwid_123 --size wide --desktop-pinned --rationale "Monitor release metrics" --json',
    ],
    notes: [
      "Requires explicit Sponsor confirmation with TOCTOU state verification (exits with code 6).",
    ],
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["widget_id"],
      properties: {
        widget_id: { type: "string", minLength: 1, maxLength: 128 },
        title: { type: "string", minLength: 1, maxLength: 120 },
        size_preset: { enum: ["compact", "medium", "wide"] },
        desktop_pinned: { type: "boolean" },
        summary_json: { type: "object" },
        rationale: { type: "string", maxLength: 240 },
      },
    },
    outputSchema: pendingConfirmationOutputSchema,
    async normalize(args) {
      assertPositionals(args, 1);
      const widgetId = validateWidgetIdentifier(
        args.positionals[0]!,
        "widget_id",
      );
      const rawTitle = option(args, "--title");
      let title: string | undefined;
      if (rawTitle !== undefined) {
        const trimmed = rawTitle.trim();
        if (!trimmed || [...trimmed].length > 120) {
          throw invalidFlag(
            "--title",
            "out_of_range",
            "Title must be 1 to 120 characters.",
          );
        }
        title = trimmed;
      }
      const rawSize = option(args, "--size");
      let sizePreset: WidgetPreset | undefined;
      if (rawSize !== undefined) {
        const trimmed = rawSize.trim() as WidgetPreset;
        if (!VALID_PRESETS.has(trimmed)) {
          throw invalidFlag(
            "--size",
            "invalid_value",
            "Expected compact, medium, or wide.",
          );
        }
        sizePreset = trimmed;
      }
      const pinOn = args.options["--desktop-pinned"] !== undefined;
      const pinOff = args.options["--no-desktop-pinned"] !== undefined;
      if (pinOn && pinOff) {
        throw conflictingFlags(["--desktop-pinned", "--no-desktop-pinned"]);
      }
      const desktopPinned = pinOn ? true : pinOff ? false : undefined;
      const summaryJson = parseSummaryJsonFlag(option(args, "--summary-json"));
      const rationale = parseRationaleFlag(option(args, "--rationale"));
      if (
        title === undefined &&
        sizePreset === undefined &&
        desktopPinned === undefined &&
        summaryJson === undefined
      ) {
        throw invalidInput(
          "Provide at least one field to update (--title, --size, --desktop-pinned, --no-desktop-pinned, or --summary-json).",
          [
            inputIssue(
              "update",
              "missing",
              "specify a widget field to change.",
            ),
          ],
        );
      }
      return {
        input: {
          widget_id: widgetId,
          ...(title !== undefined ? { title } : {}),
          ...(sizePreset !== undefined ? { size_preset: sizePreset } : {}),
          ...(desktopPinned !== undefined
            ? { desktop_pinned: desktopPinned }
            : {}),
          ...(summaryJson !== undefined ? { summary_json: summaryJson } : {}),
          ...(rationale !== undefined ? { rationale } : {}),
        },
      };
    },
    async execute(input, { client, operationId }) {
      return await teamHubData(
        client.api.POST("/api/agent/v1/widgets/update", {
          body: {
            ...(input as WidgetApiComponents["schemas"]["AgentWidgetUpdateRequest"]),
            ...(operationId ? { operation_id: operationId } : {}),
          },
          headers: operationHeaders(operationId),
        }),
      );
    },
    render(result) {
      return `Pinned widget update requested (${widgetText(result.approval_request_id)}).`;
    },
  },
  {
    command: ["widgets", "delete"],
    toolName: "widgets_delete",
    description:
      "Request irreversible deletion of a pinned live card behind a Sponsor confirmation card (Tier C, exits with code 6).",
    readOnly: false,
    approval: "confirm",
    tier: "C",
    schema: true,
    operationId: true,
    unavailableInTask: WIDGETS_UNAVAILABLE_IN_TASK,
    discoveryTags: [
      "widgets",
      "delete",
      "remove",
      "unpin",
      "card",
      "irreversible",
    ],
    discoveryAliases: [
      "delete pinned widget",
      "remove live card",
      "destroy pinned card",
    ],
    usage: [
      "<widget-id> [--rationale <reason>] [--dry-run] [--expected-version <token>] [flags]",
    ],
    arguments: ["<widget-id>  Explicit pinned widget ID to delete."],
    options: {
      "--rationale": {
        description:
          "Optional reason shown on the Sponsor widget deletion confirmation card (1-240 characters).",
      },
      ...dryRunCommandOptions,
    },
    examples: [
      "teamhub widgets delete pwid_123 --dry-run --json",
      'teamhub widgets delete pwid_123 --rationale "Sprint finished" --expected-version pwidv1:0123456789abcdef --json',
    ],
    notes: [
      "Requires explicit Sponsor approval on a cli_action_confirmation card with TOCTOU verification (exits with code 6).",
      "Use --dry-run to inspect the deletion plan and state version without creating a confirmation card (exits with code 0); pass --expected-version on apply to enforce TOCTOU.",
    ],
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["widget_id"],
      properties: {
        widget_id: { type: "string", minLength: 1, maxLength: 128 },
        rationale: { type: "string", maxLength: 240 },
        ...dryRunInputSchemaProperties,
      },
    },
    outputSchema: withDryRunOutputSchema(pendingConfirmationOutputSchema),
    async normalize(args) {
      assertPositionals(args, 1);
      const widgetId = validateWidgetIdentifier(
        args.positionals[0]!,
        "widget_id",
      );
      const dryRunFlags = parseDryRunFlags(args);
      const rationale = parseRationaleFlag(option(args, "--rationale"));
      return {
        input: {
          widget_id: widgetId,
          ...(rationale !== undefined ? { rationale } : {}),
          ...dryRunFlags,
        },
      };
    },
    async execute(input, { client, operationId }) {
      return await teamHubData(
        client.api.POST("/api/agent/v1/widgets/delete", {
          body: {
            ...(input as WidgetApiComponents["schemas"]["AgentWidgetDeleteRequest"]),
            ...(operationId ? { operation_id: operationId } : {}),
          },
          headers: operationHeaders(operationId),
        }),
      );
    },
    render(result) {
      return isDryRunPlanResult(result)
        ? renderDryRunPlan(result, { command: ["widgets", "delete"] })
        : `Pinned widget deletion requested (${widgetText(result.approval_request_id)}).`;
    },
  },
];
