import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import type { ContextType } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { InterfaceContext } from "@/features/rooms/interface-mode/workspace-context";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubRestartResumeSettings } from "@/features/teamhub/teamhub-types";
import { setLanguage } from "@/i18n/language";
import zhCN from "@/i18n/locales/zh-CN.json";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import {
  teamHubErrorResponse,
  type TestRouteHandler,
} from "@/test/teamhub-test-server";

import { RestartRecoverySettings } from "./restart-recovery-settings";

type InterfaceContextValue = NonNullable<ContextType<typeof InterfaceContext>>;

function makeInterfaceMode(mode: "simple" | "expert"): InterfaceContextValue {
  return {
    ComposerTools: () => null,
    Invitation: () => null,
    busy: false,
    choose: vi.fn(),
    completed: vi.fn(),
    createRoom: vi.fn(),
    direct: false,
    explore: vi.fn(),
    inChat: false,
    invitation: undefined,
    invite: vi.fn(),
    markExplored: vi.fn(),
    openActions: vi.fn(),
    openSearch: vi.fn(),
    openSettings: vi.fn(),
    pending: 0,
    preview: false,
    reason: undefined,
    request: undefined,
    returnToChat: vi.fn(),
    rooms: [],
    setRequest: vi.fn(),
    showExplore: false,
    simple: mode === "simple",
  };
}

function renderSettings({
  mode = "simple",
  runtime = createTestTeamHubRuntime(),
}: {
  mode?: "simple" | "expert";
  runtime?: ReturnType<typeof createTestTeamHubRuntime>;
} = {}) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const view = render(
    <QueryClientProvider client={queryClient}>
      <TeamHubRuntimeProvider runtime={runtime}>
        <InterfaceContext.Provider value={makeInterfaceMode(mode)}>
          <RestartRecoverySettings tenantId="tenant-northstar" />
        </InterfaceContext.Provider>
      </TeamHubRuntimeProvider>
    </QueryClientProvider>,
  );
  return { queryClient, runtime, ...view };
}

afterEach(async () => {
  cleanup();
  await setLanguage("en");
});

describe("RestartRecoverySettings", () => {
  it("renders a single toggle with caption in Simple Mode and hides Expert tuning controls", async () => {
    renderSettings({ mode: "simple" });

    const section = await screen.findByTestId("restart-recovery-settings");
    expect(section).toHaveAttribute("data-mode", "simple");

    const toggle = screen.getByRole("switch", {
      name: "Auto-resume interrupted work after restart",
    });
    expect(toggle).toBeChecked();
    expect(
      screen.getByText(
        "Automatically continues recently interrupted chats and tasks after an update or unexpected restart.",
      ),
    ).toBeVisible();

    expect(
      screen.queryByRole("combobox", { name: "Auto-resume freshness window" }),
    ).toBeNull();
    expect(
      screen.queryByRole("combobox", {
        name: "Max automatic retries per interrupted task",
      }),
    ).toBeNull();
    expect(
      screen.queryByRole("combobox", {
        name: "Max concurrent post-restart resumes",
      }),
    ).toBeNull();
    expect(
      screen.queryByRole("combobox", {
        name: "Behavior after manual quit (Cmd+Q)",
      }),
    ).toBeNull();
  });

  it("reveals all four Expert Mode controls and saves optimistic updates via PUT", async () => {
    const runtime = createTestTeamHubRuntime();
    let persisted: TeamHubRestartResumeSettings = {
      enabled: true,
      max_auto_attempts: 2,
      max_concurrent_resumes: 2,
      resume_after_manual_quit: false,
      staleness_window_minutes: 20,
      updated_at: "2026-12-14T00:00:00Z",
    };
    const putHandler = vi.fn<TestRouteHandler>(({ body }) => {
      persisted = {
        ...persisted,
        ...(body as Partial<TeamHubRestartResumeSettings>),
        updated_at: "2026-12-14T01:00:00Z",
      };
      return persisted;
    });
    runtime.server
      .on(
        "GET",
        "/v1/tenants/{tenantId}/restart-resume-settings",
        () => persisted,
      )
      .on("PUT", "/v1/tenants/{tenantId}/restart-resume-settings", putHandler);

    renderSettings({ mode: "expert", runtime });

    const section = await screen.findByTestId("restart-recovery-settings");
    expect(section).toHaveAttribute("data-mode", "expert");

    const freshnessSelect = screen.getByRole("combobox", {
      name: "Auto-resume freshness window",
    });
    const retriesSelect = screen.getByRole("combobox", {
      name: "Max automatic retries per interrupted task",
    });
    const concurrentSelect = screen.getByRole("combobox", {
      name: "Max concurrent post-restart resumes",
    });
    const manualQuitSelect = screen.getByRole("combobox", {
      name: "Behavior after manual quit (Cmd+Q)",
    });

    expect(freshnessSelect).toHaveTextContent("20 min (Default)");
    expect(retriesSelect).toHaveTextContent("2 (Default)");
    expect(concurrentSelect).toHaveTextContent("2 (Default)");
    expect(manualQuitSelect).toHaveTextContent(
      "Offer manual Resume button (Default)",
    );

    // Update freshness window to 30 min.
    fireEvent.click(freshnessSelect);
    fireEvent.click(await screen.findByRole("option", { name: "30 min" }));
    await waitFor(() =>
      expect(putHandler).toHaveBeenCalledWith(
        expect.objectContaining({
          body: { staleness_window_minutes: 30 },
          params: { tenantId: "tenant-northstar" },
        }),
      ),
    );
    expect(freshnessSelect).toHaveTextContent("30 min");

    // Update manual quit behavior to auto-resume.
    fireEvent.click(manualQuitSelect);
    fireEvent.click(
      await screen.findByRole("option", {
        name: "Auto-resume within freshness window",
      }),
    );
    await waitFor(() =>
      expect(putHandler).toHaveBeenLastCalledWith(
        expect.objectContaining({
          body: { resume_after_manual_quit: true },
        }),
      ),
    );

    // Toggling master switch OFF disables sub-controls cleanly.
    const masterSwitch = screen.getByRole("switch", {
      name: "Auto-resume interrupted work after restart",
    });
    fireEvent.click(masterSwitch);
    await waitFor(() => expect(masterSwitch).not.toBeChecked());
    expect(freshnessSelect).toBeDisabled();
    expect(retriesSelect).toBeDisabled();
    expect(concurrentSelect).toBeDisabled();
    expect(manualQuitSelect).toBeDisabled();
  });

  it("rolls back optimistic toggle and shows an alert when PUT fails", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on(
      "PUT",
      "/v1/tenants/{tenantId}/restart-resume-settings",
      () => teamHubErrorResponse(500, "INTERNAL_ERROR", "db busy"),
    );

    renderSettings({ mode: "simple", runtime });

    const toggle = await screen.findByRole("switch", {
      name: "Auto-resume interrupted work after restart",
    });
    expect(toggle).toBeChecked();

    fireEvent.click(toggle);

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(
      "Could not save restart recovery settings. Try again.",
    );
    expect(toggle).toBeChecked();
  });

  it("recovers from an initial load failure when Retry is clicked", async () => {
    const runtime = createTestTeamHubRuntime();
    let failedOnce = false;
    runtime.server.on(
      "GET",
      "/v1/tenants/{tenantId}/restart-resume-settings",
      () => {
        if (!failedOnce) {
          failedOnce = true;
          return teamHubErrorResponse(503, "UNAVAILABLE", "starting");
        }
        return {
          enabled: true,
          max_auto_attempts: 2,
          max_concurrent_resumes: 2,
          resume_after_manual_quit: false,
          staleness_window_minutes: 20,
          updated_at: "2026-12-14T00:00:00Z",
        };
      },
    );

    renderSettings({ mode: "simple", runtime });

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Could not load restart recovery settings.",
    );
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(
      await screen.findByRole("switch", {
        name: "Auto-resume interrupted work after restart",
      }),
    ).toBeChecked();
  });

  it("renders complete zh-CN translations in Expert Mode", async () => {
    await setLanguage("zh-CN");
    renderSettings({ mode: "expert" });

    const section = await screen.findByTestId("restart-recovery-settings");
    expect(section).toHaveTextContent(
      zhCN.restartRecoverySettings.sectionTitle,
    );
    expect(section).toHaveTextContent(
      zhCN.restartRecoverySettings.autoResumeLabel,
    );
    expect(section).toHaveTextContent(
      zhCN.restartRecoverySettings.autoResumeCaption,
    );
    expect(section).toHaveTextContent(
      zhCN.restartRecoverySettings.freshnessWindowLabel,
    );
    expect(section).toHaveTextContent(
      zhCN.restartRecoverySettings.maxRetriesLabel,
    );
    expect(section).toHaveTextContent(
      zhCN.restartRecoverySettings.maxConcurrentLabel,
    );
    expect(section).toHaveTextContent(
      zhCN.restartRecoverySettings.manualQuitLabel,
    );
  });

  it("normalizes Go null, empty object, and out-of-range restart-resume settings to safe defaults (#1242)", async () => {
    // 1. Go null fields must never pollute triggers or options with "null min" / "null".
    const nullRuntime = createTestTeamHubRuntime();
    nullRuntime.server.on(
      "GET",
      "/v1/tenants/{tenantId}/restart-resume-settings",
      () => ({
        enabled: true,
        max_auto_attempts: null,
        max_concurrent_resumes: null,
        resume_after_manual_quit: null,
        staleness_window_minutes: null,
      }),
    );

    const firstView = renderSettings({ mode: "expert", runtime: nullRuntime });
    const freshnessSelect = await screen.findByRole("combobox", {
      name: "Auto-resume freshness window",
    });
    const retriesSelect = screen.getByRole("combobox", {
      name: "Max automatic retries per interrupted task",
    });
    const concurrentSelect = screen.getByRole("combobox", {
      name: "Max concurrent post-restart resumes",
    });
    expect(freshnessSelect).toHaveTextContent("20 min (Default)");
    expect(retriesSelect).toHaveTextContent("2 (Default)");
    expect(concurrentSelect).toHaveTextContent("2 (Default)");
    fireEvent.click(freshnessSelect);
    const options = await screen.findAllByRole("option");
    expect(options.map((el) => el.textContent)).toEqual([
      "10 min",
      "20 min (Default)",
      "30 min",
      "60 min",
    ]);
    firstView.unmount();

    // 2. Empty object {} in zh-CN must never leak raw "{minutes}" or "{count}" placeholders.
    await setLanguage("zh-CN");
    const emptyRuntime = createTestTeamHubRuntime();
    emptyRuntime.server.on(
      "GET",
      "/v1/tenants/{tenantId}/restart-resume-settings",
      () => ({}),
    );
    const secondView = renderSettings({
      mode: "expert",
      runtime: emptyRuntime,
    });
    const zhSection = await screen.findByTestId("restart-recovery-settings");
    expect(zhSection.textContent).not.toContain("{minutes}");
    expect(zhSection.textContent).not.toContain("{count}");
    expect(zhSection.textContent).not.toContain("null");
    expect(
      screen.getByRole("combobox", {
        name: zhCN.restartRecoverySettings.freshnessWindowLabel,
      }),
    ).toHaveTextContent(
      zhCN.restartRecoverySettings.freshnessOptionMinutesDefault.replace(
        "{minutes}",
        "20",
      ),
    );
    secondView.unmount();

    // 3. Out-of-range values (-5 / 0 / 999999) fall back to defaults without polluting options.
    await setLanguage("en");
    const rangeRuntime = createTestTeamHubRuntime();
    rangeRuntime.server.on(
      "GET",
      "/v1/tenants/{tenantId}/restart-resume-settings",
      () => ({
        enabled: true,
        max_auto_attempts: 0,
        max_concurrent_resumes: 999_999,
        resume_after_manual_quit: false,
        staleness_window_minutes: -5,
        updated_at: "2026-12-14T00:00:00Z",
      }),
    );
    const thirdView = renderSettings({ mode: "expert", runtime: rangeRuntime });
    const boundedFreshness = await screen.findByRole("combobox", {
      name: "Auto-resume freshness window",
    });
    expect(boundedFreshness).toHaveTextContent("20 min (Default)");
    expect(
      screen.getByRole("combobox", {
        name: "Max automatic retries per interrupted task",
      }),
    ).toHaveTextContent("2 (Default)");
    expect(
      screen.getByRole("combobox", {
        name: "Max concurrent post-restart resumes",
      }),
    ).toHaveTextContent("2 (Default)");
    fireEvent.click(boundedFreshness);
    const boundedOptions = await screen.findAllByRole("option");
    expect(boundedOptions.map((el) => el.textContent)).toEqual([
      "10 min",
      "20 min (Default)",
      "30 min",
      "60 min",
    ]);
    thirdView.unmount();
  });

  it("gates controls read-only for Enterprise member role, allows admin, and locks same-tick applyPatch (#1456)", async () => {
    const memberRuntime = createTestTeamHubRuntime();
    const memberPut = vi.fn();
    memberRuntime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/enterprise/status",
      () => ({
        caller_role: "member",
        enterprise_mode: true,
        license: {
          edition: "enterprise",
          state: "active",
          valid: true,
        },
        occupied_seats: 5,
        strict_airgap: false,
      }),
    );
    memberRuntime.server.on(
      "PUT",
      "/v1/tenants/{tenantId}/restart-resume-settings",
      memberPut,
    );

    const memberView = renderSettings({
      mode: "expert",
      runtime: memberRuntime,
    });
    const memberSwitch = await screen.findByRole("switch", {
      name: "Auto-resume interrupted work after restart",
    });
    await waitFor(() => expect(memberSwitch).toBeDisabled());
    expect(
      screen.getByTestId("restart-recovery-admin-managed-notice"),
    ).toBeVisible();
    fireEvent.click(memberSwitch);
    expect(memberPut).not.toHaveBeenCalled();
    memberView.unmount();

    // Admin can edit and rapid double-toggles only fire one PUT while in-flight.
    const adminRuntime = createTestTeamHubRuntime();
    let resolvePut!: (value: unknown) => void;
    const adminPut = vi.fn(
      () =>
        new Promise((resolve) => {
          resolvePut = resolve;
        }),
    );
    adminRuntime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/enterprise/status",
      () => ({
        caller_role: "admin",
        enterprise_mode: true,
        license: {
          edition: "enterprise",
          state: "active",
          valid: true,
        },
        occupied_seats: 5,
        strict_airgap: false,
      }),
    );
    adminRuntime.server.on(
      "PUT",
      "/v1/tenants/{tenantId}/restart-resume-settings",
      adminPut,
    );

    renderSettings({ mode: "simple", runtime: adminRuntime });
    const adminSwitch = await screen.findByRole("switch", {
      name: "Auto-resume interrupted work after restart",
    });
    expect(adminSwitch).toBeEnabled();
    fireEvent.click(adminSwitch);
    fireEvent.click(adminSwitch);
    await waitFor(() => expect(adminPut).toHaveBeenCalledTimes(1));
    resolvePut({
      enabled: false,
      max_auto_attempts: 2,
      max_concurrent_resumes: 2,
      resume_after_manual_quit: false,
      staleness_window_minutes: 20,
      updated_at: "2026-12-15T00:00:00Z",
    });
  });
});
