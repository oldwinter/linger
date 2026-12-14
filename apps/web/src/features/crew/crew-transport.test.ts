import { describe, expect, it } from "vitest";

import {
  TeamHubError,
  TeamHubTransportError,
} from "@/features/teamhub/teamhub-client";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import { teamHubErrorResponse } from "@/test/teamhub-test-server";

import {
  classifyCrewDiagnosisJobError,
  classifyCrewError,
  createCrewIdempotencyKey,
  createTeamHubCrewAdapter,
} from "./crew-transport";

describe("crew-transport", () => {
  it("serializes all public Crew endpoints, headers, and payloads via TeamHub client", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    const captured: {
      readonly method: string;
      readonly path: string;
      readonly body?: unknown;
      readonly idempotencyKey?: string | null;
    }[] = [];

    runtime.server.on("GET", "/v0/tenants/{tenantId}/crew/overview", (req) => {
      captured.push({ method: "GET", path: new URL(req.request.url).pathname });
      return {
        availability: { model_label: "local-pi", status: "ready" },
        crew_state_version: 2,
        groups: [],
        helpers: [],
        preferences: {
          declined_matter_keys: [],
          preferred_templates: ["expert_panel"],
          proactive_enabled: true,
          updated_at: "2026-12-13T08:00:00Z",
        },
        recent_revisions: [],
        recent_suggestions: [],
        scenarios: [],
        templates: [],
      };
    });

    runtime.server.on("POST", "/v0/tenants/{tenantId}/crew/diagnose", (req) => {
      captured.push({
        body: req.body,
        method: "POST",
        path: new URL(req.request.url).pathname,
      });
      return {
        crew_state_version: 2,
        model_used: "local-pi",
        suggestion: {
          base_crew_version: 2,
          bottlenecks: [],
          created_at: "2026-12-13T08:00:00Z",
          evidence_items: [],
          expires_at: "2099-01-01T00:00:00Z",
          facts: [],
          headline: "Organize newsletter helpers",
          id: "csug_01",
          matter_key: "scenario:newsletter",
          operations: [],
          origin: "manual",
          out_of_scope_followups: [],
          recommended_template: "expert_panel",
          stale: false,
          status: "proposed",
          summary: "Summary",
          template_lens: "expert_panel",
          unchanged_guarantees: [{ code: "history_preserved" }],
          verdict: "propose",
        },
      };
    });

    runtime.server.on("POST", "/v0/tenants/{tenantId}/crew/dry-run", (req) => {
      captured.push({
        body: req.body,
        method: "POST",
        path: new URL(req.request.url).pathname,
      });
      return {
        after_route: {
          mode: "crew_scenario",
          steps: [{ label: "Mina coordinates" }],
          summary: "Routes via Mina",
        },
        before_route: {
          mode: "manual_handoff",
          steps: [{ label: "Manual transfer" }],
          summary: "Manual",
        },
        dispatched: false,
        sample_request: "Draft issue",
        single_helper_direct_preserved: true,
        unchanged_guarantees: [{ code: "history_preserved" }],
      };
    });

    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/crew/suggestions/{suggestionId}/apply",
      (req) => {
        captured.push({
          body: req.body,
          idempotencyKey: req.request.headers.get("Idempotency-Key"),
          method: "POST",
          path: new URL(req.request.url).pathname,
        });
        return {
          applied_operation_ids: ["op-1"],
          crew_state_version: 3,
          groups: [],
          revision: {
            applied_at: "2026-12-13T08:05:00Z",
            applied_crew_version: 3,
            applied_operation_ids: ["op-1"],
            base_crew_version: 2,
            id: "crev_01",
            review: {
              after: {
                comparable_task_count: 0,
                manual_handoff_count: 0,
                reassignment_count: 0,
                repeat_reminder_count: 0,
                window_days: 14,
              },
              before: {
                comparable_task_count: 4,
                manual_handoff_count: 3,
                reassignment_count: 0,
                repeat_reminder_count: 0,
                window_days: 28,
              },
              feedback: [],
              minimum_comparable_tasks: 2,
              readiness: "insufficient_data",
              revision_id: "crev_01",
            },
            summary: "Applied 1 change",
            template_kind: "expert_panel",
            undoable: true,
          },
          scenarios: [],
          unchanged_guarantees: [{ code: "history_preserved" }],
        };
      },
    );

    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/crew/suggestions/{suggestionId}/action",
      (req) => {
        captured.push({
          body: req.body,
          method: "POST",
          path: new URL(req.request.url).pathname,
        });
        return {
          preferences: {
            declined_matter_keys: [],
            preferred_templates: [],
            proactive_enabled: true,
            snoozed_until: "2026-12-20T08:00:00Z",
            updated_at: "2026-12-13T08:05:00Z",
          },
          suggestion: {
            base_crew_version: 2,
            bottlenecks: [],
            created_at: "2026-12-13T08:00:00Z",
            evidence_items: [],
            expires_at: "2099-01-01T00:00:00Z",
            facts: [],
            headline: "Organize newsletter helpers",
            id: "csug_01",
            matter_key: "scenario:newsletter",
            operations: [],
            origin: "manual",
            out_of_scope_followups: [],
            recommended_template: "expert_panel",
            stale: false,
            status: "snoozed",
            summary: "Summary",
            template_lens: "expert_panel",
            unchanged_guarantees: [],
            verdict: "propose",
          },
        };
      },
    );

    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/crew/revisions/{revisionId}/undo",
      (req) => {
        captured.push({
          body: req.body,
          idempotencyKey: req.request.headers.get("Idempotency-Key"),
          method: "POST",
          path: new URL(req.request.url).pathname,
        });
        return {
          crew_state_version: 4,
          groups: [],
          revision: {
            applied_at: "2026-12-13T08:05:00Z",
            applied_crew_version: 3,
            applied_operation_ids: ["op-1"],
            base_crew_version: 2,
            id: "crev_01",
            review: {
              after: {
                comparable_task_count: 0,
                manual_handoff_count: 0,
                reassignment_count: 0,
                repeat_reminder_count: 0,
                window_days: 14,
              },
              before: {
                comparable_task_count: 4,
                manual_handoff_count: 3,
                reassignment_count: 0,
                repeat_reminder_count: 0,
                window_days: 28,
              },
              feedback: [],
              minimum_comparable_tasks: 2,
              readiness: "insufficient_data",
              revision_id: "crev_01",
            },
            summary: "Applied 1 change",
            template_kind: "expert_panel",
            undoable: false,
            undone_at: "2026-12-13T08:06:00Z",
          },
          scenarios: [],
        };
      },
    );

    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/crew/revisions/{revisionId}/review",
      (req) => {
        captured.push({
          method: "GET",
          path: new URL(req.request.url).pathname,
        });
        return {
          after: {
            comparable_task_count: 3,
            manual_handoff_count: 1,
            reassignment_count: 0,
            repeat_reminder_count: 0,
            window_days: 14,
          },
          before: {
            comparable_task_count: 4,
            manual_handoff_count: 3,
            reassignment_count: 1,
            repeat_reminder_count: 0,
            window_days: 28,
          },
          feedback: [],
          minimum_comparable_tasks: 2,
          readiness: "ready",
          revision_id: "crev_01",
        };
      },
    );

    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/crew/revisions/{revisionId}/feedback",
      (req) => {
        captured.push({
          body: req.body,
          method: "POST",
          path: new URL(req.request.url).pathname,
        });
        return {
          feedback: {
            created_at: "2026-12-13T08:10:00Z",
            id: "cfb_01",
            outcome: "keep_helpful",
            revision_id: "crev_01",
          },
          preferences: {
            declined_matter_keys: [],
            preferred_templates: ["expert_panel"],
            proactive_enabled: true,
            updated_at: "2026-12-13T08:10:00Z",
          },
          review: {
            after: {
              comparable_task_count: 3,
              manual_handoff_count: 1,
              reassignment_count: 0,
              repeat_reminder_count: 0,
              window_days: 14,
            },
            before: {
              comparable_task_count: 4,
              manual_handoff_count: 3,
              reassignment_count: 1,
              repeat_reminder_count: 0,
              window_days: 28,
            },
            feedback: [
              {
                created_at: "2026-12-13T08:10:00Z",
                id: "cfb_01",
                outcome: "keep_helpful",
                revision_id: "crev_01",
              },
            ],
            minimum_comparable_tasks: 2,
            readiness: "ready",
            revision_id: "crev_01",
          },
        };
      },
    );

    runtime.server.on(
      "PATCH",
      "/v0/tenants/{tenantId}/crew/preferences",
      (req) => {
        captured.push({
          body: req.body,
          method: "PATCH",
          path: new URL(req.request.url).pathname,
        });
        return {
          declined_matter_keys: [],
          preferred_templates: ["expert_panel"],
          proactive_enabled: false,
          updated_at: "2026-12-13T08:12:00Z",
        };
      },
    );

    const adapter = createTeamHubCrewAdapter(runtime.client);

    const overview = await adapter.getOverview(tenantId);
    expect(overview.crew_state_version).toBe(2);

    const diagnosed = await adapter.diagnose(tenantId, {
      focus_areas: ["health", "career"],
      focus_prompt: "Weekly newsletter",
      template_lens: "life_wheel",
    });
    expect(diagnosed.suggestion.id).toBe("csug_01");

    const dryRun = await adapter.dryRun(tenantId, {
      focus_areas: ["health"],
      operation_overrides: [{ group_name: "My Desk", operation_id: "op-1" }],
      sample_request: "Draft issue",
      selected_operation_ids: ["op-1"],
      suggestion_id: "csug_01",
    });
    expect(dryRun.dispatched).toBe(false);

    const applyKey = createCrewIdempotencyKey("crew_apply");
    expect(applyKey.length).toBeGreaterThanOrEqual(8);
    expect(applyKey.length).toBeLessThanOrEqual(128);

    const applied = await adapter.applySuggestion(
      tenantId,
      "csug_01",
      {
        expected_crew_version: 2,
        operation_overrides: [{ group_name: "My Desk", operation_id: "op-1" }],
        selected_operation_ids: ["op-1"],
      },
      applyKey,
    );
    expect(applied.revision.id).toBe("crev_01");

    const snoozed = await adapter.actOnSuggestion(tenantId, "csug_01", {
      action: "snooze",
      snooze_hours: 168,
    });
    expect(snoozed.suggestion.status).toBe("snoozed");

    const undoKey = createCrewIdempotencyKey("crew_undo");
    const undone = await adapter.undoRevision(
      tenantId,
      "crev_01",
      { expected_crew_version: 3 },
      undoKey,
    );
    expect(undone.revision.undoable).toBe(false);

    const review = await adapter.getRevisionReview(tenantId, "crev_01");
    expect(review.readiness).toBe("ready");

    const fb = await adapter.submitRevisionFeedback(tenantId, "crev_01", {
      outcome: "keep_helpful",
    });
    expect(fb.feedback.outcome).toBe("keep_helpful");

    const prefs = await adapter.updatePreferences(tenantId, {
      proactive_enabled: false,
    });
    expect(prefs.proactive_enabled).toBe(false);

    expect(captured.find((c) => c.path.endsWith("/diagnose"))).toMatchObject({
      body: {
        focus_areas: ["health", "career"],
        focus_prompt: "Weekly newsletter",
        template_lens: "life_wheel",
      },
    });
    expect(captured.find((c) => c.path.endsWith("/dry-run"))).toMatchObject({
      body: {
        focus_areas: ["health"],
        operation_overrides: [{ group_name: "My Desk", operation_id: "op-1" }],
        sample_request: "Draft issue",
        selected_operation_ids: ["op-1"],
        suggestion_id: "csug_01",
      },
    });
    expect(captured.find((c) => c.path.endsWith("/apply"))).toMatchObject({
      body: {
        expected_crew_version: 2,
        operation_overrides: [{ group_name: "My Desk", operation_id: "op-1" }],
        selected_operation_ids: ["op-1"],
      },
      idempotencyKey: applyKey,
    });
    expect(captured.find((c) => c.path.endsWith("/undo"))).toMatchObject({
      body: { expected_crew_version: 3 },
      idempotencyKey: undoKey,
    });
  });

  it("propagates TeamHub machine-readable crew error envelopes through classifyCrewError", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/crew/suggestions/{suggestionId}/apply",
      () =>
        teamHubErrorResponse(
          409,
          "CREW_HELPER_ARCHIVED",
          "Referenced helper was archived.",
        ),
    );
    const adapter = createTeamHubCrewAdapter(runtime.client);

    await expect(
      adapter.applySuggestion(
        tenantId,
        "csug_01",
        { expected_crew_version: 2, selected_operation_ids: ["op-1"] },
        createCrewIdempotencyKey("crew_apply"),
      ),
    ).rejects.toSatisfy((error: unknown) => {
      const classified = classifyCrewError(error);
      expect(classified).toEqual({
        code: "CREW_HELPER_ARCHIVED",
        kind: "helper_archived",
        message: "Referenced helper was archived.",
        retryable: false,
      });
      return true;
    });
  });

  it("classifies every contract §4 error code and transport failure accurately", () => {
    const cases: readonly [string, number, string, boolean][] = [
      ["CREW_VERSION_CONFLICT", 409, "stale_revision", false],
      ["CREW_SUGGESTION_EXPIRED", 409, "expired", false],
      ["CREW_SUGGESTION_STALE", 409, "stale_suggestion", false],
      ["CREW_HELPER_ARCHIVED", 409, "helper_archived", false],
      ["CREW_HELPER_UNAVAILABLE", 409, "helper_unavailable", false],
      ["CREW_UNDO_CONFLICT", 409, "undo_conflict", false],
      ["CREW_REVISION_ALREADY_UNDONE", 409, "already_undone", false],
      ["CREW_DIAGNOSIS_INVALID_OUTPUT", 502, "diagnosis_invalid", true],
      ["CREW_MODEL_UNCONFIGURED", 503, "model_unconfigured", false],
      ["CREW_COMPUTER_OFFLINE", 503, "computer_offline", true],
      ["CREW_RUNTIME_UNAVAILABLE", 503, "runtime_unavailable", true],
      ["CREW_DIAGNOSIS_TIMEOUT", 503, "diagnosis_timeout", true],
      ["CREW_DIAGNOSIS_CANCELLED", 409, "diagnosis_cancelled", true],
      ["IDEMPOTENCY_KEY_REUSED", 409, "conflict", false],
      ["UNAUTHENTICATED", 401, "unauthorized", false],
      ["FORBIDDEN", 403, "unauthorized", false],
      ["INTERNAL_ERROR", 500, "network", true],
    ];

    for (const [code, status, expectedKind, expectedRetryable] of cases) {
      const res = classifyCrewError(
        new TeamHubError({ code, message: `${code} msg`, status }),
      );
      expect(res.kind).toBe(expectedKind);
      expect(res.retryable).toBe(expectedRetryable);
    }

    expect(classifyCrewError(new TeamHubTransportError("offline"))).toEqual({
      kind: "network",
      retryable: true,
    });

    expect(
      classifyCrewDiagnosisJobError("CREW_DIAGNOSIS_TIMEOUT", "Timed out"),
    ).toEqual({
      code: "CREW_DIAGNOSIS_TIMEOUT",
      kind: "diagnosis_timeout",
      message: "Timed out",
      retryable: true,
    });
    expect(
      classifyCrewDiagnosisJobError("CREW_DIAGNOSIS_CANCELLED", "Cancelled"),
    ).toEqual({
      code: "CREW_DIAGNOSIS_CANCELLED",
      kind: "diagnosis_cancelled",
      message: "Cancelled",
      retryable: true,
    });
  });

  it("supports async 202 startDiagnosis and explicit cancelDiagnosis", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    const bodies: unknown[] = [];

    runtime.server.on("POST", "/v0/tenants/{tenantId}/crew/diagnose", (req) => {
      bodies.push(req.body);
      return new Response(
        JSON.stringify({
          crew_state_version: 5,
          diagnosis_job: {
            evidence_count: 14,
            helper_count: 6,
            job_id: "cjob_async_01",
            stage: "analyzing_model",
            started_at: "2026-12-15T01:00:00Z",
            status: "running",
            template_lens: "auto",
            updated_at: "2026-12-15T01:00:02Z",
          },
        }),
        {
          headers: { "content-type": "application/json" },
          status: 202,
        },
      );
    });

    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/crew/diagnose/cancel",
      (req) => {
        bodies.push(req.body);
        return {
          cancelled: true,
          diagnosis_job: {
            job_id: "cjob_async_01",
            stage: "analyzing_model",
            started_at: "2026-12-15T01:00:00Z",
            status: "cancelled",
            template_lens: "auto",
            updated_at: "2026-12-15T01:00:04Z",
          },
        };
      },
    );

    const adapter = createTeamHubCrewAdapter(runtime.client);
    const started = await adapter.startDiagnosis!(tenantId, {
      template_lens: "auto",
    });
    expect(started.kind).toBe("accepted");
    if (started.kind === "accepted") {
      expect(started.response.diagnosis_job.job_id).toBe("cjob_async_01");
      expect(started.response.diagnosis_job.helper_count).toBe(6);
      expect(started.response.diagnosis_job.evidence_count).toBe(14);
    }

    const cancelled = await adapter.cancelDiagnosis!(tenantId, {
      job_id: "cjob_async_01",
    });
    expect(cancelled.cancelled).toBe(true);
    expect(cancelled.diagnosis_job?.status).toBe("cancelled");

    expect(bodies).toEqual([
      { async: true, template_lens: "auto" },
      { job_id: "cjob_async_01" },
    ]);
  });

  it("falls back transparently when older TeamHub rejects async or lacks cancel endpoint", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    const diagnoseBodies: Record<string, unknown>[] = [];

    runtime.server.on("POST", "/v0/tenants/{tenantId}/crew/diagnose", (req) => {
      const body = (req.body ?? {}) as Record<string, unknown>;
      diagnoseBodies.push(body);
      if ("async" in body) {
        return teamHubErrorResponse(
          400,
          "INVALID_REQUEST",
          'json: unknown field "async"',
        );
      }
      return {
        crew_state_version: 3,
        model_used: "local-pi",
        suggestion: {
          base_crew_version: 3,
          bottlenecks: [],
          created_at: "2026-12-15T01:00:00Z",
          evidence_items: [],
          expires_at: "2099-01-01T00:00:00Z",
          facts: [],
          headline: "Fallback sync suggestion",
          id: "csug_sync_fallback",
          matter_key: "scenario:fallback",
          operations: [],
          origin: "manual",
          out_of_scope_followups: [],
          recommended_template: "expert_panel",
          stale: false,
          status: "proposed",
          summary: "Summary",
          template_lens: "expert_panel",
          unchanged_guarantees: [{ code: "history_preserved" }],
          verdict: "propose",
        },
      };
    });

    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/crew/diagnose/cancel",
      () => teamHubErrorResponse(404, "NOT_FOUND", "route not found"),
    );

    const adapter = createTeamHubCrewAdapter(runtime.client);
    const started = await adapter.startDiagnosis!(tenantId, {
      template_lens: "expert_panel",
    });
    expect(started.kind).toBe("completed");
    if (started.kind === "completed") {
      expect(started.response.suggestion.id).toBe("csug_sync_fallback");
    }
    expect(diagnoseBodies).toEqual([
      { async: true, template_lens: "expert_panel" },
      { template_lens: "expert_panel" },
    ]);

    const cancelled = await adapter.cancelDiagnosis!(tenantId, {
      job_id: "cjob_missing",
    });
    expect(cancelled).toEqual({ cancelled: false });
  });
});
