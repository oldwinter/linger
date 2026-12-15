import { agentOperationInvocationId } from "./business-routes.js";
import { renderBusinessResult } from "./business-render.js";
import type { CommandDefinition, CommandOption } from "./command-definition.js";
import {
  assertPositionals,
  markdownBodySource,
  option,
} from "./command-input.js";
import { operationHeaders, teamHubData } from "./http-client.js";
import {
  conflictingFlags,
  echo,
  flagOutOfRange,
  invalidFlag,
} from "./input-issues.js";

type Json = Record<string, unknown>;

const optFlag = (description: string): CommandOption => ({ description });

const optionalField = (field: string, value: unknown): Json =>
  value === undefined ? {} : { [field]: value };

const watchPrBodyOptions = {
  "--content": optFlag(
    "Inline Markdown standing instruction; outside code, \\n, \\t and \\\\ are decoded.",
  ),
  "--file": optFlag(
    "Read UTF-8 standing instruction from a file or - for stdin.",
  ),
} as const;

const teamHubIdPattern = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/u;
const headShaPattern = /^[0-9a-fA-F]{7,40}$/u;
const daysDurationPattern = /^([1-9]\d*)d(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/iu;
const unitDurationPattern = /^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/iu;
const minWatchDurationSeconds = 60;
const maxWatchDurationSeconds = 7 * 24 * 3600;

export function normalizePullRequestRef(raw: string): string {
  const trimmed = raw.trim();
  const urlMatch =
    /^(?:https?:\/\/)?(?:www\.)?github\.com\/([A-Za-z0-9][A-Za-z0-9-]{0,38})\/([A-Za-z0-9._-]{1,100})\/pulls?\/([1-9]\d*)(?:\/(?:files|commits|checks))?(?:[/?#].*)?$/iu.exec(
      trimmed,
    );
  if (urlMatch) {
    return `${urlMatch[1]!.toLowerCase()}/${urlMatch[2]!.toLowerCase()}#${urlMatch[3]!}`;
  }
  const shortMatch =
    /^([A-Za-z0-9][A-Za-z0-9-]{0,38})\/([A-Za-z0-9._-]{1,100})#([1-9]\d*)$/u.exec(
      trimmed,
    );
  if (shortMatch) {
    return `${shortMatch[1]!.toLowerCase()}/${shortMatch[2]!.toLowerCase()}#${shortMatch[3]!}`;
  }
  throw invalidFlag(
    "<pr>",
    "invalid_format",
    `expected owner/repo#number or a github.com pull request URL; got ${echo(raw)}.`,
  );
}

function parseWatchDurationFlag(raw: string): string {
  const trimmed = raw.trim().toLowerCase();
  let totalSeconds: number;
  const daysMatch = daysDurationPattern.exec(trimmed);
  if (daysMatch) {
    totalSeconds =
      Number(daysMatch[1]!) * 86_400 +
      Number(daysMatch[2] ?? "0") * 3_600 +
      Number(daysMatch[3] ?? "0") * 60 +
      Number(daysMatch[4] ?? "0");
  } else {
    const unitMatch = unitDurationPattern.exec(trimmed);
    if (!unitMatch || (!unitMatch[1] && !unitMatch[2] && !unitMatch[3])) {
      throw invalidFlag(
        "--for",
        "invalid_format",
        `expected duration like 30m, 2h, or 1d (up to 7d); got ${echo(raw)}.`,
      );
    }
    totalSeconds =
      Number(unitMatch[1] ?? "0") * 3_600 +
      Number(unitMatch[2] ?? "0") * 60 +
      Number(unitMatch[3] ?? "0");
  }
  if (
    totalSeconds < minWatchDurationSeconds ||
    totalSeconds > maxWatchDurationSeconds
  ) {
    throw invalidFlag(
      "--for",
      "out_of_range",
      `expected duration between 1m and 7d; got ${echo(raw)}.`,
    );
  }
  return trimmed;
}

function parseBoundedIntFlag(
  raw: string | undefined,
  flagName: string,
  min: number,
  max: number,
): number | undefined {
  if (raw === undefined) return undefined;
  if (!/^(?:0|[1-9]\d*)$/u.test(raw)) {
    throw invalidFlag(
      flagName,
      "invalid_type",
      `expected integer between ${min} and ${max}; got ${echo(raw)}.`,
    );
  }
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
    throw flagOutOfRange(flagName, min, max, raw);
  }
  return parsed;
}

function validateIdFlag(
  raw: string | undefined,
  flagName: string,
): string | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (!teamHubIdPattern.test(trimmed)) {
    throw invalidFlag(
      flagName,
      "invalid_format",
      `expected a valid TeamHub identifier; got ${echo(raw)}.`,
    );
  }
  return trimmed;
}

const watchPrStateOutputSchema = {
  type: "object",
  properties: {
    pr_subject: { type: "string" },
    attempt: { type: "integer", minimum: 0, maximum: 3 },
    max_attempts: { type: "integer", minimum: 1, maximum: 3 },
    last_head_sha: { type: "string" },
    awaiting_push: { type: "boolean" },
    paused_reason: {
      type: "string",
      enum: [
        "merged",
        "closed",
        "ready_to_merge",
        "needs_owner",
        "stopped",
        "deadline_reached",
      ],
    },
    work_item_id: { type: "string" },
    task_id: { type: "string" },
  },
  required: ["pr_subject", "attempt", "max_attempts", "awaiting_push"],
  additionalProperties: false,
} as const;

function buildWatchPrCommand(
  group: "automation" | "routine",
): CommandDefinition {
  const isAlias = group === "routine";
  return {
    command: [group, "watch-pr"],
    toolName: "watch_pr_routine",
    tier: "B",
    compatibilityAlias: isAlias,
    discoveryTags: isAlias
      ? ["routine", "watch-pr", "pr", "github", "ci"]
      : [
          "automation",
          "watch-pr",
          "pr",
          "pull-request",
          "github",
          "ci",
          "monitor",
          "review",
          "routine",
        ],
    discoveryAliases: isAlias
      ? ["watch pull request"]
      : ["watch pr", "watch pull request", "monitor github pr", "auto fix ci"],
    description: isAlias
      ? "Compatibility alias for teamhub automation watch-pr. Create or replace a composite once_wait Automation watching a GitHub PR."
      : "Create or replace a composite once_wait Automation watching a GitHub PR with push-gated bounded safe repair and external reviewer guards.",
    readOnly: false,
    schema: true,
    operationId: true,
    defaultTarget: "room",
    unavailableInTask: `${group} watch-pr is unavailable inside a Task context; ask the coordinator Room Meta instead.`,
    usage: [
      `teamhub ${group} watch-pr <owner/repo#number|github-pr-url> [--for <duration> | --hours 1-168 | --by <rfc3339>] [--max-attempts 1-3] [--target-agent-id <actor-id>] [--work-item <id>] [--task-id <id>] [--head-sha <sha>] [--model <override>] [--effort low|medium|high|xhigh] [--name <name>] [--content <instruction>]`,
    ],
    arguments: [
      "<pr>  GitHub pull request reference (owner/repo#42 or https://github.com/owner/repo/pull/42).",
    ],
    options: {
      "--for": optFlag(
        "Relative watch horizon (e.g. 30m, 2h, 1d; default 2h, max 7d). Mutually exclusive with --by and --hours.",
      ),
      "--hours": optFlag(
        "Hours from now for the fallback deadline (1-168, alias for --for <n>h). Mutually exclusive with --for and --by.",
      ),
      "--by": optFlag(
        "Explicit fallback deadline in RFC 3339 with offset (max 7d ahead). Mutually exclusive with --for and --hours.",
      ),
      "--max-attempts": optFlag(
        "Maximum bounded automated repair attempts (1-3, default 2).",
      ),
      "--target-agent-id": optFlag(
        "Optional active General Agent Actor ID owned by your Sponsor; mounts this PR watch in that Agent's Direct Room.",
      ),
      "--work-item": optFlag(
        "Optional same-Tenant Work Item ID linked to this PR watch (first-class FK).",
      ),
      "--work-item-id": optFlag("Compatibility alias for --work-item."),
      "--task-id": optFlag("Optional Task ID linked to this PR watch."),
      "--head-sha": optFlag(
        "Optional initial PR head commit SHA (7-40 hex chars).",
      ),
      "--name": optFlag(
        "Optional Automation name; defaults to Watch PR <owner/repo#n>.",
      ),
      ...watchPrBodyOptions,
      "--model": optFlag(
        "Optional model or tier override when the Automation fires.",
      ),
      "--effort": optFlag(
        "Optional reasoning effort override when the Automation fires (low, medium, high, or xhigh).",
      ),
      "--mention-actor-id": optFlag(
        "Agent Actor ID to mention on wake; defaults to self (or target Agent when --target-agent-id is set).",
      ),
      "--timezone": optFlag("Optional IANA timezone for display."),
      "--quiet": {
        description:
          "Stay quiet without posting chat messages when unchanged (default on).",
        boolean: true,
      },
      "--no-quiet": {
        description: "Always post a Room update even when nothing changed.",
        boolean: true,
      },
      "--fail-loud": {
        description:
          "Alert explicitly when external data sources disconnect or fail (default on).",
        boolean: true,
      },
      "--no-fail-loud": {
        description:
          "Disable automatic loud alerts on missing external data sources.",
        boolean: true,
      },
    },
    examples: [
      `teamhub ${group} watch-pr oldwinter/linger#42 --for 2h --max-attempts 2`,
      `teamhub ${group} watch-pr https://github.com/oldwinter/linger/pull/42 --by 2026-12-30T18:00:00Z --head-sha abc1234 --work-item-id wi_1`,
    ],
    inputSchema: {
      type: "object",
      properties: {
        pr: { type: "string", minLength: 1, maxLength: 512 },
        for_duration: { type: "string", minLength: 2, maxLength: 32 },
        by: { type: "string", format: "date-time" },
        max_attempts: { type: "integer", minimum: 1, maximum: 3 },
        target_agent_id: { type: "string", minLength: 1, maxLength: 64 },
        work_item_id: { type: "string", minLength: 1, maxLength: 64 },
        task_id: { type: "string", minLength: 1, maxLength: 64 },
        head_sha: { type: "string", minLength: 7, maxLength: 40 },
        name: { type: "string", minLength: 1, maxLength: 120 },
        instruction: { type: "string", minLength: 1, maxLength: 50000 },
        mention_actor_id: { type: "string", minLength: 1, maxLength: 64 },
        model_override: { type: "string", minLength: 1, maxLength: 128 },
        reasoning_effort_override: {
          type: "string",
          enum: ["low", "medium", "high", "xhigh"],
        },
        timezone: { type: "string", minLength: 1, maxLength: 255 },
        quiet_when_unchanged: { type: "boolean" },
        fail_loud_on_missing_source: { type: "boolean" },
      },
      required: ["pr"],
      additionalProperties: false,
    },
    outputSchema: {
      type: "object",
      properties: {
        routine: {
          type: "object",
          properties: {
            watch_pr: watchPrStateOutputSchema,
          },
        },
      },
      required: ["routine"],
    },
    normalize: async (args, reader) => {
      assertPositionals(args, 1);
      const pr = normalizePullRequestRef(args.positionals[0]!);
      const forRaw = option(args, "--for");
      const hoursRaw = option(args, "--hours");
      const byRaw = option(args, "--by");
      const horizonFlags = [
        forRaw !== undefined ? "--for" : null,
        hoursRaw !== undefined ? "--hours" : null,
        byRaw !== undefined ? "--by" : null,
      ].filter((name): name is string => name !== null);
      if (horizonFlags.length > 1) {
        throw conflictingFlags(horizonFlags);
      }

      let forDuration: string | undefined;
      let by: string | undefined;
      if (byRaw !== undefined) {
        if (
          !/(?:Z|[+-]\d{2}:\d{2})$/u.test(byRaw) ||
          Number.isNaN(Date.parse(byRaw))
        ) {
          throw invalidFlag(
            "--by",
            "invalid_format",
            `expected RFC 3339 timestamp with offset; got ${echo(byRaw)}.`,
          );
        }
        by = byRaw;
      } else if (forRaw !== undefined) {
        forDuration = parseWatchDurationFlag(forRaw);
      } else if (hoursRaw !== undefined) {
        const hours = parseBoundedIntFlag(hoursRaw, "--hours", 1, 168)!;
        forDuration = `${hours}h`;
      }

      const maxAttempts = parseBoundedIntFlag(
        option(args, "--max-attempts"),
        "--max-attempts",
        1,
        3,
      );
      const targetAgentId = validateIdFlag(
        option(args, "--target-agent-id"),
        "--target-agent-id",
      );
      const workItemPrimary = validateIdFlag(
        option(args, "--work-item"),
        "--work-item",
      );
      const workItemAlias = validateIdFlag(
        option(args, "--work-item-id"),
        "--work-item-id",
      );
      if (workItemPrimary !== undefined && workItemAlias !== undefined) {
        throw conflictingFlags(["--work-item", "--work-item-id"]);
      }
      const workItemId = workItemPrimary ?? workItemAlias;
      const taskId = validateIdFlag(option(args, "--task-id"), "--task-id");
      const headShaRaw = option(args, "--head-sha");
      let headSha: string | undefined;
      if (headShaRaw !== undefined) {
        const trimmedSha = headShaRaw.trim().toLowerCase();
        if (!headShaPattern.test(trimmedSha)) {
          throw invalidFlag(
            "--head-sha",
            "invalid_format",
            `expected 7-40 hex commit SHA; got ${echo(headShaRaw)}.`,
          );
        }
        headSha = trimmedSha;
      }
      const customBody = await markdownBodySource(args, reader, false);
      const nameRaw = option(args, "--name");
      const name = nameRaw !== undefined ? nameRaw.trim() : undefined;
      const explicitMention = validateIdFlag(
        option(args, "--mention-actor-id"),
        "--mention-actor-id",
      );
      const mention = explicitMention ?? (targetAgentId ? undefined : "self");
      const timezone = option(args, "--timezone");
      const model = option(args, "--model");
      const rawEffort = option(args, "--effort");
      let effort: string | undefined;
      if (rawEffort !== undefined) {
        const normalizedEffort = rawEffort.trim().toLowerCase();
        if (!["low", "medium", "high", "xhigh"].includes(normalizedEffort)) {
          throw invalidFlag(
            "--effort",
            "invalid_value",
            `expected low, medium, high, or xhigh; got ${echo(rawEffort)}.`,
          );
        }
        effort = normalizedEffort;
      }

      const quietOn = option(args, "--quiet") !== undefined;
      const quietOff = option(args, "--no-quiet") !== undefined;
      if (quietOn && quietOff) {
        throw conflictingFlags(["--quiet", "--no-quiet"]);
      }
      const failLoudOn = option(args, "--fail-loud") !== undefined;
      const failLoudOff = option(args, "--no-fail-loud") !== undefined;
      if (failLoudOn && failLoudOff) {
        throw conflictingFlags(["--fail-loud", "--no-fail-loud"]);
      }

      const input: Json = {
        pr,
        ...optionalField("mention_actor_id", mention),
        ...optionalField("target_agent_id", targetAgentId),
        ...optionalField("for_duration", forDuration),
        ...optionalField("by", by),
        ...optionalField("max_attempts", maxAttempts),
        ...optionalField("work_item_id", workItemId),
        ...optionalField("task_id", taskId),
        ...optionalField("head_sha", headSha),
        ...optionalField("name", name),
        ...optionalField("instruction", customBody),
        ...optionalField("model_override", model),
        ...optionalField("reasoning_effort_override", effort),
        ...optionalField("timezone", timezone),
        ...optionalField(
          "quiet_when_unchanged",
          quietOn !== quietOff ? quietOn : undefined,
        ),
        ...optionalField(
          "fail_loud_on_missing_source",
          failLoudOn !== failLoudOff ? failLoudOn : undefined,
        ),
      };
      return { input };
    },
    execute: async (input, context) =>
      await teamHubData(
        context.client.api.POST("/api/agent/v1/routines/watch-pr", {
          body: {
            ...input,
            invocation_id: agentOperationInvocationId(context.operationId!),
          } as never,
          headers: operationHeaders(context.operationId),
        }),
      ),
    render: (result) => renderBusinessResult(`${group} watch-pr`, result),
  };
}

function buildWatchPrStopCommand(
  group: "automation" | "routine",
): CommandDefinition {
  const isAlias = group === "routine";
  return {
    command: [group, "watch-pr", "stop"],
    toolName: "stop_watch_pr_routine",
    tier: "B",
    compatibilityAlias: isAlias,
    discoveryTags: isAlias
      ? ["routine", "watch-pr", "stop"]
      : ["automation", "watch-pr", "stop", "cancel", "github", "pr", "routine"],
    discoveryAliases: isAlias
      ? ["stop watching pr"]
      : ["stop watch pr", "cancel pr watch"],
    description: isAlias
      ? "Compatibility alias for teamhub automation watch-pr stop. Stop an active composite watch-pr Automation."
      : "Stop an active composite watch-pr Automation for a GitHub PR.",
    readOnly: false,
    schema: true,
    operationId: true,
    defaultTarget: "room",
    unavailableInTask: `${group} watch-pr stop is unavailable inside a Task context; ask the coordinator Room Meta instead.`,
    usage: [
      `teamhub ${group} watch-pr stop <owner/repo#number|github-pr-url> [--target-agent-id <actor-id>] [--mention-actor-id <id>]`,
    ],
    arguments: [
      "<pr>  GitHub pull request reference (owner/repo#42 or https://github.com/owner/repo/pull/42).",
    ],
    options: {
      "--target-agent-id": optFlag(
        "Optional active General Agent Actor ID owned by your Sponsor; stops the PR watch in that Agent's Direct Room.",
      ),
      "--mention-actor-id": optFlag(
        "Optional Agent Actor ID filter; omit to stop any active watch for this PR in the room.",
      ),
    },
    examples: [
      `teamhub ${group} watch-pr stop oldwinter/linger#42`,
      `teamhub ${group} watch-pr stop https://github.com/oldwinter/linger/pull/42`,
    ],
    inputSchema: {
      type: "object",
      properties: {
        pr: { type: "string", minLength: 1, maxLength: 512 },
        target_agent_id: { type: "string", minLength: 1, maxLength: 64 },
        mention_actor_id: { type: "string", minLength: 1, maxLength: 64 },
      },
      required: ["pr"],
      additionalProperties: false,
    },
    outputSchema: {
      type: "object",
      properties: {
        stopped: { type: "boolean" },
        pr_subject: { type: "string" },
        routine_id: { type: "string" },
        routine: { type: "object" },
      },
      required: ["stopped", "pr_subject"],
      additionalProperties: false,
    },
    normalize: async (args) => {
      assertPositionals(args, 1);
      const pr = normalizePullRequestRef(args.positionals[0]!);
      const targetAgentId = validateIdFlag(
        option(args, "--target-agent-id"),
        "--target-agent-id",
      );
      const mention = validateIdFlag(
        option(args, "--mention-actor-id"),
        "--mention-actor-id",
      );
      return {
        input: {
          pr,
          ...optionalField("target_agent_id", targetAgentId),
          ...optionalField("mention_actor_id", mention),
        },
      };
    },
    execute: async (input, context) =>
      await teamHubData(
        context.client.api.POST("/api/agent/v1/routines/watch-pr/stop", {
          body: {
            ...input,
            invocation_id: agentOperationInvocationId(context.operationId!),
          } as never,
          headers: operationHeaders(context.operationId),
        }),
      ),
    render: (result) => {
      const prSubject = String(result.pr_subject);
      if (result.stopped === true) {
        const routineId =
          typeof result.routine_id === "string"
            ? ` (${result.routine_id})`
            : "";
        return `Stopped watch-pr for ${prSubject}${routineId}`;
      }
      return `No active watch-pr found for ${prSubject}`;
    },
  };
}

export const automationWatchPrCommandDefinitions: readonly CommandDefinition[] =
  [buildWatchPrCommand("automation"), buildWatchPrStopCommand("automation")];

export const routineWatchPrCommandDefinitions: readonly CommandDefinition[] = [
  buildWatchPrCommand("routine"),
  buildWatchPrStopCommand("routine"),
];
