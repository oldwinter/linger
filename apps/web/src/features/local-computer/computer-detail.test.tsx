import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, expect, it, vi } from "vitest";
import type { TeamHubLocalComputerPage } from "@/features/teamhub/teamhub-types";
import { ComputerDetail } from "./computer-detail";

afterEach(() => {
  cleanup();
  delete (window as { lingerDesktop?: unknown }).lingerDesktop;
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it("uses the target Computer platform for the required update", async () => {
  vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
  const computer: TeamHubLocalComputerPage["items"][number] = {
    computer_id: "windows",
    display_name: "Windows PC",
    status: "online",
    platform: "win32",
    upgrade_required: true,
    active_operations: 0,
    workspace_grants: [],
    runtimes: [],
  };
  const props = {
    agents: [],
    agentAvailabilities: new Map(),
    onOpenAgent: vi.fn(),
    onRemove: vi.fn(),
  };
  const { unmount } = render(<ComputerDetail {...props} computer={computer} />);
  fireEvent.click(screen.getAllByRole("button", { name: "Update" })[0]!);
  expect(
    screen.getByText(
      "irm 'http://localhost:3000/install/linger-computer.ps1' | iex",
    ),
  ).toBeVisible();
  unmount();

  render(
    <ComputerDetail
      {...props}
      computer={{ ...computer, computer_id: "legacy", platform: undefined }}
    />,
  );
  fireEvent.click(screen.getAllByRole("button", { name: "Update" })[0]!);
  expect(screen.getByRole("combobox")).toHaveValue("");
  expect(screen.queryByText(/linger-computer.ps1/)).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole("combobox"));
  fireEvent.click(await screen.findByRole("option", { name: "Linux" }));
  expect(screen.getByText(/curl -fsSL/)).toBeVisible();
});

it("keeps the last reported presentation stable throughout reconnect churn", () => {
  vi.useFakeTimers();
  const computer: TeamHubLocalComputerPage["items"][number] = {
    computer_id: "legacy",
    display_name: "Legacy Computer",
    status: "online",
    upgrade_required: false,
    daemon_version: "0.1.0",
    recommended_version: "0.2.0",
    active_operations: 0,
    workspace_grants: [],
    runtimes: [{ type: "codex", status: "ready", models: [] }],
  };
  const props = {
    agents: [],
    agentAvailabilities: new Map(),
    onOpenAgent: vi.fn(),
    onRemove: vi.fn(),
  };
  const { rerender } = render(
    <ComputerDetail {...props} computer={computer} />,
  );
  expect(screen.getByRole("status")).toHaveTextContent("Ready");
  const offline = {
    ...computer,
    status: "offline" as const,
    daemon_version: undefined,
    recommended_version: undefined,
    runtimes: [
      { type: "codex" as const, status: "error" as const, models: [] },
    ],
  };
  for (let iteration = 0; iteration < 3; iteration++) {
    rerender(<ComputerDetail {...props} computer={offline} />);
    act(() => {
      vi.advanceTimersByTime(2_000);
    });
    rerender(<ComputerDetail {...props} computer={computer} />);
    act(() => {
      vi.advanceTimersByTime(2_000);
    });
    expect(screen.getByRole("status")).toHaveTextContent("Reconnecting");
  }
  rerender(<ComputerDetail {...props} computer={offline} />);
  act(() => {
    vi.advanceTimersByTime(15_000);
  });
  expect(screen.getByRole("status")).toHaveTextContent("Offline");
  // An offline Computer keeps the AI apps and version it last reported.
  expect(screen.getByText("Last seen ready")).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "Advanced" }));
  expect(screen.getByText("0.1.0")).toBeVisible();
  expect(screen.getByText("0.2.0 available")).toBeVisible();
});

it("shows What this Mac can do only for macOS computers", () => {
  const base: TeamHubLocalComputerPage["items"][number] = {
    active_operations: 0,
    computer_id: "comp-1",
    display_name: "Dev Machine",
    platform: "linux",
    runtimes: [{ models: [], status: "ready", type: "codex" }],
    status: "online",
    upgrade_required: false,
    workspace_grants: [],
  };
  const props = {
    agentAvailabilities: new Map(),
    agents: [],
    canDoHref: "/t/tenant-northstar/settings/computers/comp-1/can-do",
    localModelsHref: "/t/tenant-northstar/settings/models?computer=comp-1",
    onOpenAgent: vi.fn(),
    onRemove: vi.fn(),
  };

  const { rerender } = render(
    <MemoryRouter>
      <ComputerDetail {...props} computer={base} />
    </MemoryRouter>,
  );
  expect(
    screen.queryByRole("link", { name: "What this Mac can do" }),
  ).toBeNull();

  rerender(
    <MemoryRouter>
      <ComputerDetail {...props} computer={{ ...base, platform: "win32" }} />
    </MemoryRouter>,
  );
  expect(
    screen.queryByRole("link", { name: "What this Mac can do" }),
  ).toBeNull();

  rerender(
    <MemoryRouter>
      <ComputerDetail {...props} computer={{ ...base, platform: "darwin" }} />
    </MemoryRouter>,
  );
  const canDoLink = screen.getByRole("link", { name: "What this Mac can do" });
  expect(canDoLink).toHaveAttribute(
    "href",
    "/t/tenant-northstar/settings/computers/comp-1/can-do",
  );
  const manageModelsLink = screen.getByRole("link", {
    name: /Manage local models/,
  });
  expect(manageModelsLink).toHaveClass("gap-3.5");
  expect(
    manageModelsLink.querySelector("span.size-8.rounded-lg"),
  ).not.toBeNull();
  expect(canDoLink.querySelector("span.size-8.rounded-lg")).not.toBeNull();

  // Shows live attention status on both the System row and summary ProgressChip.
  const onOpenCanDo = vi.fn();
  rerender(
    <MemoryRouter>
      <ComputerDetail
        {...props}
        computer={{ ...base, platform: "darwin" }}
        onOpenCanDo={onOpenCanDo}
        permissionSummary={{
          attention: 1,
          granted: 1,
          relaunchRequired: false,
          total: 2,
        }}
      />
    </MemoryRouter>,
  );
  expect(screen.getByText("1 needed")).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "Mac permissions" }));
  expect(onOpenCanDo).toHaveBeenCalledOnce();
});

it("keeps Hint wrappers free of competing display classes and double tab stops on interactive chips", () => {
  const computer: TeamHubLocalComputerPage["items"][number] = {
    active_operations: 0,
    computer_id: "comp-mac",
    display_name: "Mac Studio",
    platform: "darwin",
    runtimes: [
      { models: [], status: "authentication_required", type: "codex" },
    ],
    status: "online",
    upgrade_required: false,
    workspace_grants: [
      {
        grant_id: "grant-repo",
        label: "Linger Workspace",
        mode: "workspace-write",
      },
    ],
  };
  render(
    <MemoryRouter>
      <ComputerDetail
        agentAvailabilities={new Map()}
        agents={[]}
        computer={computer}
        onOpenAgent={vi.fn()}
        onRemove={vi.fn()}
      />
    </MemoryRouter>,
  );

  // ComputerRow Hint uses fullWidth ("flex") without stacking inline-flex.
  fireEvent.click(screen.getByRole("button", { name: "Access" }));
  const workspaceTitle = screen.getByText("Linger Workspace");
  const rowHint = workspaceTitle.closest(".group\\/hint");
  expect(rowHint).not.toBeNull();
  const rowClasses = rowHint!.className.split(/\s+/);
  expect(rowClasses).toContain("flex");
  expect(rowClasses).not.toContain("inline-flex");

  // Interactive ProgressChip ("Sign in") does not add tabindex="0" on its Hint wrapper.
  const signInChip = screen.getAllByRole("button", { name: "Sign in" })[0]!;
  expect(signInChip.closest(".group\\/hint")).not.toHaveAttribute("tabindex");

  // Non-interactive ProgressChip ("Connected") keeps tabindex="0" for keyboard hint access.
  const connectedChip = screen.getByText("Connected");
  expect(connectedChip.closest(".group\\/hint")).toHaveAttribute(
    "tabindex",
    "0",
  );
});

it("shows the desktop Prevent sleep switch only for this computer", async () => {
  Object.assign(window, {
    lingerDesktop: {
      computer: {
        getStatus: vi.fn(async () => ({
          bridge: "online",
          runtime: "ready",
          computerId: "this-mac",
          activeOperations: 0,
        })),
        onStatus: vi.fn(() => () => {}),
        enroll: vi.fn(),
      },
      settings: {
        get: vi.fn(async () => ({ preventSleep: false })),
        set: vi.fn(async (patch: { preventSleep: boolean }) => patch),
        onChange: vi.fn(() => () => {}),
      },
    },
  });
  const baseComputer: TeamHubLocalComputerPage["items"][number] = {
    computer_id: "this-mac",
    display_name: "Studio Mac",
    status: "online",
    platform: "darwin",
    upgrade_required: false,
    active_operations: 0,
    workspace_grants: [],
    runtimes: [{ type: "codex", status: "ready", models: [] }],
  };
  const props = {
    agents: [],
    agentAvailabilities: new Map(),
    onOpenAgent: vi.fn(),
  };

  const { rerender } = render(
    <ComputerDetail {...props} computer={baseComputer} />,
  );
  const preventSleepSwitch = await screen.findByRole("switch", {
    name: "Prevent sleep",
  });
  expect(preventSleepSwitch).toBeVisible();
  const preventSleepLabel = preventSleepSwitch.closest("label");
  expect(preventSleepLabel).toHaveClass("gap-3.5");
  expect(
    preventSleepLabel?.querySelector("span.size-8.rounded-lg"),
  ).not.toBeNull();

  rerender(
    <ComputerDetail
      {...props}
      computer={{ ...baseComputer, computer_id: "other-mac" }}
    />,
  );
  expect(screen.queryByRole("switch", { name: "Prevent sleep" })).toBeNull();
});

it("shows agy update instead of the install script when updating an outdated Antigravity CLI", () => {
  const computer: TeamHubLocalComputerPage["items"][number] = {
    computer_id: "mac-1",
    display_name: "Studio Mac",
    status: "online",
    platform: "darwin",
    upgrade_required: false,
    active_operations: 0,
    workspace_grants: [],
    runtimes: [
      {
        type: "antigravity",
        status: "incompatible",
        version: "1.5.9",
        error_code: "RUNTIME_INCOMPATIBLE",
        message: "antigravity version 1.5.9 is below minimum 1.5.12",
        models: [],
      },
    ],
  };
  render(
    <ComputerDetail
      agents={[]}
      agentAvailabilities={new Map()}
      computer={computer}
      onOpenAgent={vi.fn()}
      onRemove={vi.fn()}
    />,
  );
  fireEvent.click(screen.getByRole("button", { name: "Update Antigravity" }));
  expect(
    screen.getByRole("dialog", { name: /Update Antigravity/ }),
  ).toBeVisible();
  expect(screen.getAllByText("agy update").length).toBeGreaterThan(0);
  expect(
    screen.queryByText(/antigravity\.google\/cli\/install\.sh/),
  ).not.toBeInTheDocument();
});

it("tells an older Computer to update Linger instead of offering Antigravity", () => {
  const computer: TeamHubLocalComputerPage["items"][number] = {
    computer_id: "desktop",
    display_name: "Desktop Mac",
    status: "online",
    upgrade_required: false,
    daemon_version: "0.52.0",
    active_operations: 0,
    workspace_grants: [],
    runtimes: [
      { type: "claude", status: "ready", models: [] },
      { type: "codex", status: "not_installed", models: [] },
      { type: "pi", status: "not_installed", models: [] },
    ],
  };
  render(
    <ComputerDetail
      agents={[]}
      agentAvailabilities={new Map()}
      computer={computer}
      onOpenAgent={vi.fn()}
      onRemove={vi.fn()}
    />,
  );
  const apps = screen.getByRole("region", { name: "Harness" });
  expect(apps).toHaveTextContent("Needs a newer LingerX");
  // Codex can still be added; Antigravity cannot until Linger is updated, and
  // Pi is managed under Settings › Models rather than the external Harness rail.
  expect(apps).not.toHaveTextContent("Pi");
  expect(screen.getAllByRole("button", { name: "Add" })).toHaveLength(1);
});

it("shows live in-app diagnostics and actions for this desktop computer instead of CLI command popups", async () => {
  const getStatus = vi
    .fn()
    .mockResolvedValueOnce({
      activeOperations: 2,
      bridge: "online",
      computerId: "this-mac",
      runtime: "ready",
    })
    .mockResolvedValueOnce({
      activeOperations: 0,
      bridge: "online",
      computerId: "this-mac",
      runtime: "ready",
    });
  const enroll = vi.fn(async () => ({ computerId: "this-mac" }));
  const onRefreshStatus = vi.fn();
  Object.assign(window, {
    lingerDesktop: {
      computer: {
        enroll,
        getStatus,
        onStatus: vi.fn(() => () => {}),
      },
      settings: {
        get: vi.fn(async () => ({ preventSleep: false })),
        onChange: vi.fn(() => () => {}),
        set: vi.fn(async (patch: { preventSleep: boolean }) => patch),
      },
    },
  });
  const computer: TeamHubLocalComputerPage["items"][number] = {
    active_operations: 2,
    computer_id: "this-mac",
    display_name: "Studio Mac",
    platform: "darwin",
    runtimes: [{ models: [], status: "ready", type: "codex" }],
    status: "online",
    upgrade_required: false,
    workspace_grants: [],
  };
  render(
    <ComputerDetail
      agentAvailabilities={new Map()}
      agents={[]}
      computer={computer}
      onOpenAgent={vi.fn()}
      onRefreshStatus={onRefreshStatus}
    />,
  );

  expect(await screen.findByText("This computer")).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "Advanced" }));
  expect(screen.getByText("Live diagnostics")).toBeVisible();
  expect(screen.getByText("Active operations")).toBeVisible();
  expect(screen.getByText("2")).toBeVisible();
  expect(
    screen.queryByText(/commands do not run remotely/u),
  ).not.toBeInTheDocument();

  fireEvent.click(screen.getByRole("button", { name: "Check status" }));
  expect(await screen.findByText("Status refreshed.")).toBeVisible();
  expect(getStatus).toHaveBeenCalledTimes(2);
  expect(onRefreshStatus).toHaveBeenCalledTimes(1);

  fireEvent.click(
    screen.getByRole("button", { name: "Reconnect this computer" }),
  );
  expect(enroll).toHaveBeenCalledTimes(1);
});

it("labels remote CLI troubleshooting commands honestly as copyable terminal commands", () => {
  const computer: TeamHubLocalComputerPage["items"][number] = {
    active_operations: 0,
    computer_id: "remote-linux",
    display_name: "Build Box",
    platform: "linux",
    runtimes: [{ models: [], status: "ready", type: "codex" }],
    status: "online",
    upgrade_required: false,
    workspace_grants: [],
  };
  render(
    <ComputerDetail
      agentAvailabilities={new Map()}
      agents={[]}
      computer={computer}
      onOpenAgent={vi.fn()}
    />,
  );

  fireEvent.click(screen.getByRole("button", { name: "Advanced" }));
  expect(
    screen.getByText(
      /Each button reveals a copyable command to run in Terminal on Build Box/u,
    ),
  ).toBeVisible();
  expect(screen.getAllByText("Terminal command").length).toBeGreaterThanOrEqual(
    5,
  );
});

it("prioritizes active and installed harnesses above available ones and shows Agent status inline", () => {
  const computer: TeamHubLocalComputerPage["items"][number] = {
    computer_id: "mac-air",
    display_name: "whitedeMacBook-Air.local",
    status: "online",
    platform: "darwin",
    daemon_version: "0.65.0",
    upgrade_required: false,
    active_operations: 0,
    workspace_grants: [],
    runtimes: [
      { type: "claude", status: "not_installed", models: [] },
      { type: "codex", status: "ready", version: "0.171.0", models: [] },
      { type: "pi", status: "ready", version: "1.6.0", models: [] },
      { type: "antigravity", status: "ready", models: [] },
    ],
  };
  const timestamp = "2026-07-31T09:00:00Z";
  const agent = {
    actor: {
      created_at: timestamp,
      display_name: "Code Reviewer",
      handle: "@code_reviewer",
      id: "actor-reviewer",
      kind: "agent" as const,
      tenant_id: "tenant-1",
    },
    agent_management_id: "agent-reviewer",
    agent_type: "general" as const,
    configuration_revision: 1,
    created_at: timestamp,
    created_by: {
      id: "actor-human",
      kind: "human" as const,
      tenant_id: "tenant-1",
      display_name: "White",
    },
    description: "",
    instructions: "Review PRs.",
    runtime: {
      model: "openai/gpt-5.4",
      placement: {
        computer_id: "mac-air",
        runtime_type: "claude" as const,
        type: "local" as const,
      },
    },
    skill_bindings: [],
    updated_at: timestamp,
    visibility_scope: "workspace" as const,
  };
  const agentAvailabilities = new Map([
    [
      "actor-reviewer",
      {
        activeTaskCount: 0,
        available: false,
        label: "Needs attention",
        localRuntimeStatus: {
          computer_id: "mac-air",
          computer_status: "online" as const,
          display_name: "whitedeMacBook-Air.local",
          runtime_type: "claude" as const,
          status: "authentication_required" as const,
        },
        status: "error" as const,
      },
    ],
  ]);

  render(
    <ComputerDetail
      activeRuntime="codex"
      agentAvailabilities={agentAvailabilities}
      agents={[agent]}
      computer={computer}
      onOpenAgent={vi.fn()}
      onRemove={vi.fn()}
    />,
  );

  // OS and app version sit directly on the hero card without requiring hover.
  expect(screen.getByText("macOS · App 0.65.0")).toBeVisible();

  // Active and installed harnesses precede available ones on the horizontal rail.
  const harnessRegion = screen.getByRole("region", { name: "Harness" });
  const harnessText = harnessRegion.textContent ?? "";
  expect(harnessText).not.toContain("Pi");
  expect(harnessText.indexOf("Codex")).toBeLessThan(
    harnessText.indexOf("Antigravity"),
  );
  expect(harnessText.indexOf("Antigravity")).toBeLessThan(
    harnessText.indexOf("Claude Code"),
  );
  expect(harnessRegion).toHaveTextContent("In use");

  // Agent attention reason renders inline on the card without hovering.
  const agentButton = screen.getByRole("button", { name: /Code Reviewer/ });
  expect(agentButton).toHaveTextContent("Claude Code sign-in needed");
  // Non-full-width Hint inside the horizontal rail keeps `inline-flex` without stacking `flex`.
  expect(agentButton.parentElement).toHaveClass("inline-flex");
  expect(agentButton.parentElement).not.toHaveClass("flex");

  // Left-edge section hints anchor to the start so tooltips never clip against the sidebar.
  const harnessHint = screen.getByRole("tooltip", {
    hidden: true,
    name: /One ready harness is enough/,
  });
  expect(harnessHint).toHaveClass("left-0");
  expect(harnessHint).not.toHaveClass("-translate-x-1/2");
});

it("wraps all 8 BYOR runtime choices and stacks setup steps on mobile viewports", () => {
  const computer = {
    active_operations: 0,
    computer_id: "mac-empty",
    daemon_version: "0.74.0",
    display_name: "Empty Mac",
    platform: "darwin" as const,
    runtimes: [
      { models: [], status: "not_installed" as const, type: "claude" as const },
      { models: [], status: "not_installed" as const, type: "codex" as const },
      { models: [], status: "not_installed" as const, type: "pi" as const },
      {
        models: [],
        status: "not_installed" as const,
        type: "antigravity" as const,
      },
      { models: [], status: "not_installed" as const, type: "gemini" as const },
      { models: [], status: "not_installed" as const, type: "cursor" as const },
      {
        models: [],
        status: "not_installed" as const,
        type: "opencode" as const,
      },
      { models: [], status: "not_installed" as const, type: "hermes" as const },
    ],
    status: "online" as const,
    upgrade_required: false,
    workspace_grants: [],
  };

  render(
    <ComputerDetail
      agentAvailabilities={new Map()}
      agents={[]}
      computer={computer}
      onOpenAgent={vi.fn()}
      onRemove={vi.fn()}
    />,
  );

  fireEvent.click(screen.getByRole("button", { name: "Set up Claude Code" }));
  const dialog = screen.getByRole("dialog");
  const hermesOption = within(dialog).getByRole("button", { name: "Hermes" });
  expect(hermesOption.parentElement).toHaveClass("flex-wrap", "max-w-full");
  const stepsList = dialog.querySelector("ol");
  expect(stepsList).toHaveClass("grid-cols-1", "sm:grid-cols-3");
});
