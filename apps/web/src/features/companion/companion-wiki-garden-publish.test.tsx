import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { wikiLivingMessages } from "@/features/wiki/wiki-living.messages";
import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import zhCN from "@/i18n/locales/zh-CN.json";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import { teamHubErrorResponse } from "@/test/teamhub-test-server";

import {
  CompanionWikiGardenPublishBanner,
  CompanionWikiGardenPublishButton,
  useCompanionWikiGardenPublish,
} from "./companion-wiki-garden-publish";
import { companionMessages } from "./companion.messages";

function PublishHarness({ tenantId }: { tenantId: string }) {
  const state = useCompanionWikiGardenPublish({
    description: "Synthetic QA description",
    onBlocked: vi.fn(),
    tenantId,
    title: "Synthetic QA Garden",
  });
  return (
    <div>
      <CompanionWikiGardenPublishBanner
        onClose={vi.fn()}
        state={state}
        tenantId={tenantId}
      />
      <CompanionWikiGardenPublishButton disabled={false} state={state} />
    </div>
  );
}

function renderHarness(runtime: ReturnType<typeof createTestTeamHubRuntime>) {
  const queryClient = new QueryClient({
    defaultOptions: { mutations: { retry: false }, queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <TeamHubRuntimeProvider runtime={runtime}>
        <PublishHarness tenantId="tenant-qa" />
      </TeamHubRuntimeProvider>
    </QueryClientProvider>,
  );
}

afterEach(() => {
  cleanup();
  resetLanguageForTest();
});

describe("useCompanionWikiGardenPublish error sanitization (#3508)", () => {
  it("sanitizes HTTP 502 COMPANION_CLOUD_ERROR with internal URL and Unix socket path in zh-CN and en", async () => {
    const rawDetail =
      'Post "https://companion.internal/v1/gardens": dial unix /Users/host/.lingerx/run/daemon.sock: connect: no such file';

    await setLanguage("zh-CN");
    const zhRuntime = createTestTeamHubRuntime();
    zhRuntime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/companion/gardens/publish",
      () => teamHubErrorResponse(502, "COMPANION_CLOUD_ERROR", rawDetail),
    );
    renderHarness(zhRuntime);

    fireEvent.click(
      screen.getByRole("button", {
        name: zhCN.wikiLiving.gardenCompanionPublishAction,
      }),
    );
    const zhAlert = await screen.findByRole("alert");
    expect(zhAlert.textContent).toContain(zhCN.companion.errorCloudUpstream);
    expect(zhAlert.textContent).not.toContain("companion.internal");
    expect(zhAlert.textContent).not.toContain("daemon.sock");
    expect(zhAlert.textContent).not.toContain("/Users/host");

    cleanup();
    resetLanguageForTest();

    const enRuntime = createTestTeamHubRuntime();
    enRuntime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/companion/gardens/publish",
      () => teamHubErrorResponse(502, "COMPANION_CLOUD_ERROR", rawDetail),
    );
    renderHarness(enRuntime);

    fireEvent.click(
      screen.getByRole("button", {
        name: wikiLivingMessages.gardenCompanionPublishAction.source,
      }),
    );
    const enAlert = await screen.findByRole("alert");
    expect(enAlert.textContent).toContain(
      companionMessages.errorCloudUpstream.source,
    );
    expect(enAlert.textContent).not.toContain("companion.internal");
    expect(enAlert.textContent).not.toContain("daemon.sock");
  });

  it("suppresses raw internal paths on HTTP 400 INVALID_REQUEST and falls back to localized publish error", async () => {
    const rawDetail =
      "failed reading /Users/host/.lingerx/run/daemon.sock from https://companion.internal/v1/gardens";

    await setLanguage("zh-CN");
    const zhRuntime = createTestTeamHubRuntime();
    zhRuntime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/companion/gardens/publish",
      () => teamHubErrorResponse(400, "INVALID_REQUEST", rawDetail),
    );
    renderHarness(zhRuntime);

    fireEvent.click(
      screen.getByRole("button", {
        name: zhCN.wikiLiving.gardenCompanionPublishAction,
      }),
    );
    const zhAlert = await screen.findByRole("alert");
    expect(zhAlert.textContent).toContain(
      zhCN.wikiLiving.gardenCompanionPublishFailed,
    );
    expect(zhAlert.textContent).not.toContain("daemon.sock");
    expect(zhAlert.textContent).not.toContain("companion.internal");

    cleanup();
    resetLanguageForTest();

    const enRuntime = createTestTeamHubRuntime();
    enRuntime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/companion/gardens/publish",
      () => teamHubErrorResponse(400, "INVALID_REQUEST", rawDetail),
    );
    renderHarness(enRuntime);

    fireEvent.click(
      screen.getByRole("button", {
        name: wikiLivingMessages.gardenCompanionPublishAction.source,
      }),
    );
    const enAlert = await screen.findByRole("alert");
    expect(enAlert.textContent).toContain(
      wikiLivingMessages.gardenCompanionPublishFailed.source,
    );
    expect(enAlert.textContent).not.toContain("daemon.sock");
    expect(enAlert.textContent).not.toContain("companion.internal");
  });

  it("maps known Companion validation errors and hides unknown generic Error details", async () => {
    const validationRuntime = createTestTeamHubRuntime();
    validationRuntime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/companion/gardens/publish",
      () =>
        teamHubErrorResponse(
          400,
          "INVALID_REQUEST",
          "invalid garden slug: contains internal token",
        ),
    );
    renderHarness(validationRuntime);
    fireEvent.click(
      screen.getByRole("button", {
        name: wikiLivingMessages.gardenCompanionPublishAction.source,
      }),
    );
    const validationAlert = await screen.findByRole("alert");
    expect(validationAlert.textContent).toContain(
      companionMessages.errorInvalidGardenDomain.source,
    );
    expect(validationAlert.textContent).not.toContain("internal token");

    cleanup();

    const genericRuntime = createTestTeamHubRuntime();
    genericRuntime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/companion/gardens/publish",
      () => {
        throw new Error("dial tcp 10.0.0.42:8443: connection refused");
      },
    );
    renderHarness(genericRuntime);
    fireEvent.click(
      screen.getByRole("button", {
        name: wikiLivingMessages.gardenCompanionPublishAction.source,
      }),
    );
    const genericAlert = await screen.findByRole("alert");
    expect(genericAlert.textContent).not.toContain("10.0.0.42");
  });
});
