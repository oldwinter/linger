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

import { InterfaceContext } from "@/features/rooms/interface-mode/workspace-context";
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
  magpieActive?: boolean;
  magpieTakenOverRuntimes?: ReadonlySet<string>;
  requestSpy?: (body: ModelSourceSwitchRequest) => void;
  simple?: boolean;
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
  const panel = (
    <SubscriptionPanel
      agents={options?.agents ?? sampleAgents}
      computer={options?.computer ?? createComputer()}
      computerName="Studio Mac"
      disabled={false}
      magpieActive={options?.magpieActive}
      magpieTakenOverRuntimes={options?.magpieTakenOverRuntimes}
      offline={false}
      status={options?.status ?? defaultStatus}
      switcher={switcher}
      tenantId={tenantId}
    />
  );
  const wrapped = options?.simple ? (
    <InterfaceContext.Provider
      value={
        {
          mode: "simple",
          simple: true,
        } as unknown as Parameters<typeof InterfaceContext.Provider>[0]["value"]
      }
    >
      {panel}
    </InterfaceContext.Provider>
  ) : (
    panel
  );
  const view = render(
    <MemoryRouter>
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          {wrapped}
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
  it("renders Batch Agent Runtime & Model and read-only Antigravity account card with live counts and pending queue", () => {
    const { container } = renderPanel();

    const batchSection = container.querySelector(
      '[data-subscription-section="batch"]',
    ) as HTMLElement;
    const antigravitySection = container.querySelector(
      "[data-antigravity-accounts]",
    ) as HTMLElement;
    expect(batchSection).not.toBeNull();
    expect(antigravitySection).not.toBeNull();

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
    expect(
      within(batchSection)
        .getByText(/Idle · 2/u)
        .closest(".town-badge"),
    ).toHaveClass("town-badge-success");
    expect(
      within(batchSection)
        .getByText(/Running · 1/u)
        .closest(".town-badge"),
    ).toHaveClass("town-badge-warning");
    expect(
      within(batchSection)
        .getByText(/Pending → Antigravity · gemini-4-neon/u)
        .closest(".town-badge"),
    ).toHaveClass("town-badge-warning");
    for (const readyBadge of within(batchSection).getAllByText("Ready")) {
      expect(readyBadge).toHaveClass("town-badge", "town-badge-success");
    }

    expect(
      within(antigravitySection).getByRole("heading", {
        name: "Antigravity accounts",
      }),
    ).toBeVisible();

    // Light/dark theme safety: never emit hardcoded dark: classes.
    expect(batchSection.innerHTML).not.toMatch(/\bdark:/u);
    expect(antigravitySection.innerHTML).not.toMatch(/\bdark:/u);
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

    // Batch scope & busy policy default to All Agents + defer in a compact collapsed summary.
    expect(
      screen.getByText("All Agents (3) · Busy: switch after turn"),
    ).toBeVisible();
    const optionsToggle = screen.getByRole("button", { name: "Batch options" });
    expect(optionsToggle).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(optionsToggle);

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
    fireEvent.click(screen.getByRole("button", { name: "Batch options" }));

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
    expect(text).toContain(zhCN.localModels.antigravityAccountsHeading);
    expect(text).toContain(zhCN.localModels.subscriptionEffortLabel);
    expect(text).toContain(zhCN.localModels.subscriptionOnBusyDeferShort);
    expect(text).not.toContain("\u667a\u80fd\u4f53");
    expect(text).not.toMatch(/[!！]/u);

    // Expanding batch options also renders clean zh-CN copy.
    fireEvent.click(
      screen.getByRole("button", {
        name: zhCN.localModels.subscriptionBatchOptionsToggle,
      }),
    );
    expect(container.textContent ?? "").toContain(
      zhCN.localModels.subscriptionOnBusyDeferTitle,
    );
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
    fireEvent.click(screen.getByRole("button", { name: "Batch options" }));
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

  it("splits Magpie-routed vs Direct runtimes and keeps read-only Antigravity card when Magpie is active", () => {
    const { container } = renderPanel({
      magpieActive: true,
      magpieTakenOverRuntimes: new Set(["claude", "codex", "opencode", "pi"]),
    });

    const batchSection = container.querySelector(
      '[data-subscription-section="batch"]',
    ) as HTMLElement;
    const antigravitySection = container.querySelector(
      "[data-antigravity-accounts]",
    ) as HTMLElement;

    expect(
      within(batchSection).getByRole("heading", {
        name: "Agent Runtime & Model",
      }),
    ).toBeVisible();
    expect(
      within(batchSection).getByText("Magpie · Claude Code"),
    ).toBeVisible();

    const magpieGroup = batchSection.querySelector(
      '[data-runtime-group="magpie"]',
    ) as HTMLElement;
    const directGroup = batchSection.querySelector(
      '[data-runtime-group="direct"]',
    ) as HTMLElement;
    expect(magpieGroup).not.toBeNull();
    expect(directGroup).not.toBeNull();
    expect(within(magpieGroup).getByText("Claude Code")).toBeVisible();
    expect(within(magpieGroup).getByText("Codex")).toBeVisible();
    expect(within(magpieGroup).queryByText("Antigravity")).toBeNull();
    expect(within(directGroup).getByText("Antigravity")).toBeVisible();
    expect(within(directGroup).queryByText("Claude Code")).toBeNull();

    // Contextual hint switches cleanly between Magpie-routed and direct runtimes.
    expect(
      within(batchSection).getByText(
        /Upstream routing, quotas, and failover for Claude Code are managed in Magpie/u,
      ),
    ).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Select Antigravity" }));
    expect(
      within(batchSection).getByText(
        /Antigravity uses native direct sign-in and bypasses Magpie/u,
      ),
    ).toBeVisible();

    expect(antigravitySection).not.toBeNull();
    expect(
      within(antigravitySection).getByRole("heading", {
        name: "Antigravity accounts",
      }),
    ).toBeVisible();
  });

  it("renders clean zh-CN Magpie-active copy with zero forbidden terms or exclamation marks", async () => {
    await setLanguage("zh-CN");
    const { container } = renderPanel({
      magpieActive: true,
      magpieTakenOverRuntimes: new Set(["claude", "codex", "opencode", "pi"]),
    });

    const text = container.textContent ?? "";
    expect(text).toContain(zhCN.localModels.subscriptionBatchHeadingMagpie);
    expect(text).toContain(zhCN.localModels.subscriptionRuntimeGroupMagpie);
    expect(text).toContain(zhCN.localModels.subscriptionRuntimeGroupDirect);
    expect(text).toContain(zhCN.localModels.antigravityAccountsHeading);
    expect(text).not.toContain("\u667a\u80fd\u4f53");
    expect(text).not.toMatch(/[!！]/u);
  });

  it("shows Antigravity active account email and custom CLI override caption in standard mode, keeping simple mode uncluttered", async () => {
    const computer = createComputer();
    computer.runtimes = computer.runtimes.map((item) =>
      item.type === "antigravity"
        ? {
            ...item,
            account_email: "oldwinter9@gmail.com",
            executable_override: "~/.lingerx/tools/agy-locked",
            executable_override_source: "env",
          }
        : item,
    );

    const standard = renderPanel({ computer });
    const agyRow = standard.container.querySelector(
      '[data-runtime-row="antigravity"]',
    ) as HTMLElement;
    expect(agyRow).not.toBeNull();
    expect(
      agyRow.querySelector("[data-runtime-account-email]"),
    ).toHaveTextContent("Account: oldwinter9@gmail.com");
    expect(agyRow.querySelector("[data-runtime-custom-cli]")).toHaveTextContent(
      "Custom CLI",
    );
    expect(
      agyRow.querySelector("[data-runtime-executable-override]"),
    ).toHaveTextContent(
      "Override via LINGER_ANTIGRAVITY_PATH: ~/.lingerx/tools/agy-locked",
    );
    standard.unmount();

    await setLanguage("zh-CN");
    const simpleZh = renderPanel({ computer, simple: true });
    const agyRowSimple = simpleZh.container.querySelector(
      '[data-runtime-row="antigravity"]',
    ) as HTMLElement;
    expect(
      agyRowSimple.querySelector("[data-runtime-account-email]"),
    ).toHaveTextContent("oldwinter9@gmail.com");
    expect(
      agyRowSimple.querySelector("[data-runtime-custom-cli]"),
    ).toHaveTextContent(zhCN.localModels.subscriptionRuntimeCustomCliBadge);
    // Simple mode keeps the row uncluttered by omitting the technical path line.
    expect(
      agyRowSimple.querySelector("[data-runtime-executable-override]"),
    ).toBeNull();
  });
});
