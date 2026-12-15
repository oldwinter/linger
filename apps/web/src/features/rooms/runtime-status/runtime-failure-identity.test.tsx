import { act, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { TeamHubRuntimePresentationEventRecord } from "@/features/teamhub/teamhub-types";
import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import zhCN from "@/i18n/locales/zh-CN.json";

import { RuntimeFailureDiagnosticsDetails } from "./failure-diagnostics-card";
import { RuntimeActivityPath } from "./runtime-activity-path-view";

function presentationEventRecord(
  eventOrdinal: string,
  event: TeamHubRuntimePresentationEventRecord["event"],
): TeamHubRuntimePresentationEventRecord {
  return {
    event,
    event_ordinal: eventOrdinal,
    segment_id: "segment-1",
  };
}

describe("Runtime activity failure identity rendering", () => {
  afterEach(resetLanguageForTest);

  it("renders rate-limit account email, reset time with remaining duration, and custom CLI override in OutcomeRow in en-US and zh-CN", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-15T04:09:15Z"));
    try {
      const failure = {
        account_email: "oldwinter9@gmail.com",
        code: "rate_limited" as const,
        detail: "Antigravity quota resets at 2026-12-20T01:10:23Z",
        executable_override: "~/.lingerx/tools/agy-locked",
        executable_override_source: "env" as const,
        quota_resets_at: "2026-12-20T01:10:23Z",
        runtime_type: "antigravity" as const,
        runtime_version: "1.5.16",
      };
      const records = [
        presentationEventRecord("1", {
          failure,
          outcome: "failed",
          status: "stopped",
          type: "status.changed",
        }),
      ];
      const runMetadata = {
        failedAt: "2026-12-15T04:09:15Z",
        failure,
        runId: "run-agy-quota-1",
      };

      const { container, rerender } = render(
        <RuntimeActivityPath
          embedded
          records={records}
          runMetadata={runMetadata}
        />,
      );

      expect(
        container.querySelector("[data-runtime-failure-account]"),
      ).toHaveTextContent("oldwinter9@gmail.com");
      expect(
        container.querySelector("[data-runtime-failure-quota-reset]"),
      ).toHaveTextContent("4d 21h");
      const overrideEl = container.querySelector(
        "[data-runtime-failure-executable-override]",
      );
      expect(overrideEl).toHaveTextContent("~/.lingerx/tools/agy-locked");
      expect(overrideEl).toHaveTextContent("LINGER_ANTIGRAVITY_PATH");

      await setLanguage("zh-CN");
      rerender(
        <RuntimeActivityPath
          embedded
          records={records}
          runMetadata={runMetadata}
        />,
      );

      expect(container).toHaveTextContent(
        zhCN.runtimeStatus.failureRateLimitAccountLabel,
      );
      expect(container).toHaveTextContent("oldwinter9@gmail.com");
      expect(container).toHaveTextContent("4 \u5929 21 \u5c0f\u65f6");
      expect(container).toHaveTextContent("~/.lingerx/tools/agy-locked");
      expect(container).toHaveTextContent("LINGER_ANTIGRAVITY_PATH");
    } finally {
      vi.useRealTimers();
    }
  });

  it("ticks and clears quota reset countdown cleanly across expiry in both failure details card and OutcomeRow with zero timer leaks", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-15T04:09:00Z"));
    try {
      const failure = {
        account_email: "oldwinter9@gmail.com",
        code: "rate_limited" as const,
        quota_resets_at: "2026-12-15T04:11:30Z",
        runtime_type: "antigravity" as const,
      };
      const records = [
        presentationEventRecord("1", {
          failure,
          outcome: "failed",
          status: "stopped",
          type: "status.changed",
        }),
      ];

      const cardView = render(
        <RuntimeFailureDiagnosticsDetails failure={failure} />,
      );
      const pathView = render(
        <RuntimeActivityPath
          embedded
          records={records}
          runMetadata={{ failure, runId: "run-countdown-1" }}
        />,
      );

      // Initially 2m 30s remaining -> rounds to 3m.
      expect(
        cardView.container.querySelector("[data-runtime-failure-quota-reset]"),
      ).toHaveTextContent("(in 3m)");
      expect(
        pathView.container.querySelector("[data-runtime-failure-quota-reset]"),
      ).toHaveTextContent("(in 3m)");

      // First tick at +30s (04:09:30Z) -> 2m left.
      act(() => {
        vi.advanceTimersByTime(30_000);
      });
      expect(
        cardView.container.querySelector("[data-runtime-failure-quota-reset]"),
      ).toHaveTextContent("(in 2m)");
      expect(
        pathView.container.querySelector("[data-runtime-failure-quota-reset]"),
      ).toHaveTextContent("(in 2m)");

      // Next tick at +60s (04:10:30Z) -> 1m left.
      act(() => {
        vi.advanceTimersByTime(60_000);
      });
      expect(
        cardView.container.querySelector("[data-runtime-failure-quota-reset]"),
      ).toHaveTextContent("(in 1m)");
      expect(
        pathView.container.querySelector("[data-runtime-failure-quota-reset]"),
      ).toHaveTextContent("(in 1m)");

      // Final tick at +60s (04:11:30Z) -> deadline passed, countdown cleared and no timers remain.
      act(() => {
        vi.advanceTimersByTime(60_000);
      });
      expect(
        cardView.container.querySelector("[data-runtime-failure-quota-reset]"),
      ).not.toHaveTextContent("(in ");
      expect(
        pathView.container.querySelector("[data-runtime-failure-quota-reset]"),
      ).not.toHaveTextContent("(in ");
      expect(vi.getTimerCount()).toBe(0);

      cardView.unmount();
      pathView.unmount();

      // Past or missing quota_resets_at schedules zero timers.
      const noTimerView = render(
        <RuntimeFailureDiagnosticsDetails
          failure={{
            code: "rate_limited",
            quota_resets_at: "2026-12-15T04:00:00Z",
            runtime_type: "antigravity",
          }}
        />,
      );
      expect(vi.getTimerCount()).toBe(0);
      noTimerView.unmount();

      // Unmounting while a future timer is pending cleans it up cleanly.
      const futureView = render(
        <RuntimeFailureDiagnosticsDetails
          failure={{
            code: "rate_limited",
            quota_resets_at: "2026-12-15T05:00:00Z",
            runtime_type: "antigravity",
          }}
        />,
      );
      expect(vi.getTimerCount()).toBe(1);
      futureView.unmount();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});
