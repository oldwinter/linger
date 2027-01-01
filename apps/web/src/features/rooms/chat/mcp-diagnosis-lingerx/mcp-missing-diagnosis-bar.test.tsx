import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { StrictMode } from "react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  clearTeamHubQueries,
  teamHubIdentityQueryKey,
  teamHubSessionQueryKey,
} from "@/features/rooms/bootstrap-queries";
import {
  collectVoiceElements,
  resetVoiceUiForTest,
  voiceRiskyTarget,
} from "@/features/rooms/chat/voice-mode/voice-ui-bridge";
import { beginTeamHubSignOut } from "@/features/teamhub/teamhub-authentication";
import {
  TeamHubError,
  TeamHubTransportError,
} from "@/features/teamhub/teamhub-error";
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
  getMcpRetryRoomMapSizeForTest,
  getMcpRetryStoreEntryCountForTest,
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

  it("handles malformed, null, and undefined event_ordinal values without throwing BigInt errors", () => {
    const malformedEvents = [
      {
        event_ordinal: "not-a-number",
        segment_id: "seg_1",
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
                reason: "timeout",
                retryable: true,
              },
            ],
          },
        },
      },
      {
        event_ordinal: null,
        segment_id: "seg_1",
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
                reason: "start_failed",
                retryable: true,
              },
            ],
          },
        },
      },
      {
        event_ordinal: undefined,
        segment_id: "seg_1",
        event: { type: "status.changed", status: "working" },
      },
    ] as unknown as TeamHubRuntimePresentationEventRecord[];

    const selected = selectActiveRoomMcpDiagnosis({
      runStatuses: [makeRunStatus()],
      runtimePresentationEventsByRunStatusId: {
        run_status_1: malformedEvents,
      },
    });
    expect(selected).not.toBeNull();
    expect(selected?.servers.map((s) => s.server_id)).toEqual(["linear"]);

    render(
      <StrictMode>
        <MemoryRouter>
          <McpMissingDiagnosisHost
            roomId="room_1"
            runStatuses={[makeRunStatus()]}
            runtimePresentationEventsByRunStatusId={{
              run_status_1: malformedEvents,
            }}
            tenantId="tenant_acme"
          />
        </MemoryRouter>
      </StrictMode>,
    );
    expect(
      screen.getByTestId("mcp-missing-diagnosis-bar").textContent,
    ).toContain("Linear");
    cleanup();
  });
});

describe("McpMissingDiagnosisBar", () => {
  afterEach(async () => {
    cleanup();
    resetVoiceUiForTest();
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

  it("catches retry failures safely (malformed errors & technical TypeErrors) with zero unhandled rejections in StrictMode", async () => {
    const unhandledRejections: unknown[] = [];
    const onUnhandledRejection = (reason: unknown) => {
      unhandledRejections.push(reason);
    };
    process.on("unhandledRejection", onUnhandledRejection);

    try {
      const malformedNullMessageError = Object.assign(new Error(), {
        message: null as unknown as string,
      });
      const onRetry = vi
        .fn<() => Promise<void>>()
        .mockRejectedValueOnce(
          new TeamHubError({
            code: "INTERNAL_ERROR",
            message: "The server ran into a problem.",
            status: 500,
          }),
        )
        .mockRejectedValueOnce(malformedNullMessageError)
        .mockRejectedValueOnce(new TypeError("Failed to fetch"))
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

      // Curated TeamHubError message surfaces cleanly via safe localized error mapping.
      fireEvent.click(screen.getByTestId("mcp-diagnosis-retry"));
      const alert = await screen.findByTestId("mcp-diagnosis-retry-error");
      expect(alert).toHaveAttribute("role", "alert");
      expect(alert.textContent).toBe(
        "Something went wrong on the server. Try again.",
      );
      expect(screen.getByTestId("mcp-diagnosis-retry")).not.toBeDisabled();

      // Malformed Error with message: null does not throw in catch and renders safe fallback.
      fireEvent.click(screen.getByTestId("mcp-diagnosis-retry"));
      await waitFor(() => {
        expect(
          screen.getByTestId("mcp-diagnosis-retry-error").textContent,
        ).toBe("Resend failed. Try again.");
      });

      // Raw technical TypeError does not leak verbatim; renders safe localized fallback.
      fireEvent.click(screen.getByTestId("mcp-diagnosis-retry"));
      await waitFor(() => {
        const text = screen.getByTestId(
          "mcp-diagnosis-retry-error",
        ).textContent;
        expect(text).toBe("Resend failed. Try again.");
        expect(text).not.toContain("Failed to fetch");
      });

      // Next successful retry clears the error alert cleanly.
      fireEvent.click(screen.getByTestId("mcp-diagnosis-retry"));
      await waitFor(() => {
        expect(screen.queryByTestId("mcp-diagnosis-retry-error")).toBeNull();
      });

      // Changing diagnosis signature clears stale retry errors.
      onRetry.mockRejectedValueOnce(
        new TeamHubError({
          code: "UNAVAILABLE",
          message: "Temporary outage",
          status: 503,
        }),
      );
      fireEvent.click(screen.getByTestId("mcp-diagnosis-retry"));
      expect(
        await screen.findByTestId("mcp-diagnosis-retry-error"),
      ).toHaveTextContent(
        "The server is temporarily unavailable. Try again shortly.",
      );

      rerender(
        <StrictMode>
          <MemoryRouter>
            <McpMissingDiagnosisBar
              diagnosis={{
                ...sampleDiagnosis,
                retryRunId: "run_2",
                retryRunStatusId: "run_status_2",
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

  it("isolates retry locks across run switches and never resurfaces stale errors when returning to an earlier diagnosis in StrictMode", async () => {
    let rejectRunA!: (reason?: unknown) => void;
    const onRetryA = vi.fn(
      () =>
        new Promise<void>((_resolve, reject) => {
          rejectRunA = reject;
        }),
    );
    const onRetryB = vi.fn(() => Promise.resolve());

    const diagnosisB: ActiveRoomMcpDiagnosis = {
      ...sampleDiagnosis,
      retryRunId: "run_2",
      retryRunStatusId: "run_status_2",
      signature: "run_status_2|1|linear:timeout",
    };

    const { rerender } = render(
      <StrictMode>
        <MemoryRouter>
          <McpMissingDiagnosisBar
            diagnosis={sampleDiagnosis}
            onRetry={onRetryA}
            tenantId="tenant_acme"
          />
        </MemoryRouter>
      </StrictMode>,
    );

    // Start retry on Run A (stays pending).
    fireEvent.click(screen.getByTestId("mcp-diagnosis-retry"));
    expect(onRetryA).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId("mcp-diagnosis-retry")).toBeDisabled();

    // Switch to Run B while Run A is still pending -> Run B is immediately enabled and clickable.
    rerender(
      <StrictMode>
        <MemoryRouter>
          <McpMissingDiagnosisBar
            diagnosis={diagnosisB}
            onRetry={onRetryB}
            tenantId="tenant_acme"
          />
        </MemoryRouter>
      </StrictMode>,
    );
    const retryB = screen.getByTestId("mcp-diagnosis-retry");
    expect(retryB).not.toBeDisabled();
    fireEvent.click(retryB);
    await waitFor(() => expect(onRetryB).toHaveBeenCalledTimes(1));

    // Reject Run A while Run B is active -> must not show Run A's error on Run B.
    rejectRunA(
      new TeamHubError({
        code: "INTERNAL_ERROR",
        message: "Run A failed",
        status: 500,
      }),
    );
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(screen.queryByTestId("mcp-diagnosis-retry-error")).toBeNull();

    // Switch back to Run A -> stale error from earlier superseded attempt must not resurface.
    rerender(
      <StrictMode>
        <MemoryRouter>
          <McpMissingDiagnosisBar
            diagnosis={sampleDiagnosis}
            onRetry={onRetryA}
            tenantId="tenant_acme"
          />
        </MemoryRouter>
      </StrictMode>,
    );
    expect(screen.queryByTestId("mcp-diagnosis-retry-error")).toBeNull();
    expect(screen.getByTestId("mcp-diagnosis-retry")).not.toBeDisabled();
  });

  it("marks MCP Retry button with data-voice-risk=never so voice-ui-bridge blocks unconfirmed invocation in en and zh-CN", async () => {
    for (const language of ["en", "zh-CN"] as const) {
      await setLanguage(language);
      render(
        <StrictMode>
          <MemoryRouter>
            <McpMissingDiagnosisBar
              diagnosis={sampleDiagnosis}
              onRetry={vi.fn()}
              tenantId="tenant_acme"
            />
          </MemoryRouter>
        </StrictMode>,
      );

      const retryButton = screen.getByTestId("mcp-diagnosis-retry");
      expect(retryButton.getAttribute("data-voice-risk")).toBe("never");
      expect(voiceRiskyTarget(retryButton, retryButton.textContent ?? "")).toBe(
        true,
      );

      // Give all rendered controls non-zero bounding rects so collectVoiceElements inspects them.
      for (const el of document.querySelectorAll<HTMLElement>("button, a")) {
        el.getBoundingClientRect = () => ({
          bottom: 30,
          height: 28,
          left: 10,
          right: 110,
          toJSON: () => ({}),
          top: 2,
          width: 100,
          x: 10,
          y: 2,
        });
      }

      const defaultTargets = collectVoiceElements();
      expect(
        defaultTargets.some(
          (target) =>
            target.name.trim() === (retryButton.textContent ?? "").trim(),
        ),
      ).toBe(false);

      cleanup();
      resetVoiceUiForTest();
    }
  });

  it("retains in-flight retry lock in McpMissingDiagnosisHost when diagnosis temporarily vanishes and returns in StrictMode", async () => {
    let resolveRedeliver!: () => void;
    const redeliverRoomRun = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveRedeliver = resolve;
        }),
    );

    const runStatuses = [
      makeRunStatus({ id: "rs_vanish", run_id: "run_vanish" }),
    ];
    const degradedEvents: Readonly<
      Record<string, readonly TeamHubRuntimePresentationEventRecord[]>
    > = {
      rs_vanish: [
        {
          event: {
            mcp_diagnosis: {
              retryable: true,
              servers: [
                {
                  display_name: "GitHub",
                  reason: "start_failed",
                  retryable: true,
                  server_id: "github",
                },
              ],
              settings_route: "/settings/services#mcp",
              status: "degraded",
            },
            status: "working",
            type: "status.changed",
          },
          event_ordinal: "1",
          segment_id: "seg_vanish",
        },
      ],
    };

    const queryClient = new QueryClient();
    const { rerender } = render(
      <StrictMode>
        <QueryClientProvider client={queryClient}>
          <MemoryRouter>
            <McpMissingDiagnosisHost
              redeliverRoomRun={redeliverRoomRun}
              roomId="room_1"
              runStatuses={runStatuses}
              runtimePresentationEventsByRunStatusId={degradedEvents}
              tenantId="tenant_acme"
            />
          </MemoryRouter>
        </QueryClientProvider>
      </StrictMode>,
    );

    // Start Retry A (stays pending).
    fireEvent.click(screen.getByTestId("mcp-diagnosis-retry"));
    expect(redeliverRoomRun).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId("mcp-diagnosis-retry")).toBeDisabled();

    // Diagnosis temporarily vanishes (unmounting McpMissingDiagnosisBar).
    rerender(
      <StrictMode>
        <QueryClientProvider client={queryClient}>
          <MemoryRouter>
            <McpMissingDiagnosisHost
              redeliverRoomRun={redeliverRoomRun}
              roomId="room_1"
              runStatuses={runStatuses}
              runtimePresentationEventsByRunStatusId={{ rs_vanish: [] }}
              tenantId="tenant_acme"
            />
          </MemoryRouter>
        </QueryClientProvider>
      </StrictMode>,
    );
    expect(screen.queryByTestId("mcp-missing-diagnosis-bar")).toBeNull();

    // Identical diagnosis returns before Retry A settles -> recreated Bar inherits active lock.
    rerender(
      <StrictMode>
        <QueryClientProvider client={queryClient}>
          <MemoryRouter>
            <McpMissingDiagnosisHost
              redeliverRoomRun={redeliverRoomRun}
              roomId="room_1"
              runStatuses={runStatuses}
              runtimePresentationEventsByRunStatusId={degradedEvents}
              tenantId="tenant_acme"
            />
          </MemoryRouter>
        </QueryClientProvider>
      </StrictMode>,
    );
    const recreatedRetry = screen.getByTestId("mcp-diagnosis-retry");
    expect(recreatedRetry).toBeDisabled();
    fireEvent.click(recreatedRetry);
    expect(redeliverRoomRun).toHaveBeenCalledTimes(1);

    // Settle Retry A -> button unlocks cleanly.
    resolveRedeliver();
    await waitFor(() => {
      expect(screen.getByTestId("mcp-diagnosis-retry")).not.toBeDisabled();
    });
  });

  it("never leaks raw technical strings from TeamHubError or TeamHubTransportError in retry feedback", async () => {
    const rawInjections = [
      new TeamHubTransportError("TypeError: Failed to fetch"),
      new TeamHubTransportError("ECONNRESET upstream tcp"),
      new TeamHubError({
        code: "UPSTREAM_SOCKET_ERROR",
        message: "TypeError: Failed to fetch",
        status: 400,
      }),
      new TeamHubError({
        code: "INTERNAL_ERROR",
        message: "ECONNRESET upstream tcp",
        status: 500,
      }),
    ];

    for (const injected of rawInjections) {
      const onRetry = vi.fn().mockRejectedValueOnce(injected);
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

      fireEvent.click(screen.getByTestId("mcp-diagnosis-retry"));
      const alert = await screen.findByTestId("mcp-diagnosis-retry-error");
      expect(alert).toHaveAttribute("role", "alert");
      expect(alert.textContent).not.toContain("TypeError: Failed to fetch");
      expect(alert.textContent).not.toContain("ECONNRESET upstream tcp");
      expect(alert.textContent?.trim().length).toBeGreaterThan(0);
      cleanup();
    }
  });

  it("treats negative event_ordinal as malformed so healthy recovery after degraded ordinal 50 clears diagnosis", () => {
    const runStatus = makeRunStatus({ id: "rs_neg_ord", run_id: "run_neg" });
    for (const negOrdinal of ["-1", -1, -1n] as unknown as string[]) {
      const result = selectActiveRoomMcpDiagnosis({
        roomId: "room_1",
        runStatuses: [runStatus],
        runtimePresentationEventsByRunStatusId: {
          rs_neg_ord: [
            {
              event: {
                mcp_diagnosis: {
                  retryable: true,
                  servers: [
                    {
                      display_name: "GitHub",
                      reason: "start_failed",
                      retryable: true,
                      server_id: "github",
                    },
                  ],
                  settings_route: "/settings/services#mcp",
                  status: "degraded",
                },
                status: "working",
                type: "status.changed",
              },
              event_ordinal: "50",
              segment_id: "seg_neg",
            },
            {
              event: {
                status: "working",
                type: "status.changed",
              },
              event_ordinal: "10",
              segment_id: "seg_neg",
            },
            {
              event: {
                mcp_diagnosis: {
                  retryable: false,
                  servers: [],
                  status: "healthy",
                },
                status: "working",
                type: "status.changed",
              },
              event_ordinal: negOrdinal,
              segment_id: "seg_neg",
            },
          ],
        },
      });
      expect(result).toBeNull();
    }
  });

  it("retains retry failure feedback across transient empty diagnosis transitions (both rejecting during empty and already visible before empty) in StrictMode", async () => {
    let rejectRunA!: (reason?: unknown) => void;
    const redeliverRoomRun = vi.fn(
      () =>
        new Promise<void>((_resolve, reject) => {
          rejectRunA = reject;
        }),
    );

    const runStatuses = [
      makeRunStatus({ id: "rs_err_vanish", run_id: "run_ev" }),
    ];
    const degradedEvents: Readonly<
      Record<string, readonly TeamHubRuntimePresentationEventRecord[]>
    > = {
      rs_err_vanish: [
        {
          event: {
            mcp_diagnosis: {
              retryable: true,
              servers: [
                {
                  display_name: "GitHub",
                  reason: "start_failed",
                  retryable: true,
                  server_id: "github",
                },
              ],
              settings_route: "/settings/services#mcp",
              status: "degraded",
            },
            status: "working",
            type: "status.changed",
          },
          event_ordinal: "1",
          segment_id: "seg_ev",
        },
      ],
    };

    const queryClient = new QueryClient();
    const { rerender } = render(
      <StrictMode>
        <QueryClientProvider client={queryClient}>
          <MemoryRouter>
            <McpMissingDiagnosisHost
              redeliverRoomRun={redeliverRoomRun}
              roomId="room_1"
              runStatuses={runStatuses}
              runtimePresentationEventsByRunStatusId={degradedEvents}
              tenantId="tenant_acme"
            />
          </MemoryRouter>
        </QueryClientProvider>
      </StrictMode>,
    );

    // Case 1: Start Retry A -> transiently supply [] -> reject during [] -> restore identical A!
    fireEvent.click(screen.getByTestId("mcp-diagnosis-retry"));
    expect(redeliverRoomRun).toHaveBeenCalledTimes(1);

    rerender(
      <StrictMode>
        <QueryClientProvider client={queryClient}>
          <MemoryRouter>
            <McpMissingDiagnosisHost
              redeliverRoomRun={redeliverRoomRun}
              roomId="room_1"
              runStatuses={runStatuses}
              runtimePresentationEventsByRunStatusId={{ rs_err_vanish: [] }}
              tenantId="tenant_acme"
            />
          </MemoryRouter>
        </QueryClientProvider>
      </StrictMode>,
    );
    expect(screen.queryByTestId("mcp-missing-diagnosis-bar")).toBeNull();

    rejectRunA(
      new TeamHubError({
        code: "INTERNAL_ERROR",
        message: "Internal failure",
        status: 500,
      }),
    );
    await new Promise((resolve) => setTimeout(resolve, 15));

    rerender(
      <StrictMode>
        <QueryClientProvider client={queryClient}>
          <MemoryRouter>
            <McpMissingDiagnosisHost
              redeliverRoomRun={redeliverRoomRun}
              roomId="room_1"
              runStatuses={runStatuses}
              runtimePresentationEventsByRunStatusId={degradedEvents}
              tenantId="tenant_acme"
            />
          </MemoryRouter>
        </QueryClientProvider>
      </StrictMode>,
    );
    expect(
      await screen.findByTestId("mcp-diagnosis-retry-error"),
    ).toHaveTextContent("Something went wrong on the server. Try again.");

    // Case 2: Already-visible failure persists across another transient [] -> restore identical A!
    rerender(
      <StrictMode>
        <QueryClientProvider client={queryClient}>
          <MemoryRouter>
            <McpMissingDiagnosisHost
              redeliverRoomRun={redeliverRoomRun}
              roomId="room_1"
              runStatuses={runStatuses}
              runtimePresentationEventsByRunStatusId={{ rs_err_vanish: [] }}
              tenantId="tenant_acme"
            />
          </MemoryRouter>
        </QueryClientProvider>
      </StrictMode>,
    );
    expect(screen.queryByTestId("mcp-missing-diagnosis-bar")).toBeNull();

    rerender(
      <StrictMode>
        <QueryClientProvider client={queryClient}>
          <MemoryRouter>
            <McpMissingDiagnosisHost
              redeliverRoomRun={redeliverRoomRun}
              roomId="room_1"
              runStatuses={runStatuses}
              runtimePresentationEventsByRunStatusId={degradedEvents}
              tenantId="tenant_acme"
            />
          </MemoryRouter>
        </QueryClientProvider>
      </StrictMode>,
    );
    expect(
      await screen.findByTestId("mcp-diagnosis-retry-error"),
    ).toHaveTextContent("Something went wrong on the server. Try again.");
  });

  it("retains retry lock and failure feedback across full RoomChatImpl conditional Host unmounts for { rs: [] }, runStatuses = [], and eventsByRun = {} in StrictMode", async () => {
    const runStatuses = [
      makeRunStatus({
        id: "rs_parent_unmount",
        room_id: "room_parent_unmount",
        run_id: "run_parent_unmount",
      }),
    ];
    const degradedEvents: Readonly<
      Record<string, readonly TeamHubRuntimePresentationEventRecord[]>
    > = {
      rs_parent_unmount: [
        {
          event: {
            mcp_diagnosis: {
              retryable: true,
              servers: [
                {
                  display_name: "GitHub",
                  reason: "start_failed",
                  retryable: true,
                  server_id: "github",
                },
              ],
              settings_route: "/settings/services#mcp",
              status: "degraded",
            },
            status: "working",
            type: "status.changed",
          },
          event_ordinal: "1",
          segment_id: "seg_parent_unmount",
        },
      ],
    };

    // Mirrors room-chat-impl.tsx:131-134,353-364 verbatim (no explicit roomId prop).
    function RoomChatConditionalHost({
      eventsByRun,
      redeliverRoomRun,
      statuses,
    }: {
      readonly eventsByRun: Readonly<
        Record<string, readonly TeamHubRuntimePresentationEventRecord[]>
      >;
      readonly redeliverRoomRun: (runId: string) => Promise<void>;
      readonly statuses: readonly TeamHubRunStatus[];
    }) {
      const hasRuntimeEventsForMcpDiagnosis =
        statuses.length > 0 && Object.keys(eventsByRun).length > 0;
      return hasRuntimeEventsForMcpDiagnosis ? (
        <McpMissingDiagnosisHost
          redeliverRoomRun={redeliverRoomRun}
          runStatuses={statuses}
          runtimePresentationEventsByRunStatusId={eventsByRun}
          tenantId="tenant_acme"
        />
      ) : null;
    }

    const transientCases: ReadonlyArray<{
      readonly eventsByRun: Readonly<
        Record<string, readonly TeamHubRuntimePresentationEventRecord[]>
      >;
      readonly name: string;
      readonly statuses: readonly TeamHubRunStatus[];
    }> = [
      {
        eventsByRun: { rs_parent_unmount: [] },
        name: "{ rs: [] }",
        statuses: runStatuses,
      },
      {
        eventsByRun: degradedEvents,
        name: "runStatuses = []",
        statuses: [],
      },
      {
        eventsByRun: {},
        name: "eventsByRun = {}",
        statuses: runStatuses,
      },
    ];

    for (const transientCase of transientCases) {
      // (a) Pending retry lock survives full Host unmount/remount -> strictly 1 POST.
      const pendingQueryClient = new QueryClient();
      let resolvePending!: () => void;
      const pendingRedeliver = vi.fn(
        () =>
          new Promise<void>((resolve) => {
            resolvePending = resolve;
          }),
      );

      const pendingView = render(
        <StrictMode>
          <QueryClientProvider client={pendingQueryClient}>
            <MemoryRouter>
              <RoomChatConditionalHost
                eventsByRun={degradedEvents}
                redeliverRoomRun={pendingRedeliver}
                statuses={runStatuses}
              />
            </MemoryRouter>
          </QueryClientProvider>
        </StrictMode>,
      );

      fireEvent.click(screen.getByTestId("mcp-diagnosis-retry"));
      expect(pendingRedeliver).toHaveBeenCalledTimes(1);
      expect(screen.getByTestId("mcp-diagnosis-retry")).toBeDisabled();

      pendingView.rerender(
        <StrictMode>
          <QueryClientProvider client={pendingQueryClient}>
            <MemoryRouter>
              <RoomChatConditionalHost
                eventsByRun={transientCase.eventsByRun}
                redeliverRoomRun={pendingRedeliver}
                statuses={transientCase.statuses}
              />
            </MemoryRouter>
          </QueryClientProvider>
        </StrictMode>,
      );
      expect(screen.queryByTestId("mcp-missing-diagnosis-bar")).toBeNull();

      pendingView.rerender(
        <StrictMode>
          <QueryClientProvider client={pendingQueryClient}>
            <MemoryRouter>
              <RoomChatConditionalHost
                eventsByRun={degradedEvents}
                redeliverRoomRun={pendingRedeliver}
                statuses={runStatuses}
              />
            </MemoryRouter>
          </QueryClientProvider>
        </StrictMode>,
      );
      const remountedRetry = screen.getByTestId("mcp-diagnosis-retry");
      expect(remountedRetry).toBeDisabled();
      fireEvent.click(remountedRetry);
      expect(pendingRedeliver).toHaveBeenCalledTimes(1);

      resolvePending();
      await waitFor(() => {
        expect(screen.getByTestId("mcp-diagnosis-retry")).not.toBeDisabled();
      });
      pendingView.unmount();

      // (b) Failure feedback survives full Host unmount/remount when rejection lands while unmounted.
      const failureQueryClient = new QueryClient();
      let rejectPending!: (reason?: unknown) => void;
      const failingRedeliver = vi.fn(
        () =>
          new Promise<void>((_resolve, reject) => {
            rejectPending = reject;
          }),
      );

      const failureView = render(
        <StrictMode>
          <QueryClientProvider client={failureQueryClient}>
            <MemoryRouter>
              <RoomChatConditionalHost
                eventsByRun={degradedEvents}
                redeliverRoomRun={failingRedeliver}
                statuses={runStatuses}
              />
            </MemoryRouter>
          </QueryClientProvider>
        </StrictMode>,
      );

      fireEvent.click(screen.getByTestId("mcp-diagnosis-retry"));
      expect(failingRedeliver).toHaveBeenCalledTimes(1);

      failureView.rerender(
        <StrictMode>
          <QueryClientProvider client={failureQueryClient}>
            <MemoryRouter>
              <RoomChatConditionalHost
                eventsByRun={transientCase.eventsByRun}
                redeliverRoomRun={failingRedeliver}
                statuses={transientCase.statuses}
              />
            </MemoryRouter>
          </QueryClientProvider>
        </StrictMode>,
      );
      expect(screen.queryByTestId("mcp-missing-diagnosis-bar")).toBeNull();

      rejectPending(
        new TeamHubError({
          code: "INTERNAL_ERROR",
          message: "Internal failure",
          status: 500,
        }),
      );
      await new Promise((resolve) => setTimeout(resolve, 10));

      failureView.rerender(
        <StrictMode>
          <QueryClientProvider client={failureQueryClient}>
            <MemoryRouter>
              <RoomChatConditionalHost
                eventsByRun={degradedEvents}
                redeliverRoomRun={failingRedeliver}
                statuses={runStatuses}
              />
            </MemoryRouter>
          </QueryClientProvider>
        </StrictMode>,
      );
      expect(
        await screen.findByTestId("mcp-diagnosis-retry-error"),
      ).toHaveTextContent("Something went wrong on the server. Try again.");
      failureView.unmount();
    }
  });

  it("isolates MCP Retry locks and errors across account sign-out and clearTeamHubQueries on the same QueryClient, tenant, room, and run in StrictMode", async () => {
    const queryClient = new QueryClient();
    const runStatuses = [
      makeRunStatus({
        id: "rs_auth_iso",
        room_id: "room_auth_iso",
        run_id: "run_auth_iso",
      }),
    ];
    const degradedEvents: Readonly<
      Record<string, readonly TeamHubRuntimePresentationEventRecord[]>
    > = {
      rs_auth_iso: [
        {
          event: {
            mcp_diagnosis: {
              retryable: true,
              servers: [
                {
                  display_name: "GitHub",
                  reason: "start_failed",
                  retryable: true,
                  server_id: "github",
                },
              ],
              settings_route: "/settings/services#mcp",
              status: "degraded",
            },
            status: "working",
            type: "status.changed",
          },
          event_ordinal: "1",
          segment_id: "seg_auth_iso",
        },
      ],
    };

    // Case 1: Account 1 starts pending Retry -> unmount -> sign out + clearTeamHubQueries ->
    // Account 2 mounts on same QueryClient/tenant/room/run -> Retry is ENABLED and late failure drops!
    queryClient.setQueryData(teamHubIdentityQueryKey, {
      account: { id: "acct_1" },
    });
    queryClient.setQueryData(teamHubSessionQueryKey, {
      account_id: "acct_1",
      id: "sess_1",
    });

    let rejectAcct1!: (reason?: unknown) => void;
    const redeliverAcct1 = vi.fn(
      () =>
        new Promise<void>((_resolve, reject) => {
          rejectAcct1 = reject;
        }),
    );

    const view1 = render(
      <StrictMode>
        <QueryClientProvider client={queryClient}>
          <MemoryRouter>
            <McpMissingDiagnosisHost
              redeliverRoomRun={redeliverAcct1}
              runStatuses={runStatuses}
              runtimePresentationEventsByRunStatusId={degradedEvents}
              tenantId="tenant_acme"
            />
          </MemoryRouter>
        </QueryClientProvider>
      </StrictMode>,
    );

    fireEvent.click(screen.getByTestId("mcp-diagnosis-retry"));
    expect(redeliverAcct1).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId("mcp-diagnosis-retry")).toBeDisabled();
    view1.unmount();

    const endSignOut = beginTeamHubSignOut();
    clearTeamHubQueries(queryClient);
    endSignOut();
    queryClient.setQueryData(teamHubIdentityQueryKey, {
      account: { id: "acct_2" },
    });
    queryClient.setQueryData(teamHubSessionQueryKey, {
      account_id: "acct_2",
      id: "sess_2",
    });

    const redeliverAcct2 = vi.fn().mockResolvedValue(undefined);
    const view2 = render(
      <StrictMode>
        <QueryClientProvider client={queryClient}>
          <MemoryRouter>
            <McpMissingDiagnosisHost
              redeliverRoomRun={redeliverAcct2}
              runStatuses={runStatuses}
              runtimePresentationEventsByRunStatusId={degradedEvents}
              tenantId="tenant_acme"
            />
          </MemoryRouter>
        </QueryClientProvider>
      </StrictMode>,
    );

    // Account 2 sees an ENABLED Retry button (never inherits Account 1's lock!).
    expect(screen.getByTestId("mcp-diagnosis-retry")).not.toBeDisabled();

    // Account 1's late failure is silently dropped and never leaks into Account 2!
    rejectAcct1(
      new TeamHubError({
        code: "INTERNAL_ERROR",
        message: "Account 1 failed",
        status: 500,
      }),
    );
    await new Promise((resolve) => setTimeout(resolve, 15));
    expect(screen.queryByTestId("mcp-diagnosis-retry-error")).toBeNull();
    view2.unmount();

    // Case 2: Settled failure from Account 2 does not survive sign-out + clearTeamHubQueries into Account 3!
    const failingAcct2 = vi.fn().mockRejectedValueOnce(
      new TeamHubError({
        code: "INTERNAL_ERROR",
        message: "Account 2 settled error",
        status: 500,
      }),
    );
    const view3 = render(
      <StrictMode>
        <QueryClientProvider client={queryClient}>
          <MemoryRouter>
            <McpMissingDiagnosisHost
              redeliverRoomRun={failingAcct2}
              runStatuses={runStatuses}
              runtimePresentationEventsByRunStatusId={degradedEvents}
              tenantId="tenant_acme"
            />
          </MemoryRouter>
        </QueryClientProvider>
      </StrictMode>,
    );
    fireEvent.click(screen.getByTestId("mcp-diagnosis-retry"));
    expect(
      await screen.findByTestId("mcp-diagnosis-retry-error"),
    ).toBeVisible();
    view3.unmount();

    clearTeamHubQueries(queryClient);
    queryClient.setQueryData(teamHubIdentityQueryKey, {
      account: { id: "acct_3" },
    });
    queryClient.setQueryData(teamHubSessionQueryKey, {
      account_id: "acct_3",
      id: "sess_3",
    });

    const view4 = render(
      <StrictMode>
        <QueryClientProvider client={queryClient}>
          <MemoryRouter>
            <McpMissingDiagnosisHost
              redeliverRoomRun={vi.fn()}
              runStatuses={runStatuses}
              runtimePresentationEventsByRunStatusId={degradedEvents}
              tenantId="tenant_acme"
            />
          </MemoryRouter>
        </QueryClientProvider>
      </StrictMode>,
    );
    expect(screen.queryByTestId("mcp-diagnosis-retry-error")).toBeNull();
    view4.unmount();
  });

  it("evicts 20/20 failed MCP Retry entries on confirmed healthy recovery and never redisplays stale errors in StrictMode", async () => {
    const queryClient = new QueryClient();

    for (let i = 1; i <= 20; i += 1) {
      const rsId = `rs_rec_${i}`;
      const runId = `run_rec_${i}`;
      const roomId = `room_rec_${i}`;
      const runStatuses = [
        makeRunStatus({ id: rsId, room_id: roomId, run_id: runId }),
      ];
      const degradedEvent: TeamHubRuntimePresentationEventRecord = {
        event: {
          mcp_diagnosis: {
            retryable: true,
            servers: [
              {
                display_name: "GitHub",
                reason: "start_failed",
                retryable: true,
                server_id: "github",
              },
            ],
            settings_route: "/settings/services#mcp",
            status: "degraded",
          },
          status: "working",
          type: "status.changed",
        },
        event_ordinal: "1",
        segment_id: `seg_rec_${i}`,
      };
      const healthyEvent: TeamHubRuntimePresentationEventRecord = {
        event: {
          mcp_diagnosis: {
            retryable: false,
            servers: [],
            status: "healthy",
          },
          status: "working",
          type: "status.changed",
        },
        event_ordinal: "2",
        segment_id: `seg_rec_${i}`,
      };

      const failingRedeliver = vi.fn().mockRejectedValueOnce(
        new TeamHubError({
          code: "INTERNAL_ERROR",
          message: "Failed retry",
          status: 500,
        }),
      );

      const view = render(
        <StrictMode>
          <QueryClientProvider client={queryClient}>
            <MemoryRouter>
              <McpMissingDiagnosisHost
                redeliverRoomRun={failingRedeliver}
                runStatuses={runStatuses}
                runtimePresentationEventsByRunStatusId={{
                  [rsId]: [degradedEvent],
                }}
                tenantId="tenant_acme"
              />
            </MemoryRouter>
          </QueryClientProvider>
        </StrictMode>,
      );

      fireEvent.click(screen.getByTestId("mcp-diagnosis-retry"));
      expect(
        await screen.findByTestId("mcp-diagnosis-retry-error"),
      ).toBeVisible();

      // Append confirmed healthy recovery event -> bar disappears AND failed entry is evicted!
      view.rerender(
        <StrictMode>
          <QueryClientProvider client={queryClient}>
            <MemoryRouter>
              <McpMissingDiagnosisHost
                redeliverRoomRun={failingRedeliver}
                runStatuses={runStatuses}
                runtimePresentationEventsByRunStatusId={{
                  [rsId]: [degradedEvent, healthyEvent],
                }}
                tenantId="tenant_acme"
              />
            </MemoryRouter>
          </QueryClientProvider>
        </StrictMode>,
      );
      expect(screen.queryByTestId("mcp-missing-diagnosis-bar")).toBeNull();

      // Returning to an identical diagnosis later MUST NOT redisplay the evicted stale error!
      if (i === 1) {
        view.rerender(
          <StrictMode>
            <QueryClientProvider client={queryClient}>
              <MemoryRouter>
                <McpMissingDiagnosisHost
                  redeliverRoomRun={failingRedeliver}
                  runStatuses={runStatuses}
                  runtimePresentationEventsByRunStatusId={{
                    [rsId]: [degradedEvent],
                  }}
                  tenantId="tenant_acme"
                />
              </MemoryRouter>
            </QueryClientProvider>
          </StrictMode>,
        );
        expect(screen.queryByTestId("mcp-diagnosis-retry-error")).toBeNull();
      }
      view.unmount();
    }

    expect(getMcpRetryStoreEntryCountForTest(queryClient)).toBe(0);
  });

  it("keeps MCP Retry lock stable across unmount/remount when room_id transitions from empty string to A in StrictMode", async () => {
    const queryClient = new QueryClient();
    let resolveRedeliver!: () => void;
    const redeliverRoomRun = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveRedeliver = resolve;
        }),
    );

    const degradedEvents: Readonly<
      Record<string, readonly TeamHubRuntimePresentationEventRecord[]>
    > = {
      rs_room_late: [
        {
          event: {
            mcp_diagnosis: {
              retryable: true,
              servers: [
                {
                  display_name: "GitHub",
                  reason: "timeout",
                  retryable: true,
                  server_id: "github",
                },
              ],
              settings_route: "/settings/services#mcp",
              status: "degraded",
            },
            status: "working",
            type: "status.changed",
          },
          event_ordinal: "1",
          segment_id: "seg_room_late",
        },
      ],
    };

    // Mount 1: room_id is empty string "".
    const view1 = render(
      <StrictMode>
        <QueryClientProvider client={queryClient}>
          <MemoryRouter>
            <McpMissingDiagnosisHost
              redeliverRoomRun={redeliverRoomRun}
              runStatuses={[
                makeRunStatus({
                  id: "rs_room_late",
                  room_id: "",
                  run_id: "run_room_late",
                }),
              ]}
              runtimePresentationEventsByRunStatusId={degradedEvents}
              tenantId="tenant_acme"
            />
          </MemoryRouter>
        </QueryClientProvider>
      </StrictMode>,
    );

    fireEvent.click(screen.getByTestId("mcp-diagnosis-retry"));
    expect(redeliverRoomRun).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId("mcp-diagnosis-retry")).toBeDisabled();
    view1.unmount();

    // Mount 2: status now has room_id "A" for the SAME run_id -> lock MUST stay active (strictly 1 POST!).
    const view2 = render(
      <StrictMode>
        <QueryClientProvider client={queryClient}>
          <MemoryRouter>
            <McpMissingDiagnosisHost
              redeliverRoomRun={redeliverRoomRun}
              runStatuses={[
                makeRunStatus({
                  id: "rs_room_late",
                  room_id: "A",
                  run_id: "run_room_late",
                }),
              ]}
              runtimePresentationEventsByRunStatusId={degradedEvents}
              tenantId="tenant_acme"
            />
          </MemoryRouter>
        </QueryClientProvider>
      </StrictMode>,
    );

    const retryBtn = screen.getByTestId("mcp-diagnosis-retry");
    expect(retryBtn).toBeDisabled();
    fireEvent.click(retryBtn);
    expect(redeliverRoomRun).toHaveBeenCalledTimes(1);

    resolveRedeliver();
    await waitFor(() => {
      expect(screen.getByTestId("mcp-diagnosis-retry")).not.toBeDisabled();
    });
    view2.unmount();
  });

  it("associates confirmed recovery strictly with the affected run (preserving Run A errors alongside older healthy Run B and dropping stale pending rejections after recovery under room A) in StrictMode", async () => {
    // Half A: Failing Run A + older healthy Run B in the same room -> transient empty Run A
    // MUST retain BOTH settled failure AND pending Retry failure when Run A returns!
    {
      const queryClient = new QueryClient();
      const olderHealthyRunB = makeRunStatus({
        created_at: "2026-12-26T09:50:00Z",
        id: "rs_older_healthy_b",
        room_id: "room_multi",
        run_id: "run_older_healthy_b",
        status: "completed",
        updated_at: "2026-12-26T09:55:00Z",
      });
      const failingRunA = makeRunStatus({
        created_at: "2026-12-26T10:00:00Z",
        id: "rs_failing_a",
        room_id: "room_multi",
        run_id: "run_failing_a",
        status: "active",
        updated_at: "2026-12-26T10:01:00Z",
      });
      const healthyBEvents: readonly TeamHubRuntimePresentationEventRecord[] = [
        {
          event: {
            mcp_diagnosis: { retryable: false, servers: [], status: "healthy" },
            status: "working",
            type: "status.changed",
          },
          event_ordinal: "1",
          segment_id: "seg_b",
        },
      ];
      const degradedAEvents: readonly TeamHubRuntimePresentationEventRecord[] =
        [
          {
            event: {
              mcp_diagnosis: {
                retryable: true,
                servers: [
                  {
                    display_name: "GitHub",
                    reason: "start_failed",
                    retryable: true,
                    server_id: "github",
                  },
                ],
                settings_route: "/settings/services#mcp",
                status: "degraded",
              },
              status: "working",
              type: "status.changed",
            },
            event_ordinal: "1",
            segment_id: "seg_a",
          },
        ];

      let rejectPendingA!: (reason?: unknown) => void;
      const redeliver = vi
        .fn<() => Promise<void>>()
        .mockRejectedValueOnce(
          new TeamHubError({
            code: "INTERNAL_ERROR",
            message: "Settled failure A",
            status: 500,
          }),
        )
        .mockImplementationOnce(
          () =>
            new Promise<void>((_resolve, reject) => {
              rejectPendingA = reject;
            }),
        );

      const view = render(
        <StrictMode>
          <QueryClientProvider client={queryClient}>
            <MemoryRouter>
              <McpMissingDiagnosisHost
                redeliverRoomRun={redeliver}
                runStatuses={[olderHealthyRunB, failingRunA]}
                runtimePresentationEventsByRunStatusId={{
                  rs_failing_a: degradedAEvents,
                  rs_older_healthy_b: healthyBEvents,
                }}
                tenantId="tenant_acme"
              />
            </MemoryRouter>
          </QueryClientProvider>
        </StrictMode>,
      );

      // 1. Settled failure on Run A survives transient empty Run A alongside older healthy Run B!
      fireEvent.click(screen.getByTestId("mcp-diagnosis-retry"));
      expect(
        await screen.findByTestId("mcp-diagnosis-retry-error"),
      ).toHaveTextContent("Something went wrong on the server. Try again.");

      view.rerender(
        <StrictMode>
          <QueryClientProvider client={queryClient}>
            <MemoryRouter>
              <McpMissingDiagnosisHost
                redeliverRoomRun={redeliver}
                runStatuses={[olderHealthyRunB, failingRunA]}
                runtimePresentationEventsByRunStatusId={{
                  rs_failing_a: [],
                  rs_older_healthy_b: healthyBEvents,
                }}
                tenantId="tenant_acme"
              />
            </MemoryRouter>
          </QueryClientProvider>
        </StrictMode>,
      );
      expect(screen.queryByTestId("mcp-missing-diagnosis-bar")).toBeNull();

      view.rerender(
        <StrictMode>
          <QueryClientProvider client={queryClient}>
            <MemoryRouter>
              <McpMissingDiagnosisHost
                redeliverRoomRun={redeliver}
                runStatuses={[olderHealthyRunB, failingRunA]}
                runtimePresentationEventsByRunStatusId={{
                  rs_failing_a: degradedAEvents,
                  rs_older_healthy_b: healthyBEvents,
                }}
                tenantId="tenant_acme"
              />
            </MemoryRouter>
          </QueryClientProvider>
        </StrictMode>,
      );
      expect(
        await screen.findByTestId("mcp-diagnosis-retry-error"),
      ).toHaveTextContent("Something went wrong on the server. Try again.");

      // 2. Pending Retry on Run A -> transient empty Run A -> reject during empty -> restore -> failure retained!
      fireEvent.click(screen.getByTestId("mcp-diagnosis-retry"));
      expect(redeliver).toHaveBeenCalledTimes(2);
      view.rerender(
        <StrictMode>
          <QueryClientProvider client={queryClient}>
            <MemoryRouter>
              <McpMissingDiagnosisHost
                redeliverRoomRun={redeliver}
                runStatuses={[olderHealthyRunB, failingRunA]}
                runtimePresentationEventsByRunStatusId={{
                  rs_failing_a: [],
                  rs_older_healthy_b: healthyBEvents,
                }}
                tenantId="tenant_acme"
              />
            </MemoryRouter>
          </QueryClientProvider>
        </StrictMode>,
      );
      rejectPendingA(
        new TeamHubError({
          code: "UNAVAILABLE",
          message: "Pending failure A",
          status: 503,
        }),
      );
      await new Promise((resolve) => setTimeout(resolve, 15));

      view.rerender(
        <StrictMode>
          <QueryClientProvider client={queryClient}>
            <MemoryRouter>
              <McpMissingDiagnosisHost
                redeliverRoomRun={redeliver}
                runStatuses={[olderHealthyRunB, failingRunA]}
                runtimePresentationEventsByRunStatusId={{
                  rs_failing_a: degradedAEvents,
                  rs_older_healthy_b: healthyBEvents,
                }}
                tenantId="tenant_acme"
              />
            </MemoryRouter>
          </QueryClientProvider>
        </StrictMode>,
      );
      expect(
        await screen.findByTestId("mcp-diagnosis-retry-error"),
      ).toHaveTextContent(
        "The server is temporarily unavailable. Try again shortly.",
      );
      view.unmount();
    }

    // Half B: Pending Retry started without room_id -> genuine recovery arrives under room A while Retry
    // is STILL in flight -> dispatch lock stays armed until settlement, AND late rejection drops cleanly!
    {
      const queryClient = new QueryClient();
      let rejectPending!: (reason?: unknown) => void;
      const redeliver = vi.fn(
        () =>
          new Promise<void>((_resolve, reject) => {
            rejectPending = reject;
          }),
      );
      const degradedEvent: TeamHubRuntimePresentationEventRecord = {
        event: {
          mcp_diagnosis: {
            retryable: true,
            servers: [
              {
                display_name: "GitHub",
                reason: "timeout",
                retryable: true,
                server_id: "github",
              },
            ],
            settings_route: "/settings/services#mcp",
            status: "degraded",
          },
          status: "working",
          type: "status.changed",
        },
        event_ordinal: "1",
        segment_id: "seg_rec_pending",
      };
      const healthyEvent: TeamHubRuntimePresentationEventRecord = {
        event: {
          mcp_diagnosis: { retryable: false, servers: [], status: "healthy" },
          status: "working",
          type: "status.changed",
        },
        event_ordinal: "2",
        segment_id: "seg_rec_pending",
      };

      const view = render(
        <StrictMode>
          <QueryClientProvider client={queryClient}>
            <MemoryRouter>
              <McpMissingDiagnosisHost
                redeliverRoomRun={redeliver}
                runStatuses={[
                  makeRunStatus({
                    id: "rs_rec_pending",
                    room_id: "",
                    run_id: "run_rec_pending",
                  }),
                ]}
                runtimePresentationEventsByRunStatusId={{
                  rs_rec_pending: [degradedEvent],
                }}
                tenantId="tenant_acme"
              />
            </MemoryRouter>
          </QueryClientProvider>
        </StrictMode>,
      );

      // Start pending Retry without room_id.
      fireEvent.click(screen.getByTestId("mcp-diagnosis-retry"));
      expect(redeliver).toHaveBeenCalledTimes(1);

      // Confirmed recovery arrives for that run under room "A" while Retry is still pending!
      view.rerender(
        <StrictMode>
          <QueryClientProvider client={queryClient}>
            <MemoryRouter>
              <McpMissingDiagnosisHost
                redeliverRoomRun={redeliver}
                runStatuses={[
                  makeRunStatus({
                    id: "rs_rec_pending",
                    room_id: "A",
                    run_id: "run_rec_pending",
                  }),
                ]}
                runtimePresentationEventsByRunStatusId={{
                  rs_rec_pending: [degradedEvent, healthyEvent],
                }}
                tenantId="tenant_acme"
              />
            </MemoryRouter>
          </QueryClientProvider>
        </StrictMode>,
      );
      expect(screen.queryByTestId("mcp-missing-diagnosis-bar")).toBeNull();

      // If degraded diagnosis returns while stale Retry is still pending, dispatch lock stays armed!
      view.rerender(
        <StrictMode>
          <QueryClientProvider client={queryClient}>
            <MemoryRouter>
              <McpMissingDiagnosisHost
                redeliverRoomRun={redeliver}
                runStatuses={[
                  makeRunStatus({
                    id: "rs_rec_pending",
                    room_id: "A",
                    run_id: "run_rec_pending",
                  }),
                ]}
                runtimePresentationEventsByRunStatusId={{
                  rs_rec_pending: [degradedEvent],
                }}
                tenantId="tenant_acme"
              />
            </MemoryRouter>
          </QueryClientProvider>
        </StrictMode>,
      );
      expect(screen.getByTestId("mcp-diagnosis-retry")).toBeDisabled();
      fireEvent.click(screen.getByTestId("mcp-diagnosis-retry"));
      expect(redeliver).toHaveBeenCalledTimes(1);

      // Stale Retry rejects -> feedback epoch advanced on recovery, so stale error is DROPPED!
      rejectPending(
        new TeamHubError({
          code: "INTERNAL_ERROR",
          message: "Stale error after recovery",
          status: 500,
        }),
      );
      await waitFor(() => {
        expect(screen.getByTestId("mcp-diagnosis-retry")).not.toBeDisabled();
      });
      expect(screen.queryByTestId("mcp-diagnosis-retry-error")).toBeNull();
      view.unmount();
    }
  });

  it("rebinds MCP passive session QueryObserver after clearTeamHubQueries so Account 2 survives 300,001ms GC and releases on unmount in StrictMode", async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { gcTime: 300_000, retry: false } },
    });
    const runStatuses = [
      makeRunStatus({
        id: "rs_pin_rebind",
        room_id: "room_pin_rebind",
        run_id: "run_pin_rebind",
      }),
    ];
    const degradedEvents: Readonly<
      Record<string, readonly TeamHubRuntimePresentationEventRecord[]>
    > = {
      rs_pin_rebind: [
        {
          event: {
            mcp_diagnosis: {
              retryable: true,
              servers: [
                {
                  display_name: "GitHub",
                  reason: "timeout",
                  retryable: true,
                  server_id: "github",
                },
              ],
              settings_route: "/settings/services#mcp",
              status: "degraded",
            },
            status: "working",
            type: "status.changed",
          },
          event_ordinal: "1",
          segment_id: "seg_pin_rebind",
        },
      ],
    };

    queryClient.setQueryData(teamHubIdentityQueryKey, {
      account: { id: "acct_1" },
    });
    queryClient.setQueryData(teamHubSessionQueryKey, {
      account_id: "acct_1",
      id: "s1",
    });

    let resolveAcct1!: () => void;
    const redeliverAcct1 = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveAcct1 = resolve;
        }),
    );

    const view1 = render(
      <StrictMode>
        <QueryClientProvider client={queryClient}>
          <MemoryRouter>
            <McpMissingDiagnosisHost
              redeliverRoomRun={redeliverAcct1}
              runStatuses={runStatuses}
              runtimePresentationEventsByRunStatusId={degradedEvents}
              tenantId="tenant_acme"
            />
          </MemoryRouter>
        </QueryClientProvider>
      </StrictMode>,
    );
    fireEvent.click(screen.getByTestId("mcp-diagnosis-retry"));
    expect(redeliverAcct1).toHaveBeenCalledTimes(1);
    view1.unmount();

    vi.useFakeTimers({ shouldAdvanceTime: false });
    try {
      const endSignOut = beginTeamHubSignOut();
      clearTeamHubQueries(queryClient);
      endSignOut();
      queryClient.setQueryData(teamHubIdentityQueryKey, {
        account: { id: "acct_2" },
      });
      queryClient.setQueryData(teamHubSessionQueryKey, {
        account_id: "acct_2",
        id: "s2",
      });

      const view2 = render(
        <StrictMode>
          <QueryClientProvider client={queryClient}>
            <MemoryRouter>
              <McpMissingDiagnosisHost
                redeliverRoomRun={vi.fn()}
                runStatuses={runStatuses}
                runtimePresentationEventsByRunStatusId={degradedEvents}
                tenantId="tenant_acme"
              />
            </MemoryRouter>
          </QueryClientProvider>
        </StrictMode>,
      );

      const sessionQuery = queryClient
        .getQueryCache()
        .find({ exact: true, queryKey: teamHubSessionQueryKey });
      expect(sessionQuery?.observers.length).toBeGreaterThan(0);

      act(() => {
        vi.advanceTimersByTime(300_001);
      });
      const sessionAfterGc = queryClient
        .getQueryCache()
        .find({ exact: true, queryKey: teamHubSessionQueryKey });
      expect(sessionAfterGc?.state.data).toEqual({
        account_id: "acct_2",
        id: "s2",
      });

      resolveAcct1();
      for (let i = 0; i < 6; i += 1) {
        await act(async () => {
          await Promise.resolve();
        });
      }
      view2.unmount();
      const sessionAfterUnmount = queryClient
        .getQueryCache()
        .find({ exact: true, queryKey: teamHubSessionQueryKey });
      expect(sessionAfterUnmount?.observers.length).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("retains 0 room map entries when visiting 100 degraded rooms without Retry and caps both entries and room map at <= 32 after 45 failures", async () => {
    // (a) Visiting 100 degraded rooms without clicking Retry leaves 0 entries AND 0 room map entries!
    const visitClient = new QueryClient();
    for (let i = 1; i <= 100; i += 1) {
      const rsId = `rs_visit_${i}`;
      const view = render(
        <StrictMode>
          <QueryClientProvider client={visitClient}>
            <MemoryRouter>
              <McpMissingDiagnosisHost
                redeliverRoomRun={vi.fn()}
                runStatuses={[
                  makeRunStatus({
                    id: rsId,
                    room_id: `room_visit_${i}`,
                    run_id: `run_visit_${i}`,
                  }),
                ]}
                runtimePresentationEventsByRunStatusId={{
                  [rsId]: [
                    {
                      event: {
                        mcp_diagnosis: {
                          retryable: true,
                          servers: [
                            {
                              display_name: "GitHub",
                              reason: "timeout",
                              retryable: true,
                              server_id: "github",
                            },
                          ],
                          settings_route: "/settings/services#mcp",
                          status: "degraded",
                        },
                        status: "working",
                        type: "status.changed",
                      },
                      event_ordinal: "1",
                      segment_id: `seg_visit_${i}`,
                    },
                  ],
                }}
                tenantId="tenant_acme"
              />
            </MemoryRouter>
          </QueryClientProvider>
        </StrictMode>,
      );
      expect(screen.getByTestId("mcp-missing-diagnosis-bar")).toBeVisible();
      view.unmount();
    }
    expect(getMcpRetryStoreEntryCountForTest(visitClient)).toBe(0);
    expect(getMcpRetryRoomMapSizeForTest(visitClient)).toBe(0);

    // (b) After 45 failed Retries across 45 rooms, BOTH failure entries AND room map are capped at <= 32!
    const failClient = new QueryClient();
    for (let i = 1; i <= 45; i += 1) {
      const rsId = `rs_cap_${i}`;
      const failing = vi.fn().mockRejectedValueOnce(
        new TeamHubError({
          code: "INTERNAL_ERROR",
          message: "Failed",
          status: 500,
        }),
      );
      const view = render(
        <StrictMode>
          <QueryClientProvider client={failClient}>
            <MemoryRouter>
              <McpMissingDiagnosisHost
                redeliverRoomRun={failing}
                runStatuses={[
                  makeRunStatus({
                    id: rsId,
                    room_id: `room_cap_${i}`,
                    run_id: `run_cap_${i}`,
                  }),
                ]}
                runtimePresentationEventsByRunStatusId={{
                  [rsId]: [
                    {
                      event: {
                        mcp_diagnosis: {
                          retryable: true,
                          servers: [
                            {
                              display_name: "GitHub",
                              reason: "start_failed",
                              retryable: true,
                              server_id: "github",
                            },
                          ],
                          settings_route: "/settings/services#mcp",
                          status: "degraded",
                        },
                        status: "working",
                        type: "status.changed",
                      },
                      event_ordinal: "1",
                      segment_id: `seg_cap_${i}`,
                    },
                  ],
                }}
                tenantId="tenant_acme"
              />
            </MemoryRouter>
          </QueryClientProvider>
        </StrictMode>,
      );
      fireEvent.click(screen.getByTestId("mcp-diagnosis-retry"));
      await waitFor(() => {
        expect(screen.getByTestId("mcp-diagnosis-retry-error")).toBeVisible();
      });
      view.unmount();
    }
    expect(getMcpRetryStoreEntryCountForTest(failClient)).toBeLessThanOrEqual(
      32,
    );
    expect(getMcpRetryRoomMapSizeForTest(failClient)).toBeLessThanOrEqual(32);
  });

  it("preserves Retry feedback for completed degraded Run A alongside older healthy Run B across all 4 transient event gap combinations (settled/pending x empty/omitted) in StrictMode", async () => {
    const olderHealthyB = makeRunStatus({
      created_at: "2026-12-26T09:50:00Z",
      id: "rs_comp_b",
      room_id: "room_comp_gap",
      run_id: "run_comp_b",
      status: "completed",
      updated_at: "2026-12-26T09:55:00Z",
    });
    const completedDegradedA = makeRunStatus({
      created_at: "2026-12-26T10:00:00Z",
      id: "rs_comp_a",
      room_id: "room_comp_gap",
      run_id: "run_comp_a",
      status: "completed",
      updated_at: "2026-12-26T10:01:00Z",
    });
    const healthyBEvents: readonly TeamHubRuntimePresentationEventRecord[] = [
      {
        event: {
          mcp_diagnosis: { retryable: false, servers: [], status: "healthy" },
          status: "working",
          type: "status.changed",
        },
        event_ordinal: "1",
        segment_id: "seg_comp_b",
      },
    ];
    const completedDegradedAEvents: readonly TeamHubRuntimePresentationEventRecord[] =
      [
        {
          event: {
            mcp_diagnosis: {
              retryable: true,
              servers: [
                {
                  display_name: "GitHub",
                  reason: "start_failed",
                  retryable: true,
                  server_id: "github",
                },
              ],
              settings_route: "/settings/services#mcp",
              status: "degraded",
            },
            status: "working",
            type: "status.changed",
          },
          event_ordinal: "1",
          segment_id: "seg_comp_a_1",
        },
        {
          event: {
            outcome: "completed",
            status: "stopped",
            type: "status.changed",
          },
          event_ordinal: "2",
          segment_id: "seg_comp_a_2",
        },
      ];

    for (const mode of ["settled", "pending"] as const) {
      for (const gapKind of ["empty-array", "omitted-key"] as const) {
        const queryClient = new QueryClient();
        let rejectPending!: (reason?: unknown) => void;
        const redeliver =
          mode === "settled"
            ? vi.fn().mockRejectedValueOnce(
                new TeamHubError({
                  code: "INTERNAL_ERROR",
                  message: "Settled error",
                  status: 500,
                }),
              )
            : vi.fn(
                () =>
                  new Promise<void>((_resolve, reject) => {
                    rejectPending = reject;
                  }),
              );

        const view = render(
          <StrictMode>
            <QueryClientProvider client={queryClient}>
              <MemoryRouter>
                <McpMissingDiagnosisHost
                  redeliverRoomRun={redeliver}
                  runStatuses={[olderHealthyB, completedDegradedA]}
                  runtimePresentationEventsByRunStatusId={{
                    rs_comp_a: completedDegradedAEvents,
                    rs_comp_b: healthyBEvents,
                  }}
                  tenantId="tenant_acme"
                />
              </MemoryRouter>
            </QueryClientProvider>
          </StrictMode>,
        );

        fireEvent.click(screen.getByTestId("mcp-diagnosis-retry"));
        if (mode === "settled") {
          await waitFor(() => {
            expect(
              screen.getByTestId("mcp-diagnosis-retry-error"),
            ).toHaveTextContent(
              "Something went wrong on the server. Try again.",
            );
          });
        } else {
          expect(screen.getByTestId("mcp-diagnosis-retry")).toBeDisabled();
        }

        // Transiently replace A's events with [] OR omit A's key from the map.
        const gapEvents: Record<
          string,
          readonly TeamHubRuntimePresentationEventRecord[]
        > =
          gapKind === "empty-array"
            ? { rs_comp_a: [], rs_comp_b: healthyBEvents }
            : { rs_comp_b: healthyBEvents };
        view.rerender(
          <StrictMode>
            <QueryClientProvider client={queryClient}>
              <MemoryRouter>
                <McpMissingDiagnosisHost
                  redeliverRoomRun={redeliver}
                  runStatuses={[olderHealthyB, completedDegradedA]}
                  runtimePresentationEventsByRunStatusId={gapEvents}
                  tenantId="tenant_acme"
                />
              </MemoryRouter>
            </QueryClientProvider>
          </StrictMode>,
        );
        expect(screen.queryByTestId("mcp-missing-diagnosis-bar")).toBeNull();

        if (mode === "pending") {
          await act(async () => {
            rejectPending(
              new TeamHubError({
                code: "INTERNAL_ERROR",
                message: "Pending rejected during gap",
                status: 500,
              }),
            );
            await Promise.resolve();
          });
        }

        // Restore identical events -> Retry feedback MUST still be intact!
        view.rerender(
          <StrictMode>
            <QueryClientProvider client={queryClient}>
              <MemoryRouter>
                <McpMissingDiagnosisHost
                  redeliverRoomRun={redeliver}
                  runStatuses={[olderHealthyB, completedDegradedA]}
                  runtimePresentationEventsByRunStatusId={{
                    rs_comp_a: completedDegradedAEvents,
                    rs_comp_b: healthyBEvents,
                  }}
                  tenantId="tenant_acme"
                />
              </MemoryRouter>
            </QueryClientProvider>
          </StrictMode>,
        );
        await waitFor(() => {
          expect(
            screen.getByTestId("mcp-diagnosis-retry-error"),
          ).toHaveTextContent("Something went wrong on the server. Try again.");
        });
        view.unmount();
      }
    }
  });

  it("supersedes omitted older Run A settled and pending Retry failures when a newer healthy Run C from the same agent and room replaces runStatuses in StrictMode", async () => {
    const olderDegradedA = makeRunStatus({
      created_at: "2026-12-26T10:00:00Z",
      id: "rs_old_a",
      room_id: "room_replace",
      run_id: "run_old_a",
      status: "active",
      updated_at: "2026-12-26T10:01:00Z",
    });
    const newerHealthyC = makeRunStatus({
      created_at: "2026-12-26T10:04:00Z",
      id: "rs_new_c",
      room_id: "room_replace",
      run_id: "run_new_c",
      status: "completed",
      updated_at: "2026-12-26T10:05:00Z",
    });
    const degradedAEvents: readonly TeamHubRuntimePresentationEventRecord[] = [
      {
        event: {
          mcp_diagnosis: {
            retryable: true,
            servers: [
              {
                display_name: "GitHub",
                reason: "timeout",
                retryable: true,
                server_id: "github",
              },
            ],
            settings_route: "/settings/services#mcp",
            status: "degraded",
          },
          status: "working",
          type: "status.changed",
        },
        event_ordinal: "1",
        segment_id: "seg_old_a",
      },
    ];
    const healthyCEvents: readonly TeamHubRuntimePresentationEventRecord[] = [
      {
        event: {
          outcome: "completed",
          status: "stopped",
          type: "status.changed",
        },
        event_ordinal: "1",
        segment_id: "seg_new_c",
      },
    ];

    for (const mode of ["settled", "pending"] as const) {
      const queryClient = new QueryClient();
      let rejectPending!: (reason?: unknown) => void;
      const redeliver =
        mode === "settled"
          ? vi.fn().mockRejectedValueOnce(
              new TeamHubError({
                code: "INTERNAL_ERROR",
                message: "Old settled failure",
                status: 500,
              }),
            )
          : vi.fn(
              () =>
                new Promise<void>((_resolve, reject) => {
                  rejectPending = reject;
                }),
            );

      const view = render(
        <StrictMode>
          <QueryClientProvider client={queryClient}>
            <MemoryRouter>
              <McpMissingDiagnosisHost
                redeliverRoomRun={redeliver}
                runStatuses={[olderDegradedA]}
                runtimePresentationEventsByRunStatusId={{
                  rs_old_a: degradedAEvents,
                }}
                tenantId="tenant_acme"
              />
            </MemoryRouter>
          </QueryClientProvider>
        </StrictMode>,
      );

      fireEvent.click(screen.getByTestId("mcp-diagnosis-retry"));
      if (mode === "settled") {
        await waitFor(() => {
          expect(screen.getByTestId("mcp-diagnosis-retry-error")).toBeVisible();
        });
      } else {
        expect(screen.getByTestId("mcp-diagnosis-retry")).toBeDisabled();
      }

      // Replace status collection with ONLY newer healthy Run C (omitting Run A!).
      view.rerender(
        <StrictMode>
          <QueryClientProvider client={queryClient}>
            <MemoryRouter>
              <McpMissingDiagnosisHost
                redeliverRoomRun={redeliver}
                runStatuses={[newerHealthyC]}
                runtimePresentationEventsByRunStatusId={{
                  rs_new_c: healthyCEvents,
                }}
                tenantId="tenant_acme"
              />
            </MemoryRouter>
          </QueryClientProvider>
        </StrictMode>,
      );
      expect(screen.queryByTestId("mcp-missing-diagnosis-bar")).toBeNull();

      if (mode === "pending") {
        await act(async () => {
          rejectPending(
            new TeamHubError({
              code: "INTERNAL_ERROR",
              message: "Late stale rejection",
              status: 500,
            }),
          );
          await Promise.resolve();
        });
      }

      // Replay Run A -> BOTH settled and pending stale failures MUST be suppressed!
      view.rerender(
        <StrictMode>
          <QueryClientProvider client={queryClient}>
            <MemoryRouter>
              <McpMissingDiagnosisHost
                redeliverRoomRun={redeliver}
                runStatuses={[olderDegradedA]}
                runtimePresentationEventsByRunStatusId={{
                  rs_old_a: degradedAEvents,
                }}
                tenantId="tenant_acme"
              />
            </MemoryRouter>
          </QueryClientProvider>
        </StrictMode>,
      );
      expect(screen.getByTestId("mcp-missing-diagnosis-bar")).toBeVisible();
      expect(screen.queryByTestId("mcp-diagnosis-retry-error")).toBeNull();
      expect(getMcpRetryStoreEntryCountForTest(queryClient)).toBe(0);
      view.unmount();
    }
  });

  it("guards MCP passive session QueryObserver binding against synchronous reentrancy during delayed Account 2 session hydration (1 -> 0 -> evicted) in StrictMode", async () => {
    const queryClient = new QueryClient({
      defaultOptions: {
        queries: { gcTime: 300_000, retry: false },
      },
    });
    const runStatuses = [
      makeRunStatus({
        id: "rs_pin_reentrant",
        room_id: "room_pin_reentrant",
        run_id: "run_pin_reentrant",
      }),
    ];
    const degradedEvents: Readonly<
      Record<string, readonly TeamHubRuntimePresentationEventRecord[]>
    > = {
      rs_pin_reentrant: [
        {
          event: {
            mcp_diagnosis: {
              retryable: true,
              servers: [
                {
                  display_name: "GitHub",
                  reason: "timeout",
                  retryable: true,
                  server_id: "github",
                },
              ],
              settings_route: "/settings/services#mcp",
              status: "degraded",
            },
            status: "working",
            type: "status.changed",
          },
          event_ordinal: "1",
          segment_id: "seg_pin_reentrant",
        },
      ],
    };

    queryClient.setQueryData(teamHubIdentityQueryKey, {
      account: { id: "acct_1" },
    });
    queryClient.setQueryData(teamHubSessionQueryKey, {
      account_id: "acct_1",
      id: "s1",
    });

    let resolveAcct1!: () => void;
    const redeliverAcct1 = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveAcct1 = resolve;
        }),
    );

    const view1 = render(
      <StrictMode>
        <QueryClientProvider client={queryClient}>
          <MemoryRouter>
            <McpMissingDiagnosisHost
              redeliverRoomRun={redeliverAcct1}
              runStatuses={runStatuses}
              runtimePresentationEventsByRunStatusId={degradedEvents}
              tenantId="tenant_acme"
            />
          </MemoryRouter>
        </QueryClientProvider>
      </StrictMode>,
    );
    fireEvent.click(screen.getByTestId("mcp-diagnosis-retry"));
    expect(redeliverAcct1).toHaveBeenCalledTimes(1);
    view1.unmount();

    vi.useFakeTimers({ shouldAdvanceTime: false });
    try {
      const endSignOut = beginTeamHubSignOut();
      clearTeamHubQueries(queryClient);
      endSignOut();

      // Seed ONLY Account 2 identity (NOT session yet!), mount, THEN hydrate session!
      queryClient.setQueryData(teamHubIdentityQueryKey, {
        account: { id: "acct_2" },
      });

      const view2 = render(
        <StrictMode>
          <QueryClientProvider client={queryClient}>
            <MemoryRouter>
              <McpMissingDiagnosisHost
                redeliverRoomRun={vi.fn()}
                runStatuses={runStatuses}
                runtimePresentationEventsByRunStatusId={degradedEvents}
                tenantId="tenant_acme"
              />
            </MemoryRouter>
          </QueryClientProvider>
        </StrictMode>,
      );

      act(() => {
        queryClient.setQueryData(teamHubSessionQueryKey, {
          account_id: "acct_2",
          id: "s2",
        });
      });

      const sessionQueryMounted = queryClient
        .getQueryCache()
        .find({ exact: true, queryKey: teamHubSessionQueryKey });
      // Strictly 1 observer (never 2 from synchronous reentrancy)!
      expect(sessionQueryMounted?.observers.length).toBe(1);

      resolveAcct1();
      for (let i = 0; i < 6; i += 1) {
        await act(async () => {
          await Promise.resolve();
        });
      }
      view2.unmount();

      const sessionQueryUnmounted = queryClient
        .getQueryCache()
        .find({ exact: true, queryKey: teamHubSessionQueryKey });
      expect(sessionQueryUnmounted?.observers.length).toBe(0);

      act(() => {
        vi.advanceTimersByTime(300_001);
      });
      expect(
        queryClient
          .getQueryCache()
          .find({ exact: true, queryKey: teamHubSessionQueryKey }),
      ).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it("synchronizes current run timestamp before recovery eviction so healthy B@10:15 never erases active A updated 10:10 -> 10:20 in the same render (settled & pending) in StrictMode", async () => {
    const degradedAEvents: readonly TeamHubRuntimePresentationEventRecord[] = [
      {
        event: {
          mcp_diagnosis: {
            retryable: true,
            servers: [
              {
                display_name: "GitHub",
                reason: "start_failed",
                retryable: true,
                server_id: "github",
              },
            ],
            settings_route: "/settings/services#mcp",
            status: "degraded",
          },
          status: "working",
          type: "status.changed",
        },
        event_ordinal: "1",
        segment_id: "seg_ts_a",
      },
    ];
    const healthyBEvents: readonly TeamHubRuntimePresentationEventRecord[] = [
      {
        event: {
          mcp_diagnosis: { retryable: false, servers: [], status: "healthy" },
          status: "working",
          type: "status.changed",
        },
        event_ordinal: "1",
        segment_id: "seg_ts_b",
      },
    ];

    for (const mode of ["settled", "pending"] as const) {
      const queryClient = new QueryClient();
      const runAAt1010 = makeRunStatus({
        created_at: "2026-12-26T10:00:00Z",
        id: "rs_ts_a",
        room_id: "room_ts_sync",
        run_id: "run_ts_a",
        status: "active",
        updated_at: "2026-12-26T10:10:00Z",
      });
      const runAAt1020 = makeRunStatus({
        created_at: "2026-12-26T10:00:00Z",
        id: "rs_ts_a",
        room_id: "room_ts_sync",
        run_id: "run_ts_a",
        status: "active",
        updated_at: "2026-12-26T10:20:00Z",
      });
      const healthyBAt1015 = makeRunStatus({
        created_at: "2026-12-26T10:12:00Z",
        id: "rs_ts_b",
        room_id: "room_ts_sync",
        run_id: "run_ts_b",
        status: "completed",
        updated_at: "2026-12-26T10:15:00Z",
      });

      let rejectPending!: (reason?: unknown) => void;
      const redeliver =
        mode === "settled"
          ? vi.fn().mockRejectedValueOnce(
              new TeamHubError({
                code: "INTERNAL_ERROR",
                message: "Fail A at 10:10",
                status: 500,
              }),
            )
          : vi.fn(
              () =>
                new Promise<void>((_resolve, reject) => {
                  rejectPending = reject;
                }),
            );

      const view = render(
        <StrictMode>
          <QueryClientProvider client={queryClient}>
            <MemoryRouter>
              <McpMissingDiagnosisHost
                redeliverRoomRun={redeliver}
                runStatuses={[runAAt1010]}
                runtimePresentationEventsByRunStatusId={{
                  rs_ts_a: degradedAEvents,
                }}
                tenantId="tenant_acme"
              />
            </MemoryRouter>
          </QueryClientProvider>
        </StrictMode>,
      );

      fireEvent.click(screen.getByTestId("mcp-diagnosis-retry"));
      if (mode === "settled") {
        await waitFor(() => {
          expect(
            screen.getByTestId("mcp-diagnosis-retry-error"),
          ).toHaveTextContent("Something went wrong on the server. Try again.");
        });
      } else {
        expect(screen.getByTestId("mcp-diagnosis-retry")).toBeDisabled();
      }

      // Single render: update A to 10:20 with identical diagnosis AND introduce healthy B@10:15!
      view.rerender(
        <StrictMode>
          <QueryClientProvider client={queryClient}>
            <MemoryRouter>
              <McpMissingDiagnosisHost
                redeliverRoomRun={redeliver}
                runStatuses={[healthyBAt1015, runAAt1020]}
                runtimePresentationEventsByRunStatusId={{
                  rs_ts_a: degradedAEvents,
                  rs_ts_b: healthyBEvents,
                }}
                tenantId="tenant_acme"
              />
            </MemoryRouter>
          </QueryClientProvider>
        </StrictMode>,
      );

      if (mode === "pending") {
        await act(async () => {
          rejectPending(
            new TeamHubError({
              code: "INTERNAL_ERROR",
              message: "Pending failure after 10:20 update",
              status: 500,
            }),
          );
          await Promise.resolve();
        });
      }

      await waitFor(() => {
        expect(
          screen.getByTestId("mcp-diagnosis-retry-error"),
        ).toHaveTextContent("Something went wrong on the server. Try again.");
      });
      view.unmount();
    }
  });

  it("requires affirmative healthy-event evidence before a completed replacement run C supersedes omitted failing Run A across all 4 settled/pending x empty/omitted cases (with affirmative positive control) in StrictMode", async () => {
    const degradedEvents = (
      segId: string,
    ): readonly TeamHubRuntimePresentationEventRecord[] => [
      {
        event: {
          mcp_diagnosis: {
            retryable: true,
            servers: [
              {
                display_name: "GitHub",
                reason: "timeout",
                retryable: true,
                server_id: "github",
              },
            ],
            settings_route: "/settings/services#mcp",
            status: "degraded",
          },
          status: "working",
          type: "status.changed",
        },
        event_ordinal: "1",
        segment_id: segId,
      },
    ];
    const degradedAEvents = degradedEvents("seg_p23_a");
    const degradedCEvents = degradedEvents("seg_p23_c");

    const runCDegraded = makeRunStatus({
      created_at: "2026-12-26T09:50:00Z",
      id: "rs_p23_c",
      room_id: "room_p23",
      run_id: "run_p23_c",
      status: "active",
      updated_at: "2026-12-26T09:55:00Z",
    });
    const runAFailing = makeRunStatus({
      created_at: "2026-12-26T10:00:00Z",
      id: "rs_p23_a",
      room_id: "room_p23",
      run_id: "run_p23_a",
      status: "active",
      updated_at: "2026-12-26T10:01:00Z",
    });
    const runCCompletedLater = makeRunStatus({
      created_at: "2026-12-26T09:50:00Z",
      id: "rs_p23_c",
      room_id: "room_p23",
      run_id: "run_p23_c",
      status: "completed",
      updated_at: "2026-12-26T10:05:00Z",
    });

    // 4/4 negative cases: C transitions to completed with [] or omitted events while A is omitted -> MUST preserve A's feedback!
    for (const mode of ["settled", "pending"] as const) {
      for (const gapKind of ["empty-array", "omitted-key"] as const) {
        const queryClient = new QueryClient();
        let rejectPending!: (reason?: unknown) => void;
        const redeliver =
          mode === "settled"
            ? vi.fn().mockRejectedValueOnce(
                new TeamHubError({
                  code: "INTERNAL_ERROR",
                  message: "A settled failure",
                  status: 500,
                }),
              )
            : vi.fn(
                () =>
                  new Promise<void>((_resolve, reject) => {
                    rejectPending = reject;
                  }),
              );

        const view = render(
          <StrictMode>
            <QueryClientProvider client={queryClient}>
              <MemoryRouter>
                <McpMissingDiagnosisHost
                  redeliverRoomRun={redeliver}
                  runStatuses={[runCDegraded, runAFailing]}
                  runtimePresentationEventsByRunStatusId={{
                    rs_p23_a: degradedAEvents,
                    rs_p23_c: degradedCEvents,
                  }}
                  tenantId="tenant_acme"
                />
              </MemoryRouter>
            </QueryClientProvider>
          </StrictMode>,
        );

        fireEvent.click(screen.getByTestId("mcp-diagnosis-retry"));
        if (mode === "settled") {
          await waitFor(() => {
            expect(
              screen.getByTestId("mcp-diagnosis-retry-error"),
            ).toBeVisible();
          });
        } else {
          expect(screen.getByTestId("mcp-diagnosis-retry")).toBeDisabled();
        }

        // Omit A while C transitions to completed with empty [] or omitted events!
        const gapMap: Record<
          string,
          readonly TeamHubRuntimePresentationEventRecord[]
        > = gapKind === "empty-array" ? { rs_p23_c: [] } : {};
        view.rerender(
          <StrictMode>
            <QueryClientProvider client={queryClient}>
              <MemoryRouter>
                <McpMissingDiagnosisHost
                  redeliverRoomRun={redeliver}
                  runStatuses={[runCCompletedLater]}
                  runtimePresentationEventsByRunStatusId={gapMap}
                  tenantId="tenant_acme"
                />
              </MemoryRouter>
            </QueryClientProvider>
          </StrictMode>,
        );
        expect(screen.queryByTestId("mcp-missing-diagnosis-bar")).toBeNull();

        if (mode === "pending") {
          await act(async () => {
            rejectPending(
              new TeamHubError({
                code: "INTERNAL_ERROR",
                message: "A pending failure during gap",
                status: 500,
              }),
            );
            await Promise.resolve();
          });
        }

        // Replay A -> BOTH settled and pending feedback MUST be preserved!
        view.rerender(
          <StrictMode>
            <QueryClientProvider client={queryClient}>
              <MemoryRouter>
                <McpMissingDiagnosisHost
                  redeliverRoomRun={redeliver}
                  runStatuses={[runCDegraded, runAFailing]}
                  runtimePresentationEventsByRunStatusId={{
                    rs_p23_a: degradedAEvents,
                    rs_p23_c: degradedCEvents,
                  }}
                  tenantId="tenant_acme"
                />
              </MemoryRouter>
            </QueryClientProvider>
          </StrictMode>,
        );
        await waitFor(() => {
          expect(
            screen.getByTestId("mcp-diagnosis-retry-error"),
          ).toHaveTextContent("Something went wrong on the server. Try again.");
        });
        view.unmount();
      }
    }

    // Positive control: when C has affirmative healthy-event evidence, A's stale failure IS suppressed!
    {
      const queryClient = new QueryClient();
      const redeliver = vi.fn().mockRejectedValueOnce(
        new TeamHubError({
          code: "INTERNAL_ERROR",
          message: "A failure before genuine recovery",
          status: 500,
        }),
      );
      const view = render(
        <StrictMode>
          <QueryClientProvider client={queryClient}>
            <MemoryRouter>
              <McpMissingDiagnosisHost
                redeliverRoomRun={redeliver}
                runStatuses={[runAFailing]}
                runtimePresentationEventsByRunStatusId={{
                  rs_p23_a: degradedAEvents,
                }}
                tenantId="tenant_acme"
              />
            </MemoryRouter>
          </QueryClientProvider>
        </StrictMode>,
      );
      fireEvent.click(screen.getByTestId("mcp-diagnosis-retry"));
      await waitFor(() => {
        expect(screen.getByTestId("mcp-diagnosis-retry-error")).toBeVisible();
      });

      view.rerender(
        <StrictMode>
          <QueryClientProvider client={queryClient}>
            <MemoryRouter>
              <McpMissingDiagnosisHost
                redeliverRoomRun={redeliver}
                runStatuses={[runCCompletedLater]}
                runtimePresentationEventsByRunStatusId={{
                  rs_p23_c: [
                    {
                      event: {
                        mcp_diagnosis: {
                          retryable: false,
                          servers: [],
                          status: "healthy",
                        },
                        status: "working",
                        type: "status.changed",
                      },
                      event_ordinal: "1",
                      segment_id: "seg_p23_healthy",
                    },
                  ],
                }}
                tenantId="tenant_acme"
              />
            </MemoryRouter>
          </QueryClientProvider>
        </StrictMode>,
      );
      expect(screen.queryByTestId("mcp-missing-diagnosis-bar")).toBeNull();

      view.rerender(
        <StrictMode>
          <QueryClientProvider client={queryClient}>
            <MemoryRouter>
              <McpMissingDiagnosisHost
                redeliverRoomRun={redeliver}
                runStatuses={[runAFailing]}
                runtimePresentationEventsByRunStatusId={{
                  rs_p23_a: degradedAEvents,
                }}
                tenantId="tenant_acme"
              />
            </MemoryRouter>
          </QueryClientProvider>
        </StrictMode>,
      );
      expect(screen.getByTestId("mcp-missing-diagnosis-bar")).toBeVisible();
      expect(screen.queryByTestId("mcp-diagnosis-retry-error")).toBeNull();
      view.unmount();
    }
  });

  it("synchronizes live run timestamps across split renders with empty or omitted events so older healthy B@10:15 never erases A updated 10:10 -> 10:20 (all 4 settled/pending x empty/omitted cases) in StrictMode", async () => {
    const degradedAEvents: readonly TeamHubRuntimePresentationEventRecord[] = [
      {
        event: {
          mcp_diagnosis: {
            retryable: true,
            servers: [
              {
                display_name: "GitHub",
                reason: "start_failed",
                retryable: true,
                server_id: "github",
              },
            ],
            settings_route: "/settings/services#mcp",
            status: "degraded",
          },
          status: "working",
          type: "status.changed",
        },
        event_ordinal: "1",
        segment_id: "seg_split_a",
      },
    ];
    const healthyBEvents: readonly TeamHubRuntimePresentationEventRecord[] = [
      {
        event: {
          mcp_diagnosis: { retryable: false, servers: [], status: "healthy" },
          status: "working",
          type: "status.changed",
        },
        event_ordinal: "1",
        segment_id: "seg_split_b",
      },
    ];
    const neutralRun = makeRunStatus({
      agent: {
        display_name: "Helper",
        id: "agent_neutral",
        kind: "agent",
      },
      created_at: "2026-12-26T09:55:00Z",
      id: "rs_split_neutral",
      room_id: "room_split_ts",
      run_id: "run_split_neutral",
      status: "active",
      updated_at: "2026-12-26T10:05:00Z",
    });
    const runAAt1010 = makeRunStatus({
      created_at: "2026-12-26T10:00:00Z",
      id: "rs_split_a",
      room_id: "room_split_ts",
      run_id: "run_split_a",
      status: "active",
      updated_at: "2026-12-26T10:10:00Z",
    });
    const runAAt1020 = makeRunStatus({
      created_at: "2026-12-26T10:00:00Z",
      id: "rs_split_a",
      room_id: "room_split_ts",
      run_id: "run_split_a",
      status: "active",
      updated_at: "2026-12-26T10:20:00Z",
    });
    const healthyBAt1015 = makeRunStatus({
      created_at: "2026-12-26T10:12:00Z",
      id: "rs_split_b",
      room_id: "room_split_ts",
      run_id: "run_split_b",
      status: "completed",
      updated_at: "2026-12-26T10:15:00Z",
    });

    for (const mode of ["settled", "pending"] as const) {
      for (const gapKind of ["empty-array", "omitted-key"] as const) {
        const queryClient = new QueryClient();
        let rejectPending!: (reason?: unknown) => void;
        const redeliver =
          mode === "settled"
            ? vi.fn().mockRejectedValueOnce(
                new TeamHubError({
                  code: "INTERNAL_ERROR",
                  message: "Split fail A@10:10",
                  status: 500,
                }),
              )
            : vi.fn(
                () =>
                  new Promise<void>((_resolve, reject) => {
                    rejectPending = reject;
                  }),
              );

        const view = render(
          <StrictMode>
            <QueryClientProvider client={queryClient}>
              <MemoryRouter>
                <McpMissingDiagnosisHost
                  redeliverRoomRun={redeliver}
                  runStatuses={[neutralRun, runAAt1010]}
                  runtimePresentationEventsByRunStatusId={{
                    rs_split_a: degradedAEvents,
                    rs_split_neutral: [],
                  }}
                  tenantId="tenant_acme"
                />
              </MemoryRouter>
            </QueryClientProvider>
          </StrictMode>,
        );

        fireEvent.click(screen.getByTestId("mcp-diagnosis-retry"));
        if (mode === "settled") {
          await waitFor(() => {
            expect(
              screen.getByTestId("mcp-diagnosis-retry-error"),
            ).toHaveTextContent(
              "Something went wrong on the server. Try again.",
            );
          });
        } else {
          expect(screen.getByTestId("mcp-diagnosis-retry")).toBeDisabled();
        }

        // Split render 1: update A to 10:20 with [] or omitted events while neutral run keeps Host mounted!
        const splitGapMap: Record<
          string,
          readonly TeamHubRuntimePresentationEventRecord[]
        > =
          gapKind === "empty-array"
            ? { rs_split_a: [], rs_split_neutral: [] }
            : { rs_split_neutral: [] };
        view.rerender(
          <StrictMode>
            <QueryClientProvider client={queryClient}>
              <MemoryRouter>
                <McpMissingDiagnosisHost
                  redeliverRoomRun={redeliver}
                  runStatuses={[neutralRun, runAAt1020]}
                  runtimePresentationEventsByRunStatusId={splitGapMap}
                  tenantId="tenant_acme"
                />
              </MemoryRouter>
            </QueryClientProvider>
          </StrictMode>,
        );
        expect(screen.queryByTestId("mcp-missing-diagnosis-bar")).toBeNull();

        // Split render 2: omit A and introduce older healthy B@10:15!
        view.rerender(
          <StrictMode>
            <QueryClientProvider client={queryClient}>
              <MemoryRouter>
                <McpMissingDiagnosisHost
                  redeliverRoomRun={redeliver}
                  runStatuses={[neutralRun, healthyBAt1015]}
                  runtimePresentationEventsByRunStatusId={{
                    rs_split_b: healthyBEvents,
                    rs_split_neutral: [],
                  }}
                  tenantId="tenant_acme"
                />
              </MemoryRouter>
            </QueryClientProvider>
          </StrictMode>,
        );

        if (mode === "pending") {
          await act(async () => {
            rejectPending(
              new TeamHubError({
                code: "INTERNAL_ERROR",
                message: "Split pending failure",
                status: 500,
              }),
            );
            await Promise.resolve();
          });
        }

        // Split render 3: replay A@10:20 -> BOTH settled and pending feedback MUST be preserved!
        view.rerender(
          <StrictMode>
            <QueryClientProvider client={queryClient}>
              <MemoryRouter>
                <McpMissingDiagnosisHost
                  redeliverRoomRun={redeliver}
                  runStatuses={[neutralRun, runAAt1020]}
                  runtimePresentationEventsByRunStatusId={{
                    rs_split_a: degradedAEvents,
                    rs_split_neutral: [],
                  }}
                  tenantId="tenant_acme"
                />
              </MemoryRouter>
            </QueryClientProvider>
          </StrictMode>,
        );
        await waitFor(() => {
          expect(
            screen.getByTestId("mcp-diagnosis-retry-error"),
          ).toHaveTextContent("Something went wrong on the server. Try again.");
        });
        view.unmount();
      }
    }
  });
});
