import { agentOperationInvocationId } from "./business-routes.js";
import type { CommandDefinition } from "./command-definition.js";
import { assertPositionals, option, requiredOption } from "./command-input.js";
import { displayText } from "./display-text.js";
import { operationHeaders, teamHubData } from "./http-client.js";
import { invalidFlag } from "./input-issues.js";

type Json = Record<string, unknown>;

const flag = (description: string, repeatable = false) => ({
  description,
  ...(repeatable ? { repeatable: true } : {}),
});

const optional = (key: string, value: unknown) =>
  value === undefined ? {} : { [key]: value };

const singleLineText = (value: unknown): string =>
  displayText(value ?? "")
    .replace(/\s+/gu, " ")
    .trim();

const integer = (
  value: string | undefined,
  flagName: string,
  min: number,
  max: number,
): number | undefined => {
  if (value === undefined) return undefined;
  if (!/^-?\d+$/u.test(value.trim())) {
    throw invalidFlag(flagName, "invalid_type", "must be an integer.");
  }
  const parsed = Number.parseInt(value.trim(), 10);
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
    throw invalidFlag(
      flagName,
      "out_of_range",
      `must be an integer between ${min} and ${max}.`,
    );
  }
  return parsed;
};

/**
 * Builds `runs` and `cancel-run` subcommands for either the primary
 * `automation` domain or its `routine` compatibility alias.
 */
export function buildAutomationRunCommands(
  group: "automation" | "routine",
): readonly CommandDefinition[] {
  const isAlias = group === "routine";
  const noun = isAlias ? "Routine" : "Automation";
  const aliasPrefix = isAlias
    ? "Compatibility alias for teamhub automation. "
    : "";

  const runsCmd: CommandDefinition = {
    command: [group, "runs"],
    toolName: "list_routine_runs",
    tier: "A",
    readOnly: true,
    schema: true,
    operationId: false,
    compatibilityAlias: isAlias,
    discoveryTags: isAlias
      ? ["routine", "runs", "history"]
      : [
          "automation",
          "runs",
          "history",
          "executions",
          "logs",
          "status",
          "routine",
        ],
    discoveryAliases: isAlias
      ? ["routine runs", "routine history"]
      : ["automation runs", "automation history", "execution history"],
    description: `${aliasPrefix}List execution history runs for one ${noun}, newest first.`,
    usage: [
      `teamhub ${group} runs <${group}-id> [--limit 1-100] [--cursor <cursor>] [--target-agent-id <actor-id>]`,
    ],
    arguments: [`<${group}-id>  ${noun} ID from teamhub ${group} list.`],
    options: {
      "--limit": flag("Maximum runs to return (1-100, default 25)."),
      "--cursor": flag("Pagination cursor from a previous runs query."),
      "--target-agent-id": flag(
        "Optional active General Agent Actor ID owned by your Sponsor; reads runs from that Agent's Direct Room.",
      ),
    },
    defaultTarget: "room-or-task",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["routine_id"],
      properties: {
        routine_id: { type: "string", minLength: 1, maxLength: 64 },
        limit: { type: "integer", minimum: 1, maximum: 100 },
        cursor: { type: "string", minLength: 1, maxLength: 512 },
        target_agent_id: { type: "string", minLength: 1, maxLength: 64 },
      },
    },
    outputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["runs", "has_more"],
      properties: {
        runs: { type: "array", items: { type: "object" } },
        has_more: { type: "boolean" },
        next_cursor: { type: "string" },
      },
    },
    normalize: async (args) => {
      assertPositionals(args, 1);
      const routineId = args.positionals[0]!.trim();
      if (!routineId) {
        throw invalidFlag(
          `<${group}-id>`,
          "invalid_value",
          "must not be empty.",
        );
      }
      return {
        input: {
          routine_id: routineId,
          ...optional(
            "limit",
            integer(option(args, "--limit"), "--limit", 1, 100),
          ),
          ...optional("cursor", option(args, "--cursor")),
          ...optional("target_agent_id", option(args, "--target-agent-id")),
        },
      };
    },
    execute: async (input, context) =>
      await teamHubData(
        context.client.api.POST("/api/agent/v1/routines/runs/query", {
          body: input as never,
        }),
      ),
    render: (result) => {
      const runs = (result.runs as Json[] | undefined) ?? [];
      if (!runs.length) return "No execution runs recorded.";
      const lines = [
        `${runs.length} run${runs.length === 1 ? "" : "s"}`,
        "",
        "RUN ID  STATUS  TRIGGER  STARTED AT  DETAIL",
        ...runs.map((run) => {
          const folded =
            typeof run.folded_event_count === "number" &&
            run.folded_event_count > 0
              ? ` (+${run.folded_event_count} folded)`
              : "";
          const delivery =
            typeof run.external_delivery_status === "string" &&
            run.external_delivery_status
              ? ` [delivery=${singleLineText(run.external_delivery_status)}${typeof run.external_delivery_detail === "string" && run.external_delivery_detail ? `: ${singleLineText(run.external_delivery_detail)}` : ""}]`
              : "";
          const detail =
            typeof run.error_message === "string" && run.error_message
              ? `error: ${singleLineText(run.error_message)}`
              : typeof run.summary === "string" && run.summary
                ? singleLineText(run.summary)
                : typeof run.trigger_payload_summary === "string" &&
                    run.trigger_payload_summary
                  ? singleLineText(run.trigger_payload_summary)
                  : "—";
          return [
            singleLineText(run.id),
            singleLineText(run.status),
            `${singleLineText(run.trigger_kind)}${folded}`,
            singleLineText(run.started_at),
            `${detail}${delivery}`,
          ].join("  ");
        }),
      ];
      if (result.has_more && typeof result.next_cursor === "string") {
        lines.push("", `Next cursor: ${result.next_cursor}`);
      }
      return lines.join("\n");
    },
  };

  const cancelRunCmd: CommandDefinition = {
    command: [group, "cancel-run"],
    toolName: "cancel_routine_run",
    tier: "B",
    readOnly: false,
    schema: true,
    operationId: true,
    compatibilityAlias: isAlias,
    unavailableInTask: `${group} cancel-run is unavailable inside a Task context; ask the coordinator Room Meta instead.`,
    discoveryTags: isAlias
      ? ["routine", "cancel-run", "cancel", "stop"]
      : [
          "automation",
          "cancel-run",
          "cancel",
          "stop",
          "abort",
          "run",
          "routine",
        ],
    discoveryAliases: isAlias
      ? ["cancel routine run"]
      : ["cancel automation run", "stop automation run"],
    description: `${aliasPrefix}Cancel a currently running execution of one ${noun}.`,
    usage: [
      `teamhub ${group} cancel-run <${group}-id> --run <run-id> [--target-agent-id <actor-id>]`,
    ],
    arguments: [`<${group}-id>  ${noun} ID from teamhub ${group} list.`],
    options: {
      "--run": flag("Running execution ID (rrun_...) from runs."),
      "--target-agent-id": flag(
        "Optional active General Agent Actor ID owned by your Sponsor; targets runs in that Agent's Direct Room.",
      ),
    },
    defaultTarget: "room",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["routine_id", "run_id"],
      properties: {
        routine_id: { type: "string", minLength: 1, maxLength: 64 },
        run_id: { type: "string", minLength: 1, maxLength: 64 },
        target_agent_id: { type: "string", minLength: 1, maxLength: 64 },
      },
    },
    outputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["run"],
      properties: {
        run: { type: "object" },
      },
    },
    normalize: async (args) => {
      assertPositionals(args, 1);
      const routineId = args.positionals[0]!.trim();
      if (!routineId) {
        throw invalidFlag(
          `<${group}-id>`,
          "invalid_value",
          "must not be empty.",
        );
      }
      const runId = requiredOption(args, "--run").trim();
      if (!runId) {
        throw invalidFlag("--run", "invalid_value", "must not be empty.");
      }
      return {
        input: {
          routine_id: routineId,
          run_id: runId,
          ...optional("target_agent_id", option(args, "--target-agent-id")),
        },
      };
    },
    execute: async (input, context) =>
      await teamHubData(
        context.client.api.POST("/api/agent/v1/routines/runs/cancel", {
          body: {
            ...input,
            invocation_id: agentOperationInvocationId(context.operationId!),
          } as never,
          headers: operationHeaders(context.operationId),
        }),
      ),
    render: (result) => {
      const run = (result.run ?? {}) as Json;
      if (run.status === "running") {
        return `Cancellation requested for ${noun.toLowerCase()} run ${singleLineText(run.id)} (status=running)`;
      }
      return `Canceled ${noun.toLowerCase()} run ${singleLineText(run.id)} (status=${singleLineText(run.status)})`;
    },
  };

  const reportSourceFailureCmd: CommandDefinition = {
    command: [group, "report-source-failure"],
    toolName: "report_routine_source_failure",
    tier: "B",
    readOnly: false,
    schema: true,
    operationId: true,
    compatibilityAlias: isAlias,
    discoveryTags: isAlias
      ? ["routine", "source-failure", "fail-loud"]
      : [
          "automation",
          "source-failure",
          "missing-source",
          "fail-loud",
          "alert",
          "routine",
        ],
    discoveryAliases: isAlias
      ? ["report routine source failure"]
      : ["report automation source failure", "record missing source"],
    description: `${aliasPrefix}Record a disconnected, expired, or unreachable external data source failure (failed_missing_source) for one ${noun}.`,
    usage: [
      `teamhub ${group} report-source-failure <${group}-id> --source <name> --reason <detail> [--target-agent-id <actor-id>]`,
    ],
    arguments: [`<${group}-id>  ${noun} ID from teamhub ${group} list.`],
    options: {
      "--source": flag(
        "Name or identifier of the disconnected, expired, or failed external data source.",
      ),
      "--reason": flag(
        "Concise error reason explaining why the external data source could not be read.",
      ),
      "--target-agent-id": flag(
        "Optional active General Agent Actor ID owned by your Sponsor; targets runs in that Agent's Direct Room.",
      ),
    },
    defaultTarget: "room-or-task",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["routine_id", "source", "reason"],
      properties: {
        routine_id: { type: "string", minLength: 1, maxLength: 64 },
        source: { type: "string", minLength: 1, maxLength: 120 },
        reason: { type: "string", minLength: 1, maxLength: 500 },
        target_agent_id: { type: "string", minLength: 1, maxLength: 64 },
      },
    },
    outputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["run"],
      properties: {
        run: { type: "object" },
      },
    },
    normalize: async (args) => {
      assertPositionals(args, 1);
      const routineId = args.positionals[0]!.trim();
      if (!routineId) {
        throw invalidFlag(
          `<${group}-id>`,
          "invalid_value",
          "must not be empty.",
        );
      }
      const source = requiredOption(args, "--source").trim();
      if (!source || source.length > 120) {
        throw invalidFlag(
          "--source",
          "out_of_range",
          "must be 1 to 120 characters.",
        );
      }
      const reason = requiredOption(args, "--reason").trim();
      if (!reason || reason.length > 500) {
        throw invalidFlag(
          "--reason",
          "out_of_range",
          "must be 1 to 500 characters.",
        );
      }
      return {
        input: {
          routine_id: routineId,
          source,
          reason,
          ...optional("target_agent_id", option(args, "--target-agent-id")),
        },
      };
    },
    execute: async (input, context) =>
      await teamHubData(
        context.client.api.POST("/api/agent/v1/routines/runs/source-failure", {
          body: {
            ...input,
            invocation_id: agentOperationInvocationId(context.operationId!),
          } as never,
          headers: operationHeaders(context.operationId),
        }),
      ),
    render: (result) => {
      const run = (result.run ?? {}) as Json;
      return `Recorded missing-source failure on ${noun.toLowerCase()} run ${singleLineText(run.id)} (status=${singleLineText(run.status)})`;
    },
  };

  return [runsCmd, cancelRunCmd, reportSourceFailureCmd];
}
