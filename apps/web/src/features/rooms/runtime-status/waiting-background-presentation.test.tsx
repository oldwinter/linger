import { fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { AgentStreamingStatusDock } from "@/features/rooms/chat/agent-streaming-status-dock";
import type {
  TeamHubRunStatus,
  TeamHubRuntimePresentationEventRecord,
} from "@/features/teamhub/teamhub-types";
import { resetLanguageForTest, setLanguage, translate } from "@/i18n/language";
import zhCN from "@/i18n/locales/zh-CN.json";

import { RuntimeActivityPath } from "./runtime-activity-path-view";
import { runtimeFailureMessage } from "./runtime-failure-message";
import { projectRuntimeChatPresentation } from "./runtime-presentation-events";
import {
  WAITING_BACKGROUND_STALE_THRESHOLD_MS,
  buildWaitingBackgroundSummary,
  evaluateWaitingBackgroundElapsed,
  extractWaitingBackgroundTiming,
  waitingBackgroundCommandPreview,
  waitingBackgroundPrimaryLabel,
  waitingBackgroundUnresponsiveLabel,
} from "./waiting-background-presentation";

afterEach(() => {
  resetLanguageForTest();
});

function makeRecord(
  ordinal: string,
  event: TeamHubRuntimePresentationEventRecord["event"],
  createdAt?: string,
): TeamHubRuntimePresentationEventRecord {
  return {
    event,
    event_ordinal: ordinal,
    segment_id: "segment-1",
    ...(createdAt ? { created_at: createdAt } : {}),
  };
}

function makeRunStatus(
  overrides: Partial<TeamHubRunStatus> = {},
): TeamHubRunStatus {
  return {
    agent: {
      display_name: "Linger",
      id: "agent-1",
      kind: "agent",
    },
    created_at: "2026-12-20T15:16:15.000Z",
    id: "run-status-1",
    replied: false,
    revision: 1,
    room_id: "room-1",
    run_id: "local-run-1",
    status: "active",
    updated_at: "2026-12-20T15:20:00.000Z",
    visibility_kind: "starting",
    ...overrides,
  };
}

function projectedActivities(
  records: readonly TeamHubRuntimePresentationEventRecord[],
) {
  return projectRuntimeChatPresentation(records).items.flatMap((item) =>
    item.type === "status" ? (item.activities ?? []) : [],
  );
}

describe("waiting-background presentation helpers", () => {
  it("classifies open command activities separately from generic background work", async () => {
    const commandRecords = [
      makeRecord(
        "1",
        {
          activity_id: "act-cmd-1",
          content: [
            {
              content:
                "zsh -lc 'git -C /Users/alice/linger show 5315b7c8bc --stat && git status --short'",
              format: "code",
            },
          ],
          kind: "command",
          title: "run_command",
          type: "activity.started",
        },
        "2026-12-20T15:19:41.000Z",
      ),
      makeRecord(
        "2",
        { status: "waiting_background", type: "status.changed" },
        "2026-12-20T15:20:00.000Z",
      ),
    ];

    const summary = buildWaitingBackgroundSummary(
      projectedActivities(commandRecords),
      extractWaitingBackgroundTiming(commandRecords),
    );

    expect(summary.hasCommand).toBe(true);
    expect(summary.primaryActivityId).toBe("act-cmd-1");
    expect(waitingBackgroundPrimaryLabel(translate, summary)).toBe(
      "Waiting for background command",
    );
    expect(
      waitingBackgroundCommandPreview(translate, summary, "dock"),
    ).toContain("git -C ~/linger show");
    expect(summary.fullCommandTooltip).not.toContain("/Users/alice/");
    expect(summary.fullCommandTooltip).toContain("~/linger");

    await setLanguage("zh-CN");
    expect(waitingBackgroundPrimaryLabel(translate, summary)).toBe(
      zhCN.runtimeStatus.stateWaitingBackgroundCommand,
    );
  });

  it("falls back to generic background work when no open command activity exists", async () => {
    const workRecords = [
      makeRecord(
        "1",
        { status: "waiting_background", type: "status.changed" },
        "2026-12-20T15:20:00.000Z",
      ),
    ];

    const summary = buildWaitingBackgroundSummary(
      projectedActivities(workRecords),
      extractWaitingBackgroundTiming(workRecords),
    );

    expect(summary.hasCommand).toBe(false);
    expect(summary.primaryActivityId).toBeUndefined();
    expect(waitingBackgroundPrimaryLabel(translate, summary)).toBe(
      "Waiting for background work",
    );
    expect(
      waitingBackgroundCommandPreview(translate, summary, "dock"),
    ).toBeUndefined();

    await setLanguage("zh-CN");
    expect(waitingBackgroundPrimaryLabel(translate, summary)).toBe(
      zhCN.runtimeStatus.stateWaitingBackground,
    );
  });

  it("summarizes multiple open background commands with an extra count", async () => {
    const records = [
      makeRecord("1", {
        activity_id: "act-cmd-1",
        content: [{ content: "git fetch origin main", format: "code" }],
        kind: "command",
        title: "run_command",
        type: "activity.started",
      }),
      makeRecord("2", {
        activity_id: "act-cmd-2",
        content: [{ content: "pnpm test", format: "code" }],
        kind: "tool",
        title: "run_command",
        type: "activity.started",
      }),
      makeRecord("3", {
        status: "waiting_background",
        type: "status.changed",
      }),
    ];

    const summary = buildWaitingBackgroundSummary(
      projectedActivities(records),
      extractWaitingBackgroundTiming(records),
    );

    expect(summary.hasCommand).toBe(true);
    expect(summary.openActivities).toHaveLength(2);
    expect(waitingBackgroundCommandPreview(translate, summary, "dock")).toBe(
      "git fetch origin main (+1)",
    );

    await setLanguage("zh-CN");
    expect(waitingBackgroundCommandPreview(translate, summary, "dock")).toBe(
      "git fetch origin main（+1）",
    );
  });

  it("resets the silent clock when progress events arrive while waiting", () => {
    const records = [
      makeRecord(
        "1",
        {
          activity_id: "act-cmd-1",
          content: [{ content: "pnpm build", format: "code" }],
          kind: "command",
          title: "run_command",
          type: "activity.started",
        },
        "2026-12-20T15:20:00.000Z",
      ),
      makeRecord(
        "2",
        { status: "waiting_background", type: "status.changed" },
        "2026-12-20T15:20:10.000Z",
      ),
      makeRecord(
        "3",
        {
          activity_id: "act-cmd-1",
          detail: "compiling 60%",
          type: "activity.updated",
        },
        "2026-12-20T15:26:00.000Z",
      ),
    ];

    const timing = extractWaitingBackgroundTiming(records);
    expect(timing).toBeDefined();
    const summary = buildWaitingBackgroundSummary(
      projectedActivities(records),
      timing,
    );

    // 7 minutes after waiting started, only 1m10s since last output -> not stale
    const activeElapsed = evaluateWaitingBackgroundElapsed({
      nowMs: Date.parse("2026-12-20T15:27:10.000Z"),
      t: translate,
      timing,
    });
    expect(activeElapsed.waitedMs).toBe(7 * 60 * 1_000);
    expect(activeElapsed.silentMs).toBe(70 * 1_000);
    expect(activeElapsed.isStale).toBe(false);

    // 6 minutes after last output -> stale
    const staleElapsed = evaluateWaitingBackgroundElapsed({
      nowMs: Date.parse("2026-12-20T15:32:00.000Z"),
      staleThresholdMs: WAITING_BACKGROUND_STALE_THRESHOLD_MS,
      t: translate,
      timing,
    });
    expect(staleElapsed.isStale).toBe(true);
    expect(
      waitingBackgroundUnresponsiveLabel(
        translate,
        summary,
        staleElapsed.durationLabel,
      ),
    ).toContain("Background command unresponsive");
  });

  it("redacts credentials and tokens across dock, panel, and tooltip while keeping benign commands readable", () => {
    const cases: Array<{
      command: string;
      forbidden: string[];
      expectedInTooltip: string[];
    }> = [
      {
        command:
          "curl -H 'Authorization: Bearer header_secret_abc123' https://api.example.com/v1/runs",
        forbidden: ["header_secret_abc123"],
        expectedInTooltip: [
          "Authorization: Bearer [REDACTED]",
          "https://api.example.com/v1/runs",
        ],
      },
      {
        command:
          'curl -H "Authorization: Basic dXNlcjpwYXNzd29yZA==" https://api.example.com/v1/auth',
        forbidden: ["dXNlcjpwYXNzd29yZA=="],
        expectedInTooltip: [
          "Authorization: Basic [REDACTED]",
          "https://api.example.com/v1/auth",
        ],
      },
      {
        command: "printf 'Bearer bare_token_secret_456' | tee /tmp/out",
        forbidden: ["bare_token_secret_456"],
        expectedInTooltip: ["Bearer [REDACTED]"],
      },
      {
        command:
          "git clone https://alice:s3cr3tPass@github.com/org/private.git && curl http://urltoken999@internal.local/health",
        forbidden: ["alice:s3cr3tPass", "s3cr3tPass", "urltoken999"],
        expectedInTooltip: [
          "https://[REDACTED]@github.com/org/private.git",
          "http://[REDACTED]@internal.local/health",
        ],
      },
      {
        command: [
          "echo",
          "ghp_1234567890abcdef1234",
          "gho_1234567890abcdef1234",
          "ghu_1234567890abcdef1234",
          "ghs_1234567890abcdef1234",
          "ghr_1234567890abcdef1234",
          "github_pat_11AA_0123456789abcdef",
        ].join(" "),
        forbidden: [
          "ghp_1234567890abcdef1234",
          "gho_1234567890abcdef1234",
          "ghu_1234567890abcdef1234",
          "ghs_1234567890abcdef1234",
          "ghr_1234567890abcdef1234",
          "github_pat_11AA_0123456789abcdef",
        ],
        expectedInTooltip: ["echo [REDACTED]"],
      },
      {
        command: [
          "echo",
          "sk-1234567890abcdef",
          "sk-ant-api03-1234567890abcdef",
          "xoxb-1234567890-abcdef",
          "xoxp-1234567890-abcdef",
          "xapp-1-A123456-7890123-abcdef",
          "AIzaSyD1234567890abcdef1234567890abcdef",
          "AKIAIOSFODNN7EXAMPLE",
          "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTYifQ.sig1234567890",
        ].join(" "),
        forbidden: [
          "sk-1234567890abcdef",
          "sk-ant-api03-1234567890abcdef",
          "xoxb-1234567890-abcdef",
          "xoxp-1234567890-abcdef",
          "xapp-1-A123456-7890123-abcdef",
          "AIzaSyD1234567890abcdef1234567890abcdef",
          "AKIAIOSFODNN7EXAMPLE",
          "eyJhbGciOiJIUzI1NiJ9",
        ],
        expectedInTooltip: ["echo [REDACTED]"],
      },
      {
        command:
          "TOKEN=env1 API_KEY=env2 SECRET=env3 PASSWORD=env4 ACCESS_KEY=env5 cli --token cli1 --password 'cli 2'",
        forbidden: ["env1", "env2", "env3", "env4", "env5", "cli1", "cli 2"],
        expectedInTooltip: [
          "TOKEN=[REDACTED]",
          "API_KEY=[REDACTED]",
          "SECRET=[REDACTED]",
          "PASSWORD=[REDACTED]",
          "ACCESS_KEY=[REDACTED]",
          "--token [REDACTED]",
          "--password [REDACTED]",
        ],
      },
      {
        command:
          'curl "https://api.example.com/v1/export?token=qt1&api_key=qk2&access_token=qa3&limit=50"',
        forbidden: ["qt1", "qk2", "qa3"],
        expectedInTooltip: [
          "https://api.example.com/v1/export?token=[REDACTED]&api_key=[REDACTED]&access_token=[REDACTED]&limit=50",
        ],
      },
    ];

    for (const [index, entry] of cases.entries()) {
      const records = [
        makeRecord("1", {
          activity_id: `act-redacted-${index}`,
          content: [{ content: entry.command, format: "code" }],
          kind: "command",
          title: "run_command",
          type: "activity.started",
        }),
        makeRecord("2", {
          status: "waiting_background",
          type: "status.changed",
        }),
      ];
      const summary = buildWaitingBackgroundSummary(
        projectedActivities(records),
        extractWaitingBackgroundTiming(records),
      );
      const dockPreview =
        waitingBackgroundCommandPreview(translate, summary, "dock") ?? "";
      const panelPreview =
        waitingBackgroundCommandPreview(translate, summary, "panel") ?? "";
      const tooltip = summary.fullCommandTooltip ?? "";

      for (const secret of entry.forbidden) {
        expect(dockPreview).not.toContain(secret);
        expect(panelPreview).not.toContain(secret);
        expect(tooltip).not.toContain(secret);
      }
      for (const expected of entry.expectedInTooltip) {
        expect(tooltip).toContain(expected);
      }
    }

    // Benign commands keep full structure without false redaction.
    const benignRecords = [
      makeRecord("1", {
        activity_id: "act-benign",
        content: [
          {
            content:
              "git -C /Users/alice/linger show 5315b7c8bc --stat && git status --short",
            format: "code",
          },
        ],
        kind: "command",
        title: "run_command",
        type: "activity.started",
      }),
      makeRecord("2", {
        status: "waiting_background",
        type: "status.changed",
      }),
    ];
    const benignSummary = buildWaitingBackgroundSummary(
      projectedActivities(benignRecords),
      extractWaitingBackgroundTiming(benignRecords),
    );
    expect(benignSummary.fullCommandTooltip).toBe(
      "git -C ~/linger show 5315b7c8bc --stat && git status --short",
    );
    expect(benignSummary.fullCommandTooltip).not.toContain("[REDACTED]");
  });
});

describe("Waiting for background command UI integration", () => {
  it("renders command label, transitions to amber stale hint after threshold, and passes primary activityId on click", () => {
    const waitingAt = "2026-12-20T15:20:00.000Z";
    const normalNowMs = Date.parse("2026-12-20T15:22:00.000Z"); // 2 minutes silent
    const staleNowMs = Date.parse("2026-12-20T15:28:00.000Z"); // 8 minutes silent
    const records = [
      makeRecord(
        "1",
        {
          activity_id: "act-git-deadlock",
          content: [
            {
              content:
                "git -C /Users/demo/project show 5315b7c8bc --stat && git fetch origin",
              format: "code",
            },
          ],
          kind: "command",
          title: "run_command",
          type: "activity.started",
        },
        "2026-12-20T15:19:41.000Z",
      ),
      makeRecord(
        "2",
        { status: "waiting_background", type: "status.changed" },
        waitingAt,
      ),
    ];

    const onViewActivity = vi.fn();

    const { rerender } = render(
      <MemoryRouter>
        <AgentStreamingStatusDock
          now={normalNowMs}
          onViewActivity={onViewActivity}
          runStatuses={[makeRunStatus()]}
          runtimePresentationEventsByRunStatusId={{ "run-status-1": records }}
          waitingBackgroundStaleThresholdMs={5 * 60 * 1_000}
        />
      </MemoryRouter>,
    );

    const dock = within(screen.getByTestId("agent-streaming-status-dock"));
    expect(
      dock.getByText("Waiting for background command"),
    ).toBeInTheDocument();
    expect(dock.getByText(/git -C ~\/project show/)).toBeInTheDocument();
    expect(dock.queryByText(/unresponsive/i)).toBeNull();

    rerender(
      <MemoryRouter>
        <AgentStreamingStatusDock
          now={staleNowMs}
          onViewActivity={onViewActivity}
          runStatuses={[makeRunStatus()]}
          runtimePresentationEventsByRunStatusId={{ "run-status-1": records }}
          waitingBackgroundStaleThresholdMs={5 * 60 * 1_000}
        />
      </MemoryRouter>,
    );

    const staleHeading = dock.getByText(
      "Background command unresponsive (8m) — click Stop to cancel",
    );
    expect(staleHeading).toBeInTheDocument();
    expect(
      within(
        staleHeading.closest(".town-status-roll-in") as HTMLElement,
      ).getByText(/git -C ~\/project show/),
    ).toBeInTheDocument();

    fireEvent.click(dock.getByRole("button", { name: "Activity" }));
    expect(onViewActivity).toHaveBeenCalledWith(
      "run-status-1",
      {
        display_name: "Linger",
        id: "agent-1",
        kind: "agent",
      },
      "local-run-1",
      "act-git-deadlock",
    );
  });

  it("renders ZH-CN stale warning and locates the open command in RuntimeActivityPath", async () => {
    await setLanguage("zh-CN");
    const waitingAt = "2026-12-20T15:20:00.000Z";
    const nowMs = Date.parse("2026-12-20T15:28:00.000Z");
    const records = [
      makeRecord(
        "1",
        {
          activity_id: "act-git-deadlock",
          content: [
            {
              content:
                "git -C /Users/demo/project show 5315b7c8bc --stat && git fetch origin",
              format: "code",
            },
          ],
          kind: "command",
          title: "run_command",
          type: "activity.started",
        },
        "2026-12-20T15:19:41.000Z",
      ),
      makeRecord(
        "2",
        { status: "waiting_background", type: "status.changed" },
        waitingAt,
      ),
    ];

    render(
      <RuntimeActivityPath
        embedded
        now={nowMs}
        records={records}
        waitingBackgroundStaleThresholdMs={5 * 60 * 1_000}
      />,
    );

    expect(
      screen.getByText(
        zhCN.runtimeStatus.waitingBackgroundCommandUnresponsiveFor.replace(
          "{duration}",
          zhCN.runtimeStatus.elapsedMinutes.replace("{minutes}", "8"),
        ),
      ),
    ).toBeInTheDocument();

    // Clicking the locate chip inside the Activity Panel expands the open command row
    const locateButton = screen.getByRole("button", {
      name: zhCN.runtimeStatus.waitingBackgroundLocateCommand,
    });
    fireEvent.click(locateButton);

    const commandRow = document.querySelector(
      '[data-activity-id="act-git-deadlock"]',
    );
    expect(commandRow).not.toBeNull();
    expect(
      within(commandRow as HTMLElement).getByText(
        "git -C /Users/demo/project show 5315b7c8bc --stat && git fetch origin",
      ),
    ).toBeInTheDocument();
  });

  it("re-focuses external focusActivityId even after a local locate click", () => {
    const records = [
      makeRecord(
        "1",
        {
          activity_id: "act-cmd-a",
          content: [{ content: "git fetch origin main", format: "code" }],
          kind: "command",
          title: "run_command",
          type: "activity.started",
        },
        "2026-12-20T15:19:41.000Z",
      ),
      makeRecord(
        "2",
        {
          activity_id: "act-cmd-b",
          content: [
            { content: "pnpm test --filter @linger/web", format: "code" },
          ],
          kind: "command",
          title: "run_command",
          type: "activity.started",
        },
        "2026-12-20T15:19:45.000Z",
      ),
      makeRecord(
        "3",
        { status: "waiting_background", type: "status.changed" },
        "2026-12-20T15:20:00.000Z",
      ),
    ];

    const { rerender } = render(
      <RuntimeActivityPath
        embedded
        now={Date.parse("2026-12-20T15:21:00.000Z")}
        records={records}
      />,
    );

    // Click local locate (focuses primary act-cmd-a)
    fireEvent.click(
      screen.getByRole("button", {
        name: "Locate running command in Activity panel",
      }),
    );
    expect(
      within(
        document.querySelector('[data-activity-id="act-cmd-a"]') as HTMLElement,
      ).getByText("git fetch origin main"),
    ).toBeInTheDocument();

    // Now simulate clicking the dock to focus act-cmd-b externally
    rerender(
      <RuntimeActivityPath
        embedded
        focusActivityId="act-cmd-b"
        focusActivityNonce={1}
        now={Date.parse("2026-12-20T15:21:00.000Z")}
        records={records}
      />,
    );
    expect(
      within(
        document.querySelector('[data-activity-id="act-cmd-b"]') as HTMLElement,
      ).getByText("pnpm test --filter @linger/web"),
    ).toBeInTheDocument();
  });

  it("localizes waiting_background_timeout failure message in EN and ZH-CN", async () => {
    expect(
      runtimeFailureMessage(translate, {
        code: "waiting_background_timeout",
        runtime_type: "antigravity",
      }),
    ).toBe("A background command stopped responding and timed out.");

    await setLanguage("zh-CN");
    expect(
      runtimeFailureMessage(translate, {
        code: "waiting_background_timeout",
        runtime_type: "antigravity",
      }),
    ).toBe(zhCN.runtimeStatus.failureWaitingBackgroundTimeout);
  });
});
