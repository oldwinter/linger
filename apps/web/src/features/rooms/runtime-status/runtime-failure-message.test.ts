import { afterEach, describe, expect, it } from "vitest";

import { resetLanguageForTest, setLanguage, translate } from "@/i18n/language";
import zhCN from "@/i18n/locales/zh-CN.json";

import {
  formatQuotaResetRemaining,
  formatRuntimeFailureDiagnostics,
  runtimeExecutableOverrideEnvVar,
  runtimeExecutableOverrideHint,
  runtimeFailureDiagnostic,
  runtimeFailureMessage,
  runtimeFailureReason,
  runtimeRunTriggerLabel,
} from "./runtime-failure-message";
import { runtimeStatusMessages as m } from "./runtime-status.messages";

afterEach(() => {
  resetLanguageForTest();
});

describe("Runtime failure messages", () => {
  it.each(["claude", "codex"] as const)(
    "describes the classified outcome for %s without infrastructure details",
    (runtime_type) => {
      const message = runtimeFailureMessage(translate, {
        code: "execution_outcome_unknown",
        runtime_type,
      });
      expect(message).toBe(translate(m.failureExecutionOutcomeUnknown));
      expect(message).not.toMatch(
        /Pod|container|Kubernetes|token|network error/i,
      );
    },
  );

  it.each([
    ["airgap_cloud_model_blocked", m.failureAirgapCloudModelBlocked],
    ["byok_authentication_failed", m.failureByokAuthenticationFailed],
    ["model_unavailable", m.failureModelUnavailable],
    ["model_not_offered", m.failureModelNotOffered],
    ["local_model_unavailable", m.failureLocalModelUnavailable],
    ["model_gateway_unavailable", m.failureModelGatewayUnavailable],
    ["reply_undelivered", m.failureReplyUndelivered],
    ["reply_not_sent", m.failureReplyNotSent],
    ["context_too_long", m.failureContextTooLong],
    ["model_service_error", m.failureModelServiceError],
    ["timeout", m.failureTimeout],
    ["waiting_background_timeout", m.failureWaitingBackgroundTimeout],
    ["response_too_large", m.failureResponseTooLarge],
    ["cleanup_unconfirmed", m.failureCleanupUnconfirmed],
    ["unclassified", m.failureUnclassified],
  ] as const)("gives %s its own cause", (code, message) => {
    expect(
      runtimeFailureMessage(translate, { code, runtime_type: "codex" }),
    ).toBe(translate(message));
  });

  it("leaves the Runtime and its version out of the cause", () => {
    const message = runtimeFailureMessage(translate, {
      code: "model_unavailable",
      runtime_type: "codex",
      runtime_version: "0.153.4",
    });
    expect(message).not.toContain("Codex");
    expect(message).not.toContain("0.153.4");
  });

  it("names a failure the Agent Service observed without a Runtime", () => {
    expect(runtimeFailureMessage(translate, { code: "interrupted" })).toBe(
      translate(m.failureInterrupted),
    );
    expect(
      runtimeFailureMessage(translate, { code: "computer_unavailable" }),
    ).toBe(translate(m.failureComputerUnavailable));
  });

  it("gives every classified code a distinct cause", () => {
    const codes = [
      "protocol_incompatible",
      "authentication_required",
      "byok_authentication_failed",
      "network_error",
      "rate_limited",
      "execution_failed",
    ] as const;
    const texts = codes.map((code) =>
      runtimeFailureMessage(translate, { code, runtime_type: "codex" }),
    );
    expect(new Set(texts).size).toBe(codes.length);
  });

  it("distinguishes BYOK API key rejection from interactive app sign-in expiration", async () => {
    const byokFailure = {
      code: "byok_authentication_failed" as const,
      runtime_type: "pi" as const,
      runtime_version: "1.5.2",
      detail:
        '401: {"type":"authentication_error","message":"missing or wrong API key"}',
    };
    const oauthFailure = {
      code: "authentication_required" as const,
      runtime_type: "codex" as const,
      runtime_version: "0.170.0",
    };

    const byokMessage = runtimeFailureMessage(translate, byokFailure);
    expect(byokMessage).toBe(translate(m.failureByokAuthenticationFailed));
    expect(byokMessage).not.toBe(translate(m.failureAuthenticationRequired));
    expect(runtimeFailureReason(translate, byokFailure)).toBe(byokMessage);
    expect(runtimeFailureDiagnostic(byokFailure)).toBe(
      "pi 1.5.2 \u00b7 byok_authentication_failed",
    );

    const oauthMessage = runtimeFailureMessage(translate, oauthFailure);
    expect(oauthMessage).toBe(translate(m.failureAuthenticationRequired));
    expect(runtimeFailureReason(translate, oauthFailure)).toBe(oauthMessage);

    await setLanguage("zh-CN");
    expect(runtimeFailureMessage(translate, byokFailure)).toBe(
      zhCN.runtimeStatus.failureByokAuthenticationFailed,
    );
    expect(runtimeFailureMessage(translate, oauthFailure)).toBe(
      zhCN.runtimeStatus.failureAuthenticationRequired,
    );
  });

  it("splits model_not_offered between missing model and unsupported thinking effort", async () => {
    const modelMissing = {
      code: "model_not_offered" as const,
      runtime_type: "pi" as const,
      detail: "Local Computer model is unavailable",
    };
    const effortUnsupported = {
      code: "model_not_offered" as const,
      runtime_type: "pi" as const,
      detail: 'Selected reasoning effort "xhigh" is not supported',
    };
    const thinkingUnsupported = {
      code: "model_not_offered" as const,
      runtime_type: "pi" as const,
      detail: "Unsupported thinking level for selected model",
    };

    expect(runtimeFailureMessage(translate, modelMissing)).toBe(
      translate(m.failureModelNotOffered),
    );
    expect(runtimeFailureMessage(translate, effortUnsupported)).toBe(
      translate(m.failureReasoningEffortNotOffered),
    );
    expect(runtimeFailureMessage(translate, thinkingUnsupported)).toBe(
      translate(m.failureReasoningEffortNotOffered),
    );
    expect(runtimeFailureReason(translate, effortUnsupported)).toBe(
      translate(m.failureReasoningEffortNotOffered),
    );
    expect(runtimeFailureMessage(translate, modelMissing)).not.toBe(
      runtimeFailureMessage(translate, effortUnsupported),
    );

    await setLanguage("zh-CN");
    expect(runtimeFailureMessage(translate, modelMissing)).toBe(
      zhCN.runtimeStatus.failureModelNotOffered,
    );
    expect(runtimeFailureMessage(translate, effortUnsupported)).toBe(
      zhCN.runtimeStatus.failureReasoningEffortNotOffered,
    );
  });

  it("does not render raw version data and falls back for unknown causes", () => {
    expect(
      runtimeFailureMessage(translate, {
        code: "execution_failed",
        runtime_type: "codex",
        runtime_version: "/private/token",
      }),
    ).not.toContain("private");
    expect(runtimeFailureMessage(translate)).toBe(translate(m.runFailed));
  });
});

describe("runtimeFailureDiagnostic", () => {
  it.each([
    [
      {
        code: "execution_failed",
        runtime_type: "codex",
        runtime_version: "0.170.0",
      },
      "codex 0.170.0 \u00b7 execution_failed",
    ],
    [{ code: "timeout", runtime_type: "claude" }, "claude \u00b7 timeout"],
    [{ code: "reply_not_sent" }, "reply_not_sent"],
  ] as const)("names %j as %s", (failure, expected) => {
    expect(runtimeFailureDiagnostic(failure)).toBe(expected);
  });

  it("names nothing without a failure", () => {
    expect(runtimeFailureDiagnostic()).toBeUndefined();
  });
});

describe("runtimeFailureReason", () => {
  const rejected =
    "400 Model grok-4.20-0309-reasoning does not support parameter reasoningEffort.";

  it.each(["execution_failed", "unclassified"] as const)(
    "keeps the Runtime's raw error out of %s's reason",
    (code) => {
      const reason = runtimeFailureReason(translate, {
        code,
        runtime_type: "pi",
        detail: rejected,
      });
      expect(reason).toBe(
        translate(
          code === "execution_failed"
            ? m.failureExecutionFailed
            : m.failureUnclassified,
        ),
      );
      expect(reason).not.toContain("reasoningEffort");
    },
  );

  it("names a specific cause and nothing without a failure", () => {
    expect(
      runtimeFailureReason(translate, {
        code: "rate_limited",
        detail: "429 Too Many Requests",
      }),
    ).toBe(translate(m.failureRateLimited));
    expect(runtimeFailureReason(translate)).toBeUndefined();
  });
});

describe("runtimeRunTriggerLabel & formatRuntimeFailureDiagnostics", () => {
  it("labels every visibility kind in English and zh-CN", async () => {
    expect(runtimeRunTriggerLabel(translate, "background_proactive")).toBe(
      translate(m.failureTriggerProactive),
    );
    expect(runtimeRunTriggerLabel(translate, "background_routine")).toBe(
      translate(m.failureTriggerRoutine),
    );
    expect(
      runtimeRunTriggerLabel(translate, "background_callback", "Review PR"),
    ).toBe("Background task: Review PR");
    expect(runtimeRunTriggerLabel(translate, "background_check")).toBe(
      translate(m.failureTriggerCheck),
    );
    expect(runtimeRunTriggerLabel(translate, "foreground")).toBe(
      translate(m.failureTriggerChat),
    );
    expect(runtimeRunTriggerLabel(translate, undefined)).toBeUndefined();

    await setLanguage("zh-CN");
    expect(runtimeRunTriggerLabel(translate, "background_routine")).toBe(
      zhCN.runtimeStatus.failureTriggerRoutine,
    );
  });

  it("formats a complete copyable diagnostic report while omitting absent fields", () => {
    const full = formatRuntimeFailureDiagnostics({
      agentDisplayName: "Linger Evolver",
      attemptCount: 3,
      failedAt: "2026-12-09T11:20:00Z",
      failure: {
        code: "rate_limited",
        detail: "HTTP 429 subscription quota exceeded",
        profile_id: "sub_work",
        quota_resets_at: "2026-12-09T11:43:00Z",
        runtime_type: "codex",
        runtime_version: "0.170.0",
      },
      latestActivity: "Running CI verification",
      reason: "Hit the model's rate limit or quota.",
      roomId: "room-evolver",
      roomName: "Linger Evolver",
      runId: "run-999",
      statusRoomId: "thread-42",
      statusRoomName: "PR #731 review",
      visibilityKind: "background_proactive",
      visibilityTitle: "Nightly audit",
    });

    expect(full).toContain("Room: Linger Evolver (room-evolver)");
    expect(full).toContain("Thread: PR #731 review (thread-42)");
    expect(full).toContain("Agent: Linger Evolver");
    expect(full).toContain("Run ID: run-999");
    expect(full).toContain("Failed at: 2026-12-09T11:20:00Z");
    expect(full).toContain("Attempts: 3");
    expect(full).toContain("Trigger: background_proactive (Nightly audit)");
    expect(full).toContain("Diagnostic: codex 0.170.0 · rate_limited");
    expect(full).toContain("Detail: HTTP 429 subscription quota exceeded");
    expect(full).toContain("Quota resets at: 2026-12-09T11:43:00Z");
    expect(full).toContain("Profile ID: sub_work");
    expect(full).toContain("Last step: Running CI verification");

    const minimal = formatRuntimeFailureDiagnostics({
      runId: "run-min",
    });
    expect(minimal).toBe("Run ID: run-min");
  });

  it("includes account email and executable override source in copyable diagnostics", () => {
    const report = formatRuntimeFailureDiagnostics({
      agentDisplayName: "Mission Control",
      failedAt: "2026-12-15T04:09:15Z",
      failure: {
        account_email: "oldwinter9@gmail.com",
        code: "rate_limited",
        detail: "Antigravity quota resets at 2026-12-20T01:10:23Z",
        executable_override: "~/.lingerx/tools/agy-locked",
        executable_override_source: "env",
        quota_resets_at: "2026-12-20T01:10:23Z",
        runtime_type: "antigravity",
        runtime_version: "1.5.16",
      },
      runId: "run-agy-429",
    });

    expect(report).toContain("Account: oldwinter9@gmail.com");
    expect(report).toContain("Quota resets at: 2026-12-20T01:10:23Z");
    expect(report).toContain(
      "Executable override: ~/.lingerx/tools/agy-locked (env: LINGER_ANTIGRAVITY_PATH)",
    );
  });

  it("formats friendly quota reset remaining durations and override hints in en-US and zh-CN", async () => {
    const now = Date.parse("2026-12-15T04:09:15Z");
    expect(
      formatQuotaResetRemaining("2026-12-20T01:10:23Z", translate, now),
    ).toBe("4d 21h");
    expect(
      formatQuotaResetRemaining("2026-12-15T06:24:15Z", translate, now),
    ).toBe("2h 15m");
    expect(
      formatQuotaResetRemaining("2026-12-15T04:27:15Z", translate, now),
    ).toBe("18m");
    expect(
      formatQuotaResetRemaining("2026-12-15T04:09:45Z", translate, now),
    ).toBe("< 1m");
    expect(
      formatQuotaResetRemaining("2026-12-15T04:00:00Z", translate, now),
    ).toBeUndefined();

    expect(runtimeExecutableOverrideEnvVar("antigravity")).toBe(
      "LINGER_ANTIGRAVITY_PATH",
    );
    expect(
      runtimeExecutableOverrideHint(translate, {
        executable_override: "~/.lingerx/tools/agy-locked",
        executable_override_source: "env",
        runtime_type: "antigravity",
      }),
    ).toContain("LINGER_ANTIGRAVITY_PATH");
    expect(
      runtimeExecutableOverrideHint(translate, {
        executable_override: "~/.lingerx/tools/agy-locked",
        executable_override_source: "config",
        runtime_type: "antigravity",
      }),
    ).toContain("LingerX runtime config");

    await setLanguage("zh-CN");
    expect(
      formatQuotaResetRemaining("2026-12-20T01:10:23Z", translate, now),
    ).toBe("4 \u5929 21 \u5c0f\u65f6");
    expect(
      formatQuotaResetRemaining("2026-12-15T04:09:45Z", translate, now),
    ).toBe(zhCN.runtimeStatus.failureQuotaResetLessThanMinute);
    expect(
      runtimeExecutableOverrideHint(translate, {
        executable_override: "~/.lingerx/tools/agy-locked",
        executable_override_source: "env",
        runtime_type: "antigravity",
      }),
    ).toContain("LINGER_ANTIGRAVITY_PATH");
  });

  it("handles non-string failure detail, code, and timestamps without throwing (#3813 P1-4)", () => {
    const badObject = { toString: null } as unknown as string;
    expect(
      runtimeFailureMessage(translate, {
        code: "model_not_offered",
        detail: { bad: 1 } as unknown as string,
      }),
    ).toBe(translate(m.failureModelNotOffered));
    expect(
      runtimeFailureReason(translate, {
        code: badObject as unknown as "unclassified",
        detail: badObject,
      }),
    ).toBeUndefined();
    expect(
      runtimeFailureDiagnostic({
        code: badObject as unknown as "unclassified",
        runtime_type: badObject as unknown as "codex",
        runtime_version: badObject,
      }),
    ).toBeUndefined();
    expect(formatQuotaResetRemaining(badObject, translate)).toBeUndefined();
    expect(
      runtimeExecutableOverrideHint(translate, {
        executable_override: badObject,
        executable_override_source: "env",
        runtime_type: badObject as unknown as "codex",
      }),
    ).toBeUndefined();
    expect(
      formatRuntimeFailureDiagnostics({
        failure: {
          account_email: badObject,
          code: "model_not_offered",
          detail: { bad: 1 } as unknown as string,
          executable_override: badObject,
          profile_id: badObject,
          quota_resets_at: badObject,
        },
        latestActivity: badObject,
        runId: "run-bad",
        stopReason: badObject,
      }),
    ).toBe("Run ID: run-bad\nDiagnostic: model_not_offered");
  });
});
