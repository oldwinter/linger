import type { components } from "@linger/wire-contracts/teamhub-public/types";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { TeamHubTransportError } from "@/features/teamhub/teamhub-error";
import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import zhCN from "@/i18n/locales/zh-CN.json";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { WebhookDeliveriesPanel } from "./webhook-deliveries-panel";
import {
  normalizeWebhookDeliveries,
  webhookDeliveriesQueryKey,
} from "./webhook-queries";

type WebhookDelivery = components["schemas"]["WebhookDelivery"];

function renderDeliveriesPanel(
  runtime: ReturnType<typeof createTestTeamHubRuntime>,
  hookId = "wh_1",
) {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false },
    },
  });
  const tenantId = runtime.seed.tenant.id;
  return {
    ...render(
      <QueryClientProvider client={queryClient}>
        <WebhookDeliveriesPanel
          api={runtime.client.api}
          hookId={hookId}
          tenantId={tenantId}
        />
      </QueryClientProvider>,
    ),
    queryClient,
    tenantId,
  };
}

describe("WebhookDeliveriesPanel resilience (#3433)", () => {
  afterEach(() => {
    cleanup();
    resetLanguageForTest();
    vi.restoreAllMocks();
  });

  it("renders empty state safely when GET /deliveries returns items: [null] or 200 OK null", async () => {
    for (const rawPayload of [{ items: [null] }, null, {}]) {
      const runtime = createTestTeamHubRuntime();
      runtime.server.on(
        "GET",
        "/v0/tenants/{tenantId}/webhooks/{hookId}/deliveries",
        () => rawPayload,
      );

      const view = renderDeliveriesPanel(runtime, "wh_null_items");
      const panel = await screen.findByTestId(
        "webhook-deliveries-wh_null_items",
      );
      expect(
        await within(panel).findByText(/No deliveries recorded yet/),
      ).toBeVisible();
      expect(within(panel).queryByRole("alert")).toBeNull();
      view.unmount();
    }
  });

  it("drops null/primitive/missing-id items and guards malformed delivery fields without crashing", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/webhooks/{hookId}/deliveries",
      () => ({
        items: [
          null,
          undefined,
          "not-an-object",
          42,
          {},
          { id: "" },
          { id: "   " },
          {
            id: "del_null_summary",
            payload_summary: null,
            status: "routed_room",
            http_status: 202,
            event_type: "issues.opened",
            received_at: "2026-12-30T10:00:00Z",
          },
          {
            id: "del_malformed_fields",
            payload_summary: "primitive-not-object",
            status: null,
            http_status: "bad-status",
            event_type: null,
            subject_key: { nested: true },
            error_code: { nested: true },
            received_at: null,
          },
          {
            id: "del_valid_summary",
            payload_summary: { action: "opened", number: 7 },
            status: "accepted",
            http_status: 202,
            event_type: "pull_request.opened",
            subject_key: "pr-7",
            received_at: "2026-12-30T10:05:00Z",
          },
        ],
      }),
    );

    const { queryClient, tenantId } = renderDeliveriesPanel(
      runtime,
      "wh_mixed",
    );
    const panel = await screen.findByTestId("webhook-deliveries-wh_mixed");

    expect(await within(panel).findByText("issues.opened")).toBeVisible();
    expect(within(panel).getByText("Generic event")).toBeVisible();
    expect(within(panel).getByText("pull_request.opened")).toBeVisible();
    expect(within(panel).getByText("Subject: pr-7")).toBeVisible();

    // Only del_valid_summary has a non-empty object payload_summary.
    const payloadButtons = within(panel).getAllByRole("button", {
      name: /Payload summary/i,
    });
    expect(payloadButtons).toHaveLength(1);
    fireEvent.click(payloadButtons[0]!);
    expect(within(panel).getByText(/"action": "opened"/)).toBeVisible();

    // Direct cache corruption with [null] and non-object entries also stays safe.
    act(() => {
      queryClient.setQueryData(
        webhookDeliveriesQueryKey(tenantId, "wh_mixed"),
        {
          items: [
            null,
            undefined,
            {
              event_type: "cache.corrupted.recovered",
              id: "del_cache_only",
              payload_summary: null,
              status: "accepted",
            },
          ] as unknown as WebhookDelivery[],
        },
      );
    });
    expect(
      await within(panel).findByText("cache.corrupted.recovered"),
    ).toBeVisible();
  });

  it("normalizes deliveries deterministically in normalizeWebhookDeliveries", () => {
    const result = normalizeWebhookDeliveries([
      null,
      {},
      { id: "  " },
      { id: "del_1", payload_summary: null },
      { id: "del_2", payload_summary: ["not-record"] },
      { id: "del_3", payload_summary: { ok: true } },
    ]);
    expect(result.map((d) => d.id)).toEqual(["del_1", "del_2", "del_3"]);
    expect(result[0]?.payload_summary).toEqual({});
    expect(result[1]?.payload_summary).toEqual({});
    expect(result[2]?.payload_summary).toEqual({ ok: true });
  });

  it.each(["en", "zh-CN"] as const)(
    "sanitizes raw JS TypeErrors and transport errors in deliveries error banner (%s)",
    async (language) => {
      await setLanguage(language);
      const runtime = createTestTeamHubRuntime();
      const api = {
        ...runtime.client.api,
        GET: vi
          .fn()
          .mockRejectedValueOnce(
            new TypeError("Cannot read properties of null (reading 'items')"),
          )
          .mockRejectedValueOnce(
            new TeamHubTransportError(
              "connect ENOENT /synthetic/qa-host/local-service.sock",
            ),
          ),
      };

      const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });
      render(
        <QueryClientProvider client={queryClient}>
          <WebhookDeliveriesPanel
            api={api as never}
            hookId="wh_err"
            tenantId={runtime.seed.tenant.id}
          />
        </QueryClientProvider>,
      );

      const alert = await screen.findByRole("alert");
      expect(alert).toHaveTextContent(
        language === "zh-CN"
          ? zhCN.webhooks.deliveriesError
          : "Could not load recent deliveries.",
      );
      expect(alert.textContent).not.toMatch(/Cannot read properties|TypeError/);

      fireEvent.click(within(alert).getByRole("button"));
      await screen.findByText(
        language === "zh-CN"
          ? zhCN.teamHubErrors.unreachable
          : "Couldn't reach the server. Check your connection and try again.",
      );
      expect(screen.getByRole("alert").textContent).not.toMatch(
        /ENOENT|\.sock|\/synthetic/,
      );
    },
  );
});
