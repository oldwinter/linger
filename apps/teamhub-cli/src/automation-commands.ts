import { teamHubData } from "./http-client.js";
import type {
  CommandArguments,
  CommandDefinition,
  CommandInputReader,
  CommandOption,
} from "./command-definition.js";
import {
  assertPositionals,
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
  "--timezone",
  "--weekday",
  "--wait-key",
  "--wait-kind",
  "--by",
  "--for",
];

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
      waitKey = option(args, "--wait-key"),
      waitKinds = values(args, "--wait-kind"),
      by = option(args, "--by"),
      forDuration = option(args, "--for"),
      timezone = option(args, "--timezone"),
      weekdays = values(args, "--weekday");
    const simple = [
      daily,
      weekly,
      everyMinutes,
      everyHours,
      at,
      inDuration,
      cron,
      waitSource,
    ].filter((value) => value !== undefined).length;
    if (jsonProvided) {
      if (
        simple ||
        timezone !== undefined ||
        weekdays.length ||
        waitKey !== undefined ||
        waitKinds.length ||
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
      throw missingFlag([...scheduleFlags.slice(0, 8), "--schedule"]);
    if (simple > 1)
      throw conflictingFlags(
        scheduleFlags
          .slice(0, 8)
          .filter((name) => option(args, name) !== undefined),
      );
    const hasWaitExtras =
      waitKey !== undefined ||
      waitKinds.length > 0 ||
      by !== undefined ||
      forDuration !== undefined;
    if (waitSource !== undefined) {
      if (weekdays.length)
        throw conflictingFlags(["--wait-source", "--weekday"]);
      const source = waitSource.trim().toLowerCase();
      if (!["github", "linear", "webhook"].includes(source))
        throw invalidFlag(
          "--wait-source",
          "invalid_value",
          `expected github, linear, or webhook; got ${echo(waitSource)}.`,
        );
      const key = waitKey?.trim();
      if (!key) throw missingFlag(["--wait-key"]);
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
        wait_event_key: key,
        ...(waitKinds.length ? { wait_event_kinds: [...waitKinds] } : {}),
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
        "--wait-key",
        "--by",
        "--for",
        "--timezone",
      ].some((name) => option(args, name) !== undefined) ||
      values(args, "--weekday").length > 0 ||
      values(args, "--wait-kind").length > 0;
    return provided ? schedule(args, reader) : undefined;
  }

  function renderTriggerOptions(result: Json): string {
    const cadences = (result.cadences as Json[] | undefined) ?? [];
    const limits = (result.limits as Json | undefined) ?? {};
    const listeners = (result.app_listeners as Json[] | undefined) ?? [];
    const sources = (result.once_wait_sources as Json[] | undefined) ?? [];
    const watchPrKinds =
      (result.watch_pr_event_kinds as Json[] | undefined) ?? [];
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
      `Limits: min_interval=${String(limits.min_interval_minutes)}m, max_interval=${String(limits.max_interval_minutes)}m, max_per_room=${String(limits.max_routines_per_room)}, once_wait_default_ttl=${Math.round(Number(limits.once_wait_default_ttl_seconds ?? 0) / 86_400)}d, watch_pr_default=${Math.round(Number(limits.watch_pr_default_ttl_seconds ?? 0) / 3600)}h (max ${Math.round(Number(limits.watch_pr_max_ttl_seconds ?? 0) / 86_400)}d)`,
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
                  "Complete daily, weekly, every_n_minutes, once, cron, or once_wait schedule JSON.",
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
                  "Normalized subject key for once_wait (for example owner/repo#42 or eng-123).",
                ),
                "--wait-kind": flag(
                  "Event kind filter for once_wait; repeat for multiple kinds.",
                  true,
                ),
                "--by": flag(
                  "Optional deadline in RFC 3339 with offset for once_wait (mutually exclusive with --for; omit both for the backend default 30d TTL).",
                ),
                "--for": flag(
                  "Optional relative fallback deadline for once_wait (e.g. 2h, 7d; mutually exclusive with --by; omit both for the backend default 30d TTL).",
                ),
                "--model": flag(
                  `Optional model or tier override when this ${noun} fires.`,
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
          const input: Json =
            action === "create"
              ? {
                  name: requiredOption(args, "--name"),
                  instruction: await markdownBodySource(args, reader),
                  schedule: await schedule(args, reader),
                  ...optional(
                    "mention_actor_id",
                    option(args, "--mention-actor-id"),
                  ),
                  ...optional(
                    "target_agent_id",
                    option(args, "--target-agent-id"),
                  ),
                  ...optional("model_override", option(args, "--model")),
                  ...optional("precheck_command", option(args, "--precheck")),
                  ...optional(
                    "tracking_item_id",
                    option(args, "--tracking-item"),
                  ),
                  ...optional("tracking_purpose", option(args, "--purpose")),
                }
              : action === "list"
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
          if (
            action === "create" &&
            (!(input.name as string).trim() ||
              !(input.instruction as string).trim())
          )
            throw invalidInput(
              `${noun} name and instruction must not be blank.`,
              [
                ...(!(input.name as string).trim()
                  ? [inputIssue("--name", "out_of_range", "must not be blank.")]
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
          "Complete daily, weekly, every_n_minutes, once, cron, or once_wait schedule JSON.",
        ),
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
        "--wait-kind": flag(
          "Event kind filter for once_wait; repeat for multiple kinds.",
          true,
        ),
        "--by": flag(
          "Optional deadline in RFC 3339 with offset for once_wait (mutually exclusive with --for; omit both for the backend default 30d TTL).",
        ),
        "--for": flag(
          "Optional relative fallback deadline for once_wait (e.g. 2h, 7d; mutually exclusive with --by).",
        ),
        "--model": flag(`Set model or tier override for this ${noun}.`),
        "--no-model": {
          description: "Clear the model override.",
          boolean: true,
        },
        "--precheck": flag(
          `Set single-line precheck command for this ${noun} (requires permission review).`,
        ),
        "--no-precheck": {
          description: "Clear the precheck command.",
          boolean: true,
        },
        "--on": { description: `Enable the ${noun}.`, boolean: true },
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
        const on = option(args, "--on") !== undefined,
          off = option(args, "--off") !== undefined;
        if (on && off)
          throw invalidInput("Choose --on or --off, not both.", [
            inputIssue("--on", "conflict", "give only one of --on, --off."),
          ]);
        const model = option(args, "--model"),
          clearModel = option(args, "--no-model") !== undefined;
        if (model !== undefined && clearModel)
          throw conflictingFlags(["--model", "--no-model"]);
        const precheck = option(args, "--precheck"),
          clearPrecheck = option(args, "--no-precheck") !== undefined;
        if (precheck !== undefined && clearPrecheck)
          throw conflictingFlags(["--precheck", "--no-precheck"]);
        const patch: Json = {
          ...optional("name", option(args, "--name")),
          ...optional(
            "instruction",
            await markdownBodySource(args, reader, false),
          ),
          ...optional("schedule", await schedulePatch(args, reader)),
          ...(clearMention
            ? { mention_actor_id: null }
            : optional("mention_actor_id", mention)),
          ...(clearModel
            ? { model_override: null }
            : optional("model_override", model)),
          ...(clearPrecheck
            ? { precheck_command: null }
            : optional("precheck_command", precheck)),
          ...optional("enabled", on !== off ? on : undefined),
        };
        if (Object.keys(patch).length === 0)
          throw invalidInput(
            "Provide --name, --content, a schedule flag, a mention flag, --model, --precheck, --on or --off.",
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
        return { input: await validate("update_routine", input) };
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

    return [triggerOptionsCmd, ...basicActions, showCmd, updateCmd];
  }

  return {
    automations: buildAutomationCoreCommands("automation"),
    routines: buildAutomationCoreCommands("routine"),
  };
}
