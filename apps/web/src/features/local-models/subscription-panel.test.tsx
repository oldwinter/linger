import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubLocalComputerPage } from "@/features/teamhub/teamhub-types";
import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import zhCN from "@/i18n/locales/zh-CN.json";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import type { ModelSourceSwitcher } from "./model-source-panel";
import type {
  ModelSourceComputerAgent,
  ModelSourceStatus,
  ModelSourceSwitchRequest,
} from "./model-source-queries";
import { SubscriptionPanel } from "./subscription-panel";

type InventoryComputer = TeamHubLocalComputerPage["items"][number];

const tenantId = "tenant-northstar";

function createComputer(): InventoryComputer {
  return {
    active_operations: 0,
    computer_id: "comp-studio",
    display_name: "Studio Mac",
    runtimes: [
      {
        models: [
          {
            allowed_reasoning_effort: ["low", "medium", "high"],
            default_reasoning_effort: "medium",
            id: "claude-sonnet-4-6",
            is_default: true,
            label: "Claude Sonnet 4.6",
          },
        ],
        status: "ready",
        type: "claude",
        version: "claude-code 2.1.0",
      },
      {
        models: [
          {
            allowed_reasoning_effort: ["low", "medium", "high"],
            default_reasoning_effort: "medium",
            id: "gpt-5.4",
            is_default: true,
            label: "GPT-5.4",
          },
        ],
        status: "ready",
        type: "codex",
        version: "codex-cli 0.171.0",
      },
      {
        models: [
          {
            allowed_reasoning_effort: ["low", "medium", "high", "xhigh"],
            default_reasoning_effort: "medium",
            id: "gemini-4-neon",
            is_default: true,
            label: "Gemini 4 Neon",
          },
          {
            allowed_reasoning_effort: [],
            id: "gemini-flash-plain",
            label: "Gemini Flash Plain",
          },
        ],
        status: "ready",
        type: "antigravity",
        version: "antigravity 1.9.0",
      },
    ],
    status: "online",
    upgrade_required: false,
    workspace_grants: [
      { grant_id: "grant_1", label: "Workspace", mode: "workspace-write" },
    ],
  };
}

const sampleAgents: ModelSourceComputerAgent[] = [
  {
    actor_id: "actor_anotherme",
    agent_id: "agent_anotherme",
    agent_type: "anotherme",
    busy: false,
    follows_another_me_runtime: false,
    model: "claude-sonnet-4-6",
    name: "Another Me",
    reasoning_effort: "medium",
    runtime: "claude",
  },
  {
    actor_id: "actor_coder",
    agent_id: "agent_coder",
    agent_type: "general",
    busy: true,
    follows_another_me_runtime: true,
    model: "claude-sonnet-4-6",
    name: "Coder",
    pending_switch: {
      model: "gemini-4-neon",
      reasoning_effort: "xhigh",
      runtime: "antigravity",
    },
    reasoning_effort: "high",
    runtime: "claude",
  },
  {
    actor_id: "actor_custom",
    agent_id: "agent_custom",
    agent_type: "general",
    busy: false,
    follows_another_me_runtime: false,
    model: "gpt-5.4",
    name: "Custom Analyst",
    reasoning_effort: "low",
    runtime: "codex",
  },
];

const defaultStatus: ModelSourceStatus = {
  byok: { configured: false, key_saved: false },
  direct_pi: true,
  mode: "subscription",
  reasoning_effort: "medium",
  runtime: "claude",
  runtime_model: "claude-sonnet-4-6",
};

function renderPanel(options?: {
  agents?: ModelSourceComputerAgent[];
  computer?: InventoryComputer;
  requestSpy?: (body: ModelSourceSwitchRequest) => void;
  status?: ModelSourceStatus;
}) {
  const runtime = createTestTeamHubRuntime();
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const request = vi.fn(options?.requestSpy);
  const switcher: ModelSourceSwitcher = {
    clearFeedback: vi.fn(),
    failure: undefined,
    pending: undefined,
    request,
    saveRevision: 0,
  };
  const view = render(
    <MemoryRouter>
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <SubscriptionPanel
            agents={options?.agents ?? sampleAgents}
            computer={options?.computer ?? createComputer()}
            computerName="Studio Mac"
            disabled={false}
            offline={false}
            status={options?.status ?? defaultStatus}
            switcher={switcher}
            tenantId={tenantId}
          />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>
    </MemoryRouter>,
  );
  return { ...view, request };
}

afterEach(() => {
  cleanup();
  resetLanguageForTest();
});

describe("SubscriptionPanel batch refactor", () => {
  it("separates Batch Agent Runtime & Model and Multi-subscription Account Pool sections with live counts and pending queue", () => {
    const { container } = renderPanel();

    const batchSection = container.querySelector(
      '[data-subscription-section="batch"]',
    ) as HTMLElement;
    const poolSection = container.querySelector(
      '[data-subscription-section="pool"]',
    ) as HTMLElement;
    expect(batchSection).not.toBeNull();
    expect(poolSection).not.toBeNull();

    expect(
      within(batchSection).getByRole("heading", {
        name: "Batch Agent Runtime & Model",
      }),
    ).toBeVisible();
    expect(
      within(batchSection).getByText(
        "Applies to 3 Agents on Studio Mac (2 idle · 1 running)",
      ),
    ).toBeVisible();
    expect(
      within(batchSection).getByText(
        /1 Agent has a pending switch queued for after its current turn/u,
      ),
    ).toBeVisible();
    expect(
      within(batchSection).getByText(/Pending → Antigravity · gemini-4-neon/u),
    ).toBeVisible();

    // Section 2 preserves Multi-subscription account pool and #683 Antigravity native vault.
    expect(
      within(poolSection).getByText(
        "Section 2 · Multi-subscription Account Pool",
      ),
    ).toBeVisible();

    // Light/dark theme safety: never emit hardcoded dark: classes.
    expect(batchSection.innerHTML).not.toMatch(/\bdark:/u);
  });

  it("lets owner select Antigravity + Gemini 4 Neon + XHigh with default defer busy policy and hides effort for no-effort models", async () => {
    const { request } = renderPanel();

    // Select Antigravity runtime.
    fireEvent.click(screen.getByRole("button", { name: "Select Antigravity" }));

    const modelSelect = screen.getByLabelText("Model");
    expect(modelSelect).toHaveValue("gemini-4-neon");

    // Thinking depth group shows Antigravity Gemini 4 Neon's allowed efforts.
    const effortGroup = screen.getByRole("group", { name: "Thinking depth" });
    expect(
      within(effortGroup).getByRole("button", { name: "Low" }),
    ).toBeVisible();
    expect(
      within(effortGroup).getByRole("button", { name: "Medium" }),
    ).toBeVisible();
    expect(
      within(effortGroup).getByRole("button", { name: "High" }),
    ).toBeVisible();
    const xhighButton = within(effortGroup).getByRole("button", {
      name: "XHigh",
    });
    fireEvent.click(xhighButton);
    expect(xhighButton).toHaveAttribute("aria-pressed", "true");

    // Default busy policy is defer.
    const deferRadio = screen.getByRole("radio", {
      name: /Switch idle now; apply to busy Agents after their current turn/u,
    });
    expect(deferRadio).toBeChecked();

    fireEvent.click(screen.getByRole("button", { name: "Apply to 3 Agents" }));

    expect(request).toHaveBeenCalledTimes(1);
    expect(request).toHaveBeenCalledWith({
      mode: "subscription",
      model: "gemini-4-neon",
      on_busy: "defer",
      reasoning_effort: "xhigh",
      runtime: "antigravity",
    });

    // Switching to a model with no allowed_reasoning_effort hides the Thinking depth selector.
    fireEvent.click(modelSelect);
    fireEvent.click(
      await screen.findByRole("option", { name: "Gemini Flash Plain" }),
    );
    expect(screen.queryByRole("group", { name: "Thinking depth" })).toBeNull();
  });

  it("supports skip policy, selected Agent targeting, and destructive confirmation for terminate when busy Agents exist", () => {
    const { request } = renderPanel();

    fireEvent.click(screen.getByRole("button", { name: "Select Antigravity" }));

    // Switch to Selected Agents scope and narrow to Coder (busy) only.
    fireEvent.click(
      screen.getByRole("button", { name: "Selected Agents (3/3)" }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Clear" }));
    expect(
      screen.getByRole("button", { name: "Switch to Antigravity" }),
    ).toBeDisabled();

    fireEvent.click(screen.getByRole("checkbox", { name: /Coder/u }));
    expect(
      screen.getByRole("button", { name: "Apply to 1 Agent" }),
    ).toBeEnabled();

    // Skip policy submits directly without destructive modal.
    fireEvent.click(
      screen.getByRole("radio", { name: /Switch idle Agents only/u }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Apply to 1 Agent" }));
    expect(request).toHaveBeenLastCalledWith({
      agent_ids: ["actor_coder"],
      agent_scope: "selected",
      mode: "subscription",
      model: "gemini-4-neon",
      on_busy: "skip",
      reasoning_effort: "medium",
      runtime: "antigravity",
    });

    // Terminate policy requires explicit confirmation dialog when busy targeted Agents exist.
    request.mockClear();
    fireEvent.click(
      screen.getByRole("radio", {
        name: /Stop running tasks and switch all immediately/u,
      }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Apply to 1 Agent" }));
    expect(request).not.toHaveBeenCalled();

    const dialog = screen.getByRole("dialog", {
      name: "Stop running tasks and switch now?",
    });
    expect(within(dialog).getByText(/Coder/u)).toBeVisible();
    fireEvent.click(
      within(dialog).getByRole("button", { name: "Terminate & Switch" }),
    );
    expect(request).toHaveBeenCalledTimes(1);
    expect(request).toHaveBeenCalledWith({
      agent_ids: ["actor_coder"],
      agent_scope: "selected",
      mode: "subscription",
      model: "gemini-4-neon",
      on_busy: "terminate",
      reasoning_effort: "medium",
      runtime: "antigravity",
    });
  });

  it("renders clean zh-CN copy with zero forbidden terms or exclamation marks", async () => {
    await setLanguage("zh-CN");
    const { container } = renderPanel();

    const text = container.textContent ?? "";
    expect(text).toContain(zhCN.localModels.subscriptionBatchHeading);
    expect(text).toContain(zhCN.localModels.subscriptionPoolHeading);
    expect(text).toContain(zhCN.localModels.subscriptionEffortLabel);
    expect(text).toContain(zhCN.localModels.subscriptionOnBusyDeferTitle);
    expect(text).not.toContain("\u667a\u80fd\u4f53");
    expect(text).not.toMatch(/[!！]/u);
  });

  it("omits on_busy (server reject probe) instead of blind terminate when cached targeted Agents show none busy", () => {
    const { request } = renderPanel({
      agents: [
        {
          actor_id: "actor_idle",
          agent_id: "agent_idle",
          agent_type: "anotherme",
          busy: false,
          follows_another_me_runtime: false,
          model: "claude-sonnet-4-6",
          name: "Another Me",
          runtime: "claude",
        },
      ],
    });

    fireEvent.click(screen.getByRole("button", { name: "Select Antigravity" }));
    fireEvent.click(
      screen.getByRole("radio", {
        name: /Stop running tasks and switch all immediately/u,
      }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Apply to 1 Agent" }));

    expect(request).toHaveBeenCalledTimes(1);
    const payload = request.mock.calls[0]?.[0];
    expect(payload).toMatchObject({
      mode: "subscription",
      runtime: "antigravity",
    });
    expect(payload).not.toHaveProperty("on_busy");
  });
});
