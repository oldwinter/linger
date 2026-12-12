import type { components as WorkItemApiComponents } from "@linger/wire-contracts/teamhub-agent-api/types";
import { agentOperationInvocationId } from "./business-routes.js";
import type {
  CommandArguments,
  CommandDefinition,
  CommandInputReader,
} from "./command-definition.js";
import {
  assertPositionals,
  jsonSource,
  option,
  requiredOption,
  values,
} from "./command-input.js";
import { displayText } from "./display-text.js";
import { teamHubData } from "./http-client.js";
import { invalidFlag } from "./input-issues.js";

type WorkItemPriority = WorkItemApiComponents["schemas"]["WorkItemPriority"];
type WorkItemState = WorkItemApiComponents["schemas"]["WorkItemState"];
type WorkItemKind = WorkItemApiComponents["schemas"]["WorkItemKind"];
type WorkItemResolution =
  WorkItemApiComponents["schemas"]["WorkItemResolution"];
type WorkItemDeliverable =
  WorkItemApiComponents["schemas"]["WorkItemDeliverable"];
type WorkItemDeliverableKind =
  WorkItemApiComponents["schemas"]["WorkItemDeliverableKind"];

const PRIORITIES = new Set<WorkItemPriority>([
  "low",
  "medium",
  "high",
  "urgent",
]);
const STATES = new Set<WorkItemState>([
  "open",
  "in_progress",
  "waiting",
  "resolved",
]);
const KINDS = new Set<WorkItemKind>(["issue", "task"]);
const RESOLUTIONS = new Set<WorkItemResolution>([
  "completed",
  "failed",
  "not_planned",
  "duplicate",
]);
const DELIVERABLE_KINDS = new Set<WorkItemDeliverableKind>([
  "pr",
  "commit",
  "document",
  "report",
  "url",
  "artifact",
  "file",
  "other",
]);

const compact = (value: unknown) =>
  displayText(value ?? "")
    .replace(/\s+/gu, " ")
    .trim();

const deliverableSchema = {
  type: "object",
  additionalProperties: false,
  required: ["kind", "label"],
  properties: {
    kind: {
      enum: [
        "pr",
        "commit",
        "document",
        "report",
        "url",
        "artifact",
        "file",
        "other",
      ],
    },
    label: { type: "string", minLength: 1, maxLength: 200 },
    ref: { type: "string", minLength: 1, maxLength: 2048 },
    summary: { type: "string", minLength: 1, maxLength: 500 },
  },
} as const;

const workItemOutputSchema = {
  type: "object",
  additionalProperties: false,
  required: ["work_item", "replayed"],
  properties: {
    work_item: { type: "object" },
    replayed: { type: "boolean" },
  },
} as const;

const workItemListOutputSchema = {
  type: "object",
  additionalProperties: false,
  required: ["items", "page"],
  properties: {
    items: { type: "array", items: { type: "object" } },
    page: {
      type: "object",
      additionalProperties: false,
      required: ["has_more"],
      properties: {
        has_more: { type: "boolean" },
        next_cursor: { type: "string" },
      },
    },
  },
} as const;

function parsePositiveIntFlag(raw: string, flagName: string): number {
  if (!/^[1-9][0-9]*$/u.test(raw.trim())) {
    throw invalidFlag(flagName, "invalid_value", "must be a positive integer.");
  }
  const value = Number.parseInt(raw.trim(), 10);
  if (!Number.isSafeInteger(value) || value < 1) {
    throw invalidFlag(flagName, "invalid_value", "must be a positive integer.");
  }
  return value;
}

function parseDeliverablesValue(raw: unknown): WorkItemDeliverable[] {
  if (!Array.isArray(raw)) {
    throw invalidFlag(
      "--deliverables",
      "invalid_value",
      "must be a JSON array of {kind, label, ref?, summary?} objects.",
    );
  }
  if (raw.length > 30) {
    throw invalidFlag(
      "--deliverables",
      "invalid_value",
      "accepts at most 30 deliverables.",
    );
  }
  return raw.map((entry, idx) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw invalidFlag(
        "--deliverables",
        "invalid_value",
        `item ${idx} must be an object.`,
      );
    }
    const rec = entry as Record<string, unknown>;
    const kind = typeof rec.kind === "string" ? rec.kind.trim() : "";
    if (!DELIVERABLE_KINDS.has(kind as WorkItemDeliverableKind)) {
      throw invalidFlag(
        "--deliverables",
        "invalid_value",
        `item ${idx} kind must be one of pr, commit, document, report, url, artifact, file, other.`,
      );
    }
    const label = typeof rec.label === "string" ? rec.label.trim() : "";
    if (!label || [...label].length > 200) {
      throw invalidFlag(
        "--deliverables",
        "invalid_value",
        `item ${idx} label must be 1 to 200 characters.`,
      );
    }
    const ref = typeof rec.ref === "string" ? rec.ref.trim() : undefined;
    if (ref !== undefined && [...ref].length > 2048) {
      throw invalidFlag(
        "--deliverables",
        "invalid_value",
        `item ${idx} ref exceeds 2048 characters.`,
      );
    }
    const summary =
      typeof rec.summary === "string" ? rec.summary.trim() : undefined;
    if (summary !== undefined && [...summary].length > 500) {
      throw invalidFlag(
        "--deliverables",
        "invalid_value",
        `item ${idx} summary exceeds 500 characters.`,
      );
    }
    return {
      kind: kind as WorkItemDeliverableKind,
      label,
      ...(ref ? { ref } : {}),
      ...(summary ? { summary } : {}),
    };
  });
}

async function readOptionalDeliverables(
  args: CommandArguments,
  reader: CommandInputReader,
): Promise<WorkItemDeliverable[] | undefined> {
  const raw = await jsonSource(
    args,
    reader,
    "--deliverables",
    "--deliverables-file",
  );
  if (raw === undefined) return undefined;
  return parseDeliverablesValue(raw);
}

function renderWorkItemDetail(result: Record<string, unknown>): string {
  const wi = (result.work_item ?? {}) as Record<string, unknown>;
  const lines = [
    `#${compact(wi.number)} ${compact(wi.title)} (${compact(wi.id)})`,
    `State    ${compact(wi.state)}${wi.resolution ? ` (${compact(wi.resolution)})` : ""}  v${compact(wi.version)}  priority=${compact(wi.priority)}`,
  ];
  const parent = wi.parent_work_item as Record<string, unknown> | undefined;
  if (parent && typeof parent === "object") {
    lines.push(
      `Parent   #${compact(parent.number)} ${compact(parent.title)} [${compact(parent.state)}] (${compact(parent.id)})`,
    );
  } else if (
    typeof wi.parent_work_item_id === "string" &&
    wi.parent_work_item_id
  ) {
    lines.push(`Parent   ${compact(wi.parent_work_item_id)}`);
  }
  const children = Array.isArray(wi.child_work_items)
    ? (wi.child_work_items as Record<string, unknown>[])
    : [];
  if (children.length > 0) {
    lines.push(`Children (${children.length}):`);
    for (const child of children) {
      lines.push(
        `  #${compact(child.number)} [${compact(child.state)}] ${compact(child.title)} (${compact(child.id)})`,
      );
    }
  }
  const deliverables = Array.isArray(wi.deliverables)
    ? (wi.deliverables as Record<string, unknown>[])
    : [];
  if (deliverables.length > 0) {
    lines.push(`Deliverables (${deliverables.length}):`);
    for (const item of deliverables) {
      const refSuffix = item.ref ? ` — ${compact(item.ref)}` : "";
      lines.push(
        `  [${compact(item.kind)}] ${compact(item.label)}${refSuffix}`,
      );
    }
  }
  if (wi.wait_reason) {
    lines.push(`Waiting  ${compact(wi.wait_reason)}`);
  }
  if (result.replayed === true) {
    lines.push("Replayed yes");
  }
  return lines.join("\n");
}

function renderWorkItemList(result: Record<string, unknown>): string {
  const items = Array.isArray(result.items)
    ? (result.items as Record<string, unknown>[])
    : [];
  if (items.length === 0) return "No work items found.";
  const lines = [
    `${items.length} work item${items.length === 1 ? "" : "s"}`,
    ...items.map((wi) => {
      const parentTag = wi.parent_work_item_id
        ? ` parent=${compact(wi.parent_work_item_id)}`
        : "";
      return `#${compact(wi.number)} [${compact(wi.state)}] ${compact(wi.title)} (${compact(wi.id)} v${compact(wi.version)}${parentTag})`;
    }),
  ];
  const page = (result.page ?? {}) as Record<string, unknown>;
  if (page.has_more && page.next_cursor) {
    lines.push(`Next cursor: ${compact(page.next_cursor)}`);
  }
  return lines.join("\n");
}

export const workItemCommandDefinitions: readonly CommandDefinition[] = [
  {
    command: ["work-item", "list"],
    toolName: "work_item_list",
    description:
      "List Work Items visible to this Agent, optionally filtered by state, kind, or parent item.",
    readOnly: true,
    tier: "A",
    schema: true,
    operationId: false,
    discoveryTags: ["work-item", "work", "issue", "sub-item", "hierarchy"],
    usage: [
      "[--state open|in_progress|waiting|resolved] [--kind issue|task] [--parent <id>] [--archived] [--limit <n>] [--cursor <token>]",
    ],
    arguments: [],
    options: {
      "--state": {
        description:
          "Filter by state: open, in_progress, waiting, or resolved.",
      },
      "--kind": { description: "Filter by kind: issue or task." },
      "--parent": {
        description:
          "Filter to child Work Items under this parent Work Item ID.",
      },
      "--archived": {
        description: "Include archived Work Items.",
        boolean: true,
      },
      "--limit": { description: "Page size (1-200, default 50)." },
      "--cursor": {
        description: "Opaque pagination cursor from a prior list.",
      },
    },
    examples: [
      "teamhub work-item list --state open",
      "teamhub work-item list --parent wi_parent_1 --json",
    ],
    notes: [],
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        state: { enum: ["open", "in_progress", "waiting", "resolved"] },
        kind: { enum: ["issue", "task"] },
        parent_work_item_id: { type: "string", minLength: 1, maxLength: 64 },
        include_archived: { type: "boolean" },
        limit: { type: "integer", minimum: 1, maximum: 200 },
        cursor: { type: "string", maxLength: 512 },
      },
    },
    outputSchema: workItemListOutputSchema,
    async normalize(args) {
      assertPositionals(args, 0);
      const rawState = option(args, "--state");
      let state: WorkItemState | undefined;
      if (rawState !== undefined) {
        if (!STATES.has(rawState as WorkItemState)) {
          throw invalidFlag(
            "--state",
            "invalid_value",
            "must be open, in_progress, waiting, or resolved.",
          );
        }
        state = rawState as WorkItemState;
      }
      const rawKind = option(args, "--kind");
      let kind: WorkItemKind | undefined;
      if (rawKind !== undefined) {
        if (!KINDS.has(rawKind as WorkItemKind)) {
          throw invalidFlag(
            "--kind",
            "invalid_value",
            "must be issue or task.",
          );
        }
        kind = rawKind as WorkItemKind;
      }
      const parentId = option(args, "--parent")?.trim();
      const rawLimit = option(args, "--limit");
      const limit =
        rawLimit !== undefined
          ? parsePositiveIntFlag(rawLimit, "--limit")
          : undefined;
      if (limit !== undefined && limit > 200) {
        throw invalidFlag(
          "--limit",
          "invalid_value",
          "must be between 1 and 200.",
        );
      }
      const cursor = option(args, "--cursor")?.trim();
      const includeArchived = Boolean(args.options["--archived"]);
      return {
        input: {
          ...(state ? { state } : {}),
          ...(kind ? { kind } : {}),
          ...(parentId ? { parent_work_item_id: parentId } : {}),
          ...(includeArchived ? { include_archived: true } : {}),
          ...(limit !== undefined ? { limit } : {}),
          ...(cursor ? { cursor } : {}),
        },
      };
    },
    async execute(input, { client }) {
      return await teamHubData(
        client.api.POST("/api/agent/v1/work-items/query", {
          body: input as WorkItemApiComponents["schemas"]["AgentCliWorkItemListRequest"],
        }),
      );
    },
    render: renderWorkItemList,
  },
  {
    command: ["work-item", "get"],
    toolName: "work_item_get",
    description:
      "Read a Work Item including its parent reference, child sub-items, and deliverables.",
    readOnly: true,
    tier: "A",
    schema: true,
    operationId: false,
    discoveryTags: ["work-item", "hierarchy", "deliverables"],
    usage: ["<work-item-id>"],
    arguments: ["<work-item-id>  Target Work Item ID."],
    options: {},
    examples: ["teamhub work-item get wi_example_1"],
    notes: [],
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["work_item_id"],
      properties: {
        work_item_id: { type: "string", minLength: 1, maxLength: 64 },
      },
    },
    outputSchema: workItemOutputSchema,
    async normalize(args) {
      assertPositionals(args, 1, 1);
      const workItemId = args.positionals[0]!.trim();
      if (!workItemId) {
        throw invalidFlag("<work-item-id>", "invalid_value", "is required.");
      }
      return { input: { work_item_id: workItemId } };
    },
    async execute(input, { client }) {
      return await teamHubData(
        client.api.POST("/api/agent/v1/work-items/get", {
          body: { work_item_id: String(input.work_item_id) },
        }),
      );
    },
    render: renderWorkItemDetail,
  },
  {
    command: ["work-item", "create"],
    toolName: "work_item_create",
    description:
      "Create an issue Work Item in this Room with optional parent hierarchy and structured deliverables.",
    readOnly: false,
    tier: "B",
    schema: true,
    unavailableInTask:
      "work-item create is unavailable inside a Task context; ask the coordinator Room instead.",
    discoveryTags: ["work-item", "create", "parent", "deliverables"],
    usage: [
      "--title <text> [--description <text>] [--priority low|medium|high|urgent] [--parent <id>] [--deliverables <JSON> | --deliverables-file <path|->] [--assignee <actor-id>...]",
    ],
    arguments: [],
    options: {
      "--title": { description: "Work Item title (1-240 chars)." },
      "--description": { description: "Optional markdown description." },
      "--priority": { description: "Priority: low, medium, high, or urgent." },
      "--parent": {
        description: "Optional same-Tenant parent Work Item ID.",
      },
      "--deliverables": {
        description:
          'JSON array of deliverables: [{"kind":"pr","label":"PR #42","ref":"https://...","summary":"..."}].',
      },
      "--deliverables-file": {
        description: "Read deliverables JSON array from a file or - for stdin.",
      },
      "--assignee": {
        description: "Optional Room member actor ID to assign (repeatable).",
        repeatable: true,
      },
    },
    examples: [
      'teamhub work-item create --title "Verify migration rollback" --parent wi_parent_1 --deliverables \'[{"kind":"pr","label":"PR #848","ref":"https://github.com/oldwinter/linger/pull/848"}]\'',
    ],
    notes: [
      "Defaults to assigning the calling Agent in the current Room when --assignee is omitted.",
    ],
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["title"],
      properties: {
        title: { type: "string", minLength: 1, maxLength: 240 },
        description: { type: "string", maxLength: 50000 },
        priority: { enum: ["low", "medium", "high", "urgent"] },
        parent_work_item_id: { type: "string", minLength: 1, maxLength: 64 },
        deliverables: { type: "array", maxItems: 30, items: deliverableSchema },
        assignee_actor_ids: {
          type: "array",
          maxItems: 100,
          items: { type: "string", minLength: 1, maxLength: 64 },
        },
      },
    },
    outputSchema: workItemOutputSchema,
    async normalize(args, reader) {
      assertPositionals(args, 0);
      const title = requiredOption(args, "--title").trim();
      if (!title || [...title].length > 240) {
        throw invalidFlag(
          "--title",
          "invalid_value",
          "must be 1 to 240 characters.",
        );
      }
      const description = option(args, "--description");
      const rawPriority = option(args, "--priority");
      let priority: WorkItemPriority | undefined;
      if (rawPriority !== undefined) {
        if (!PRIORITIES.has(rawPriority as WorkItemPriority)) {
          throw invalidFlag(
            "--priority",
            "invalid_value",
            "must be low, medium, high, or urgent.",
          );
        }
        priority = rawPriority as WorkItemPriority;
      }
      const parentId = option(args, "--parent")?.trim();
      const deliverables = await readOptionalDeliverables(args, reader);
      const assignees = values(args, "--assignee")
        .map((id) => id.trim())
        .filter(Boolean);
      return {
        input: {
          title,
          ...(description !== undefined ? { description } : {}),
          ...(priority ? { priority } : {}),
          ...(parentId ? { parent_work_item_id: parentId } : {}),
          ...(deliverables !== undefined ? { deliverables } : {}),
          ...(assignees.length > 0 ? { assignee_actor_ids: assignees } : {}),
        },
      };
    },
    async execute(input, { client, operationId }) {
      const body: WorkItemApiComponents["schemas"]["AgentCliWorkItemCreateRequest"] =
        {
          invocation_id: agentOperationInvocationId(operationId ?? ""),
          title: String(input.title),
          description:
            typeof input.description === "string" ? input.description : "",
          ...(typeof input.priority === "string"
            ? { priority: input.priority as WorkItemPriority }
            : {}),
          ...(typeof input.parent_work_item_id === "string"
            ? { parent_work_item_id: input.parent_work_item_id }
            : {}),
          ...(Array.isArray(input.deliverables)
            ? { deliverables: input.deliverables as WorkItemDeliverable[] }
            : {}),
          ...(Array.isArray(input.assignee_actor_ids)
            ? { assignee_actor_ids: input.assignee_actor_ids as string[] }
            : {}),
        };
      return await teamHubData(
        client.api.POST("/api/agent/v1/work-items", { body }),
      );
    },
    render: renderWorkItemDetail,
  },
  {
    command: ["work-item", "update"],
    toolName: "work_item_update",
    description:
      "Update metadata, parent link, or structured deliverables on a Work Item.",
    readOnly: false,
    tier: "B",
    schema: true,
    unavailableInTask:
      "work-item update is unavailable inside a Task context; ask the coordinator Room instead.",
    discoveryTags: ["work-item", "update", "parent", "deliverables"],
    usage: [
      "<work-item-id> --version <n> [--title <text>] [--description <text>] [--priority low|medium|high|urgent] [--parent <id> | --clear-parent] [--deliverables <JSON> | --deliverables-file <path|->] [--wait-reason <text>] [--wake-source <text>]",
    ],
    arguments: ["<work-item-id>  Target Work Item ID."],
    options: {
      "--version": { description: "Expected current Work Item version." },
      "--title": { description: "Updated Work Item title." },
      "--description": { description: "Updated markdown description." },
      "--priority": { description: "Priority: low, medium, high, or urgent." },
      "--parent": {
        description: "Attach under a same-Tenant parent Work Item ID.",
      },
      "--clear-parent": {
        description: "Detach this Work Item from its parent.",
        boolean: true,
      },
      "--deliverables": {
        description: "Replace structured deliverables with this JSON array.",
      },
      "--deliverables-file": {
        description: "Read deliverables JSON array from a file or - for stdin.",
      },
      "--wait-reason": { description: "Update wait reason while waiting." },
      "--wake-source": { description: "Update wake source while waiting." },
    },
    examples: [
      'teamhub work-item update wi_child_1 --version 1 --parent wi_parent_1 --deliverables \'[{"kind":"report","label":"Audit","ref":"docs/audit.md"}]\'',
    ],
    notes: [],
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["work_item_id", "expected_version"],
      properties: {
        work_item_id: { type: "string", minLength: 1, maxLength: 64 },
        expected_version: { type: "integer", minimum: 1 },
        title: { type: "string", minLength: 1, maxLength: 240 },
        description: { type: "string", maxLength: 50000 },
        priority: { enum: ["low", "medium", "high", "urgent"] },
        parent_work_item_id: { type: "string", minLength: 1, maxLength: 64 },
        clear_parent: { type: "boolean" },
        deliverables: { type: "array", maxItems: 30, items: deliverableSchema },
        wait_reason: { type: "string", maxLength: 500 },
        wake_source: { type: "string", maxLength: 200 },
      },
    },
    outputSchema: workItemOutputSchema,
    async normalize(args, reader) {
      assertPositionals(args, 1, 1);
      const workItemId = args.positionals[0]!.trim();
      const expectedVersion = parsePositiveIntFlag(
        requiredOption(args, "--version"),
        "--version",
      );
      const title = option(args, "--title")?.trim();
      const description = option(args, "--description");
      const rawPriority = option(args, "--priority");
      let priority: WorkItemPriority | undefined;
      if (rawPriority !== undefined) {
        if (!PRIORITIES.has(rawPriority as WorkItemPriority)) {
          throw invalidFlag(
            "--priority",
            "invalid_value",
            "must be low, medium, high, or urgent.",
          );
        }
        priority = rawPriority as WorkItemPriority;
      }
      const parentId = option(args, "--parent")?.trim();
      const clearParent = Boolean(args.options["--clear-parent"]);
      if (parentId && clearParent) {
        throw invalidFlag(
          "--clear-parent",
          "conflict",
          "cannot be combined with --parent.",
        );
      }
      const deliverables = await readOptionalDeliverables(args, reader);
      const waitReason = option(args, "--wait-reason");
      const wakeSource = option(args, "--wake-source");
      if (
        title === undefined &&
        description === undefined &&
        priority === undefined &&
        parentId === undefined &&
        !clearParent &&
        deliverables === undefined &&
        waitReason === undefined &&
        wakeSource === undefined
      ) {
        throw invalidFlag(
          "--title",
          "missing",
          "provide at least one field to update.",
        );
      }
      return {
        input: {
          work_item_id: workItemId,
          expected_version: expectedVersion,
          ...(title !== undefined ? { title } : {}),
          ...(description !== undefined ? { description } : {}),
          ...(priority ? { priority } : {}),
          ...(parentId ? { parent_work_item_id: parentId } : {}),
          ...(clearParent ? { clear_parent: true } : {}),
          ...(deliverables !== undefined ? { deliverables } : {}),
          ...(waitReason !== undefined ? { wait_reason: waitReason } : {}),
          ...(wakeSource !== undefined ? { wake_source: wakeSource } : {}),
        },
      };
    },
    async execute(input, { client, operationId }) {
      const body: WorkItemApiComponents["schemas"]["AgentCliWorkItemUpdateRequest"] =
        {
          invocation_id: agentOperationInvocationId(operationId ?? ""),
          work_item_id: String(input.work_item_id),
          expected_version: Number(input.expected_version),
          ...(typeof input.title === "string" ? { title: input.title } : {}),
          ...(typeof input.description === "string"
            ? { description: input.description }
            : {}),
          ...(typeof input.priority === "string"
            ? { priority: input.priority as WorkItemPriority }
            : {}),
          ...(typeof input.parent_work_item_id === "string"
            ? { parent_work_item_id: input.parent_work_item_id }
            : {}),
          ...(input.clear_parent === true ? { clear_parent: true } : {}),
          ...(Array.isArray(input.deliverables)
            ? { deliverables: input.deliverables as WorkItemDeliverable[] }
            : {}),
          ...(typeof input.wait_reason === "string"
            ? { wait_reason: input.wait_reason }
            : {}),
          ...(typeof input.wake_source === "string"
            ? { wake_source: input.wake_source }
            : {}),
        };
      return await teamHubData(
        client.api.POST("/api/agent/v1/work-items/updates", { body }),
      );
    },
    render: renderWorkItemDetail,
  },
  {
    command: ["work-item", "close"],
    toolName: "work_item_transition",
    description:
      "Close or transition an assigned Work Item with transactional Close Guard protection; pass --force and --reason to override open blockers.",
    readOnly: false,
    tier: "B",
    schema: true,
    unavailableInTask:
      "work-item close is unavailable inside a Task context; ask the coordinator Room instead.",
    discoveryTags: ["work-item", "close", "resolve", "force", "close-guard"],
    usage: [
      "<work-item-id> --version <n> [--state resolved|open|in_progress|waiting] [--resolution completed|failed|not_planned|duplicate] [--wait-reason <text>] [--wake-source <text>] [--force --reason <text>]",
    ],
    arguments: ["<work-item-id>  Target Work Item ID."],
    options: {
      "--version": { description: "Expected current Work Item version." },
      "--state": {
        description:
          "Target state (defaults to resolved): open, in_progress, waiting, or resolved.",
      },
      "--resolution": {
        description:
          "Resolution when state is resolved: completed, failed, not_planned, or duplicate.",
      },
      "--wait-reason": { description: "Waiting reason when state is waiting." },
      "--wake-source": { description: "Wake source when state is waiting." },
      "--force": {
        description:
          "Override the transactional Close Guard when open decisions or unresolved child items exist (requires --reason).",
        boolean: true,
      },
      "--reason": {
        description:
          "Audit reason recorded in timeline and comment history when --force is set (1-500 chars).",
      },
    },
    examples: [
      "teamhub work-item close wi_example_1 --version 2 --resolution completed",
      'teamhub work-item close wi_example_1 --version 2 --force --reason "Superseded by PR #850"',
    ],
    notes: [
      "Close Guard rejects closing while pending decisions, unresolved child work items, or active task execution remain unless --force and --reason are both provided.",
    ],
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["work_item_id", "expected_version", "state"],
      properties: {
        work_item_id: { type: "string", minLength: 1, maxLength: 64 },
        expected_version: { type: "integer", minimum: 1 },
        state: { enum: ["open", "in_progress", "waiting", "resolved"] },
        resolution: {
          enum: ["completed", "failed", "not_planned", "duplicate"],
        },
        wait_reason: { type: "string", minLength: 1, maxLength: 500 },
        wake_source: { type: "string", minLength: 1, maxLength: 200 },
        force: { type: "boolean" },
        force_reason: { type: "string", minLength: 1, maxLength: 500 },
      },
    },
    outputSchema: workItemOutputSchema,
    async normalize(args) {
      assertPositionals(args, 1, 1);
      const workItemId = args.positionals[0]!.trim();
      const expectedVersion = parsePositiveIntFlag(
        requiredOption(args, "--version"),
        "--version",
      );
      const rawState = option(args, "--state") ?? "resolved";
      if (!STATES.has(rawState as WorkItemState)) {
        throw invalidFlag(
          "--state",
          "invalid_value",
          "must be open, in_progress, waiting, or resolved.",
        );
      }
      const state = rawState as WorkItemState;
      const rawResolution = option(args, "--resolution");
      let resolution: WorkItemResolution | undefined;
      if (rawResolution !== undefined) {
        if (!RESOLUTIONS.has(rawResolution as WorkItemResolution)) {
          throw invalidFlag(
            "--resolution",
            "invalid_value",
            "must be completed, failed, not_planned, or duplicate.",
          );
        }
        resolution = rawResolution as WorkItemResolution;
      }
      const waitReason = option(args, "--wait-reason")?.trim();
      const wakeSource = option(args, "--wake-source")?.trim();
      const force = Boolean(args.options["--force"]);
      const reason = option(args, "--reason")?.trim();
      if (force) {
        if (state !== "resolved") {
          throw invalidFlag(
            "--force",
            "conflict",
            "can only be used when closing (--state resolved).",
          );
        }
        if (!reason || [...reason].length > 500) {
          throw invalidFlag(
            "--reason",
            "missing",
            "must be 1 to 500 characters when --force is set.",
          );
        }
      } else if (reason) {
        throw invalidFlag(
          "--reason",
          "conflict",
          "requires --force to be set.",
        );
      }
      return {
        input: {
          work_item_id: workItemId,
          expected_version: expectedVersion,
          state,
          ...(resolution ? { resolution } : {}),
          ...(waitReason ? { wait_reason: waitReason } : {}),
          ...(wakeSource ? { wake_source: wakeSource } : {}),
          ...(force ? { force: true, force_reason: reason } : {}),
        },
      };
    },
    async execute(input, { client, operationId }) {
      const body: WorkItemApiComponents["schemas"]["AgentCliWorkItemTransitionRequest"] =
        {
          invocation_id: agentOperationInvocationId(operationId ?? ""),
          work_item_id: String(input.work_item_id),
          expected_version: Number(input.expected_version),
          state: input.state as WorkItemState,
          ...(typeof input.resolution === "string"
            ? { resolution: input.resolution as WorkItemResolution }
            : {}),
          ...(typeof input.wait_reason === "string"
            ? { wait_reason: input.wait_reason }
            : {}),
          ...(typeof input.wake_source === "string"
            ? { wake_source: input.wake_source }
            : {}),
          ...(input.force === true ? { force: true } : {}),
          ...(typeof input.force_reason === "string"
            ? { force_reason: input.force_reason }
            : {}),
        };
      return await teamHubData(
        client.api.POST("/api/agent/v1/work-items/transitions", { body }),
      );
    },
    render: renderWorkItemDetail,
  },
];
