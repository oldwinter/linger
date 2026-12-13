import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { describe, expect, it, vi } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubActor } from "@/features/teamhub/teamhub-types";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { panelTabKey, type PanelTab } from "./panel-tab-types";
import { TaskSidebar } from "./task-sidebar";

const codexActor: TeamHubActor = {
  id: "actor-codex",
  kind: "agent",
  display_name: "Codex",
  email: "codex@example.com",
  created_at: "2026-01-01T00:00:00Z",
  tenant_id: "tenant-1",
};

function threadTab(
  anchorMessageId: string,
  title: string,
  lastActivatedAt: number,
): PanelTab {
  return {
    id: panelTabKey("thread", { anchorMessageId }),
    kind: "thread",
    anchorMessageId,
    title,
    lastActivatedAt,
  };
}

function renderTaskSidebar(props: {
  activeTabId: string;
  onActiveChange?: (tabId: string) => void;
  onCloseTab?: (tabId: string) => void;
  onCollapse?: () => void;
  tabs: PanelTab[];
}) {
  const runtime = createTestTeamHubRuntime();
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <MemoryRouter>
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <TaskSidebar
            accountId="account-1"
            activeTabId={props.activeTabId}
            actors={[codexActor]}
            documents={[]}
            lastActivatedAt={Object.fromEntries(
              props.tabs.map((tab) => [tab.id, tab.lastActivatedAt]),
            )}
            mentionOptions={[]}
            onActiveChange={props.onActiveChange ?? vi.fn()}
            onCloseTab={props.onCloseTab ?? vi.fn()}
            onCollapse={props.onCollapse ?? vi.fn()}
            onCreate={vi.fn()}
            open
            roomId="room-1"
            roomMembers={[codexActor]}
            roomName="Engineering"
            tabs={props.tabs}
            tasksByMessageId={{}}
            tenantId="tenant-1"
          />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>
    </MemoryRouter>,
  );
}

describe("TaskSidebar tab context menu", () => {
  it("closes all other tabs from a tab context menu without collapsing the sidebar", () => {
    const onCollapse = vi.fn();
    const onCloseTab = vi.fn();
    const onActiveChange = vi.fn();
    const alpha = threadTab("msg-a", "Alpha task", 1);
    const beta = threadTab("msg-b", "Beta task", 2);
    const files: PanelTab = {
      id: "file:library",
      kind: "file",
      title: "Files",
      lastActivatedAt: 3,
    };
    renderTaskSidebar({
      activeTabId: alpha.id,
      onActiveChange,
      onCloseTab,
      onCollapse,
      tabs: [alpha, beta, files],
    });

    fireEvent.contextMenu(screen.getByRole("tab", { name: "Files" }), {
      clientX: 160,
      clientY: 28,
    });
    fireEvent.click(screen.getByRole("menuitem", { name: "Close other tabs" }));

    expect(onActiveChange).toHaveBeenCalledWith("file:library");
    expect(onCloseTab).toHaveBeenCalledTimes(2);
    expect(onCloseTab).toHaveBeenCalledWith(alpha.id);
    expect(onCloseTab).toHaveBeenCalledWith(beta.id);
    expect(onCollapse).not.toHaveBeenCalled();
  });

  it("dismisses an open tab context menu on Escape without closing the active tab", () => {
    const onCloseTab = vi.fn();
    const alpha = threadTab("msg-a", "Alpha task", 1);
    const beta = threadTab("msg-b", "Beta task", 2);
    renderTaskSidebar({
      activeTabId: alpha.id,
      onCloseTab,
      tabs: [alpha, beta],
    });

    fireEvent.contextMenu(screen.getByRole("tab", { name: "Beta task" }), {
      clientX: 140,
      clientY: 28,
    });
    expect(
      screen.getByRole("menu", { name: "Actions for Beta task" }),
    ).toBeVisible();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("menu")).toBeNull();
    expect(onCloseTab).not.toHaveBeenCalled();
  });
});
