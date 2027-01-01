import type { components } from "@linger/wire-contracts/teamhub-public/types";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import uxA11yW1ZhCN from "@/i18n/locales/lingerx/ux-a11y-w1.zh-CN.json";
import uxA11yW2ZhCN from "@/i18n/locales/lingerx/ux-a11y-w2.zh-CN.json";
import zhCN from "@/i18n/locales/zh-CN.json";
import { defineGlobalProperty } from "@/test/global-properties";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { WebhookFormDialog } from "./webhook-form-dialog";
import {
  buildWebhookCallbackUrl,
  createWebhookEndpoint,
  formatRedactedWhereRuleSummary,
  formatWebhookError,
  rotateWebhookSecret,
  updateWebhookEndpoint,
  upsertCachedWebhookEndpoint,
  webhooksQueryKey,
  type WebhookWhereRule,
} from "./webhook-queries";
import { WebhooksManagementSection } from "./webhooks-management-section";

type WebhookEndpoint = components["schemas"]["WebhookEndpoint"];
type WebhookDelivery = components["schemas"]["WebhookDelivery"];

function makeEndpoint(
  overrides: Partial<WebhookEndpoint> = {},
): WebhookEndpoint {
  return {
    adapter: "github",
    created_at: "2026-12-04T10:00:00Z",
    created_by_actor_id: "actor-1",
    enabled: true,
    filters: {
      pick: ["action", "pull_request.title"],
      subject_from: "pull_request.html_url",
      where: [{ op: "eq", path: "action", value: "opened" }],
    },
    id: "wh_0123456789abcdef",
    ingest_path: "/hooks/v1/wh_0123456789abcdef",
    name: "GitHub PR reviews",
    owner_actor_id: "actor-1",
    rate_limit_per_hour: 200,
    secret_epoch: 1,
    target_agent_id: undefined,
    target_room_id: undefined,
    tenant_id: "tenant-northstar",
    updated_at: "2026-12-04T11:00:00Z",
    ...overrides,
  };
}

function makeDelivery(
  overrides: Partial<WebhookDelivery> = {},
): WebhookDelivery {
  return {
    adapter: "github",
    error_code: undefined,
    event_type: "pull_request.opened",
    http_status: 202,
    id: "whd_0123456789abcdef0123456789abcdef",
    payload_summary: { action: "opened", number: 42 },
    received_at: "2026-12-04T12:00:00Z",
    status: "routed_room",
    subject_key: "pr-42",
    webhook_id: "wh_0123456789abcdef",
    ...overrides,
  };
}

function renderWebhooks(
  runtime: ReturnType<typeof createTestTeamHubRuntime>,
  props: { enabledOnly?: boolean; searchQuery?: string } = {},
) {
  const queryClient = new QueryClient({
    defaultOptions: {
      mutations: { retry: false },
      queries: { retry: false },
    },
  });
  const tenantId = runtime.seed.tenant.id;
  return {
    ...render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter initialEntries={[`/t/${tenantId}/apps?tab=webhooks`]}>
            <Routes>
              <Route
                element={
                  <WebhooksManagementSection
                    enabledOnly={props.enabledOnly}
                    searchQuery={props.searchQuery}
                    tenantId={tenantId}
                  />
                }
                path="/t/:tenantId/apps"
              />
            </Routes>
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    ),
    queryClient,
  };
}

let hasSavedClipboardDescriptor = false;
let originalClipboardDescriptor: PropertyDescriptor | undefined;

function restoreClipboard() {
  if (!hasSavedClipboardDescriptor) return;
  if (originalClipboardDescriptor) {
    Object.defineProperty(navigator, "clipboard", originalClipboardDescriptor);
  } else {
    Reflect.deleteProperty(navigator, "clipboard");
  }
  hasSavedClipboardDescriptor = false;
  originalClipboardDescriptor = undefined;
}

describe("WebhooksManagementSection", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.useRealTimers();
    restoreClipboard();
  });

  it("lists endpoints, copies callback URL, creates a new webhook with filter rules, and reveals its one-time secret", async () => {
    const runtime = createTestTeamHubRuntime();
    const roomId = runtime.seed.rooms[0]!.id;
    const existing = makeEndpoint({
      target_room_id: roomId,
      tenant_id: runtime.seed.tenant.id,
    });
    const endpoints: WebhookEndpoint[] = [existing];

    const writeText = vi.fn(async () => undefined);
    if (!hasSavedClipboardDescriptor) {
      originalClipboardDescriptor = Object.getOwnPropertyDescriptor(
        navigator,
        "clipboard",
      );
      hasSavedClipboardDescriptor = true;
    }
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
      writable: true,
    });

    runtime.server.on("GET", "/v0/tenants/{tenantId}/webhooks", () => ({
      items: [...endpoints],
    }));

    let capturedCreateBody: unknown = null;
    runtime.server.on("POST", "/v0/tenants/{tenantId}/webhooks", ({ body }) => {
      capturedCreateBody = body;
      const created = makeEndpoint({
        adapter: "linear",
        id: "wh_fedcba9876543210",
        ingest_path: "/hooks/v1/wh_fedcba9876543210",
        name: "Linear triage",
        rate_limit_per_hour: 500,
        target_room_id: roomId,
        tenant_id: runtime.seed.tenant.id,
      });
      endpoints.unshift(created);
      return {
        endpoint: created,
        secret: "whsec_new_created_secret_value_123456",
      };
    });

    renderWebhooks(runtime);

    expect(await screen.findByText("GitHub PR reviews")).toBeVisible();
    expect(screen.getByText(/action = •••/)).toBeVisible();
    expect(screen.queryByText(/action = opened/)).toBeNull();

    // Copy callback URL from existing card.
    fireEvent.click(screen.getByTestId(`webhook-copy-url-${existing.id}`));
    await waitFor(() =>
      expect(writeText).toHaveBeenCalledWith(
        expect.stringContaining("/hooks/v1/wh_0123456789abcdef"),
      ),
    );

    // Open create modal, select Linear, pick target Room, add filter rule, submit.
    fireEvent.click(screen.getByTestId("webhooks-create-btn"));
    const dialog = await screen.findByRole("dialog", {
      name: "Create inbound webhook",
    });

    fireEvent.change(within(dialog).getByLabelText("Endpoint name"), {
      target: { value: "Linear triage" },
    });
    fireEvent.click(within(dialog).getByLabelText("Provider adapter"));
    fireEvent.click(
      await within(dialog).findByRole("option", { name: "Linear" }),
    );
    fireEvent.click(within(dialog).getByLabelText("Target Room (optional)"));
    fireEvent.click(
      await within(dialog).findByRole("option", {
        name: runtime.seed.rooms[0]!.name,
      }),
    );
    fireEvent.change(
      within(dialog).getByLabelText("Rate limit (requests per hour)"),
      {
        target: { value: "500" },
      },
    );

    // Add a where filter rule.
    fireEvent.click(within(dialog).getByTestId("webhook-add-rule-btn"));
    const ruleRow = within(dialog).getByTestId("webhook-rule-row-0");
    fireEvent.change(within(ruleRow).getByLabelText("JSON path"), {
      target: { value: "data.priority" },
    });
    fireEvent.click(within(ruleRow).getByLabelText("Operator"));
    fireEvent.click(
      await within(dialog).findByRole("option", { name: "in list" }),
    );
    fireEvent.change(within(ruleRow).getByLabelText("Value"), {
      target: { value: "1, 2" },
    });

    fireEvent.click(
      within(dialog).getByRole("button", { name: "Create webhook" }),
    );

    // Newly created secret banner appears with one-click copy.
    const banner = await screen.findByTestId("webhook-secret-reveal-banner");
    expect(banner).toHaveTextContent("whsec_new_created_secret_value_123456");
    expect(capturedCreateBody).toEqual(
      expect.objectContaining({
        adapter: "linear",
        enabled: true,
        filters: {
          where: [{ op: "in", path: "data.priority", values: [1, 2] }],
        },
        name: "Linear triage",
        rate_limit_per_hour: 500,
        target_room_id: roomId,
      }),
    );

    fireEvent.click(within(banner).getByTestId("webhook-copy-secret-btn"));
    await waitFor(() =>
      expect(writeText).toHaveBeenCalledWith(
        "whsec_new_created_secret_value_123456",
      ),
    );
  });

  it("toggles enabled state, confirms secret rotation, and confirms deletion via ConfirmDialog", async () => {
    const runtime = createTestTeamHubRuntime();
    let endpoint = makeEndpoint({ tenant_id: runtime.seed.tenant.id });
    let deleted = false;
    const rotateCalls = vi.fn();
    const deleteCalls = vi.fn();

    runtime.server.on("GET", "/v0/tenants/{tenantId}/webhooks", () => ({
      items: deleted ? [] : [endpoint],
    }));
    runtime.server.on(
      "PATCH",
      "/v0/tenants/{tenantId}/webhooks/{hookId}",
      ({ body }) => {
        const patch = body as { enabled?: boolean };
        endpoint = {
          ...endpoint,
          ...(typeof patch.enabled === "boolean"
            ? { enabled: patch.enabled }
            : {}),
        };
        return endpoint;
      },
    );
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/webhooks/{hookId}/rotate-secret",
      () => {
        rotateCalls();
        endpoint = { ...endpoint, secret_epoch: endpoint.secret_epoch + 1 };
        return {
          endpoint,
          secret: "whsec_rotated_secret_epoch_2_abcdef",
        };
      },
    );
    runtime.server.on(
      "DELETE",
      "/v0/tenants/{tenantId}/webhooks/{hookId}",
      () => {
        deleteCalls();
        deleted = true;
        return new Response(null, { status: 204 });
      },
    );

    renderWebhooks(runtime);
    expect(await screen.findByText("GitHub PR reviews")).toBeVisible();

    // Disable endpoint inline.
    const toggle = screen.getByRole("switch", {
      name: "Enable webhook GitHub PR reviews",
    });
    expect(toggle).toBeChecked();
    fireEvent.click(toggle);
    await waitFor(() => expect(toggle).not.toBeChecked());

    // Rotate secret requires confirmation: cancel does nothing, confirm rotates.
    fireEvent.click(screen.getByTestId(`webhook-rotate-${endpoint.id}`));
    const rotateDialog = await screen.findByRole("dialog", {
      name: "Rotate signing secret?",
    });
    fireEvent.click(
      within(rotateDialog).getByRole("button", { name: "Cancel" }),
    );
    expect(rotateCalls).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId(`webhook-rotate-${endpoint.id}`));
    const rotateDialog2 = await screen.findByRole("dialog", {
      name: "Rotate signing secret?",
    });
    fireEvent.click(
      within(rotateDialog2).getByRole("button", { name: "Rotate secret" }),
    );

    await waitFor(() => expect(rotateCalls).toHaveBeenCalledTimes(1));
    expect(
      await screen.findByTestId("webhook-revealed-secret-value"),
    ).toHaveTextContent("whsec_rotated_secret_epoch_2_abcdef");
    expect(screen.getByText("Secret v2")).toBeVisible();

    // Delete requires confirmation: cancel preserves endpoint, confirm removes it.
    fireEvent.click(screen.getByTestId(`webhook-delete-${endpoint.id}`));
    const deleteDialog = await screen.findByRole("dialog", {
      name: "Delete webhook?",
    });
    fireEvent.click(
      within(deleteDialog).getByRole("button", { name: "Cancel" }),
    );
    expect(deleteCalls).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId(`webhook-delete-${endpoint.id}`));
    const deleteDialog2 = await screen.findByRole("dialog", {
      name: "Delete webhook?",
    });
    fireEvent.click(
      within(deleteDialog2).getByRole("button", { name: "Delete webhook" }),
    );

    await waitFor(() => expect(deleteCalls).toHaveBeenCalledTimes(1));
    expect(await screen.findByText("No inbound webhooks yet")).toBeVisible();
  });

  it("handles list error+Retry and deliveries error+Retry with failure diagnostics", async () => {
    const runtime = createTestTeamHubRuntime();
    const endpoint = makeEndpoint({ tenant_id: runtime.seed.tenant.id });
    let listAttempts = 0;
    let deliveryAttempts = 0;

    runtime.server.on("GET", "/v0/tenants/{tenantId}/webhooks", () => {
      listAttempts += 1;
      if (listAttempts === 1) {
        return Response.json(
          { error: { code: "INTERNAL", message: "Webhook service offline" } },
          { status: 503 },
        );
      }
      return { items: [endpoint] };
    });

    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/webhooks/{hookId}/deliveries",
      () => {
        deliveryAttempts += 1;
        if (deliveryAttempts === 1) {
          return Response.json(
            {
              error: {
                code: "INTERNAL",
                message: "Deliveries temporarily unavailable",
              },
            },
            { status: 503 },
          );
        }
        return {
          items: [
            makeDelivery({
              error_code: "signature_invalid",
              http_status: 401,
              id: "whd_11111111111111111111111111111111",
              status: "signature_failed",
            }),
            makeDelivery({
              id: "whd_22222222222222222222222222222222",
              status: "routed_room",
            }),
          ],
        };
      },
    );

    renderWebhooks(runtime);

    // Initial list fails -> Retry recovers.
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Webhook service offline");
    fireEvent.click(within(alert).getByRole("button", { name: "Retry" }));
    expect(await screen.findByText("GitHub PR reviews")).toBeVisible();

    // Expand deliveries -> fails first -> Retry shows deliveries + error diagnostic.
    fireEvent.click(
      screen.getByTestId(`webhook-deliveries-toggle-${endpoint.id}`),
    );
    const deliveriesPanel = await screen.findByTestId(
      `webhook-deliveries-${endpoint.id}`,
    );
    const deliveryAlert = await within(deliveriesPanel).findByRole("alert");
    expect(deliveryAlert).toHaveTextContent(
      "Deliveries temporarily unavailable",
    );

    fireEvent.click(
      within(deliveryAlert).getByRole("button", { name: "Retry" }),
    );
    expect(
      await within(deliveriesPanel).findByText("Signature failed"),
    ).toBeVisible();
    expect(
      within(deliveriesPanel).getByText(/Error: signature_invalid/),
    ).toBeVisible();
    expect(
      within(deliveriesPanel).getByText(/Signature mismatch/),
    ).toBeVisible();
    expect(within(deliveriesPanel).getByText("HTTP 401")).toBeVisible();
    expect(within(deliveriesPanel).getByText("Routed to Room")).toBeVisible();
  });

  it("does not leak a copy-feedback timer when unmounted while clipboard write is pending", async () => {
    const runtime = createTestTeamHubRuntime();
    const existing = makeEndpoint({ tenant_id: runtime.seed.tenant.id });
    runtime.server.on("GET", "/v0/tenants/{tenantId}/webhooks", () => ({
      items: [existing],
    }));

    let resolveCopy!: () => void;
    const writeText = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveCopy = resolve;
        }),
    );
    defineGlobalProperty(navigator, "clipboard", { value: { writeText } });

    const { unmount } = renderWebhooks(runtime);
    const copyButton = await screen.findByTestId(
      `webhook-copy-url-${existing.id}`,
    );

    fireEvent.click(copyButton);
    expect(writeText).toHaveBeenCalledTimes(1);

    unmount();

    const setTimeoutSpy = vi.spyOn(window, "setTimeout");
    await act(async () => {
      resolveCopy();
      await Promise.resolve();
    });

    expect(setTimeoutSpy).not.toHaveBeenCalled();
  });

  it("handles null filters, unknown delivery statuses, localized zh-CN timestamps, narrow header stacking, and accessible chip remove targets", async () => {
    await setLanguage("zh-CN");
    try {
      const runtime = createTestTeamHubRuntime();
      const recentTimestamp = new Date(
        Date.now() - 2 * 3_600_000 - 30_000,
      ).toISOString();
      const nullFiltersEndpoint = makeEndpoint({
        filters: null as never,
        id: "wh_null_filters",
        name: "Null Filters Hook",
        tenant_id: runtime.seed.tenant.id,
        updated_at: recentTimestamp,
      });
      const ruleEndpoint = makeEndpoint({
        filters: {
          where: [{ op: "eq", path: "action", value: "opened" }],
        },
        id: "wh_with_rules",
        name: "Filtered Hook",
        tenant_id: runtime.seed.tenant.id,
        updated_at: recentTimestamp,
      });
      runtime.server
        .on("GET", "/v0/tenants/{tenantId}/webhooks", () => ({
          items: [nullFiltersEndpoint, ruleEndpoint],
        }))
        .on(
          "GET",
          "/v0/tenants/{tenantId}/webhooks/{hookId}/deliveries",
          () => ({
            items: [
              makeDelivery({
                id: "whd_unknown_enum",
                received_at: recentTimestamp,
                status: "dead_lettered" as never,
                webhook_id: nullFiltersEndpoint.id,
              }),
              makeDelivery({
                id: "whd_empty_enum",
                received_at: recentTimestamp,
                status: "" as never,
                webhook_id: nullFiltersEndpoint.id,
              }),
            ],
          }),
        );

      renderWebhooks(runtime);

      const nullCard = await screen.findByTestId(
        `webhook-card-${nullFiltersEndpoint.id}`,
      );
      expect(nullCard).toBeVisible();
      expect(within(nullCard).getByText(/2\u5c0f\u65f6\u524d/u)).toBeVisible();
      expect(within(nullCard).queryByText(/hours ago/i)).toBeNull();

      // Header stacks vertically on narrow viewports (<640px).
      const heading = screen.getByRole("heading", {
        name: zhCN.webhooks.sectionTitle,
      });
      expect(heading.parentElement?.parentElement?.className).toContain(
        "flex-col",
      );
      expect(heading.parentElement?.parentElement?.className).toContain(
        "sm:flex-row",
      );

      // Filter chip remove button has expanded touch target classes.
      const removeRuleButton = screen.getByRole("button", {
        name: zhCN.webhooks.removeRule.replace("{path}", "action"),
      });
      expect(removeRuleButton.className).toContain("size-9");
      expect(removeRuleButton.className).toContain("sm:size-7");

      // Expand deliveries panel and verify unknown status fallback + zh-CN timestamp.
      fireEvent.click(
        screen.getByTestId(
          `webhook-deliveries-toggle-${nullFiltersEndpoint.id}`,
        ),
      );
      const deliveriesPanel = await screen.findByTestId(
        `webhook-deliveries-${nullFiltersEndpoint.id}`,
      );
      expect(
        await within(deliveriesPanel).findByText("dead_lettered"),
      ).toBeVisible();
      expect(
        within(deliveriesPanel).getByText(zhCN.webhooks.deliveryStatusUnknown),
      ).toBeVisible();
      expect(
        within(deliveriesPanel).getAllByText(/2\u5c0f\u65f6\u524d/u).length,
      ).toBeGreaterThanOrEqual(1);
      expect(within(deliveriesPanel).queryByText(/hours ago/i)).toBeNull();
    } finally {
      resetLanguageForTest();
    }
  });

  it("confirms inline filter chip removal with a last-rule warning and enlarged hit target", async () => {
    const runtime = createTestTeamHubRuntime();
    let endpoint = makeEndpoint({ tenant_id: runtime.seed.tenant.id });
    const patchCalls = vi.fn();

    runtime.server.on("GET", "/v0/tenants/{tenantId}/webhooks", () => ({
      items: [endpoint],
    }));
    runtime.server.on(
      "PATCH",
      "/v0/tenants/{tenantId}/webhooks/{hookId}",
      ({ body }) => {
        patchCalls(body);
        const patch = body as {
          filter_patch?: {
            contains?: string | null;
            pick?: string[] | null;
            subject_from?: string | null;
            where?: WebhookEndpoint["filters"]["where"] | null;
          };
          filters?: WebhookEndpoint["filters"];
        };
        if (patch.filter_patch) {
          const nextFilters: WebhookEndpoint["filters"] = {
            ...(endpoint.filters ?? {}),
          };
          if ("where" in patch.filter_patch) {
            if (patch.filter_patch.where) {
              nextFilters.where = patch.filter_patch.where;
            } else {
              delete nextFilters.where;
            }
          }
          if ("contains" in patch.filter_patch) {
            if (patch.filter_patch.contains) {
              nextFilters.contains = patch.filter_patch.contains;
            } else {
              delete nextFilters.contains;
            }
          }
          endpoint = { ...endpoint, filters: nextFilters };
        } else if (patch.filters) {
          endpoint = { ...endpoint, filters: patch.filters };
        }
        return endpoint;
      },
    );

    renderWebhooks(runtime);
    expect(await screen.findByText("GitHub PR reviews")).toBeVisible();

    const removeChipBtn = screen.getByRole("button", {
      name: "Remove rule action",
    });
    expect(removeChipBtn).toHaveClass("size-9", "sm:size-7");

    // Clicking the chip x button opens a ConfirmDialog warning that removing
    // the last filter reverts the webhook to accepting all signed events.
    fireEvent.click(removeChipBtn);
    expect(patchCalls).not.toHaveBeenCalled();

    const dialog = screen.getByRole("dialog", { name: "Remove filter rule?" });
    expect(dialog).toHaveTextContent(/last filter rule/i);
    expect(dialog).toHaveTextContent(/accepting all signed events/i);

    // Canceling leaves the rule intact.
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(patchCalls).not.toHaveBeenCalled();
    expect(screen.getByText(/action = •••/)).toBeVisible();

    // Confirming removes the rule via filter_patch { where: null }.
    fireEvent.click(removeChipBtn);
    const secondDialog = screen.getByRole("dialog", {
      name: "Remove filter rule?",
    });
    fireEvent.click(
      within(secondDialog).getByRole("button", { name: "Remove rule" }),
    );

    await waitFor(() => expect(patchCalls).toHaveBeenCalledTimes(1));
    expect(patchCalls).toHaveBeenCalledWith({
      filter_patch: { where: null },
    });
    expect(screen.queryByText(/action = •••/)).toBeNull();
    expect(screen.getByText("All signed events accepted")).toBeVisible();
  });

  it("marks every webhook URL as UI-only and shows accessible copied checkmark feedback on 1-click Copy URL", async () => {
    const runtime = createTestTeamHubRuntime();
    const first = makeEndpoint({
      id: "wh_alpha_000000001",
      ingest_path: "/hooks/v1/wh_alpha_000000001",
      name: "GitHub Releases",
      tenant_id: runtime.seed.tenant.id,
    });
    const second = makeEndpoint({
      id: "wh_beta_0000000002",
      ingest_path: "/hooks/v1/wh_beta_0000000002",
      name: "Sentry Alerts",
      tenant_id: runtime.seed.tenant.id,
    });
    runtime.server.on("GET", "/v0/tenants/{tenantId}/webhooks", () => ({
      items: [first, second],
    }));

    const writeText = vi.fn(async () => undefined);
    defineGlobalProperty(navigator, "clipboard", { value: { writeText } });

    renderWebhooks(runtime);

    const firstCard = await screen.findByTestId(`webhook-card-${first.id}`);
    const secondCard = screen.getByTestId(`webhook-card-${second.id}`);

    expect(
      within(firstCard).getByTestId(`webhook-ui-only-badge-${first.id}`),
    ).toHaveTextContent("UI-only · hidden from Agent CLI");
    expect(
      within(secondCard).getByTestId(`webhook-ui-only-badge-${second.id}`),
    ).toHaveTextContent("UI-only · hidden from Agent CLI");

    const copyBtn = within(firstCard).getByRole("button", {
      name: "Copy URL for GitHub Releases",
    });
    expect(copyBtn).toHaveAttribute("data-copied", "false");

    fireEvent.click(copyBtn);

    await waitFor(() =>
      expect(writeText).toHaveBeenCalledWith(
        expect.stringContaining("/hooks/v1/wh_alpha_000000001"),
      ),
    );
    await waitFor(() => expect(copyBtn).toHaveAttribute("data-copied", "true"));
    expect(copyBtn).toHaveAccessibleName("Copied URL for GitHub Releases");
    expect(copyBtn).toHaveTextContent("Copied URL");
    expect(within(firstCard).getByRole("status")).toHaveTextContent(
      "Copied URL for GitHub Releases",
    );
  });

  it("reveals the one-time secret, closes the modal, and updates cache when creating a webhook on Go items: null", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    const created = makeEndpoint({
      id: "wh_null_cache_created",
      ingest_path: "/hooks/v1/wh_null_cache_created",
      name: "First tenant hook",
      tenant_id: tenantId,
    });

    // Go nil slices serialize as `{ "items": null }`.
    runtime.server.on("GET", "/v0/tenants/{tenantId}/webhooks", () => ({
      items: null,
    }));
    runtime.server.on("POST", "/v0/tenants/{tenantId}/webhooks", () =>
      Response.json(
        {
          endpoint: created,
          secret: "whsec_one_time_secret_after_null_items",
        },
        { status: 201 },
      ),
    );

    const { queryClient } = renderWebhooks(runtime);

    expect(await screen.findByText("No inbound webhooks yet")).toBeVisible();
    expect(queryClient.getQueryData(webhooksQueryKey(tenantId))).toEqual({
      items: null,
    });

    fireEvent.click(screen.getByTestId("webhooks-create-btn"));
    const dialog = await screen.findByRole("dialog", {
      name: "Create inbound webhook",
    });
    fireEvent.change(within(dialog).getByLabelText("Endpoint name"), {
      target: { value: "First tenant hook" },
    });
    fireEvent.click(
      within(dialog).getByRole("button", { name: "Create webhook" }),
    );

    const banner = await screen.findByTestId("webhook-secret-reveal-banner");
    expect(
      within(banner).getByTestId("webhook-revealed-secret-value"),
    ).toHaveTextContent("whsec_one_time_secret_after_null_items");
    expect(
      screen.queryByRole("dialog", { name: "Create inbound webhook" }),
    ).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(
      await screen.findByTestId(`webhook-card-${created.id}`),
    ).toBeVisible();
    expect(queryClient.getQueryData(webhooksQueryKey(tenantId))).toEqual({
      items: [created],
    });
  });

  it("does not throw when deleting a webhook while cached list has Go items: null", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    const endpoint = makeEndpoint({
      id: "wh_delete_null_cache",
      name: "Transient Hook",
      tenant_id: tenantId,
    });
    const deleteCalls = vi.fn();

    runtime.server.on("GET", "/v0/tenants/{tenantId}/webhooks", () => ({
      items: [endpoint],
    }));
    runtime.server.on(
      "DELETE",
      "/v0/tenants/{tenantId}/webhooks/{hookId}",
      () => {
        deleteCalls();
        return new Response(null, { status: 204 });
      },
    );

    const { queryClient } = renderWebhooks(runtime);
    expect(await screen.findByText("Transient Hook")).toBeVisible();

    fireEvent.click(screen.getByTestId(`webhook-delete-${endpoint.id}`));
    const deleteDialog = await screen.findByRole("dialog", {
      name: "Delete webhook?",
    });

    // Simulate cache holding `{ items: null }` right before DELETE succeeds.
    act(() => {
      queryClient.setQueryData(webhooksQueryKey(tenantId), { items: null });
    });

    fireEvent.click(
      within(deleteDialog).getByRole("button", { name: "Delete webhook" }),
    );

    await waitFor(() => expect(deleteCalls).toHaveBeenCalledTimes(1));
    await waitFor(() =>
      expect(
        screen.queryByRole("dialog", { name: "Delete webhook?" }),
      ).toBeNull(),
    );
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByText("Webhook deleted.")).toBeVisible();
    expect(queryClient.getQueryData(webhooksQueryKey(tenantId))).toEqual({
      items: [],
    });
  });

  it("blocks duplicate rapid double-clicks on create, rotate-secret, and delete and prevents cancel while pending", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    let endpoint = makeEndpoint({
      id: "wh_lock_test",
      name: "Lock Test Hook",
      tenant_id: tenantId,
    });

    const createCalls = vi.fn();
    const rotateCalls = vi.fn();
    const deleteCalls = vi.fn();

    let resolveCreate!: (value: Response) => void;
    let resolveRotate!: (value: unknown) => void;
    let resolveDelete!: (value: Response) => void;

    runtime.server.on("GET", "/v0/tenants/{tenantId}/webhooks", () => ({
      items: [endpoint],
    }));
    runtime.server.on("POST", "/v0/tenants/{tenantId}/webhooks", () => {
      createCalls();
      return new Promise<Response>((resolve) => {
        resolveCreate = resolve;
      });
    });
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/webhooks/{hookId}/rotate-secret",
      () => {
        rotateCalls();
        return new Promise((resolve) => {
          resolveRotate = resolve;
        });
      },
    );
    runtime.server.on(
      "DELETE",
      "/v0/tenants/{tenantId}/webhooks/{hookId}",
      () => {
        deleteCalls();
        return new Promise<Response>((resolve) => {
          resolveDelete = resolve;
        });
      },
    );

    renderWebhooks(runtime);
    expect(await screen.findByText("Lock Test Hook")).toBeVisible();

    // 1. Rapid double-click on Create submit fires strictly 1 POST and blocks close while pending.
    fireEvent.click(screen.getByTestId("webhooks-create-btn"));
    const createDialog = await screen.findByRole("dialog", {
      name: "Create inbound webhook",
    });
    fireEvent.change(within(createDialog).getByLabelText("Endpoint name"), {
      target: { value: "Double Click Hook" },
    });
    const createSubmitBtn = within(createDialog).getByRole("button", {
      name: "Create webhook",
    });
    const createCloseBtn = within(createDialog).getByRole("button", {
      name: "Close",
    });
    const createCancelBtn = within(createDialog).getByRole("button", {
      name: "Cancel",
    });

    act(() => {
      createSubmitBtn.click();
      createSubmitBtn.click();
      createCancelBtn.click();
      createCloseBtn.click();
    });

    await waitFor(() => expect(createCalls).toHaveBeenCalledTimes(1));
    expect(
      screen.getByRole("dialog", { name: "Create inbound webhook" }),
    ).toBeInTheDocument();

    // Dismiss attempts while React pending state is active also stay blocked.
    fireEvent.click(createCloseBtn);
    fireEvent(createDialog, new Event("cancel", { cancelable: true }));
    expect(
      screen.getByRole("dialog", { name: "Create inbound webhook" }),
    ).toBeInTheDocument();

    const createdEndpoint = makeEndpoint({
      id: "wh_created_once",
      ingest_path: "/hooks/v1/wh_created_once",
      name: "Double Click Hook",
      tenant_id: tenantId,
    });
    await act(async () => {
      resolveCreate(
        Response.json(
          {
            endpoint: createdEndpoint,
            secret: "whsec_created_once_secret",
          },
          { status: 201 },
        ),
      );
    });
    await waitFor(() =>
      expect(
        screen.queryByRole("dialog", { name: "Create inbound webhook" }),
      ).toBeNull(),
    );
    expect(createCalls).toHaveBeenCalledTimes(1);

    // 2. Rapid double-click on Rotate Secret ConfirmDialog fires strictly 1 POST and blocks onCancel while pending.
    fireEvent.click(screen.getByTestId(`webhook-rotate-${endpoint.id}`));
    const rotateDialog = await screen.findByRole("dialog", {
      name: "Rotate signing secret?",
    });
    const rotateConfirmBtn = within(rotateDialog).getByRole("button", {
      name: "Rotate secret",
    });
    const rotateCancelBtn = within(rotateDialog).getByRole("button", {
      name: "Cancel",
    });
    const rotateCloseBtn = within(rotateDialog).getByRole("button", {
      name: "Close",
    });

    act(() => {
      rotateConfirmBtn.click();
      rotateConfirmBtn.click();
      rotateCancelBtn.click();
      rotateCloseBtn.click();
    });

    await waitFor(() => expect(rotateCalls).toHaveBeenCalledTimes(1));
    expect(
      screen.getByRole("dialog", { name: "Rotate signing secret?" }),
    ).toBeInTheDocument();

    fireEvent.click(rotateCloseBtn);
    fireEvent(rotateDialog, new Event("cancel", { cancelable: true }));
    expect(
      screen.getByRole("dialog", { name: "Rotate signing secret?" }),
    ).toBeInTheDocument();

    endpoint = { ...endpoint, secret_epoch: endpoint.secret_epoch + 1 };
    await act(async () => {
      resolveRotate({
        endpoint,
        secret: "whsec_rotated_once_secret",
      });
    });
    await waitFor(() =>
      expect(
        screen.queryByRole("dialog", { name: "Rotate signing secret?" }),
      ).toBeNull(),
    );
    expect(rotateCalls).toHaveBeenCalledTimes(1);
    expect(
      await screen.findByTestId("webhook-revealed-secret-value"),
    ).toHaveTextContent("whsec_rotated_once_secret");

    // 3. Rapid double-click on Delete ConfirmDialog fires strictly 1 DELETE and blocks onCancel while pending.
    fireEvent.click(screen.getByTestId(`webhook-delete-${endpoint.id}`));
    const deleteDialog = await screen.findByRole("dialog", {
      name: "Delete webhook?",
    });
    const deleteConfirmBtn = within(deleteDialog).getByRole("button", {
      name: "Delete webhook",
    });
    const deleteCancelBtn = within(deleteDialog).getByRole("button", {
      name: "Cancel",
    });
    const deleteCloseBtn = within(deleteDialog).getByRole("button", {
      name: "Close",
    });

    act(() => {
      deleteConfirmBtn.click();
      deleteConfirmBtn.click();
      deleteCancelBtn.click();
      deleteCloseBtn.click();
    });

    await waitFor(() => expect(deleteCalls).toHaveBeenCalledTimes(1));
    expect(
      screen.getByRole("dialog", { name: "Delete webhook?" }),
    ).toBeInTheDocument();

    fireEvent.click(deleteCloseBtn);
    fireEvent(deleteDialog, new Event("cancel", { cancelable: true }));
    expect(
      screen.getByRole("dialog", { name: "Delete webhook?" }),
    ).toBeInTheDocument();

    await act(async () => {
      resolveDelete(new Response(null, { status: 204 }));
    });
    await waitFor(() =>
      expect(
        screen.queryByRole("dialog", { name: "Delete webhook?" }),
      ).toBeNull(),
    );
    expect(deleteCalls).toHaveBeenCalledTimes(1);
  });

  it("releases the synchronous submit lock in WebhookFormDialog after an in-flight submit settles", async () => {
    const runtime = createTestTeamHubRuntime();
    const queryClient = new QueryClient({
      defaultOptions: {
        mutations: { retry: false },
        queries: { retry: false },
      },
    });
    let resolveFirstSubmit!: () => void;
    const onCreate = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveFirstSubmit = resolve;
        }),
    );
    const onClose = vi.fn();

    render(
      <QueryClientProvider client={queryClient}>
        <WebhookFormDialog
          agents={[]}
          api={runtime.client.api}
          onClose={onClose}
          onCreate={onCreate}
          pending={false}
          rooms={[]}
          tenantId={runtime.seed.tenant.id}
        />
      </QueryClientProvider>,
    );

    const dialog = screen.getByRole("dialog", {
      name: "Create inbound webhook",
    });
    fireEvent.change(within(dialog).getByLabelText("Endpoint name"), {
      target: { value: "Direct Dialog Lock" },
    });
    const submitBtn = within(dialog).getByRole("button", {
      name: "Create webhook",
    });
    const cancelBtn = within(dialog).getByRole("button", { name: "Cancel" });

    // Even with pending=false, synchronous ref lock blocks duplicate submit and cancel.
    act(() => {
      submitBtn.click();
      submitBtn.click();
      cancelBtn.click();
    });

    expect(onCreate).toHaveBeenCalledTimes(1);
    expect(onClose).not.toHaveBeenCalled();

    await act(async () => {
      resolveFirstSubmit();
    });

    // Lock is released in finally so a subsequent submit and cancel work again.
    fireEvent.click(submitBtn);
    expect(onCreate).toHaveBeenCalledTimes(2);
    await act(async () => {
      resolveFirstSubmit();
    });

    fireEvent.click(cancelBtn);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("supports headers.* path rules and filters.contains substring matching, and preserves contains when removing a where rule", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    let endpoint = makeEndpoint({
      filters: {
        contains: "release-prod",
        where: [
          {
            op: "eq",
            path: "headers.x-github-event",
            value: "workflow_run",
          },
        ],
      },
      id: "wh_contains_headers",
      name: "Release Workflow Hook",
      tenant_id: tenantId,
    });
    const endpoints: WebhookEndpoint[] = [endpoint];
    let capturedCreateBody: unknown = null;
    let capturedPatchBody: unknown = null;

    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/webhooks", () => ({
        items: [...endpoints],
      }))
      .on("POST", "/v0/tenants/{tenantId}/webhooks", ({ body }) => {
        capturedCreateBody = body;
        const created = makeEndpoint({
          filters: (body as { filters?: WebhookEndpoint["filters"] }).filters,
          id: "wh_created_contains",
          ingest_path: "/hooks/v1/wh_created_contains",
          name: "Alert Substring Hook",
          tenant_id: tenantId,
        });
        endpoints.unshift(created);
        return {
          endpoint: created,
          secret: "whsec_contains_secret_001",
        };
      })
      .on("PATCH", "/v0/tenants/{tenantId}/webhooks/{hookId}", ({ body }) => {
        capturedPatchBody = body;
        const patch = body as {
          filter_patch?: {
            contains?: string | null;
            pick?: string[] | null;
            subject_from?: string | null;
            where?: WebhookEndpoint["filters"]["where"] | null;
          };
          filters?: WebhookEndpoint["filters"];
        };
        if (patch.filter_patch) {
          const nextFilters: WebhookEndpoint["filters"] = {
            ...(endpoint.filters ?? {}),
          };
          if ("where" in patch.filter_patch) {
            if (patch.filter_patch.where) {
              nextFilters.where = patch.filter_patch.where;
            } else {
              delete nextFilters.where;
            }
          }
          if ("contains" in patch.filter_patch) {
            if (patch.filter_patch.contains) {
              nextFilters.contains = patch.filter_patch.contains;
            } else {
              delete nextFilters.contains;
            }
          }
          endpoint = { ...endpoint, filters: nextFilters };
        } else if (patch.filters) {
          endpoint = { ...endpoint, filters: patch.filters };
        }
        endpoints[endpoints.length - 1] = endpoint;
        return endpoint;
      });

    renderWebhooks(runtime);

    // P2-4: Overview card masks where rule values and hides raw contains text.
    const card = await screen.findByTestId(`webhook-card-${endpoint.id}`);
    expect(
      within(card).getByText(/headers\.x-github-event = •••/),
    ).toBeVisible();
    expect(
      within(card).getByTestId(`webhook-contains-badge-${endpoint.id}`),
    ).toHaveTextContent("Text filter active");
    expect(within(card).queryByText(/workflow_run/)).toBeNull();
    expect(within(card).queryByText(/release-prod/)).toBeNull();

    // P2-5: headers.* rules strictly keep numeric/boolean-looking tokens as strings (including `in`).
    fireEvent.click(screen.getByTestId("webhooks-create-btn"));
    const dialog = await screen.findByRole("dialog", {
      name: "Create inbound webhook",
    });
    fireEvent.change(within(dialog).getByLabelText("Endpoint name"), {
      target: { value: "Alert Substring Hook" },
    });
    fireEvent.click(within(dialog).getByTestId("webhook-add-rule-btn"));
    const ruleRow0 = within(dialog).getByTestId("webhook-rule-row-0");
    fireEvent.change(within(ruleRow0).getByLabelText("JSON path"), {
      target: { value: "headers.x-custom-id" },
    });
    fireEvent.change(within(ruleRow0).getByLabelText("Value"), {
      target: { value: "123" },
    });
    fireEvent.click(within(dialog).getByTestId("webhook-add-rule-btn"));
    const ruleRow1 = within(dialog).getByTestId("webhook-rule-row-1");
    fireEvent.change(within(ruleRow1).getByLabelText("JSON path"), {
      target: { value: "headers.x-flag-set" },
    });
    fireEvent.click(within(ruleRow1).getByLabelText("Operator"));
    fireEvent.click(
      await within(dialog).findByRole("option", { name: "in list" }),
    );
    fireEvent.change(within(ruleRow1).getByLabelText("Value"), {
      target: { value: "123, 456, true" },
    });
    fireEvent.change(
      within(dialog).getByLabelText("Payload text contains (optional)"),
      { target: { value: "critical-alert" } },
    );
    fireEvent.click(
      within(dialog).getByRole("button", { name: "Create webhook" }),
    );

    await screen.findByTestId("webhook-secret-reveal-banner");
    expect(capturedCreateBody).toMatchObject({
      filters: {
        contains: "critical-alert",
        where: [
          {
            op: "eq",
            path: "headers.x-custom-id",
            value: "123",
          },
          {
            op: "in",
            path: "headers.x-flag-set",
            values: ["123", "456", "true"],
          },
        ],
      },
    });

    // P2-6: Removing a where rule sends partial filter_patch { where: null } so contains stays untouched server-side.
    fireEvent.click(
      within(card).getByRole("button", {
        name: "Remove rule headers.x-github-event",
      }),
    );
    const confirmDialog = await screen.findByRole("dialog", {
      name: "Remove filter rule?",
    });
    fireEvent.click(
      within(confirmDialog).getByRole("button", { name: "Remove rule" }),
    );
    await waitFor(() => expect(capturedPatchBody).not.toBeNull());
    expect(capturedPatchBody).toEqual({
      filter_patch: {
        where: null,
      },
    });

    // P2-6: Editing contains in dialog sends only filter_patch { contains: null } (not whole filters).
    capturedPatchBody = null;
    fireEvent.click(within(card).getByRole("button", { name: /^Edit / }));
    const editDialog = await screen.findByRole("dialog", {
      name: "Edit webhook",
    });
    fireEvent.change(
      within(editDialog).getByLabelText("Payload text contains (optional)"),
      { target: { value: "" } },
    );
    fireEvent.click(
      within(editDialog).getByRole("button", { name: "Save changes" }),
    );
    await waitFor(() => expect(capturedPatchBody).not.toBeNull());
    expect(capturedPatchBody).toEqual(
      expect.objectContaining({
        filter_patch: { contains: null },
      }),
    );
    expect("filters" in (capturedPatchBody as Record<string, unknown>)).toBe(
      false,
    );
  });

  it("handles ingest_path: null safely and echoes unknown forward where operators instead of contains (#1403)", () => {
    expect(buildWebhookCallbackUrl(null)).toBe("");
    expect(buildWebhookCallbackUrl(undefined)).toBe("");
    expect(
      formatRedactedWhereRuleSummary({
        op: "regex" as never,
        path: "payload.branch",
        value: "^release/",
      }),
    ).toBe("payload.branch regex •••");
    expect(
      formatRedactedWhereRuleSummary({
        op: "contains",
        path: "payload.title",
        value: "urgent",
      }),
    ).toBe("payload.title contains •••");
  });

  it("renders cleanly when rooms, agents, webhooks, and filters.where contain [null] elements (#1606)", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    const room = runtime.seed.rooms[0]!;
    const endpoint = makeEndpoint({
      id: "wh_nullsafe",
      name: "Null-safe Hook",
      target_room_id: room.id,
      tenant_id: tenantId,
      filters: {
        pick: [null as unknown as string, "action"],
        where: [
          null as unknown as WebhookWhereRule,
          { op: "eq", path: "action", value: "opened" },
        ],
      },
    });

    runtime.server.on("GET", "/v0/tenants/{tenantId}/rooms", () => ({
      items: [null, room] as unknown as never[],
      page: { has_more: false },
    }));
    runtime.server.on("GET", "/v0/tenants/{tenantId}/agents", () => ({
      items: [
        null,
        { actor: { display_name: "Nova", id: "agent_1", kind: "agent" } },
      ] as unknown as never[],
      page: { has_more: false },
    }));
    runtime.server.on("GET", "/v0/tenants/{tenantId}/webhooks", () => ({
      items: [null, endpoint] as unknown as never[],
      page: { has_more: false },
    }));

    renderWebhooks(runtime, { searchQuery: "Null-safe" });

    expect(await screen.findByText("Null-safe Hook")).toBeVisible();
    expect(screen.getByTestId("webhook-card-wh_nullsafe")).toBeVisible();
    expect(screen.getByText("action = •••")).toBeVisible();
  });

  it.each(["en", "zh-CN"] as const)(
    "scopes repeated webhook card and delivery buttons per target and falls back safely when names are blank (%s)",
    async (language) => {
      await setLanguage(language);
      const zh = language === "zh-CN";
      const runtime = createTestTeamHubRuntime();
      const tenantId = runtime.seed.tenant.id;
      const hookA = makeEndpoint({
        id: "wh_alpha",
        name: "GitHub Alpha",
        tenant_id: tenantId,
      });
      const hookB = makeEndpoint({
        id: "wh_beta",
        name: "Linear Beta",
        tenant_id: tenantId,
      });
      const hookBlank = makeEndpoint({
        filters: {
          where: [{ op: "eq", path: "   ", value: "opened" }],
        },
        id: "wh_blank",
        name: "   ",
        tenant_id: tenantId,
      });

      runtime.server.on("GET", "/v0/tenants/{tenantId}/webhooks", () => ({
        items: [hookA, hookB, hookBlank],
      }));
      runtime.server.on(
        "GET",
        "/v0/tenants/{tenantId}/webhooks/{hookId}/deliveries",
        ({ params }) => ({
          items: [
            makeDelivery({
              event_type: "pull_request.opened",
              id: `whd_${params.hookId}_1`,
              subject_key: "pr-101",
              webhook_id: params.hookId,
            }),
            makeDelivery({
              event_type: "pull_request.closed",
              id: `whd_${params.hookId}_2`,
              subject_key: "pr-102",
              webhook_id: params.hookId,
            }),
          ],
        }),
      );

      renderWebhooks(runtime);
      const cardA = await screen.findByTestId("webhook-card-wh_alpha");
      const cardB = screen.getByTestId("webhook-card-wh_beta");
      const cardBlank = screen.getByTestId("webhook-card-wh_blank");

      const visibleCopy = zh ? zhCN.webhooks.copyUrl : "Copy URL";
      const visibleEdit = zh ? zhCN.webhooks.editWebhook : "Edit & rules";
      const visibleDeliveries = zh
        ? zhCN.webhooks.viewDeliveries
        : "Deliveries";
      const visibleRotate = zh ? zhCN.webhooks.rotateSecret : "Rotate secret";
      const visibleDelete = zh ? zhCN.webhooks.deleteWebhook : "Delete";
      const visiblePayload = zh
        ? zhCN.webhooks.deliveryShowPayload
        : "Payload summary";

      const expectedEdit = (name: string) =>
        zh
          ? uxA11yW1ZhCN.uxA11yW1.editWebhookTarget.replace("{name}", name)
          : `Edit ${name}`;
      const expectedDeliveries = (name: string) =>
        zh
          ? uxA11yW1ZhCN.uxA11yW1.viewDeliveriesTarget.replace("{name}", name)
          : `View deliveries for ${name}`;
      const expectedRotate = (name: string) =>
        zh
          ? uxA11yW1ZhCN.uxA11yW1.rotateSecretTarget.replace("{name}", name)
          : `Rotate secret for ${name}`;
      const expectedDelete = (name: string) =>
        zh
          ? uxA11yW1ZhCN.uxA11yW1.deleteWebhookTarget.replace("{name}", name)
          : `Delete ${name}`;

      for (const [card, name] of [
        [cardA, "GitHub Alpha"],
        [cardB, "Linear Beta"],
      ] as const) {
        const editBtn = within(card).getByRole("button", {
          name: expectedEdit(name),
        });
        const deliveriesBtn = within(card).getByRole("button", {
          name: expectedDeliveries(name),
        });
        const rotateBtn = within(card).getByRole("button", {
          name: expectedRotate(name),
        });
        const deleteBtn = within(card).getByRole("button", {
          name: expectedDelete(name),
        });
        expect(editBtn.textContent?.trim()).toBe(visibleEdit);
        expect(deliveriesBtn.textContent?.trim()).toBe(visibleDeliveries);
        expect(rotateBtn.textContent?.trim()).toBe(visibleRotate);
        expect(deleteBtn.textContent?.trim()).toBe(visibleDelete);
      }

      // Open deliveries for hookA and verify repeated Payload summary buttons have unique aria-labels.
      fireEvent.click(
        within(cardA).getByTestId("webhook-deliveries-toggle-wh_alpha"),
      );
      const deliveriesPanel = await within(cardA).findByTestId(
        "webhook-deliveries-wh_alpha",
      );
      const formatActionTarget = (action: string, target: string) =>
        zh
          ? uxA11yW2ZhCN.uxA11yW2.actionOnTarget
              .replace("{action}", action)
              .replace("{target}", target)
          : `${action}: ${target}`;
      const payloadBtn1 = await within(deliveriesPanel).findByRole("button", {
        name: formatActionTarget(
          visiblePayload,
          "pull_request.opened (pr-101)",
        ),
      });
      const payloadBtn2 = within(deliveriesPanel).getByRole("button", {
        name: formatActionTarget(
          visiblePayload,
          "pull_request.closed (pr-102)",
        ),
      });
      expect(payloadBtn1.textContent?.trim()).toBe(visiblePayload);
      expect(payloadBtn2.textContent?.trim()).toBe(visiblePayload);

      // Blank webhook name and blank rule path fall back safely to base labels without dangling whitespace.
      expect(
        within(cardBlank).getByRole("button", { name: visibleCopy }),
      ).toHaveAttribute("aria-label", visibleCopy);
      expect(
        within(cardBlank).getByRole("button", { name: visibleEdit }),
      ).toHaveAttribute("aria-label", visibleEdit);
      expect(
        within(cardBlank).getByRole("button", { name: visibleDeliveries }),
      ).toHaveAttribute("aria-label", visibleDeliveries);
      expect(
        within(cardBlank).getByRole("button", { name: visibleRotate }),
      ).toHaveAttribute("aria-label", visibleRotate);
      expect(
        within(cardBlank).getByRole("button", { name: visibleDelete }),
      ).toHaveAttribute("aria-label", visibleDelete);
      const removeRuleFallback = zh
        ? zhCN.webhooks.removeRuleConfirmAction
        : "Remove rule";
      expect(
        within(cardBlank).getByRole("button", { name: removeRuleFallback }),
      ).toHaveAttribute("aria-label", removeRuleFallback);
      resetLanguageForTest();
    },
  );

  it.each(["en", "zh-CN"] as const)(
    "omits secret epoch and rate-limit badges instead of rendering template placeholders when values are missing, null, or invalid (%s)",
    async (language) => {
      await setLanguage(language);
      try {
        const zh = language === "zh-CN";
        const runtime = createTestTeamHubRuntime();
        const tenantId = runtime.seed.tenant.id;

        const omittedEpochEndpoint = makeEndpoint({
          id: "wh_epoch_omitted",
          name: "Webhook Alpha",
          rate_limit_per_hour: 200,
          tenant_id: tenantId,
        });
        Reflect.deleteProperty(omittedEpochEndpoint, "secret_epoch");

        const nullEpochEndpoint = makeEndpoint({
          id: "wh_epoch_null",
          name: "Webhook Beta",
          rate_limit_per_hour: null as unknown as number,
          secret_epoch: null as unknown as number,
          tenant_id: tenantId,
        });

        const zeroEpochEndpoint = makeEndpoint({
          id: "wh_epoch_zero",
          name: "Webhook Gamma",
          rate_limit_per_hour: 0,
          secret_epoch: 0,
          tenant_id: tenantId,
        });

        const floatAndMissingNameEndpoint = makeEndpoint({
          id: "wh_epoch_float",
          name: undefined as unknown as string,
          rate_limit_per_hour: -5,
          secret_epoch: 1.5,
          tenant_id: tenantId,
        });

        const validEpochEndpoint = makeEndpoint({
          id: "wh_epoch_valid",
          name: "Webhook Valid",
          rate_limit_per_hour: 500,
          secret_epoch: 2,
          tenant_id: tenantId,
        });

        runtime.server.on("GET", "/v0/tenants/{tenantId}/webhooks", () => ({
          items: [
            omittedEpochEndpoint,
            nullEpochEndpoint,
            zeroEpochEndpoint,
            floatAndMissingNameEndpoint,
            validEpochEndpoint,
          ],
        }));

        const { queryClient } = renderWebhooks(runtime);

        const omittedCard = await screen.findByTestId(
          "webhook-card-wh_epoch_omitted",
        );
        const nullCard = screen.getByTestId("webhook-card-wh_epoch_null");
        const zeroCard = screen.getByTestId("webhook-card-wh_epoch_zero");
        const floatCard = screen.getByTestId("webhook-card-wh_epoch_float");
        const validCard = screen.getByTestId("webhook-card-wh_epoch_valid");

        const expectedEpochV2 = zh
          ? zhCN.webhooks.secretEpochBadge.replace("{epoch}", "2")
          : "Secret v2";
        const expectedEpochPrefix = zh
          ? zhCN.webhooks.secretEpochBadge.replace("{epoch}", "")
          : "Secret v";
        const expectedRate200 = zh
          ? zhCN.webhooks.rateLimitSummary.replace("{count}", "200")
          : "200/hr limit";
        const expectedRate500 = zh
          ? zhCN.webhooks.rateLimitSummary.replace("{count}", "500")
          : "500/hr limit";
        const rateLimitSuffix = zh
          ? zhCN.webhooks.rateLimitSummary.split("{count}")[1]!.trim()
          : "/hr limit";

        for (const card of [omittedCard, nullCard, zeroCard, floatCard]) {
          expect(card.textContent).not.toContain("{epoch}");
          expect(card.textContent).not.toContain("{count}");
          expect(card.textContent).not.toContain(expectedEpochPrefix);
          expect(card.textContent).not.toContain("NaN");
          expect(card.textContent).not.toContain("Infinity");
          expect(card.textContent).not.toContain("null");
        }

        // Omitted secret_epoch still renders its valid rate limit cleanly.
        expect(within(omittedCard).getByText(expectedRate200)).toBeVisible();

        // Missing/null/zero/negative rate_limit_per_hour omits the rate-limit badge.
        for (const card of [nullCard, zeroCard, floatCard]) {
          expect(card.textContent).not.toContain(rateLimitSuffix);
        }

        // Confirm dialog falls back to endpoint id instead of literal {name} when name is omitted.
        fireEvent.click(
          within(floatCard).getByTestId("webhook-rotate-wh_epoch_float"),
        );
        const rotateDialog = await screen.findByRole("dialog", {
          name: zh
            ? zhCN.webhooks.rotateConfirmTitle
            : "Rotate signing secret?",
        });
        expect(rotateDialog.textContent).toContain("wh_epoch_float");
        expect(rotateDialog.textContent).not.toContain("{name}");
        fireEvent.click(
          within(rotateDialog).getByRole("button", {
            name: zh ? zhCN.common.cancel : "Cancel",
          }),
        );

        // Valid secret_epoch and rate_limit_per_hour render cleanly.
        expect(within(validCard).getByText(expectedEpochV2)).toBeVisible();
        expect(within(validCard).getByText(expectedRate500)).toBeVisible();
        expect(validCard.textContent).not.toContain("{epoch}");
        expect(validCard.textContent).not.toContain("{count}");

        // Inject real in-memory JS NaN and Infinity directly into query cache
        // (JSON serialization converts both to null).
        const nanEpochEndpoint = makeEndpoint({
          id: "wh_epoch_nan",
          name: "Webhook Delta",
          rate_limit_per_hour: Number.NaN,
          secret_epoch: Number.NaN,
          tenant_id: tenantId,
        });
        const infinityEpochEndpoint = makeEndpoint({
          id: "wh_epoch_inf",
          name: "Webhook Epsilon",
          rate_limit_per_hour: Number.POSITIVE_INFINITY,
          secret_epoch: Number.POSITIVE_INFINITY,
          tenant_id: tenantId,
        });
        act(() => {
          queryClient.setQueryData(webhooksQueryKey(tenantId), {
            items: [
              nanEpochEndpoint,
              infinityEpochEndpoint,
              validEpochEndpoint,
            ],
          });
        });

        const nanCard = await screen.findByTestId("webhook-card-wh_epoch_nan");
        const infCard = screen.getByTestId("webhook-card-wh_epoch_inf");
        for (const card of [nanCard, infCard]) {
          expect(card.textContent).not.toContain("{epoch}");
          expect(card.textContent).not.toContain("{count}");
          expect(card.textContent).not.toContain(expectedEpochPrefix);
          expect(card.textContent).not.toContain(rateLimitSuffix);
          expect(card.textContent).not.toContain("NaN");
          expect(card.textContent).not.toContain("Infinity");
          expect(card.textContent).not.toContain("\u221e");
        }
        expect(
          within(screen.getByTestId("webhook-card-wh_epoch_valid")).getByText(
            expectedEpochV2,
          ),
        ).toBeVisible();
        expect(document.body.textContent).not.toContain("{epoch}");
        expect(document.body.textContent).not.toContain("{count}");
      } finally {
        resetLanguageForTest();
      }
    },
  );

  it.each(["en", "zh-CN"] as const)(
    "fails closed on malformed 200 OK create/rotate/update webhook responses, keeps dialogs open, and never leaks raw JS TypeError (%s)",
    async (language) => {
      await setLanguage(language);
      try {
        const zh = language === "zh-CN";
        const expectedActionFailed = zh
          ? zhCN.webhooks.actionFailed
          : "Webhook request failed. Try again.";
        const runtime = createTestTeamHubRuntime();
        const tenantId = runtime.seed.tenant.id;
        const existing = makeEndpoint({
          id: "wh_chaos_1",
          ingest_path: "/hooks/v1/wh_chaos_1",
          name: "Chaos Hook",
          tenant_id: tenantId,
        });

        runtime.server.on("GET", "/v0/tenants/{tenantId}/webhooks", () => ({
          items: [existing],
        }));

        // 1. POST /webhooks -> 200 OK {} and 200 OK null keep Create dialog open with localized alert.
        let createAttempt = 0;
        runtime.server.on("POST", "/v0/tenants/{tenantId}/webhooks", () => {
          createAttempt += 1;
          return createAttempt === 1
            ? new Response("{}", {
                headers: { "content-type": "application/json" },
                status: 200,
              })
            : new Response("null", {
                headers: { "content-type": "application/json" },
                status: 200,
              });
        });

        // 2. POST /rotate-secret -> 200 OK {} and 200 OK null keep Rotate dialog open with localized alert.
        let rotateAttempt = 0;
        runtime.server.on(
          "POST",
          "/v0/tenants/{tenantId}/webhooks/{hookId}/rotate-secret",
          () => {
            rotateAttempt += 1;
            return rotateAttempt === 1
              ? new Response("{}", {
                  headers: { "content-type": "application/json" },
                  status: 200,
                })
              : new Response("null", {
                  headers: { "content-type": "application/json" },
                  status: 200,
                });
          },
        );

        // 3. PATCH /webhooks/:id -> 200 OK null (for toggle AND Edit save) shows clean alert, never TypeError.
        runtime.server.on(
          "PATCH",
          "/v0/tenants/{tenantId}/webhooks/{hookId}",
          () =>
            new Response("null", {
              headers: { "content-type": "application/json" },
              status: 200,
            }),
        );

        renderWebhooks(runtime);
        const card = await screen.findByTestId("webhook-card-wh_chaos_1");

        // Create flow: 200 {} then 200 null
        fireEvent.click(screen.getByTestId("webhooks-create-btn"));
        const createDialog = await screen.findByRole("dialog", {
          name: zh ? zhCN.webhooks.createDialogTitle : "Create inbound webhook",
        });
        fireEvent.change(
          within(createDialog).getByLabelText(
            zh ? zhCN.webhooks.nameLabel : "Endpoint name",
          ),
          { target: { value: "Bad Create Hook" } },
        );
        const createSubmitBtn = within(createDialog).getByRole("button", {
          name: zh ? zhCN.webhooks.createEndpointSubmit : "Create webhook",
        });
        for (let attempt = 0; attempt < 2; attempt += 1) {
          fireEvent.click(createSubmitBtn);
          const createAlert = await within(createDialog).findByRole("alert");
          expect(createAlert).toHaveTextContent(expectedActionFailed);
          expect(createAlert.textContent).not.toMatch(
            /Cannot read propert|TypeError|ingest_path/i,
          );
          expect(createDialog).toBeVisible();
          expect(
            screen.queryByTestId("webhook-secret-reveal-banner"),
          ).toBeNull();
        }
        fireEvent.click(
          within(createDialog).getByRole("button", {
            name: zh ? zhCN.common.cancel : "Cancel",
          }),
        );

        // Rotate flow: 200 {} then 200 null
        fireEvent.click(within(card).getByTestId("webhook-rotate-wh_chaos_1"));
        const rotateDialog = await screen.findByRole("dialog", {
          name: zh
            ? zhCN.webhooks.rotateConfirmTitle
            : "Rotate signing secret?",
        });
        const rotateConfirmBtn = within(rotateDialog).getByRole("button", {
          name: zh ? zhCN.webhooks.rotateConfirmAction : "Rotate secret",
        });
        for (let attempt = 0; attempt < 2; attempt += 1) {
          fireEvent.click(rotateConfirmBtn);
          const rotateAlert = await within(rotateDialog).findByRole("alert");
          expect(rotateAlert).toHaveTextContent(expectedActionFailed);
          expect(rotateAlert.textContent).not.toMatch(
            /Cannot read propert|TypeError|ingest_path/i,
          );
          expect(rotateDialog).toBeVisible();
          expect(
            screen.queryByTestId("webhook-secret-reveal-banner"),
          ).toBeNull();
        }
        fireEvent.click(
          within(rotateDialog).getByRole("button", {
            name: zh ? zhCN.common.cancel : "Cancel",
          }),
        );

        // PATCH via toggle switch: 200 null -> clean localized alert, zero raw TypeError.
        fireEvent.click(within(card).getByRole("switch"));
        const toggleAlert = await screen.findByRole("alert");
        expect(toggleAlert).toHaveTextContent(expectedActionFailed);
        expect(toggleAlert.textContent).not.toMatch(
          /Cannot read propert|TypeError|reading 'id'/i,
        );

        // PATCH via Edit dialog: 200 null keeps Edit dialog open with localized alert.
        fireEvent.click(
          within(card).getByRole("button", {
            name: zh
              ? uxA11yW1ZhCN.uxA11yW1.editWebhookTarget.replace(
                  "{name}",
                  "Chaos Hook",
                )
              : "Edit Chaos Hook",
          }),
        );
        const editDialog = await screen.findByRole("dialog", {
          name: zh ? zhCN.webhooks.editDialogTitle : "Edit webhook",
        });
        fireEvent.click(
          within(editDialog).getByRole("button", {
            name: zh ? zhCN.webhooks.saveChanges : "Save changes",
          }),
        );
        const editAlert = await within(editDialog).findByRole("alert");
        expect(editAlert).toHaveTextContent(expectedActionFailed);
        expect(editAlert.textContent).not.toMatch(
          /Cannot read propert|TypeError|reading 'id'/i,
        );
        expect(editDialog).toBeVisible();
      } finally {
        resetLanguageForTest();
      }
    },
  );

  it("validates webhook write responses, cache upserts, and error sanitization fail-closed", async () => {
    const validEndpoint = makeEndpoint({
      id: "wh_valid_1",
      ingest_path: "/hooks/v1/wh_valid_1",
    });
    const malformedWritePayloads = [
      "null",
      "{}",
      "[]",
      "<html>bad gateway</html>",
      JSON.stringify({ endpoint: null, secret: "whsec_ok" }),
      JSON.stringify({ endpoint: { id: "wh_valid_1" }, secret: "whsec_ok" }),
      JSON.stringify({ endpoint: validEndpoint, secret: "" }),
      JSON.stringify({ endpoint: validEndpoint }),
      JSON.stringify({
        endpoint: { ...validEndpoint, id: "wh_wrong" },
        secret: "whsec_ok",
      }),
    ];

    for (const raw of malformedWritePayloads) {
      const api = {
        POST: vi.fn().mockResolvedValue({ data: raw }),
        PATCH: vi.fn().mockResolvedValue({ data: raw }),
      };
      await expect(
        rotateWebhookSecret(api as never, "tenant-1", "wh_valid_1"),
      ).rejects.toMatchObject({ code: "WEBHOOK_INVALID_RESPONSE" });
      await expect(
        updateWebhookEndpoint(api as never, "tenant-1", "wh_valid_1", {
          enabled: false,
        }),
      ).rejects.toMatchObject({ code: "WEBHOOK_INVALID_RESPONSE" });
    }

    const createBadApi = {
      POST: vi.fn().mockResolvedValue({
        data: JSON.stringify({ endpoint: validEndpoint, secret: "   " }),
      }),
    };
    await expect(
      createWebhookEndpoint(createBadApi as never, "tenant-1", {
        adapter: "github",
        name: "Test",
      }),
    ).rejects.toMatchObject({ code: "WEBHOOK_INVALID_RESPONSE" });

    // upsertCachedWebhookEndpoint ignores invalid inputs and strips null/corrupt cache entries.
    expect(
      upsertCachedWebhookEndpoint(
        { items: [null, {}, validEndpoint] },
        null as never,
      ),
    ).toEqual({ items: [validEndpoint] });
    expect(
      upsertCachedWebhookEndpoint({ items: null }, { id: "" } as never),
    ).toEqual({ items: [] });

    // formatWebhookError sanitizes raw JS/IPC/path strings while preserving clean messages.
    const t = ((msg: { defaultMessage?: string }) =>
      msg.defaultMessage ?? "fallback") as never;
    expect(
      formatWebhookError(
        new TypeError("Cannot read properties of null (reading 'id')"),
        t,
        "Webhook request failed. Try again.",
      ),
    ).toBe("Webhook request failed. Try again.");
    expect(
      formatWebhookError(
        new Error("EACCES: permission denied, open '/etc/shadow'"),
        t,
        "Webhook request failed. Try again.",
      ),
    ).toBe("Webhook request failed. Try again.");
    expect(
      formatWebhookError(
        new Error("Webhook service offline"),
        t,
        "Webhook request failed. Try again.",
      ),
    ).toBe("Webhook service offline");
  });

  it.each(["en", "zh-CN"] as const)(
    "blocks malformed and cross-origin ingest_path payloads across GET, POST, PATCH, and rotate-secret without crashing or hijacking URLs (%s)",
    async (language) => {
      await setLanguage(language);
      try {
        const zh = language === "zh-CN";
        const expectedActionFailed = zh
          ? zhCN.webhooks.actionFailed
          : "Webhook request failed. Try again.";
        const hostileIngestPaths = [
          "//[bad",
          "\\[bad",
          "//evil.example/steal",
          "/\\evil.example/steal",
          "//host:99999/x",
          "https://evil.example/x",
          "javascript:alert(1)",
          "/v0/webhooks/ingest/\tbad\n",
        ] as const;

        const runtime = createTestTeamHubRuntime();
        const tenantId = runtime.seed.tenant.id;
        const validSlash = makeEndpoint({
          id: "wh_safe_slash",
          ingest_path: "/v0/webhooks/ingest/tok_1",
          name: "Safe Slash Hook",
          tenant_id: tenantId,
        });
        const validRelative = makeEndpoint({
          id: "wh_safe_rel",
          ingest_path: "v0/webhooks/ingest/tok_2",
          name: "Safe Relative Hook",
          tenant_id: tenantId,
        });
        const omittedIngest = makeEndpoint({
          id: "wh_omitted_ingest",
          name: "Omitted Ingest Hook",
          tenant_id: tenantId,
        });
        Reflect.deleteProperty(omittedIngest, "ingest_path");

        const hostileListItems = hostileIngestPaths.map((ingestPath, idx) =>
          makeEndpoint({
            id: `wh_hostile_${idx}`,
            ingest_path: ingestPath,
            name: `Hostile Hook ${idx}`,
            tenant_id: tenantId,
          }),
        );

        runtime.server.on("GET", "/v0/tenants/{tenantId}/webhooks", () => ({
          items: [
            validSlash,
            validRelative,
            omittedIngest,
            ...hostileListItems,
          ],
        }));

        let postIndex = 0;
        runtime.server.on("POST", "/v0/tenants/{tenantId}/webhooks", () => {
          const ingestPath =
            hostileIngestPaths[postIndex % hostileIngestPaths.length]!;
          postIndex += 1;
          return Response.json(
            {
              endpoint: makeEndpoint({
                id: `wh_bad_create_${postIndex}`,
                ingest_path: ingestPath,
                name: "Bad Create Hook",
                tenant_id: tenantId,
              }),
              secret: "whsec_should_not_crash_banner",
            },
            { status: 201 },
          );
        });

        let rotateIndex = 0;
        runtime.server.on(
          "POST",
          "/v0/tenants/{tenantId}/webhooks/{hookId}/rotate-secret",
          ({ params }) => {
            const ingestPath =
              hostileIngestPaths[rotateIndex % hostileIngestPaths.length]!;
            rotateIndex += 1;
            return Response.json({
              endpoint: makeEndpoint({
                id: params.hookId,
                ingest_path: ingestPath,
                name: "Safe Slash Hook",
                tenant_id: tenantId,
              }),
              secret: "whsec_bad_rotated_secret",
            });
          },
        );

        let patchIndex = 0;
        runtime.server.on(
          "PATCH",
          "/v0/tenants/{tenantId}/webhooks/{hookId}",
          ({ params }) => {
            const ingestPath =
              hostileIngestPaths[patchIndex % hostileIngestPaths.length]!;
            patchIndex += 1;
            return Response.json(
              makeEndpoint({
                id: params.hookId,
                ingest_path: ingestPath,
                name: "Safe Slash Hook",
                tenant_id: tenantId,
              }),
            );
          },
        );

        renderWebhooks(runtime);

        // 1. GET renders valid leading-slash, relative, and omitted-path cards while dropping all hostile items.
        const slashCard = await screen.findByTestId(
          "webhook-card-wh_safe_slash",
        );
        const relCard = screen.getByTestId("webhook-card-wh_safe_rel");
        const omittedCard = screen.getByTestId(
          "webhook-card-wh_omitted_ingest",
        );
        expect(slashCard.textContent).toContain("/v0/webhooks/ingest/tok_1");
        expect(relCard.textContent).toContain("/v0/webhooks/ingest/tok_2");
        expect(
          within(omittedCard).getByTestId("webhook-copy-url-wh_omitted_ingest"),
        ).toBeDisabled();

        for (let idx = 0; idx < hostileIngestPaths.length; idx += 1) {
          expect(
            screen.queryByTestId(`webhook-card-wh_hostile_${idx}`),
          ).toBeNull();
        }
        expect(document.body.textContent).not.toContain("evil.example");
        expect(document.body.textContent).not.toContain("javascript:");

        // 2. POST with malformed/cross-origin ingest_path keeps Create dialog open with localized alert, zero crash.
        fireEvent.click(screen.getByTestId("webhooks-create-btn"));
        const createDialog = await screen.findByRole("dialog", {
          name: zh ? zhCN.webhooks.createDialogTitle : "Create inbound webhook",
        });
        fireEvent.change(
          within(createDialog).getByLabelText(
            zh ? zhCN.webhooks.nameLabel : "Endpoint name",
          ),
          { target: { value: "Bad Create Hook" } },
        );
        const createSubmitBtn = within(createDialog).getByRole("button", {
          name: zh ? zhCN.webhooks.createEndpointSubmit : "Create webhook",
        });
        for (let idx = 0; idx < hostileIngestPaths.length; idx += 1) {
          fireEvent.click(createSubmitBtn);
          await waitFor(() => expect(postIndex).toBe(idx + 1));
          const alert = await within(createDialog).findByRole("alert");
          expect(alert).toHaveTextContent(expectedActionFailed);
          expect(alert.textContent).not.toMatch(
            /Invalid URL|TypeError|ingest_path/i,
          );
          await waitFor(() => expect(createSubmitBtn).not.toBeDisabled());
          expect(createDialog).toBeVisible();
          expect(
            screen.queryByTestId("webhook-secret-reveal-banner"),
          ).toBeNull();
        }
        fireEvent.click(
          within(createDialog).getByRole("button", {
            name: zh ? zhCN.common.cancel : "Cancel",
          }),
        );

        // 3. POST /rotate-secret with malformed/cross-origin ingest_path keeps Rotate dialog open with localized alert.
        fireEvent.click(
          within(slashCard).getByTestId("webhook-rotate-wh_safe_slash"),
        );
        const rotateDialog = await screen.findByRole("dialog", {
          name: zh
            ? zhCN.webhooks.rotateConfirmTitle
            : "Rotate signing secret?",
        });
        const rotateConfirmBtn = within(rotateDialog).getByRole("button", {
          name: zh ? zhCN.webhooks.rotateConfirmAction : "Rotate secret",
        });
        for (let idx = 0; idx < hostileIngestPaths.length; idx += 1) {
          fireEvent.click(rotateConfirmBtn);
          await waitFor(() => expect(rotateIndex).toBe(idx + 1));
          const alert = await within(rotateDialog).findByRole("alert");
          expect(alert).toHaveTextContent(expectedActionFailed);
          expect(alert.textContent).not.toMatch(
            /Invalid URL|TypeError|ingest_path/i,
          );
          await waitFor(() => expect(rotateConfirmBtn).not.toBeDisabled());
          expect(rotateDialog).toBeVisible();
          expect(
            screen.queryByTestId("webhook-secret-reveal-banner"),
          ).toBeNull();
        }
        fireEvent.click(
          within(rotateDialog).getByRole("button", {
            name: zh ? zhCN.common.cancel : "Cancel",
          }),
        );

        // 4. PATCH toggle and Edit dialog with malformed/cross-origin ingest_path reject fail-closed.
        fireEvent.click(within(slashCard).getByRole("switch"));
        const toggleAlert = await screen.findByRole("alert");
        expect(toggleAlert).toHaveTextContent(expectedActionFailed);
        expect(toggleAlert.textContent).not.toMatch(
          /Invalid URL|TypeError|ingest_path/i,
        );

        fireEvent.click(
          within(slashCard).getByRole("button", {
            name: zh
              ? uxA11yW1ZhCN.uxA11yW1.editWebhookTarget.replace(
                  "{name}",
                  "Safe Slash Hook",
                )
              : "Edit Safe Slash Hook",
          }),
        );
        const editDialog = await screen.findByRole("dialog", {
          name: zh ? zhCN.webhooks.editDialogTitle : "Edit webhook",
        });
        fireEvent.click(
          within(editDialog).getByRole("button", {
            name: zh ? zhCN.webhooks.saveChanges : "Save changes",
          }),
        );
        const editAlert = await within(editDialog).findByRole("alert");
        expect(editAlert).toHaveTextContent(expectedActionFailed);
        expect(editAlert.textContent).not.toMatch(
          /Invalid URL|TypeError|ingest_path/i,
        );
        expect(editDialog).toBeVisible();
        expect(document.body.textContent).not.toContain("evil.example");
        expect(document.body.textContent).not.toContain("javascript:");
      } finally {
        resetLanguageForTest();
      }
    },
  );
});
