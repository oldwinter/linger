import { act, render, screen } from "@testing-library/react";
import { useEffect, useMemo, useRef } from "react";
import { MemoryRouter, useSearchParams } from "react-router";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { TenantFailedRoomRun } from "./use-room-activity";
import { openFailedRunActivityTab } from "./runtime-status/open-failed-run-activity-tab";
import {
  openPanelTabAndReveal,
  readPanelTabState,
  requestRoomPanelOpen,
} from "./task-sidebar/panel-tab-store";
import {
  PANEL_COLLECTION_TAB_TITLES,
  type PanelTabScope,
} from "./task-sidebar/panel-tab-types";
import { useRoomPanelSidebar } from "./use-room-panel-sidebar";

function SidebarHarness({
  accountId = "acct-1",
  autoRestorePinnedTasks = false,
  roomId,
  tenantId = "tenant-1",
}: {
  accountId?: string;
  autoRestorePinnedTasks?: boolean;
  roomId: string;
  tenantId?: string;
}) {
  const [searchParams, setSearchParams] = useSearchParams();
  const scope: PanelTabScope = useMemo(
    () => ({ accountId, roomId, tenantId }),
    [accountId, roomId, tenantId],
  );
  const { hasExplicitPanelIntent, openPanelTab, panelOpen, panelTabRevision } =
    useRoomPanelSidebar({
      profileOpen: false,
      scope,
      searchParams,
      setSearchParams,
    });

  // Mirrors room-surface.tsx autoRestoreTaskPanelRef behavior.
  const autoRestoreRef = useRef<string | null>(null);
  useEffect(() => {
    const scopeKey = `${accountId}:${tenantId}:${roomId}`;
    if (autoRestoreRef.current === scopeKey) return;
    autoRestoreRef.current = scopeKey;
    if (hasExplicitPanelIntent(scopeKey)) {
      return;
    }
    if (!autoRestorePinnedTasks) return;
    openPanelTab({
      kind: "agentTasks",
      title: PANEL_COLLECTION_TAB_TITLES.agentTasks,
    });
  }, [
    accountId,
    autoRestorePinnedTasks,
    hasExplicitPanelIntent,
    openPanelTab,
    roomId,
    searchParams,
    tenantId,
  ]);

  const tabState = useMemo(() => {
    void panelTabRevision;
    return readPanelTabState(scope);
  }, [panelTabRevision, scope]);
  const activeTab = tabState.activeTabId
    ? tabState.tabs[tabState.activeTabId]
    : undefined;

  return (
    <div>
      <output data-testid="panel-open">{String(panelOpen)}</output>
      <output data-testid="active-kind">{activeTab?.kind ?? "none"}</output>
      <output data-testid="active-run-id">
        {activeTab?.activityRunId ?? "none"}
      </output>
    </div>
  );
}

function makeFailedRun(
  overrides: Partial<TenantFailedRoomRun> = {},
): TenantFailedRoomRun {
  return {
    agent_actor_id: "actor-perf",
    agent_display_name: "Perf Engineer",
    attempt_count: 1,
    event_ordinal: 3,
    failed_at: "2026-12-15T10:00:00Z",
    room_id: "room-target",
    run_id: "local-run-123",
    ...overrides,
  };
}

describe("useRoomPanelSidebar external panel open coordination (#1535)", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  afterEach(() => {
    localStorage.clear();
  });

  it("opens the closed right panel on cross-room View logs navigation with the exact activityRunId", () => {
    const failedRun = makeFailedRun({
      room_id: "room-cross",
      run_id: "local-run-cross-1",
    });
    openFailedRunActivityTab({
      accountId: "acct-1",
      failedRun,
      tenantId: "tenant-1",
    });
    requestRoomPanelOpen("acct-1", "tenant-1", failedRun.room_id);

    render(
      <MemoryRouter>
        <SidebarHarness roomId="room-cross" />
      </MemoryRouter>,
    );

    expect(screen.getByTestId("panel-open")).toHaveTextContent("true");
    expect(screen.getByTestId("active-kind")).toHaveTextContent(
      "agentActivity",
    );
    expect(screen.getByTestId("active-run-id")).toHaveTextContent(
      "local-run-cross-1",
    );
  });

  it("immediately expands and refreshes the closed panel when clicking View logs in the same mounted room", () => {
    render(
      <MemoryRouter>
        <SidebarHarness roomId="room-same" />
      </MemoryRouter>,
    );
    expect(screen.getByTestId("panel-open")).toHaveTextContent("false");

    const failedRun = makeFailedRun({
      room_id: "room-same",
      run_id: "local-run-same-99",
    });
    act(() => {
      openFailedRunActivityTab({
        accountId: "acct-1",
        failedRun,
        tenantId: "tenant-1",
      });
      requestRoomPanelOpen("acct-1", "tenant-1", failedRun.room_id);
    });

    expect(screen.getByTestId("panel-open")).toHaveTextContent("true");
    expect(screen.getByTestId("active-kind")).toHaveTextContent(
      "agentActivity",
    );
    expect(screen.getByTestId("active-run-id")).toHaveTextContent(
      "local-run-same-99",
    );
  });

  it("keeps agentActivity focused instead of letting pinned agentTasks auto-restore steal focus", () => {
    const failedRun = makeFailedRun({
      room_id: "room-pinned",
      run_id: "local-run-pinned-7",
    });
    openFailedRunActivityTab({
      accountId: "acct-1",
      failedRun,
      tenantId: "tenant-1",
    });
    requestRoomPanelOpen("acct-1", "tenant-1", failedRun.room_id);

    render(
      <MemoryRouter>
        <SidebarHarness autoRestorePinnedTasks roomId="room-pinned" />
      </MemoryRouter>,
    );

    expect(screen.getByTestId("panel-open")).toHaveTextContent("true");
    expect(screen.getByTestId("active-kind")).toHaveTextContent(
      "agentActivity",
    );
    expect(screen.getByTestId("active-run-id")).toHaveTextContent(
      "local-run-pinned-7",
    );
  });

  it("reveals terminals tab when opened externally from Live Center", () => {
    render(
      <MemoryRouter>
        <SidebarHarness roomId="room-term" />
      </MemoryRouter>,
    );
    expect(screen.getByTestId("panel-open")).toHaveTextContent("false");

    act(() => {
      openPanelTabAndReveal(
        { accountId: "acct-1", roomId: "room-term", tenantId: "tenant-1" },
        {
          kind: "terminals",
          title: PANEL_COLLECTION_TAB_TITLES.terminals,
        },
      );
    });

    expect(screen.getByTestId("panel-open")).toHaveTextContent("true");
    expect(screen.getByTestId("active-kind")).toHaveTextContent("terminals");
  });
});
