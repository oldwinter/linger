export function maybeRespondRoutineEndpoint(endpoint: string): Response | null {
  if (endpoint.endsWith("/routines/trigger-options")) {
    return Response.json({
      room_id: "room_one",
      cadences: [
        {
          kind: "daily",
          description:
            "Fire once per day at HH:MM in an explicit IANA timezone.",
          cli_flags: ["--daily", "--timezone"],
          requires_timezone: true,
        },
        {
          kind: "once",
          description: "Fire once at an explicit or relative timestamp.",
          cli_flags: ["--at", "--in"],
          requires_timezone: false,
        },
      ],
      limits: {
        min_interval_minutes: 10,
        max_interval_minutes: 10080,
        interval_step_minutes: 10,
        max_routines_per_room: 100,
        once_wait_default_ttl_seconds: 2592000,
        watch_pr_default_ttl_seconds: 7200,
        watch_pr_max_ttl_seconds: 604800,
        watch_pr_default_max_attempts: 3,
        watch_pr_max_attempts: 10,
      },
      app_listeners: [
        {
          app: "gmail",
          connected: true,
          active_listener_count: 1,
          listener_enabled: true,
        },
      ],
      once_wait_sources: [
        {
          source: "github",
          description:
            "GitHub pull request, issue, and CI webhook events; plain once_wait matches raw X-GitHub-Event names.",
          key_format: "owner/repo#number",
          watch_pr_supported: true,
          event_kinds: [
            {
              kind: "pull_request",
              description: "Pull request lifecycle event.",
            },
            { kind: "check_run", description: "GitHub check run event." },
          ],
        },
        {
          source: "linear",
          description:
            "Linear issue and comment webhook events; plain once_wait matches lowercase <type>.<action>.",
          key_format: "issue identifier (for example eng-123)",
          watch_pr_supported: false,
          event_kinds: [
            { kind: "issue.update", description: "Linear issue updated." },
            { kind: "comment.create", description: "Linear comment created." },
          ],
        },
      ],
      watch_pr_event_kinds: [
        { kind: "ci_passed", description: "All checks passed." },
        { kind: "ci_failed", description: "Checks failed." },
      ],
      webhooks: {
        supported_adapters: [
          "standard",
          "github",
          "sentry",
          "linear",
          "pagerduty",
          "stripe",
        ],
        endpoints: [
          {
            id: "wh_0123456789abcdef0123456789abcdef",
            name: "GitHub PRs",
            adapter: "github",
            enabled: true,
          },
        ],
      },
      availability: {
        connected_apps: "available",
        room_routines: "available",
        webhooks: "available",
      },
    });
  }
  if (endpoint.endsWith("/routines/watch-pr/stop")) {
    return Response.json({
      stopped: true,
      pr_subject: "oldwinter/linger#42",
      routine_id: "routine_watch_pr",
    });
  }
  if (endpoint.endsWith("/routines/watch-pr")) {
    return Response.json({
      routine: {
        id: "routine_watch_pr",
        name: "Watch PR oldwinter/linger#42",
        instruction: "Watch GitHub PR oldwinter/linger#42",
        schedule: {
          kind: "once_wait",
          wait_event_source: "github",
          wait_event_key: "oldwinter/linger#42",
          wait_event_kinds: [
            "ci_failed",
            "ci_finished",
            "ci_passed",
            "comment",
            "pr_closed",
            "pr_conflicted",
            "pr_merged",
            "pr_pushed",
            "review",
            "review_comment",
          ],
          run_at: "2026-12-30T18:00:00Z",
          timezone: "UTC",
        },
        watch_pr: {
          pr_subject: "oldwinter/linger#42",
          attempt: 0,
          max_attempts: 2,
          awaiting_push: false,
        },
        enabled: true,
        revision: 1,
      },
    });
  }
  if (endpoint.endsWith("/routines/runs/query")) {
    return Response.json({
      runs: [
        {
          id: "rrun_0123456789abcdef0123456789abcdef",
          tenant_id: "tenant_one",
          room_id: "room_one",
          routine_id: "routine_one",
          trigger_kind: "scheduled",
          status: "succeeded",
          started_at: "2026-12-14T00:00:00Z",
          finished_at: "2026-12-14T00:00:05Z",
          summary: "Posted morning review.",
          created_at: "2026-12-14T00:00:00Z",
          updated_at: "2026-12-14T00:00:05Z",
        },
      ],
      has_more: false,
    });
  }
  if (endpoint.endsWith("/routines/runs/cancel")) {
    return Response.json({
      run: {
        id: "rrun_0123456789abcdef0123456789abcdef",
        tenant_id: "tenant_one",
        room_id: "room_one",
        routine_id: "routine_one",
        trigger_kind: "scheduled",
        status: "canceled",
        started_at: "2026-12-14T00:00:00Z",
        finished_at: "2026-12-14T00:00:03Z",
        summary: "Canceled by agent",
        created_at: "2026-12-14T00:00:00Z",
        updated_at: "2026-12-14T00:00:03Z",
      },
    });
  }
  if (endpoint.endsWith("/routines/runs/source-failure")) {
    return Response.json({
      run: {
        id: "rrun_0123456789abcdef0123456789abcdef",
        tenant_id: "tenant_one",
        room_id: "room_one",
        routine_id: "routine_one",
        trigger_kind: "scheduled",
        status: "failed_missing_source",
        started_at: "2026-12-14T00:00:00Z",
        finished_at: "2026-12-14T00:00:03Z",
        summary: 'source "GitHub" failed: OAuth token expired',
        error_message: 'source "GitHub" failed: OAuth token expired',
        created_at: "2026-12-14T00:00:00Z",
        updated_at: "2026-12-14T00:00:03Z",
      },
    });
  }
  if (endpoint.includes("/routines")) {
    const routine = {
      id: "routine_one",
      name: "Review",
      instruction: "Review the report",
      schedule: { kind: "daily", time: "09:00", timezone: "Asia/Shanghai" },
      enabled: !endpoint.endsWith("/pause"),
      revision: 1,
    };
    return Response.json(
      endpoint.endsWith("/query") ? { routines: [routine] } : { routine },
    );
  }
  return null;
}
