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
import { createMemoryRouter, RouterProvider } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import {
  tenantKeyFromWebSearchBackendsQueryKey,
  webSearchBackendsQueryKey,
} from "@/features/web-search/web-search-backends";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import { teamHubErrorResponse } from "@/test/teamhub-test-server";

import { ToolWebSearchPanel } from "./panels/tool-web-search-panel";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function makeBackendPayload(overrides: {
  readonly allowProviderOpen?: boolean;
  readonly enabled?: boolean;
  readonly sources?: readonly (
    | "google"
    | "bing"
    | "baidu"
    | "brave_web"
    | "sogou"
    | "yahoo"
    | "yandex"
  )[];
  readonly freeSources?: readonly ("duckduckgo" | "you")[];
  readonly limit?: number;
}) {
  return {
    default_open: "direct" as const,
    default_search: "tavily" as const,
    chosen_default_search: "tavily" as const,
    can_save_keys: true,
    allow_provider_open: overrides.allowProviderOpen ?? false,
    local_search: {
      enabled: overrides.enabled ?? true,
      sources: overrides.sources ?? (["google", "bing"] as const),
      free_sources: overrides.freeSources ?? (["duckduckgo"] as const),
      limit: overrides.limit ?? 10,
      available_engines: [
        "google",
        "bing",
        "baidu",
        "brave_web",
        "sogou",
        "yahoo",
        "yandex",
      ] as const,
      available_free_sources: ["duckduckgo", "you"] as const,
      max_engines: 7,
    },
    backends: [
      {
        id: "tavily" as const,
        name: "Tavily",
        description: "AI search API.",
        tier: "key" as const,
        commands: ["search" as const, "open" as const],
        filters: ["recency" as const, "site" as const],
        max_limit: 20,
        max_sites: 10,
        keyless: false,
        official_key_check: true,
        status: "ready" as const,
        key_state: "verified" as const,
      },
    ],
  };
}

function renderWebSearchTool(
  runtime: ReturnType<typeof createTestTeamHubRuntime>,
  initialEntry = "/t/tenant-northstar/settings/tools/web-search",
) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const router = createMemoryRouter(
    [
      {
        path: "/t/:tenantId/settings/tools/web-search",
        element: <ToolWebSearchPanel />,
      },
    ],
    { initialEntries: [initialEntry] },
  );

  return {
    queryClient,
    router,
    ...render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <RouterProvider router={router} />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    ),
  };
}

describe("ToolWebSearchPanel", () => {
  it("supports full 1-20 limits, confirms enabling allow_provider_open, and saves preferences (P2-2, P2-6)", async () => {
    const runtime = createTestTeamHubRuntime();
    let allowProviderOpen = false;
    let localState = makeBackendPayload({}).local_search;

    runtime.server.on("GET", "/v0/web-search/backends", () => ({
      ...makeBackendPayload({ allowProviderOpen }),
      local_search: localState,
    }));

    const localPutSpy = vi.fn(({ body }: { body: Record<string, unknown> }) => {
      localState = {
        ...localState,
        enabled:
          body.enabled === undefined
            ? localState.enabled
            : Boolean(body.enabled),
        sources:
          (body.sources as typeof localState.sources) ?? localState.sources,
        free_sources:
          (body.free_sources as typeof localState.free_sources) ??
          localState.free_sources,
        limit: body.limit === undefined ? localState.limit : Number(body.limit),
      };
      return localState;
    });
    const settingsPutSpy = vi.fn(
      ({ body }: { body: { allow_provider_open: boolean } }) => {
        allowProviderOpen = Boolean(body.allow_provider_open);
        return { allow_provider_open: allowProviderOpen };
      },
    );

    runtime.server.on(
      "PUT",
      "/v0/web-search/local-search",
      localPutSpy as never,
    );
    runtime.server.on(
      "PUT",
      "/v0/web-search/settings",
      settingsPutSpy as never,
    );

    renderWebSearchTool(runtime);

    expect(await screen.findByText("Tavily")).toBeVisible();
    const saveBtn = await screen.findByTestId("web-search-local-save-btn");
    expect(saveBtn).toBeDisabled();

    // Select a non-multiple-of-5 integer (7) to prove full 1..20 range.
    fireEvent.click(screen.getByLabelText("Merged result limit"));
    expect(await screen.findByRole("option", { name: /^1$/ })).toBeVisible();
    expect(screen.getByRole("option", { name: /^20$/ })).toBeVisible();
    fireEvent.click(screen.getByRole("option", { name: /^7$/ }));

    fireEvent.click(screen.getByTestId("web-search-engine-baidu"));
    fireEvent.click(screen.getByTestId("web-search-free-you"));
    expect(saveBtn).toBeEnabled();
    fireEvent.click(saveBtn);

    await waitFor(() => expect(localPutSpy).toHaveBeenCalledTimes(1));
    expect(localPutSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        body: {
          sources: ["google", "bing", "baidu"],
          free_sources: ["duckduckgo", "you"],
          limit: 7,
        },
      }),
    );
    expect(
      await screen.findByText("Local search preferences saved."),
    ).toBeVisible();

    // Enabling allow_provider_open requires explicit confirmation and carries data-voice-risk="confirm".
    const readingToggle = screen.getByTestId(
      "web-search-allow-provider-open-toggle",
    );
    expect(readingToggle).toHaveAttribute("data-voice-risk", "confirm");
    fireEvent.click(readingToggle);
    const confirmDialog = await screen.findByRole("dialog", {
      name: "Allow third-party webpage reading fallback?",
    });
    expect(settingsPutSpy).not.toHaveBeenCalled();

    // Cancelling leaves the toggle off and sends zero PUTs.
    fireEvent.click(
      within(confirmDialog).getByRole("button", { name: "Cancel" }),
    );
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(settingsPutSpy).not.toHaveBeenCalled();

    // Confirming persists allow_provider_open: true.
    fireEvent.click(readingToggle);
    const secondDialog = await screen.findByRole("dialog", {
      name: "Allow third-party webpage reading fallback?",
    });
    fireEvent.click(
      within(secondDialog).getByRole("button", { name: "Enable fallback" }),
    );
    await waitFor(() => expect(settingsPutSpy).toHaveBeenCalledTimes(1));
    expect(settingsPutSpy).toHaveBeenCalledWith(
      expect.objectContaining({ body: { allow_provider_open: true } }),
    );
  });

  it("passes tenant_id on GET/PUT, isolates caches across tenants, and resets dirty drafts on tenant switch (P1-3)", async () => {
    const runtime = createTestTeamHubRuntime();
    const seenGetTenants: Array<string | null> = [];
    const seenPutTenants: Array<string | null> = [];

    const byTenant: Record<string, ReturnType<typeof makeBackendPayload>> = {
      "tenant-alpha": makeBackendPayload({
        sources: ["google"],
        limit: 4,
      }),
      "tenant-beta": makeBackendPayload({
        sources: ["baidu", "bing"],
        limit: 13,
      }),
    };

    runtime.server.on("GET", "/v0/web-search/backends", ({ query }) => {
      const tid = query.get("tenant_id");
      seenGetTenants.push(tid);
      return byTenant[tid ?? ""] ?? byTenant["tenant-alpha"]!;
    });
    runtime.server.on(
      "PUT",
      "/v0/web-search/local-search",
      ({ query, body }) => {
        const tid = query.get("tenant_id");
        seenPutTenants.push(tid);
        const record = byTenant[tid ?? ""]!;
        const next = {
          ...record.local_search,
          ...(body as Record<string, unknown>),
        };
        byTenant[tid ?? ""] = { ...record, local_search: next };
        return next;
      },
    );

    const { router } = renderWebSearchTool(
      runtime,
      "/t/tenant-alpha/settings/tools/web-search",
    );

    expect(await screen.findByText("Tavily")).toBeVisible();
    expect(seenGetTenants).toContain("tenant-alpha");
    expect(screen.getByTestId("web-search-engine-google")).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    expect(screen.getByTestId("web-search-engine-baidu")).toHaveAttribute(
      "aria-pressed",
      "false",
    );

    // Dirty tenant-alpha without saving, then switch directly to tenant-beta.
    fireEvent.click(screen.getByTestId("web-search-engine-yahoo"));
    expect(screen.getByTestId("web-search-local-save-btn")).toBeEnabled();

    await router.navigate("/t/tenant-beta/settings/tools/web-search");

    await waitFor(() => expect(seenGetTenants).toContain("tenant-beta"));
    // Tenant-beta must reflect its own config with zero bleed from tenant-alpha's unsaved draft.
    await waitFor(() =>
      expect(screen.getByTestId("web-search-engine-baidu")).toHaveAttribute(
        "aria-pressed",
        "true",
      ),
    );
    expect(screen.getByTestId("web-search-engine-yahoo")).toHaveAttribute(
      "aria-pressed",
      "false",
    );
    expect(screen.getByTestId("web-search-local-save-btn")).toBeDisabled();

    // Saving on tenant-beta writes specifically to tenant-beta.
    fireEvent.click(screen.getByTestId("web-search-engine-sogou"));
    fireEvent.click(screen.getByTestId("web-search-local-save-btn"));
    await waitFor(() => expect(seenPutTenants).toEqual(["tenant-beta"]));
  });

  it("disables local controls during in-flight save and reflects clean server refreshes live (P2-4)", async () => {
    const runtime = createTestTeamHubRuntime();
    let serverLimit = 6;
    let releasePut!: () => void;

    runtime.server.on("GET", "/v0/web-search/backends", () =>
      makeBackendPayload({ limit: serverLimit }),
    );
    runtime.server.on(
      "PUT",
      "/v0/web-search/local-search",
      async ({ body }) => {
        await new Promise<void>((resolve) => {
          releasePut = resolve;
        });
        serverLimit = Number((body as { limit?: number }).limit ?? serverLimit);
        return makeBackendPayload({ limit: serverLimit }).local_search;
      },
    );

    const { queryClient } = renderWebSearchTool(runtime);
    expect(await screen.findByText("Tavily")).toBeVisible();
    expect(screen.getByLabelText("Merged result limit")).toHaveTextContent("6");

    // Clean background refresh updates displayed value immediately when there are no dirty overrides.
    serverLimit = 12;
    await queryClient.invalidateQueries();
    await waitFor(() =>
      expect(screen.getByLabelText("Merged result limit")).toHaveTextContent(
        "12",
      ),
    );

    // Dirty an engine and trigger save: editing controls disable while PUT is pending.
    fireEvent.click(screen.getByTestId("web-search-engine-baidu"));
    fireEvent.click(screen.getByTestId("web-search-local-save-btn"));
    await waitFor(() =>
      expect(screen.getByTestId("web-search-engine-baidu")).toBeDisabled(),
    );
    expect(
      screen.getByTestId("web-search-local-enabled-toggle"),
    ).toBeDisabled();

    releasePut();
    await waitFor(() =>
      expect(screen.getByText("Local search preferences saved.")).toBeVisible(),
    );
    expect(screen.getByTestId("web-search-engine-baidu")).toBeEnabled();
  });

  it("writes allow_provider_open to cache immediately and shows refresh warning when follow-up GET fails (P2-5)", async () => {
    const runtime = createTestTeamHubRuntime();
    let getCount = 0;

    runtime.server.on("GET", "/v0/web-search/backends", () => {
      getCount += 1;
      if (getCount === 1) {
        return makeBackendPayload({ allowProviderOpen: false });
      }
      return teamHubErrorResponse(503, "UNAVAILABLE", "Temporary reload error");
    });
    runtime.server.on("PUT", "/v0/web-search/settings", () => ({
      allow_provider_open: true,
    }));

    renderWebSearchTool(runtime);
    const toggle = await screen.findByTestId(
      "web-search-allow-provider-open-toggle",
    );
    expect(toggle).not.toBeChecked();

    fireEvent.click(toggle);
    const dialog = await screen.findByRole("dialog", {
      name: "Allow third-party webpage reading fallback?",
    });
    fireEvent.click(
      within(dialog).getByRole("button", { name: "Enable fallback" }),
    );

    // Cache writeback keeps the toggle checked even though the follow-up GET failed.
    await waitFor(() =>
      expect(
        screen.getByTestId("web-search-reading-refresh-error"),
      ).toBeVisible(),
    );
    expect(
      screen.getByTestId("web-search-allow-provider-open-toggle"),
    ).toBeChecked();
  });

  it("disables deployment-wide allow_provider_open for non-admin Enterprise members (P2-2)", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", "/v0/web-search/backends", () =>
      makeBackendPayload({ allowProviderOpen: false }),
    );
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/enterprise/status",
      () => ({
        enterprise_mode: true,
        caller_role: "member" as const,
        edition: "enterprise" as const,
        organization: {
          org_id: "org_northstar",
          slug: "northstar",
          name: "Northstar Org",
          created_at: "2026-01-01T00:00:00Z",
          updated_at: "2026-01-01T00:00:00Z",
        },
        license: {
          edition: "enterprise" as const,
          state: "active" as const,
          allow_admin_write: false,
          allow_license_install: false,
          modules: {
            enterprise_rbac: true,
            enterprise_sso: true,
            enterprise_policy: true,
            enterprise_audit: true,
            enterprise_inference: true,
          },
        },
      }),
    );

    renderWebSearchTool(runtime);
    const toggle = await screen.findByTestId(
      "web-search-allow-provider-open-toggle",
    );
    expect(toggle).toBeDisabled();
    expect(
      screen.getByTestId("web-search-reading-readonly-hint"),
    ).toBeVisible();
  });

  it("clears reverted overrides so remote refreshes propagate and submits only changed partial fields (P2-4)", async () => {
    const runtime = createTestTeamHubRuntime();
    let serverLimit = 6;
    const putBodies: Array<Record<string, unknown>> = [];

    runtime.server.on("GET", "/v0/web-search/backends", () =>
      makeBackendPayload({ limit: serverLimit, sources: ["google", "bing"] }),
    );
    runtime.server.on("PUT", "/v0/web-search/local-search", ({ body }) => {
      const payload = body as Record<string, unknown>;
      putBodies.push(payload);
      return makeBackendPayload({
        limit: typeof payload.limit === "number" ? payload.limit : serverLimit,
        sources: (payload.sources as readonly (
          | "google"
          | "bing"
          | "baidu"
        )[]) ?? ["google", "bing"],
      }).local_search;
    });

    const { queryClient } = renderWebSearchTool(runtime);
    expect(await screen.findByText("Tavily")).toBeVisible();
    await waitFor(() =>
      expect(screen.getByLabelText("Merged result limit")).toBeEnabled(),
    );
    expect(screen.getByLabelText("Merged result limit")).toHaveTextContent("6");

    // Edit limit 6 -> 7 -> 6: reverting must clear the limit override completely.
    fireEvent.click(screen.getByLabelText("Merged result limit"));
    fireEvent.click(await screen.findByRole("option", { name: /^7$/ }));
    expect(screen.getByTestId("web-search-local-save-btn")).toBeEnabled();

    fireEvent.click(screen.getByLabelText("Merged result limit"));
    fireEvent.click(await screen.findByRole("option", { name: /^6$/ }));
    expect(screen.getByTestId("web-search-local-save-btn")).toBeDisabled();

    // Remote refresh moves server limit to 12: UI must reflect 12 immediately.
    serverLimit = 12;
    await queryClient.invalidateQueries();
    await waitFor(() =>
      expect(screen.getByLabelText("Merged result limit")).toHaveTextContent(
        "12",
      ),
    );

    // Edit only an engine and save: PUT must send only `sources`, never overwriting limit with 6.
    fireEvent.click(screen.getByTestId("web-search-engine-baidu"));
    fireEvent.click(screen.getByTestId("web-search-local-save-btn"));
    await waitFor(() => expect(putBodies).toHaveLength(1));
    expect(putBodies[0]).toEqual({
      sources: ["google", "bing", "baidu"],
    });
    expect(putBodies[0]?.limit).toBeUndefined();
  });

  it("cancels in-flight stale GETs on other tenants and syncs deployment-wide allow_provider_open across cached tenants immediately (P2-5, P2-B)", async () => {
    expect(
      tenantKeyFromWebSearchBackendsQueryKey(
        webSearchBackendsQueryKey("tenant-beta"),
      ),
    ).toBe("tenant-beta");

    const runtime = createTestTeamHubRuntime();
    let allowProviderOpen = false;
    let betaGetCount = 0;
    let resolveStaleBetaGet!: (value: unknown) => void;
    const seenTenants: Array<string | null> = [];

    runtime.server.on("GET", "/v0/web-search/backends", ({ query }) => {
      const tid = query.get("tenant_id");
      seenTenants.push(tid);
      if (tid === "tenant-beta") {
        betaGetCount += 1;
        // Second GET on tenant-beta is an in-flight stale response returning false.
        if (betaGetCount === 2) {
          return new Promise((resolve) => {
            resolveStaleBetaGet = resolve;
          });
        }
      }
      return makeBackendPayload({ allowProviderOpen });
    });
    runtime.server.on("PUT", "/v0/web-search/settings", ({ body }) => {
      allowProviderOpen = Boolean(
        (body as { allow_provider_open?: boolean } | undefined)
          ?.allow_provider_open,
      );
      return { allow_provider_open: allowProviderOpen };
    });

    const { queryClient, router } = renderWebSearchTool(
      runtime,
      "/t/tenant-beta/settings/tools/web-search",
    );
    await waitFor(() => expect(seenTenants).toContain("tenant-beta"));
    const betaToggle = await screen.findByTestId(
      "web-search-allow-provider-open-toggle",
    );
    await waitFor(() => expect(betaToggle).toBeEnabled());
    expect(betaToggle).not.toBeChecked();

    // Start an in-flight background refetch on tenant-beta that will resolve late with allowProviderOpen=false.
    void queryClient.refetchQueries({
      queryKey: webSearchBackendsQueryKey("tenant-beta"),
    });
    await waitFor(() => expect(betaGetCount).toBe(2));

    // Switch to tenant-alpha and enable allow_provider_open while tenant-beta's stale GET is still in flight.
    await router.navigate("/t/tenant-alpha/settings/tools/web-search");
    await waitFor(() => expect(seenTenants).toContain("tenant-alpha"));
    const alphaToggle = await screen.findByTestId(
      "web-search-allow-provider-open-toggle",
    );
    await waitFor(() => expect(alphaToggle).toBeEnabled());
    fireEvent.click(alphaToggle);
    const dialog = await screen.findByRole("dialog", {
      name: "Allow third-party webpage reading fallback?",
    });
    fireEvent.click(
      within(dialog).getByRole("button", { name: "Enable fallback" }),
    );
    await waitFor(() =>
      expect(
        screen.getByTestId("web-search-allow-provider-open-toggle"),
      ).toBeChecked(),
    );

    // Late stale response for tenant-beta arrives with false: cancelled query must NOT overwrite true.
    resolveStaleBetaGet(makeBackendPayload({ allowProviderOpen: false }));
    await Promise.resolve();

    const cachedBeta = queryClient.getQueryData<{
      allow_provider_open?: boolean;
    }>(webSearchBackendsQueryKey("tenant-beta"));
    expect(cachedBeta?.allow_provider_open).toBe(true);

    // Switch straight back to tenant-beta: toggle stays checked (true).
    await router.navigate("/t/tenant-beta/settings/tools/web-search");
    await waitFor(() =>
      expect(
        screen.getByTestId("web-search-allow-provider-open-toggle"),
      ).toBeChecked(),
    );
  });

  it("refetches an active uncached tenant whose initial GET was cancelled when another tenant's allow_provider_open PUT succeeds (P2-B)", async () => {
    const runtime = createTestTeamHubRuntime();
    let allowProviderOpen = false;
    let releasePut!: () => void;
    let betaGetAttempts = 0;

    runtime.server.on(
      "GET",
      "/v0/web-search/backends",
      ({ query, request }) => {
        const tid = query.get("tenant_id");
        if (tid === "tenant-beta") {
          betaGetAttempts += 1;
          // First GET on uncached tenant-beta stays pending until aborted by cancelQueries.
          if (betaGetAttempts === 1) {
            return new Promise((_resolve, reject) => {
              request.signal.addEventListener("abort", () => {
                const err = new Error("Aborted");
                err.name = "AbortError";
                reject(err);
              });
            });
          }
        }
        return makeBackendPayload({ allowProviderOpen });
      },
    );
    runtime.server.on("PUT", "/v0/web-search/settings", async ({ body }) => {
      await new Promise<void>((resolve) => {
        releasePut = resolve;
      });
      allowProviderOpen = Boolean(
        (body as { allow_provider_open?: boolean } | undefined)
          ?.allow_provider_open,
      );
      return { allow_provider_open: allowProviderOpen };
    });

    const { router } = renderWebSearchTool(
      runtime,
      "/t/tenant-alpha/settings/tools/web-search",
    );
    const alphaToggle = await screen.findByTestId(
      "web-search-allow-provider-open-toggle",
    );
    await waitFor(() => expect(alphaToggle).toBeEnabled());

    // Trigger PUT on tenant-alpha (stays in flight).
    fireEvent.click(alphaToggle);
    const dialog = await screen.findByRole("dialog", {
      name: "Allow third-party webpage reading fallback?",
    });
    fireEvent.click(
      within(dialog).getByRole("button", { name: "Enable fallback" }),
    );
    await waitFor(() => expect(releasePut).toBeDefined());

    // Switch to uncached tenant-beta while tenant-alpha's PUT is still in flight.
    await router.navigate("/t/tenant-beta/settings/tools/web-search");
    await waitFor(() => expect(betaGetAttempts).toBe(1));
    expect(
      screen.queryByTestId("web-search-allow-provider-open-toggle"),
    ).toBeNull();

    // Now tenant-alpha's PUT resolves: it cancels tenant-beta's initial GET and MUST
    // immediately refetch active tenant-beta so it renders the toggle checked (true).
    releasePut();
    await waitFor(() => expect(betaGetAttempts).toBeGreaterThanOrEqual(2));
    expect(
      await screen.findByTestId("web-search-allow-provider-open-toggle"),
    ).toBeChecked();
  });

  it("fails closed while permissions are pending or return 503, and disables an open confirm dialog if downgraded to member (P2-2)", async () => {
    const runtime = createTestTeamHubRuntime();
    const settingsPutSpy = vi.fn();
    let statusResponseMode: "pending" | "error" | "non-enterprise" | "member" =
      "pending";
    let resolvePendingStatus!: (value: unknown) => void;

    runtime.server.on("GET", "/v0/web-search/backends", () =>
      makeBackendPayload({ allowProviderOpen: false }),
    );
    runtime.server.on("PUT", "/v0/web-search/settings", settingsPutSpy);
    runtime.server.on("GET", "/v0/tenants/{tenantId}/enterprise/status", () => {
      if (statusResponseMode === "pending") {
        return new Promise((resolve) => {
          resolvePendingStatus = resolve;
        });
      }
      if (statusResponseMode === "error") {
        return teamHubErrorResponse(503, "UNAVAILABLE", "Status 503");
      }
      if (statusResponseMode === "member") {
        return {
          enterprise_mode: true,
          caller_role: "member" as const,
          edition: "enterprise" as const,
          organization: {
            org_id: "org_northstar",
            slug: "northstar",
            name: "Northstar Org",
            created_at: "2026-01-01T00:00:00Z",
            updated_at: "2026-01-01T00:00:00Z",
          },
          license: {
            edition: "enterprise" as const,
            state: "active" as const,
            allow_admin_write: false,
            allow_license_install: false,
            modules: {
              enterprise_rbac: true,
              enterprise_sso: true,
              enterprise_policy: true,
              enterprise_audit: true,
              enterprise_inference: true,
            },
          },
        };
      }
      return teamHubErrorResponse(404, "ENTERPRISE_MODE_DISABLED", "Off");
    });

    const { queryClient } = renderWebSearchTool(runtime);
    const toggle = await screen.findByTestId(
      "web-search-allow-provider-open-toggle",
    );

    // 1. Pending permissions: switch and local controls remain disabled fail-closed.
    expect(toggle).toBeDisabled();
    expect(
      screen.getByTestId("web-search-local-enabled-toggle"),
    ).toBeDisabled();
    fireEvent.click(toggle);
    expect(screen.queryByRole("dialog")).toBeNull();

    // 2. 503 error: stays fail-closed and shows permission error banner with Retry.
    statusResponseMode = "error";
    resolvePendingStatus(
      teamHubErrorResponse(503, "UNAVAILABLE", "Status 503"),
    );
    expect(
      await screen.findByTestId("web-search-permissions-error-notice"),
    ).toBeVisible();
    expect(toggle).toBeDisabled();

    // 3. Recover to non-enterprise, open confirm dialog, then downgrade permission to member while dialog is open.
    statusResponseMode = "non-enterprise";
    fireEvent.click(
      within(
        screen.getByTestId("web-search-permissions-error-notice"),
      ).getByRole("button", { name: "Retry" }),
    );
    await waitFor(() => expect(toggle).toBeEnabled());

    fireEvent.click(toggle);
    const dialog = await screen.findByRole("dialog", {
      name: "Allow third-party webpage reading fallback?",
    });
    const confirmBtn = within(dialog).getByRole("button", {
      name: "Enable fallback",
    });
    expect(confirmBtn).toBeEnabled();

    statusResponseMode = "member";
    await queryClient.invalidateQueries({ queryKey: ["enterprise"] });
    await waitFor(() => expect(confirmBtn).toBeDisabled());
    fireEvent.click(confirmBtn);
    expect(settingsPutSpy).not.toHaveBeenCalled();
  });
});
