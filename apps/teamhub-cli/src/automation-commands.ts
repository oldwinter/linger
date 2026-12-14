import { teamHubData } from "./http-client.js";
import type {
  CommandArguments,
  CommandDefinition,
  CommandInputReader,
  CommandOption,
} from "./command-definition.js";
import {
  assertPositionals,
  hasBareFlag,
  jsonSource,
  markdownBodySource,
  option,
  requiredOption,
  values,
} from "./command-input.js";
import { CliError } from "./errors.js";
import {
  conflictingFlags,
  echo,
  inputIssue,
  invalidFlag,
  invalidInput,
  missingFlag,
  usageError,
} from "./input-issues.js";
import { renderBusinessResult } from "./business-render.js";
import { buildAutomationRunCommands } from "./automation-run-commands.js";
import { parseEventRulesDsl } from "./event-rule-parser.js";
import { resolveRelativeRfc3339 } from "./relative-time.js";

type Json = Record<string, unknown>;

export interface AutomationCommandHelpers {
  readonly definition: (
    command: string[],
    toolName: string,
    description: string,
    options: Readonly<Record<string, CommandOption>>,
    normalize: CommandDefinition["normalize"],
    extras?: Partial<CommandDefinition>,
  ) => CommandDefinition;
  readonly validate: (
    tool: string,
    input: Json,
    wire?: Json,
    root?: string,
  ) => Promise<Json>;
  readonly flag: (description: string, repeatable?: boolean) => CommandOption;
  readonly bodyOptions: Readonly<Record<string, CommandOption>>;
  readonly jsonOptions: (
    name: string,
    description: string,
    json?: string,
  ) => Readonly<Record<string, CommandOption>>;
  readonly optional: (field: string, value: unknown) => Json;
  readonly integer: (
    value: string | undefined,
    label: string,
    min: number,
    max?: number,
  ) => number | undefined;
  readonly singleLineText: (value: unknown) => string;
}

const scheduleFlags = [
  "--daily",
  "--weekly",
  "--every-minutes",
  "--every-hours",
  "--at",
  "--in",
  "--cron",
  "--wait-source",
  "--wait-run",
  "--on",
  "--timezone",
  "--weekday",
  "--wait-key",
  "--wait-kind",
  "--wait-conclusion",
  "--by",
  "--for",
];

const REASONING_EFFORT_VALUES = ["low", "medium", "high", "xhigh"] as const;
const RUNS_IN_MODE_VALUES = ["room", "new_thread", "fresh_session"] as const;
const RESULTS_TO_MODE_VALUES = ["room", "thread", "none"] as const;
const WORKFLOW_CONCLUSION_VALUES = [
  "failure",
  "success",
  "cancelled",
  "timed_out",
] as const;

export function normalizeGitHubWorkflowRunKey(
  raw: string,
  flagName = "--wait-run",
): string {
  const trimmed = raw.trim();
  const urlMatch =
    /^(?:https?:\/\/)?(?:www\.)?github\.com\/([A-Za-z0-9][A-Za-z0-9-]{0,38})\/([A-Za-z0-9._-]{1,100})\/actions\/runs\/([1-9]\d*)(?:[/?#].*)?$/iu.exec(
      trimmed,
    );
  if (urlMatch) {
    return `${urlMatch[1]!.toLowerCase()}/${urlMatch[2]!.toLowerCase()}#run:${urlMatch[3]!}`;
  }
  const shortMatch =
    /^([A-Za-z0-9][A-Za-z0-9-]{0,38})\/([A-Za-z0-9._-]{1,100})#run:([1-9]\d*)$/iu.exec(
      trimmed,
    );
  if (shortMatch) {
    return `${shortMatch[1]!.toLowerCase()}/${shortMatch[2]!.toLowerCase()}#run:${shortMatch[3]!}`;
  }
  throw invalidFlag(
    flagName,
    "invalid_format",
    `expected https://github.com/<owner>/<repo>/actions/runs/<runId> or <owner>/<repo>#run:<runId>; got ${echo(raw)}.`,
  );
}

function parseEnumFlag<T extends string>(
  raw: string | undefined,
  flagName: string,
  allowed: readonly T[],
): T | undefined {
  if (raw === undefined) return undefined;
  const normalized = raw.trim().toLowerCase();
  if (!(allowed as readonly string[]).includes(normalized)) {
    throw invalidFlag(
      flagName,
      "invalid_value",
      `expected one of ${allowed.join(", ")}; got ${echo(raw)}.`,
    );
  }
  return normalized as T;
}

const triggerOptionsOutputSchema = {
  type: "object",
  additionalProperties: false,
  required: [
    "room_id",
    "cadences",
    "limits",
    "app_listeners",
    "once_wait_sources",
    "watch_pr_event_kinds",
    "webhooks",
    "availability",
  ],
  properties: {
    room_id: { type: "string" },
    cadences: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["kind", "description", "cli_flags", "requires_timezone"],
        properties: {
          kind: { type: "string" },
          description: { type: "string" },
          cli_flags: { type: "array", items: { type: "string" } },
          requires_timezone: { type: "boolean" },
        },
      },
    },
    limits: {
      type: "object",
      additionalProperties: false,
      required: [
        "min_interval_minutes",
        "max_interval_minutes",
        "interval_step_minutes",
        "max_routines_per_room",
        "once_wait_default_ttl_seconds",
        "watch_pr_default_ttl_seconds",
        "watch_pr_max_ttl_seconds",
        "watch_pr_default_max_attempts",
        "watch_pr_max_attempts",
      ],
      properties: {
        min_interval_minutes: { type: "integer" },
        max_interval_minutes: { type: "integer" },
        interval_step_minutes: { type: "integer" },
        max_routines_per_room: { type: "integer" },
        once_wait_default_ttl_seconds: { type: "integer" },
        watch_pr_default_ttl_seconds: { type: "integer" },
        watch_pr_max_ttl_seconds: { type: "integer" },
        watch_pr_default_max_attempts: { type: "integer" },
        watch_pr_max_attempts: { type: "integer" },
        max_event_rules_per_routine: { type: "integer" },
        max_folded_events_per_run: { type: "integer" },
      },
    },
    app_listeners: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: [
          "app",
          "connected",
          "active_listener_count",
          "listener_enabled",
        ],
        properties: {
          app: { type: "string" },
          connected: { type: "boolean" },
          active_listener_count: { type: "integer" },
          listener_enabled: { type: "boolean" },
        },
      },
    },
    once_wait_sources: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: [
          "source",
          "description",
          "key_format",
          "watch_pr_supported",
          "event_kinds",
        ],
        properties: {
          source: { type: "string" },
          description: { type: "string" },
          key_format: { type: "string" },
          watch_pr_supported: { type: "boolean" },
          event_kinds: {
            type: "array",
            items: {
              type: "object",
              additionalProperties: false,
              required: ["kind", "description"],
              properties: {
                kind: { type: "string" },
                description: { type: "string" },
              },
            },
          },
        },
      },
    },
    watch_pr_event_kinds: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["kind", "description"],
        properties: {
          kind: { type: "string" },
          description: { type: "string" },
        },
      },
    },
    event_listener_sources: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: [
          "source",
          "description",
          "connected",
          "events",
          "filter_keys",
        ],
        properties: {
          source: { type: "string" },
          description: { type: "string" },
          connected: { type: "boolean" },
          connection_hint: { type: "string" },
          events: {
            type: "array",
            items: {
              type: "object",
              additionalProperties: false,
              required: ["kind", "description"],
              properties: {
                kind: { type: "string" },
                description: { type: "string" },
              },
            },
          },
          filter_keys: { type: "array", items: { type: "string" } },
        },
      },
    },
    webhooks: {
      type: "object",
      additionalProperties: false,
      required: ["supported_adapters", "endpoints"],
      properties: {
        supported_adapters: { type: "array", items: { type: "string" } },
        endpoints: {
          type: "array",
          items: {
            type: "object",
            additionalProperties: false,
            required: ["id", "name", "adapter", "enabled"],
            properties: {
              id: { type: "string" },
              name: { type: "string" },
              adapter: { type: "string" },
              enabled: { type: "boolean" },
            },
          },
        },
      },
    },
    availability: {
      type: "object",
      additionalProperties: false,
      required: ["connected_apps", "room_routines", "webhooks"],
      properties: {
        connected_apps: { enum: ["available", "unavailable", "unconfigured"] },
        room_routines: { enum: ["available", "unavailable", "unconfigured"] },
        webhooks: { enum: ["available", "unavailable", "unconfigured"] },
        warnings: { type: "array", items: { type: "string" } },
      },
    },
  },
} as const;

export function createAutomationCommandDefinitions(
  helpers: AutomationCommandHelpers,
): {
  readonly automations: readonly CommandDefinition[];
  readonly routines: readonly CommandDefinition[];
} {
  const {
    definition,
    validate,
    flag,
    bodyOptions,
    jsonOptions,
    optional,
    integer,
    singleLineText,
  } = helpers;

  async function schedule(
    args: CommandArguments,
    reader: CommandInputReader,
  ): Promise<unknown> {
    const jsonProvided = ["--schedule", "--schedule-file"].some(
      (name) => option(args, name) !== undefined,
    );
    const daily = option(args, "--daily"),
      weekly = option(args, "--weekly"),
      everyMinutes = option(args, "--every-minutes"),
      everyHours = option(args, "--every-hours"),
      at = option(args, "--at"),
      inDuration = option(args, "--in"),
      cron = option(args, "--cron"),
      waitSource = option(args, "--wait-source"),
      waitRun = option(args, "--wait-run"),
      waitKey = option(args, "--wait-key"),
      waitKinds = values(args, "--wait-kind"),
      waitConclusion = option(args, "--wait-conclusion"),
      by = option(args, "--by"),
      forDuration = option(args, "--for"),
      onRules = values(args, "--on"),
      timezone = option(args, "--timezone"),
      weekdays = values(args, "--weekday");
    const primaryWait = waitSource !== undefined || waitRun !== undefined;
    const primaryEventListener = onRules.length > 0;
    const simple = [
      daily,
      weekly,
      everyMinutes,
      everyHours,
      at,
      inDuration,
      cron,
      primaryWait ? "wait" : undefined,
      primaryEventListener ? "event_listener" : undefined,
    ].filter((value) => value !== undefined).length;
    if (jsonProvided) {
      if (
        simple ||
        timezone !== undefined ||
        weekdays.length ||
        waitKey !== undefined ||
        waitKinds.length ||
        waitConclusion !== undefined ||
        by !== undefined ||
        forDuration !== undefined
      )
        throw conflictingFlags([
          option(args, "--schedule") !== undefined
            ? "--schedule"
            : "--schedule-file",
          ...scheduleFlags.filter(
            (name) =>
              option(args, name) !== undefined || values(args, name).length > 0,
          ),
        ]);
      return jsonSource(args, reader, "--schedule", "--schedule-file");
    }
    if (!simple)
      throw missingFlag([...scheduleFlags.slice(0, 10), "--schedule"]);
    if (simple > 1)
      throw conflictingFlags(
        scheduleFlags
          .slice(0, 10)
          .filter(
            (name) =>
              option(args, name) !== undefined || values(args, name).length > 0,
          ),
      );
    const hasWaitExtras =
      waitKey !== undefined ||
      waitKinds.length > 0 ||
      waitConclusion !== undefined ||
      by !== undefined ||
      forDuration !== undefined;
    if (primaryEventListener) {
      if (weekdays.length) throw conflictingFlags(["--on", "--weekday"]);
      if (hasWaitExtras) {
        const extraFlag = [
          "--wait-key",
          "--wait-kind",
          "--wait-conclusion",
          "--by",
          "--for",
        ].find(
          (name) =>
            option(args, name) !== undefined || values(args, name).length > 0,
        )!;
        throw conflictingFlags(["--on", extraFlag]);
      }
      return {
        kind: "event_listener",
        event_rules: parseEventRulesDsl(onRules),
        ...optional("timezone", timezone),
      };
    }
    if (primaryWait) {
      if (weekdays.length)
        throw conflictingFlags([
          waitRun !== undefined ? "--wait-run" : "--wait-source",
          "--weekday",
        ]);
      const source =
        waitSource !== undefined ? waitSource.trim().toLowerCase() : "github";
      if (!["github", "linear", "webhook"].includes(source))
        throw invalidFlag(
          "--wait-source",
          "invalid_value",
          `expected github, linear, or webhook; got ${echo(waitSource)}.`,
        );
      if (waitRun !== undefined && source !== "github") {
        throw conflictingFlags(["--wait-source", "--wait-run"]);
      }
      if (waitRun !== undefined && waitKey !== undefined) {
        throw conflictingFlags(["--wait-run", "--wait-key"]);
      }
      const key =
        waitRun !== undefined
          ? normalizeGitHubWorkflowRunKey(waitRun, "--wait-run")
          : waitKey?.trim();
      if (!key) throw missingFlag(["--wait-key", "--wait-run"]);
      const normalizedKey =
        source === "github" &&
        /github\.com\/.+\/actions\/runs\/|#run:/iu.test(key)
          ? normalizeGitHubWorkflowRunKey(key, "--wait-key")
          : key;
      const conclusion = parseEnumFlag(
        waitConclusion,
        "--wait-conclusion",
        WORKFLOW_CONCLUSION_VALUES,
      );
      if (conclusion !== undefined && source !== "github") {
        throw conflictingFlags(["--wait-source", "--wait-conclusion"]);
      }
      const kinds: string[] = [];
      for (const rawKind of waitKinds) {
        const normalized = rawKind.trim().toLowerCase();
        if (!normalized) continue;
        if (conclusion !== undefined) {
          if (normalized === "workflow_finished") {
            // Fold bare workflow_finished into the conclusion-constrained kind
            // instead of producing an OR pair that matches any conclusion.
            continue;
          }
          if (
            normalized.startsWith("workflow_finished:") &&
            normalized !== `workflow_finished:${conclusion}`
          ) {
            throw invalidFlag(
              "--wait-conclusion",
              "invalid_value",
              `conflicts with --wait-kind ${echo(rawKind)}; specify a matching workflow conclusion.`,
            );
          }
        }
        if (!kinds.includes(normalized)) {
          kinds.push(normalized);
        }
      }
      if (conclusion !== undefined) {
        const scoped = `workflow_finished:${conclusion}`;
        if (!kinds.includes(scoped)) {
          kinds.push(scoped);
        }
      } else if (waitRun !== undefined && kinds.length === 0) {
        kinds.push("workflow_finished");
      }
      if (by !== undefined && forDuration !== undefined)
        throw conflictingFlags(["--by", "--for"]);
      let runAt: string | undefined;
      if (by !== undefined) {
        if (!/(?:Z|[+-]\d{2}:\d{2})$/u.test(by) || Number.isNaN(Date.parse(by)))
          throw invalidFlag(
            "--by",
            "invalid_format",
            `expected a deadline with offset, for example 2026-10-22T14:30:00Z; got ${echo(by)}.`,
          );
        runAt = by;
      } else if (forDuration !== undefined) {
        runAt = resolveRelativeRfc3339(forDuration, "--for", timezone);
      }
      return {
        kind: "once_wait",
        wait_event_source: source,
        wait_event_key: normalizedKey,
        ...(kinds.length ? { wait_event_kinds: kinds } : {}),
        ...optional("run_at", runAt),
        ...optional("timezone", timezone),
      };
    }
    if (hasWaitExtras) {
      throw missingFlag(["--wait-source"]);
    }
    if (cron !== undefined) {
      if (weekdays.length) throw conflictingFlags(["--cron", "--weekday"]);
      const trimmed = cron.trim();
      if (trimmed.split(/\s+/u).length !== 5)
        throw invalidFlag(
          "--cron",
          "invalid_format",
          `expected a 5-field cron expression ("minute hour dom month dow"); got ${echo(cron)}.`,
        );
      return {
        kind: "cron",
        cron_expression: trimmed,
        ...optional("timezone", timezone),
      };
    }
    if (inDuration !== undefined) {
      if (weekdays.length) throw conflictingFlags(["--in", "--weekday"]);
      const runAt = resolveRelativeRfc3339(inDuration, "--in", timezone);
      return { kind: "once", run_at: runAt, ...optional("timezone", timezone) };
    }
    if (at !== undefined) {
      if (weekdays.length) throw conflictingFlags(["--at", "--weekday"]);
      if (!/(?:Z|[+-]\d{2}:\d{2})$/u.test(at) || Number.isNaN(Date.parse(at)))
        throw invalidFlag(
          "--at",
          "invalid_format",
          `expected a time with offset, for example 2026-10-22T14:30:00-04:00; got ${echo(at)}.`,
        );
      return { kind: "once", run_at: at, ...optional("timezone", timezone) };
    }
    if (everyMinutes !== undefined) {
      if (timezone !== undefined || weekdays.length)
        throw conflictingFlags([
          "--every-minutes",
          timezone !== undefined ? "--timezone" : "--weekday",
        ]);
      const minutes = integer(everyMinutes, "--every-minutes", 10, 10_080)!;
      if (minutes % 10 !== 0)
        throw invalidFlag(
          "--every-minutes",
          "invalid_value",
          `must be a multiple of 10; got ${minutes}.`,
        );
      return {
        kind: "every_n_minutes",
        interval_minutes: minutes,
      };
    }
    if (everyHours !== undefined) {
      if (timezone !== undefined || weekdays.length)
        throw conflictingFlags([
          "--every-hours",
          timezone !== undefined ? "--timezone" : "--weekday",
        ]);
      return {
        kind: "every_n_hours",
        interval_hours: integer(everyHours, "--every-hours", 1, 168),
      };
    }
    if (timezone === undefined)
      throw usageError(
        "--timezone is required for a daily or weekly schedule.",
        [inputIssue("--timezone", "missing", "required.")],
      );
    if (daily !== undefined) {
      if (weekdays.length) throw conflictingFlags(["--daily", "--weekday"]);
      return { kind: "daily", time: daily, timezone };
    }
    return { kind: "weekly", time: weekly, timezone, weekdays: [...weekdays] };
  }

  async function schedulePatch(
    args: CommandArguments,
    reader: CommandInputReader,
  ): Promise<unknown> {
    const provided =
      [
        "--schedule",
        "--schedule-file",
        "--daily",
        "--weekly",
        "--every-minutes",
        "--every-hours",
        "--at",
        "--in",
        "--cron",
        "--wait-source",
        "--wait-run",
        "--wait-key",
        "--wait-conclusion",
        "--by",
        "--for",
        "--timezone",
      ].some((name) => option(args, name) !== undefined) ||
      values(args, "--weekday").length > 0 ||
      values(args, "--wait-kind").length > 0 ||
      values(args, "--on").length > 0;
    return provided ? schedule(args, reader) : undefined;
  }

  function renderTriggerOptions(result: Json): string {
    const cadences = (result.cadences as Json[] | undefined) ?? [];
    const limits = (result.limits as Json | undefined) ?? {};
    const listeners = (result.app_listeners as Json[] | undefined) ?? [];
    const sources = (result.once_wait_sources as Json[] | undefined) ?? [];
    const watchPrKinds =
      (result.watch_pr_event_kinds as Json[] | undefined) ?? [];
    const eventListenerSources =
      (result.event_listener_sources as Json[] | undefined) ?? [];
    const webhooks = (result.webhooks as Json | undefined) ?? {};
    const adapters =
      (webhooks.supported_adapters as string[] | undefined) ?? [];
    const endpoints = (webhooks.endpoints as Json[] | undefined) ?? [];
    const availability = (result.availability as Json | undefined) ?? {};
    const warnings = (availability.warnings as string[] | undefined) ?? [];
    const listenersStatusNotes = [
      typeof availability.connected_apps === "string" &&
      availability.connected_apps !== "available"
        ? `connected_apps=${availability.connected_apps}`
        : "",
      typeof availability.room_routines === "string" &&
      availability.room_routines !== "available"
        ? `room_routines=${availability.room_routines}`
        : "",
    ].filter(Boolean);
    const webhookStatus =
      typeof availability.webhooks === "string"
        ? availability.webhooks
        : "available";

    const lines: string[] = [
      `Automation trigger options for Room ${singleLineText(result.room_id)}`,
      ...(warnings.length
        ? ["", "Warnings:", ...warnings.map((w) => `  ! ${singleLineText(w)}`)]
        : []),
      "",
      "Schedules:",
      ...cadences.map(
        (c) =>
          `  ${singleLineText(c.kind)}  [${Array.isArray(c.cli_flags) ? (c.cli_flags as string[]).join(", ") : ""}]  ${singleLineText(c.description)}`,
      ),
      "",
      `Limits: min_interval=${String(limits.min_interval_minutes)}m, max_interval=${String(limits.max_interval_minutes)}m, max_per_room=${String(limits.max_routines_per_room)}, once_wait_default_ttl=${Math.round(Number(limits.once_wait_default_ttl_seconds ?? 0) / 86_400)}d, watch_pr_default=${Math.round(Number(limits.watch_pr_default_ttl_seconds ?? 0) / 3600)}h (max ${Math.round(Number(limits.watch_pr_max_ttl_seconds ?? 0) / 86_400)}d)${typeof limits.max_event_rules_per_routine === "number" ? `, max_event_rules=${String(limits.max_event_rules_per_routine)}` : ""}${typeof limits.max_folded_events_per_run === "number" ? `, max_folded_events=${String(limits.max_folded_events_per_run)}` : ""}`,
      "",
      `App listeners${listenersStatusNotes.length ? ` (${listenersStatusNotes.join(", ")})` : ""}:`,
      ...listeners.map(
        (l) =>
          `  ${singleLineText(l.app)}  connected=${String(l.connected)}  active_listeners=${String(l.active_listener_count)}  enabled=${String(l.listener_enabled)}`,
      ),
      "",
      "Once-wait event sources (plain --wait-source / --wait-kind):",
      ...sources.flatMap((s) => {
        const kinds = (s.event_kinds as Json[] | undefined) ?? [];
        const header = `  ${singleLineText(s.source)}  key=${singleLineText(s.key_format)}${s.watch_pr_supported ? "  [watch-pr]" : ""}  — ${singleLineText(s.description)}`;
        if (!kinds.length) return [header];
        return [
          header,
          `    once_wait kinds: ${kinds.map((k) => singleLineText(k.kind)).join(", ")}`,
        ];
      }),
      ...(eventListenerSources.length
        ? [
            "",
            "Persistent event listener sources (--on):",
            ...eventListenerSources.flatMap((s) => {
              const evs = (s.events as Json[] | undefined) ?? [];
              const filters = (s.filter_keys as string[] | undefined) ?? [];
              const status = s.connected ? "connected" : "not connected";
              const header = `  ${singleLineText(s.source)}  [${status}]  filters=${filters.join(",") || "none"}  — ${singleLineText(s.description)}`;
              const sub: string[] = [header];
              if (evs.length) {
                sub.push(
                  `    events: ${evs.map((e) => singleLineText(e.kind)).join(", ")}`,
                );
              }
              if (
                !s.connected &&
                typeof s.connection_hint === "string" &&
                s.connection_hint
              ) {
                sub.push(`    setup: ${singleLineText(s.connection_hint)}`);
              }
              return sub;
            }),
          ]
        : []),
      ...(watchPrKinds.length
        ? [
            "",
            "Watch-PR normalized event kinds (automation watch-pr only):",
            `  ${watchPrKinds.map((k) => singleLineText(k.kind)).join(", ")}`,
          ]
        : []),
      "",
      `Inbound webhooks (adapters: ${adapters.join(", ")}${webhookStatus !== "available" ? `; status=${webhookStatus}` : ""}):`,
      ...(endpoints.length
        ? endpoints.map(
            (ep) =>
              `  ${singleLineText(ep.id)}  [${singleLineText(ep.adapter)} | enabled=${String(ep.enabled)}]  ${singleLineText(ep.name)}`,
          )
        : webhookStatus === "unavailable"
          ? ["  (unavailable — webhook lookup failed)"]
          : webhookStatus === "unconfigured"
            ? ["  (unconfigured)"]
            : ["  (none configured)"]),
    ];
    return lines.join("\n");
  }

  function buildAutomationCoreCommands(
    group: "automation" | "routine",
  ): readonly CommandDefinition[] {
    const isAlias = group === "routine";
    const noun = isAlias ? "Routine" : "Automation";
    const article = isAlias ? "a" : "an";
    const aliasPrefix = isAlias
      ? "Compatibility alias for teamhub automation. "
      : "";

    const triggerOptionsCmd: CommandDefinition = {
      command: [group, "trigger-options"],
      toolName: "get_routine_trigger_options",
      tier: "A",
      readOnly: true,
      schema: true,
      operationId: false,
      compatibilityAlias: isAlias,
      discoveryTags: isAlias
        ? ["routine", "trigger-options", "discover"]
        : [
            "automation",
            "trigger-options",
            "triggers",
            "discover",
            "cadence",
            "schedule",
            "webhook",
            "once_wait",
            "watch-pr",
            "routine",
          ],
      discoveryAliases: isAlias
        ? ["routine trigger options"]
        : [
            "automation trigger options",
            "available triggers",
            "discover automation options",
          ],
      description: `${aliasPrefix}Inspect available schedules, limits, connected app listeners, once_wait event sources, and redacted inbound webhooks for this Room.`,
      usage: [`teamhub ${group} trigger-options`],
      options: {},
      defaultTarget: "room",
      unavailableInTask: `${group} trigger-options is unavailable inside a Task context; ask the coordinator Room Meta instead.`,
      inputSchema: {
        type: "object",
        additionalProperties: false,
        properties: {},
      },
      outputSchema: triggerOptionsOutputSchema,
      normalize: async (args) => {
        assertPositionals(args, 0);
        return { input: {} };
      },
      execute: async (_input, context) =>
        await teamHubData(
          context.client.api.GET("/api/agent/v1/routines/trigger-options", {}),
        ),
      render: renderTriggerOptions,
    };

    const showCmd: CommandDefinition = {
      command: [group, "show"],
      toolName: "get_routine",
      tier: "A",
      readOnly: true,
      schema: true,
      operationId: false,
      compatibilityAlias: isAlias,
      discoveryTags: isAlias
        ? ["routine", "show", "get", "inspect"]
        : [
            "automation",
            "show",
            "get",
            "inspect",
            "detail",
            "status",
            "routine",
          ],
      discoveryAliases: isAlias
        ? ["show routine"]
        : ["show automation", "inspect automation", "get automation"],
      description: `${aliasPrefix}Show full configuration, schedule/event triggers, watch-pr state, precheck, model override, last trigger status, creator, and revision for one ${noun}.`,
      usage: [
        `teamhub ${group} show <${group}-id> [--target-agent-id <actor-id>]`,
      ],
      arguments: [`<${group}-id>  ${noun} ID from teamhub ${group} list.`],
      options: {
        "--target-agent-id": flag(
          `Optional active General Agent Actor ID owned by your Sponsor; reads the ${noun} from that Agent's Direct Room.`,
        ),
      },
      defaultTarget: "room-or-task",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        required: ["routine_id"],
        properties: {
          routine_id: { type: "string", minLength: 1, maxLength: 64 },
          target_agent_id: { type: "string", minLength: 1, maxLength: 64 },
        },
      },
      outputSchema: {
        type: "object",
        required: ["routine"],
        properties: {
          routine: { type: "object" },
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
            ...optional("target_agent_id", option(args, "--target-agent-id")),
          },
        };
      },
      execute: async (input, context) =>
        await teamHubData(
          context.client.api.POST("/api/agent/v1/routines/get", {
            body: input as never,
          }),
        ),
      render: (result) => renderBusinessResult(`${group} show`, result),
    };

    const actionDiscovery: Record<
      string,
      { tags: readonly string[]; aliases: readonly string[] }
    > = {
      create: {
        tags: [
          "automation",
          "create",
          "schedule",
          "reminder",
          "timer",
          "cron",
          "wait",
          "once_wait",
          "routine",
        ],
        aliases: [
          "create automation",
          "create reminder",
          "schedule reminder",
          "set timer",
          "wait for event",
        ],
      },
      list: {
        tags: ["automation", "list", "schedules", "reminders", "routine"],
        aliases: ["list automations", "list reminders"],
      },
      pause: {
        tags: ["automation", "pause", "disable", "routine"],
        aliases: ["pause automation"],
      },
      enable: {
        tags: ["automation", "enable", "resume", "routine"],
        aliases: ["enable automation", "resume automation"],
      },
      run: {
        tags: ["automation", "run", "trigger", "routine"],
        aliases: ["run automation now"],
      },
      delete: {
        tags: ["automation", "delete", "remove", "routine"],
        aliases: ["delete automation"],
      },
    };

    const basicActions = [
      "create",
      "list",
      "pause",
      "enable",
      "run",
      "delete",
    ].map((action) =>
      definition(
        [group, action],
        `${action}_routine${action === "list" ? "s" : ""}`,
        action === "run"
          ? `${aliasPrefix}Publish ${article} ${noun} instruction once; this does not prove Agent work completed.`
          : action === "list"
            ? `${aliasPrefix}List ${noun}s in the configured Room.`
            : `${aliasPrefix}${action[0]!.toUpperCase() + action.slice(1)} ${article} ${noun} in the configured Room.`,
        {
          ...(action === "create"
            ? {
                "--name": flag(`${noun} name.`),
                ...bodyOptions,
                "--mention-actor-id": flag(
                  "Current Room Agent Actor ID, or self.",
                ),
                "--target-agent-id": flag(
                  `Optional active General Agent Actor ID owned by your Sponsor; provisions this ${noun} in that Agent's Direct Room mentioning it.`,
                ),
                ...jsonOptions(
                  "schedule",
                  "Complete daily, weekly, every_n_minutes, once, cron, once_wait, or event_listener schedule JSON.",
                ),
                "--on": flag(
                  'Persistent event listener rule: "<source>.<event> [in=...] [subject=...] [contains=...] [from=...] [except=...] [label=...] [project=...] [webhook_id=...]"; repeat up to 8 rules (OR).',
                  true,
                ),
                "--daily": flag("Daily local time as HH:MM."),
                "--weekly": flag("Weekly local time as HH:MM."),
                "--weekday": flag(
                  "Selected weekday; repeat unique days.",
                  true,
                ),
                "--timezone": flag(
                  "Explicit IANA timezone for daily, weekly, cron, or relative --in/--for formatting.",
                ),
                "--every-minutes": flag(
                  "Repeat every 10-10080 minutes (multiples of 10).",
                ),
                "--every-hours": flag(
                  "Repeat every 1-168 hours (compatibility alias for --every-minutes).",
                ),
                "--at": flag(
                  "Fire once at this RFC 3339 time (with offset); mutually exclusive with --in.",
                ),
                "--in": flag(
                  "Fire once after a relative duration (e.g. 30m, 2h, 1h30m, 2d); mutually exclusive with --at.",
                ),
                "--cron": flag(
                  'Standard 5-field cron expression ("minute hour dom month dow").',
                ),
                "--wait-source": flag(
                  "External event source for once_wait: github, linear, or webhook.",
                ),
                "--wait-key": flag(
                  "Normalized subject key for once_wait (for example owner/repo#42, owner/repo#run:<id>, or eng-123).",
                ),
                "--wait-run": flag(
                  "GitHub Actions run URL (https://github.com/owner/repo/actions/runs/<id>) or owner/repo#run:<id>; implies --wait-source github and workflow_finished.",
                ),
                "--wait-kind": flag(
                  "Event kind filter for once_wait; repeat for multiple kinds.",
                  true,
                ),
                "--wait-conclusion": flag(
                  "Optional GitHub Actions workflow_finished conclusion filter: failure, success, cancelled, or timed_out.",
                ),
                "--by": flag(
                  "Optional deadline in RFC 3339 with offset for once_wait (mutually exclusive with --for; omit both for the backend default 30d TTL).",
                ),
                "--for": flag(
                  "Optional relative fallback deadline for once_wait (e.g. 2h, 7d; mutually exclusive with --by; omit both for the backend default 30d TTL).",
                ),
                "--work-item": flag(
                  `Optional same-Tenant Work Item ID linked to this ${noun} (first-class FK).`,
                ),
                "--model": flag(
                  `Optional model or tier override when this ${noun} fires.`,
                ),
                "--effort": flag(
                  `Optional reasoning effort override when this ${noun} fires (low, medium, high, or xhigh).`,
                ),
                "--missed-run-grace": flag(
                  "Optional overdue grace window in minutes (1-10080); older missed runs are skipped instead of caught up.",
                ),
                "--runs-in": flag(
                  "Execution context mode: room (default), new_thread, or fresh_session.",
                ),
                "--results-to": flag(
                  "Result delivery mode: room (default), thread, or none (silent).",
                ),
                "--precheck": flag(
                  "Optional single-line precheck command; non-zero exit skips waking an Agent (requires permission review).",
                ),
                "--tracking-item": flag(
                  `Tracking Item ID this ${noun} serves; requires --purpose.`,
                ),
                "--purpose": flag(
                  `What this ${noun} checks or reminds for its Tracking Item.`,
                ),
              }
            : {
                "--target-agent-id": flag(
                  `Optional active General Agent Actor ID owned by your Sponsor; targets ${noun}s in that Agent's Direct Room.`,
                ),
              }),
        },
        async (args, reader) => {
          assertPositionals(
            args,
            action === "create" || action === "list" ? 0 : 1,
          );
          if (action === "create") {
            const resolvedSchedule = await schedule(args, reader);
            const precheckCommand = option(args, "--precheck");
            if (
              resolvedSchedule &&
              typeof resolvedSchedule === "object" &&
              (resolvedSchedule as { kind?: unknown }).kind ===
                "event_listener" &&
              precheckCommand !== undefined
            ) {
              const scheduleFlag =
                option(args, "--schedule") !== undefined
                  ? "--schedule"
                  : option(args, "--schedule-file") !== undefined
                    ? "--schedule-file"
                    : "--on";
              throw conflictingFlags([scheduleFlag, "--precheck"]);
            }
            const input: Json = {
              name: requiredOption(args, "--name"),
              instruction: await markdownBodySource(args, reader),
              schedule: resolvedSchedule,
              ...optional(
                "mention_actor_id",
                option(args, "--mention-actor-id"),
              ),
              ...optional("target_agent_id", option(args, "--target-agent-id")),
              ...optional("work_item_id", option(args, "--work-item")),
              ...optional("model_override", option(args, "--model")),
              ...optional(
                "reasoning_effort_override",
                parseEnumFlag(
                  option(args, "--effort"),
                  "--effort",
                  REASONING_EFFORT_VALUES,
                ),
              ),
              ...optional(
                "missed_run_grace_minutes",
                integer(
                  option(args, "--missed-run-grace"),
                  "--missed-run-grace",
                  1,
                  10_080,
                ),
              ),
              ...optional(
                "runs_in_mode",
                parseEnumFlag(
                  option(args, "--runs-in"),
                  "--runs-in",
                  RUNS_IN_MODE_VALUES,
                ),
              ),
              ...optional(
                "results_to_mode",
                parseEnumFlag(
                  option(args, "--results-to"),
                  "--results-to",
                  RESULTS_TO_MODE_VALUES,
                ),
              ),
              ...optional("precheck_command", precheckCommand),
              ...optional("tracking_item_id", option(args, "--tracking-item")),
              ...optional("tracking_purpose", option(args, "--purpose")),
            };
            if (
              !(input.name as string).trim() ||
              !(input.instruction as string).trim()
            )
              throw invalidInput(
                `${noun} name and instruction must not be blank.`,
                [
                  ...(!(input.name as string).trim()
                    ? [
                        inputIssue(
                          "--name",
                          "out_of_range",
                          "must not be blank.",
                        ),
                      ]
                    : []),
                  ...(!(input.instruction as string).trim()
                    ? [
                        inputIssue(
                          "--content",
                          "out_of_range",
                          "must not be blank.",
                        ),
                      ]
                    : []),
                ],
              );
            return {
              input: await validate("create_routine", input),
            };
          }
          const input: Json =
            action === "list"
              ? {
                  ...optional(
                    "target_agent_id",
                    option(args, "--target-agent-id"),
                  ),
                }
              : {
                  routine_id: args.positionals[0],
                  ...optional(
                    "target_agent_id",
                    option(args, "--target-agent-id"),
                  ),
                };
          return {
            input: await validate(
              `${action}_routine${action === "list" ? "s" : ""}`,
              input,
            ),
          };
        },
        {
          readOnly: action === "list",
          defaultTarget: "room-or-task",
          compatibilityAlias: isAlias,
          ...(action === "create" ? { judgeFlags: ["--precheck"] } : {}),
          ...(!isAlias && actionDiscovery[action]
            ? {
                discoveryTags: actionDiscovery[action].tags,
                discoveryAliases: actionDiscovery[action].aliases,
              }
            : {}),
          ...(action !== "create" && action !== "list"
            ? { arguments: [`<${group}-id>`] }
            : {}),
        },
      ),
    );

    const updateCmd = definition(
      [group, "update"],
      "update_routine",
      `${aliasPrefix}Change ${article} ${noun} in the configured Room; omitted fields stay as they are.`,
      {
        "--name": flag(`New ${noun} name.`),
        ...bodyOptions,
        "--mention-actor-id": flag("Current Room Agent Actor ID, or self."),
        "--no-mention": {
          description: `Clear the mention so the ${noun} posts plain text.`,
          boolean: true,
        },
        ...jsonOptions(
          "schedule",
          "Complete daily, weekly, every_n_minutes, once, cron, once_wait, or event_listener schedule JSON.",
        ),
        "--on": {
          description:
            'Replace schedule with persistent event listener rule(s): "<source>.<event> [in=...] [subject=...] [contains=...] [from=...] [except=...] [label=...] [project=...] [webhook_id=...]"; repeat up to 8 rules (OR). Bare --on without a rule is a deprecated alias for --enable.',
          repeatable: true,
          optionalValue: true,
        },
        "--daily": flag("Daily local time as HH:MM."),
        "--weekly": flag("Weekly local time as HH:MM."),
        "--weekday": flag("Selected weekday; repeat unique days.", true),
        "--timezone": flag(
          "Explicit IANA timezone for daily, weekly, cron, or relative --in/--for formatting.",
        ),
        "--every-minutes": flag(
          "Repeat every 10-10080 minutes (multiples of 10).",
        ),
        "--every-hours": flag(
          "Repeat every 1-168 hours (compatibility alias for --every-minutes).",
        ),
        "--at": flag(
          "Fire once at this RFC 3339 time (with offset); mutually exclusive with --in.",
        ),
        "--in": flag(
          "Fire once after a relative duration (e.g. 30m, 2h, 1h30m, 2d); mutually exclusive with --at.",
        ),
        "--cron": flag(
          'Standard 5-field cron expression ("minute hour dom month dow").',
        ),
        "--wait-source": flag(
          "External event source for once_wait: github, linear, or webhook.",
        ),
        "--wait-key": flag("Normalized subject key for once_wait."),
        "--wait-run": flag(
          "GitHub Actions run URL or owner/repo#run:<id>; implies --wait-source github and workflow_finished.",
        ),
        "--wait-kind": flag(
          "Event kind filter for once_wait; repeat for multiple kinds.",
          true,
        ),
        "--wait-conclusion": flag(
          "Optional GitHub Actions workflow_finished conclusion filter: failure, success, cancelled, or timed_out.",
        ),
        "--by": flag(
          "Optional deadline in RFC 3339 with offset for once_wait (mutually exclusive with --for; omit both for the backend default 30d TTL).",
        ),
        "--for": flag(
          "Optional relative fallback deadline for once_wait (e.g. 2h, 7d; mutually exclusive with --by).",
        ),
        "--work-item": flag(`Link this ${noun} to a same-Tenant Work Item ID.`),
        "--no-work-item": {
          description: "Clear the linked Work Item.",
          boolean: true,
        },
        "--model": flag(`Set model or tier override for this ${noun}.`),
        "--no-model": {
          description: "Clear the model override.",
          boolean: true,
        },
        "--effort": flag(
          `Set reasoning effort override for this ${noun} (low, medium, high, or xhigh).`,
        ),
        "--no-effort": {
          description: "Clear the reasoning effort override.",
          boolean: true,
        },
        "--missed-run-grace": flag(
          "Set overdue grace window in minutes (1-10080).",
        ),
        "--no-missed-run-grace": {
          description: "Clear the missed-run grace window.",
          boolean: true,
        },
        "--runs-in": flag(
          "Set execution context mode: room, new_thread, or fresh_session.",
        ),
        "--results-to": flag(
          "Set result delivery mode: room, thread, or none.",
        ),
        "--precheck": flag(
          `Set single-line precheck command for this ${noun} (requires permission review).`,
        ),
        "--no-precheck": {
          description: "Clear the precheck command.",
          boolean: true,
        },
        "--enable": { description: `Enable the ${noun}.`, boolean: true },
        "--off": { description: `Pause the ${noun}.`, boolean: true },
        "--expected-revision": flag(
          `Revision from teamhub ${group} show or list; resolved automatically when omitted.`,
        ),
        "--target-agent-id": flag(
          `Optional active General Agent Actor ID owned by your Sponsor; targets ${noun}s in that Agent's Direct Room.`,
        ),
      },
      async (args, reader) => {
        assertPositionals(args, 1);
        const mention = option(args, "--mention-actor-id"),
          clearMention = option(args, "--no-mention") !== undefined;
        if (mention !== undefined && clearMention)
          throw invalidInput(
            "Choose --mention-actor-id or --no-mention, not both.",
            [
              inputIssue(
                "--mention-actor-id",
                "conflict",
                "give only one of --mention-actor-id, --no-mention.",
              ),
            ],
          );
        const bareOn = hasBareFlag(args, "--on");
        const onRuleValues = values(args, "--on");
        if (bareOn && onRuleValues.length > 0)
          throw invalidInput(
            "Cannot combine bare --on (deprecated alias for --enable) with --on <rule>.",
            [
              inputIssue(
                "--on",
                "conflict",
                "use --enable to enable the automation and --on <rule> for event listener rules.",
              ),
            ],
          );
        const enableFlag = option(args, "--enable") !== undefined,
          off = option(args, "--off") !== undefined;
        if (bareOn && enableFlag) throw conflictingFlags(["--on", "--enable"]);
        if ((enableFlag || bareOn) && off)
          throw invalidInput("Choose --enable or --off, not both.", [
            inputIssue(
              bareOn ? "--on" : "--enable",
              "conflict",
              "give only one of --enable (or deprecated bare --on), --off.",
            ),
          ]);
        const effectiveEnable = enableFlag || bareOn;
        const model = option(args, "--model"),
          clearModel = option(args, "--no-model") !== undefined;
        if (model !== undefined && clearModel)
          throw conflictingFlags(["--model", "--no-model"]);
        const workItem = option(args, "--work-item"),
          clearWorkItem = option(args, "--no-work-item") !== undefined;
        if (workItem !== undefined && clearWorkItem)
          throw conflictingFlags(["--work-item", "--no-work-item"]);
        const effort = parseEnumFlag(
            option(args, "--effort"),
            "--effort",
            REASONING_EFFORT_VALUES,
          ),
          clearEffort = option(args, "--no-effort") !== undefined;
        if (effort !== undefined && clearEffort)
          throw conflictingFlags(["--effort", "--no-effort"]);
        const graceMinutes = integer(
            option(args, "--missed-run-grace"),
            "--missed-run-grace",
            1,
            10_080,
          ),
          clearGrace = option(args, "--no-missed-run-grace") !== undefined;
        if (graceMinutes !== undefined && clearGrace)
          throw conflictingFlags([
            "--missed-run-grace",
            "--no-missed-run-grace",
          ]);
        const runsInMode = parseEnumFlag(
          option(args, "--runs-in"),
          "--runs-in",
          RUNS_IN_MODE_VALUES,
        );
        const resultsToMode = parseEnumFlag(
          option(args, "--results-to"),
          "--results-to",
          RESULTS_TO_MODE_VALUES,
        );
        const precheck = option(args, "--precheck"),
          clearPrecheck = option(args, "--no-precheck") !== undefined;
        if (precheck !== undefined && clearPrecheck)
          throw conflictingFlags(["--precheck", "--no-precheck"]);
        const nextSchedule = await schedulePatch(args, reader);
        if (
          nextSchedule &&
          typeof nextSchedule === "object" &&
          (nextSchedule as { kind?: unknown }).kind === "event_listener" &&
          precheck !== undefined
        ) {
          const scheduleFlag =
            option(args, "--schedule") !== undefined
              ? "--schedule"
              : option(args, "--schedule-file") !== undefined
                ? "--schedule-file"
                : "--on";
          throw conflictingFlags([scheduleFlag, "--precheck"]);
        }
        const patch: Json = {
          ...optional("name", option(args, "--name")),
          ...optional(
            "instruction",
            await markdownBodySource(args, reader, false),
          ),
          ...optional("schedule", nextSchedule),
          ...(clearMention
            ? { mention_actor_id: null }
            : optional("mention_actor_id", mention)),
          ...(clearWorkItem
            ? { work_item_id: null }
            : optional("work_item_id", workItem)),
          ...(clearModel
            ? { model_override: null }
            : optional("model_override", model)),
          ...(clearEffort
            ? { reasoning_effort_override: null }
            : optional("reasoning_effort_override", effort)),
          ...(clearGrace
            ? { missed_run_grace_minutes: null }
            : optional("missed_run_grace_minutes", graceMinutes)),
          ...optional("runs_in_mode", runsInMode),
          ...optional("results_to_mode", resultsToMode),
          ...(clearPrecheck
            ? { precheck_command: null }
            : optional("precheck_command", precheck)),
          ...optional(
            "enabled",
            effectiveEnable !== off ? effectiveEnable : undefined,
          ),
        };
        if (Object.keys(patch).length === 0)
          throw invalidInput(
            "Provide --name, --content, a schedule or --on flag, a mention flag, --work-item, --model, --effort, --missed-run-grace, --runs-in, --results-to, --precheck, --enable or --off.",
            [
              inputIssue(
                "input",
                "missing",
                "provide at least one field to update.",
              ),
            ],
          );
        const input: Json = {
          routine_id: args.positionals[0],
          ...patch,
          ...optional(
            "expected_revision",
            integer(
              option(args, "--expected-revision"),
              "--expected-revision",
              1,
            ),
          ),
          ...optional("target_agent_id", option(args, "--target-agent-id")),
        };
        return {
          input: await validate("update_routine", input),
          ...(bareOn
            ? {
                warnings: [
                  `Bare --on on "${group} update" is deprecated; use --enable instead.`,
                ],
              }
            : {}),
        };
      },
      {
        defaultTarget: "room-or-task",
        compatibilityAlias: isAlias,
        judgeFlags: ["--precheck"],
        ...(!isAlias
          ? {
              discoveryTags: [
                "automation",
                "update",
                "edit",
                "reschedule",
                "routine",
              ],
              discoveryAliases: ["update automation", "reschedule automation"],
            }
          : {}),
        arguments: [`<${group}-id>`],
        prepare: async (input, context) => {
          if (input.expected_revision !== undefined) return input;
          const response = await teamHubData(
            context.client.api.POST("/api/agent/v1/routines/get", {
              body: {
                routine_id: input.routine_id as string,
                ...(typeof input.target_agent_id === "string"
                  ? { target_agent_id: input.target_agent_id }
                  : {}),
              } as never,
            }),
          );
          const revision = response.routine?.revision;
          if (typeof revision !== "number")
            throw new CliError(
              "not_found",
              `No ${noun} in this Room has that id.`,
            );
          return { ...input, expected_revision: revision };
        },
      },
    );

    const [runsCmd, cancelRunCmd] = buildAutomationRunCommands(group);

    return [
      triggerOptionsCmd,
      ...basicActions,
      showCmd,
      runsCmd!,
      cancelRunCmd!,
      updateCmd,
    ];
  }

  return {
    automations: buildAutomationCoreCommands("automation"),
    routines: buildAutomationCoreCommands("routine"),
  };
}
