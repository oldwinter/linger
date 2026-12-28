import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import type {
  TeamHubRunStatus,
  TeamHubRuntimePresentationEventRecord,
} from "@/features/teamhub/teamhub-types";
import { setLanguage } from "@/i18n/language";

import {
  McpMissingDiagnosisBar,
  McpMissingDiagnosisHost,
} from "./mcp-missing-diagnosis-bar";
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

  it("restricts settings routes to safe tenant paths and preserves source computerId on /settings/mcp", () => {
    expect(resolveSafeMcpSettingsRoute("t1", "/settings/services#mcp")).toBe(
      "/t/t1/settings/services#mcp",
    );
    expect(resolveSafeMcpSettingsRoute("t1", "/settings/mcp", "comp_b")).toBe(
      "/t/t1/settings/mcp?computerId=comp_b",
    );
    expect(
      resolveSafeMcpSettingsRoute("t1", "/settings/mcp#pending", "comp_b"),
    ).toBe("/t/t1/settings/mcp?computerId=comp_b#pending");
    expect(
      resolveSafeMcpSettingsRoute("t1", "https://evil.example/x", "comp_b"),
    ).toBe("/t/t1/settings/services#mcp");
    expect(
      resolveSafeMcpSettingsRoute("t1", "/settings/../admin", "comp_b"),
    ).toBe("/t/t1/settings/services#mcp");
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

  it("renders plain-language tools_changed warning and links to /settings/mcp without Retry when non-retryable", async () => {
    const toolsChangedDiagnosis: ActiveRoomMcpDiagnosis = {
      agentActorId: "actor_nova",
      retryRunId: "run_2",
      retryRunStatusId: "run_status_2",
      retryable: false,
      settingsRoute: "/settings/mcp",
      signature: "run_status_2|1|github:tools_changed",
      servers: [
        {
          server_id: "github",
          display_name: "GitHub",
          reason: "tools_changed",
          detail: "MCP server tools changed and require approval",
          retryable: false,
        },
      ],
    };

    await setLanguage("en");
    const { rerender } = render(
      <MemoryRouter>
        <McpMissingDiagnosisBar
          diagnosis={toolsChangedDiagnosis}
          onRetry={vi.fn()}
          tenantId="tenant_acme"
        />
      </MemoryRouter>,
    );

    const bar = screen.getByTestId("mcp-missing-diagnosis-bar");
    expect(bar.textContent).toContain(
      "GitHub: tools changed — approval required",
    );
    expect(screen.queryByTestId("mcp-diagnosis-retry")).toBeNull();
    expect(
      screen.getByTestId("mcp-diagnosis-settings-link").getAttribute("href"),
    ).toBe("/t/tenant_acme/settings/mcp");

    await setLanguage("zh-CN");
    rerender(
      <MemoryRouter>
        <McpMissingDiagnosisBar
          diagnosis={toolsChangedDiagnosis}
          onRetry={vi.fn()}
          tenantId="tenant_acme"
        />
      </MemoryRouter>,
    );
    expect(
      screen.getByTestId("mcp-missing-diagnosis-bar").textContent,
    ).toContain(
      "GitHub\uff1a\u5de5\u5177\u5df2\u53d8\u66f4\uff0c\u9700\u786e\u8ba4",
    );
  });

  it("routes /settings/mcp diagnosis link to the originating computerId when provided", async () => {
    const toolsChangedDiagnosis: ActiveRoomMcpDiagnosis = {
      agentActorId: "actor_computer_b",
      retryRunId: "run_b",
      retryRunStatusId: "run_status_b",
      retryable: false,
      settingsRoute: "/settings/mcp",
      signature: "run_status_b|1|github:tools_changed",
      servers: [
        {
          server_id: "github",
          display_name: "GitHub",
          reason: "tools_changed",
          detail: "MCP server tools changed and require approval",
          retryable: false,
        },
      ],
    };

    await setLanguage("en");
    render(
      <MemoryRouter>
        <McpMissingDiagnosisBar
          computerId="comp_b"
          diagnosis={toolsChangedDiagnosis}
          tenantId="tenant_acme"
        />
      </MemoryRouter>,
    );
    expect(
      screen.getByTestId("mcp-diagnosis-settings-link").getAttribute("href"),
    ).toBe("/t/tenant_acme/settings/mcp?computerId=comp_b");
  });

  it("binds settings route and computerId atomically to Agent B while keeping Retry on Agent A in mixed two-agent diagnostics", async () => {
    await setLanguage("en");
    const redeliverRoomRun = vi.fn();

    const runStatuses: TeamHubRunStatus[] = [
      makeRunStatus({
        agent: { display_name: "Alpha", id: "actor_a", kind: "agent" },
        id: "run_status_a",
        run_id: "run_a",
        status: "aborted",
        updated_at: "2026-12-26T10:00:00Z",
      }),
      makeRunStatus({
        agent: { display_name: "Beta", id: "actor_b", kind: "agent" },
        id: "run_status_b",
        run_id: "run_b",
        status: "active",
        updated_at: "2026-12-26T10:01:00Z",
      }),
    ];

    const runtimePresentationEventsByRunStatusId: Record<
      string,
      TeamHubRuntimePresentationEventRecord[]
    > = {
      run_status_a: [
        {
          event_ordinal: "1",
          segment_id: "seg_a",
          event: {
            type: "status.changed",
            status: "working",
            mcp_diagnosis: {
              status: "degraded",
              retryable: true,
              settings_route: "/settings/services#mcp",
              servers: [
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
      ],
      run_status_b: [
        {
          event_ordinal: "1",
          segment_id: "seg_b",
          event: {
            type: "status.changed",
            status: "working",
            mcp_diagnosis: {
              status: "degraded",
              retryable: false,
              settings_route: "/settings/mcp",
              servers: [
                {
                  server_id: "github",
                  display_name: "GitHub",
                  reason: "tools_changed",
                  retryable: false,
                },
              ],
            },
          },
        },
      ],
    };

    const selected = selectActiveRoomMcpDiagnosis({
      runStatuses,
      runtimePresentationEventsByRunStatusId,
    });
    expect(selected?.settingsRoute).toBe("/settings/mcp");
    expect(selected?.settingsAgentActorId).toBe("actor_b");
    expect(selected?.retryable).toBe(true);
    expect(selected?.retryRunId).toBe("run_a");

    render(
      <MemoryRouter>
        <McpMissingDiagnosisHost
          agentComputerByActorId={
            new Map([
              ["actor_a", { computer: { computerId: "comp_a" } }],
              ["actor_b", { computer: { computerId: "comp_b" } }],
            ])
          }
          redeliverRoomRun={redeliverRoomRun}
          runStatuses={runStatuses}
          runtimePresentationEventsByRunStatusId={
            runtimePresentationEventsByRunStatusId
          }
          tenantId="tenant_acme"
        />
      </MemoryRouter>,
    );

    expect(
      screen.getByTestId("mcp-diagnosis-settings-link").getAttribute("href"),
    ).toBe("/t/tenant_acme/settings/mcp?computerId=comp_b");

    fireEvent.click(screen.getByTestId("mcp-diagnosis-retry"));
    expect(redeliverRoomRun).toHaveBeenCalledTimes(1);
    expect(redeliverRoomRun).toHaveBeenCalledWith("run_a");
  });
});
