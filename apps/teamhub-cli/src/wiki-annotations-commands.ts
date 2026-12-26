import type { components as WikiAnnotationApiComponents } from "@linger/wire-contracts/teamhub-agent-api/types";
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

type AnnotationJson = Record<string, unknown>;
type AnnotationKind =
  WikiAnnotationApiComponents["schemas"]["AgentWikiAnnotationKind"];

const WIKI_ANNOTATIONS_UNAVAILABLE_IN_TASK =
  "Personal Wiki annotation mutations are unavailable inside a Task context; ask your Sponsor's AnotherMe in its Meta chat instead.";

const VALID_ANNOTATION_KINDS = new Set<AnnotationKind>([
  "pinned_fact",
  "correction",
  "archive_exclude",
]);

const cleanLine = (value: unknown) =>
  displayText(value ?? "")
    .replace(/\s+/gu, " ")
    .trim();

function validateAnnotationId(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 128 || /\s/u.test(trimmed)) {
    throw invalidInput(
      "Provide a valid Wiki annotation ID of 1 to 128 characters.",
      [
        inputIssue(
          "annotation_id",
          "invalid_value",
          "must be 1 to 128 non-whitespace characters.",
        ),
      ],
    );
  }
  return trimmed;
}

const wikiAnnotationOutputSchema = {
  type: "object",
  additionalProperties: false,
  required: [
    "id",
    "tenant_id",
    "owner_actor_id",
    "page_key",
    "kind",
    "target_section",
    "content",
    "created_by_actor_id",
    "created_at",
    "updated_at",
  ],
  properties: {
    id: { type: "string", minLength: 1, maxLength: 128 },
    tenant_id: { type: "string", minLength: 1, maxLength: 128 },
    owner_actor_id: { type: "string", minLength: 1, maxLength: 128 },
    page_key: { type: "string", minLength: 1, maxLength: 512 },
    kind: { enum: ["pinned_fact", "correction", "archive_exclude"] },
    target_section: { type: "string", maxLength: 200 },
    content: { type: "string", minLength: 1, maxLength: 2000 },
    created_by_actor_id: { type: "string", minLength: 1, maxLength: 128 },
    created_at: { type: "string", format: "date-time" },
    updated_at: { type: "string", format: "date-time" },
  },
} as const;

function renderSingleAnnotation(item: AnnotationJson): string {
  const section =
    typeof item.target_section === "string" && item.target_section.trim()
      ? `  section="${cleanLine(item.target_section)}"`
      : "";
  return [
    `Wiki annotation ${cleanLine(item.id)}  [${cleanLine(item.kind)}]  page=${cleanLine(item.page_key)}${section}`,
    `Content: ${cleanLine(item.content)}`,
  ].join("\n");
}

function renderAnnotationList(result: AnnotationJson): string {
  const items = Array.isArray(result.items)
    ? (result.items as AnnotationJson[])
    : [];
  if (items.length === 0) {
    return "No Personal Wiki annotations found.";
  }
  const rows = [`Personal Wiki annotations (${items.length}):`];
  for (const item of items) {
    const section =
      typeof item.target_section === "string" && item.target_section.trim()
        ? ` §${cleanLine(item.target_section)}`
        : "";
    rows.push(
      `- ${cleanLine(item.id)}  [${cleanLine(item.kind)}]  ${cleanLine(item.page_key)}${section}\n  ${cleanLine(item.content)}`,
    );
  }
  return rows.join("\n");
}

export const wikiAnnotationsCommandDefinitions: readonly CommandDefinition[] = [
  {
    command: ["wiki", "annotations", "list"],
    toolName: "wiki_annotations_list",
    description:
      "List Personal Wiki curation annotations (pinned facts, corrections, and archive exclusions), optionally filtered by page key.",
    readOnly: true,
    tier: "A",
    schema: true,
    operationId: false,
    discoveryTags: [
      "wiki",
      "annotations",
      "list",
      "curation",
      "pinned_fact",
      "correction",
      "archive_exclude",
    ],
    discoveryAliases: [
      "list wiki annotations",
      "show wiki pinned facts",
      "wiki curation rules",
      "list wiki corrections",
    ],
    usage: ["[--page <page-key>] [flags]"],
    arguments: [],
    options: {
      "--page": {
        description:
          "Optional Wiki page key filter (for example projects/lingerx).",
      },
    },
    examples: [
      "teamhub wiki annotations list --json",
      "teamhub wiki annotations list --page projects/lingerx --json",
    ],
    notes: [
      "Annotations guide automated Personal Wiki synthesis refreshes to preserve pinned facts, apply corrections, or exclude archived pages.",
    ],
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        page_key: { type: "string", minLength: 1, maxLength: 512 },
      },
    },
    outputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["items"],
      properties: {
        items: { type: "array", items: wikiAnnotationOutputSchema },
      },
    },
    async normalize(args) {
      assertPositionals(args, 0);
      const rawPage = option(args, "--page");
      let pageKey: string | undefined;
      if (rawPage !== undefined) {
        const trimmed = rawPage.trim();
        if (!trimmed || trimmed.length > 512) {
          throw invalidFlag(
            "--page",
            "invalid_value",
            "Expected a non-empty page key (1-512 characters).",
          );
        }
        pageKey = trimmed;
      }
      return {
        input: {
          ...(pageKey !== undefined ? { page_key: pageKey } : {}),
        },
      };
    },
    async execute(input, { client }) {
      const query: { page_key?: string } = {};
      if (typeof input.page_key === "string") {
        query.page_key = input.page_key;
      }
      return await teamHubData(
        client.api.GET("/api/agent/v1/wiki/annotations", {
          params: { query },
        }),
      );
    },
    render: renderAnnotationList,
  },
  {
    command: ["wiki", "annotations", "add"],
    toolName: "wiki_annotations_add",
    description:
      "Add a pinned fact, correction, or archive exclusion annotation to a Personal Wiki page.",
    readOnly: false,
    approval: "allow",
    tier: "B",
    schema: true,
    operationId: true,
    unavailableInTask: WIKI_ANNOTATIONS_UNAVAILABLE_IN_TASK,
    discoveryTags: [
      "wiki",
      "annotations",
      "add",
      "create",
      "pin",
      "correction",
      "curation",
    ],
    discoveryAliases: [
      "add wiki annotation",
      "pin fact to wiki page",
      "add wiki correction",
      "exclude wiki page from archive",
    ],
    usage: [
      "--page <page-key> --kind <pinned_fact|correction|archive_exclude> (--content <text> | --content-file <path>) [--section <heading>] [flags]",
    ],
    arguments: [],
    options: {
      "--page": {
        description:
          "Target Personal Wiki page key (for example projects/lingerx).",
      },
      "--kind": {
        description:
          "Annotation kind: pinned_fact, correction, or archive_exclude.",
      },
      "--section": {
        description:
          "Optional target Markdown section heading (up to 200 characters).",
      },
      "--content": {
        description: "Annotation body text (1-2000 characters).",
      },
      "--content-file": {
        description:
          "Read annotation content from a UTF-8 file or - for stdin.",
      },
    },
    examples: [
      'teamhub wiki annotations add --page projects/lingerx --kind pinned_fact --section "Architecture" --content "Always use Thin Agent API Facade." --json',
    ],
    notes: [
      "Scoped strictly to your Sponsor's Personal Wiki; capped at 1000 annotations per owner.",
    ],
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["page_key", "kind", "content"],
      properties: {
        page_key: { type: "string", minLength: 1, maxLength: 512 },
        kind: { enum: ["pinned_fact", "correction", "archive_exclude"] },
        target_section: { type: "string", maxLength: 200 },
        content: { type: "string", minLength: 1, maxLength: 2000 },
      },
    },
    outputSchema: wikiAnnotationOutputSchema,
    async normalize(args, reader) {
      assertPositionals(args, 0);
      const pageKey = requiredOption(args, "--page").trim();
      if (!pageKey || pageKey.length > 512) {
        throw invalidFlag(
          "--page",
          "invalid_value",
          "Expected a non-empty page key (1-512 characters).",
        );
      }
      const kind = requiredOption(args, "--kind").trim() as AnnotationKind;
      if (!VALID_ANNOTATION_KINDS.has(kind)) {
        throw invalidFlag(
          "--kind",
          "invalid_value",
          "Expected pinned_fact, correction, or archive_exclude.",
        );
      }
      const inline = option(args, "--content");
      const file = option(args, "--content-file");
      oneOf(args, ["--content", "--content-file"]);
      const content = (
        inline ?? (await reader.text(file!, "--content-file"))
      ).trim();
      if (!content || [...content].length > 2000) {
        throw invalidFlag(
          inline !== undefined ? "--content" : "--content-file",
          "out_of_range",
          "Annotation content must be 1 to 2000 characters.",
        );
      }
      const section = option(args, "--section")?.trim();
      if (section !== undefined && [...section].length > 200) {
        throw invalidFlag(
          "--section",
          "out_of_range",
          "Target section must be at most 200 characters.",
        );
      }
      return {
        input: {
          page_key: pageKey,
          kind,
          content,
          ...(section !== undefined ? { target_section: section } : {}),
        },
      };
    },
    async execute(input, { client, operationId }) {
      return await teamHubData(
        client.api.POST("/api/agent/v1/wiki/annotations", {
          body: {
            ...(input as WikiAnnotationApiComponents["schemas"]["AgentWikiAnnotationCreateRequest"]),
            ...(operationId ? { operation_id: operationId } : {}),
          },
          headers: operationHeaders(operationId),
        }),
      );
    },
    render: renderSingleAnnotation,
  },
  {
    command: ["wiki", "annotations", "update"],
    toolName: "wiki_annotations_update",
    description:
      "Update an existing Personal Wiki annotation's kind, target section, or content.",
    readOnly: false,
    approval: "allow",
    tier: "B",
    schema: true,
    operationId: true,
    unavailableInTask: WIKI_ANNOTATIONS_UNAVAILABLE_IN_TASK,
    discoveryTags: [
      "wiki",
      "annotations",
      "update",
      "edit",
      "modify",
      "curation",
    ],
    discoveryAliases: [
      "edit wiki annotation",
      "update wiki pinned fact",
      "modify wiki correction",
    ],
    usage: [
      "<annotation-id> [--kind <pinned_fact|correction|archive_exclude>] [--section <heading>] [--content <text> | --content-file <path>] [--dry-run] [--expected-version <token>] [flags]",
    ],
    arguments: ["<annotation-id>  Existing Wiki annotation ID to update."],
    options: {
      "--kind": {
        description:
          "Updated annotation kind: pinned_fact, correction, or archive_exclude.",
      },
      "--section": {
        description:
          "Updated target Markdown section heading (0-200 characters; pass empty string to clear).",
      },
      "--content": {
        description: "Updated annotation body text (1-2000 characters).",
      },
      "--content-file": {
        description:
          "Read updated annotation content from a UTF-8 file or - for stdin.",
      },
      ...dryRunCommandOptions,
    },
    examples: [
      'teamhub wiki annotations update wanno_123 --content "Confirmed production invariant." --dry-run --json',
      'teamhub wiki annotations update wanno_123 --content "Confirmed production invariant." --expected-version wannov1:0123456789abcdef --json',
    ],
    notes: [
      "Provide at least one of --kind, --section, --content, or --content-file.",
      "Supports Plan -> Verify -> Apply via --dry-run and --expected-version (returns HTTP 409 version_conflict on state drift).",
    ],
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["annotation_id"],
      properties: {
        annotation_id: { type: "string", minLength: 1, maxLength: 128 },
        kind: { enum: ["pinned_fact", "correction", "archive_exclude"] },
        target_section: { type: "string", maxLength: 200 },
        content: { type: "string", minLength: 1, maxLength: 2000 },
        ...dryRunInputSchemaProperties,
      },
    },
    outputSchema: withDryRunOutputSchema(wikiAnnotationOutputSchema),
    async normalize(args, reader) {
      assertPositionals(args, 1);
      const annotationId = validateAnnotationId(args.positionals[0]!);
      const dryRunFlags = parseDryRunFlags(args);
      const rawKind = option(args, "--kind");
      let kind: AnnotationKind | undefined;
      if (rawKind !== undefined) {
        const trimmed = rawKind.trim() as AnnotationKind;
        if (!VALID_ANNOTATION_KINDS.has(trimmed)) {
          throw invalidFlag(
            "--kind",
            "invalid_value",
            "Expected pinned_fact, correction, or archive_exclude.",
          );
        }
        kind = trimmed;
      }
      const rawSection = option(args, "--section");
      let targetSection: string | undefined;
      if (rawSection !== undefined) {
        const trimmed = rawSection.trim();
        if ([...trimmed].length > 200) {
          throw invalidFlag(
            "--section",
            "out_of_range",
            "Target section must be at most 200 characters.",
          );
        }
        targetSection = trimmed;
      }
      const inline = option(args, "--content");
      const file = option(args, "--content-file");
      if (inline !== undefined && file !== undefined) {
        throw conflictingFlags(["--content", "--content-file"]);
      }
      let content: string | undefined;
      if (inline !== undefined || file !== undefined) {
        const resolved = (
          inline ?? (await reader.text(file!, "--content-file"))
        ).trim();
        if (!resolved || [...resolved].length > 2000) {
          throw invalidFlag(
            inline !== undefined ? "--content" : "--content-file",
            "out_of_range",
            "Annotation content must be 1 to 2000 characters.",
          );
        }
        content = resolved;
      }
      if (
        kind === undefined &&
        targetSection === undefined &&
        content === undefined
      ) {
        throw invalidInput(
          "Provide at least one field to update (--kind, --section, --content, or --content-file).",
          [
            inputIssue(
              "update",
              "missing",
              "at least one mutable annotation field is required.",
            ),
          ],
        );
      }
      return {
        input: {
          annotation_id: annotationId,
          ...(kind !== undefined ? { kind } : {}),
          ...(targetSection !== undefined
            ? { target_section: targetSection }
            : {}),
          ...(content !== undefined ? { content } : {}),
          ...dryRunFlags,
        },
      };
    },
    async execute(input, { client, operationId }) {
      return await teamHubData(
        client.api.POST("/api/agent/v1/wiki/annotations/update", {
          body: {
            ...(input as WikiAnnotationApiComponents["schemas"]["AgentWikiAnnotationUpdateRequest"]),
            ...(operationId ? { operation_id: operationId } : {}),
          },
          headers: operationHeaders(operationId),
        }),
      );
    },
    render(result) {
      return isDryRunPlanResult(result)
        ? renderDryRunPlan(result, {
            command: ["wiki", "annotations", "update"],
          })
        : renderSingleAnnotation(result);
    },
  },
  {
    command: ["wiki", "annotations", "delete"],
    toolName: "wiki_annotations_delete",
    description:
      "Request Personal Wiki annotation deletion behind a Sponsor confirmation card (Tier C, exits with code 6).",
    readOnly: false,
    approval: "confirm",
    tier: "C",
    schema: true,
    operationId: true,
    unavailableInTask: WIKI_ANNOTATIONS_UNAVAILABLE_IN_TASK,
    discoveryTags: [
      "wiki",
      "annotations",
      "delete",
      "remove",
      "curation",
      "irreversible",
    ],
    discoveryAliases: [
      "delete wiki annotation",
      "remove wiki pinned fact",
      "remove wiki correction",
    ],
    usage: [
      "<annotation-id> [--rationale <reason>] [--dry-run] [--expected-version <token>] [flags]",
    ],
    arguments: ["<annotation-id>  Explicit Wiki annotation ID to delete."],
    options: {
      "--rationale": {
        description:
          "Optional reason displayed on the Sponsor's Wiki annotation confirmation card (1-240 characters).",
      },
      ...dryRunCommandOptions,
    },
    examples: [
      "teamhub wiki annotations delete wanno_123 --dry-run --json",
      'teamhub wiki annotations delete wanno_123 --rationale "Superseded by newer ADR" --expected-version wannov1:0123456789abcdef --json',
    ],
    notes: [
      "Requires explicit Sponsor approval on a cli_action_confirmation card before deleting the annotation (exits with code 6).",
      "Use --dry-run to inspect the deletion plan and state version without creating a confirmation card (exits with code 0); pass --expected-version on apply to enforce TOCTOU.",
    ],
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["annotation_id"],
      properties: {
        annotation_id: { type: "string", minLength: 1, maxLength: 128 },
        rationale: { type: "string", minLength: 1, maxLength: 240 },
        ...dryRunInputSchemaProperties,
      },
    },
    outputSchema: withDryRunOutputSchema(pendingConfirmationOutputSchema),
    async normalize(args) {
      assertPositionals(args, 1);
      const annotationId = validateAnnotationId(args.positionals[0]!);
      const dryRunFlags = parseDryRunFlags(args);
      const rawRationale = option(args, "--rationale");
      let rationale: string | undefined;
      if (rawRationale !== undefined) {
        const trimmed = rawRationale.trim();
        if (!trimmed || [...trimmed].length > 240) {
          throw invalidFlag(
            "--rationale",
            "invalid_value",
            "Expected 1 to 240 characters.",
          );
        }
        rationale = trimmed;
      }
      return {
        input: {
          annotation_id: annotationId,
          ...(rationale !== undefined ? { rationale } : {}),
          ...dryRunFlags,
        },
      };
    },
    async execute(input, { client, operationId }) {
      return await teamHubData(
        client.api.POST("/api/agent/v1/wiki/annotations/delete", {
          body: {
            ...(input as WikiAnnotationApiComponents["schemas"]["AgentWikiAnnotationDeleteRequest"]),
            ...(operationId ? { operation_id: operationId } : {}),
          },
          headers: operationHeaders(operationId),
        }),
      );
    },
    render(result) {
      return isDryRunPlanResult(result)
        ? renderDryRunPlan(result, {
            command: ["wiki", "annotations", "delete"],
          })
        : `Wiki annotation deletion requested (${cleanLine(result.approval_request_id)}).`;
    },
  },
];
