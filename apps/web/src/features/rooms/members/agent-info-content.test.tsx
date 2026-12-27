import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { StrictMode, type ContextType, type ReactNode } from "react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { starterAgentMessages } from "@/features/teamhub/starter-agent.messages";
import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import zhCN from "@/i18n/locales/zh-CN.json";
import {
  createTestTeamHubRuntime,
  type TestTeamHubRuntime,
} from "@/test/teamhub-test-runtime";
import { teamHubData } from "@/features/teamhub/teamhub-api";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { InterfaceContext } from "../interface-mode/workspace-context";
import { AgentInfoContent } from "./agent-info-content";
import { translate } from "@/i18n/language";
import { agentInfoMessages } from "./agent-info.messages";
import { PanelFooterAction, PanelFooterActions } from "./panel-footer-actions";

async function setup(
  options: {
    runtime?: ReturnType<typeof createTestTeamHubRuntime>;
    agentName?: string;
    roomId?: string;
    runtimeDetails?: ReactNode;
    onSaveName?: (name: string) => Promise<unknown>;
    onEditIdentity?: () => void;
    detailsActions?: ReactNode;
  } = {},
) {
  const {
    runtime = createTestTeamHubRuntime(),
    agentName = "Codex",
    roomId,
    runtimeDetails,
    onSaveName,
    onEditIdentity,
    detailsActions,
  } = options;
  const registration = (await readTenantAgents(runtime)).items.find(
    (item) => item.actor.display_name === agentName,
  )!;
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const content = (nameBusy: boolean) => (
    <QueryClientProvider client={queryClient}>
      <TeamHubRuntimeProvider runtime={runtime}>
        <MemoryRouter>
          <AgentInfoContent
            canEditIdentity={Boolean(onEditIdentity)}
            canEditName={Boolean(onSaveName)}
            onEditIdentity={onEditIdentity}
            nameBusy={nameBusy}
            onSaveName={onSaveName}
            tenantId="tenant-northstar"
            actor={registration.actor}
            availability={{
              status: "online",
              label: "Online",
              active_task_count: 0,
            }}
            details={<p>Read-only Agent details</p>}
            detailsActions={detailsActions}
            roomId={roomId}
            runtimeDetails={runtimeDetails}
          />
        </MemoryRouter>
      </TeamHubRuntimeProvider>
    </QueryClientProvider>
  );
  const view = render(content(false));
  return {
    runtime,
    registration,
    setNameBusy: (busy: boolean) => view.rerender(content(busy)),
  };
}

describe("Agent Info", () => {
  afterEach(() => resetLanguageForTest());
  it("shows Details, Tasks, Routines, Look Around, Connectors, Skills, and Memory tabs in a single non-wrapping scrollable strip with WAI-ARIA keyboard navigation", async () => {
    await setup();
    expect(await screen.findByRole("tab", { name: "Details" })).toBeVisible();
    const tablist = screen.getByRole("tablist", { name: "Agent settings" });
    expect(tablist).toHaveClass("flex-nowrap", "overflow-x-auto");
    expect(tablist).not.toHaveClass("flex-wrap");
    const tabs = within(tablist);
    const allTabs = tabs.getAllByRole("tab");
    expect(allTabs.map((tab) => tab.textContent)).toEqual([
      "Details",
      "Tasks",
      "Automations",
      "Look Around",
      "Connectors",
      "Skills",
      "Memory",
    ]);
    // Pills stay compact without stretching or clipping labels such as Connectors.
    for (const tab of allTabs) {
      expect(tab).toHaveClass(
        "rounded-full",
        "shrink-0",
        "whitespace-nowrap",
        "min-h-9",
        "md:min-h-8",
      );
      expect(tab).not.toHaveClass("h-7", "truncate", "w-[92px]");
    }
    expect(allTabs[0]).not.toHaveClass("flex-1");

    // Roving tabIndex and ArrowRight / ArrowLeft / End / Home keyboard navigation.
    expect(allTabs[0]).toHaveAttribute("tabindex", "0");
    expect(allTabs[1]).toHaveAttribute("tabindex", "-1");
    allTabs[0]!.focus();
    fireEvent.keyDown(allTabs[0]!, { key: "ArrowRight" });
    expect(allTabs[1]).toHaveFocus();
    expect(allTabs[1]).toHaveAttribute("aria-selected", "true");
    expect(allTabs[1]).toHaveAttribute("tabindex", "0");
    expect(allTabs[0]).toHaveAttribute("tabindex", "-1");

    const lastTab = allTabs.at(-1)!;
    fireEvent.keyDown(allTabs[1]!, { key: "End" });
    expect(lastTab).toHaveFocus();
    expect(lastTab).toHaveAttribute("aria-selected", "true");

    fireEvent.keyDown(lastTab, { key: "ArrowRight" });
    expect(allTabs[0]).toHaveFocus();
    expect(allTabs[0]).toHaveAttribute("aria-selected", "true");

    fireEvent.keyDown(allTabs[0]!, { key: "ArrowLeft" });
    expect(lastTab).toHaveFocus();
    expect(lastTab).toHaveAttribute("aria-selected", "true");

    fireEvent.keyDown(lastTab, { key: "Home" });
    expect(allTabs[0]).toHaveFocus();
    expect(allTabs[0]).toHaveAttribute("aria-selected", "true");
  });

  it("explains assigned tasks need an open Room when opened outside a Room", async () => {
    await setup();
    fireEvent.click(await screen.findByRole("tab", { name: "Tasks" }));
    expect(
      await screen.findByText(
        "Open this Agent from a Room to view its assigned tasks.",
        undefined,
        { timeout: 10_000 },
      ),
    ).toBeVisible();
  });

  it("opens the Look Around tab read-only for non-owners and editable for owners", async () => {
    await setup();
    fireEvent.click(await screen.findByRole("tab", { name: "Look Around" }));
    expect(await screen.findByText("Hard read-only")).toBeVisible();
    expect(screen.getByText("Suggestions Queue")).toBeVisible();
    expect(
      await screen.findByText(
        "View-only: only this Agent's owner can change Look Around settings, run sweeps, or act on suggestions.",
      ),
    ).toBeVisible();
    expect(
      screen.getByRole("switch", { name: "Enable Look Around sweeps" }),
    ).toBeDisabled();
    expect(
      screen.getByRole("button", { name: "Save schedule" }),
    ).toBeDisabled();
    expect(
      screen.getByRole("button", { name: "Run sweep now" }),
    ).toBeDisabled();
  });

  it("enables Look Around mutation controls when the viewer owns the Agent", async () => {
    await setup({ onEditIdentity: vi.fn() });
    fireEvent.click(await screen.findByRole("tab", { name: "Look Around" }));
    expect(
      await screen.findByRole("switch", { name: "Enable Look Around sweeps" }),
    ).not.toBeDisabled();
    expect(
      screen.getByRole("button", { name: "Save schedule" }),
    ).not.toBeDisabled();
    expect(
      screen.getByRole("button", { name: "Run sweep now" }),
    ).not.toBeDisabled();
    expect(
      screen.queryByText(/only this Agent's owner/i),
    ).not.toBeInTheDocument();
  });

  it("shows Connectors directly without a collapsible section", async () => {
    await setup();
    expect(await screen.findByText("Online")).toBeVisible();
    fireEvent.click(screen.getByRole("tab", { name: "Connectors" }));
    expect(await screen.findByRole("region", { name: "Gmail" })).toBeVisible();
    expect(screen.queryByRole("button", { name: "Connectors" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Activity" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Runtime" })).toBeNull();
  });

  it("explains routines are per Room when opened outside a Room", async () => {
    await setup();
    fireEvent.click(await screen.findByRole("tab", { name: "Automations" }));
    expect(
      await screen.findByText(
        "Open this Agent from a Room to see its automations there.",
      ),
    ).toBeVisible();
  });

  it("reuses the Room routines panel scoped to routines the Agent created or executes", async () => {
    const runtime = createTestTeamHubRuntime();
    const registration = (await readTenantAgents(runtime)).items.find(
      (item) => item.actor.display_name === "Codex",
    )!;
    const routine = {
      cadence: { kind: "daily" as const, time: "09:00", timezone: "UTC" },
      created_at: "2026-10-14T00:00:00Z",
      created_by_actor_id: "human-1",
      enabled: true,
      instruction: "Do it",
      revision: 1,
      room_id: "room-1",
      updated_at: "2026-10-14T00:00:00Z",
    };
    const list = vi.fn(() => ({
      items: [
        {
          ...routine,
          id: "r1",
          name: "Created by agent",
          instruction: "Created by agent",
          created_by_actor_id: registration.actor.id,
        },
        {
          ...routine,
          id: "r2",
          name: "Executed by agent",
          instruction: "Executed by agent",
          mention_actor_id: registration.actor.id,
        },
        {
          ...routine,
          id: "r3",
          name: "Someone else",
          instruction: "Someone else",
          mention_actor_id: "agent-other",
        },
      ],
      page: { has_more: false },
    }));
    runtime.server.on("GET", "/v0/rooms/{roomId}/routines", list);
    await setup({ runtime, roomId: "room-1" });
    fireEvent.click(await screen.findByRole("tab", { name: "Automations" }));
    expect(await screen.findByText("Created by agent")).toBeVisible();
    expect(screen.getByText("Executed by agent")).toBeVisible();
    expect(screen.queryByText("Someone else")).toBeNull();
    expect(screen.queryByText("Showing routines in this Room")).toBeNull();
    expect(list).toHaveBeenCalledWith(
      expect.objectContaining({ params: { roomId: "room-1" } }),
    );
    expect(
      screen.getAllByRole("switch", { name: /^Pause automation:/ }),
    ).toHaveLength(2);
    fireEvent.click(screen.getByRole("button", { name: "New automation" }));
    expect(screen.queryByRole("combobox", { name: "Mention" })).toBeNull();
  });

  it("keeps Skills out of Details and Connectors in their own tab", async () => {
    await setup();
    expect(await screen.findByText("Online")).toBeVisible();
    expect(screen.getByText("Read-only Agent details")).toBeVisible();
    expect(screen.getByRole("tab", { name: "Details" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    expect(screen.queryByRole("region", { name: "Skills" })).toBeNull();
    expect(screen.queryByText("Review Changes")).toBeNull();
    expect(screen.queryByRole("tab", { name: "Logs" })).toBeNull();
    fireEvent.click(screen.getByRole("tab", { name: "Connectors" }));
    expect(screen.getByText("Read-only Agent details")).not.toBeVisible();
    expect(await screen.findByRole("region", { name: "Gmail" })).toBeVisible();
    expect(screen.queryByRole("region", { name: "Slack" })).toBeNull();
    expect(screen.queryByText("Not connected")).toBeNull();
    expect(
      screen.getByRole("link", { name: "Connect another app" }),
    ).toHaveAttribute("href", "/t/tenant-northstar/apps");
    fireEvent.click(screen.getByRole("tab", { name: "Details" }));
    expect(screen.getByText("Read-only Agent details")).toBeVisible();
    fireEvent.click(screen.getByRole("tab", { name: "Connectors" }));
    expect(screen.queryByRole("button", { name: "Activity" })).toBeNull();
  });
  it("marks an editable avatar with a pencil badge and a focusable hint", async () => {
    const onEditIdentity = vi.fn();
    await setup({ onEditIdentity });
    const edit = screen.getByRole("button", { name: "Edit avatar" });
    expect(edit.querySelector("[data-avatar-edit-badge]")).not.toBeNull();
    const hint = screen.getByRole("tooltip");
    expect(hint).toHaveTextContent("Edit avatar");
    // The hint wraps the button and opens on its keyboard focus, not only hover.
    expect(edit.parentElement).toContainElement(hint);
    expect(hint.className).toContain("group-has-[:focus-visible]/hint:visible");
    expect(edit.querySelector("[title]")).toBeNull();
    fireEvent.click(edit);
    expect(onEditIdentity).toHaveBeenCalledOnce();
  });

  it("shows no avatar edit badge without permission", async () => {
    await setup();
    expect(
      screen.queryByRole("button", { name: "Edit avatar" }),
    ).not.toBeInTheDocument();
    expect(document.querySelector("[data-avatar-edit-badge]")).toBeNull();
    expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();
  });

  it("returns keyboard focus after editing or cancelling the name", async () => {
    const onSaveName = vi.fn().mockResolvedValue(undefined);
    await setup({ onSaveName });
    const edit = await screen.findByRole("button", { name: "Edit name Codex" });
    fireEvent.click(edit);
    const name = screen.getByRole("textbox", { name: "Agent name" });
    fireEvent.keyDown(name, { key: "Escape" });
    expect(
      screen.getByRole("button", { name: "Edit name Codex" }),
    ).toHaveFocus();
    fireEvent.click(screen.getByRole("button", { name: "Edit name Codex" }));
    const next = screen.getByRole("textbox", { name: "Agent name" });
    fireEvent.change(next, { target: { value: "Codex Reviewer" } });
    fireEvent.keyDown(next, { key: "Enter" });
    await waitFor(() =>
      expect(onSaveName).toHaveBeenCalledWith("Codex Reviewer"),
    );
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "Edit name Codex" }),
      ).toHaveFocus(),
    );
  });

  it("restores focus only after a failed name save finishes", async () => {
    let rejectSave: (reason: Error) => void = () => {};
    const onSaveName = vi.fn(
      () =>
        new Promise((_, reject) => {
          rejectSave = reject;
        }),
    );
    const { setNameBusy } = await setup({ onSaveName });
    fireEvent.click(
      await screen.findByRole("button", { name: "Edit name Codex" }),
    );
    const input = screen.getByRole("textbox", { name: "Agent name" });
    fireEvent.change(input, { target: { value: "New name" } });
    fireEvent.keyDown(input, { key: "Enter" });
    setNameBusy(true);
    expect(input).toBeDisabled();
    await act(async () => rejectSave(new Error("Save failed")));
    expect(input).toBeDisabled();
    setNameBusy(false);
    await waitFor(() => expect(input).toHaveFocus());
  });
  it("includes message-only routines in a 1:1 DM with the Agent", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", "/v0/rooms/{roomId}/routines", () => ({
      items: [
        {
          cadence: {
            kind: "daily" as const,
            hour: 9,
            minute: 0,
            timezone: "UTC",
          },
          created_at: "2026-10-14T00:00:00Z",
          created_by_actor_id: "actor-jenny",
          enabled: true,
          id: "dm-msg-only",
          instruction: "Stand up and stretch",
          name: "Stretch break",
          next_run_at: "2027-01-01T09:00:00Z",
          revision: 1,
          room_id: "room-dm-codex",
          updated_at: "2026-10-14T00:00:00Z",
        },
      ],
      page: { has_more: false },
    }));
    await setup({ runtime, roomId: "room-dm-codex" });
    fireEvent.click(await screen.findByRole("tab", { name: "Automations" }));
    expect(await screen.findByText("Stretch break")).toBeVisible();
    expect(screen.getByText(/Message only$/)).toBeVisible();
  });

  it("exposes runtimeDetails in a card-styled collapsible Model & Runtime section inside Details", async () => {
    await setup({
      runtimeDetails: <p>Local · Mac Studio · Codex</p>,
    });
    const toggle = await screen.findByRole("button", {
      name: translate(agentInfoMessages.modelAndRuntime),
    });
    expect(toggle).toHaveClass(
      "rounded-xl",
      "border",
      "border-app-border",
      "bg-app-surface",
      "px-4",
    );
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByText("Local · Mac Studio · Codex")).toBeNull();
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByText("Local · Mac Studio · Codex")).toBeVisible();
  });

  it("switches directly to the in-drawer Skills tab from Details and gives Skills tab top breathing room without conflicting px-4", async () => {
    await setup();
    const button = await screen.findByRole("button", {
      name: /Skills & capabilities/i,
    });
    expect(button).toBeVisible();
    fireEvent.click(button);

    const skillsTab = screen.getByRole("tab", { name: "Skills" });
    expect(skillsTab).toHaveAttribute("aria-selected", "true");
    const panel = screen.getByRole("tabpanel", { name: "Skills" });
    expect(panel).toHaveClass("pt-4", "pb-6");
    expect(panel).not.toHaveClass("px-4");
  });

  it("shows a subtle pencil cue, guards IME Enter, and pins footer actions sticky at the bottom", async () => {
    const onSaveName = vi.fn().mockResolvedValue(undefined);
    const onDelete = vi.fn();
    await setup({
      onSaveName,
      detailsActions: (
        <PanelFooterActions label="Agent actions">
          <PanelFooterAction danger onClick={onDelete}>
            Delete Agent
          </PanelFooterAction>
        </PanelFooterActions>
      ),
    });

    const edit = await screen.findByRole("button", { name: "Edit name Codex" });
    expect(edit).toBeVisible();

    const footer = screen.getByRole("group", { name: "Agent actions" });
    expect(footer).toHaveClass("sticky", "bottom-0", "bg-card", "border-t");
    fireEvent.click(
      within(footer).getByRole("button", { name: "Delete Agent" }),
    );
    expect(onDelete).toHaveBeenCalledOnce();

    fireEvent.click(edit);
    const input = screen.getByRole("textbox", { name: "Agent name" });
    fireEvent.change(input, { target: { value: "Codex Composing" } });
    fireEvent.compositionStart(input);
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onSaveName).not.toHaveBeenCalled();
    fireEvent.compositionEnd(input);
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() =>
      expect(onSaveName).toHaveBeenCalledWith("Codex Composing"),
    );
  });

  it("prefills localized starter Agent name on inline edit and skips no-op saves", async () => {
    const runtime = createTestTeamHubRuntime();
    const base = runtime.seed.tenantAgents.find(
      (item) => item.actor.display_name === "Codex",
    )!;
    const starterName = starterAgentMessages.researchName.source;
    base.actor.display_name = starterName;
    const onSaveName = vi.fn().mockResolvedValue(undefined);
    await setLanguage("zh-CN");
    await setup({ runtime, agentName: starterName, onSaveName });

    const editLabel = zhCN.agentInfo.editName.replace(
      "{name}",
      zhCN.starterAgent.researchName,
    );
    fireEvent.click(await screen.findByRole("button", { name: editLabel }));
    const input = screen.getByRole("textbox", {
      name: zhCN.agentInfo.agentName,
    });
    expect(input).toHaveValue(zhCN.starterAgent.researchName);

    // Leaving unchanged skips save.
    fireEvent.blur(input);
    expect(onSaveName).not.toHaveBeenCalled();

    // Typing back the stored English default skips save.
    fireEvent.click(screen.getByRole("button", { name: editLabel }));
    const secondInput = screen.getByRole("textbox", {
      name: zhCN.agentInfo.agentName,
    });
    fireEvent.change(secondInput, { target: { value: starterName } });
    fireEvent.blur(secondInput);
    expect(onSaveName).not.toHaveBeenCalled();

    // Editing to a new name persists verbatim.
    const nextName = `${zhCN.starterAgent.researchName} Pro`;
    fireEvent.click(screen.getByRole("button", { name: editLabel }));
    const thirdInput = screen.getByRole("textbox", {
      name: zhCN.agentInfo.agentName,
    });
    fireEvent.change(thirdInput, { target: { value: nextName } });
    fireEvent.blur(thirdInput);
    await waitFor(() => expect(onSaveName).toHaveBeenCalledWith(nextName));
  });

  it("keeps consistent top breathing room across all 7 Agent Info sub-tabs", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server
      .on("GET", "/v0/rooms/{roomId}/routines", () => ({
        items: [],
        page: { has_more: false },
      }))
      .on("GET", "/v0/tenants/{tenantId}/agents/{agentId}/look-around", () => ({
        agent_actor_id: "actor-agent-codex",
        enabled: true,
        cadence_preset: "weekdays_4h",
        interval_hours: 4,
        active_hours_start: 9,
        active_hours_end: 18,
        timezone: "UTC",
        max_duration_sec: 300,
        scope_repos: [],
        scope_channels: [],
        last_status: "idle",
        consecutive_failures: 0,
      }))
      .on(
        "GET",
        "/v0/tenants/{tenantId}/agents/{agentId}/look-around/suggestions",
        () => ({
          items: [],
          active_count: 0,
          max_active_suggestions: 5,
          featured_suggestions_limit: 3,
        }),
      );

    await setup({ runtime, roomId: "room-dm-codex" });

    // Details tab
    const detailsPanel = await screen.findByRole("tabpanel", {
      name: "Details",
    });
    expect(detailsPanel).toHaveClass("pt-4");

    // Tasks, Look Around, Connectors, Skills, Memory tabpanels all share pt-4 pb-6.
    for (const tabName of [
      "Tasks",
      "Look Around",
      "Connectors",
      "Skills",
      "Memory",
    ]) {
      fireEvent.click(screen.getByRole("tab", { name: tabName }));
      const panel = await screen.findByRole("tabpanel", { name: tabName });
      expect(panel).toHaveClass("pt-4", "pb-6");
    }

    // Automations delegates scrolling to RemindersPanel, whose agenda applies pt-4 pb-6.
    fireEvent.click(screen.getByRole("tab", { name: "Automations" }));
    const automationsPanel = await screen.findByRole("tabpanel", {
      name: "Automations",
    });
    await within(automationsPanel).findByText(
      "No automations in this room yet.",
    );
    expect(
      within(automationsPanel).getByTestId("panel-routines").firstElementChild,
    ).toHaveClass("pt-4", "pb-6");
  });

  it("places sticky footer actions at the end of the Details tabpanel after all sections", async () => {
    await setup({
      detailsActions: (
        <PanelFooterActions label="Agent actions">
          <PanelFooterAction danger onClick={vi.fn()}>
            Delete Agent
          </PanelFooterAction>
        </PanelFooterActions>
      ),
    });

    const detailsPanel = await screen.findByRole("tabpanel", {
      name: "Details",
    });
    const footer = screen.getByRole("group", { name: "Agent actions" });
    expect(detailsPanel.lastElementChild).toBe(footer);
  });

  it("consolidates to 4 calm tabs in Everyday Mode and keeps BackgroundCard accessible in Details", async () => {
    const runtime = createTestTeamHubRuntime();
    const registration = (await readTenantAgents(runtime)).items.find(
      (item) => item.actor.display_name === "Codex",
    )!;
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter>
            <InterfaceContext.Provider
              value={
                { simple: true } as unknown as ContextType<
                  typeof InterfaceContext
                >
              }
            >
              <AgentInfoContent
                actor={registration.actor}
                details={<p>Everyday details</p>}
                tenantId="tenant-northstar"
              />
            </InterfaceContext.Provider>
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const tablist = await screen.findByRole("tablist", {
      name: "Agent settings",
    });
    const allTabs = within(tablist).getAllByRole("tab");
    expect(allTabs.map((tab) => tab.textContent)).toEqual([
      "Details",
      "Tasks",
      "Skills",
      "Memory",
    ]);

    // ArrowRight wraps cleanly within the 4 Everyday tabs.
    fireEvent.keyDown(allTabs[0]!, { key: "End" });
    expect(allTabs[3]).toHaveAttribute("aria-selected", "true");
    fireEvent.keyDown(allTabs[3]!, { key: "ArrowRight" });
    expect(allTabs[0]).toHaveAttribute("aria-selected", "true");

    // Background card stays accessible inside Everyday Agent Info Details.
    expect(
      await screen.findByRole("button", { name: /Background card/ }),
    ).toBeVisible();
  });

  it("mounts embedded BackgroundCard inside Details tab under StrictMode and preserves full edit/save flow", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server
      .on(
        "GET",
        "/v0/tenants/{tenantId}/agents/{agentId}/background-card",
        () => ({
          content: "Drawer brief",
          source_id: "drawer-src-1",
          can_edit: true,
        }),
      )
      .on(
        "PUT",
        "/v0/tenants/{tenantId}/agents/{agentId}/background-card",
        ({ body }) => ({
          content: (body as { content: string }).content,
          source_id: "drawer-src-2",
          can_edit: true,
        }),
      );
    const registration = (await readTenantAgents(runtime)).items.find(
      (item) => item.actor.display_name === "Codex",
    )!;
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <StrictMode>
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <MemoryRouter>
              <AgentInfoContent
                accountId="account-1"
                actor={registration.actor}
                canEditBackgroundCard
                details={<p>Agent instructions</p>}
                tenantId="tenant-northstar"
              />
            </MemoryRouter>
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </StrictMode>,
    );

    const toggle = await screen.findByRole("button", {
      name: "Background card",
    });
    expect(toggle.closest("section")).toHaveAttribute(
      "data-background-card-embedded",
      "true",
    );
    fireEvent.click(toggle);
    expect(await screen.findByText("Drawer brief")).toBeVisible();
    fireEvent.click(
      await screen.findByRole("button", { name: "Edit background" }),
    );
    const area = screen.getByRole("textbox");
    fireEvent.change(area, { target: { value: "Saved from Agent Info" } });
    fireEvent.click(screen.getByRole("button", { name: "Save background" }));
    expect(
      await screen.findByText("Saved from Agent Info", { selector: "p" }),
    ).toBeVisible();
  });
});

function readTenantAgents(runtime: TestTeamHubRuntime) {
  return teamHubData(
    runtime.client.api.GET("/v0/tenants/{tenantId}/agents", {
      params: { path: { tenantId: "tenant-northstar" } },
    }),
  );
}
