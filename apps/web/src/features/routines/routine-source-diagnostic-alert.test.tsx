// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { clearToasts } from "@/components/ui/toast-store";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubRoomListItem,
  TeamHubRoutine,
  TeamHubRoutineRun,
} from "@/features/teamhub/teamhub-types";
import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import zhDiagnosticShard from "@/i18n/locales/lingerx/automation-source-diagnostics.zh-CN.json";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { RoutinesPage } from "./routines-page";
import * as diagnosticModel from "./source-diagnostic-model";

const zhDiag = zhDiagnosticShard.automationSourceDiagnostics;

const TENANT_ID = "tenant-diag";
const ROOM_ID = "room-ops";

function sampleRooms(): TeamHubRoomListItem[] {
  return [
    {
      id: ROOM_ID,
      tenant_id: TENANT_ID,
      name: "Release Ops",
      description: "Release coordination",
      kind: "room",
      created_by: {
        id: "actor-human",
        tenant_id: TENANT_ID,
        kind: "human",
        display_name: "Alex",
      },
      latest_room_seq: 1,
      read_through_room_seq: 1,
      unread_mention_count: 0,
      unread_message_count: 0,
      created_at: "2026-12-01T00:00:00Z",
      updated_at: "2026-12-01T00:00:00Z",
    },
  ];
}

function sampleRoutines(): TeamHubRoutine[] {
  return [
    {
      id: "rt-healthy",
      room_id: ROOM_ID,
      created_by_actor_id: "actor-human",
      name: "Healthy Release Digest",
      instruction: "Summarize shipped PRs",
      cadence: { kind: "daily", timezone: "UTC", hour: 9, minute: 0 },
      last_fire_status: "fired",
      last_fire_at: "2026-12-22T01:00:00Z",
      enabled: true,
      revision: 1,
      created_at: "2026-12-01T00:00:00Z",
      updated_at: "2026-12-22T01:00:00Z",
    },
    {
      id: "rt-auth-401",
      room_id: ROOM_ID,
      created_by_actor_id: "actor-human",
      name: "GitHub PR Watch",
      instruction: "Check open pull requests",
      cadence: {
        kind: "every_n_minutes",
        interval_minutes: 30,
        timezone: "UTC",
      },
      last_fire_status: "failed_missing_source",
      last_fire_at: "2026-12-22T01:10:00Z",
      last_fire_detail:
        'source "GitHub" failed: HTTP 401 Unauthorized: Bad credentials (Authorization: Bearer ghp_secretExampleToken123456)',
      enabled: true,
      revision: 2,
      created_at: "2026-12-02T00:00:00Z",
      updated_at: "2026-12-22T01:10:00Z",
    },
    {
      id: "rt-transient-500",
      room_id: ROOM_ID,
      created_by_actor_id: "actor-human",
      name: "GitHub CI Status Sync",
      instruction: "Check nightly CI checks",
      cadence: {
        kind: "every_n_minutes",
        interval_minutes: 20,
        timezone: "UTC",
      },
      last_fire_status: "failed_missing_source",
      last_fire_at: "2026-12-22T01:20:00Z",
      last_fire_detail:
        'source "GitHub" failed: HTTP 500 Internal Server Error (outbound_circuit_open)',
      enabled: true,
      revision: 3,
      created_at: "2026-12-03T00:00:00Z",
      updated_at: "2026-12-22T01:20:00Z",
    },
    {
      id: "rt-unknown",
      room_id: ROOM_ID,
      created_by_actor_id: "actor-human",
      name: "Linear Triage Sync",
      instruction: "Check escalated issues",
      cadence: { kind: "daily", timezone: "UTC", hour: 10, minute: 0 },
      last_fire_status: "failed_missing_source",
      last_fire_at: "2026-12-22T01:30:00Z",
      last_fire_detail:
        'source "Linear" failed: unexpected response schema on page 3',
      enabled: true,
      revision: 4,
      created_at: "2026-12-04T00:00:00Z",
      updated_at: "2026-12-22T01:30:00Z",
    },
  ];
}

function renderGlobalAutomationsPage(
  routines: TeamHubRoutine[] = sampleRoutines(),
) {
  const runtime = createTestTeamHubRuntime();
  const sampleRuns: TeamHubRoutineRun[] = [
    {
      id: "run-original-401",
      tenant_id: TENANT_ID,
      room_id: ROOM_ID,
      routine_id: "rt-auth-401",
      trigger_kind: "scheduled",
      status: "failed_missing_source",
      started_at: "2026-12-22T01:10:00Z",
      finished_at: "2026-12-22T01:10:02Z",
      error_message: 'source "GitHub" failed: HTTP 401 Unauthorized',
      created_at: "2026-12-22T01:10:00Z",
      updated_at: "2026-12-22T01:10:02Z",
    },
  ];

  runtime.server
    .on("GET", "/v0/tenants/{tenantId}/routines", () => ({
      items: routines,
      page: { has_more: false },
    }))
    .on("GET", "/v0/tenants/{tenantId}/rooms", () => ({
      items: sampleRooms(),
      page: { has_more: false },
    }))
    .on("GET", "/v0/tenants/{tenantId}/agents", () => ({
      items: [],
      page: { has_more: false },
    }))
    .on("GET", "/v0/routines/{routineId}/runs", () => ({
      items: sampleRuns,
      page: { has_more: false },
    }));

  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });

  return render(
    <QueryClientProvider client={queryClient}>
      <TeamHubRuntimeProvider runtime={runtime}>
        <MemoryRouter initialEntries={[`/t/${TENANT_ID}/automations`]}>
          <Routes>
            <Route element={<RoutinesPage />} path="/t/:tenantId/automations" />
          </Routes>
        </MemoryRouter>
      </TeamHubRuntimeProvider>
    </QueryClientProvider>,
  );
}

describe("Global Automations source disconnect diagnostics (#1986)", () => {
  afterEach(() => {
    cleanup();
    clearToasts();
    resetLanguageForTest();
  });

  it("renders localized zh-CN triage guidance for 401 auth, 500 outbound_circuit_open, unknown errors, and leaves healthy rows alert-free", async () => {
    await setLanguage("zh-CN");
    renderGlobalAutomationsPage();

    // Healthy routine renders without any missing-source alert.
    await screen.findByTestId("global-routine-row-rt-healthy");
    expect(
      screen.queryByTestId("global-routine-missing-source-rt-healthy"),
    ).toBeNull();

    // 1. HTTP 401 auth failure -> localized auth guidance, no raw English leaked before expand.
    const authAlert = screen.getByTestId(
      "global-routine-missing-source-rt-auth-401",
    );
    expect(authAlert).toHaveAttribute(
      "data-diagnostic-kind",
      "auth_credential",
    );
    expect(authAlert.textContent).toContain(zhDiag.categoryAuth);
    expect(authAlert.textContent).toContain(
      zhDiag.sourceBadge.replace("{source}", "GitHub"),
    );
    expect(authAlert.textContent).toContain(
      zhDiag.summaryAuthWithSource.replace("{source}", "GitHub"),
    );
    expect(authAlert.textContent).not.toContain('source "GitHub" failed');
    expect(authAlert.textContent).not.toContain("ghp_secretExampleToken123456");
    expect(
      authAlert.querySelector(`a[href="/t/${TENANT_ID}/settings/apps"]`),
    ).not.toBeNull();

    // 2. HTTP 500 + outbound_circuit_open -> transient guidance advising retry later, not reauth.
    const transientAlert = screen.getByTestId(
      "global-routine-missing-source-rt-transient-500",
    );
    expect(transientAlert).toHaveAttribute(
      "data-diagnostic-kind",
      "transient_service",
    );
    expect(transientAlert.textContent).toContain(zhDiag.categoryTransient);
    expect(transientAlert.textContent).toContain(
      zhDiag.sourceBadge.replace("{source}", "GitHub"),
    );
    expect(transientAlert.textContent).toContain(
      zhDiag.summaryTransientWithSource.replace("{source}", "GitHub"),
    );
    expect(transientAlert.textContent).not.toContain("outbound_circuit_open");
    expect(
      transientAlert.querySelector(`a[href="/t/${TENANT_ID}/settings/apps"]`),
    ).not.toBeNull();

    // 3. Unknown free-text failure -> honest neutral copy without guessing root cause.
    const unknownAlert = screen.getByTestId(
      "global-routine-missing-source-rt-unknown",
    );
    expect(unknownAlert).toHaveAttribute("data-diagnostic-kind", "unknown");
    expect(unknownAlert.textContent).toContain(zhDiag.categoryUnknown);
    expect(unknownAlert.textContent).toContain(
      zhDiag.sourceBadge.replace("{source}", "Linear"),
    );
    expect(unknownAlert.textContent).toContain(
      zhDiag.summaryUnknownWithSource.replace("{source}", "Linear"),
    );
    expect(unknownAlert.textContent).not.toContain(
      "unexpected response schema",
    );

    // 4. Expand & collapse technical details verifies redacted diagnostic text.
    const authToggle = screen.getByTestId(
      "global-routine-missing-source-toggle-rt-auth-401",
    );
    expect(authToggle).toHaveAttribute("aria-expanded", "false");
    expect(authToggle).not.toHaveAttribute("data-voice-close");
    expect(authToggle.textContent).toContain(zhDiag.showDetails);

    fireEvent.click(authToggle);
    expect(authToggle).toHaveAttribute("aria-expanded", "true");
    expect(authToggle).toHaveAttribute("data-voice-close", "true");
    expect(authToggle.textContent).toContain(zhDiag.hideDetails);

    const authDetail = screen.getByTestId(
      "global-routine-missing-source-detail-rt-auth-401",
    );
    expect(authDetail.textContent).toContain("HTTP 401 Unauthorized");
    expect(authDetail.textContent).toContain(
      "Authorization: Bearer [REDACTED]",
    );
    expect(authDetail.textContent).not.toContain(
      "ghp_secretExampleToken123456",
    );

    fireEvent.click(authToggle);
    expect(authToggle).toHaveAttribute("aria-expanded", "false");
    expect(
      screen.queryByTestId("global-routine-missing-source-detail-rt-auth-401"),
    ).toBeNull();

    // 5. Row technical inspector also redacts raw secrets in detailLastRun.
    fireEvent.click(screen.getByRole("button", { name: "GitHub PR Watch" }));
    const row = screen.getByTestId("global-routine-row-rt-auth-401");
    expect(row.textContent).toContain("Authorization: Bearer [REDACTED]");
    expect(row.textContent).not.toContain("ghp_secretExampleToken123456");
  });

  it("renders English triage guidance, supports search filtering, keeps consistency after Webhooks tab round-trip, and preserves run history", async () => {
    await setLanguage("en");
    renderGlobalAutomationsPage();

    const authAlert = await screen.findByTestId(
      "global-routine-missing-source-rt-auth-401",
    );
    expect(authAlert.textContent).toContain("Authorization failed");
    expect(authAlert.textContent).toContain("Source: GitHub");
    expect(authAlert.textContent).toContain(
      "Last run could not authorize GitHub. Check the connection or reconnect it.",
    );

    const transientAlert = screen.getByTestId(
      "global-routine-missing-source-rt-transient-500",
    );
    expect(transientAlert.textContent).toContain(
      "Service temporarily unavailable",
    );
    expect(transientAlert.textContent).toContain(
      "Last run found GitHub temporarily unavailable. Try again later—no need to reconnect yet.",
    );

    const unknownAlert = screen.getByTestId(
      "global-routine-missing-source-rt-unknown",
    );
    expect(unknownAlert.textContent).toContain("Source read failed");
    expect(unknownAlert.textContent).toContain(
      "Last run could not read Linear. Expand technical details or try again later.",
    );

    // Search filtering preserves localized triage without exposing raw English prefix.
    const searchInput = screen.getByTestId("routines-search-input");
    fireEvent.change(searchInput, { target: { value: "CI Status" } });
    expect(screen.queryByTestId("global-routine-row-rt-auth-401")).toBeNull();
    expect(
      screen.getByTestId("global-routine-missing-source-rt-transient-500")
        .textContent,
    ).toContain("Service temporarily unavailable");

    // Clear search, switch to Inbound Webhooks tab, then switch back to Automations.
    fireEvent.change(searchInput, { target: { value: "" } });
    const tabsContainer = screen.getByTestId("automations-section-tabs");
    fireEvent.click(
      within(tabsContainer).getByRole("tab", { name: "Inbound Webhooks" }),
    );
    expect(
      screen.queryByTestId("global-routine-missing-source-rt-auth-401"),
    ).toBeNull();

    fireEvent.click(
      within(tabsContainer).getByRole("tab", { name: "Automations" }),
    );

    await waitFor(() =>
      expect(
        screen.getByTestId("global-routine-missing-source-rt-auth-401"),
      ).toBeVisible(),
    );
    expect(
      screen.getByTestId("global-routine-missing-source-rt-auth-401")
        .textContent,
    ).toContain("Last run could not authorize GitHub.");
    expect(
      screen.getByTestId("global-routine-missing-source-rt-transient-500")
        .textContent,
    ).toContain("Last run found GitHub temporarily unavailable.");

    // Original run history drawer remains accessible and intact.
    fireEvent.click(screen.getByTestId("global-routine-history-rt-auth-401"));
    await waitFor(() =>
      expect(screen.getByTestId("routine-runs-list")).toBeVisible(),
    );
    expect(screen.getByTestId("routine-runs-list").textContent).toContain(
      'source "GitHub" failed: HTTP 401 Unauthorized',
    );
  });

  it("renders dedicated no-details guidance (without mentioning expanding details) in both zh-CN and English", async () => {
    const emptyRoutines: TeamHubRoutine[] = [
      {
        id: "rt-empty-generic",
        room_id: ROOM_ID,
        created_by_actor_id: "actor-human",
        name: "Silent Source Check",
        instruction: "Poll external feed",
        cadence: { kind: "daily", timezone: "UTC", hour: 8, minute: 0 },
        last_fire_status: "failed_missing_source",
        last_fire_at: "2026-12-22T01:40:00Z",
        enabled: true,
        revision: 1,
        created_at: "2026-12-01T00:00:00Z",
        updated_at: "2026-12-22T01:40:00Z",
      },
      {
        id: "rt-empty-with-source",
        room_id: ROOM_ID,
        created_by_actor_id: "actor-human",
        name: "Gmail Inbox Listener",
        instruction: "Watch Gmail inbox",
        listener: { app: "gmail" },
        last_fire_status: "failed_missing_source",
        last_fire_at: "2026-12-22T01:42:00Z",
        enabled: true,
        revision: 1,
        created_at: "2026-12-01T00:00:00Z",
        updated_at: "2026-12-22T01:42:00Z",
      },
    ];

    await setLanguage("zh-CN");
    const zhView = renderGlobalAutomationsPage(emptyRoutines);

    const zhGeneric = await screen.findByTestId(
      "global-routine-missing-source-rt-empty-generic",
    );
    expect(zhGeneric).toHaveAttribute("data-diagnostic-kind", "unknown");
    expect(zhGeneric.textContent).toContain(
      zhDiag.summaryUnknownGenericNoDetails,
    );
    expect(zhGeneric.textContent).not.toContain(zhDiag.summaryUnknownGeneric);
    expect(zhGeneric.textContent).not.toContain(zhDiag.showDetails);
    expect(
      screen.queryByTestId(
        "global-routine-missing-source-toggle-rt-empty-generic",
      ),
    ).toBeNull();

    const zhWithSource = screen.getByTestId(
      "global-routine-missing-source-rt-empty-with-source",
    );
    expect(zhWithSource).toHaveAttribute("data-diagnostic-kind", "unknown");
    expect(zhWithSource.textContent).toContain(
      zhDiag.sourceBadge.replace("{source}", "Gmail"),
    );
    expect(zhWithSource.textContent).toContain(
      zhDiag.summaryUnknownWithSourceNoDetails.replace("{source}", "Gmail"),
    );
    expect(zhWithSource.textContent).not.toContain(zhDiag.showDetails);
    zhView.unmount();

    await setLanguage("en");
    renderGlobalAutomationsPage(emptyRoutines);

    const enGeneric = await screen.findByTestId(
      "global-routine-missing-source-rt-empty-generic",
    );
    expect(enGeneric.textContent).toContain(
      "Last run could not read this data source. Try again later or check the connection.",
    );
    expect(enGeneric.textContent).not.toContain("Expand technical details");

    const enWithSource = screen.getByTestId(
      "global-routine-missing-source-rt-empty-with-source",
    );
    expect(enWithSource.textContent).toContain("Source: Gmail");
    expect(enWithSource.textContent).toContain(
      "Last run could not read Gmail. Try again later or check the connection.",
    );
    expect(enWithSource.textContent).not.toContain("Expand technical details");
  });

  it("keeps prose counter-examples and delimiterless source names honestly classified as unknown in UI", async () => {
    await setLanguage("zh-CN");
    renderGlobalAutomationsPage([
      {
        id: "rt-count-401",
        room_id: ROOM_ID,
        created_by_actor_id: "actor-human",
        name: "Analytics Query",
        instruction: "Check query count",
        cadence: { kind: "daily", timezone: "UTC", hour: 8, minute: 0 },
        last_fire_status: "failed_missing_source",
        last_fire_at: "2026-12-22T01:45:00Z",
        last_fire_detail: "query returned 401 records",
        enabled: true,
        revision: 1,
        created_at: "2026-12-01T00:00:00Z",
        updated_at: "2026-12-22T01:45:00Z",
      },
      {
        id: "rt-delimiterless-timeout",
        room_id: ROOM_ID,
        created_by_actor_id: "actor-human",
        name: "Timeout Feed Watch",
        instruction: "Watch feed",
        cadence: { kind: "daily", timezone: "UTC", hour: 8, minute: 0 },
        last_fire_status: "failed_missing_source",
        last_fire_at: "2026-12-22T01:46:00Z",
        last_fire_detail: 'source "timeout" failed',
        enabled: true,
        revision: 1,
        created_at: "2026-12-01T00:00:00Z",
        updated_at: "2026-12-22T01:46:00Z",
      },
      {
        id: "rt-status-code-503",
        room_id: ROOM_ID,
        created_by_actor_id: "actor-human",
        name: "Status Code 503 Watch",
        instruction: "Watch upstream",
        cadence: { kind: "daily", timezone: "UTC", hour: 8, minute: 0 },
        last_fire_status: "failed_missing_source",
        last_fire_at: "2026-12-22T01:47:00Z",
        last_fire_detail: 'source "GitHub" failed: status_code=503',
        enabled: true,
        revision: 1,
        created_at: "2026-12-01T00:00:00Z",
        updated_at: "2026-12-22T01:47:00Z",
      },
      {
        id: "rt-conflict-503-creds",
        room_id: ROOM_ID,
        created_by_actor_id: "actor-human",
        name: "Conflicting 503 Credentials",
        instruction: "Watch upstream",
        cadence: { kind: "daily", timezone: "UTC", hour: 8, minute: 0 },
        last_fire_status: "failed_missing_source",
        last_fire_at: "2026-12-22T01:48:00Z",
        last_fire_detail: "HTTP 503 error: bad credentials",
        enabled: true,
        revision: 1,
        created_at: "2026-12-01T00:00:00Z",
        updated_at: "2026-12-22T01:48:00Z",
      },
      {
        id: "rt-conflict-401-circuit",
        room_id: ROOM_ID,
        created_by_actor_id: "actor-human",
        name: "Conflicting 401 Circuit",
        instruction: "Watch upstream",
        cadence: { kind: "daily", timezone: "UTC", hour: 8, minute: 0 },
        last_fire_status: "failed_missing_source",
        last_fire_at: "2026-12-22T01:49:00Z",
        last_fire_detail: "HTTP 401 error, outbound_circuit_open",
        enabled: true,
        revision: 1,
        created_at: "2026-12-01T00:00:00Z",
        updated_at: "2026-12-22T01:49:00Z",
      },
      {
        id: "rt-decimal-401",
        room_id: ROOM_ID,
        created_by_actor_id: "actor-human",
        name: "Decimal Latency Check",
        instruction: "Watch latency",
        cadence: { kind: "daily", timezone: "UTC", hour: 8, minute: 0 },
        last_fire_status: "failed_missing_source",
        last_fire_at: "2026-12-22T01:50:00Z",
        last_fire_detail: "returned 401.5 ms",
        enabled: true,
        revision: 1,
        created_at: "2026-12-01T00:00:00Z",
        updated_at: "2026-12-22T01:50:00Z",
      },
      {
        id: "rt-negated-401",
        room_id: ROOM_ID,
        created_by_actor_id: "actor-human",
        name: "Negated 401 Check",
        instruction: "Watch status",
        cadence: { kind: "daily", timezone: "UTC", hour: 8, minute: 0 },
        last_fire_status: "failed_missing_source",
        last_fire_at: "2026-12-22T01:51:00Z",
        last_fire_detail: "no HTTP 401 Unauthorized encountered",
        enabled: true,
        revision: 1,
        created_at: "2026-12-01T00:00:00Z",
        updated_at: "2026-12-22T01:51:00Z",
      },
      {
        id: "rt-io-timeout",
        room_id: ROOM_ID,
        created_by_actor_id: "actor-human",
        name: "Socket Timeout Watch",
        instruction: "Watch endpoint",
        cadence: { kind: "daily", timezone: "UTC", hour: 8, minute: 0 },
        last_fire_status: "failed_missing_source",
        last_fire_at: "2026-12-22T01:52:00Z",
        last_fire_detail: "dial tcp: i/o timeout",
        enabled: true,
        revision: 1,
        created_at: "2026-12-01T00:00:00Z",
        updated_at: "2026-12-22T01:52:00Z",
      },
      {
        id: "rt-unicode-istanbul",
        room_id: ROOM_ID,
        created_by_actor_id: "actor-human",
        name: "Unicode Source Watch",
        instruction: "Watch regional endpoint",
        cadence: { kind: "daily", timezone: "UTC", hour: 8, minute: 0 },
        last_fire_status: "failed_missing_source",
        last_fire_at: "2026-12-22T01:53:00Z",
        last_fire_detail: 'source "\u0130stanbul" failed: HTTP 500',
        enabled: true,
        revision: 1,
        created_at: "2026-12-01T00:00:00Z",
        updated_at: "2026-12-22T01:53:00Z",
      },
      {
        id: "rt-neg-paren-500-401",
        room_id: ROOM_ID,
        created_by_actor_id: "actor-human",
        name: "Negated Paren 500 401",
        instruction: "Check negated errors",
        cadence: { kind: "daily", timezone: "UTC", hour: 8, minute: 0 },
        last_fire_status: "failed_missing_source",
        last_fire_at: "2026-12-22T01:54:00Z",
        last_fire_detail: "No HTTP errors (HTTP 500, HTTP 401) encountered",
        enabled: true,
        revision: 1,
        created_at: "2026-12-01T00:00:00Z",
        updated_at: "2026-12-22T01:54:00Z",
      },
      {
        id: "rt-neg-paren-401-500",
        room_id: ROOM_ID,
        created_by_actor_id: "actor-human",
        name: "Negated Paren 401 500",
        instruction: "Check negated errors reverse order",
        cadence: { kind: "daily", timezone: "UTC", hour: 8, minute: 0 },
        last_fire_status: "failed_missing_source",
        last_fire_at: "2026-12-22T01:55:00Z",
        last_fire_detail: "No HTTP errors (HTTP 401, HTTP 500) encountered",
        enabled: true,
        revision: 1,
        created_at: "2026-12-01T00:00:00Z",
        updated_at: "2026-12-22T01:55:00Z",
      },
      {
        id: "rt-neg-comma-list",
        room_id: ROOM_ID,
        created_by_actor_id: "actor-human",
        name: "Negated Comma List",
        instruction: "Check negated list",
        cadence: { kind: "daily", timezone: "UTC", hour: 8, minute: 0 },
        last_fire_status: "failed_missing_source",
        last_fire_at: "2026-12-22T01:56:00Z",
        last_fire_detail:
          "no HTTP 401 Unauthorized, 403 Forbidden or timeout occurred",
        enabled: true,
        revision: 1,
        created_at: "2026-12-01T00:00:00Z",
        updated_at: "2026-12-22T01:56:00Z",
      },
      {
        id: "rt-no-healthy-upstream",
        room_id: ROOM_ID,
        created_by_actor_id: "actor-human",
        name: "No Healthy Upstream Watch",
        instruction: "Watch upstream proxy",
        cadence: { kind: "daily", timezone: "UTC", hour: 8, minute: 0 },
        last_fire_status: "failed_missing_source",
        last_fire_at: "2026-12-22T01:57:00Z",
        last_fire_detail: "no healthy upstream (HTTP 503)",
        enabled: true,
        revision: 1,
        created_at: "2026-12-01T00:00:00Z",
        updated_at: "2026-12-22T01:57:00Z",
      },
      {
        id: "rt-no-valid-token-401",
        room_id: ROOM_ID,
        created_by_actor_id: "actor-human",
        name: "No Valid Token 401 Watch",
        instruction: "Watch token auth",
        cadence: { kind: "daily", timezone: "UTC", hour: 8, minute: 0 },
        last_fire_status: "failed_missing_source",
        last_fire_at: "2026-12-22T01:58:00Z",
        last_fire_detail: "No valid token: HTTP 401 Unauthorized",
        enabled: true,
        revision: 1,
        created_at: "2026-12-01T00:00:00Z",
        updated_at: "2026-12-22T01:58:00Z",
      },
      {
        id: "rt-no-valid-token-503",
        room_id: ROOM_ID,
        created_by_actor_id: "actor-human",
        name: "No Valid Token 503 Conflict",
        instruction: "Watch conflicting token status",
        cadence: { kind: "daily", timezone: "UTC", hour: 8, minute: 0 },
        last_fire_status: "failed_missing_source",
        last_fire_at: "2026-12-22T01:59:00Z",
        last_fire_detail: "No valid token: HTTP 503",
        enabled: true,
        revision: 1,
        created_at: "2026-12-01T00:00:00Z",
        updated_at: "2026-12-22T01:59:00Z",
      },
      {
        id: "rt-public-feed-no-key-required",
        room_id: ROOM_ID,
        created_by_actor_id: "actor-human",
        name: "Public Feed JSON Check",
        instruction: "Read public JSON feed",
        cadence: { kind: "daily", timezone: "UTC", hour: 8, minute: 0 },
        last_fire_status: "failed_missing_source",
        last_fire_at: "2026-12-22T02:00:00Z",
        last_fire_detail:
          'source "Public Feed" failed: Invalid JSON from public endpoint (no API key required)',
        enabled: true,
        revision: 1,
        created_at: "2026-12-01T00:00:00Z",
        updated_at: "2026-12-22T02:00:00Z",
      },
      {
        id: "rt-no-creds-rejected",
        room_id: ROOM_ID,
        created_by_actor_id: "actor-human",
        name: "No Credentials Rejected Check",
        instruction: "Inspect auth probe",
        cadence: { kind: "daily", timezone: "UTC", hour: 8, minute: 0 },
        last_fire_status: "failed_missing_source",
        last_fire_at: "2026-12-22T02:01:00Z",
        last_fire_detail: "No credentials were rejected",
        enabled: true,
        revision: 1,
        created_at: "2026-12-01T00:00:00Z",
        updated_at: "2026-12-22T02:01:00Z",
      },
      {
        id: "rt-503-no-key-required",
        room_id: ROOM_ID,
        created_by_actor_id: "actor-human",
        name: "Public Feed 503 Watch",
        instruction: "Read public status feed",
        cadence: { kind: "daily", timezone: "UTC", hour: 8, minute: 0 },
        last_fire_status: "failed_missing_source",
        last_fire_at: "2026-12-22T02:02:00Z",
        last_fire_detail: "HTTP 503 Service Unavailable (no API key required)",
        enabled: true,
        revision: 1,
        created_at: "2026-12-01T00:00:00Z",
        updated_at: "2026-12-22T02:02:00Z",
      },
    ]);

    const countAlert = await screen.findByTestId(
      "global-routine-missing-source-rt-count-401",
    );
    expect(countAlert).toHaveAttribute("data-diagnostic-kind", "unknown");
    expect(countAlert.textContent).toContain(zhDiag.categoryUnknown);
    expect(countAlert.textContent).not.toContain(zhDiag.categoryAuth);

    const timeoutNameAlert = screen.getByTestId(
      "global-routine-missing-source-rt-delimiterless-timeout",
    );
    expect(timeoutNameAlert).toHaveAttribute("data-diagnostic-kind", "unknown");
    expect(timeoutNameAlert.textContent).toContain(
      zhDiag.sourceBadge.replace("{source}", "timeout"),
    );
    expect(timeoutNameAlert.textContent).not.toContain(
      zhDiag.categoryTransient,
    );

    const statusCode503Alert = screen.getByTestId(
      "global-routine-missing-source-rt-status-code-503",
    );
    expect(statusCode503Alert).toHaveAttribute(
      "data-diagnostic-kind",
      "transient_service",
    );
    expect(statusCode503Alert.textContent).toContain(zhDiag.categoryTransient);

    const conflict503CredsAlert = screen.getByTestId(
      "global-routine-missing-source-rt-conflict-503-creds",
    );
    expect(conflict503CredsAlert).toHaveAttribute(
      "data-diagnostic-kind",
      "unknown",
    );
    expect(conflict503CredsAlert.textContent).toContain(zhDiag.categoryUnknown);
    expect(conflict503CredsAlert.textContent).not.toContain(
      zhDiag.summaryAuthGeneric,
    );

    const conflict401CircuitAlert = screen.getByTestId(
      "global-routine-missing-source-rt-conflict-401-circuit",
    );
    expect(conflict401CircuitAlert).toHaveAttribute(
      "data-diagnostic-kind",
      "unknown",
    );
    expect(conflict401CircuitAlert.textContent).toContain(
      zhDiag.categoryUnknown,
    );
    expect(conflict401CircuitAlert.textContent).not.toContain(
      zhDiag.summaryTransientGeneric,
    );

    const decimal401Alert = screen.getByTestId(
      "global-routine-missing-source-rt-decimal-401",
    );
    expect(decimal401Alert).toHaveAttribute("data-diagnostic-kind", "unknown");

    const negated401Alert = screen.getByTestId(
      "global-routine-missing-source-rt-negated-401",
    );
    expect(negated401Alert).toHaveAttribute("data-diagnostic-kind", "unknown");

    const ioTimeoutAlert = screen.getByTestId(
      "global-routine-missing-source-rt-io-timeout",
    );
    expect(ioTimeoutAlert).toHaveAttribute(
      "data-diagnostic-kind",
      "transient_service",
    );
    expect(ioTimeoutAlert.textContent).toContain(zhDiag.categoryTransient);

    const unicodeAlert = screen.getByTestId(
      "global-routine-missing-source-rt-unicode-istanbul",
    );
    expect(unicodeAlert).toHaveAttribute(
      "data-diagnostic-kind",
      "transient_service",
    );
    expect(unicodeAlert.textContent).toContain(
      zhDiag.sourceBadge.replace("{source}", "\u0130stanbul"),
    );
    expect(unicodeAlert.textContent).toContain(
      zhDiag.summaryTransientWithSource.replace("{source}", "\u0130stanbul"),
    );

    const negParen500401Alert = screen.getByTestId(
      "global-routine-missing-source-rt-neg-paren-500-401",
    );
    expect(negParen500401Alert).toHaveAttribute(
      "data-diagnostic-kind",
      "unknown",
    );
    expect(negParen500401Alert.textContent).toContain(zhDiag.categoryUnknown);
    expect(negParen500401Alert.textContent).not.toContain(
      zhDiag.summaryAuthGeneric,
    );
    expect(negParen500401Alert.textContent).not.toContain(
      zhDiag.summaryTransientGeneric,
    );

    const negParen401500Alert = screen.getByTestId(
      "global-routine-missing-source-rt-neg-paren-401-500",
    );
    expect(negParen401500Alert).toHaveAttribute(
      "data-diagnostic-kind",
      "unknown",
    );
    expect(negParen401500Alert.textContent).toContain(zhDiag.categoryUnknown);
    expect(negParen401500Alert.textContent).not.toContain(
      zhDiag.summaryAuthGeneric,
    );
    expect(negParen401500Alert.textContent).not.toContain(
      zhDiag.summaryTransientGeneric,
    );

    const negCommaListAlert = screen.getByTestId(
      "global-routine-missing-source-rt-neg-comma-list",
    );
    expect(negCommaListAlert).toHaveAttribute(
      "data-diagnostic-kind",
      "unknown",
    );
    expect(negCommaListAlert.textContent).toContain(zhDiag.categoryUnknown);
    expect(negCommaListAlert.textContent).not.toContain(
      zhDiag.summaryAuthGeneric,
    );
    expect(negCommaListAlert.textContent).not.toContain(
      zhDiag.summaryTransientGeneric,
    );

    const noHealthyUpstreamAlert = screen.getByTestId(
      "global-routine-missing-source-rt-no-healthy-upstream",
    );
    expect(noHealthyUpstreamAlert).toHaveAttribute(
      "data-diagnostic-kind",
      "transient_service",
    );
    expect(noHealthyUpstreamAlert.textContent).toContain(
      zhDiag.categoryTransient,
    );
    expect(noHealthyUpstreamAlert.textContent).toContain(
      zhDiag.summaryTransientGeneric,
    );

    const noValidToken401Alert = screen.getByTestId(
      "global-routine-missing-source-rt-no-valid-token-401",
    );
    expect(noValidToken401Alert).toHaveAttribute(
      "data-diagnostic-kind",
      "auth_credential",
    );
    expect(noValidToken401Alert.textContent).toContain(zhDiag.categoryAuth);
    expect(noValidToken401Alert.textContent).toContain(
      zhDiag.summaryAuthGeneric,
    );

    const noValidToken503Alert = screen.getByTestId(
      "global-routine-missing-source-rt-no-valid-token-503",
    );
    expect(noValidToken503Alert).toHaveAttribute(
      "data-diagnostic-kind",
      "unknown",
    );
    expect(noValidToken503Alert.textContent).toContain(zhDiag.categoryUnknown);
    expect(noValidToken503Alert.textContent).not.toContain(
      zhDiag.summaryAuthGeneric,
    );
    expect(noValidToken503Alert.textContent).not.toContain(
      zhDiag.summaryTransientGeneric,
    );

    const publicFeedNoKeyAlert = screen.getByTestId(
      "global-routine-missing-source-rt-public-feed-no-key-required",
    );
    expect(publicFeedNoKeyAlert).toHaveAttribute(
      "data-diagnostic-kind",
      "unknown",
    );
    expect(publicFeedNoKeyAlert.textContent).toContain(zhDiag.categoryUnknown);
    expect(publicFeedNoKeyAlert.textContent).toContain(
      zhDiag.sourceBadge.replace("{source}", "Public Feed"),
    );
    expect(publicFeedNoKeyAlert.textContent).not.toContain(zhDiag.categoryAuth);

    const noCredsRejectedAlert = screen.getByTestId(
      "global-routine-missing-source-rt-no-creds-rejected",
    );
    expect(noCredsRejectedAlert).toHaveAttribute(
      "data-diagnostic-kind",
      "unknown",
    );
    expect(noCredsRejectedAlert.textContent).toContain(zhDiag.categoryUnknown);
    expect(noCredsRejectedAlert.textContent).not.toContain(
      zhDiag.summaryAuthGeneric,
    );

    const transientNoKeyRequiredAlert = screen.getByTestId(
      "global-routine-missing-source-rt-503-no-key-required",
    );
    expect(transientNoKeyRequiredAlert).toHaveAttribute(
      "data-diagnostic-kind",
      "transient_service",
    );
    expect(transientNoKeyRequiredAlert.textContent).toContain(
      zhDiag.categoryTransient,
    );
    expect(transientNoKeyRequiredAlert.textContent).toContain(
      zhDiag.summaryTransientGeneric,
    );
  });

  it("renders English UI regression assertions for no-API-key-required and no-credentials-were-rejected prose", async () => {
    await setLanguage("en");
    renderGlobalAutomationsPage([
      {
        id: "rt-en-public-feed-no-key-required",
        room_id: ROOM_ID,
        created_by_actor_id: "actor-human",
        name: "Public Feed JSON Check",
        instruction: "Read public JSON feed",
        cadence: { kind: "daily", timezone: "UTC", hour: 8, minute: 0 },
        last_fire_status: "failed_missing_source",
        last_fire_at: "2026-12-22T02:00:00Z",
        last_fire_detail:
          'source "Public Feed" failed: Invalid JSON from public endpoint (no API key required)',
        enabled: true,
        revision: 1,
        created_at: "2026-12-01T00:00:00Z",
        updated_at: "2026-12-22T02:00:00Z",
      },
      {
        id: "rt-en-no-creds-rejected",
        room_id: ROOM_ID,
        created_by_actor_id: "actor-human",
        name: "No Credentials Rejected Check",
        instruction: "Inspect auth probe",
        cadence: { kind: "daily", timezone: "UTC", hour: 8, minute: 0 },
        last_fire_status: "failed_missing_source",
        last_fire_at: "2026-12-22T02:01:00Z",
        last_fire_detail: "No credentials were rejected",
        enabled: true,
        revision: 1,
        created_at: "2026-12-01T00:00:00Z",
        updated_at: "2026-12-22T02:01:00Z",
      },
      {
        id: "rt-en-503-no-key-required",
        room_id: ROOM_ID,
        created_by_actor_id: "actor-human",
        name: "Public Feed 503 Watch",
        instruction: "Read public status feed",
        cadence: { kind: "daily", timezone: "UTC", hour: 8, minute: 0 },
        last_fire_status: "failed_missing_source",
        last_fire_at: "2026-12-22T02:02:00Z",
        last_fire_detail: "HTTP 503 Service Unavailable (no API key required)",
        enabled: true,
        revision: 1,
        created_at: "2026-12-01T00:00:00Z",
        updated_at: "2026-12-22T02:02:00Z",
      },
    ]);

    const publicFeedAlert = await screen.findByTestId(
      "global-routine-missing-source-rt-en-public-feed-no-key-required",
    );
    expect(publicFeedAlert).toHaveAttribute("data-diagnostic-kind", "unknown");
    expect(publicFeedAlert.textContent).toContain("Source read failed");
    expect(publicFeedAlert.textContent).toContain("Source: Public Feed");
    expect(publicFeedAlert.textContent).not.toContain("Authorization failed");

    const noCredsRejectedAlert = screen.getByTestId(
      "global-routine-missing-source-rt-en-no-creds-rejected",
    );
    expect(noCredsRejectedAlert).toHaveAttribute(
      "data-diagnostic-kind",
      "unknown",
    );
    expect(noCredsRejectedAlert.textContent).toContain("Source read failed");
    expect(noCredsRejectedAlert.textContent).not.toContain(
      "Authorization failed",
    );

    const transientAlert = screen.getByTestId(
      "global-routine-missing-source-rt-en-503-no-key-required",
    );
    expect(transientAlert).toHaveAttribute(
      "data-diagnostic-kind",
      "transient_service",
    );
    expect(transientAlert.textContent).toContain(
      "Service temporarily unavailable",
    );
  });

  it("redacts colon/JSON/short token secrets and Authorization headers in expanded details and keeps Round 5 counter-examples unknown in both zh-CN and English", async () => {
    const r5Routines: TeamHubRoutine[] = [
      {
        id: "rt-r5-colon-token",
        room_id: ROOM_ID,
        created_by_actor_id: "actor-human",
        name: "Colon Token Leak Guard",
        instruction: "Check token leak",
        cadence: { kind: "daily", timezone: "UTC", hour: 8, minute: 0 },
        last_fire_status: "failed_missing_source",
        last_fire_at: "2026-12-22T02:10:00Z",
        last_fire_detail: "token: demoOnly929xAVX",
        enabled: true,
        revision: 1,
        created_at: "2026-12-01T00:00:00Z",
        updated_at: "2026-12-22T02:10:00Z",
      },
      {
        id: "rt-r5-json-token",
        room_id: ROOM_ID,
        created_by_actor_id: "actor-human",
        name: "JSON Token Leak Guard",
        instruction: "Check JSON token leak",
        cadence: { kind: "daily", timezone: "UTC", hour: 8, minute: 0 },
        last_fire_status: "failed_missing_source",
        last_fire_at: "2026-12-22T02:11:00Z",
        last_fire_detail: '{"token":"demoOnly929xAVX"}',
        enabled: true,
        revision: 1,
        created_at: "2026-12-01T00:00:00Z",
        updated_at: "2026-12-22T02:11:00Z",
      },
      {
        id: "rt-r5-short-token",
        room_id: ROOM_ID,
        created_by_actor_id: "actor-human",
        name: "Short Token Leak Guard",
        instruction: "Check short token leak",
        cadence: { kind: "daily", timezone: "UTC", hour: 8, minute: 0 },
        last_fire_status: "failed_missing_source",
        last_fire_at: "2026-12-22T02:12:00Z",
        last_fire_detail: "token abc123",
        enabled: true,
        revision: 1,
        created_at: "2026-12-01T00:00:00Z",
        updated_at: "2026-12-22T02:12:00Z",
      },
      {
        id: "rt-r5-json-auth",
        room_id: ROOM_ID,
        created_by_actor_id: "actor-human",
        name: "JSON Authorization Leak Guard",
        instruction: "Check JSON auth header leak",
        cadence: { kind: "daily", timezone: "UTC", hour: 8, minute: 0 },
        last_fire_status: "failed_missing_source",
        last_fire_at: "2026-12-22T02:13:00Z",
        last_fire_detail: '{"Authorization":"Token PrOviDeD"}',
        enabled: true,
        revision: 1,
        created_at: "2026-12-01T00:00:00Z",
        updated_at: "2026-12-22T02:13:00Z",
      },
      {
        id: "rt-r5-no-access-token-req",
        room_id: ROOM_ID,
        created_by_actor_id: "actor-human",
        name: "No Access Token Required Watch",
        instruction: "Check public endpoint prose",
        cadence: { kind: "daily", timezone: "UTC", hour: 8, minute: 0 },
        last_fire_status: "failed_missing_source",
        last_fire_at: "2026-12-22T02:14:00Z",
        last_fire_detail: "No access token required.",
        enabled: true,
        revision: 1,
        created_at: "2026-12-01T00:00:00Z",
        updated_at: "2026-12-22T02:14:00Z",
      },
      {
        id: "rt-r5-no-creds-comma",
        room_id: ROOM_ID,
        created_by_actor_id: "actor-human",
        name: "No Creds Comma List Watch",
        instruction: "Check comma list prose",
        cadence: { kind: "daily", timezone: "UTC", hour: 8, minute: 0 },
        last_fire_status: "failed_missing_source",
        last_fire_at: "2026-12-22T02:15:00Z",
        last_fire_detail: "No credentials, API keys or tokens were rejected",
        enabled: true,
        revision: 1,
        created_at: "2026-12-01T00:00:00Z",
        updated_at: "2026-12-22T02:15:00Z",
      },
    ];

    for (const lang of ["zh-CN", "en"] as const) {
      await setLanguage(lang);
      const view = renderGlobalAutomationsPage(r5Routines);

      await screen.findByTestId(
        "global-routine-missing-source-rt-r5-colon-token",
      );

      for (const [id, forbiddenSecret] of [
        ["rt-r5-colon-token", "demoOnly929xAVX"],
        ["rt-r5-json-token", "demoOnly929xAVX"],
        ["rt-r5-short-token", "abc123"],
        ["rt-r5-json-auth", "PrOviDeD"],
      ] as const) {
        fireEvent.click(
          screen.getByTestId(`global-routine-missing-source-toggle-${id}`),
        );
        const detail = screen.getByTestId(
          `global-routine-missing-source-detail-${id}`,
        );
        expect(detail.textContent).toContain("[REDACTED]");
        expect(detail.textContent).not.toContain(forbiddenSecret);
      }

      const noAccessTokenReqAlert = screen.getByTestId(
        "global-routine-missing-source-rt-r5-no-access-token-req",
      );
      expect(noAccessTokenReqAlert).toHaveAttribute(
        "data-diagnostic-kind",
        "unknown",
      );
      if (lang === "zh-CN") {
        expect(noAccessTokenReqAlert.textContent).toContain(
          zhDiag.categoryUnknown,
        );
        expect(noAccessTokenReqAlert.textContent).not.toContain(
          zhDiag.categoryAuth,
        );
      } else {
        expect(noAccessTokenReqAlert.textContent).toContain(
          "Source read failed",
        );
        expect(noAccessTokenReqAlert.textContent).not.toContain(
          "Authorization failed",
        );
      }
      fireEvent.click(
        screen.getByTestId(
          "global-routine-missing-source-toggle-rt-r5-no-access-token-req",
        ),
      );
      const noAccessTokenReqDetail = screen.getByTestId(
        "global-routine-missing-source-detail-rt-r5-no-access-token-req",
      );
      expect(noAccessTokenReqDetail.textContent).toContain(
        "No access token required.",
      );
      expect(noAccessTokenReqDetail.textContent).not.toContain("[REDACTED]");

      const noCredsCommaAlert = screen.getByTestId(
        "global-routine-missing-source-rt-r5-no-creds-comma",
      );
      expect(noCredsCommaAlert).toHaveAttribute(
        "data-diagnostic-kind",
        "unknown",
      );
      if (lang === "zh-CN") {
        expect(noCredsCommaAlert.textContent).toContain(zhDiag.categoryUnknown);
        expect(noCredsCommaAlert.textContent).not.toContain(
          zhDiag.summaryAuthGeneric,
        );
      } else {
        expect(noCredsCommaAlert.textContent).toContain("Source read failed");
        expect(noCredsCommaAlert.textContent).not.toContain(
          "Authorization failed",
        );
      }

      view.unmount();
    }
  });

  it("redacts scheme+token, truncated/escaped/multiline JSON tokens, and URL query token values in expanded details without polluting classification in zh-CN and English", async () => {
    const r6Routines: TeamHubRoutine[] = [
      {
        id: "rt-r6-token-scheme-token",
        room_id: ROOM_ID,
        created_by_actor_id: "actor-human",
        name: "Scheme Token Guard",
        instruction: "Check scheme+token redaction",
        cadence: { kind: "daily", timezone: "UTC", hour: 8, minute: 0 },
        last_fire_status: "failed_missing_source",
        last_fire_at: "2026-12-22T02:20:00Z",
        last_fire_detail: "token: Token demoOnly929xAVX",
        enabled: true,
        revision: 1,
        created_at: "2026-12-01T00:00:00Z",
        updated_at: "2026-12-22T02:20:00Z",
      },
      {
        id: "rt-r6-token-scheme-bearer",
        room_id: ROOM_ID,
        created_by_actor_id: "actor-human",
        name: "Scheme Bearer Guard",
        instruction: "Check scheme+bearer redaction",
        cadence: { kind: "daily", timezone: "UTC", hour: 8, minute: 0 },
        last_fire_status: "failed_missing_source",
        last_fire_at: "2026-12-22T02:21:00Z",
        last_fire_detail: "token: Bearer abc123",
        enabled: true,
        revision: 1,
        created_at: "2026-12-01T00:00:00Z",
        updated_at: "2026-12-22T02:21:00Z",
      },
      {
        id: "rt-r6-truncated-json-token",
        room_id: ROOM_ID,
        created_by_actor_id: "actor-human",
        name: "Truncated JSON Token Guard",
        instruction: "Check 500-char truncated JSON token",
        cadence: { kind: "daily", timezone: "UTC", hour: 8, minute: 0 },
        last_fire_status: "failed_missing_source",
        last_fire_at: "2026-12-22T02:22:00Z",
        last_fire_detail: '{"token":"demoOnly929xAVX',
        enabled: true,
        revision: 1,
        created_at: "2026-12-01T00:00:00Z",
        updated_at: "2026-12-22T02:22:00Z",
      },
      {
        id: "rt-r6-escaped-json-token",
        room_id: ROOM_ID,
        created_by_actor_id: "actor-human",
        name: "Escaped JSON Token Guard",
        instruction: "Check escaped quote JSON token",
        cadence: { kind: "daily", timezone: "UTC", hour: 8, minute: 0 },
        last_fire_status: "failed_missing_source",
        last_fire_at: "2026-12-22T02:23:00Z",
        last_fire_detail: '{"token":"demo\\"Only929xAVX"}',
        enabled: true,
        revision: 1,
        created_at: "2026-12-01T00:00:00Z",
        updated_at: "2026-12-22T02:23:00Z",
      },
      {
        id: "rt-r6-multiline-json-token",
        room_id: ROOM_ID,
        created_by_actor_id: "actor-human",
        name: "Multiline JSON Token Guard",
        instruction: "Check multiline JSON token",
        cadence: { kind: "daily", timezone: "UTC", hour: 8, minute: 0 },
        last_fire_status: "failed_missing_source",
        last_fire_at: "2026-12-22T02:24:00Z",
        last_fire_detail: '{"token":\n  "demoOnly929xAVX"}',
        enabled: true,
        revision: 1,
        created_at: "2026-12-01T00:00:00Z",
        updated_at: "2026-12-22T02:24:00Z",
      },
      {
        id: "rt-r6-url-query-unauthorized",
        room_id: ROOM_ID,
        created_by_actor_id: "actor-human",
        name: "URL Query Token Classification Guard",
        instruction: "Check URL query param does not pollute classification",
        cadence: { kind: "daily", timezone: "UTC", hour: 8, minute: 0 },
        last_fire_status: "failed_missing_source",
        last_fire_at: "2026-12-22T02:25:00Z",
        last_fire_detail:
          "Invalid JSON from https://example.invalid/feed?token=qa-unauthorized-demo",
        enabled: true,
        revision: 1,
        created_at: "2026-12-01T00:00:00Z",
        updated_at: "2026-12-22T02:25:00Z",
      },
    ];

    for (const lang of ["zh-CN", "en"] as const) {
      await setLanguage(lang);
      const view = renderGlobalAutomationsPage(r6Routines);

      await screen.findByTestId(
        "global-routine-missing-source-rt-r6-token-scheme-token",
      );

      for (const [id, forbiddenSecret] of [
        ["rt-r6-token-scheme-token", "demoOnly929xAVX"],
        ["rt-r6-token-scheme-bearer", "abc123"],
        ["rt-r6-truncated-json-token", "demoOnly929xAVX"],
        ["rt-r6-escaped-json-token", "Only929xAVX"],
        ["rt-r6-multiline-json-token", "demoOnly929xAVX"],
        ["rt-r6-url-query-unauthorized", "qa-unauthorized-demo"],
      ] as const) {
        fireEvent.click(
          screen.getByTestId(`global-routine-missing-source-toggle-${id}`),
        );
        const detail = screen.getByTestId(
          `global-routine-missing-source-detail-${id}`,
        );
        expect(detail.textContent).toContain("[REDACTED]");
        expect(detail.textContent).not.toContain(forbiddenSecret);
      }

      const urlQueryAlert = screen.getByTestId(
        "global-routine-missing-source-rt-r6-url-query-unauthorized",
      );
      expect(urlQueryAlert).toHaveAttribute("data-diagnostic-kind", "unknown");
      if (lang === "zh-CN") {
        expect(urlQueryAlert.textContent).toContain(zhDiag.categoryUnknown);
        expect(urlQueryAlert.textContent).not.toContain(zhDiag.categoryAuth);
      } else {
        expect(urlQueryAlert.textContent).toContain("Source read failed");
        expect(urlQueryAlert.textContent).not.toContain("Authorization failed");
      }

      view.unmount();
    }
  });

  it("redacts quoted scheme tokens, nested JSON.stringify escaped quotes, and preserves conflicting HTTP statuses after URL tokens in zh-CN and English", async () => {
    const nestedStringified = JSON.stringify({
      outer: JSON.stringify({ token: 'demo"Only929xAVX' }),
    });
    const r7Routines: TeamHubRoutine[] = [
      {
        id: "rt-r7-auth-quoted-scheme",
        room_id: ROOM_ID,
        created_by_actor_id: "actor-human",
        name: "Quoted Auth Scheme Guard",
        instruction: "Check quoted scheme token redaction",
        cadence: { kind: "daily", timezone: "UTC", hour: 8, minute: 0 },
        last_fire_status: "failed_missing_source",
        last_fire_at: "2026-12-22T02:30:00Z",
        last_fire_detail: 'Authorization: Token "demoOnly929xAVX"',
        enabled: true,
        revision: 1,
        created_at: "2026-12-01T00:00:00Z",
        updated_at: "2026-12-22T02:30:00Z",
      },
      {
        id: "rt-r7-bearer-quoted-scheme",
        room_id: ROOM_ID,
        created_by_actor_id: "actor-human",
        name: "Quoted Bearer Scheme Guard",
        instruction: "Check quoted bearer token redaction",
        cadence: { kind: "daily", timezone: "UTC", hour: 8, minute: 0 },
        last_fire_status: "failed_missing_source",
        last_fire_at: "2026-12-22T02:31:00Z",
        last_fire_detail: 'token: Bearer "abc123"',
        enabled: true,
        revision: 1,
        created_at: "2026-12-01T00:00:00Z",
        updated_at: "2026-12-22T02:31:00Z",
      },
      {
        id: "rt-r7-nested-json",
        room_id: ROOM_ID,
        created_by_actor_id: "actor-human",
        name: "Nested JSON Escape Guard",
        instruction: "Check nested JSON.stringify escape depth",
        cadence: { kind: "daily", timezone: "UTC", hour: 8, minute: 0 },
        last_fire_status: "failed_missing_source",
        last_fire_at: "2026-12-22T02:32:00Z",
        last_fire_detail: nestedStringified,
        enabled: true,
        revision: 1,
        created_at: "2026-12-01T00:00:00Z",
        updated_at: "2026-12-22T02:32:00Z",
      },
      {
        id: "rt-r7-url-conflict-503",
        room_id: ROOM_ID,
        created_by_actor_id: "actor-human",
        name: "URL Token Conflict 503 Guard",
        instruction: "Check URL token does not eat following HTTP 503",
        cadence: { kind: "daily", timezone: "UTC", hour: 8, minute: 0 },
        last_fire_status: "failed_missing_source",
        last_fire_at: "2026-12-22T02:33:00Z",
        last_fire_detail:
          "https://example.invalid/feed?token=qa-reader-demo HTTP 503 error: bad credentials",
        enabled: true,
        revision: 1,
        created_at: "2026-12-01T00:00:00Z",
        updated_at: "2026-12-22T02:33:00Z",
      },
      {
        id: "rt-r7-url-conflict-401",
        room_id: ROOM_ID,
        created_by_actor_id: "actor-human",
        name: "URL Token Conflict 401 Guard",
        instruction: "Check URL token does not eat following HTTP 401",
        cadence: { kind: "daily", timezone: "UTC", hour: 8, minute: 0 },
        last_fire_status: "failed_missing_source",
        last_fire_at: "2026-12-22T02:34:00Z",
        last_fire_detail:
          "https://example.invalid/feed?token=qa-reader-demo HTTP 401 error, outbound_circuit_open",
        enabled: true,
        revision: 1,
        created_at: "2026-12-01T00:00:00Z",
        updated_at: "2026-12-22T02:34:00Z",
      },
    ];

    for (const lang of ["zh-CN", "en"] as const) {
      await setLanguage(lang);
      const view = renderGlobalAutomationsPage(r7Routines);

      await screen.findByTestId(
        "global-routine-missing-source-rt-r7-auth-quoted-scheme",
      );

      for (const [id, forbidden] of [
        ["rt-r7-auth-quoted-scheme", "demoOnly929xAVX"],
        ["rt-r7-bearer-quoted-scheme", "abc123"],
        ["rt-r7-nested-json", "Only929xAVX"],
        ["rt-r7-nested-json", "demo"],
        ["rt-r7-url-conflict-503", "qa-reader-demo"],
        ["rt-r7-url-conflict-401", "qa-reader-demo"],
      ] as const) {
        const toggle = screen.getByTestId(
          `global-routine-missing-source-toggle-${id}`,
        );
        if (toggle.getAttribute("aria-expanded") !== "true") {
          fireEvent.click(toggle);
        }
        const detail = screen.getByTestId(
          `global-routine-missing-source-detail-${id}`,
        );
        expect(detail.textContent).toContain("[REDACTED]");
        expect(detail.textContent).not.toContain(forbidden);
      }

      for (const conflictId of [
        "rt-r7-url-conflict-503",
        "rt-r7-url-conflict-401",
      ] as const) {
        const alert = screen.getByTestId(
          `global-routine-missing-source-${conflictId}`,
        );
        expect(alert).toHaveAttribute("data-diagnostic-kind", "unknown");
        if (lang === "zh-CN") {
          expect(alert.textContent).toContain(zhDiag.categoryUnknown);
          expect(alert.textContent).not.toContain(zhDiag.summaryAuthGeneric);
          expect(alert.textContent).not.toContain(
            zhDiag.summaryTransientGeneric,
          );
        } else {
          expect(alert.textContent).toContain("Source read failed");
          expect(alert.textContent).not.toContain("Authorization failed");
          expect(alert.textContent).not.toContain(
            "Service temporarily unavailable",
          );
        }
      }

      view.unmount();
    }
  });

  it("skips sanitization on collapsed healthy rows and parses missing-source diagnostics only once per row", async () => {
    const parseSpy = vi.spyOn(
      diagnosticModel,
      "parseAutomationSourceDiagnostic",
    );
    const sanitizeSpy = vi.spyOn(
      diagnosticModel,
      "sanitizeSourceDiagnosticDetail",
    );

    try {
      await setLanguage("zh-CN");
      renderGlobalAutomationsPage([
        {
          id: "rt-healthy-with-detail",
          room_id: ROOM_ID,
          created_by_actor_id: "actor-human",
          name: "Healthy Checked Row",
          instruction: "Run daily report",
          cadence: { kind: "daily", timezone: "UTC", hour: 9, minute: 0 },
          last_fire_status: "fired",
          last_fire_at: "2026-12-22T01:00:00Z",
          last_fire_detail: "Completed 12 checks cleanly",
          enabled: true,
          revision: 1,
          created_at: "2026-12-01T00:00:00Z",
          updated_at: "2026-12-22T01:00:00Z",
        },
        {
          id: "rt-single-parse-missing",
          room_id: ROOM_ID,
          created_by_actor_id: "actor-human",
          name: "Single Parse Disconnected Row",
          instruction: "Check PRs",
          cadence: { kind: "daily", timezone: "UTC", hour: 9, minute: 0 },
          last_fire_status: "failed_missing_source",
          last_fire_at: "2026-12-22T01:10:00Z",
          last_fire_detail:
            'source "GitHub" failed: HTTP 401 Unauthorized (Authorization: Bearer ghp_secretExampleToken123456)',
          enabled: true,
          revision: 1,
          created_at: "2026-12-01T00:00:00Z",
          updated_at: "2026-12-22T01:10:00Z",
        },
      ]);

      await screen.findByTestId("global-routine-row-rt-healthy-with-detail");
      expect(parseSpy).toHaveBeenCalledTimes(1);
      expect(sanitizeSpy).toHaveBeenCalledTimes(0);

      // Expanding the missing-source row reuses the already-parsed sanitizedDetail.
      fireEvent.click(
        screen.getByRole("button", { name: "Single Parse Disconnected Row" }),
      );
      expect(parseSpy).toHaveBeenCalledTimes(1);
      expect(sanitizeSpy).toHaveBeenCalledTimes(0);

      // Expanding the healthy row sanitizes its detail lazily on demand.
      fireEvent.click(
        screen.getByRole("button", { name: "Healthy Checked Row" }),
      );
      expect(sanitizeSpy).toHaveBeenCalledTimes(1);
    } finally {
      parseSpy.mockRestore();
      sanitizeSpy.mockRestore();
    }
  });
});
