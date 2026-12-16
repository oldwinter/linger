import { z } from "zod";
import { teamHubIdSchema } from "../message-segments.js";

const weekdaySchema = z.enum([
  "monday",
  "tuesday",
  "wednesday",
  "thursday",
  "friday",
  "saturday",
  "sunday",
]);

const clockSchema = z
  .string()
  .regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/)
  .describe("Local 24-hour time as HH:MM, for example 09:00.");

const timezoneSchema = z
  .string()
  .min(1)
  .max(255)
  .refine((value) => {
    try {
      Intl.DateTimeFormat("en-US", { timeZone: value });
      return true;
    } catch {
      return false;
    }
  }, "Use an IANA timezone such as America/New_York.")
  .describe(
    "IANA timezone for the clock time, such as America/New_York. Use the timezone the user stated.",
  );

const dailyScheduleSchema = z
  .object({
    kind: z.literal("daily").describe("Post once every day."),
    time: clockSchema,
    timezone: timezoneSchema,
  })
  .strict()
  .describe("Post once a day at a local clock time.");

const weeklyScheduleSchema = z
  .object({
    kind: z.literal("weekly").describe("Post on selected weekdays each week."),
    weekdays: z
      .array(weekdaySchema.describe("One selected local weekday."))
      .min(1)
      .max(7)
      .refine(
        (days) => new Set(days).size === days.length,
        "Choose each weekday once.",
      )
      .meta({ uniqueItems: true })
      .describe(
        "Selected local weekdays. Use one Routine for multiple days at the same time, e.g. Monday through Friday.",
      ),
    time: clockSchema,
    timezone: timezoneSchema,
  })
  .strict()
  .describe(
    "Post on one or more selected weekdays at the same local clock time.",
  );

const intervalScheduleSchema = z
  .object({
    kind: z
      .literal("every_n_minutes")
      .describe("Repeat a fixed number of minutes on a fixed grid."),
    interval_minutes: z
      .number()
      .int()
      .min(10, "interval_minutes must be at least 10 minutes.")
      .max(10_080, "interval_minutes must be at most 10080 minutes (7 days).")
      .multipleOf(10, "interval_minutes must be a multiple of 10 minutes.")
      .describe(
        "How many minutes between posts, from 10 to 10080 in 10-minute increments.",
      ),
  })
  .strict()
  .describe("Repeat every N minutes, starting from now.");

const hourlyIntervalScheduleSchema = z
  .object({
    kind: z
      .literal("every_n_hours")
      .describe("Repeat a fixed number of whole hours on a fixed grid."),
    interval_hours: z
      .number()
      .int()
      .min(1, "interval_hours must be at least 1 hour.")
      .max(168, "interval_hours must be at most 168 hours (7 days).")
      .describe(
        "How many whole hours between posts, from 1 to 168 (compatibility alias for every_n_minutes).",
      ),
  })
  .strict()
  .describe("Repeat every N hours, starting from now.");

const onceScheduleSchema = z
  .object({
    kind: z.literal("once").describe("Post a single time, then stop."),
    run_at: z
      .string()
      .datetime({ offset: true })
      .describe(
        "The future moment to post, RFC 3339 with offset, for example 2026-10-22T14:30:00-04:00.",
      ),
    timezone: timezoneSchema.optional(),
  })
  .strict()
  .describe(
    "Post once at a set time, for example a check before a meeting; the Routine is done afterwards.",
  );

const cronScheduleSchema = z
  .object({
    kind: z
      .literal("cron")
      .describe("Repeat on a standard 5-field cron schedule."),
    cron_expression: z
      .string()
      .min(9)
      .max(120)
      .describe(
        'Standard 5-field cron expression ("minute hour dom month dow"), for example "*/15 9-18 * * 1-5".',
      ),
    timezone: timezoneSchema.optional(),
  })
  .strict()
  .describe(
    "Repeat on a standard 5-field cron schedule evaluated in timezone (defaults to UTC).",
  );

const rruleScheduleSchema = z
  .object({
    kind: z
      .literal("rrule")
      .describe("Repeat on an RFC 5545 RRULE recurrence rule."),
    rrule: z
      .string()
      .min(1)
      .max(512)
      .describe(
        'RFC 5545 RRULE expression (FREQ=HOURLY|DAILY|WEEKLY|MONTHLY, INTERVAL, BYDAY including 1MO/-1FR, BYHOUR, BYMINUTE, BYMONTHDAY, UNTIL, COUNT; minimum 10-minute spacing), for example "FREQ=MONTHLY;BYDAY=1MO;BYHOUR=9;BYMINUTE=0".',
      ),
    timezone: timezoneSchema.optional(),
  })
  .strict()
  .describe(
    "Repeat on an RFC 5545 RRULE evaluated in timezone (defaults to UTC).",
  );

const waitEventSourceSchema = z.enum([
  "github",
  "linear",
  "webhook",
  "channel",
  "quota_reset",
]);

const creatableWaitEventSourceSchema = z.enum([
  "github",
  "linear",
  "webhook",
  "channel",
]);

const buildOnceWaitScheduleSchema = (sourceSchema: z.ZodType<string>) =>
  z
    .object({
      kind: z
        .literal("once_wait")
        .describe(
          "Fire once on the first matching external event or at run_at, whichever comes first.",
        ),
      wait_event_source: sourceSchema.describe(
        "External event source family watched by this Routine.",
      ),
      wait_event_key: z
        .string()
        .min(1)
        .max(512)
        .describe(
          "Normalized external event subject key, for example owner/repo#42 or eng-123.",
        ),
      wait_event_kinds: z
        .array(
          z
            .string()
            .min(1)
            .max(64)
            .describe("One external event kind that triggers this Routine."),
        )
        .min(1)
        .max(32)
        .optional()
        .describe("Optional list of event kinds that trigger this Routine."),
      run_at: z
        .string()
        .datetime({ offset: true })
        .optional()
        .describe(
          "Optional future deadline in RFC 3339 with offset; when omitted, TeamHub applies the default TTL (30 days).",
        ),
      timezone: timezoneSchema.optional(),
    })
    .strict()
    .describe(
      "Wait once for a matching external event or until run_at, then automatically disable.",
    );

const onceWaitScheduleSchema = buildOnceWaitScheduleSchema(
  waitEventSourceSchema,
);
const creatableOnceWaitScheduleSchema = buildOnceWaitScheduleSchema(
  creatableWaitEventSourceSchema,
);

const eventRuleSourceSchema = z.enum([
  "github",
  "linear",
  "webhook",
  "slack",
  "gmail",
  "outlook",
  "feishu_mail",
  "calendar",
]);

const maxUnicodeCodePoints = (max: number, field: string) =>
  z
    .string()
    .min(1)
    .refine((value) => Array.from(value).length <= max, {
      message: `${field} must be at most ${max} Unicode characters.`,
    });

const eventRuleSchema = z
  .object({
    source: eventRuleSourceSchema.describe(
      "Wired event source family for this rule.",
    ),
    event: z
      .string()
      .min(1)
      .max(64)
      .describe("Canonical event name within source."),
    in: z
      .array(
        maxUnicodeCodePoints(200, "in").describe(
          "One scope identifier (GitHub repo, Slack channel, or Linear team).",
        ),
      )
      .min(1)
      .max(16)
      .optional()
      .describe(
        "Optional scope allowlist (GitHub repos, Slack channels, or Linear teams).",
      ),
    subject: maxUnicodeCodePoints(512, "subject")
      .optional()
      .describe(
        "Optional single PR, Issue, Thread, or webhook subject filter.",
      ),
    contains: maxUnicodeCodePoints(512, "contains")
      .optional()
      .describe(
        "Optional case-insensitive text substring filter (up to 512 Unicode characters).",
      ),
    from: z
      .array(
        maxUnicodeCodePoints(128, "from").describe(
          "One actor identifier or `me` (for github.pr_opened).",
        ),
      )
      .min(1)
      .max(16)
      .optional()
      .describe(
        "Optional trigger actor allowlist (`me` is supported on github.pr_opened).",
      ),
    except: z
      .array(
        maxUnicodeCodePoints(128, "except").describe(
          "One excluded actor or bot identifier.",
        ),
      )
      .min(1)
      .max(16)
      .optional()
      .describe(
        "Optional actor denylist (for example bots or service accounts).",
      ),
    label: maxUnicodeCodePoints(128, "label")
      .optional()
      .describe(
        "Optional case-insensitive label filter for github.labeled and linear.* rules.",
      ),
    project: maxUnicodeCodePoints(200, "project")
      .optional()
      .describe("Optional Linear project name, slug, or ID filter."),
    on: z
      .enum(["mine"])
      .optional()
      .describe(
        "Optional reaction target qualifier (`mine` on slack.reaction matches only reactions to the owner's or bot's messages).",
      ),
    webhook_id: maxUnicodeCodePoints(128, "webhook_id")
      .optional()
      .describe("Optional opaque webhook handle for webhook.call rules."),
  })
  .strict()
  .describe("One structured --on event listener rule.");

const eventListenerScheduleSchema = z
  .object({
    kind: z
      .literal("event_listener")
      .describe(
        "Persistently listen for external events matching any of 1-8 structured --on rules (OR across rules, AND across filters).",
      ),
    event_rules: z
      .array(eventRuleSchema)
      .min(1)
      .max(8)
      .describe("1-8 structured event listener rules."),
    timezone: timezoneSchema.optional(),
  })
  .strict()
  .describe(
    "Persistent multi-rule event listener with in-flight folding per business key.",
  );

export const routineScheduleSchema = z
  .discriminatedUnion("kind", [
    dailyScheduleSchema,
    weeklyScheduleSchema,
    intervalScheduleSchema,
    hourlyIntervalScheduleSchema,
    onceScheduleSchema,
    cronScheduleSchema,
    rruleScheduleSchema,
    onceWaitScheduleSchema,
    eventListenerScheduleSchema,
  ])
  .describe(
    "When the Routine posts. daily and weekly use a clock time and timezone. every_n_minutes (or compatibility alias every_n_hours) repeats from now. once posts a single time at run_at. cron evaluates a 5-field cron expression. rrule evaluates an RFC 5545 RRULE. once_wait fires once on a matching event or at the run_at deadline. event_listener listens persistently for 1-8 --on event rules.",
  );

export const writableRoutineScheduleSchema = z
  .discriminatedUnion("kind", [
    dailyScheduleSchema,
    weeklyScheduleSchema,
    intervalScheduleSchema,
    hourlyIntervalScheduleSchema,
    onceScheduleSchema,
    cronScheduleSchema,
    rruleScheduleSchema,
    creatableOnceWaitScheduleSchema,
    eventListenerScheduleSchema,
  ])
  .describe(
    "When the Routine posts. daily and weekly use a clock time and timezone. every_n_minutes (or compatibility alias every_n_hours) repeats from now. once posts a single time at run_at. cron evaluates a 5-field cron expression. rrule evaluates an RFC 5545 RRULE. once_wait fires once on a matching external event (github, linear, or webhook) or at the run_at deadline. event_listener listens persistently for 1-8 --on event rules.",
  );

const modelOverrideSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(/^\S+$/u, "model_override must not contain whitespace.")
  .describe("Optional model or tier override used when this Routine fires.");

const reasoningEffortSchema = z
  .enum(["low", "medium", "high", "xhigh"])
  .describe("Optional reasoning effort override used when this Routine fires.");

const missedRunGraceMinutesSchema = z
  .number()
  .int()
  .min(1, "missed_run_grace_minutes must be at least 1 minute.")
  .max(
    10_080,
    "missed_run_grace_minutes must be at most 10080 minutes (7 days).",
  )
  .describe(
    "Optional overdue grace window in minutes before a missed scheduled run is skipped.",
  );

const runsInModeSchema = z
  .enum(["room", "new_thread", "fresh_session"])
  .describe("Execution context mode for this Routine.");

const resultsToModeSchema = z
  .enum(["room", "thread", "none", "external_channel", "linear_issue"])
  .describe("Result delivery mode for this Routine.");

const resultsToTargetSchema = z
  .string()
  .min(1)
  .max(256)
  .describe(
    "External delivery target when results_to_mode is external_channel (bound external channel ID) or linear_issue (Linear issue identifier such as ENG-123).",
  );

const webhookProvisioningSummarySchema = z
  .object({
    provider: z
      .enum(["github", "linear"])
      .describe("OAuth provider whose managed webhook was checked or created."),
    target: z
      .string()
      .min(1)
      .max(200)
      .describe(
        "Repository (owner/repo) or Linear team scope for automatic webhook provisioning.",
      ),
    status: z
      .enum(["active", "reused", "manual_required", "air_gapped_blocked"])
      .describe("Redacted provisioning outcome status."),
    hint: z
      .string()
      .max(500)
      .describe("Sanitized human-readable guidance for this webhook status."),
  })
  .strict()
  .describe(
    "Redacted status summary of automatic GitHub/Linear OAuth webhook provisioning.",
  );

const precheckCommandSchema = z
  .string()
  .min(1)
  .max(1000)
  .refine(
    (value) => !/[\r\n\0]/u.test(value),
    "precheck_command must be a single line.",
  )
  .describe(
    "Optional precheck command; non-zero exit records skipped_precheck without waking an Agent.",
  );

const lastFireStatusSchema = z
  .enum([
    "fired",
    "skipped_precheck",
    "skipped_overlap",
    "skipped_inactive",
    "skipped_missed_grace",
    "skipped_closed",
    "skipped_quiet",
    "failed_missing_source",
    "event_triggered",
    "deadline_triggered",
    "rrule_completed",
  ])
  .describe("Outcome recorded on the most recent Routine evaluation.");

const eventUpgradeSuggestionSchema = z
  .object({
    reason_code: z
      .string()
      .min(1)
      .describe("Structured reason code why an event upgrade is advised."),
    source_kind: z
      .enum(["github", "linear", "webhook", "channel"])
      .describe("Connected external source family behind this upgrade."),
    source_label: z
      .string()
      .min(1)
      .describe("Display label of the matched connected source."),
    matched_target: z
      .string()
      .min(1)
      .describe("Normalized target identifier detected in the Automation."),
    wait_event_source: waitEventSourceSchema.describe(
      "Target event source for the upgraded trigger.",
    ),
    wait_event_key: z
      .string()
      .min(1)
      .describe("Normalized event key for the upgraded trigger."),
    wait_event_kinds: z
      .array(z.string().min(1).describe("Event kind filter."))
      .optional()
      .describe("Optional event kind allowlist for the upgraded trigger."),
    estimated_daily_runs_saved: z
      .number()
      .int()
      .min(1)
      .describe("Estimated polling runs per day avoided by switching."),
    recommended_event_rule: z
      .object({
        source: z.string().min(1).describe("Recommended event rule source."),
        event: z.string().min(1).describe("Recommended event rule event name."),
        in: z
          .array(z.string().min(1).describe("Scope filter value."))
          .optional()
          .describe("Optional scope allowlist."),
        subject: z
          .string()
          .min(1)
          .optional()
          .describe("Optional subject filter."),
        webhook_id: z
          .string()
          .min(1)
          .optional()
          .describe("Optional webhook identifier."),
      })
      .strict()
      .describe(
        "Wave 3A compatible persistent listener rule descriptor for the advised upgrade.",
      ),
  })
  .strict()
  .describe(
    "Heuristic recommendation to upgrade a polling Automation to a real-time event trigger.",
  );

const mentionSchema = teamHubIdSchema.describe(
  'Omit to post plain text. Use "self" to wake yourself. Otherwise pass the actor id of an Agent still in this room.',
);

const targetAgentIdSchema = teamHubIdSchema.describe(
  "Optional active General Agent Actor ID owned by your Sponsor; targets Routines in that Agent's Direct Room.",
);

const watchPrStateSchema = z
  .object({
    pr_subject: z
      .string()
      .min(1)
      .max(512)
      .describe("Canonical lowercase GitHub PR subject (owner/repo#number)."),
    attempt: z
      .number()
      .int()
      .min(0)
      .max(3)
      .describe("Number of bounded repair attempts dispatched so far."),
    max_attempts: z
      .number()
      .int()
      .min(1)
      .max(3)
      .describe(
        "Maximum automated repair attempts before escalating to Owner.",
      ),
    last_head_sha: z
      .string()
      .min(7)
      .max(40)
      .optional()
      .describe("Most recently observed PR head commit SHA."),
    awaiting_push: z
      .boolean()
      .describe(
        "Whether stale CI events are suppressed until a pr_pushed with a new head_sha arrives.",
      ),
    paused_reason: z
      .enum([
        "merged",
        "closed",
        "ready_to_merge",
        "needs_owner",
        "stopped",
        "deadline_reached",
      ])
      .optional()
      .describe("Terminal or paused reason once the PR watch stops."),
    work_item_id: teamHubIdSchema
      .optional()
      .describe("Optional Work Item ID linked to this PR watch."),
    task_id: teamHubIdSchema
      .optional()
      .describe("Optional Task ID linked to this PR watch."),
  })
  .strict()
  .describe("Structured state of a composite watch-pr Routine.");

export const routineSchema = z
  .object({
    id: teamHubIdSchema.describe("Stable Routine id."),
    room_id: teamHubIdSchema.optional().describe("Room holding this Routine."),
    created_by_actor_id: teamHubIdSchema
      .optional()
      .describe("Actor who created this Routine."),
    name: z.string().min(1).max(120).describe("Routine name."),
    instruction: z
      .string()
      .min(1)
      .max(50_000)
      .describe("Message posted when the Routine fires."),
    mention_actor_id: mentionSchema.optional(),
    schedule: routineScheduleSchema.optional(),
    listener: z
      .object({
        app: z
          .enum([
            "gmail",
            "outlook",
            "google_calendar",
            "outlook_calendar",
            "slack",
            "feishu_mail",
          ])
          .describe(
            "Connected app whose new events the Routine hands to proactive judgement.",
          ),
      })
      .strict()
      .optional()
      .describe(
        "Present instead of schedule on an app listener. It can only be paused and enabled, and goes away when the Human revokes your access to the app.",
      ),
    model_override: modelOverrideSchema.optional(),
    reasoning_effort_override: reasoningEffortSchema.optional(),
    work_item_id: teamHubIdSchema
      .optional()
      .describe("Optional same-Tenant Work Item linked to this Routine."),
    missed_run_grace_minutes: missedRunGraceMinutesSchema.optional(),
    runs_in_mode: runsInModeSchema.optional(),
    results_to_mode: resultsToModeSchema.optional(),
    results_to_target: resultsToTargetSchema.optional(),
    precheck_command: precheckCommandSchema.optional(),
    quiet_when_unchanged: z
      .boolean()
      .optional()
      .describe(
        "When true (default), unchanged runs stay quiet without posting chat messages and record skipped_quiet.",
      ),
    fail_loud_on_missing_source: z
      .boolean()
      .optional()
      .describe(
        "When true (default), disconnected sources, expired credentials, or fetch failures raise an explicit alert instead of reusing stale cache.",
      ),
    last_quiet_run_at: z
      .string()
      .min(1)
      .optional()
      .describe("UTC timestamp of the most recent skipped_quiet run."),
    event_upgrade_rollback_available: z
      .boolean()
      .optional()
      .describe(
        "True when this Routine was upgraded from a polling schedule and supports one-click rollback.",
      ),
    event_upgrade_suggestion: eventUpgradeSuggestionSchema
      .optional()
      .describe(
        "Advised Schedule-to-Event upgrade when this Routine polls a connected external source.",
      ),
    last_fire_status: lastFireStatusSchema.optional(),
    last_fire_at: z
      .string()
      .min(1)
      .describe("UTC timestamp of the most recent Routine evaluation.")
      .optional(),
    last_fire_detail: z
      .string()
      .max(500)
      .describe(
        "Short diagnostic detail from the most recent Routine evaluation.",
      )
      .optional(),
    enabled: z.boolean().describe("Whether the Routine will post on schedule."),
    next_run_at: z
      .string()
      .min(1)
      .optional()
      .describe("UTC time of the next scheduled post. Absent while paused."),
    tracking_item_id: z
      .string()
      .optional()
      .describe("Tracking Item this Routine serves, when it serves one."),
    watch_pr: watchPrStateSchema.optional(),
    webhook_provisioning: z
      .array(webhookProvisioningSummarySchema)
      .optional()
      .describe(
        "Redacted status summaries for automatic GitHub/Linear OAuth webhook provisioning attempted on create or update.",
      ),
    revision: z
      .number()
      .int()
      .min(1)
      .describe("Current revision, sent as expected_revision to update."),
  })
  .strict()
  .describe("One Routine in the current room.");

export const createRoutineInputSchema = z
  .object({
    name: z
      .string()
      .min(1)
      .max(120)
      .describe("Short name shown in the room Routine list."),
    instruction: z
      .string()
      .min(1)
      .max(50_000)
      .describe("The message posted in this room when the Routine fires."),
    schedule: writableRoutineScheduleSchema,
    mention_actor_id: mentionSchema.optional(),
    target_agent_id: teamHubIdSchema
      .optional()
      .describe(
        "Optional active General Agent Actor ID owned by your Sponsor; provisions the Routine in that Agent's Direct Room mentioning it.",
      ),
    model_override: modelOverrideSchema.optional(),
    reasoning_effort_override: reasoningEffortSchema.optional(),
    work_item_id: teamHubIdSchema
      .optional()
      .describe("Optional same-Tenant Work Item linked to this Routine."),
    missed_run_grace_minutes: missedRunGraceMinutesSchema.optional(),
    runs_in_mode: runsInModeSchema.optional(),
    results_to_mode: resultsToModeSchema.optional(),
    results_to_target: resultsToTargetSchema.optional(),
    precheck_command: precheckCommandSchema.optional(),
    quiet_when_unchanged: z
      .boolean()
      .optional()
      .describe(
        "Stay quiet without posting chat messages when unchanged (default true).",
      ),
    fail_loud_on_missing_source: z
      .boolean()
      .optional()
      .describe(
        "Alert explicitly when external sources disconnect or fail (default true).",
      ),
    tracking_item_id: z
      .string()
      .regex(/^ti_[a-f0-9]{32}$/u)
      .optional()
      .describe(
        "Tracking Item of your Human this Routine serves; deleting the item deletes the Routine.",
      ),
    tracking_purpose: z
      .string()
      .trim()
      .min(1)
      .max(500)
      .optional()
      .describe("What this Routine checks or reminds for its Tracking Item."),
  })
  .strict()
  .refine(
    (input) =>
      (input.tracking_item_id === undefined) ===
      (input.tracking_purpose === undefined),
    "tracking_item_id and tracking_purpose go together.",
  )
  .refine(
    (input) =>
      !(
        input.schedule.kind === "event_listener" &&
        input.precheck_command !== undefined
      ),
    {
      message:
        "precheck_command cannot be combined with an event_listener schedule.",
      path: ["precheck_command"],
    },
  )
  .describe("Name, message, schedule, and optional mention for a new Routine.");

export const createRoutineOutputSchema = routineSchema;

export const updateRoutineInputSchema = z
  .object({
    routine_id: teamHubIdSchema.describe(
      "Id of the Routine to change, from list_routines.",
    ),
    expected_revision: z
      .number()
      .int()
      .min(1)
      .optional()
      .describe(
        "Revision from list_routines. Resolved automatically when omitted; a stale value is a conflict.",
      ),
    target_agent_id: targetAgentIdSchema.optional(),
    name: z.string().min(1).max(120).optional().describe("New Routine name."),
    instruction: z
      .string()
      .min(1)
      .max(50_000)
      .optional()
      .describe("New message posted in this room when the Routine fires."),
    mention_actor_id: z
      .union([
        teamHubIdSchema,
        z.null().describe("Clear the mention so the Routine posts plain text."),
      ])
      .optional()
      .describe(
        'Omit to keep the mention, null to clear it, "self" to wake yourself, or the actor id of an Agent still in this room.',
      ),
    schedule: writableRoutineScheduleSchema
      .optional()
      .describe("New schedule. Omit to keep the current one."),
    model_override: z
      .union([
        modelOverrideSchema,
        z.null().describe("Clear the model override."),
      ])
      .optional()
      .describe(
        "Omit to keep, set to override the model/tier, or null to clear.",
      ),
    reasoning_effort_override: z
      .union([
        reasoningEffortSchema,
        z.null().describe("Clear the reasoning effort override."),
      ])
      .optional()
      .describe(
        "Omit to keep, set to override reasoning effort, or null to clear.",
      ),
    work_item_id: z
      .union([
        teamHubIdSchema,
        z.null().describe("Clear the linked Work Item."),
      ])
      .optional()
      .describe("Omit to keep, set to link a Work Item, or null to clear."),
    missed_run_grace_minutes: z
      .union([
        missedRunGraceMinutesSchema,
        z.null().describe("Clear the missed-run grace window."),
      ])
      .optional()
      .describe(
        "Omit to keep, set overdue grace minutes (1-10080), or null to clear.",
      ),
    runs_in_mode: runsInModeSchema.optional(),
    results_to_mode: resultsToModeSchema.optional(),
    results_to_target: z
      .union([
        resultsToTargetSchema,
        z.null().describe("Clear the external delivery target."),
      ])
      .optional()
      .describe(
        "Set external delivery target for external_channel or linear_issue, or null to clear when switching back to a local results_to_mode.",
      ),
    precheck_command: z
      .union([
        precheckCommandSchema,
        z.null().describe("Clear the precheck command."),
      ])
      .optional()
      .describe("Omit to keep, set a precheck command, or null to clear."),
    quiet_when_unchanged: z
      .boolean()
      .optional()
      .describe(
        "Omit to keep, or set whether unchanged runs stay quiet without posting chat messages.",
      ),
    fail_loud_on_missing_source: z
      .boolean()
      .optional()
      .describe(
        "Omit to keep, or set whether missing/disconnected sources raise an explicit alert.",
      ),
    enabled: z
      .boolean()
      .optional()
      .describe("Whether the Routine will post on schedule."),
  })
  .strict()
  .refine(
    (input) =>
      [
        input.name,
        input.instruction,
        input.mention_actor_id,
        input.schedule,
        input.model_override,
        input.reasoning_effort_override,
        input.work_item_id,
        input.missed_run_grace_minutes,
        input.runs_in_mode,
        input.results_to_mode,
        input.results_to_target,
        input.precheck_command,
        input.quiet_when_unchanged,
        input.fail_loud_on_missing_source,
        input.enabled,
      ].some((value) => value !== undefined),
    "Provide at least one field to change.",
  )
  .refine(
    (input) =>
      !(
        input.schedule?.kind === "event_listener" &&
        typeof input.precheck_command === "string"
      ),
    {
      message:
        "precheck_command cannot be combined with an event_listener schedule.",
      path: ["precheck_command"],
    },
  )
  .describe("Fields to change on an existing Routine; omitted fields stay.");

const routineIdInputSchema = z
  .object({
    routine_id: teamHubIdSchema.describe(
      "Id of a Routine in this room, or in target_agent_id's Direct Room, from list_routines or create_routine.",
    ),
    target_agent_id: targetAgentIdSchema.optional(),
  })
  .strict()
  .describe("The Routine to change.");

export const listRoutinesInputSchema = z
  .object({
    target_agent_id: targetAgentIdSchema.optional(),
  })
  .strict()
  .describe(
    "Lists every Routine in the current room, or in target_agent_id's Direct Room when provided.",
  );

export const listRoutinesOutputSchema = z
  .object({
    routines: z
      .array(routineSchema)
      .max(50)
      .describe("Every Routine in this room."),
  })
  .strict()
  .describe("The current room's Routines.");

export const pauseRoutineInputSchema = routineIdInputSchema;
export const enableRoutineInputSchema = routineIdInputSchema;
export const runRoutineInputSchema = routineIdInputSchema;
export const deleteRoutineInputSchema = routineIdInputSchema;

export const deleteRoutineOutputSchema = z
  .object({
    deleted: z.literal(true).describe("The Routine was deleted."),
    routine_id: teamHubIdSchema.describe("Id of the deleted Routine."),
  })
  .strict()
  .describe("Deletion receipt.");
export const createRoutineSchema = {
  input: createRoutineInputSchema,
  output: createRoutineOutputSchema,
};

export const updateRoutineSchema = {
  input: updateRoutineInputSchema,
  output: routineSchema,
};

export const listRoutinesSchema = {
  input: listRoutinesInputSchema,
  output: listRoutinesOutputSchema,
};

export const pauseRoutineSchema = {
  input: pauseRoutineInputSchema,
  output: routineSchema,
};

export const enableRoutineSchema = {
  input: enableRoutineInputSchema,
  output: routineSchema,
};

export const runRoutineSchema = {
  input: runRoutineInputSchema,
  output: routineSchema,
};

export const deleteRoutineSchema = {
  input: deleteRoutineInputSchema,
  output: deleteRoutineOutputSchema,
};
