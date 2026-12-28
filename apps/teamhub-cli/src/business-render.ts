import { accountIdentityText, displayText } from "./display-text.js";
import { formatEventRuleDsl } from "./event-rule-parser.js";

type Json = Record<string, unknown>;
const singleLine = (value: unknown): string =>
  Array.from(displayText(value ?? "—"), (character) => {
    const code = character.codePointAt(0)!;
    if (character === "\n") return "\\n";
    if (character === "\r") return "\\r";
    if (character === "\t") return "\\t";
    return code < 32 || code === 127
      ? `\\u${code.toString(16).padStart(4, "0")}`
      : character;
  }).join("");
const EXTERNAL_DISPLAY_SECRET_RE =
  /\/hooks\/v1\/[^\s"'`]+|\bwh_[A-Za-z0-9_-]{8,}\b|\bwhsec_[A-Za-z0-9+/=_-]{6,}|\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9_]{6,}|\bsk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{8,}|\b(?:github_pat_[A-Za-z0-9_]{6,}|(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9_]{6,})|\bxox[baprs]-[A-Za-z0-9-]{8,}|\blin_api_[A-Za-z0-9_-]{8,}|\bAKIA[A-Z0-9_-]{8,}|\b(?:ASIA|ABIA|ACCA)[A-Z0-9]{16}\b|\b(?:bearer|basic)[ \t]+\S{8,}|https?:\/\/hooks\.slack\.com\/\S+/giu;
const redactExternalDisplayText = (value: unknown): string =>
  singleLine(value).replace(EXTERNAL_DISPLAY_SECRET_RE, "[redacted]");
const rows = (items: Json[], columns: readonly [string, string][]): string =>
  [
    columns.map(([label]) => label).join("  "),
    ...items.map((item) =>
      columns.map(([, key]) => singleLine(item[key])).join("  "),
    ),
  ].join("\n");
const optionalLine = (label: string, value: unknown): string[] =>
  value === undefined
    ? []
    : [
        `${label}: ${typeof value === "object" ? JSON.stringify(value) : displayText(value)}`,
      ];
const list = (
  name: string,
  items: Json[],
  columns: readonly [string, string][],
  next: unknown,
): string =>
  [
    `${items.length} ${name}${items.length === 1 ? "" : "s"}`,
    "",
    ...(items.length ? [rows(items, columns)] : [`No ${name}s.`]),
    ...optionalLine("Next cursor", next),
  ].join("\n");
// An app listener Routine has no schedule; it fires on new events in the app.
function schedule(routine: Json): string {
  const listener = routine.listener as Json | undefined;
  if (listener) return `listens to ${String(listener.app)}`;
  const item = routine.schedule as Json;
  if (item.kind === "every_n_minutes")
    return `every ${String(item.interval_minutes)} minutes`;
  if (item.kind === "every_n_hours")
    return `every ${String(item.interval_hours)} hours`;
  if (item.kind === "once") return `once at ${String(item.run_at)}`;
  if (item.kind === "cron")
    return `cron ${displayText(item.cron_expression)}${item.timezone ? ` (${displayText(item.timezone)})` : ""}`;
  if (item.kind === "rrule")
    return `rrule ${displayText(item.rrule)}${item.timezone ? ` (${displayText(item.timezone)})` : ""}`;
  if (item.kind === "once_wait")
    return `once_wait ${displayText(item.wait_event_source)} ${displayText(item.wait_event_key)} by ${displayText(item.run_at)}`;
  if (item.kind === "event_listener") {
    const rules = Array.isArray(item.event_rules)
      ? (item.event_rules as Json[]).map((r) => formatEventRuleDsl(r))
      : [];
    return rules.length > 0 ? `on ${rules.join(" | ")}` : "event_listener";
  }
  return `${String(item.kind)} ${Array.isArray(item.weekdays) ? `${item.weekdays.join(", ")} ` : ""}${String(item.time)} ${String(item.timezone)}`;
}
function knowledge(command: string, result: Json): string {
  const output: string[] = [];
  for (const [label, key] of [
    ["Status", "status"],
    ["Strategy", "strategy"],
    ["Evidence ID", "evidenceId"],
    ["Title", "title"],
    ["Collection", "collection"],
    ["Page", "pageKey"],
    ["Revision", "revision"],
    ["Complete", "complete"],
    ["Indexed at", "indexedAt"],
    ["Request ID", "requestId"],
  ])
    output.push(...optionalLine(label!, result[key!]));
  if (result.lineStart !== undefined)
    output.push(
      `Lines: ${displayText(result.lineStart)}–${String(result.lineEnd)}`,
    );
  if (result.headingPath !== undefined)
    output.push(`Headings: ${(result.headingPath as string[]).join(" > ")}`);
  if (result.source !== undefined)
    output.push(`Source: ${JSON.stringify(result.source)}`);
  if (result.directory !== undefined)
    output.push(
      "Directory:",
      rows(result.directory as Json[], [
        ["SECTION ID", "sectionId"],
        ["TITLE", "title"],
        ["LEVEL", "level"],
        ["PURPOSE", "purpose"],
      ]),
    );
  for (const [label, key] of [
    ["Items", "items"],
    ["Summaries", "summaries"],
  ] as const) {
    if (result[key] === undefined) continue;
    const entries = result[key] as Json[];
    output.push("", `${label}: ${entries.length}`);
    for (const entry of entries) {
      output.push(
        "",
        `[${String(entry.citeAs)}] ${singleLine(entry.title)}`,
        `Evidence ID: ${String(entry.evidenceId)}`,
      );
      for (const field of [
        "kind",
        "timeHint",
        "roomId",
        "sections",
        "snippet",
        "content",
      ])
        output.push(...optionalLine(field, entry[field]));
    }
  }
  output.push(...optionalLine("Next page", result.nextPage));
  if (result.sections !== undefined)
    for (const item of result.sections as Json[]) {
      output.push(
        "",
        `Section ID: ${String(item.sectionId)}`,
        `Title: ${singleLine(item.title)}`,
        `Offset: ${String(item.offset)}`,
        `Truncated: ${String(item.truncated)}`,
        ...optionalLine("Next offset", item.nextOffset),
        "Content:",
        String(item.content),
      );
    }
  if (result.content !== undefined)
    output.push("", "Content:", displayText(result.content));
  if (result.facts !== undefined)
    output.push("", `Facts: ${JSON.stringify(result.facts, null, 2)}`);
  if (result.missingSections !== undefined)
    output.push(`Missing sections: ${JSON.stringify(result.missingSections)}`);
  if (result.gaps !== undefined)
    output.push(`Gaps: ${JSON.stringify(result.gaps, null, 2)}`);
  return output.join("\n");
}
function taskCheck(result: Json): string {
  if (result.tasks !== undefined)
    return list(
      "task",
      result.tasks as Json[],
      [
        ["ID", "task_id"],
        ["NAME", "name"],
        ["STATUS", "status"],
        ["REASON", "reason"],
        ["UPDATED", "updated_at"],
      ],
      undefined,
    );
  const task = result.task as Json;
  const approvals = task.pending_approvals as Json[];
  const activity = task.recent_activity as Json[];
  const report = task.last_report as Json | undefined;
  const links = (task.external_links as Json[] | undefined) ?? [];
  const worktreeSummary = task.worktree_summary as Json | undefined;
  return [
    `Task: ${singleLine(task.name)} (${singleLine(task.task_id)})`,
    ...optionalLine("Assignee", task.assignee_agent_id),
    `Status: ${singleLine(task.status)}${task.reason === undefined ? "" : ` (${singleLine(task.reason)})`} since ${singleLine(task.status_since)}`,
    ...optionalLine("State", task.state),
    ...optionalLine("Wait reason", task.wait_reason),
    ...optionalLine("Wake source", task.wake_source),
    ...optionalLine("Snoozed until", task.snoozed_until),
    `Queued messages: ${String(task.queued_message_count)}`,
    ...(worktreeSummary
      ? [
          `Worktree: ${singleLine(worktreeSummary.branch)} @ ${singleLine(worktreeSummary.head_sha)} (${String(worktreeSummary.changed_files_count)} changed${worktreeSummary.dirty ? ", dirty" : ""})`,
          ...(typeof worktreeSummary.diff_stat === "string" &&
          worktreeSummary.diff_stat.trim()
            ? [worktreeSummary.diff_stat.trim()]
            : []),
        ]
      : []),
    ...(links.length
      ? [
          "External links:",
          ...links.map(
            (link) =>
              `  [${singleLine(link.kind)}] ${singleLine(link.label)}${link.status === undefined ? "" : ` (${singleLine(link.status)})`}${link.url === undefined ? (link.ref === undefined ? "" : ` ${singleLine(link.ref)}`) : ` ${singleLine(link.url)}`}`,
          ),
        ]
      : []),
    ...(approvals.length
      ? [
          "Pending approvals:",
          ...approvals.map(
            (item) =>
              `  ${singleLine(item.kind)}: ${singleLine(item.title)}${item.expires_at === undefined ? "" : ` (expires ${singleLine(item.expires_at)})`}`,
          ),
        ]
      : []),
    ...(activity.length
      ? [
          "Recent activity:",
          ...activity.map(
            (item) =>
              `  ${singleLine(item.at)}  ${singleLine(item.kind)}  ${singleLine(item.summary)}`,
          ),
        ]
      : []),
    ...(report
      ? [`Last report (${singleLine(report.at)}):`, displayText(report.body)]
      : []),
  ].join("\n");
}
export function renderBusinessResult(command: string, result: Json): string {
  if (command === "room members")
    return [
      `Room: ${singleLine(result.room_id)}`,
      ...optionalLine("Inbox", result.inbox_id),
      `Membership revision: ${String(result.membership_revision)}`,
      list(
        "member",
        result.members as Json[],
        [
          ["ACTOR ID", "actor_id"],
          ["KIND", "kind"],
          ["NAME", "display_name"],
          ["AGENT TYPE", "agent_type"],
          ["DESCRIPTION", "description"],
        ],
        undefined,
      ),
    ].join("\n");
  if (command === "room invite")
    return result.added
      ? `Added Agent ${singleLine(result.actor_id)} to Room ${singleLine(result.room_id)}. Wake it with an Agent reference in that Room.`
      : `Agent ${singleLine(result.actor_id)} is already a member of Room ${singleLine(result.room_id)}.`;
  if (command === "room handoff")
    return `${result.duplicate_request === true ? "Already handed off" : "Handed off"} to you in ${singleLine(result.inbox_id)}; you there carry it out. Confirm to your Human in one line.`;
  if (command === "room protocol")
    return result.published === false
      ? "No team.md collaboration protocol has been published in this Room yet."
      : [
          `Room: ${singleLine(result.room_id)}`,
          `Revision: ${String(result.revision)}`,
          `Updated at: ${String(result.updated_at)}`,
          "",
          String(result.raw_markdown),
        ].join("\n");
  if (command === "agent get")
    return [
      `Agent: ${singleLine(result.name)}`,
      `Actor ID: ${singleLine(result.actor_id)}`,
      `Description: ${singleLine(result.description || undefined)}`,
      "Prompt:",
      displayText(result.prompt),
    ].join("\n");
  if (command === "agent create" || command === "agent update") {
    if (result.status === "confirmation_pending")
      return [
        `Confirmation requested: the sponsor must approve this on the card in the chat (card ${singleLine(result.message_id)}).`,
        "TeamHub applies it after approval and sends you the result; a denial comes with its reason, and an unapproved card expires after 24 hours.",
        "Do not run this command again, and do not try another way to do the same thing; continue with other work.",
      ].join("\n");
    if (command === "agent update")
      return `Applied the change to Agent ${singleLine(result.actor_id)}.`;
    const headline =
      result.room_id === undefined
        ? `Created Agent ${singleLine(result.actor_id)}.`
        : `Created Agent ${singleLine(result.actor_id)} in Room ${singleLine(result.room_id)}. Wake it with an Agent reference in that Room.`;
    const runtime = result.runtime as Json | undefined;
    if (!runtime || typeof runtime !== "object") return headline;
    const effort =
      typeof runtime.reasoning_effort === "string" &&
      runtime.reasoning_effort.trim() !== ""
        ? ` (reasoning effort: ${singleLine(runtime.reasoning_effort)})`
        : "";
    return `${headline}\nRuntime: ${singleLine(runtime.runtime_type)} / ${singleLine(runtime.model)}${effort}`;
  }
  if (command === "agent dispatch") {
    if (result.mode === "task")
      return [
        result.duplicate_request
          ? "Task already dispatched"
          : "Dispatched Task to specialist Agent",
        `Agent ID: ${singleLine(result.agent_id)}`,
        `Task ID: ${singleLine(result.task_id)}`,
        ...optionalLine("Status", result.status),
      ].join("\n");
    return [
      result.duplicate_request
        ? "Dispatch already sent"
        : "Dispatched specialist Agent in its Direct Room",
      `Agent ID: ${singleLine(result.agent_id)}`,
      ...optionalLine("Room ID", result.room_id),
      ...optionalLine("Message ID", result.message_id),
    ].join("\n");
  }
  if (command === "agent templates") {
    const items = result.items as Json[];
    if (!items.length) return "No matching Agent templates.";
    return list(
      "template",
      items,
      [
        ["ID", "id"],
        ["CATEGORY", "category"],
        ["NAME", "name"],
        ["DESCRIPTION", "description"],
      ],
      undefined,
    );
  }
  if (command === "agent list") {
    const items = result.agents as Json[];
    if (!items.length)
      return [
        "No available agents.",
        ...optionalLine("Next cursor", result.next_cursor),
      ].join("\n");
    return list(
      "agent",
      items,
      [
        ["ACTOR ID", "actor_id"],
        ["NAME", "name"],
        ["DESCRIPTION", "description"],
      ],
      result.next_cursor,
    );
  }
  if (command === "meetings list")
    return list(
      "meeting",
      (result.items as Json[]).map((item) => ({
        ...item,
        regenerable: item.can_regenerate ? "yes" : "no",
      })),
      [
        ["CAPTURE ID", "capture_id"],
        ["DATE", "date"],
        ["STATUS", "summary_status"],
        ["CAN REGENERATE", "regenerable"],
        ["TITLE", "title"],
      ],
      result.next_cursor,
    );
  if (command === "meetings regenerate")
    return result.summary_status === "ready"
      ? `Meeting ${singleLine(result.capture_id)} summary is already ready.`
      : `Queued summary regeneration for meeting ${singleLine(result.capture_id)} (status: ${singleLine(result.summary_status)}).`;
  if (command === "tracking-items list")
    return list(
      "tracking item",
      (result.items as Json[]).map((item) => ({
        ...item,
        due: item.due_at ?? item.due_text,
        notified: (item.notified_message_ids as string[] | undefined)?.join(
          ", ",
        ),
        routines:
          ((item.routines ?? []) as Json[])
            .map(
              (routine) =>
                `${String(routine.routine_id)} (${String(routine.purpose)})`,
            )
            .join(", ") || undefined,
      })),
      [
        ["ID", "id"],
        ["REVISION", "revision"],
        ["STATUS", "status"],
        ["KIND", "kind"],
        ["DUE", "due"],
        ["CONTENT", "content"],
        ["SOURCE", "source_ref"],
        ["ROUTINES", "routines"],
        ["NOTIFIED MESSAGE IDS", "notified"],
      ],
      result.next_cursor || undefined,
    );
  if (
    command === "tracking-items add" ||
    command === "tracking-items update" ||
    command === "tracking-items done"
  )
    return [
      `Tracking Item ${singleLine(result.id)} (${singleLine(result.status)}, revision ${String(result.revision)})`,
      `Kind: ${singleLine(result.kind)}`,
      `Content: ${singleLine(result.content)}`,
      ...optionalLine("Due", result.due_at ?? result.due_text ?? undefined),
    ].join("\n");
  if (command === "apps list")
    return list(
      "connection",
      (result.connections as Json[]).map((item) => ({
        ...item,
        identityLabel: accountIdentityText(item.name, item.identityLabel),
      })),
      [
        ["CONNECTION ID", "connectionId"],
        ["NAME", "name"],
        ["DISPLAY NAME", "displayName"],
        ["IDENTITY", "identityLabel"],
      ],
      undefined,
    );
  if (command === "apps search") {
    const tools = result.tools as Json[];
    return [
      `${tools.length} tool${tools.length === 1 ? "" : "s"}`,
      ...tools.flatMap((item) => [
        "",
        `Tool: ${singleLine(item.toolSlug)}`,
        `Version: ${singleLine(item.toolVersion)}`,
        `Name: ${singleLine(item.name)}`,
        `Description: ${String(item.description)}`,
        `Connections: ${JSON.stringify(item.availableConnections, null, 2)}`,
        `Input schema: ${JSON.stringify(item.inputSchema, null, 2)}`,
        `Output schema: ${JSON.stringify(item.outputSchema, null, 2)}`,
      ]),
    ].join("\n");
  }
  if (command === "apps execute") {
    const confirmation = result.confirmation as
      | Record<string, unknown>
      | undefined;
    if (confirmation)
      return [
        `Confirmation requested: the sponsor must approve this on the card in the chat (card ${singleLine(confirmation.messageId)}).`,
        "TeamHub runs it after approval and sends you the result; a denial comes with its reason, and an unapproved card expires after 24 hours.",
        "Do not run this command again, and do not try another way to do the same thing; continue with other work.",
      ].join("\n");
    return `App tool result:\n${JSON.stringify(result.data, null, 2)}`;
  }
  if (command.startsWith("knowledge ")) return knowledge(command, result);
  if (command === "task check") return taskCheck(result);
  if (command === "task create") {
    const mountedPages = Array.isArray(result.mounted_wiki_pages)
      ? result.mounted_wiki_pages
          .filter(
            (item): item is string =>
              typeof item === "string" && item.trim().length > 0,
          )
          .map((item) => singleLine(item))
      : [];
    return [
      result.duplicate_request
        ? "Task already created"
        : "Task created and running",
      `Task ID: ${String(result.task_id)}`,
      ...optionalLine("Assignee", result.assignee_agent_id),
      ...(mountedPages.length > 0
        ? [`Mounted Wiki: ${mountedPages.join(", ")}`]
        : []),
    ].join("\n");
  }
  if (command === "task send")
    return [
      result.duplicate_request
        ? "Message already sent"
        : result.delivery === "started"
          ? "Message sent; the Task is running again"
          : result.delivery === "steered"
            ? "Message steered into the running turn; it runs next if the turn can't take it"
            : "Message queued behind the running turn",
      `Task ID: ${String(result.task_id)}`,
    ].join("\n");
  if (command === "task stop")
    return [
      result.duplicate_request ? "Task already stopped" : "Task stopped",
      `Task ID: ${String(result.task_id)}`,
    ].join("\n");
  if (command === "task update")
    return [
      result.duplicate_request ? "Task already updated" : "Task updated",
      `Task ID: ${String(result.task_id)}`,
      `State: ${singleLine(result.state)}`,
      ...optionalLine("Wait reason", result.wait_reason),
      ...optionalLine("Wake source", result.wake_source),
    ].join("\n");
  if (command === "room create") {
    if (result.status === "pending_approval")
      return [
        "Room creation approval requested",
        `Status: ${String(result.status)}`,
        `Approval request: ${String(result.creation_approval_request_id)}`,
        `Message ID: ${String(result.message_id)}`,
      ].join("\n");
    const skipped = (result.skipped_artifacts as Json[] | undefined) ?? [];
    return [
      `Created Room ${singleLine(result.room_id)}. Continue the work there; its handoff wakes you in that Room.`,
      ...skipped.map(
        (item) =>
          `Not delivered: ${singleLine(item.document_id)} (${singleLine(item.reason)})`,
      ),
    ].join("\n");
  }
  if (command === "room collaborate")
    return [
      `Published Room collaboration protocol`,
      `Room: ${String(result.room_id)}`,
      `Revision: ${String(result.revision)}`,
      `Notified actors: ${JSON.stringify(result.notified_actor_ids)}`,
    ].join("\n");
  if (command === "routine list" || command === "automation list")
    return list(
      command.startsWith("automation ") ? "automation" : "routine",
      (result.routines as Json[]).map((item) => ({
        ...item,
        schedule: schedule(item),
      })),
      [
        ["ID", "id"],
        ["NAME", "name"],
        ["ENABLED", "enabled"],
        ["SCHEDULE", "schedule"],
        ["NEXT RUN", "next_run_at"],
      ],
      undefined,
    );
  if (command === "routine delete" || command === "automation delete")
    return `Deleted ${command.startsWith("automation ") ? "automation" : "routine"} ${String(result.routine_id)}`;
  if (command.startsWith("routine ") || command.startsWith("automation ")) {
    const routine = result.routine as Json;
    const isAutomation = command.startsWith("automation ");
    const noun = isAutomation ? "automation" : "routine";
    const action = command.slice(
      (isAutomation ? "automation " : "routine ").length,
    );
    const watchPr = routine.watch_pr as Json | undefined;
    const sched = routine.schedule as Json | undefined;
    const header =
      action === "show"
        ? `${isAutomation ? "Automation" : "Routine"} ${String(routine.id)}`
        : `${action === "run" ? `Posted ${noun} instruction` : action === "create" || action === "watch-pr" ? `Created ${noun}` : action === "pause" ? `Paused ${noun}` : action === "update" ? `Updated ${noun}` : `Enabled ${noun}`} ${String(routine.id)}`;
    return [
      header,
      ...optionalLine("Room ID", routine.room_id),
      `Name: ${String(routine.name)}`,
      `Enabled: ${String(routine.enabled)}`,
      `Schedule: ${schedule(routine)}`,
      ...(sched?.kind === "once_wait"
        ? [
            ...optionalLine("Wait source", sched.wait_event_source),
            ...optionalLine("Wait key", sched.wait_event_key),
            ...(Array.isArray(sched.wait_event_kinds) &&
            sched.wait_event_kinds.length > 0
              ? [`Wait kinds: ${sched.wait_event_kinds.join(", ")}`]
              : []),
            ...optionalLine("Deadline", sched.run_at),
          ]
        : []),
      ...(sched?.kind === "cron"
        ? [
            ...optionalLine("Cron", sched.cron_expression),
            ...optionalLine("Timezone", sched.timezone),
          ]
        : []),
      ...(sched?.kind === "rrule"
        ? [
            ...optionalLine("RRULE", sched.rrule),
            ...optionalLine("Timezone", sched.timezone),
          ]
        : []),
      ...(sched?.kind === "event_listener" && Array.isArray(sched.event_rules)
        ? (sched.event_rules as Json[]).map(
            (r) => `Event rule: ${formatEventRuleDsl(r)}`,
          )
        : []),
      ...optionalLine("Next run", routine.next_run_at),
      ...(watchPr
        ? [
            `PR: ${String(watchPr.pr_subject)}`,
            `Attempts: ${String(watchPr.attempt)}/${String(watchPr.max_attempts)}`,
            `Awaiting push: ${String(watchPr.awaiting_push)}`,
            ...optionalLine("Head SHA", watchPr.last_head_sha),
            ...optionalLine("Paused reason", watchPr.paused_reason),
            ...optionalLine("Work Item ID", watchPr.work_item_id),
            ...optionalLine("Task ID", watchPr.task_id),
          ]
        : []),
      ...optionalLine("Mention Actor ID", routine.mention_actor_id),
      ...optionalLine("Work Item ID", routine.work_item_id),
      ...optionalLine("Model override", routine.model_override),
      ...optionalLine("Reasoning effort", routine.reasoning_effort_override),
      ...optionalLine(
        "Missed-run grace (min)",
        routine.missed_run_grace_minutes,
      ),
      ...optionalLine("Runs in", routine.runs_in_mode),
      ...(routine.results_to_mode !== undefined
        ? [
            `Results to: ${displayText(routine.results_to_mode)}${typeof routine.results_to_target === "string" && routine.results_to_target ? ` (${redactExternalDisplayText(routine.results_to_target)})` : ""}`,
          ]
        : []),
      ...(Array.isArray(routine.webhook_provisioning) &&
      routine.webhook_provisioning.length > 0
        ? (routine.webhook_provisioning as Json[]).map(
            (item) =>
              `Webhook provisioning: ${singleLine(item.provider)} ${redactExternalDisplayText(item.target)} -> ${singleLine(item.status)}${typeof item.hint === "string" && item.hint ? ` (${redactExternalDisplayText(item.hint)})` : ""}`,
          )
        : []),
      ...optionalLine("Precheck command", routine.precheck_command),
      ...(typeof routine.quiet_when_unchanged === "boolean"
        ? [`Quiet when unchanged: ${String(routine.quiet_when_unchanged)}`]
        : []),
      ...(typeof routine.fail_loud_on_missing_source === "boolean"
        ? [
            `Fail loud on missing source: ${String(routine.fail_loud_on_missing_source)}`,
          ]
        : []),
      ...optionalLine("Last quiet run at", routine.last_quiet_run_at),
      ...(routine.event_upgrade_suggestion &&
      typeof routine.event_upgrade_suggestion === "object"
        ? [
            `Event upgrade advisor: connected ${String((routine.event_upgrade_suggestion as Json).source_label)} (${String((routine.event_upgrade_suggestion as Json).matched_target)}) can replace polling (~${String((routine.event_upgrade_suggestion as Json).estimated_daily_runs_saved)} runs/day saved)`,
          ]
        : []),
      ...optionalLine("Tracking Item ID", routine.tracking_item_id),
      ...optionalLine("Last fire status", routine.last_fire_status),
      ...optionalLine("Last fire at", routine.last_fire_at),
      ...optionalLine("Last fire detail", routine.last_fire_detail),
      ...optionalLine("Created by", routine.created_by_actor_id),
      ...optionalLine("Revision", routine.revision),
      `Instruction: ${String(routine.instruction)}`,
    ].join("\n");
  }
  if (command === "profile skill publish") {
    const header =
      result.status === "confirmation_pending"
        ? "Confirmation requested for Skill"
        : "Published Skill";
    return `${header}\n${Object.entries(result)
      .map(
        ([key, value]) =>
          `${key}: ${typeof value === "object" ? JSON.stringify(value) : displayText(value)}`,
      )
      .join("\n")}`;
  }
  if (command === "personal-profile show") {
    const language = result.output_language
      ? `Output language: ${singleLine(result.output_language)}\n`
      : "";
    const current = result.current as Json | null;
    if (current === null)
      return (
        language +
        "No Personal Profile yet. Write one with teamhub personal-profile write (omit --base-revision)."
      );
    return [
      `${language}Revision: ${singleLine(current.revision_id)}`,
      ...(current.language
        ? [`Revision language: ${singleLine(current.language)}`]
        : []),
      ...(current.translate_on_update === true
        ? ["Translate the entire Profile on the next substantive update."]
        : []),
      `Created at: ${singleLine(current.created_at)}`,
      `Source apps: ${Array.isArray(current.source_apps) ? current.source_apps.join(", ") || "none" : "unknown"}`,
      "Profile (edit this JSON and write the complete document back):",
      JSON.stringify(current.profile, null, 2),
    ].join("\n");
  }
  if (command === "personal-profile start")
    return `The Profile page shows the Personal Profile as being written since ${singleLine(result.building_since)}.`;
  if (command === "personal-profile write")
    return `Published Personal Profile revision ${singleLine(result.revision_id)} at ${singleLine(result.created_at)}.`;
  if (
    command === "account-profile show" ||
    command === "account-profile update"
  )
    return [
      `Name: ${singleLine(result.name)}`,
      `Bio: ${singleLine(result.bio)}`,
      `Organization: ${singleLine(result.organization)}`,
    ].join("\n");
  throw new TypeError(`No business renderer for ${command}`);
}
