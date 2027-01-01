import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import type { ReactElement } from "react";
import { MemoryRouter } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { defineGlobalProperty } from "@/test/global-properties";

import { NavigationDrawer } from "@/components/ui/navigation-drawer";
import {
  createDocumentTestRuntime,
  seedRoomUpload,
} from "@/test/document-scenarios";
import {
  acceptRoomMessages,
  createTestTeamHubRuntime,
} from "@/test/teamhub-test-runtime";
import type { TestRouteHandler } from "@/test/teamhub-test-server";
import { teamHubData } from "@/features/teamhub/teamhub-api";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { teamHubErrorResponse } from "@/test/teamhub-test-server";
import type {
  TeamHubActorRef,
  TeamHubDocument,
  TeamHubMessage,
  TeamHubRunStatus,
} from "@/features/teamhub/teamhub-types";

import { collectVoiceElements } from "../chat/voice-mode/voice-ui-bridge";
import { roomRunStatusesQueryKey } from "../room-queries";
import { openPanelTab, readPanelTabState } from "./panel-tab-store";
import { panelTabKey, type PanelTab } from "./panel-tab-types";
import type { PanelCreateChoice } from "./panel-tab-strip";
import { readPanelSidebarWidth } from "./panel-width";
import { RoomTaskSidebarImpl } from "./room-task-sidebar-impl";
import {
  threadTab,
  titles,
  taskFor,
  codex,
  codexActor,
  message,
  threadTestRuntime,
} from "./task-sidebar.fixtures";
import { TaskSidebar } from "./task-sidebar";

describe("TaskSidebar", () => {
  it.each([true, false])(
    "resolves file identity independently of the list and respects access (allowed=%s)",
    async (allowed) => {
      const runtime = createDocumentTestRuntime();
      acceptRoomMessages(runtime);

      const file = await seedRoomUpload(runtime, "uncached-voice-transcript", {
        file: new File(["# Transcript of this recording"], "transcript.md", {
          type: "text/markdown",
        }),
        representationFormat: "markdown",
      });
      const tab: PanelTab = {
        id: `file:${file.id}`,
        kind: "file",
        documentId: file.id,
        versionId: file.current_version!.id,
        title: file.title,
        lastActivatedAt: 1,
      };
      if (!allowed)
        runtime.server.on("GET", "/v0/documents/{documentId}", () =>
          teamHubErrorResponse(403, "FORBIDDEN", "Access revoked"),
        );
      await act(async () => {
        await import("./adapters/file-panel-tab");
        renderSidebar({
          runtime,
          tenantId: "tenant-northstar",
          roomId: "room-all",
          tabs: [tab],
          activeTabId: tab.id,
          documents: allowed ? [] : [file],
        });
      });
      if (allowed) {
        await waitFor(() =>
          expect(screen.getByTestId(`panel-tab-file-${file.id}`)).toBeVisible(),
        );
        expect(
          screen.queryByText("This file is no longer available"),
        ).not.toBeInTheDocument();
      } else {
        expect(await screen.findByRole("alert")).toHaveTextContent(
          "The file was removed or you no longer have access.",
        );
        expect(
          screen.queryByTestId(`panel-tab-file-${file.id}`),
        ).not.toBeInTheDocument();
      }
    },
  );

  beforeEach(() => {
    const store = new Map<string, string>();
    defineGlobalProperty(globalThis, "localStorage", {
      configurable: true,
      value: {
        get length() {
          return store.size;
        },
        clear() {
          store.clear();
        },
        getItem(key: string) {
          return store.get(key) ?? null;
        },
        key(index: number) {
          return [...store.keys()][index] ?? null;
        },
        removeItem(key: string) {
          store.delete(key);
        },
        setItem(key: string, value: string) {
          store.set(key, value);
        },
      } satisfies Storage,
    });
  });

  it("labels the panel and active tab", () => {
    renderSidebar({
      activeTabId: panelTabKey("thread", { anchorMessageId: "msg-b" }),
      tabs: [
        threadTab("msg-a", "Alpha task", 1),
        threadTab("msg-b", "Beta task", 2),
      ],
    });

    expect(
      screen.getByRole("complementary", { name: "Panel sidebar" }),
    ).toBeVisible();
    const tablist = screen.getByRole("tablist", { name: "Panel tabs" });
    expect(
      within(tablist).getByRole("tab", { name: /Beta task/ }),
    ).toHaveAttribute("aria-selected", "true");
  });

  it("keeps full button and voice names and guards unsaved edits in an icon-only macOS sidebar", async () => {
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
      function (this: HTMLElement) {
        return new DOMRect(
          0,
          0,
          this.classList.contains("panel-tab-scroll") ? 120 : 300,
          32,
        );
      },
    );
    const runtime = threadTestRuntime();
    runtime.server.on(
      "POST",
      "/v0/documents/{documentId}/recent-open",
      () => new Response(null, { status: 204 }),
    );
    const title = "quarterly-release-alpha.md";
    const file = await seedRoomUpload(runtime, "panel-alpha", {
      file: new File(["# Alpha\n\n- [ ] Pack maps"], title, {
        type: "text/markdown",
      }),
      representationFormat: "markdown",
    });
    const other = "quarterly-release-beta.md";
    const second = await seedRoomUpload(runtime, "panel-beta", {
      file: new File(["# Beta"], other, { type: "text/markdown" }),
      representationFormat: "markdown",
    });
    renderMacSidebar(runtime, [
      {
        kind: "file",
        documentId: second.id,
        title: other,
        previewCurrentVersion: true,
      },
      { kind: "file", documentId: file.id, title, previewCurrentVersion: true },
      { kind: "file", title: "Files" },
    ]);

    const strip = await screen.findByRole("group", { name: "Panel tabs" });
    expect(strip).toHaveAttribute("data-layout", "icon");
    const group = within(strip);
    const files = group.getByRole("button", { name: "Files", current: "page" });
    const doc = group.getByRole("button", { name: title, current: false });
    const beta = group.getByRole("button", { name: other, current: false });
    expect(group.queryByRole("tab")).toBeNull();
    for (const button of [doc, beta, files]) {
      expect(button.tabIndex).toBe(0);
      expect(button).not.toHaveAttribute("aria-selected");
      expect(button).not.toHaveAttribute("aria-pressed");
    }
    act(() => doc.focus());
    expect(doc).toHaveFocus();
    expect(files).toHaveAttribute("aria-current", "page");
    fireEvent.click(doc);
    expect(doc).toHaveFocus();
    expect(group.getAllByRole("button", { current: "page" })).toEqual([doc]);
    const region = screen.getByRole("region", { name: title });
    expect(doc).toHaveAttribute("aria-controls", region.id);
    expect(region).toHaveAttribute("aria-labelledby", doc.id);
    expect(region).toHaveAttribute("aria-label", title);
    const task = await within(region).findByTestId("md-task-checkbox");
    expect(collectVoiceElements()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          group: "Panel tabs",
          name: title,
          state: "current",
        }),
        expect.objectContaining({ group: "Panel tabs", name: other }),
        expect.objectContaining({ name: "Pack maps", within: title }),
      ]),
    );
    fireEvent.click(task);
    expect(task).toHaveAttribute("aria-checked", "true");
    fireEvent.click(beta);
    const betaRegion = screen.getByRole("region", { name: other });
    expect(beta).toHaveAttribute("aria-controls", betaRegion.id);
    expect(await within(betaRegion).findByText("Beta")).toBeVisible();
    expect(region).not.toBeVisible();
    fireEvent.click(doc);
    fireEvent.click(group.getByRole("button", { name: `Close ${title}` }));
    fireEvent.click(await screen.findByTestId("md-unsaved-continue"));
    expect(task).toHaveAttribute("aria-checked", "true");
    expect(region).toBeVisible();
    fireEvent.keyDown(doc, { key: "End" });
    expect(files).toHaveFocus();
    expect(group.getAllByRole("button", { current: "page" })).toEqual([files]);
    expect(region).not.toBeVisible();
    expect(screen.getByRole("region", { name: "Files" })).toBeVisible();
    fireEvent.click(group.getByRole("button", { name: "Close Files" }));
    expect(doc).toHaveFocus();
    expect(group.getByRole("button", { name: title, current: "page" })).toBe(
      doc,
    );
    expect(region).toBeVisible();
  });

  it("guards a reordered macOS draft when closing other views and discarding the last file", async () => {
    const runtime = threadTestRuntime();
    runtime.server.on(
      "POST",
      "/v0/documents/{documentId}/recent-open",
      () => new Response(null, { status: 204 }),
    );
    const title = "Checklist.md";
    const file = await seedRoomUpload(runtime, "panel-checklist", {
      file: new File(["- [ ] Pack maps"], title, { type: "text/markdown" }),
      representationFormat: "markdown",
    });
    renderMacSidebar(runtime, [
      { kind: "agentTasks", title: "Tasks" },
      { kind: "roomInfo", title: "Room info" },
      { kind: "file", documentId: file.id, title, previewCurrentVersion: true },
    ]);
    const strip = await screen.findByRole("group", { name: "Panel tabs" });
    const group = within(strip);
    const doc = group.getByRole("button", { name: title, current: "page" });
    const tasks = group.getByRole("button", { name: "Tasks" });
    const info = group.getByRole("button", { name: "Room info" });
    const task = await screen.findByTestId("md-task-checkbox");
    fireEvent.click(task);
    act(() => doc.focus());
    fireEvent.keyDown(doc, { altKey: true, key: "ArrowLeft", shiftKey: true });
    expect(doc).toHaveFocus();
    expect([...strip.querySelectorAll("[aria-controls]")]).toEqual([
      tasks,
      doc,
      info,
    ]);
    fireEvent.click(info);
    expect(info).toHaveAttribute("aria-current", "page");
    expect(task).not.toBeVisible();
    fireEvent.contextMenu(info);
    fireEvent.click(screen.getByRole("menuitem", { name: "Close other tabs" }));
    fireEvent.click(await screen.findByTestId("md-unsaved-continue"));
    expect(tasks).toBeVisible();
    expect(info).toBeVisible();
    expect(group.getAllByRole("button", { current: "page" })).toEqual([doc]);
    expect(task).toBeVisible();
    expect(task).toHaveAttribute("aria-checked", "true");
    fireEvent.keyDown(doc, { key: "F10", shiftKey: true });
    fireEvent.click(screen.getByRole("menuitem", { name: "Close tab" }));
    fireEvent.click(await screen.findByTestId("md-unsaved-discard"));
    await waitFor(() => expect(info).toHaveFocus());
    expect(doc).not.toBeInTheDocument();
    expect(strip).toHaveAttribute("role", "group");
    expect([...strip.querySelectorAll("[aria-controls]")]).toEqual([
      tasks,
      info,
    ]);
    expect(group.getAllByRole("button", { current: "page" })).toEqual([info]);
    const region = screen.getByRole("region", { name: "Room info" });
    expect(region).toBeVisible();
    expect(info).toHaveAttribute("aria-controls", region.id);
    expect(region).toHaveAttribute("aria-labelledby", info.id);
  });

  it("keeps the empty macOS launcher free of current views", async () => {
    renderMacSidebar(threadTestRuntime(), []);
    expect(await screen.findByTestId("panel-launcher")).toBeVisible();
    expect(screen.queryByRole("group", { name: "Panel tabs" })).toBeNull();
    expect(screen.queryByRole("tablist", { name: "Panel tabs" })).toBeNull();
    expect(screen.queryByRole("button", { current: "page" })).toBeNull();
  });

  it("switches between Terminals and Collaboration on macOS with no file open", async () => {
    renderMacSidebar(threadTestRuntime(), [
      { kind: "terminals", title: "Terminals" },
      { kind: "collaboration", title: "Collaboration" },
    ]);
    const strip = await screen.findByRole("group", { name: "Panel tabs" });
    const group = within(strip);
    const terminal = group.getByRole("button", { name: "Terminals" });
    const collab = group.getByRole("button", { name: "Collaboration" });
    expect(group.queryByRole("tab")).toBeNull();
    for (const button of [terminal, collab]) {
      expect(button.tabIndex).toBe(0);
      expect(button).not.toHaveAttribute("aria-selected");
      expect(button).not.toHaveAttribute("aria-pressed");
    }
    act(() => terminal.focus());
    expect(terminal).toHaveFocus();
    expect(group.getAllByRole("button", { current: "page" })).toEqual([collab]);
    fireEvent.click(terminal);
    expect(group.getAllByRole("button", { current: "page" })).toEqual([
      terminal,
    ]);
    const region = screen.getByRole("region", { name: "Terminals" });
    expect(terminal).toHaveAttribute("aria-controls", region.id);
    expect(region).toHaveAttribute("aria-labelledby", terminal.id);
    fireEvent.keyDown(terminal, { key: "ArrowRight" });
    expect(collab).toHaveFocus();
    expect(group.getAllByRole("button", { current: "page" })).toEqual([collab]);
    expect(region).not.toBeVisible();
    expect(screen.getByRole("region", { name: "Collaboration" })).toBeVisible();
  });

  it("keeps macOS focus and order when the first Files view opens and the last closes", async () => {
    renderMacSidebar(threadTestRuntime(), [
      { kind: "agentTasks", title: "Tasks" },
      { kind: "roomInfo", title: "Room info" },
    ]);
    const strip = await screen.findByRole("group", { name: "Panel tabs" });
    const group = within(strip);
    const info = group.getByRole("button", {
      name: "Room info",
      current: "page",
    });
    const tasks = group.getByRole("button", { name: "Tasks", current: false });
    const region = screen.getByRole("region", { name: "Room info" });
    expect(info).toHaveAttribute("aria-controls", region.id);
    fireEvent.click(screen.getByRole("button", { name: "Add panel view" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Files" }));
    expect(screen.getByRole("group", { name: "Panel tabs" })).toBe(strip);
    const files = group.getByRole("button", { name: "Files", current: "page" });
    await waitFor(() => expect(files).toHaveFocus());
    expect(group.getAllByRole("button", { current: "page" })).toEqual([files]);
    fireEvent.keyDown(files, { key: "ArrowLeft" });
    expect(info).toHaveFocus();
    expect(group.getAllByRole("button", { current: "page" })).toEqual([info]);
    expect(group.getByRole("button", { name: "Tasks" })).toBe(tasks);
    expect(screen.getByRole("region", { name: "Room info" })).toHaveAttribute(
      "aria-labelledby",
      info.id,
    );
    fireEvent.keyDown(info, {
      altKey: true,
      key: "ArrowRight",
      shiftKey: true,
    });
    expect(info).toHaveFocus();
    expect(group.getAllByRole("button", { current: "page" })).toEqual([info]);
    fireEvent.keyDown(info, { key: "Home" });
    expect(tasks).toHaveFocus();
    fireEvent.keyDown(tasks, { key: "ArrowRight" });
    expect(files).toHaveFocus();
    fireEvent.click(group.getByRole("button", { name: "Close Files" }));
    await waitFor(() => expect(info).toHaveFocus());
    expect(screen.getByRole("group", { name: "Panel tabs" })).toBe(strip);
    expect(group.getAllByRole("button", { current: "page" })).toEqual([info]);
    expect(screen.getByRole("region", { name: "Room info" })).toBe(region);
    expect(region).toBeVisible();
    expect(group.getByRole("button", { name: "Tasks", current: false })).toBe(
      tasks,
    );
    expect(tasks.tabIndex).toBe(0);
    expect(info).not.toHaveAttribute("aria-selected");
  });

  it.each(["win32", "linux", undefined])(
    "retains Files tabs with platform %s",
    (platform) => {
      if (platform)
        defineGlobalProperty(window, "lingerDesktop", { value: { platform } });
      else expect("lingerDesktop" in window).toBe(false);
      const tab: PanelTab = {
        kind: "file",
        id: "file:library",
        title: "Files",
        lastActivatedAt: 0,
      };
      renderSidebar({ activeTabId: tab.id, tabs: [tab] });
      const list = within(screen.getByRole("tablist", { name: "Panel tabs" }));
      const active = list.getByRole("tab", { name: tab.title, selected: true });
      expect(active).not.toHaveAttribute("aria-current");
      expect(screen.getByRole("tabpanel", { name: tab.title })).toBeVisible();
    },
  );

  it("keeps Thread body free of Room Files", () => {
    renderSidebar({
      activeTabId: panelTabKey("thread", { anchorMessageId: "msg-a" }),
      tabs: [threadTab("msg-a", "Alpha task", 1)],
    });

    expect(screen.getByLabelText("Reply in Thread")).toBeVisible();
    expect(screen.queryByText("Room Files")).toBeNull();
  });

  it("does not treat a hidden previous peer Agent Info tab as a missing message", async () => {
    const runtime = createDocumentTestRuntime();
    acceptRoomMessages(runtime);

    const tab: PanelTab = {
      actorId: "actor-previous-agent",
      id: panelTabKey("agentInfo", { actorId: "actor-previous-agent" }),
      kind: "agentInfo",
      lastActivatedAt: 1,
      title: "Agent · New Agent",
    };
    renderSidebar({
      activeTabId: tab.id,
      directPeer: codex,
      roomId: "room-all",
      runtime,
      tabs: [tab],
      tenantId: "tenant-northstar",
    });

    expect(screen.queryByText("This message no longer exists")).toBeNull();
    expect(screen.queryByText("Setting up Agent")).toBeNull();
    const info = await screen.findByLabelText("Agent info");
    expect(within(info).queryByRole("button", { name: "Activity" })).toBeNull();
    expect(within(info).getByRole("heading", { name: "Codex" })).toBeVisible();
    expect(within(info).getByRole("tab", { name: "Details" })).toBeVisible();
  });

  it("mounts Message activity inside Agent Info", async () => {
    const runtime = createDocumentTestRuntime();
    acceptRoomMessages(runtime);

    const onAgentInfoActivityChange = vi.fn();
    const infoTab: PanelTab = {
      actorId: "actor-codex",
      anchorMessageId: "msg-a",
      id: panelTabKey("agentInfo", { actorId: "actor-codex" }),
      kind: "agentInfo",
      lastActivatedAt: 1,
      title: "Agent · Codex",
    };
    renderSidebar({
      activeTabId: infoTab.id,
      onAgentInfoActivityChange,
      roomId: "room-all",
      roomMessages: [
        {
          ...message("msg-a", "Agent response"),
          room_id: "room-all",
          tenant_id: "tenant-northstar",
        },
      ],
      runtime,
      tabs: [infoTab],
      tenantId: "tenant-northstar",
    });

    expect(
      await screen.findByRole("tab", { name: /Agent · Codex/ }),
    ).toHaveAttribute("aria-selected", "true");
    expect(
      screen.queryByRole("tab", { name: /Codex activity/ }),
    ).not.toBeInTheDocument();
    expect(screen.getByTestId("message-activities-panel")).toBeVisible();
    expect(screen.getByText("Codex activities")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Back to Agent info" }));
    expect(onAgentInfoActivityChange).toHaveBeenCalledWith("actor-codex");
  });

  it("loads published live activity inside Agent Info before a formal Message exists", async () => {
    const runtime = createDocumentTestRuntime();
    acceptRoomMessages(runtime);

    const infoTab: PanelTab = {
      activityRunStatusId: "run-status-checklist-review",
      actorId: "actor-codex",
      id: panelTabKey("agentInfo", { actorId: "actor-codex" }),
      kind: "agentInfo",
      lastActivatedAt: 1,
      title: "Agent · Codex",
    };
    renderSidebar({
      activeTabId: infoTab.id,
      roomId: "room-all",
      runtime,
      tabs: [infoTab],
      tenantId: "tenant-northstar",
    });

    expect(
      await screen.findByTestId("agent-live-activity-panel"),
    ).toBeVisible();
    expect(
      await screen.findByRole("list", { name: "Activity log" }),
    ).toBeVisible();
    expect(screen.queryByText("Thinking")).not.toBeInTheDocument();
    expect(screen.getByText("Review the remaining client risks")).toBeVisible();
    expect(screen.queryByText("Composing a response")).not.toBeInTheDocument();
    expect(
      screen.queryByText("Generating response text"),
    ).not.toBeInTheDocument();
    const searchToggle = screen.getByRole("button", { name: /Searched/ });
    expect(searchToggle).toBeVisible();
    expect(searchToggle).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(searchToggle);
    expect(searchToggle).toHaveAttribute("aria-expanded", "true");
    expect(screen.queryByText("COMMAND")).not.toBeInTheDocument();
    expect(screen.queryByText("Current activity")).not.toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Back to Agent info" }),
    ).toBeVisible();
    expect(
      screen.queryByRole("tab", { name: /Codex activity/ }),
    ).not.toBeInTheDocument();
    expect(screen.getByRole("tab", { name: /Agent · Codex/ })).toBeVisible();
  });

  it.each([true, false])(
    "exits Activity only when its source Thread is closed (linked=%s)",
    async (linked) => {
      const runtime = createDocumentTestRuntime();
      acceptRoomMessages(runtime);
      const source = {
        ...threadTab("msg-a", "Alpha task", 1),
        anchorMessageId: linked ? "msg-a" : undefined,
      };
      const activity: PanelTab = {
        id: "agentInfo:actor-codex",
        kind: "agentInfo",
        actorId: "actor-codex",
        title: "Codex",
        lastActivatedAt: 2,
        activityRunId: "thread-run",
        activityRoomId: "thread-room",
        anchorMessageId: linked ? "msg-a" : undefined,
      };
      const onCloseTab = vi.fn();
      const onAgentInfoActivityChange = vi.fn();
      renderSidebar({
        runtime,
        tenantId: "tenant-northstar",
        roomId: "room-all",
        tabs: [source, activity],
        activeTabId: activity.id,
        onCloseTab,
        onAgentInfoActivityChange,
      });
      const ev = new MouseEvent("auxclick", { bubbles: true, button: 1 });
      fireEvent(await screen.findByRole("tab", { name: "Alpha task" }), ev);
      if (linked)
        expect(onAgentInfoActivityChange).toHaveBeenCalledWith("actor-codex");
      else expect(onAgentInfoActivityChange).not.toHaveBeenCalled();
      expect(onCloseTab).toHaveBeenCalledWith(source.id);
    },
  );

  it.each(["agentActivity", "agentInfo"] as const)(
    "follows a new Thread Run when its %s tab becomes visible and keeps the source Message selected",
    async (kind) => {
      const runtime = createDocumentTestRuntime();
      acceptRoomMessages(runtime);
      const scope = {
        accountId: "account-jenny",
        roomId: "room-all",
        tenantId: "tenant-northstar",
      };
      const { room: thread } = await teamHubData(
        runtime.client.api.POST(
          "/v0/rooms/{roomId}/messages/{messageId}/thread",
          {
            params: { path: { roomId: scope.roomId, messageId: "message-2" } },
          },
        ),
      );
      const first: TeamHubRunStatus = {
        id: "first-status",
        run_id: "first-run",
        room_id: thread.id,
        agent: {
          id: codex.id,
          kind: "agent",
          display_name: codex.display_name,
        },
        status: "active",
        replied: false,
        revision: 1,
        created_at: "2026-10-20T00:00:00Z",
        updated_at: "2026-10-20T00:00:00Z",
      };
      const next = {
        ...first,
        id: "next-status",
        run_id: "next-run",
        created_at: "2026-10-20T00:01:00Z",
      };
      runtime.seed.runStatusesByRoom.set(thread.id, [first, next]);
      runtime.seed.runtimePresentationEventsByRunStatusId.set(next.id, [
        {
          event_ordinal: "1",
          segment_id: "segment-2",
          event: {
            type: "status.changed",
            status: "thinking",
            title: "Checking the revised file",
          },
        },
      ]);
      const { activeTabId } = openPanelTab(scope, {
        kind,
        actorId: first.agent.id,
        activityRoomId: thread.id,
        activityRunId: first.run_id,
        activityRunStatusId: first.id,
        anchorMessageId: "message-2",
        title: "Codex",
      });
      const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });
      const threadRuns = roomRunStatusesQueryKey(scope.tenantId, thread.id);
      queryClient.setQueryData(threadRuns, {
        livePublishers: 1,
        items: [first],
      });
      const onActiveMessageChange = vi.fn();
      const sidebar = (visible: boolean) =>
        wrapSidebar(
          <RoomTaskSidebarImpl
            {...scope}
            onActiveMessageChange={onActiveMessageChange}
            onCollapse={vi.fn()}
            onOpenProfile={vi.fn()}
            panelVisible={visible}
            roomName="Product"
          />,
          runtime,
          queryClient,
        );
      const { rerender } = render(sidebar(true));
      const panel = await screen.findByTestId("agent-live-activity-panel");
      expect(panel).toHaveAttribute("data-run-id", first.run_id);
      rerender(sidebar(false));
      expect(panel).toHaveAttribute("hidden");
      act(() => {
        queryClient.setQueryData(threadRuns, {
          livePublishers: 1,
          items: [{ ...first, status: "completed" }, next],
        });
      });
      rerender(sidebar(false));
      expect(readPanelTabState(scope).tabs[activeTabId!]?.activityRunId).toBe(
        first.run_id,
      );

      rerender(sidebar(true));
      await waitFor(() =>
        expect(panel).toHaveAttribute("data-run-id", next.run_id),
      );
      expect(
        await within(panel).findByText("Checking the revised file"),
      ).toBeVisible();
      expect(readPanelTabState(scope).tabs[activeTabId!]).toMatchObject({
        activityRoomId: thread.id,
        activityRunId: next.run_id,
        activityRunStatusId: next.id,
        anchorMessageId: "message-2",
      });
      expect(onActiveMessageChange).not.toHaveBeenCalled();
    },
  );

  it("reads a Thread Activity from its selected Room rather than the parent Room", async () => {
    const runtime = createDocumentTestRuntime();
    acceptRoomMessages(runtime);
    const sourceRunStatus = (
      await runtime.client.listRoomRunStatuses("room-all")
    ).items[0]!;
    const listRunStatuses = vi
      .spyOn(runtime.client, "listRoomRuntimePresentationRuns")
      .mockResolvedValue({
        items: [
          {
            ...sourceRunStatus,
            id: "thread-run-status",
            run_id: "thread-run",
            room_id: "thread-room",
            agent: { id: "actor-codex", kind: "agent", display_name: "Codex" },
            status: "completed",
          },
        ],
      });
    const listEvents = vi.fn<TestRouteHandler>(() => ({
      has_more: false,
      items: [],
      published_through_ordinal: "0",
    }));
    runtime.server.on(
      "GET",
      "/v0/rooms/{roomId}/runs/{runId}/runtime-presentation-events",
      listEvents,
    );
    const infoTab: PanelTab = {
      activityRunId: "thread-run",
      activityRoomId: "thread-room",
      actorId: "actor-codex",
      id: "agentInfo:actor-codex",
      kind: "agentInfo",
      lastActivatedAt: 1,
      title: "Codex",
    };
    renderSidebar({
      activeTabId: infoTab.id,
      roomId: "room-all",
      runtime,
      tabs: [infoTab],
      tenantId: "tenant-northstar",
    });
    await waitFor(() => expect(listEvents).toHaveBeenCalled());
    expect(listRunStatuses).toHaveBeenCalledWith(
      "thread-room",
      [],
      "thread-run",
    );
    expect(
      listEvents.mock.calls.every(
        ([request]) =>
          request.params.roomId === "thread-room" &&
          request.params.runId === "thread-run-status",
      ),
    ).toBe(true);
  });

  it("renders structured terminal failure diagnostics instead of No activity yet when a failed Run recorded zero events", async () => {
    const runtime = createDocumentTestRuntime();
    acceptRoomMessages(runtime);
    vi.spyOn(
      runtime.client,
      "listRoomRuntimePresentationRuns",
    ).mockResolvedValue({
      items: [
        {
          agent: { id: "actor-codex", kind: "agent", display_name: "Codex" },
          attempt_count: 2,
          created_at: "2026-12-09T11:19:00Z",
          failure: {
            code: "computer_unavailable",
            detail: "Local Computer daemon offline",
            runtime_type: "codex",
          },
          finished_at: "2026-12-09T11:20:00Z",
          id: "run-early-fail",
          replied: false,
          revision: 0,
          room_id: "room-all",
          run_id: "run-early-fail",
          status: "aborted",
          updated_at: "2026-12-09T11:20:00Z",
          visibility_kind: "background_routine",
        },
      ],
    });
    runtime.server.on(
      "GET",
      "/v0/rooms/{roomId}/runs/{runId}/runtime-presentation-events",
      () => ({
        has_more: false,
        items: [],
        published_through_ordinal: "0",
      }),
    );
    const infoTab: PanelTab = {
      activityRunId: "run-early-fail",
      activityRoomId: "room-all",
      actorId: "actor-codex",
      id: panelTabKey("agentActivity", { actorId: "actor-codex" }),
      kind: "agentActivity",
      lastActivatedAt: 1,
      title: "Codex",
    };
    renderSidebar({
      activeTabId: infoTab.id,
      roomId: "room-all",
      runtime,
      tabs: [infoTab],
      tenantId: "tenant-northstar",
    });

    const fallback = await screen.findByTestId(
      "agent-activity-terminal-fallback",
    );
    expect(fallback).toHaveTextContent(
      "This run stopped before recording any activity steps.",
    );
    expect(fallback).toHaveTextContent("Its computer wasn't available.");
    expect(fallback).toHaveTextContent("codex · computer_unavailable");
    expect(fallback).toHaveTextContent("Local Computer daemon offline");
    expect(fallback).toHaveTextContent("run-early-fail");
    expect(fallback).toHaveTextContent("Scheduled Automation");
    expect(screen.queryByText("No activity yet")).toBeNull();
  });

  it("loads earlier Thread activity on request", async () => {
    const runtime = createDocumentTestRuntime();
    acceptRoomMessages(runtime);
    const list = vi.fn<TestRouteHandler>(({ query }) => ({
      items: [],
      snapshot_room_seq: 1,
      page: query.get("cursor")
        ? { has_more: false }
        : { has_more: true, next_cursor: "older" },
    }));
    runtime.server.on("GET", "/v0/rooms/{roomId}/messages", list);
    const tab: PanelTab = {
      id: "agentActivity:actor-codex",
      kind: "agentActivity",
      actorId: "actor-codex",
      activityRoomId: "thread-room",
      lastActivatedAt: 1,
      title: "Activity · Codex",
    };
    renderSidebar({
      runtime,
      tabs: [tab],
      activeTabId: tab.id,
      roomId: "room-all",
      tenantId: "tenant-northstar",
    });
    expect(
      screen.getByRole("tab", { name: "Activity · Codex" }),
    ).toHaveTextContent("Codex");
    expect(
      screen.getByRole("tab", { name: "Activity · Codex" }),
    ).not.toHaveTextContent("Activity ·");
    fireEvent.click(
      await screen.findByRole("button", { name: "Load earlier activity" }),
    );
    await waitFor(() =>
      expect(
        list.mock.calls.some(
          ([request]) =>
            request.params.roomId === "thread-room" &&
            request.query.get("cursor") === "older",
        ),
      ).toBe(true),
    );
    await waitFor(() =>
      expect(
        screen.queryByRole("button", { name: "Load earlier activity" }),
      ).toBeNull(),
    );
  });

  it("offers a retry when Thread activity history fails to load", async () => {
    const runtime = createDocumentTestRuntime();
    acceptRoomMessages(runtime);
    runtime.server.on(
      "GET",
      "/v0/rooms/{roomId}/messages",
      vi
        .fn<TestRouteHandler>()
        .mockImplementationOnce(() => {
          throw new Error("offline");
        })
        .mockImplementation(() => ({
          items: [],
          page: { has_more: false },
          snapshot_room_seq: 1,
        })),
    );
    const tab: PanelTab = {
      id: "agentActivity:actor-codex",
      kind: "agentActivity",
      actorId: "actor-codex",
      activityRoomId: "thread-room",
      lastActivatedAt: 1,
      title: "Activity · Codex",
    };
    renderSidebar({
      runtime,
      tabs: [tab],
      activeTabId: tab.id,
      roomId: "room-all",
      tenantId: "tenant-northstar",
    });
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Activity history could not be loaded",
    );
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(
      await screen.findByLabelText("Agent activity history"),
    ).toBeVisible();
  });

  it.each([
    ["agentActivity", "thread"],
    ["agentInfo", "thread"],
    ["agentActivity", "parent"],
    ["agentInfo", "parent"],
  ] as const)(
    "shows the published %s reply body from its selected %s Room",
    async (kind, surface) => {
      const runtime = createDocumentTestRuntime();
      acceptRoomMessages(runtime);
      const parentRoomId = "room-all";
      const parentPage = await teamHubData(
        runtime.client.api.GET("/v0/rooms/{roomId}/messages", {
          params: { path: { roomId: parentRoomId } },
        }),
      );
      const sourceReply = parentPage.items.find(
        (item) => item.id === "message-2",
      )!;
      const sourceRunStatus = (
        await runtime.client.listRoomRunStatuses(parentRoomId)
      ).items.find((item) => item.id === "run-status-checklist-review")!;
      const sourceEvents = await teamHubData(
        runtime.client.api.GET(
          "/v0/rooms/{roomId}/runs/{runId}/runtime-presentation-events",
          {
            params: {
              path: { roomId: parentRoomId, runId: sourceRunStatus.id },
              query: { after: "0", limit: 200 },
            },
          },
        ),
      );
      const activityRoomId =
        surface === "thread"
          ? (
              await teamHubData(
                runtime.client.api.POST(
                  "/v0/rooms/{roomId}/messages/{messageId}/thread",
                  {
                    params: {
                      path: { roomId: parentRoomId, messageId: sourceReply.id },
                    },
                  },
                ),
              )
            ).room.id
          : parentRoomId;
      const publishedReply =
        surface === "thread"
          ? {
              ...sourceReply,
              id: "published-thread-reply",
              room_id: activityRoomId,
              raw_message:
                "The Thread Agent completed its review and published this reply.",
              segments: [
                {
                  type: "text" as const,
                  content:
                    "The Thread Agent completed its review and published this reply.",
                },
              ],
            }
          : sourceReply;
      const runStatus = {
        ...sourceRunStatus,
        id: "selected-run-status",
        run_id: "selected-run",
        room_id: activityRoomId,
      };
      const records = sourceEvents.items.map((record) =>
        record.event.type === "presentation.output_created"
          ? {
              ...record,
              message_id: publishedReply.id,
              event: { ...record.event, output_id: publishedReply.id },
            }
          : record,
      );
      vi.spyOn(
        runtime.client,
        "listRoomRuntimePresentationRuns",
      ).mockResolvedValue({ items: [runStatus] });
      runtime.server.on(
        "GET",
        "/v0/rooms/{roomId}/runs/{runId}/runtime-presentation-events",
        ({ query }) => ({
          has_more: false,
          items: records.filter(
            (record) =>
              BigInt(record.event_ordinal) > BigInt(query.get("after") ?? "0"),
          ),
          published_through_ordinal: sourceEvents.published_through_ordinal,
        }),
      );
      // A second runtime on the same seed answers every other Message read.
      const seeded = createTestTeamHubRuntime(runtime.seed);
      // This Agent output is already persisted in the selected Room. Declare
      // both read boundaries so Activity may reuse history or read its output.
      runtime.server
        .on("GET", "/v0/rooms/{roomId}/messages", ({ params, request }) =>
          surface === "thread" && params.roomId === activityRoomId
            ? {
                items: [publishedReply],
                page: { has_more: false },
                snapshot_room_seq: 1,
              }
            : seeded.server.fetch(request),
        )
        .on(
          "GET",
          "/v0/rooms/{roomId}/messages/{messageId}",
          ({ params, request }) =>
            params.roomId === activityRoomId &&
            params.messageId === publishedReply.id
              ? publishedReply
              : seeded.server.fetch(request),
        );
      if (surface === "thread") {
        expect(
          parentPage.items.some((item) => item.id === publishedReply.id),
        ).toBe(false);
        expect(
          (
            await teamHubData(
              runtime.client.api.GET("/v0/rooms/{roomId}/messages", {
                params: { path: { roomId: activityRoomId } },
              }),
            )
          ).items,
        ).toEqual([publishedReply]);
        expect(publishedReply.author.kind).toBe("agent");
      }
      const tab: PanelTab = {
        id: `${kind}:actor-codex`,
        kind,
        actorId: "actor-codex",
        activityRunId: runStatus.run_id,
        activityRoomId,
        lastActivatedAt: 1,
        title: "Agent · Codex",
      };
      renderSidebar({
        runtime,
        tabs: [tab],
        activeTabId: tab.id,
        tenantId: "tenant-northstar",
        roomId: parentRoomId,
        roomMessages: parentPage.items,
      });
      const activity = await screen.findByTestId("agent-live-activity-panel");
      expect(
        await within(activity).findByText("Review the remaining client risks"),
      ).toBeVisible();
      expect(
        await within(activity).findByText(publishedReply.raw_message),
      ).toBeVisible();
    },
  );

  it.each([
    ["agentActivity", "message", "Prepared a reply", undefined],
    ["agentInfo", "card", "Sent a card", "thread-room"],
  ] as const)(
    "selects an unloaded %s output with its message Room",
    async (kind, outputKind, label, messageRoomId) => {
      const runtime = createDocumentTestRuntime();
      const runStatusId = "run-status-checklist-review";
      runtime.seed.runtimePresentationEventsByRunStatusId.set(runStatusId, [
        {
          event_ordinal: "1",
          segment_id: "runtime-segment-test",
          event: {
            type: "presentation.output_created",
            output_id: "published-output",
            output_kind: outputKind,
            surface: "room_timeline",
          },
          message_id: "unloaded-message",
          message_room_id: messageRoomId,
        },
      ]);
      const tab: PanelTab = {
        id: `${kind}:actor-codex`,
        actorId: "actor-codex",
        activityRunStatusId: runStatusId,
        kind,
        lastActivatedAt: 1,
        title: "Codex",
      };
      const onSelectMessage = vi.fn();
      renderSidebar({
        activeTabId: tab.id,
        onSelectMessage,
        roomId: "room-all",
        runtime,
        tabs: [tab],
        tenantId: "tenant-northstar",
      });

      const activity = await screen.findByTestId("agent-live-activity-panel");
      fireEvent.click(
        await within(activity).findByRole("button", { name: label }),
      );
      expect(onSelectMessage).toHaveBeenCalledExactlyOnceWith(
        "unloaded-message",
        messageRoomId ?? "room-all",
      );
    },
  );

  it("lists this Agent's Activity log as Human questions and opens Runtime activity", async () => {
    const runtime = createDocumentTestRuntime();
    acceptRoomMessages(runtime);

    const onAgentActivityChange = vi.fn();
    const infoTab: PanelTab = {
      actorId: "actor-codex",
      id: panelTabKey("agentActivity", { actorId: "actor-codex" }),
      kind: "agentActivity",
      lastActivatedAt: 1,
      title: "Activity · Codex",
    };
    const launchNotes =
      "I moved the launch notes into Shared Documents. @codex, please review the release checklist.";
    const workflowAsk =
      "@codex Please create a task to adapt the Room panel workflow to real runtime status and drafts.";
    renderSidebar({
      activeTabId: infoTab.id,
      onAgentActivityChange,
      roomId: "room-all",
      roomMessages: [
        {
          ...message("message-1", launchNotes),
          author: {
            display_name: "Jenny Bin",
            id: "actor-jenny",
            kind: "human",
            tenant_id: "tenant-northstar",
          },
          created_at: "2026-07-23T09:12:00Z",
          room_id: "room-all",
          tenant_id: "tenant-northstar",
        },
        {
          ...message(
            "msg-previous-agent",
            "Got it, I will build a Social Card expert Agent.",
          ),
          author: {
            display_name: "Previous Agent",
            id: "actor-previous-agent",
            kind: "agent",
            tenant_id: "tenant-northstar",
          },
          created_at: "2026-07-23T09:13:00Z",
          room_id: "room-all",
          tenant_id: "tenant-northstar",
        },
        {
          ...message(
            "message-2",
            "Reviewed the checklist. The remaining client risks are realtime recovery and attachment publication.",
          ),
          created_at: "2026-07-23T09:14:00Z",
          room_id: "room-all",
          tenant_id: "tenant-northstar",
        },
        {
          ...message("message-workflow-query", workflowAsk),
          author: {
            display_name: "Jenny Bin",
            id: "actor-jenny",
            kind: "human",
            tenant_id: "tenant-northstar",
          },
          created_at: "2026-08-12T10:00:00Z",
          room_id: "room-all",
          tenant_id: "tenant-northstar",
        },
      ],
      runtime,
      tabs: [infoTab],
      tenantId: "tenant-northstar",
    });

    const info = await screen.findByLabelText("Codex activity");
    expect(await within(info).findByText(workflowAsk)).toBeVisible();
    expect(within(info).getByText(launchNotes)).toBeVisible();
    expect(
      within(info).queryByText(
        "Got it, I will build a Social Card expert Agent.",
      ),
    ).toBeNull();
    expect(within(info).queryByText(/Reviewed the checklist/)).toBeNull();
    expect(within(info).queryByText("No recent activity")).toBeNull();
    expect(within(info).queryByText(/replies/)).toBeNull();

    fireEvent.click(
      within(info).getByRole("button", {
        name: `View Codex activity: ${workflowAsk}`,
      }),
    );
    expect(onAgentActivityChange).toHaveBeenCalledWith("actor-codex", {
      runStatusId: "run-status-panel-workflow-status",
      activityRoomId: "room-all",
    });

    fireEvent.click(
      within(info).getByRole("button", {
        name: `View Codex activity: ${launchNotes}`,
      }),
    );
    expect(onAgentActivityChange).toHaveBeenCalledWith("actor-codex", {
      runStatusId: "run-status-checklist-review",
      activityRoomId: "room-all",
    });
  });

  it("lists a completed Agent turn from the Human question when Run Statuses are empty", async () => {
    const runtime = createDocumentTestRuntime();
    acceptRoomMessages(runtime);

    const onAgentActivityChange = vi.fn();
    const infoTab: PanelTab = {
      actorId: "actor-codex",
      id: panelTabKey("agentActivity", { actorId: "actor-codex" }),
      kind: "agentActivity",
      lastActivatedAt: 1,
      title: "Activity · Codex",
    };
    const question = "What can you do";
    renderSidebar({
      activeTabId: infoTab.id,
      onAgentActivityChange,
      roomId: "room-all",
      roomMessages: [
        {
          ...message("msg-build", "help me make a social card expert agent"),
          author: {
            display_name: "Jenny Bin",
            id: "actor-jenny",
            kind: "human",
            tenant_id: "tenant-northstar",
          },
          created_at: "2026-09-17T09:03:00Z",
        },
        {
          ...message(
            "msg-previous-agent",
            "Got it, I will build a Social Card expert Agent.",
          ),
          author: {
            display_name: "Previous Agent",
            id: "actor-previous-agent",
            kind: "agent",
            tenant_id: "tenant-northstar",
          },
          created_at: "2026-09-17T09:04:00Z",
        },
        {
          ...message("msg-ask", question),
          author: {
            display_name: "Jenny Bin",
            id: "actor-jenny",
            kind: "human",
            tenant_id: "tenant-northstar",
          },
          created_at: "2026-09-17T09:31:44Z",
        },
        {
          ...message("msg-agent", "I am a social media card design expert."),
          created_at: "2026-09-17T09:32:09Z",
        },
      ],
      runtime: {
        ...runtime,
        client: {
          ...runtime.client,
          listRoomRuntimePresentationRuns: async () => ({ items: [] }),
        },
      },
      tabs: [infoTab],
      tenantId: "tenant-northstar",
    });

    const info = await screen.findByLabelText("Codex activity");
    expect(within(info).getByText(question)).toBeVisible();
    expect(
      within(info).queryByText(
        "Got it, I will build a Social Card expert Agent.",
      ),
    ).toBeNull();
    expect(
      within(info).queryByText("I am a social media card design expert."),
    ).toBeNull();
    expect(within(info).queryByText("No recent activity")).toBeNull();
  });

  it("paginates a long Activity list without mixing Runtime settings", async () => {
    const runtime = createDocumentTestRuntime();
    acceptRoomMessages(runtime);

    vi.spyOn(
      runtime.client,
      "listRoomRuntimePresentationRuns",
    ).mockResolvedValue({ items: [] });
    const infoTab: PanelTab = {
      actorId: "actor-codex",
      id: panelTabKey("agentActivity", { actorId: "actor-codex" }),
      kind: "agentActivity",
      lastActivatedAt: 1,
      title: "Activity · Codex",
    };
    const messages = Array.from({ length: 13 }, (_, i) => {
      const prompt = {
        ...message(`prompt-${i}`, `Question ${i + 1}`),
        author: {
          display_name: "Jenny",
          id: "actor-jenny",
          kind: "human" as const,
          tenant_id: "tenant-northstar",
        },
        created_at: new Date(Date.UTC(2026, 8, 20, 10, i * 2)).toISOString(),
      };
      return [
        prompt,
        {
          ...message(`answer-${i}`, `Answer ${i + 1}`),
          reply_to_message_id: prompt.id,
          created_at: new Date(
            Date.UTC(2026, 8, 20, 10, i * 2 + 1),
          ).toISOString(),
        },
      ];
    }).flat();
    const onAgentActivityChange = vi.fn();
    renderSidebar({
      runtime,
      roomId: "room-all",
      roomMessages: messages,
      tabs: [infoTab],
      activeTabId: infoTab.id,
      tenantId: "tenant-northstar",
      onAgentActivityChange,
    });
    const info = await screen.findByLabelText("Codex activity");
    expect(
      await within(info).findByText("Recent activity in this conversation"),
    ).toBeVisible();
    expect(
      within(info).getAllByRole("button", { name: /^View Codex activity:/ }),
    ).toHaveLength(10);
    fireEvent.click(within(info).getByRole("button", { name: "Next" }));
    expect(
      within(info).getAllByRole("button", { name: /^View Codex activity:/ }),
    ).toHaveLength(3);
    expect(within(info).queryByRole("button", { name: "Runtime" })).toBeNull();
    expect(within(info).getByText("2 / 2")).toBeVisible();
    expect(
      within(info).queryByRole("textbox", { name: "Search activity" }),
    ).toBeNull();
  });

  it("shows conversation details and the Documents entry when no tabs are open", () => {
    const onCreate = vi.fn();
    renderSidebar({
      activeTabId: null,
      onCreate,
      tabs: [],
    });

    expect(screen.queryByText("No views open")).not.toBeInTheDocument();
    const launcher = screen.getByTestId("panel-launcher");
    const entries = [
      ["Tasks", "agentTasks"],
      ["Files", "file"],
      ["Automations", "routines"],
      ["Live Panels", "livePanels"],
      ["Collaboration", "collaboration"],
      ["Terminals", "terminals"],
    ] as const;
    const more = within(launcher).getByText("More views");
    const views = more.closest("details");
    expect(views).not.toHaveAttribute("open");
    const files = within(launcher).getByRole("button", { name: "Files" });
    expect(files).toBeVisible();
    expect(
      within(files).getByText("Browse files shared in this conversation"),
    ).toBeVisible();
    expect(within(launcher).getByText("Automations")).not.toBeVisible();
    fireEvent.click(more);
    expect(views).toHaveAttribute("open");
    const launcherLabels = within(launcher)
      .getAllByRole("button")
      .map((b) => b.getAttribute("aria-label"));
    expect(launcherLabels).toEqual(entries.map(([label]) => label));
    for (const name of ["Thread", "Room info", "Add panel view"]) {
      expect(screen.queryByRole("button", { name })).toBeNull();
    }
    expect(screen.queryByText("Suggestion")).toBeNull();
    expect(screen.getByTestId("panel-content-surface")).toHaveClass(
      "rounded-lg",
      "rounded-br-2xl",
      "bg-card",
    );
    expect(
      within(launcher).getByRole("heading", { name: "Conversation details" }),
    ).toBeVisible();
    expect(
      within(screen.getByRole("button", { name: "Files" })).getByText(
        "Browse files shared in this conversation",
      ),
    ).toBeVisible();
    for (const [label, kind] of entries) {
      const button = screen.getByRole("button", { name: label });
      expect(button).toBeVisible();
      fireEvent.click(button);
      expect(onCreate).toHaveBeenCalledWith(kind);
    }
    const terminal = within(launcher).getByRole("button", {
      name: "Terminals",
    });
    terminal.focus();
    fireEvent.keyDown(terminal, { key: "Escape" });
    expect(views).not.toHaveAttribute("open");
    expect(more).toHaveFocus();
    expect(terminal).not.toBeVisible();
    expect(files).toBeVisible();
  });

  it("renders the room Routines tab and opens it from Room settings", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", "/v0/rooms/{roomId}/routines", () => ({
      items: [
        {
          id: "routine-room-1",
          room_id: "room-all",
          created_by_actor_id: "actor-jenny",
          name: "Weekly sync reminder",
          instruction: "Post the weekly sync reminder",
          cadence: { kind: "daily", timezone: "UTC", hour: 9, minute: 0 },
          enabled: true,
          revision: 1,
          created_at: "2026-09-21T00:00:00Z",
          updated_at: "2026-09-21T00:00:00Z",
          next_run_at: "2027-01-01T09:00:00Z",
        },
      ],
      page: { has_more: false },
    }));
    const routinesTab: PanelTab = {
      id: panelTabKey("routines", {}),
      kind: "routines",
      lastActivatedAt: 1,
      title: "Routines",
    };
    renderSidebar({
      activeTabId: routinesTab.id,
      roomId: "room-all",
      runtime,
      tabs: [routinesTab],
      tenantId: "tenant-northstar",
    });
    expect(await screen.findByText("Weekly sync reminder")).toBeVisible();
    expect(screen.getByText(/Message only$/)).toBeVisible();
  });

  it("reopens the current Agent Info from the empty panel", () => {
    const onAgentInfoActivityChange = vi.fn();
    renderSidebar({
      activeTabId: null,
      tabs: [],
      directPeer: {
        id: "agent-1",
        kind: "agent",
        display_name: "Sinclair",
        tenant_id: "tenant-1",
      },
      onAgentInfoActivityChange,
    });
    const launcher = screen.getByTestId("panel-launcher");
    expect(
      within(launcher).getByText("Sinclair · Settings & activity"),
    ).toBeVisible();
    expect(
      within(launcher).queryByRole("button", { name: "Collaboration" }),
    ).toBeNull();
    fireEvent.click(
      within(launcher).getByRole("button", { name: "Agent info" }),
    );
    expect(onAgentInfoActivityChange).toHaveBeenCalledWith("agent-1");
  });

  it("renders Room Info with responsive content from existing Room data", () => {
    const onOpenRoomSettings = vi.fn();
    const offlineAgent: TeamHubActorRef = {
      display_name: "Offline Agent",
      id: "actor-offline",
      kind: "agent",
      tenant_id: "tenant-1",
    };
    const roomInfoTab: PanelTab = {
      id: panelTabKey("roomInfo", {}),
      kind: "roomInfo",
      lastActivatedAt: 1,
      title: "Room info",
    };
    renderSidebar({
      activeTabId: roomInfoTab.id,
      onOpenRoomSettings,
      roomMembers: [codex, offlineAgent],
      tabs: [roomInfoTab],
    });

    const heading = screen.getByRole("heading", { name: "Product", level: 2 });
    expect(heading).toBeVisible();
    expect(screen.queryByRole("heading", { level: 1 })).toBeNull();
    const avatarStack = screen.getByLabelText("2 members");
    expect(avatarStack).toBeVisible();
    const overlappingTiles = avatarStack.querySelectorAll("span.bg-card");
    expect(overlappingTiles).toHaveLength(2);
    expect(
      within(screen.getByRole("tablist", { name: "Room info sections" }))
        .getAllByRole("tab")
        .map((tab) => tab.textContent),
    ).toEqual(["Members", "Files"]);
    expect(screen.getByRole("tab", { name: "Members" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    const offlineRow = screen.getByText("Offline Agent").parentElement!;
    expect(offlineRow.className).not.toMatch(/hover:bg-/);
    expect(screen.getByText("Offline Agent")).toBeVisible();

    fireEvent.click(screen.getByRole("tab", { name: "Files" }));
    const emptyFiles = screen.getByText("No Room files");
    expect(emptyFiles).toBeVisible();
    expect(emptyFiles.querySelector("svg")).not.toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Edit Room" }));
    expect(onOpenRoomSettings).toHaveBeenCalledOnce();
  });

  it("renders an honest empty state for an unanchored thread collection tab", () => {
    const draftThreadTab: PanelTab = {
      id: "thread:draft",
      kind: "thread",
      lastActivatedAt: 1,
      title: "Thread",
    };
    renderSidebar({
      activeTabId: draftThreadTab.id,
      tabs: [draftThreadTab],
    });

    const panel = screen.getByTestId("panel-tab-thread-draft");
    expect(panel).toHaveTextContent("No thread selected");
    expect(panel).not.toHaveTextContent("Good afternoon");
    expect(panel).not.toHaveTextContent("Message Another Me");
  });

  it("opens a safe browser-like URL preview", () => {
    const urlTab: PanelTab = {
      id: panelTabKey("url", {}),
      kind: "url",
      lastActivatedAt: 1,
      title: "URL",
    };
    renderSidebar({ activeTabId: urlTab.id, tabs: [urlTab] });

    expect(screen.queryByRole("link", { name: "Open externally" })).toBeNull();
    expect(screen.getByText("Enter a URL to preview.")).toBeVisible();
    expect(screen.queryByTitle(/^Preview /)).toBeNull();
    expect(screen.getByRole("button", { name: "Back" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Forward" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Reload" })).toBeDisabled();
    const address = screen.getByRole("textbox", { name: "URL address" });
    fireEvent.change(address, { target: { value: "https://example.com" } });
    fireEvent.submit(address.closest("form")!);
    const frame = screen.getByTitle("Preview https://example.com/");
    expect(frame).toHaveAttribute("sandbox");
    expect(frame.getAttribute("sandbox")).not.toContain("allow-same-origin");
    expect(frame.getAttribute("sandbox")).not.toContain("allow-popups");
    expect(screen.queryByText("Enter a URL to preview.")).toBeNull();
  });

  it("fills the address bar from the requested preview URL", () => {
    const urlTab: PanelTab = {
      id: panelTabKey("url", {}),
      kind: "url",
      lastActivatedAt: 1,
      previewUrl: "https://example.com/docs",
      title: "example.com",
    };
    renderSidebar({ activeTabId: urlTab.id, tabs: [urlTab] });

    expect(screen.getByRole("textbox", { name: "URL address" })).toHaveValue(
      "https://example.com/docs",
    );
    expect(screen.getByTitle("Preview https://example.com/docs")).toBeVisible();
  });

  it("collapses the panel when its last tab closes", () => {
    const onCollapse = vi.fn();
    const onCloseTab = vi.fn();
    renderSidebar({
      activeTabId: panelTabKey("thread", { anchorMessageId: "msg-a" }),
      onCloseTab,
      onCollapse,
      tabs: [threadTab("msg-a", "Alpha task", 1)],
    });

    fireEvent.click(screen.getByRole("button", { name: "Close Alpha task" }));
    expect(onCloseTab).toHaveBeenCalledWith(
      panelTabKey("thread", { anchorMessageId: "msg-a" }),
    );
    expect(onCollapse).toHaveBeenCalledOnce();
  });

  it("keeps the panel open when another tab remains", () => {
    const onCollapse = vi.fn();
    renderSidebar({
      activeTabId: panelTabKey("thread", { anchorMessageId: "msg-a" }),
      onCollapse,
      tabs: [
        threadTab("msg-a", "Alpha task", 1),
        threadTab("msg-b", "Beta task", 2),
      ],
    });

    fireEvent.click(screen.getByRole("button", { name: "Close Alpha task" }));
    expect(onCollapse).not.toHaveBeenCalled();
  });

  it("keeps the strip when the active message is missing", () => {
    const onActiveChange = vi.fn();
    const missingId = panelTabKey("thread", {
      anchorMessageId: "msg-missing",
    });
    render(
      wrapSidebar(
        <TaskSidebar
          accountId="account-1"
          activeTabId={missingId}
          actors={[codexActor]}
          documents={[]}
          lastActivatedAt={{
            [panelTabKey("thread", { anchorMessageId: "msg-a" })]: 1,
            [missingId]: 2,
          }}
          mentionOptions={[codex]}
          onActiveChange={onActiveChange}
          onCloseTab={vi.fn()}
          onCollapse={vi.fn()}
          onCreate={vi.fn()}
          roomId="room-1"
          roomMembers={[codex]}
          roomName="Product"
          tabs={[
            threadTab("msg-a", "Alpha task", 1),
            {
              id: missingId,
              kind: "thread",
              anchorMessageId: "msg-missing",
              title: "msg-missing",
              lastActivatedAt: 2,
            },
          ]}
          taskResolutions={{ "msg-missing": "unavailable" }}
          tasksByMessageId={{ "msg-a": taskFor("msg-a") }}
          tenantId="tenant-1"
        />,
      ),
    );

    expect(screen.getByText("This message no longer exists")).toBeVisible();
    fireEvent.click(screen.getByRole("tab", { name: /Alpha task/ }));
    expect(onActiveChange).toHaveBeenCalledWith(
      panelTabKey("thread", { anchorMessageId: "msg-a" }),
    );
  });

  it("mounts at most 3 adapter roots when 5 tabs are open", () => {
    const ids = ["msg-a", "msg-b", "msg-c", "msg-d", "msg-e"] as const;
    const activation = {
      [panelTabKey("thread", { anchorMessageId: "msg-a" })]: 1,
      [panelTabKey("thread", { anchorMessageId: "msg-b" })]: 5,
      [panelTabKey("thread", { anchorMessageId: "msg-c" })]: 10,
      [panelTabKey("thread", { anchorMessageId: "msg-d" })]: 8,
      [panelTabKey("thread", { anchorMessageId: "msg-e" })]: 2,
    };
    renderSidebar({
      activeTabId: panelTabKey("thread", { anchorMessageId: "msg-c" }),
      lastActivatedAt: activation,
      tabs: ids.map((id) =>
        threadTab(
          id,
          titles[id] ?? id,
          activation[panelTabKey("thread", { anchorMessageId: id })]!,
        ),
      ),
    });

    expect(screen.getByTestId(`panel-tab-thread-msg-c`)).toBeInTheDocument();
    expect(screen.getByTestId(`panel-tab-thread-msg-d`)).toBeInTheDocument();
    expect(screen.getByTestId(`panel-tab-thread-msg-b`)).toBeInTheDocument();
    expect(
      screen.queryByTestId(`panel-tab-thread-msg-a`),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByTestId(`panel-tab-thread-msg-e`),
    ).not.toBeInTheDocument();
    expect(screen.getAllByTestId(/^panel-tab-thread-/)).toHaveLength(3);
    expect(screen.getAllByLabelText("Message Thread")).toHaveLength(1);
  });

  it("creates a Documents collection choice from the create menu", async () => {
    const onCreate = vi.fn();
    renderSidebar({
      activeTabId: panelTabKey("thread", { anchorMessageId: "msg-a" }),
      onCreate,
      tabs: [threadTab("msg-a", "Alpha task", 1)],
    });

    const add = screen.getByRole("button", { name: "Add panel view" });
    add.focus();
    fireEvent.click(add);
    const tasks = screen.getByRole("menuitem", { name: "Tasks" });
    await waitFor(() => expect(tasks).toHaveFocus());
    const documents = screen.getByRole("menuitem", { name: "Files" });
    fireEvent.click(documents);
    expect(onCreate).toHaveBeenCalledWith("file");
    expect(screen.queryByRole("menu", { name: "Add panel view" })).toBeNull();
  });

  it("opens the create menu without replacing the active panel", () => {
    renderSidebar({
      activeTabId: panelTabKey("roomInfo", {}),
      tabs: [
        {
          id: panelTabKey("roomInfo", {}),
          kind: "roomInfo",
          lastActivatedAt: 1,
          title: "Room info",
        },
      ],
    });

    expect(screen.getByRole("heading", { name: "Product" })).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Add panel view" }));

    expect(screen.getByRole("menu", { name: "Add panel view" })).toBeVisible();
    expect(screen.getByRole("heading", { name: "Product" })).toBeVisible();
    expect(screen.queryByTestId("panel-launcher")).not.toBeInTheDocument();
  });

  it("returns focus to the active tab when its collection is selected again", async () => {
    const documentsTab: PanelTab = {
      id: panelTabKey("file", {}),
      kind: "file",
      lastActivatedAt: 1,
      title: "Files",
    };
    renderSidebar({ activeTabId: documentsTab.id, tabs: [documentsTab] });

    fireEvent.click(screen.getByRole("button", { name: "Add panel view" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Files" }));

    await waitFor(() =>
      expect(screen.getByRole("tab", { name: "Files" })).toHaveFocus(),
    );
  });

  it("shows a Room Document browser instead of a per-document tab", () => {
    renderSidebar({
      activeTabId: "file:library",
      documents: [
        {
          capabilities: {
            comment: true,
            delete: true,
            duplicate: true,
            export: true,
            manage: true,
            read: true,
            use_as_context: true,
            write: false,
          },
          created_at: "2026-07-23T09:00:00Z",
          creator: codex,
          current_version: {
            id: "doc-1-v1",
            sha256: "a".repeat(64),
            version_number: 1,
          },
          can_edit_native_content: false,
          draft_capability: "none",
          format: "markdown",
          representation_format: "markdown",
          from: [{ binding_kind: "room", context_id: "room-1" }],
          id: "doc-1",
          owner: codex,
          status: "active",
          tenant_id: "tenant-1",
          title: "notes.md",
          updated_at: "2026-07-23T09:00:00Z",
        },
      ],
      tabs: [
        {
          id: "file:library",
          kind: "file",
          title: "Files",
          lastActivatedAt: 1,
        },
      ],
    });

    expect(screen.getByTestId("panel-tab-file-library")).toBeVisible();
    expect(
      screen.getByRole("navigation", { name: "Room files" }),
    ).toBeVisible();
    const documentButton = screen.getByRole("button", { name: "notes.md" });
    expect(documentButton).toBeVisible();
    expect(
      documentButton.querySelector(".workspace-file-icon"),
    ).toHaveAttribute("data-kind", "code");
    expect(screen.queryByText(/^Visible in Room$/i)).not.toBeInTheDocument();
    expect(screen.getByText("Codex")).toBeVisible();
    expect(
      screen
        .getByTestId("panel-tab-file-library")
        .querySelector('time[datetime="2026-07-23T09:00:00Z"]'),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Download notes.md" }),
    ).toBeEnabled();
    const actionsButton = screen.getByRole("button", {
      name: "Actions for notes.md",
    });
    expect(actionsButton).toBeVisible();
    expect(actionsButton).toHaveAttribute("title", "Copy link");
    fireEvent.click(actionsButton);
    expect(screen.queryByRole("menu")).toBeNull();
    expect(screen.queryByRole("button", { name: "All files" })).toBeNull();
    expect(
      screen.queryByRole("dialog", { name: "Choose a file" }),
    ).not.toBeInTheDocument();
  });

  it("lists Room files newest first", () => {
    function libraryDocument(id: string, title: string, updatedAt: string) {
      return {
        capabilities: {
          comment: true,
          delete: true,
          duplicate: true,
          export: true,
          manage: true,
          read: true,
          use_as_context: true,
          write: false,
        },
        created_at: updatedAt,
        creator: codex,
        current_version: {
          id: `${id}-v1`,
          sha256: "a".repeat(64),
          version_number: 1,
        },
        can_edit_native_content: false,
        draft_capability: "none" as const,
        format: "markdown" as const,
        representation_format: "markdown" as const,
        from: [{ binding_kind: "room" as const, context_id: "room-1" }],
        id,
        owner: codex,
        status: "active" as const,
        tenant_id: "tenant-1",
        title,
        updated_at: updatedAt,
      };
    }

    renderSidebar({
      activeTabId: "file:library",
      documents: [
        libraryDocument("doc-mid", "beta.md", "2026-07-20T09:00:00Z"),
        libraryDocument("doc-old", "alpha.md", "2026-07-14T09:00:00Z"),
        libraryDocument("doc-new", "gamma.md", "2026-07-23T09:00:00Z"),
      ],
      tabs: [
        {
          id: "file:library",
          kind: "file",
          title: "Files",
          lastActivatedAt: 1,
        },
      ],
    });

    const names = [
      ...screen
        .getByRole("navigation", { name: "Room files" })
        .querySelectorAll(".workspace-file-name strong"),
    ].map((name) => name.textContent);
    expect(names).toEqual(["gamma.md", "beta.md", "alpha.md"]);
  });

  it("opens a document from the library without a back-to-all-files control", () => {
    const onOpenDocument = vi.fn();
    renderSidebar({
      activeTabId: "file:library",
      documents: [
        {
          capabilities: {
            comment: true,
            delete: true,
            duplicate: true,
            export: true,
            manage: true,
            read: true,
            use_as_context: true,
            write: false,
          },
          created_at: "2026-07-23T09:00:00Z",
          creator: codex,
          current_version: {
            id: "doc-1-v1",
            sha256: "a".repeat(64),
            version_number: 1,
          },
          can_edit_native_content: false,
          draft_capability: "none",
          format: "markdown",
          representation_format: "markdown",
          from: [{ binding_kind: "room", context_id: "room-1" }],
          id: "doc-1",
          owner: codex,
          status: "active",
          tenant_id: "tenant-1",
          title: "notes.md",
          updated_at: "2026-07-23T09:00:00Z",
        },
      ],
      onOpenDocument,
      tabs: [
        {
          id: "file:library",
          kind: "file",
          title: "Files",
          lastActivatedAt: 1,
        },
      ],
    });

    fireEvent.click(screen.getByRole("button", { name: "notes.md" }));
    expect(onOpenDocument).toHaveBeenCalledWith(
      expect.objectContaining({ id: "doc-1", title: "notes.md" }),
    );
    expect(screen.queryByRole("button", { name: "All files" })).toBeNull();
    expect(screen.getByTestId("panel-tab-file-library")).toBeVisible();
  });

  it("collapses the panel on Escape when no tabs remain", () => {
    const onCollapse = vi.fn();
    renderSidebar({
      activeTabId: null,
      onCollapse,
      tabs: [],
    });

    fireEvent.keyDown(window, { key: "Escape" });
    expect(onCollapse).toHaveBeenCalled();
  });

  it("handles Escape from the desktop navigation presentation", () => {
    const onCollapse = vi.fn();
    renderSidebar({
      activeTabId: null,
      onCollapse,
      tabs: [],
    });
    render(
      <NavigationDrawer
        ariaLabel="Room navigation"
        closeLabel="Close Room navigation"
        onClose={vi.fn()}
        open={false}
      >
        <button type="button">Desktop navigation control</button>
      </NavigationDrawer>,
    );
    expect(document.querySelector("dialog[open]")).toBeNull();
    const control = screen.getByRole("button", {
      name: "Desktop navigation control",
    });
    control.focus();
    fireEvent.keyDown(control, { key: "Escape" });
    expect(onCollapse).toHaveBeenCalledOnce();
  });

  it("closes the active tab on Escape without collapsing when tabs remain", () => {
    const onCollapse = vi.fn();
    const onCloseTab = vi.fn();
    renderSidebar({
      activeTabId: panelTabKey("thread", { anchorMessageId: "msg-a" }),
      onCloseTab,
      onCollapse,
      tabs: [
        threadTab("msg-a", "Alpha task", 1),
        threadTab("msg-b", "Beta task", 2),
      ],
    });

    fireEvent.keyDown(window, { key: "Escape" });
    expect(onCloseTab).toHaveBeenCalledWith(
      panelTabKey("thread", { anchorMessageId: "msg-a" }),
    );
    expect(onCollapse).not.toHaveBeenCalled();
  });

  it("leaves Escape alone while a role=dialog overlay is open", () => {
    const onCloseTab = vi.fn();
    const onCollapse = vi.fn();
    renderSidebar({
      activeTabId: panelTabKey("thread", { anchorMessageId: "msg-a" }),
      onCloseTab,
      onCollapse,
      tabs: [threadTab("msg-a", "Alpha task", 1)],
    });

    const overlay = document.createElement("div");
    overlay.setAttribute("role", "dialog");
    document.body.append(overlay);
    try {
      fireEvent.keyDown(window, { key: "Escape" });
      expect(onCloseTab).not.toHaveBeenCalled();
      expect(onCollapse).not.toHaveBeenCalled();
    } finally {
      overlay.remove();
    }
  });

  it("ignores Escape while focus is in an editable input, textarea, or contenteditable editor", () => {
    const onCloseTab = vi.fn();
    const onCollapse = vi.fn();
    renderSidebar({
      activeTabId: panelTabKey("thread", { anchorMessageId: "msg-a" }),
      onCloseTab,
      onCollapse,
      tabs: [threadTab("msg-a", "Alpha task", 1)],
    });

    const textarea = document.createElement("textarea");
    const input = document.createElement("input");
    const editor = document.createElement("div");
    editor.setAttribute("contenteditable", "true");
    document.body.append(textarea, input, editor);
    try {
      textarea.focus();
      fireEvent.keyDown(textarea, { key: "Escape" });
      input.focus();
      fireEvent.keyDown(input, { key: "Escape" });
      editor.focus();
      fireEvent.keyDown(editor, { key: "Escape" });
      expect(onCloseTab).not.toHaveBeenCalled();
      expect(onCollapse).not.toHaveBeenCalled();
    } finally {
      textarea.remove();
      input.remove();
      editor.remove();
    }
  });

  it("ignores Escape when the sidebar is closed", () => {
    const onCloseTab = vi.fn();
    const onCollapse = vi.fn();
    renderSidebar({
      activeTabId: panelTabKey("thread", { anchorMessageId: "msg-a" }),
      onCloseTab,
      onCollapse,
      open: false,
      tabs: [threadTab("msg-a", "Alpha task", 1)],
    });

    fireEvent.keyDown(window, { key: "Escape" });
    expect(onCloseTab).not.toHaveBeenCalled();
    expect(onCollapse).not.toHaveBeenCalled();
  });

  it("moves the active tab on Cmd+Alt+ArrowRight", () => {
    const onActiveChange = vi.fn();
    renderSidebar({
      activeTabId: panelTabKey("thread", { anchorMessageId: "msg-a" }),
      onActiveChange,
      tabs: [
        threadTab("msg-a", "Alpha task", 1),
        threadTab("msg-b", "Beta task", 2),
        threadTab("msg-c", "Gamma task", 3),
      ],
    });

    fireEvent.keyDown(window, {
      altKey: true,
      key: "ArrowRight",
      metaKey: true,
    });
    expect(onActiveChange).toHaveBeenCalledWith(
      panelTabKey("thread", { anchorMessageId: "msg-b" }),
    );
  });

  it("restores the last closed tab on Cmd+Shift+T", () => {
    const onRestoreClosed = vi.fn();
    const onCloseTab = vi.fn();
    renderSidebar({
      activeTabId: panelTabKey("thread", { anchorMessageId: "msg-b" }),
      onCloseTab,
      onRestoreClosed,
      tabs: [
        threadTab("msg-a", "Alpha task", 1),
        threadTab("msg-b", "Beta task", 2),
      ],
    });

    fireEvent.click(screen.getByRole("button", { name: "Close Beta task" }));
    expect(onCloseTab).toHaveBeenCalledWith(
      panelTabKey("thread", { anchorMessageId: "msg-b" }),
    );
    fireEvent.keyDown(window, { key: "t", metaKey: true, shiftKey: true });
    expect(onRestoreClosed).toHaveBeenCalled();
  });

  it("lets the user drag the left edge to resize the sidebar width", () => {
    renderSidebar({
      activeTabId: panelTabKey("thread", { anchorMessageId: "msg-a" }),
      tabs: [threadTab("msg-a", "Alpha task", 1)],
    });

    const sidebar = screen.getByRole("complementary", {
      name: "Panel sidebar",
    });
    expect(sidebar).toHaveClass("panel-sidebar");
    expect(sidebar).not.toHaveClass("w-full");
    expect(sidebar.style.getPropertyValue("--panel-sidebar-width")).toBe(
      "430px",
    );

    const handle = screen.getByRole("separator", {
      hidden: true,
      name: "Resize sidebar",
    });
    fireEvent.pointerDown(handle, { clientX: 1000, pointerId: 1 });
    expect(handle).toHaveAttribute("aria-valuemin", "272");
    expect(handle).toHaveAttribute(
      "aria-valuemax",
      String(Math.max(540, Math.round(window.innerWidth * 0.6))),
    );
    fireEvent.pointerMove(window, { clientX: 940, pointerId: 1 });
    fireEvent.pointerUp(window, { clientX: 940, pointerId: 1 });

    expect(sidebar.style.getPropertyValue("--panel-sidebar-width")).toBe(
      "490px",
    );
    expect(readPanelSidebarWidth("account-1")).toBe(490);

    fireEvent.keyDown(handle, { key: "ArrowLeft" });
    expect(sidebar.style.getPropertyValue("--panel-sidebar-width")).toBe(
      "498px",
    );
    fireEvent.keyDown(handle, { key: "ArrowRight", shiftKey: true });
    expect(sidebar.style.getPropertyValue("--panel-sidebar-width")).toBe(
      "466px",
    );
    fireEvent.pointerDown(handle, { clientX: 1000, pointerId: 2 });
    fireEvent.pointerMove(window, { clientX: 0, pointerId: 2 });
    fireEvent.pointerUp(window, { clientX: 0, pointerId: 2 });
    const draggedWidth = Number.parseFloat(
      sidebar.style.getPropertyValue("--panel-sidebar-width"),
    );
    expect(draggedWidth).toBeGreaterThanOrEqual(window.innerWidth / 2);
    expect(readPanelSidebarWidth("account-1")).toBe(draggedWidth);

    fireEvent.doubleClick(handle);
    expect(sidebar.style.getPropertyValue("--panel-sidebar-width")).toBe(
      "430px",
    );

    fireEvent.keyDown(handle, { key: "ArrowLeft", shiftKey: true });
    expect(sidebar.style.getPropertyValue("--panel-sidebar-width")).toBe(
      "462px",
    );
    fireEvent.click(screen.getByRole("button", { name: "Maximize sidebar" }));
    expect(sidebar).toHaveAttribute("data-maximized", "true");
    fireEvent.click(screen.getByRole("button", { name: "Restore sidebar" }));
    expect(sidebar.style.getPropertyValue("--panel-sidebar-width")).toBe(
      "462px",
    );
    expect(readPanelSidebarWidth("account-1")).toBe(462);
  });

  it("ends resizing and restores page interaction when the pointer is cancelled", () => {
    renderSidebar({
      activeTabId: panelTabKey("thread", { anchorMessageId: "msg-a" }),
      tabs: [threadTab("msg-a", "Alpha task", 1)],
    });

    const handle = screen.getByRole("separator", {
      hidden: true,
      name: "Resize sidebar",
    });
    fireEvent.pointerDown(handle, { clientX: 1000, pointerId: 1 });
    expect(document.body.style.cursor).toBe("col-resize");
    expect(document.body.style.userSelect).toBe("none");

    fireEvent.pointerCancel(window, { pointerId: 1 });

    expect(document.body.style.cursor).toBe("");
    expect(document.body.style.userSelect).toBe("");
  });

  it("keeps the sidebar mounted until Motion finishes the close animation", async () => {
    const onExitAnimationEnd = vi.fn();
    const { rerender } = renderSidebar({
      activeTabId: panelTabKey("thread", { anchorMessageId: "msg-a" }),
      onExitAnimationEnd,
      open: true,
      tabs: [threadTab("msg-a", "Alpha task", 1)],
    });

    expect(
      screen.getByRole("complementary", { name: "Panel sidebar" }),
    ).toBeInTheDocument();

    rerender(
      wrapSidebar(
        <TaskSidebar
          accountId="account-1"
          activeTabId={panelTabKey("thread", { anchorMessageId: "msg-a" })}
          actors={[codexActor]}
          documents={[]}
          lastActivatedAt={{
            [panelTabKey("thread", { anchorMessageId: "msg-a" })]: 1,
          }}
          mentionOptions={[codex]}
          onActiveChange={vi.fn()}
          onCloseTab={vi.fn()}
          onCollapse={vi.fn()}
          onCreate={vi.fn()}
          onExitAnimationEnd={onExitAnimationEnd}
          onRestoreClosed={vi.fn()}
          open={false}
          roomId="room-1"
          roomMembers={[codex]}
          roomName="Product"
          tabs={[threadTab("msg-a", "Alpha task", 1)]}
          tasksByMessageId={{
            "msg-a": taskFor("msg-a"),
          }}
          tenantId="tenant-1"
        />,
      ),
    );

    await waitFor(() => expect(onExitAnimationEnd).toHaveBeenCalled());
  });

  it("exits terminal fullscreen portal when switching tabs via Ctrl+Alt+Right or hiding the sidebar without unmounting the workbench", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", "/v0/tenants/{tenantId}/local-computers", () => ({
      items: [
        {
          computer_id: "comp-sidebar-1",
          display_name: "Dev Mac",
          status: "online",
        },
      ],
    }));
    runtime.server.on(
      "GET",
      "/api/v1/computers/{computerId}/herdr-core/status",
      () => teamHubErrorResponse(503, "HERDR_CORE_UNAVAILABLE", "stopped"),
    );

    const terminalTab: PanelTab = {
      id: panelTabKey("terminals", {}),
      kind: "terminals",
      lastActivatedAt: 2,
      title: "Terminals",
    };
    const collabTab: PanelTab = {
      id: panelTabKey("collaboration", {}),
      kind: "collaboration",
      lastActivatedAt: 1,
      title: "Collaboration",
    };
    const tabs = [terminalTab, collabTab];
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: 0 } },
    });

    let activeTabId = terminalTab.id;
    let sidebarOpen = true;
    const renderTree = () => (
      <TaskSidebar
        accountId="account-1"
        activeTabId={activeTabId}
        actors={[codexActor]}
        documents={[]}
        lastActivatedAt={{ [terminalTab.id]: 2, [collabTab.id]: 1 }}
        mentionOptions={[codex]}
        onActiveChange={(nextId) => {
          activeTabId = nextId;
          rerender(wrapSidebar(renderTree(), runtime, queryClient));
        }}
        onCloseTab={vi.fn()}
        onCollapse={vi.fn()}
        onCreate={vi.fn()}
        onRestoreClosed={vi.fn()}
        open={sidebarOpen}
        roomId="room-all"
        roomMembers={[codex]}
        roomName="Product"
        tabs={tabs}
        tasksByMessageId={{}}
        tenantId="tenant-1"
      />
    );

    const { rerender } = render(
      wrapSidebar(renderTree(), runtime, queryClient),
    );

    const workbench = await screen.findByTestId("herdr-core-workbench");
    const toggleBtn = screen.getByTestId("herdr-toggle-fullscreen");
    toggleBtn.focus();
    fireEvent.click(toggleBtn);
    expect(screen.getByTestId("herdr-fullscreen-portal").parentElement).toBe(
      document.body,
    );

    // Switching tabs with Ctrl+Alt+ArrowRight exits the fullscreen portal
    // while keeping the exact same mounted workbench node parked in the tabpanel.
    fireEvent.keyDown(window, {
      altKey: true,
      ctrlKey: true,
      key: "ArrowRight",
    });
    expect(activeTabId).toBe(collabTab.id);
    expect(screen.queryByTestId("herdr-fullscreen-portal")).toBeNull();
    expect(document.body.contains(workbench)).toBe(true);
    expect(
      document
        .getElementById(`panel-view-${terminalTab.id}`)
        ?.contains(workbench),
    ).toBe(true);

    // Switching back to Terminals and re-expanding, then hiding the sidebar
    // also exits fullscreen without unmounting the workbench.
    activeTabId = terminalTab.id;
    rerender(wrapSidebar(renderTree(), runtime, queryClient));
    fireEvent.click(screen.getByTestId("herdr-toggle-fullscreen"));
    expect(screen.getByTestId("herdr-fullscreen-portal").parentElement).toBe(
      document.body,
    );

    sidebarOpen = false;
    rerender(wrapSidebar(renderTree(), runtime, queryClient));
    expect(screen.queryByTestId("herdr-fullscreen-portal")).toBeNull();
    expect(document.body.contains(workbench)).toBe(true);
  });

  it("closes an active HTML file preview immediately when the sidebar collapses before exit transition ends and reopens cleanly", async () => {
    const artifactPreview = {
      open: vi.fn(
        async (_request: { id: string; url: string; filename: string }) => ({
          status: "opened" as const,
        }),
      ),
      place: vi.fn(async () => undefined),
      hide: vi.fn(async () => undefined),
      reload: vi.fn(async () => undefined),
      close: vi.fn(async () => undefined),
      onState: vi.fn(() => () => undefined),
    };
    vi.stubGlobal("lingerDesktop", { artifactPreview });

    try {
      const runtime = threadTestRuntime();
      const htmlDoc = await seedRoomUpload(runtime, "sidebar-collapse-html", {
        file: new File(["<h1>Live Camera</h1>"], "camera.html", {
          type: "text/html",
        }),
        representationFormat: "binary",
      });
      let seq = 0;
      runtime.server.on(
        "POST",
        "/v0/document-versions/{documentVersionId}/preview-sessions",
        () => ({
          expires_at: new Date(Date.now() + 600_000).toISOString(),
          preview_url: `http://127.0.0.1:7799/v0/document-previews/tok-col-${++seq}/camera.html`,
        }),
      );
      const fileTab: PanelTab = {
        id: panelTabKey("file", { documentId: htmlDoc.id }),
        kind: "file",
        documentId: htmlDoc.id,
        lastActivatedAt: 1,
        title: "camera.html",
      };
      const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });
      const renderTree = (sidebarOpen: boolean) =>
        wrapSidebar(
          <TaskSidebar
            accountId="account-1"
            activeTabId={fileTab.id}
            actors={[codexActor]}
            documents={[htmlDoc]}
            lastActivatedAt={{ [fileTab.id]: 1 }}
            mentionOptions={[codex]}
            onActiveChange={vi.fn()}
            onAgentActivityChange={vi.fn()}
            onAgentInfoActivityChange={vi.fn()}
            onCloseTab={vi.fn()}
            onCollapse={vi.fn()}
            onCreate={vi.fn()}
            onRestoreClosed={vi.fn()}
            open={sidebarOpen}
            roomId="room-1"
            roomMembers={[codex]}
            roomMessages={[]}
            roomName="Product"
            tabs={[fileTab]}
            tasksByMessageId={{}}
            tenantId={htmlDoc.tenant_id}
          />,
          runtime,
          queryClient,
        );

      const { rerender } = render(renderTree(true));
      // LingerX defaults HTML previews to HtmlArtifactWorkbench; opt into the
      // native Desktop WebContentsView explicitly before asserting collapse cleanup.
      const switchToNative = await screen.findByTestId(
        "html-workbench-switch-native",
      );
      expect(artifactPreview.open).not.toHaveBeenCalled();
      fireEvent.click(switchToNative);
      await waitFor(() =>
        expect(artifactPreview.open).toHaveBeenCalledTimes(1),
      );
      const viewId = artifactPreview.open.mock.calls[0]![0].id;

      // Collapse sidebar without firing onExitAnimationEnd: the file tab stays
      // mounted through the exit transition, yet the native view MUST close
      // immediately so hardware capture/grants stop at once.
      rerender(renderTree(false));
      await waitFor(() =>
        expect(artifactPreview.close).toHaveBeenCalledWith(viewId),
      );

      // Reopening before the exit transition completes re-opens the native view cleanly.
      rerender(renderTree(true));
      await waitFor(() =>
        expect(artifactPreview.open).toHaveBeenCalledTimes(2),
      );
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("keeps PanelTabStrip pure (+ / maximize / hide only) with zero in-card topbar and registers native hover overlay specs for both HTML document and attachment tabs", async () => {
    const overlaySpecs = new Map<string, unknown>();
    const artifactPreview = {
      open: vi.fn(
        async (_request: { id: string; url: string; filename: string }) => ({
          status: "opened" as const,
        }),
      ),
      place: vi.fn(async () => undefined),
      hide: vi.fn(async () => undefined),
      reload: vi.fn(async () => undefined),
      close: vi.fn(async () => undefined),
      setOverlay: vi.fn(async (id: string, spec: unknown) => {
        if (spec === null) overlaySpecs.delete(id);
        else overlaySpecs.set(id, spec);
      }),
      onState: vi.fn(() => () => undefined),
      onAction: vi.fn(() => () => undefined),
    };
    vi.stubGlobal("lingerDesktop", { artifactPreview });

    try {
      const runtime = createDocumentTestRuntime();
      acceptRoomMessages(runtime);
      const htmlDoc = await seedRoomUpload(
        runtime,
        "sidebar-html-doc-zero-bar",
        {
          file: new File(["<h1>Report</h1>"], "dashboard.html", {
            type: "text/html",
          }),
          representationFormat: "binary",
        },
      );
      const htmlAttachment = await seedRoomUpload(
        runtime,
        "sidebar-html-attach-zero-bar",
        {
          file: new File(["<h1>Attachment</h1>"], "report.html", {
            type: "text/html",
          }),
          representationFormat: "binary",
        },
      );
      let sessionCount = 0;
      runtime.server.on(
        "POST",
        "/v0/document-versions/{documentVersionId}/preview-sessions",
        () => ({
          expires_at: new Date(Date.now() + 600_000).toISOString(),
          preview_url: `http://127.0.0.1:7799/v0/document-previews/tok-${++sessionCount}/index.html`,
        }),
      );

      await import("./adapters/file-panel-tab");
      const docTab: PanelTab = {
        id: `file:${htmlDoc.id}`,
        kind: "file",
        documentId: htmlDoc.id,
        title: htmlDoc.title,
        lastActivatedAt: 1,
      };
      const attachTab: PanelTab = {
        id: `file:${htmlAttachment.id}:${htmlAttachment.current_version!.id}`,
        kind: "file",
        documentId: htmlAttachment.id,
        versionId: htmlAttachment.current_version!.id,
        title: htmlAttachment.title,
        lastActivatedAt: 2,
      };
      const otherTab = threadTab("msg-a", "Alpha task", 3);
      const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });

      const renderTabs = (activeId: string) =>
        wrapSidebar(
          <TaskSidebar
            accountId="account-1"
            activeTabId={activeId}
            actors={[codexActor]}
            documents={[htmlDoc, htmlAttachment]}
            lastActivatedAt={{
              [docTab.id]: 1,
              [attachTab.id]: 2,
              [otherTab.id]: 3,
            }}
            mentionOptions={[codex]}
            onActiveChange={vi.fn()}
            onAgentActivityChange={vi.fn()}
            onAgentInfoActivityChange={vi.fn()}
            onCloseTab={vi.fn()}
            onCollapse={vi.fn()}
            onCreate={vi.fn()}
            onRestoreClosed={vi.fn()}
            open
            roomId="room-1"
            roomMembers={[codex]}
            roomMessages={[]}
            roomName="Product"
            tabs={[docTab, attachTab, otherTab]}
            tasksByMessageId={{ "msg-a": taskFor("msg-a") }}
            tenantId={htmlDoc.tenant_id}
          />,
          runtime,
          queryClient,
        );

      // 1. Document HTML path: defaults to HtmlArtifactWorkbench, and after
      // opting into native preview keeps PanelTabStrip pure (zero injected `...`),
      // zero .room-document-header inside card, and registers native overlay spec.
      const { rerender } = render(renderTabs(docTab.id));
      const toolbar = screen.getByTestId("panel-tab-toolbar");
      fireEvent.click(
        await screen.findByTestId("html-workbench-switch-native"),
      );
      await waitFor(() => expect(overlaySpecs.size).toBe(1));
      expect(
        screen.queryByTestId("panel-tab-header-actions"),
      ).not.toBeInTheDocument();
      expect(
        within(toolbar).queryByRole("button", { name: /More/i }),
      ).toBeNull();
      expect(document.querySelector("header.room-document-header")).toBeNull();
      const docOverlay = [...overlaySpecs.values()][0] as {
        menuItems: Array<{ id: string }>;
      };
      expect(docOverlay.menuItems.map((i) => i.id)).toEqual([
        "open-document",
        "copy-link",
        "rename",
        "duplicate",
        "history",
        "delete",
      ]);

      // 2. Attachment HTML path: old doc overlay clears, and after opting into
      // native preview renders zero docked 36px bar, pure PanelTabStrip, and
      // registers the attachment overlay.
      rerender(renderTabs(attachTab.id));
      await waitFor(() => expect(overlaySpecs.size).toBe(0));
      fireEvent.click(
        await screen.findByTestId("html-workbench-switch-native"),
      );
      await waitFor(() =>
        expect([...overlaySpecs.values()]).toEqual([
          expect.objectContaining({
            moreLabel: "More file actions",
            menuItems: expect.arrayContaining([
              expect.objectContaining({ id: "open-document" }),
            ]),
          }),
        ]),
      );
      expect(
        document.querySelector('[data-preview-sidebar-actions="docked"]'),
      ).toBeNull();
      expect(
        within(toolbar).queryByRole("button", { name: /More/i }),
      ).toBeNull();

      // 3. Switching to a non-HTML tab clears the native overlay immediately.
      rerender(renderTabs(otherTab.id));
      await waitFor(() => expect(overlaySpecs.size).toBe(0));
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

function renderMacSidebar(
  runtime: ReturnType<typeof threadTestRuntime>,
  initialTabs: Parameters<typeof openPanelTab>[1][],
) {
  defineGlobalProperty(window, "lingerDesktop", {
    value: { platform: "darwin" },
  });
  const scope = {
    accountId: "account-jenny",
    roomId: "room-all",
    tenantId: "tenant-northstar",
  };
  for (const tab of initialTabs) openPanelTab(scope, tab);
  render(
    wrapSidebar(
      <RoomTaskSidebarImpl
        {...scope}
        onCollapse={vi.fn()}
        onOpenProfile={vi.fn()}
        panelVisible
        roomName="Product"
      />,
      runtime,
    ),
  );
}

function renderSidebar({
  activeTabId,
  documents = [],
  lastActivatedAt,
  onActiveChange = vi.fn(),
  onAgentInfoActivityChange = vi.fn(),
  onAgentActivityChange = vi.fn(),
  onCloseTab = vi.fn(),
  onCollapse = vi.fn(),
  onCreate = vi.fn(),
  onExitAnimationEnd,
  onOpenDocument,
  onOpenRoomSettings,
  onSelectMessage,
  onRestoreClosed = vi.fn(),
  open,
  directPeer,
  roomId = "room-1",
  roomMembers = [codex],
  roomMessages,
  runtime = threadTestRuntime(),
  tabs,
  tenantId = "tenant-1",
}: {
  activeTabId: string | null;
  documents?: TeamHubDocument[];
  lastActivatedAt?: Record<string, number>;
  onActiveChange?: (id: string) => void;
  onAgentActivityChange?: (
    actorId: string,
    next?: {
      runStatusId?: string;
      messageId?: string;
      activityRoomId?: string;
    },
  ) => void;
  onAgentInfoActivityChange?: (
    actorId: string,
    next?: { runStatusId?: string; messageId?: string },
  ) => void;
  onCloseTab?: (id: string) => void;
  onCollapse?: () => void;
  onCreate?: (choice: PanelCreateChoice) => void;
  onExitAnimationEnd?: () => void;
  onOpenDocument?: (document: TeamHubDocument) => void;
  onOpenRoomSettings?: () => void;
  onSelectMessage?: (messageId: string, roomId?: string) => void;
  onRestoreClosed?: () => void;
  open?: boolean;
  directPeer?: TeamHubActorRef;
  roomId?: string;
  roomMembers?: TeamHubActorRef[];
  roomMessages?: TeamHubMessage[];
  runtime?: ReturnType<typeof createDocumentTestRuntime>;
  tabs: PanelTab[];
  tenantId?: string;
}) {
  const activation =
    lastActivatedAt ??
    Object.fromEntries(tabs.map((tab) => [tab.id, tab.lastActivatedAt]));
  const sidebar = (
    <TaskSidebar
      accountId="account-1"
      activeTabId={activeTabId}
      actors={[codexActor]}
      directPeer={directPeer}
      documents={documents}
      lastActivatedAt={activation}
      mentionOptions={[codex]}
      onActiveChange={onActiveChange}
      onAgentInfoActivityChange={onAgentInfoActivityChange}
      onAgentActivityChange={onAgentActivityChange}
      onCloseTab={onCloseTab}
      onCollapse={onCollapse}
      onCreate={onCreate}
      onExitAnimationEnd={onExitAnimationEnd}
      onOpenDocument={onOpenDocument}
      onOpenRoomSettings={onOpenRoomSettings}
      onSelectMessage={onSelectMessage}
      onRestoreClosed={onRestoreClosed}
      open={open}
      roomId={roomId}
      roomMembers={roomMembers}
      roomMessages={roomMessages}
      roomName="Product"
      tabs={tabs}
      tasksByMessageId={Object.fromEntries(
        tabs
          .map((tab) => tab.anchorMessageId)
          .filter((id): id is string => Boolean(id))
          .map((id) => [id, taskFor(id)]),
      )}
      tenantId={tenantId}
    />
  );

  return render(wrapSidebar(sidebar, runtime));
}

function wrapSidebar(
  ui: ReactElement,
  runtime = threadTestRuntime(),
  queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  }),
) {
  return (
    <QueryClientProvider client={queryClient}>
      <TeamHubRuntimeProvider runtime={runtime}>
        <MemoryRouter>{ui}</MemoryRouter>
      </TeamHubRuntimeProvider>
    </QueryClientProvider>
  );
}
