import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, expect, it, vi } from "vitest";

import AutomationsWebhooksTab from "@/features/routines/automations-webhooks-tab";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import uxA11yW1ZhCN from "@/i18n/locales/lingerx/ux-a11y-w1.zh-CN.json";
import zhCN from "@/i18n/locales/zh-CN.json";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { WebhookFormDialog } from "./webhook-form-dialog";
import {
  buildWebhookFilterPatch,
  whereRulesToDrafts,
  type WebhookEndpoint,
  type WebhookWhereRule,
} from "./webhook-queries";

afterEach(() => {
  cleanup();
  resetLanguageForTest();
});

it("names the Connectors destination and distinguishes edit and create switches in Chinese", async () => {
  await setLanguage("zh-CN");
  const runtime = createTestTeamHubRuntime();
  const tenantId = runtime.seed.tenant.id;
  const endpoint: WebhookEndpoint = {
    id: "wh_0123456789abcdef",
    tenant_id: tenantId,
    name: "PR reviews",
    owner_actor_id: "actor-1",
    adapter: "github",
    enabled: false,
    filters: {},
    secret_epoch: 1,
    rate_limit_per_hour: 200,
    created_by_actor_id: "actor-1",
    created_at: "2026-12-04T10:00:00Z",
    updated_at: "2026-12-04T11:00:00Z",
    ingest_path: "/hooks/v1/wh_0123456789abcdef",
  };
  runtime.server.on("GET", "/v0/tenants/{tenantId}/webhooks", () => ({
    items: [endpoint],
  }));
  render(
    <QueryClientProvider client={new QueryClient()}>
      <TeamHubRuntimeProvider runtime={runtime}>
        <MemoryRouter>
          <AutomationsWebhooksTab tenantId={tenantId} />
        </MemoryRouter>
      </TeamHubRuntimeProvider>
    </QueryClientProvider>,
  );

  const link = screen.getByRole("link", {
    name: zhCN.routinesHub.webhooksManageInApps,
  });
  expect(link).toHaveTextContent(zhCN.connectors.title);
  expect(link).toHaveAttribute("href", `/t/${tenantId}/apps?tab=webhooks`);
  const m = zhCN.webhooks;
  fireEvent.click(
    await screen.findByRole("button", {
      name: uxA11yW1ZhCN.uxA11yW1.editWebhookTarget.replace(
        "{name}",
        endpoint.name,
      ),
    }),
  );
  const edit = within(
    await screen.findByRole("dialog", { name: m.editDialogTitle }),
  );
  expect(
    edit.getByRole("switch", { name: m.enabledFieldLabelEdit }),
  ).not.toBeChecked();
  expect(edit.queryByText(m.enabledFieldLabel)).toBeNull();
  fireEvent.click(edit.getByRole("button", { name: zhCN.common.cancel }));

  fireEvent.click(screen.getByRole("button", { name: m.newWebhook }));
  const create = within(
    await screen.findByRole("dialog", { name: m.createDialogTitle }),
  );
  expect(
    create.getByRole("switch", { name: m.enabledFieldLabel }),
  ).toBeChecked();
});

it("renders WebhookFormDialog cleanly when room members, rooms, or agents contain null or malformed entries", async () => {
  const runtime = createTestTeamHubRuntime();
  const tenantId = runtime.seed.tenant.id;
  let membersCalls = 0;

  runtime.server.on("GET", "/v0/rooms/{roomId}/members", () => {
    membersCalls += 1;
    return {
      items: [
        null,
        undefined,
        {},
        { actor: null },
        { actor: { kind: "agent" } },
        { actor: { kind: "human", id: "human-1", display_name: "Alice" } },
        { actor: { kind: "agent", id: "ag-1", display_name: "Ops Bot" } },
        { actor: { kind: "agent", id: "ag-2", handle: "ops-handle" } },
      ],
    };
  });

  render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <WebhookFormDialog
        agents={[null as never, { displayName: "Fallback Agent", id: "ag-fb" }]}
        api={runtime.client.api}
        onClose={vi.fn()}
        onCreate={vi.fn()}
        rooms={[null as never, { id: "room-ops", name: "Ops Room" }]}
        tenantId={tenantId}
      />
    </QueryClientProvider>,
  );

  const dialog = within(
    await screen.findByRole("dialog", { name: "Create inbound webhook" }),
  );
  fireEvent.click(dialog.getByLabelText("Target Room (optional)"));
  fireEvent.click(await screen.findByRole("option", { name: "Ops Room" }));

  await waitFor(() => expect(membersCalls).toBe(1));

  fireEvent.click(dialog.getByLabelText("Target Agent (optional)"));
  expect(await screen.findByRole("option", { name: "Ops Bot" })).toBeVisible();
  expect(screen.getByRole("option", { name: "ops-handle" })).toBeVisible();
  expect(screen.queryByRole("option", { name: "Alice" })).toBeNull();
});

it("edits and saves fetched webhooks whose filters.where or filters.pick contain null entries without throwing", async () => {
  expect(
    whereRulesToDrafts([
      null as unknown as WebhookWhereRule,
      { op: "eq", path: "action", value: "opened" },
    ]),
  ).toEqual([
    {
      id: "rule-0-action",
      op: "eq",
      path: "action",
      valueText: "opened",
    },
  ]);
  expect(
    buildWebhookFilterPatch(
      {
        pick: [null as unknown as string, "action"],
        where: [
          null as unknown as WebhookWhereRule,
          { op: "eq", path: "action", value: "opened" },
        ],
      },
      {
        pick: ["action"],
        where: [{ op: "eq", path: "action", value: "opened" }],
      },
    ),
  ).toBeUndefined();

  const runtime = createTestTeamHubRuntime();
  const tenantId = runtime.seed.tenant.id;
  const endpoint: WebhookEndpoint = {
    id: "wh_null_filters_edit",
    tenant_id: tenantId,
    name: "Null Filter Hook",
    owner_actor_id: "actor-1",
    adapter: "github",
    enabled: true,
    filters: {
      pick: [null as unknown as string, "action"],
      where: [
        null as unknown as WebhookWhereRule,
        { op: "eq", path: "action", value: "opened" },
      ],
    },
    secret_epoch: 1,
    rate_limit_per_hour: 200,
    created_by_actor_id: "actor-1",
    created_at: "2026-12-04T10:00:00Z",
    updated_at: "2026-12-04T11:00:00Z",
    ingest_path: "/hooks/v1/wh_null_filters_edit",
  };

  let capturedPatch: Record<string, unknown> | null = null;
  runtime.server.on("GET", "/v0/tenants/{tenantId}/webhooks", () => ({
    items: [endpoint],
  }));
  runtime.server.on(
    "PATCH",
    "/v0/tenants/{tenantId}/webhooks/{hookId}",
    ({ body }) => {
      capturedPatch = body as Record<string, unknown>;
      return {
        ...endpoint,
        name: "Null Filter Hook Updated",
        filters: {
          pick: ["action"],
          where: [{ op: "eq", path: "action", value: "opened" }],
        },
      };
    },
  );

  render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <TeamHubRuntimeProvider runtime={runtime}>
        <MemoryRouter>
          <AutomationsWebhooksTab tenantId={tenantId} />
        </MemoryRouter>
      </TeamHubRuntimeProvider>
    </QueryClientProvider>,
  );

  expect(await screen.findByText("Null Filter Hook")).toBeVisible();
  fireEvent.click(
    screen.getByRole("button", { name: "Edit Null Filter Hook" }),
  );

  const editDialog = within(
    await screen.findByRole("dialog", { name: "Edit webhook" }),
  );
  expect(editDialog.getByLabelText("JSON path")).toHaveValue("action");
  expect(editDialog.getByDisplayValue("opened")).toBeVisible();
  expect(editDialog.getByLabelText("Endpoint name")).toHaveValue(
    "Null Filter Hook",
  );

  fireEvent.change(editDialog.getByLabelText("Endpoint name"), {
    target: { value: "Null Filter Hook Updated" },
  });
  fireEvent.click(editDialog.getByRole("button", { name: "Save changes" }));

  await waitFor(() => expect(capturedPatch).not.toBeNull());
  expect(capturedPatch).toEqual(
    expect.objectContaining({
      name: "Null Filter Hook Updated",
    }),
  );
});
