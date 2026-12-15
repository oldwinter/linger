import { render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { TeamHubRuntimePresentationEventRecord } from "@/features/teamhub/teamhub-types";
import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import zhCN from "@/i18n/locales/zh-CN.json";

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
});
