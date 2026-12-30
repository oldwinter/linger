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
  normalizeEditableWebhookWhereRules,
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

it("preserves untouched typed scalars and comma-containing in-values when renaming or editing other rules", async () => {
  const runtime = createTestTeamHubRuntime();
  const tenantId = runtime.seed.tenant.id;
  const endpoint: WebhookEndpoint = {
    id: "wh_typed_preserve",
    tenant_id: tenantId,
    name: "Typed Rules Hook",
    owner_actor_id: "actor-1",
    adapter: "github",
    enabled: true,
    filters: {
      pick: [null as unknown as string, "action"],
      where: [
        { op: "in", path: "action", values: ["a,b", "c"] },
        { op: "eq", path: "code", value: "123" },
        { op: "exists", path: "sender" },
      ],
    },
    secret_epoch: 1,
    rate_limit_per_hour: 200,
    created_by_actor_id: "actor-1",
    created_at: "2026-12-04T10:00:00Z",
    updated_at: "2026-12-04T11:00:00Z",
    ingest_path: "/hooks/v1/wh_typed_preserve",
  };

  const patches: Record<string, unknown>[] = [];
  runtime.server.on("GET", "/v0/tenants/{tenantId}/webhooks", () => ({
    items: [endpoint],
  }));
  runtime.server.on(
    "PATCH",
    "/v0/tenants/{tenantId}/webhooks/{hookId}",
    ({ body }) => {
      patches.push(body as Record<string, unknown>);
      return {
        ...endpoint,
        name: String((body as { name?: string }).name ?? endpoint.name),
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

  // 1. Name-only rename must NOT emit filter_patch or mutate "123" / ["a,b", "c"].
  expect(await screen.findByText("Typed Rules Hook")).toBeVisible();
  fireEvent.click(
    screen.getByRole("button", { name: "Edit Typed Rules Hook" }),
  );
  const editDialog1 = within(
    await screen.findByRole("dialog", { name: "Edit webhook" }),
  );
  fireEvent.change(editDialog1.getByLabelText("Endpoint name"), {
    target: { value: "Typed Rules Hook Renamed" },
  });
  fireEvent.click(editDialog1.getByRole("button", { name: "Save changes" }));

  await waitFor(() => expect(patches).toHaveLength(1));
  expect(patches[0]).toEqual(
    expect.objectContaining({ name: "Typed Rules Hook Renamed" }),
  );
  expect("filter_patch" in patches[0]!).toBe(false);

  // 2. Removing the exists rule keeps untouched typed string "123" and comma value "a,b" lossless.
  fireEvent.click(
    await screen.findByRole("button", {
      name: "Edit Typed Rules Hook Renamed",
    }),
  );
  const editDialog2 = within(
    await screen.findByRole("dialog", { name: "Edit webhook" }),
  );
  fireEvent.click(
    editDialog2.getByRole("button", { name: "Remove rule sender" }),
  );
  fireEvent.click(editDialog2.getByRole("button", { name: "Save changes" }));

  await waitFor(() => expect(patches).toHaveLength(2));
  expect(patches[1]?.filter_patch).toEqual({
    where: [
      { op: "in", path: "action", values: ["a,b", "c"] },
      { op: "eq", path: "code", value: "123" },
    ],
  });
});

it("drops missing-operand and unknown-operator rules so Edit rename and quick-remove PATCH stay valid", async () => {
  const runtime = createTestTeamHubRuntime();
  const tenantId = runtime.seed.tenant.id;
  const endpoint: WebhookEndpoint = {
    id: "wh_missing_operands",
    tenant_id: tenantId,
    name: "Broken Operand Hook",
    owner_actor_id: "actor-1",
    adapter: "github",
    enabled: true,
    filters: {
      where: [
        { op: "in", path: "bad" } as unknown as WebhookWhereRule,
        {
          op: "bogus",
          path: "weird",
          value: "x",
        } as unknown as WebhookWhereRule,
        { op: "eq", path: "action", value: "opened" },
        { op: "exists", path: "sender" },
      ],
    },
    secret_epoch: 1,
    rate_limit_per_hour: 200,
    created_by_actor_id: "actor-1",
    created_at: "2026-12-04T10:00:00Z",
    updated_at: "2026-12-04T11:00:00Z",
    ingest_path: "/hooks/v1/wh_missing_operands",
  };

  const patches: Record<string, unknown>[] = [];
  runtime.server.on("GET", "/v0/tenants/{tenantId}/webhooks", () => ({
    items: [endpoint],
  }));
  runtime.server.on(
    "PATCH",
    "/v0/tenants/{tenantId}/webhooks/{hookId}",
    ({ body }) => {
      patches.push(body as Record<string, unknown>);
      return {
        ...endpoint,
        name: String((body as { name?: string }).name ?? endpoint.name),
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

  // 1. Name-only Edit saves cleanly without blocking on the broken "bad" rule.
  expect(await screen.findByText("Broken Operand Hook")).toBeVisible();
  fireEvent.click(
    screen.getByRole("button", { name: "Edit Broken Operand Hook" }),
  );
  const editDialog = within(
    await screen.findByRole("dialog", { name: "Edit webhook" }),
  );
  fireEvent.change(editDialog.getByLabelText("Endpoint name"), {
    target: { value: "Broken Operand Hook Renamed" },
  });
  fireEvent.click(editDialog.getByRole("button", { name: "Save changes" }));

  await waitFor(() => expect(patches).toHaveLength(1));
  expect(patches[0]).toEqual(
    expect.objectContaining({ name: "Broken Operand Hook Renamed" }),
  );

  // 2. Quick-remove of valid "action" chip retains only valid "sender" exists rule.
  fireEvent.click(
    await screen.findByRole("button", { name: "Remove rule action" }),
  );
  const confirmDialog = within(await screen.findByRole("dialog"));
  fireEvent.click(confirmDialog.getByRole("button", { name: "Remove rule" }));

  await waitFor(() => expect(patches).toHaveLength(2));
  expect(patches[1]).toEqual({
    filter_patch: {
      where: [{ op: "exists", path: "sender" }],
    },
  });
});

it("retains valid blank string and blank in-array webhook rules across quick removal and Edit rename", async () => {
  const blankRules: readonly WebhookWhereRule[] = [
    { op: "eq", path: "code", value: "" },
    { op: "eq", path: "code", value: "  " },
    { op: "in", path: "code", values: ["", 1, false] },
  ];

  for (const [idx, blankRule] of blankRules.entries()) {
    expect(whereRulesToDrafts([blankRule])).toHaveLength(1);
    expect(
      buildWebhookFilterPatch({ where: [blankRule] }, { where: [blankRule] }),
    ).toBeUndefined();

    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    const endpoint: WebhookEndpoint = {
      id: `wh_blank_rule_${idx}`,
      tenant_id: tenantId,
      name: `Blank Rule Hook ${idx}`,
      owner_actor_id: "actor-1",
      adapter: "github",
      enabled: true,
      filters: {
        where: [{ op: "eq", path: "action", value: "opened" }, blankRule],
      },
      secret_epoch: 1,
      rate_limit_per_hour: 200,
      created_by_actor_id: "actor-1",
      created_at: "2026-12-04T10:00:00Z",
      updated_at: "2026-12-04T11:00:00Z",
      ingest_path: `/hooks/v1/wh_blank_rule_${idx}`,
    };

    const patches: Record<string, unknown>[] = [];
    runtime.server.on("GET", "/v0/tenants/{tenantId}/webhooks", () => ({
      items: [endpoint],
    }));
    runtime.server.on(
      "PATCH",
      "/v0/tenants/{tenantId}/webhooks/{hookId}",
      ({ body }) => {
        patches.push(body as Record<string, unknown>);
        return {
          ...endpoint,
          name: String((body as { name?: string }).name ?? endpoint.name),
          filters: { where: [blankRule] },
        };
      },
    );

    const view = render(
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

    // 1. Quick-remove only the "action" chip -> PATCH must keep the valid blank rule.
    expect(await screen.findByText(`Blank Rule Hook ${idx}`)).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Remove rule action" }));
    const confirmDialog = within(await screen.findByRole("dialog"));
    fireEvent.click(confirmDialog.getByRole("button", { name: "Remove rule" }));

    await waitFor(() => expect(patches).toHaveLength(1));
    expect(patches[0]).toEqual({
      filter_patch: {
        where: [blankRule],
      },
    });

    // 2. Opening Edit and renaming preserves the blank rule cleanly without dropping it.
    fireEvent.click(
      await screen.findByRole("button", {
        name: `Edit Blank Rule Hook ${idx}`,
      }),
    );
    const editDialog = within(
      await screen.findByRole("dialog", { name: "Edit webhook" }),
    );
    const remainingPaths = editDialog.getAllByLabelText("JSON path");
    expect(remainingPaths).toHaveLength(1);
    expect(remainingPaths[0]).toHaveValue("code");
    fireEvent.change(editDialog.getByLabelText("Endpoint name"), {
      target: { value: `Blank Rule Hook ${idx} Renamed` },
    });
    fireEvent.click(editDialog.getByRole("button", { name: "Save changes" }));

    await waitFor(() => expect(patches).toHaveLength(2));
    expect("filter_patch" in patches[1]!).toBe(false);
    view.unmount();
  }
});

it("preserves typed scalars and comma-containing arrays across path-only edits while reparsing when semantics or value text change", async () => {
  const runtime = createTestTeamHubRuntime();
  const tenantId = runtime.seed.tenant.id;
  const endpoint: WebhookEndpoint = {
    id: "wh_path_only_edit",
    tenant_id: tenantId,
    name: "Path Edit Hook",
    owner_actor_id: "actor-1",
    adapter: "github",
    enabled: true,
    filters: {
      where: [
        {
          op: "in",
          path: "list",
          values: ["a,b", "c", false, true, 0, 1.25, "true"],
        },
        { op: "eq", path: "stringcode", value: "123" },
        { op: "eq", path: "numcode", value: 123 },
      ],
    },
    secret_epoch: 1,
    rate_limit_per_hour: 200,
    created_by_actor_id: "actor-1",
    created_at: "2026-12-04T10:00:00Z",
    updated_at: "2026-12-04T11:00:00Z",
    ingest_path: "/hooks/v1/wh_path_only_edit",
  };

  const patches: Record<string, unknown>[] = [];
  runtime.server.on("GET", "/v0/tenants/{tenantId}/webhooks", () => ({
    items: [endpoint],
  }));
  runtime.server.on(
    "PATCH",
    "/v0/tenants/{tenantId}/webhooks/{hookId}",
    ({ body }) => {
      patches.push(body as Record<string, unknown>);
      return endpoint;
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

  expect(await screen.findByText("Path Edit Hook")).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "Edit Path Edit Hook" }));
  const editDialog = within(
    await screen.findByRole("dialog", { name: "Edit webhook" }),
  );
  const pathInputs =
    editDialog.getAllByLabelText<HTMLInputElement>("JSON path");
  expect(pathInputs).toHaveLength(3);

  // Path-only edits keeping non-header semantics preserve exact operands;
  // moving numeric `numcode` to `headers.x-code` reparses to string `"123"`.
  fireEvent.change(pathInputs[0]!, { target: { value: "items" } });
  fireEvent.change(pathInputs[1]!, { target: { value: "newcode" } });
  fireEvent.change(pathInputs[2]!, { target: { value: "headers.X-Code" } });
  fireEvent.click(editDialog.getByRole("button", { name: "Save changes" }));

  await waitFor(() => expect(patches).toHaveLength(1));
  expect(patches[0]).toEqual(
    expect.objectContaining({
      filter_patch: {
        where: [
          {
            op: "in",
            path: "items",
            values: ["a,b", "c", false, true, 0, 1.25, "true"],
          },
          { op: "eq", path: "newcode", value: "123" },
          { op: "eq", path: "headers.x-code", value: "123" },
        ],
      },
    }),
  );
});

it("drops TeamHub-rejected rules (embedded NUL, >512 runes, >64 in-values, nested header path) across Edit drafts, filter patch, and quick removal", async () => {
  const invalidRules: readonly WebhookWhereRule[] = [
    { op: "eq", path: "bad_nul", value: "a\0b" },
    { op: "eq", path: "bad_long", value: "x".repeat(513) },
    {
      op: "in",
      path: "bad_many",
      values: Array.from({ length: 65 }, (_, i) => i),
    },
    { op: "eq", path: "headers.test.extra", value: "x" },
  ];
  const validAction: WebhookWhereRule = {
    op: "eq",
    path: "action",
    value: "opened",
  };
  const validSender: WebhookWhereRule = { op: "exists", path: "sender" };

  for (const [idx, badRule] of invalidRules.entries()) {
    expect(whereRulesToDrafts([badRule, validAction, validSender])).toEqual([
      {
        id: "rule-0-action",
        op: "eq",
        path: "action",
        valueText: "opened",
      },
      {
        id: "rule-1-sender",
        op: "exists",
        path: "sender",
        valueText: "",
      },
    ]);
    expect(
      buildWebhookFilterPatch(
        { where: [badRule, validAction, validSender] },
        { where: [validSender] },
      ),
    ).toEqual({ where: [validSender] });

    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    const endpoint: WebhookEndpoint = {
      id: `wh_invalid_server_${idx}`,
      tenant_id: tenantId,
      name: `Invalid Server Rule ${idx}`,
      owner_actor_id: "actor-1",
      adapter: "github",
      enabled: true,
      filters: {
        where: [badRule, validAction, validSender],
      },
      secret_epoch: 1,
      rate_limit_per_hour: 200,
      created_by_actor_id: "actor-1",
      created_at: "2026-12-04T10:00:00Z",
      updated_at: "2026-12-04T11:00:00Z",
      ingest_path: `/hooks/v1/wh_invalid_server_${idx}`,
    };

    const patches: Record<string, unknown>[] = [];
    runtime.server.on("GET", "/v0/tenants/{tenantId}/webhooks", () => ({
      items: [endpoint],
    }));
    runtime.server.on(
      "PATCH",
      "/v0/tenants/{tenantId}/webhooks/{hookId}",
      ({ body }) => {
        patches.push(body as Record<string, unknown>);
        return { ...endpoint, filters: { where: [validSender] } };
      },
    );

    const view = render(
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

    expect(await screen.findByText(`Invalid Server Rule ${idx}`)).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Remove rule action" }));
    const confirmDialog = within(await screen.findByRole("dialog"));
    fireEvent.click(confirmDialog.getByRole("button", { name: "Remove rule" }));

    await waitFor(() => expect(patches).toHaveLength(1));
    expect(patches[0]).toEqual({
      filter_patch: {
        where: [validSender],
      },
    });
    view.unmount();
  }
});

it("blocks invalid user-edited or created webhook rules with a validation error instead of silently dropping them or dispatching server-invalid payloads", async () => {
  const invalidEdits: readonly {
    readonly label: string;
    readonly rule: WebhookWhereRule;
    readonly nextValue: string;
  }[] = [
    {
      label: "long scalar",
      rule: { op: "eq", path: "action", value: "opened" },
      nextValue: "x".repeat(513),
    },
    {
      label: "NUL",
      rule: { op: "eq", path: "action", value: "opened" },
      nextValue: "a\0b",
    },
    {
      label: "long emoji",
      rule: { op: "eq", path: "action", value: "opened" },
      nextValue: "\u{1F600}".repeat(513),
    },
    {
      label: "lone surrogate",
      rule: { op: "eq", path: "action", value: "opened" },
      nextValue: "x\uD800",
    },
    {
      label: "65 in values",
      rule: { op: "in", path: "code", values: ["a", "b"] },
      nextValue: Array.from({ length: 65 }, (_, i) => `v${i}`).join(", "),
    },
  ];

  // 1. Sole rule AND two-rule Edit must never emit PATCH or clear rules on invalid user edits.
  for (const [idx, scenario] of invalidEdits.entries()) {
    for (const withSibling of [false, true]) {
      const runtime = createTestTeamHubRuntime();
      const tenantId = runtime.seed.tenant.id;
      const endpoint: WebhookEndpoint = {
        id: `wh_invalid_edit_${idx}_${withSibling ? "pair" : "sole"}`,
        tenant_id: tenantId,
        name: `Edit Guard ${idx}`,
        owner_actor_id: "actor-1",
        adapter: "github",
        enabled: true,
        filters: {
          where: withSibling
            ? [scenario.rule, { op: "exists", path: "sender" }]
            : [scenario.rule],
        },
        secret_epoch: 1,
        rate_limit_per_hour: 200,
        created_by_actor_id: "actor-1",
        created_at: "2026-12-04T10:00:00Z",
        updated_at: "2026-12-04T11:00:00Z",
        ingest_path: `/hooks/v1/wh_invalid_edit_${idx}`,
      };
      const patches: Record<string, unknown>[] = [];
      runtime.server.on("GET", "/v0/tenants/{tenantId}/webhooks", () => ({
        items: [endpoint],
      }));
      runtime.server.on(
        "PATCH",
        "/v0/tenants/{tenantId}/webhooks/{hookId}",
        ({ body }) => {
          patches.push(body as Record<string, unknown>);
          return endpoint;
        },
      );

      const view = render(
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

      expect(await screen.findByText(`Edit Guard ${idx}`)).toBeVisible();
      fireEvent.click(
        screen.getByRole("button", { name: `Edit Edit Guard ${idx}` }),
      );
      const dialog = within(
        await screen.findByRole("dialog", { name: "Edit webhook" }),
      );
      const valueInput = dialog.getByLabelText("Value");
      fireEvent.change(valueInput, { target: { value: scenario.nextValue } });
      fireEvent.click(dialog.getByRole("button", { name: "Save changes" }));

      expect(await dialog.findByRole("alert")).toBeVisible();
      expect(patches).toHaveLength(0);
      expect(valueInput).toBeVisible();
      view.unmount();
    }
  }

  // 2. Invalid Create (513 chars, embedded NUL, lone surrogate) must not dispatch onCreate.
  for (const badValue of ["x".repeat(513), "a\0b", "x\uD800"]) {
    const runtime = createTestTeamHubRuntime();
    const onCreate = vi.fn();
    const view = render(
      <QueryClientProvider
        client={
          new QueryClient({ defaultOptions: { queries: { retry: false } } })
        }
      >
        <WebhookFormDialog
          agents={[]}
          api={runtime.client.api}
          onClose={vi.fn()}
          onCreate={onCreate}
          rooms={[]}
          tenantId={runtime.seed.tenant.id}
        />
      </QueryClientProvider>,
    );
    const dialog = within(
      await screen.findByRole("dialog", { name: "Create inbound webhook" }),
    );
    fireEvent.change(dialog.getByLabelText("Endpoint name"), {
      target: { value: "Invalid Create Hook" },
    });
    fireEvent.click(dialog.getByRole("button", { name: "Add rule" }));
    fireEvent.change(dialog.getByLabelText("JSON path"), {
      target: { value: "code" },
    });
    fireEvent.change(dialog.getByLabelText("Value"), {
      target: { value: badValue },
    });
    fireEvent.click(dialog.getByRole("button", { name: "Create webhook" }));

    expect(await dialog.findByRole("alert")).toBeVisible();
    expect(onCreate).not.toHaveBeenCalled();
    view.unmount();
  }

  // 3. Adding a 33rd where rule must block Save instead of dispatching a server-invalid payload.
  const runtime33 = createTestTeamHubRuntime();
  const tenantId33 = runtime33.seed.tenant.id;
  const thirtyTwoRules: WebhookWhereRule[] = Array.from(
    { length: 32 },
    (_, i) => ({ op: "exists", path: `field_${i}` }),
  );
  const endpoint33: WebhookEndpoint = {
    id: "wh_33_rules",
    tenant_id: tenantId33,
    name: "Max Rules Hook",
    owner_actor_id: "actor-1",
    adapter: "github",
    enabled: true,
    filters: { where: thirtyTwoRules },
    secret_epoch: 1,
    rate_limit_per_hour: 200,
    created_by_actor_id: "actor-1",
    created_at: "2026-12-04T10:00:00Z",
    updated_at: "2026-12-04T11:00:00Z",
    ingest_path: "/hooks/v1/wh_33_rules",
  };
  const onUpdate33 = vi.fn();
  const view33 = render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <WebhookFormDialog
        agents={[]}
        api={runtime33.client.api}
        editing={endpoint33}
        onClose={vi.fn()}
        onUpdate={onUpdate33}
        rooms={[]}
        tenantId={tenantId33}
      />
    </QueryClientProvider>,
  );
  const dialog33 = within(
    await screen.findByRole("dialog", { name: "Edit webhook" }),
  );
  fireEvent.click(dialog33.getByRole("button", { name: "Add rule" }));
  const allPaths = dialog33.getAllByLabelText("JSON path");
  fireEvent.change(allPaths[32]!, { target: { value: "extra_rule" } });
  const allValues = dialog33.getAllByLabelText("Value");
  fireEvent.change(allValues[allValues.length - 1]!, {
    target: { value: "ok" },
  });
  fireEvent.click(dialog33.getByRole("button", { name: "Save changes" }));
  expect(await dialog33.findByRole("alert")).toBeVisible();
  expect(onUpdate33).not.toHaveBeenCalled();
  view33.unmount();
});

it("retains distinct operands across header/body path crossings, preserves tiny decimals, normalizes op aliases, and omits invalid-path chips", async () => {
  // 1. Operator aliases match TeamHub normalizeWhereOp.
  expect(
    normalizeEditableWebhookWhereRules([
      { op: "=", path: "action", value: "opened" },
      { op: "!=", path: "state", value: "closed" },
      { op: " EQ ", path: "code", value: 1 },
      { op: "!exists", path: "sender" },
    ]),
  ).toEqual([
    { op: "eq", path: "action", value: "opened" },
    { op: "neq", path: "state", value: "closed" },
    { op: "eq", path: "code", value: 1 },
    { op: "not_exists", path: "sender" },
  ]);

  // 2. Header <-> body path crossing retains distinct comma/blank operands.
  const crossings: readonly {
    readonly fromRule: WebhookWhereRule;
    readonly nextPath: string;
    readonly expectedValues: readonly (string | number | boolean)[];
  }[] = [
    {
      fromRule: {
        op: "in",
        path: "list",
        values: ["a,b", "c", false, true, 0, 1.25, "true"],
      },
      nextPath: "headers.x-list",
      expectedValues: ["a,b", "c", "false", "true", "0", "1.25", "true"],
    },
    {
      fromRule: {
        op: "in",
        path: "headers.x-list",
        values: ["a,b", "true", "1"],
      },
      nextPath: "list",
      expectedValues: ["a,b", true, 1],
    },
    {
      fromRule: { op: "in", path: "code", values: ["", 1, false] },
      nextPath: "headers.x-code",
      expectedValues: ["", "1", "false"],
    },
  ];
  for (const [idx, crossing] of crossings.entries()) {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    const endpoint: WebhookEndpoint = {
      id: `wh_cross_${idx}`,
      tenant_id: tenantId,
      name: `Cross ${idx}`,
      owner_actor_id: "actor-1",
      adapter: "github",
      enabled: true,
      filters: { where: [crossing.fromRule] },
      secret_epoch: 1,
      rate_limit_per_hour: 200,
      created_by_actor_id: "actor-1",
      created_at: "2026-12-04T10:00:00Z",
      updated_at: "2026-12-04T11:00:00Z",
      ingest_path: `/hooks/v1/wh_cross_${idx}`,
    };
    const onUpdate = vi.fn();
    const view = render(
      <QueryClientProvider
        client={
          new QueryClient({ defaultOptions: { queries: { retry: false } } })
        }
      >
        <WebhookFormDialog
          agents={[]}
          api={runtime.client.api}
          editing={endpoint}
          onClose={vi.fn()}
          onUpdate={onUpdate}
          rooms={[]}
          tenantId={tenantId}
        />
      </QueryClientProvider>,
    );
    const dialog = within(
      await screen.findByRole("dialog", { name: "Edit webhook" }),
    );
    fireEvent.change(dialog.getByLabelText("JSON path"), {
      target: { value: crossing.nextPath },
    });
    fireEvent.click(dialog.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(onUpdate).toHaveBeenCalledTimes(1));
    expect(onUpdate.mock.calls[0]?.[1]).toEqual(
      expect.objectContaining({
        filter_patch: {
          where: [
            {
              op: "in",
              path: crossing.nextPath,
              values: crossing.expectedValues,
            },
          ],
        },
      }),
    );
    view.unmount();
  }

  // 3. Server-valid numeric literals (0.1e-308, 1e-308, 9007199254740993) survive
  // exact wire serialization across BOTH path-only Edit AND sibling quick removal,
  // and malformed non-empty path `invalid..path` renders no removal chip.
  for (const [idx, rawNumericLiteral] of [
    "0.1e-308",
    "1e-308",
    "9007199254740993",
  ].entries()) {
    const runtimeNum = createTestTeamHubRuntime();
    const tenantIdNum = runtimeNum.seed.tenant.id;
    const hookId = `wh_exact_num_${idx}`;
    const rawEndpointJson = `{"items":[{"id":"${hookId}","tenant_id":"${tenantIdNum}","name":"Exact Num ${idx}","owner_actor_id":"actor-1","adapter":"github","enabled":true,"filters":{"where":[{"op":"eq","path":"action","value":"opened"},{"op":"eq","path":"code","value":${rawNumericLiteral}},{"op":"eq","path":"invalid..path","value":"x"}]},"secret_epoch":1,"rate_limit_per_hour":200,"created_by_actor_id":"actor-1","created_at":"2026-12-04T10:00:00Z","updated_at":"2026-12-04T11:00:00Z","ingest_path":"/hooks/v1/${hookId}"}]}`;

    const rawPatchBodies: string[] = [];
    runtimeNum.server.on(
      "GET",
      "/v0/tenants/{tenantId}/webhooks",
      () =>
        new Response(rawEndpointJson, {
          headers: { "content-type": "application/json" },
          status: 200,
        }),
    );
    runtimeNum.server.on(
      "PATCH",
      "/v0/tenants/{tenantId}/webhooks/{hookId}",
      async ({ request }) => {
        const text = await request.clone().text();
        rawPatchBodies.push(text);
        return new Response(
          `{"id":"${hookId}","tenant_id":"${tenantIdNum}","name":"Exact Num ${idx}","owner_actor_id":"actor-1","adapter":"github","enabled":true,"filters":{"where":[{"op":"eq","path":"seq","value":${rawNumericLiteral}}]},"secret_epoch":1,"rate_limit_per_hour":200,"created_by_actor_id":"actor-1","created_at":"2026-12-04T10:00:00Z","updated_at":"2026-12-04T11:00:00Z","ingest_path":"/hooks/v1/${hookId}"}`,
          {
            headers: { "content-type": "application/json" },
            status: 200,
          },
        );
      },
    );

    const view = render(
      <QueryClientProvider
        client={
          new QueryClient({ defaultOptions: { queries: { retry: false } } })
        }
      >
        <TeamHubRuntimeProvider runtime={runtimeNum}>
          <MemoryRouter>
            <AutomationsWebhooksTab tenantId={tenantIdNum} />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    expect(await screen.findByText(`Exact Num ${idx}`)).toBeVisible();
    expect(
      screen.queryByRole("button", { name: "Remove rule invalid..path" }),
    ).toBeNull();

    // A. Path-only Edit (`code` -> `seq`) preserves exact wire literal.
    fireEvent.click(
      screen.getByRole("button", { name: `Edit Exact Num ${idx}` }),
    );
    const editDialog = within(
      await screen.findByRole("dialog", { name: "Edit webhook" }),
    );
    const pathInputs = editDialog.getAllByLabelText("JSON path");
    expect(pathInputs).toHaveLength(2);
    expect(editDialog.getAllByLabelText("Value")[1]).toHaveValue(
      rawNumericLiteral,
    );
    fireEvent.change(pathInputs[1]!, { target: { value: "seq" } });
    fireEvent.click(editDialog.getByRole("button", { name: "Save changes" }));

    await waitFor(() => expect(rawPatchBodies).toHaveLength(1));
    expect(rawPatchBodies[0]).toContain(
      `{"op":"eq","path":"seq","value":${rawNumericLiteral}}`,
    );
    expect(rawPatchBodies[0]).not.toContain("1e-309");
    expect(rawPatchBodies[0]).not.toContain("9007199254740992");

    // B. Quick-removing sibling rule preserves exact wire literal too.
    view.unmount();

    const rawQuickBodies: string[] = [];
    const runtimeQuick = createTestTeamHubRuntime();
    const tenantIdQuick = runtimeQuick.seed.tenant.id;
    const rawQuickJson = rawEndpointJson.replaceAll(tenantIdNum, tenantIdQuick);
    runtimeQuick.server.on(
      "GET",
      "/v0/tenants/{tenantId}/webhooks",
      () =>
        new Response(rawQuickJson, {
          headers: { "content-type": "application/json" },
          status: 200,
        }),
    );
    runtimeQuick.server.on(
      "PATCH",
      "/v0/tenants/{tenantId}/webhooks/{hookId}",
      async ({ request }) => {
        rawQuickBodies.push(await request.clone().text());
        return new Response(
          `{"id":"${hookId}","tenant_id":"${tenantIdQuick}","name":"Exact Num ${idx}","owner_actor_id":"actor-1","adapter":"github","enabled":true,"filters":{"where":[{"op":"eq","path":"code","value":${rawNumericLiteral}}]},"secret_epoch":1,"rate_limit_per_hour":200,"created_by_actor_id":"actor-1","created_at":"2026-12-04T10:00:00Z","updated_at":"2026-12-04T11:00:00Z","ingest_path":"/hooks/v1/${hookId}"}`,
          {
            headers: { "content-type": "application/json" },
            status: 200,
          },
        );
      },
    );

    const viewQuick = render(
      <QueryClientProvider
        client={
          new QueryClient({ defaultOptions: { queries: { retry: false } } })
        }
      >
        <TeamHubRuntimeProvider runtime={runtimeQuick}>
          <MemoryRouter>
            <AutomationsWebhooksTab tenantId={tenantIdQuick} />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    expect(await screen.findByText(`Exact Num ${idx}`)).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Remove rule action" }));
    const confirmDialog = within(await screen.findByRole("dialog"));
    fireEvent.click(confirmDialog.getByRole("button", { name: "Remove rule" }));

    await waitFor(() => expect(rawQuickBodies).toHaveLength(1));
    expect(rawQuickBodies[0]).toBe(
      `{"filter_patch":{"where":[{"op":"eq","path":"code","value":${rawNumericLiteral}}]}}`,
    );
    viewQuick.unmount();
  }
});

it("does not truncate Payload text contains via UTF-16 maxLength so 300 emoji submit intact and 513 runes are blocked with an alert", async () => {
  const runtime = createTestTeamHubRuntime();
  const onCreate = vi.fn();
  const view = render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <WebhookFormDialog
        agents={[]}
        api={runtime.client.api}
        onClose={vi.fn()}
        onCreate={onCreate}
        rooms={[]}
        tenantId={runtime.seed.tenant.id}
      />
    </QueryClientProvider>,
  );

  const dialog = within(
    await screen.findByRole("dialog", { name: "Create inbound webhook" }),
  );
  const containsInput = dialog.getByLabelText<HTMLInputElement>(
    "Payload text contains (optional)",
  );
  expect(containsInput.getAttribute("maxlength")).toBeNull();

  fireEvent.change(dialog.getByLabelText("Endpoint name"), {
    target: { value: "Emoji Contains Hook" },
  });

  // 513 emoji (> 512 runes) -> blocked with alert and zero onCreate calls.
  const tooManyEmoji = "\u{1F600}".repeat(513);
  fireEvent.change(containsInput, { target: { value: tooManyEmoji } });
  fireEvent.click(dialog.getByRole("button", { name: "Create webhook" }));
  expect(await dialog.findByRole("alert")).toBeVisible();
  expect(onCreate).not.toHaveBeenCalled();

  // 513 ASCII chars (> 512 runes) -> blocked with alert and zero onCreate calls.
  fireEvent.change(containsInput, { target: { value: "a".repeat(513) } });
  fireEvent.click(dialog.getByRole("button", { name: "Create webhook" }));
  expect(await dialog.findByRole("alert")).toBeVisible();
  expect(onCreate).not.toHaveBeenCalled();

  // 300 emoji (600 UTF-16 units, 300 runes <= 512) -> submits all 300 emoji intact!
  const validEmoji = "\u{1F600}".repeat(300);
  fireEvent.change(containsInput, { target: { value: validEmoji } });
  fireEvent.click(dialog.getByRole("button", { name: "Create webhook" }));
  await waitFor(() => expect(onCreate).toHaveBeenCalledTimes(1));
  expect(onCreate.mock.calls[0]?.[0]?.filters?.contains).toBe(validEmoji);
  view.unmount();
});
