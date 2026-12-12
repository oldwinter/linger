export function maybeRespondRoutineEndpoint(endpoint: string): Response | null {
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
