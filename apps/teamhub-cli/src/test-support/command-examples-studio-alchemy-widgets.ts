export async function studioAlchemyWidgetsMockResponse(
  endpoint: string,
  request: Request,
): Promise<Response | undefined> {
  if (endpoint === "/api/agent/v1/studio/snapshot") {
    return Response.json({
      generated_at: "2026-12-14T10:00:00Z",
      studio_lighting: "day",
      redacted: true,
      agents: [
        {
          actor_id: "actor_agent_1",
          display_name: "Parity Lead",
          avatar_key: "fox",
          role: "CLI Parity",
          state: "working",
          activity_label: "Working on CLI parity",
          error_streak: 0,
          compacting: false,
          context_occupancy_pct: 32.5,
          context_window: 200000,
          updated_at: "2026-12-14T09:59:00Z",
        },
      ],
      handoff_edges: [
        {
          from_actor_id: "actor_agent_1",
          to_actor_id: "actor_agent_2",
          room_id: "room_one",
          kind: "recent_handoff",
          occurred_at: "2026-12-14T09:55:00Z",
        },
      ],
    });
  }
  if (endpoint === "/api/agent/v1/studio/timelapse") {
    return Response.json({
      window_start: "2026-12-13T00:00:00Z",
      window_end: "2026-12-14T00:00:00Z",
      redacted: true,
      summary: {
        active_duration_sec: 7200,
        completed_work_items: 3,
        merged_prs: 2,
        look_around_sweeps: 4,
        quota_waits: 0,
        local_savings_usd: 1.45,
        tokens_processed: 120000,
      },
      events: [
        {
          id: "stev_example_1",
          occurred_at: "2026-12-13T12:00:00Z",
          actor_id: "actor_agent_1",
          display_name: "Parity Lead",
          avatar_key: "fox",
          event_kind: "working",
          label: "Active work session",
          redacted_label: "Active work session",
        },
      ],
    });
  }
  if (endpoint === "/api/agent/v1/alchemy/status") {
    return Response.json({
      reference_day: "2026-12-14",
      redacted: true,
      sample_preview: false,
      max_tickets: 24,
      tickets: [
        {
          id: "ltick_example_1",
          tenant_id: "tenant_one",
          owner_actor_id: "actor_human_1",
          month_key: "2026-12",
          serial_no: "2026-12-001",
          title: "December Focus",
          redacted_title: "December Focus",
          subtitle: "Steady shipping cadence",
          stamp_kind: "lantern",
          stats_json: {
            active_days: 14,
            daily_reports: 12,
            weekly_reports: 2,
            pocket_notes: 5,
            meetings: 4,
            tasks_resolved: 9,
            tracking_done: 6,
          },
          highlights: [
            {
              id: "hl_1",
              text: "Completed Wave-2 CLI milestones.",
              source_kind: "weekly_report",
              source_date: "2026-12-14",
            },
          ],
          source_refs: [
            {
              source_kind: "weekly_report",
              source_date: "2026-12-14",
              source_ref: "mem_ref_1",
            },
          ],
          redaction_count: 1,
          flipped_note: "Good pace this month.",
          is_sample: false,
          redacted: true,
          generated_at: "2026-12-14T08:00:00Z",
          updated_at: "2026-12-14T09:00:00Z",
        },
      ],
      slow_flashback: {
        source_ref: "mem_ref_1",
        source_kind: "pocket_note",
        source_date: "2026-11-14",
        distance_kind: "one_month",
        days_ago: 30,
        title: "Autumn note",
        excerpt: "Protect deep work mornings.",
        redacted: true,
        redaction_count: 0,
      },
      undercurrent: {
        status: "surfaced",
        evidence_days: 16,
        required_days: 14,
        experiment: {
          id: "lexp_example_1",
          pattern_key: "morning_focus_block",
          title: "Morning Deep Work",
          hypothesis: "Blocking 9-11am reduces context switches.",
          evidence_summary: "Observed across 16 active days.",
          evidence_days: 16,
          required_days: 14,
          status: "surfaced",
          signal: {
            metric: "deep_work_hours",
            required_days: 14,
            evidence_days: 16,
            ratio: 1.4,
            peak_label: "09:00-11:00",
          },
          feedback_note: "",
          updated_at: "2026-12-14T08:00:00Z",
        },
      },
    });
  }
  if (
    endpoint === "/api/agent/v1/alchemy/tickets/generate" ||
    endpoint === "/api/agent/v1/alchemy/tickets/update"
  ) {
    const body = (await request.json()) as {
      ticket_id?: string;
      month_key?: string;
      flipped_note?: string;
      stamp_kind?: string;
    };
    return Response.json({
      id: body.ticket_id ?? "ltick_example_1",
      tenant_id: "tenant_one",
      owner_actor_id: "actor_human_1",
      month_key: body.month_key ?? "2026-12",
      serial_no: "2026-12-001",
      title: "December Focus",
      redacted_title: "December Focus",
      subtitle: "Steady shipping cadence",
      stamp_kind: body.stamp_kind ?? "lantern",
      stats_json: {
        active_days: 14,
        daily_reports: 12,
        weekly_reports: 2,
        pocket_notes: 5,
        meetings: 4,
        tasks_resolved: 9,
        tracking_done: 6,
      },
      highlights: [],
      source_refs: [],
      redaction_count: 0,
      flipped_note: body.flipped_note ?? "",
      is_sample: false,
      redacted: true,
      generated_at: "2026-12-14T08:00:00Z",
      updated_at: "2026-12-14T10:00:00Z",
    });
  }
  if (endpoint === "/api/agent/v1/alchemy/flashback/act") {
    const body = (await request.json()) as {
      source_ref: string;
      action: "skip" | "save_note";
      flashback_date?: string;
    };
    return Response.json({
      source_ref: body.source_ref,
      action: body.action,
      flashback_date: body.flashback_date ?? "2026-12-14",
      saved_to_pocket: body.action === "save_note",
    });
  }
  if (endpoint === "/api/agent/v1/alchemy/undercurrents/act") {
    const body = (await request.json()) as {
      experiment_id: string;
      action: "try" | "dismiss" | "mute" | "unmute";
      feedback_note?: string;
    };
    const nextStatus =
      body.action === "try"
        ? "trying"
        : body.action === "dismiss"
          ? "dismissed"
          : body.action === "mute"
            ? "muted"
            : "surfaced";
    return Response.json({
      id: body.experiment_id,
      pattern_key: "morning_focus_block",
      title: "Morning Deep Work",
      hypothesis: "Blocking 9-11am reduces context switches.",
      evidence_summary: "Observed across 16 active days.",
      evidence_days: 16,
      required_days: 14,
      status: nextStatus,
      signal: {
        metric: "deep_work_hours",
        required_days: 14,
        evidence_days: 16,
      },
      feedback_note: body.feedback_note ?? "",
      updated_at: "2026-12-14T10:00:00Z",
    });
  }
  if (endpoint === "/api/agent/v1/widgets") {
    if (request.method === "GET") {
      return Response.json({
        items: [
          {
            id: "pwid_example_1",
            tenant_id: "tenant_one",
            owner_actor_id: "actor_human_1",
            source_room_id: "room_one",
            source_message_id: "message_one",
            title: "Release Health",
            html_bytes: 35,
            summary_json: {
              headline: "CI green",
              metrics: [{ label: "Suites", value: "22/22", tone: "positive" }],
            },
            size_preset: "medium",
            desktop_pinned: false,
            created_at: "2026-12-14T08:00:00Z",
            updated_at: "2026-12-14T09:00:00Z",
          },
        ],
        max_widgets: 12,
        max_desktop_pinned: 3,
        desktop_pinned_count: 0,
      });
    }
    return Response.json({
      status: "pending_confirmation",
      approval_request_id: "dec_pwid_create_1",
      room_id: "room_one",
      message_id: "msg_pwid_create_1",
      expires_at: "2026-12-14T10:15:00Z",
      action_code: "widgets.create",
      action_summary: 'Pin live card "Release Health"',
    });
  }
  if (endpoint === "/api/agent/v1/widgets/update") {
    return Response.json({
      status: "pending_confirmation",
      approval_request_id: "dec_pwid_update_1",
      room_id: "room_one",
      message_id: "msg_pwid_update_1",
      expires_at: "2026-12-14T10:15:00Z",
      action_code: "widgets.update",
      action_summary: 'Update pinned widget "Release Health" (pwid_example_1)',
    });
  }
  if (endpoint === "/api/agent/v1/widgets/delete") {
    return Response.json({
      status: "pending_confirmation",
      approval_request_id: "dec_pwid_delete_1",
      room_id: "room_one",
      message_id: "msg_pwid_delete_1",
      expires_at: "2026-12-14T10:15:00Z",
      action_code: "widgets.delete",
      action_summary: 'Delete pinned widget "Release Health" (pwid_example_1)',
    });
  }
  return undefined;
}
