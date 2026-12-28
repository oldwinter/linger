import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { StrictMode } from "react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import type {
  TeamHubRunStatus,
  TeamHubRuntimePresentationEventRecord,
} from "@/features/teamhub/teamhub-types";
import { setLanguage } from "@/i18n/language";

import { McpMissingDiagnosisBar } from "./mcp-missing-diagnosis-bar";
import {
  resolveSafeMcpSettingsRoute,
  selectActiveRoomMcpDiagnosis,
  type ActiveRoomMcpDiagnosis,
} from "./mcp-diagnosis-state";

function makeRunStatus(
  overrides: Partial<TeamHubRunStatus> = {},
): TeamHubRunStatus {
  return {
    agent: { display_name: "Nova", id: "actor_nova", kind: "agent" },
    created_at: "2026-12-26T10:00:00Z",
    id: "run_status_1",
    replied: false,
    revision: 1,
    room_id: "room_1",
    run_id: "run_1",
    status: "active",
    updated_at: "2026-12-26T10:00:00Z",
    ...overrides,
  };
}

describe("selectActiveRoomMcpDiagnosis", () => {
  it("returns null when all bound MCP servers are healthy or none are configured", () => {
    expect(
      selectActiveRoomMcpDiagnosis({
        runStatuses: [makeRunStatus()],
        runtimePresentationEventsByRunStatusId: {
          run_status_1: [
            {
              event_ordinal: "1",
              segment_id: "seg_00000001",
              event: { type: "status.changed", status: "working" },
            },
          ],
        },
      }),
    ).toBeNull();
  });

  it("extracts active degraded MCP diagnosis and clears stale diagnosis on healthy recovery", () => {
    const degradedEvents: TeamHubRuntimePresentationEventRecord[] = [
      {
        event_ordinal: "1",
        segment_id: "seg_00000001",
        event: {
          type: "status.changed",
          status: "working",
          mcp_diagnosis: {
            status: "degraded",
            retryable: true,
            settings_route: "/settings/services#mcp",
            servers: [
              {
                server_id: "github",
                display_name: "GitHub",
                reason: "credentials_missing",
                detail: "Missing OAuth credentials",
                retryable: true,
              },
              {
                server_id: "linear",
                display_name: "Linear",
                reason: "timeout",
                retryable: true,
              },
            ],
          },
        },
      },
    ];

    const degraded = selectActiveRoomMcpDiagnosis({
      runStatuses: [makeRunStatus()],
      runtimePresentationEventsByRunStatusId: {
        run_status_1: degradedEvents,
      },
    });
    expect(degraded).not.toBeNull();
    expect(degraded?.servers).toHaveLength(2);
    expect(degraded?.retryable).toBe(true);
    expect(degraded?.retryRunId).toBe("run_1");

    // Recovery event on same run clears diagnosis.
    const clearedSameRun = selectActiveRoomMcpDiagnosis({
      runStatuses: [makeRunStatus()],
      runtimePresentationEventsByRunStatusId: {
        run_status_1: [
          ...degradedEvents,
          {
            event_ordinal: "2",
            segment_id: "seg_00000001",
            event: {
              type: "status.changed",
              status: "working",
              mcp_diagnosis: { status: "healthy", retryable: false },
            },
          },
        ],
      },
    });
    expect(clearedSameRun).toBeNull();

    // Subsequent completed healthy turn also clears stale diagnosis automatically.
    const clearedNextRun = selectActiveRoomMcpDiagnosis({
      runStatuses: [
        makeRunStatus({
          id: "run_status_1",
          run_id: "run_1",
          status: "aborted",
          updated_at: "2026-12-26T10:00:00Z",
        }),
        makeRunStatus({
          id: "run_status_2",
          run_id: "run_2",
          status: "completed",
          updated_at: "2026-12-26T10:01:00Z",
        }),
      ],
      runtimePresentationEventsByRunStatusId: {
        run_status_1: degradedEvents,
        run_status_2: [
          {
            event_ordinal: "1",
            segment_id: "seg_00000002",
            event: {
              type: "status.changed",
              status: "stopped",
              outcome: "completed",
            },
          },
        ],
      },
    });
    expect(clearedNextRun).toBeNull();
  });

  it("restricts settings routes to safe tenant paths", () => {
    expect(resolveSafeMcpSettingsRoute("t1", "/settings/services#mcp")).toBe(
      "/t/t1/settings/services#mcp",
    );
    expect(resolveSafeMcpSettingsRoute("t1", "https://evil.example/x")).toBe(
      "/t/t1/settings/services#mcp",
    );
    expect(resolveSafeMcpSettingsRoute("t1", "/settings/../admin")).toBe(
      "/t/t1/settings/services#mcp",
    );
  });
});

describe("McpMissingDiagnosisBar", () => {
  afterEach(async () => {
    cleanup();
    await setLanguage("en");
  });

  const sampleDiagnosis: ActiveRoomMcpDiagnosis = {
    agentActorId: "actor_nova",
    retryRunId: "run_1",
    retryRunStatusId: "run_status_1",
    retryable: true,
    settingsRoute: "/settings/services#mcp",
    signature: "run_status_1|1|github:credentials_missing|linear:timeout",
    servers: [
      {
        server_id: "github",
        display_name: "GitHub",
        reason: "credentials_missing",
        detail: "API credential is not configured",
        retryable: true,
      },
      {
        server_id: "linear",
        display_name: "Linear",
        reason: "timeout",
        detail: "Handshake exceeded 30s deadline",
        retryable: true,
      },
    ],
  };

  it("renders 0 DOM nodes when diagnosis is null", () => {
    const { container } = render(
      <MemoryRouter>
        <McpMissingDiagnosisBar diagnosis={null} tenantId="tenant_acme" />
      </MemoryRouter>,
    );
    expect(container.innerHTML).toBe("");
  });

  it("renders localized zh-CN summary, Retry, Check Settings, details, and dismiss", async () => {
    await setLanguage("zh-CN");
    const onRetry = vi.fn();
    render(
      <MemoryRouter>
        <McpMissingDiagnosisBar
          diagnosis={sampleDiagnosis}
          onRetry={onRetry}
          tenantId="tenant_acme"
        />
      </MemoryRouter>,
    );

    const bar = screen.getByTestId("mcp-missing-diagnosis-bar");
    expect(bar.textContent).toContain(
      "\u6709 2 \u9879\u6269\u5c55\u5de5\u5177\u6682\u4e0d\u53ef\u7528\uff08GitHub\uff1a\u7f3a\u5c11\u51ed\u636e\uff1bLinear\uff1a\u8fde\u63a5\u8d85\u65f6\uff09",
    );
    const settingsLink = screen.getByTestId("mcp-diagnosis-settings-link");
    expect(settingsLink.getAttribute("href")).toBe(
      "/t/tenant_acme/settings/services#mcp",
    );

    fireEvent.click(screen.getByTestId("mcp-diagnosis-retry"));
    expect(onRetry).toHaveBeenCalledTimes(1);

    fireEvent.click(
      screen.getByRole("button", { name: "\u67e5\u770b\u8be6\u60c5" }),
    );
    expect(screen.getByTestId("mcp-diagnosis-details").textContent).toContain(
      "API credential is not configured",
    );

    fireEvent.click(screen.getByTestId("mcp-diagnosis-dismiss"));
    expect(screen.queryByTestId("mcp-missing-diagnosis-bar")).toBeNull();
  });

  it("renders human-friendly English copy when language is en", async () => {
    await setLanguage("en");
    render(
      <MemoryRouter>
        <McpMissingDiagnosisBar
          diagnosis={sampleDiagnosis}
          onRetry={vi.fn()}
          tenantId="tenant_acme"
        />
      </MemoryRouter>,
    );

    expect(
      screen.getByTestId("mcp-missing-diagnosis-bar").textContent,
    ).toContain(
      "2 extension tools are unavailable (GitHub: credentials missing; Linear: connection timed out)",
    );
    expect(screen.getByTestId("mcp-diagnosis-retry").textContent).toContain(
      "Retry",
    );
    expect(
      screen.getByTestId("mcp-diagnosis-settings-link").textContent,
    ).toContain("Check settings");
  });

  it("deduplicates rapid double-clicks synchronously in StrictMode and unlocks after settlement", async () => {
    let resolveFirst!: () => void;
    let callCount = 0;
    const onRetry = vi.fn(() => {
      callCount += 1;
      if (callCount === 1) {
        return new Promise<void>((resolve) => {
          resolveFirst = resolve;
        });
      }
      return Promise.resolve();
    });

    render(
      <StrictMode>
        <MemoryRouter>
          <McpMissingDiagnosisBar
            diagnosis={sampleDiagnosis}
            onRetry={onRetry}
            tenantId="tenant_acme"
          />
        </MemoryRouter>
      </StrictMode>,
    );

    const retryButton = screen.getByTestId("mcp-diagnosis-retry");
    fireEvent.click(retryButton);
    fireEvent.click(retryButton);
    fireEvent.click(retryButton);
    expect(onRetry).toHaveBeenCalledTimes(1);

    resolveFirst();
    await waitFor(() => {
      expect(screen.getByTestId("mcp-diagnosis-retry")).not.toBeDisabled();
    });

    fireEvent.click(screen.getByTestId("mcp-diagnosis-retry"));
    await waitFor(() => {
      expect(onRetry).toHaveBeenCalledTimes(2);
    });
  });

  it("catches retry failures with zero unhandled rejections and renders visible alert feedback in StrictMode", async () => {
    const unhandledRejections: unknown[] = [];
    const onUnhandledRejection = (reason: unknown) => {
      unhandledRejections.push(reason);
    };
    process.on("unhandledRejection", onUnhandledRejection);

    try {
      const onRetry = vi
        .fn<() => Promise<void>>()
        .mockRejectedValueOnce(new Error("The server ran into a problem."))
        .mockRejectedValueOnce("non-error-failure")
        .mockResolvedValueOnce(undefined);

      const { rerender } = render(
        <StrictMode>
          <MemoryRouter>
            <McpMissingDiagnosisBar
              diagnosis={sampleDiagnosis}
              onRetry={onRetry}
              tenantId="tenant_acme"
            />
          </MemoryRouter>
        </StrictMode>,
      );

      fireEvent.click(screen.getByTestId("mcp-diagnosis-retry"));
      const alert = await screen.findByTestId("mcp-diagnosis-retry-error");
      expect(alert).toHaveAttribute("role", "alert");
      expect(alert.textContent).toBe("The server ran into a problem.");
      expect(screen.getByTestId("mcp-diagnosis-retry")).not.toBeDisabled();

      // Non-Error rejection falls back to localized retry failure copy.
      fireEvent.click(screen.getByTestId("mcp-diagnosis-retry"));
      await waitFor(() => {
        expect(
          screen.getByTestId("mcp-diagnosis-retry-error").textContent,
        ).toBe("Resend failed. Try again.");
      });

      // Next successful retry clears the error alert cleanly.
      fireEvent.click(screen.getByTestId("mcp-diagnosis-retry"));
      await waitFor(() => {
        expect(screen.queryByTestId("mcp-diagnosis-retry-error")).toBeNull();
      });

      // Changing diagnosis signature also clears stale retry errors.
      onRetry.mockRejectedValueOnce(new Error("Temporary outage"));
      fireEvent.click(screen.getByTestId("mcp-diagnosis-retry"));
      expect(
        await screen.findByTestId("mcp-diagnosis-retry-error"),
      ).toHaveTextContent("Temporary outage");

      rerender(
        <StrictMode>
          <MemoryRouter>
            <McpMissingDiagnosisBar
              diagnosis={{
                ...sampleDiagnosis,
                signature: "run_status_2|1|github:timeout",
              }}
              onRetry={onRetry}
              tenantId="tenant_acme"
            />
          </MemoryRouter>
        </StrictMode>,
      );
      expect(screen.queryByTestId("mcp-diagnosis-retry-error")).toBeNull();
      expect(unhandledRejections).toHaveLength(0);
    } finally {
      process.off("unhandledRejection", onUnhandledRejection);
    }
  });
});
