// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { clearToasts, getToastsSnapshot } from "@/components/ui/toast-store";
import { teamHubIdentityQueryKey } from "@/features/rooms/room-queries";
import { AirgapProvider } from "@/features/airgap/airgap-context";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubActorRef,
  TeamHubRoutine,
  TeamHubScheduledRoutine,
} from "@/features/teamhub/teamhub-types";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import {
  installRoutineComputer,
  submitWhenReady,
} from "./routine-preflight-test-runtime";
import {
  teamHubErrorResponse,
  type TestRouteHandler,
} from "@/test/teamhub-test-server";

import { RemindersPanel } from "./reminders-panel";
import RoutineDialogContent from "./routine-dialog-content";
import { RoutineProvisioningNoticeHost } from "./routine-provisioning-notice";
import {
  clearRoutineProvisioningNotices,
  getRoutineProvisioningNoticesSnapshot,
} from "./routine-provisioning-store";

const ROOM_ID = "room_p2";
const TENANT_ID = "tenant_p2";
const AGENT: TeamHubActorRef = {
  id: "actor_agent_1",
  tenant_id: TENANT_ID,
  kind: "agent",
  display_name: "Ops Assistant",
};

function makeScheduledRoutine(
  overrides: Partial<TeamHubScheduledRoutine> = {},
): TeamHubScheduledRoutine {
  return {
    id: "rt_p2_1",
    room_id: ROOM_ID,
    created_by_actor_id: "actor_human_1",
    mention_actor_id: AGENT.id,
    name: "Base automation",
    instruction: "Check status",
    cadence: { kind: "daily", timezone: "UTC", hour: 9, minute: 0 },
    enabled: true,
    revision: 3,
    created_at: "2026-12-01T00:00:00Z",
    updated_at: "2026-12-01T00:00:00Z",
    ...overrides,
  };
}

function renderDialog(
  options: {
    routine?: TeamHubScheduledRoutine;
    airgap?: boolean;
    onCreate?: TestRouteHandler;
    onUpdate?: TestRouteHandler;
    webhooks?: Array<{ id: string; name: string }>;
    channels?: Array<{
      id: string;
      provider: "telegram" | "wechat";
      display_label?: string;
      enabled: boolean;
    }>;
  } = {},
) {
  const runtime = createTestTeamHubRuntime();
  installRoutineComputer(runtime, AGENT.id);
  runtime.seed.externalSources.connections = [
    { id: "conn_linear_1", provider: "linear", status: "active" },
    {
      id: "conn_slack_1",
      provider: "slack",
      status: "active",
      identity_label: "Acme Slack",
      revision: 1,
      created_at: "2026-12-01T00:00:00Z",
      updated_at: "2026-12-01T00:00:00Z",
    },
    {
      id: "conn_github_1",
      provider: "github",
      status: "active",
      identity_label: "oldwinter",
      revision: 1,
      created_at: "2026-12-01T00:00:00Z",
      updated_at: "2026-12-01T00:00:00Z",
    },
  ] as unknown as typeof runtime.seed.externalSources.connections;

  if (options.airgap) {
    runtime.server.on("GET", "/v0/local/airgap", () => ({
      enabled: true,
      supported: true,
    }));
  }
  if (options.webhooks) {
    runtime.server.on("GET", "/v0/tenants/{tenantId}/webhooks", () => ({
      items: options.webhooks!.map((w) => ({
        id: w.id,
        name: w.name,
        adapter: "generic",
        enabled: true,
        ingest_path: "/ingest/should-never-appear-in-ui",
        created_at: "2026-12-01T00:00:00Z",
        updated_at: "2026-12-01T00:00:00Z",
      })),
    }));
  }
  if (options.channels) {
    runtime.server.on("GET", "/v0/channels", () => ({
      available: true,
      supported_providers: ["telegram", "wechat"],
      bindings: options.channels!.map((c) => ({
        ...c,
        runtime_status: "connected",
        created_at: "2026-12-01T00:00:00Z",
        updated_at: "2026-12-01T00:00:00Z",
      })),
    }));
  }
  if (options.onCreate) {
    runtime.server.on("POST", "/v0/rooms/{roomId}/routines", options.onCreate);
  }
  if (options.onUpdate) {
    runtime.server.on("PATCH", "/v0/routines/{routineId}", options.onUpdate);
  }

  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  queryClient.setQueryData(teamHubIdentityQueryKey, runtime.seed.identity);
  const accountId = runtime.seed.identity.account.id;
  const onSaved = vi.fn().mockResolvedValue(undefined);
  const onClose = vi.fn();

  const renderResult = render(
    <QueryClientProvider client={queryClient}>
      <AirgapProvider
        initialState={{ available: true, enabled: Boolean(options.airgap) }}
      >
        <TeamHubRuntimeProvider runtime={runtime}>
          <RoutineDialogContent
            accountId={accountId}
            client={runtime.client}
            mentionActorId={AGENT.id}
            mentionOptions={[AGENT]}
            onClose={onClose}
            onSaved={onSaved}
            roomId={ROOM_ID}
            routine={options.routine}
            tenantId={TENANT_ID}
          />
          <RoutineProvisioningNoticeHost
            accountId={accountId}
            tenantId={TENANT_ID}
          />
        </TeamHubRuntimeProvider>
      </AirgapProvider>
    </QueryClientProvider>,
  );
  return { accountId, onClose, onSaved, queryClient, renderResult, runtime };
}

describe("RoutineDialog P2 visual editors", () => {
  beforeEach(() => {
    clearToasts();
    clearRoutineProvisioningNotices();
  });
  afterEach(() => {
    clearToasts();
    clearRoutineProvisioningNotices();
  });

  it("creates a multi-rule event_listener with Slack on=mine, GitHub auto-webhook banner, and redacted webhook picker", async () => {
    let createdBody: Record<string, unknown> | undefined;
    const onCreate = vi.fn<TestRouteHandler>(({ body }) => {
      createdBody = body as Record<string, unknown>;
      return {
        ...makeScheduledRoutine(),
        id: "rt_created_evt",
        cadence: (body as TeamHubRoutine).cadence,
        webhook_provisioning: [
          {
            provider: "github",
            target: "oldwinter/linger",
            status: "active",
            hint: "Auto-connected",
          },
        ],
      };
    });

    renderDialog({
      onCreate,
      webhooks: [{ id: "wh_secret_id_never_render", name: "Deploy Hook" }],
    });

    const dialog = screen.getByRole("dialog", { name: "New automation" });
    fireEvent.click(within(dialog).getByRole("tab", { name: "Event wait" }));
    fireEvent.click(
      within(dialog).getByTestId("routine-wait-type-event-listener"),
    );

    const editor = await within(dialog).findByTestId(
      "routine-event-listener-editor",
    );
    expect(editor).toBeVisible();

    // Rule 1 defaults to slack.message -> switch event to reaction & check on=mine.
    const rule0 = within(editor).getByTestId("event-listener-rule-card-0");
    fireEvent.click(within(rule0).getByLabelText("Event 1"));
    fireEvent.click(
      await screen.findByRole("option", { name: "Emoji reaction" }),
    );
    const onMineCheckbox = await within(rule0).findByTestId(
      "event-rule-slack-on-mine-0",
    );
    fireEvent.click(onMineCheckbox);

    // Add Rule 2 -> GitHub workflow_finished: unscoped rule prompts for owner/repo before promising auto-webhook.
    fireEvent.click(within(editor).getByTestId("event-listener-add-rule"));
    const rule1 = await within(editor).findByTestId(
      "event-listener-rule-card-1",
    );
    fireEvent.click(within(rule1).getByLabelText("Event source 2"));
    fireEvent.click(await screen.findByRole("option", { name: /GitHub/ }));

    expect(
      await within(editor).findByTestId("event-listener-github-scope-required"),
    ).toBeVisible();
    expect(
      within(editor).queryByTestId("event-listener-auto-attempt-hint"),
    ).toBeNull();

    // Providing a valid owner/repo scope shows accurate attempt wording (not a guarantee).
    fireEvent.click(within(rule1).getByTestId("event-rule-more-filters-1"));
    fireEvent.change(within(rule1).getByLabelText("Repositories"), {
      target: { value: "oldwinter/linger" },
    });
    expect(
      within(editor).getByTestId("event-listener-auto-attempt-hint"),
    ).toHaveTextContent(/attempt automatic webhook setup/i);

    // Add Rule 3 -> Webhook and pick "Deploy Hook" without rendering raw wh_ or ingest_path.
    fireEvent.click(within(editor).getByTestId("event-listener-add-rule"));
    const rule2 = await within(editor).findByTestId(
      "event-listener-rule-card-2",
    );
    fireEvent.click(within(rule2).getByLabelText("Event source 3"));
    fireEvent.click(await screen.findByRole("option", { name: /Webhook/ }));
    fireEvent.click(await within(rule2).findByLabelText("Webhook source 3"));
    fireEvent.click(await screen.findByRole("option", { name: "Deploy Hook" }));

    expect(dialog.innerHTML).not.toContain("wh_secret_id_never_render");
    expect(dialog.innerHTML).not.toContain("should-never-appear-in-ui");

    // Fill instruction and submit.
    fireEvent.change(within(dialog).getByLabelText("Instruction"), {
      target: { value: "Triage incoming Slack, GitHub, and deploy signals" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "Create" }));

    await waitFor(() => expect(onCreate).toHaveBeenCalledTimes(1));
    expect(createdBody?.cadence).toMatchObject({
      kind: "event_listener",
      event_rules: [
        { source: "slack", event: "reaction", on: "mine" },
        {
          source: "github",
          event: "workflow_finished",
          in: ["oldwinter/linger"],
        },
        {
          source: "webhook",
          event: "call",
          webhook_id: "wh_secret_id_never_render",
        },
      ],
    });
    expect(
      getToastsSnapshot().some((toast) =>
        toast.message.includes("GitHub webhook: Auto-connected"),
      ),
    ).toBe(true);
  });

  it("creates an RRULE automation from presets and validates the 10-minute minimum interval", async () => {
    let createdBody: Record<string, unknown> | undefined;
    const onCreate = vi.fn<TestRouteHandler>(({ body }) => {
      createdBody = body as Record<string, unknown>;
      return makeScheduledRoutine({
        id: "rt_rrule_new",
        cadence: (body as TeamHubScheduledRoutine).cadence,
      });
    });

    renderDialog({ onCreate });

    const dialog = screen.getByRole("dialog", { name: "New automation" });
    fireEvent.click(within(dialog).getByLabelText("When"));
    fireEvent.click(
      await screen.findByRole("option", { name: "Custom repeat (RRULE)" }),
    );

    const rruleEditor = await within(dialog).findByTestId(
      "routine-rrule-editor",
    );
    fireEvent.click(
      within(rruleEditor).getByTestId("rrule-preset-first_monday"),
    );
    expect(
      within(rruleEditor).getByTestId("rrule-human-preview"),
    ).toHaveTextContent(/1st Monday of every month/i);

    // Raw override with < 10 min spacing shows inline error.
    fireEvent.click(within(rruleEditor).getByTestId("rrule-raw-toggle"));
    const rawInput = within(rruleEditor).getByTestId("rrule-raw-input");
    fireEvent.change(rawInput, {
      target: { value: "FREQ=HOURLY;BYMINUTE=0,5" },
    });
    expect(
      within(rruleEditor).getByTestId("rrule-validation-error"),
    ).toHaveTextContent(/10 minutes/i);

    // Restore valid preset & submit.
    fireEvent.click(
      within(rruleEditor).getByTestId("rrule-preset-last_day_of_month"),
    );
    fireEvent.change(within(dialog).getByLabelText("Instruction"), {
      target: { value: "Run month-end financial close checklist" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "Create" }));

    await waitFor(() => expect(onCreate).toHaveBeenCalledTimes(1));
    expect(createdBody?.cadence).toMatchObject({
      kind: "rrule",
      rrule: "FREQ=MONTHLY;BYMONTHDAY=-1;BYHOUR=9;BYMINUTE=0",
    });
  });

  it("supports external_channel quick-pick, linear_issue normalization, and privacy + airgap notices", async () => {
    let createdBody: Record<string, unknown> | undefined;
    const onCreate = vi.fn<TestRouteHandler>(({ body }) => {
      createdBody = body as Record<string, unknown>;
      return makeScheduledRoutine({
        id: "rt_ext_new",
        results_to_mode: "linear_issue",
        results_to_target: "linear:ENG-789",
      });
    });

    renderDialog({
      airgap: true,
      channels: [
        {
          id: "im_tg_ops",
          provider: "telegram",
          display_label: "Ops Bot",
          enabled: true,
        },
      ],
      onCreate,
    });

    const dialog = screen.getByRole("dialog", { name: "New automation" });
    fireEvent.click(within(dialog).getByTestId("routine-advanced-toggle"));

    // Select External channel -> pick bound Telegram channel -> verify privacy + flight-mode notice.
    fireEvent.click(within(dialog).getByLabelText("Send results to"));
    fireEvent.click(
      await screen.findByRole("option", { name: "External channel" }),
    );
    expect(
      await within(dialog).findByTestId("routine-external-delivery-notice"),
    ).toHaveTextContent(/require online authorization/i);
    expect(
      await within(dialog).findByTestId(
        "routine-external-delivery-airgap-notice",
      ),
    ).toHaveTextContent(/flight mode/i);
    const channelPick = await within(dialog).findByRole("button", {
      name: "Telegram · Ops Bot",
    });
    fireEvent.click(channelPick);
    expect(
      within(dialog).getByTestId("routine-external-channel-input"),
    ).toHaveValue("channel:im_tg_ops");

    // Switch to Linear issue and paste URL -> submits canonical linear:ENG-789.
    fireEvent.click(within(dialog).getByLabelText("Send results to"));
    fireEvent.click(
      await screen.findByRole("option", { name: "Linear issue" }),
    );
    fireEvent.change(
      await within(dialog).findByTestId("routine-linear-issue-input"),
      { target: { value: "https://linear.app/acme/issue/eng-789/release" } },
    );

    fireEvent.change(within(dialog).getByLabelText("Instruction"), {
      target: { value: "Post daily release summary to Linear" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "Create" }));

    await waitFor(() => expect(onCreate).toHaveBeenCalledTimes(1));
    expect(createdBody).toMatchObject({
      results_to_mode: "linear_issue",
      results_to_target: "linear:ENG-789",
    });
  });

  it("clears results_to_target with null when switching an existing external routine back to local room", async () => {
    let patchedBody: Record<string, unknown> | undefined;
    const existing = makeScheduledRoutine({
      id: "rt_ext_existing",
      results_to_mode: "external_channel",
      results_to_target: "channel:T_ACME:C_OPS",
      revision: 7,
    });
    const onUpdate = vi.fn<TestRouteHandler>(({ body }) => {
      patchedBody = body as Record<string, unknown>;
      return {
        ...existing,
        results_to_mode: "room",
        results_to_target: undefined,
        revision: 8,
      };
    });

    renderDialog({ routine: existing, onUpdate });

    const dialog = screen.getByRole("dialog", { name: "Edit automation" });
    fireEvent.click(within(dialog).getByTestId("routine-advanced-toggle"));
    fireEvent.click(within(dialog).getByLabelText("Send results to"));
    fireEvent.click(await screen.findByRole("option", { name: "Chat" }));
    fireEvent.click(within(dialog).getByRole("button", { name: "Save" }));

    await waitFor(() => expect(onUpdate).toHaveBeenCalledTimes(1));
    expect(patchedBody).toEqual({
      expected_revision: 7,
      instruction: "Check status",
      mention_actor_id: "actor_agent_1",
      name: "Base automation",
      results_to_mode: "room",
      results_to_target: null,
    });
  });

  it("[P0-1] locks uppercase [REDACTED] event_listener rules so sibling rules cannot overwrite masked filters", async () => {
    let patchedBody: Record<string, unknown> | undefined;
    const redactedListener = makeScheduledRoutine({
      id: "rt_redacted_upper",
      name: "Redacted watcher",
      revision: 4,
      cadence: {
        kind: "event_listener",
        timezone: "UTC",
        event_rules: [
          { source: "slack", event: "message", contains: "[REDACTED]" },
          { source: "github", event: "pr_opened", in: ["oldwinter/linger"] },
        ],
      },
    });
    const onUpdate = vi.fn<TestRouteHandler>(({ body }) => {
      patchedBody = body as Record<string, unknown>;
      return { ...redactedListener, name: "Renamed watcher", revision: 5 };
    });

    renderDialog({ routine: redactedListener, onUpdate });

    const dialog = screen.getByRole("dialog", { name: "Edit automation" });
    expect(
      within(dialog).getByTestId("routine-event-listener-rules-readonly"),
    ).toBeVisible();
    expect(
      within(dialog).queryByTestId("routine-event-listener-editor"),
    ).toBeNull();

    fireEvent.change(within(dialog).getByLabelText("Name (optional)"), {
      target: { value: "Renamed watcher" },
    });
    await submitWhenReady(within(dialog).getByRole("button", { name: "Save" }));

    await waitFor(() => expect(onUpdate).toHaveBeenCalledTimes(1));
    expect(patchedBody).toEqual({
      expected_revision: 4,
      instruction: "Check status",
      mention_actor_id: "actor_agent_1",
      name: "Renamed watcher",
    });
    expect(JSON.stringify(patchedBody)).not.toContain("REDACTED");
  });

  it("[P0-2] isolates state across routine A -> B switches and preserves baseline revision against background refreshes", async () => {
    const routineA = makeScheduledRoutine({
      id: "rt_alpha",
      name: "Alpha automation",
      instruction: "Alpha instructions",
      results_to_mode: "external_channel",
      results_to_target: "channel:C_OLD",
      revision: 3,
    });
    const routineB = makeScheduledRoutine({
      id: "rt_beta",
      name: "Beta automation",
      instruction: "Beta instructions",
      revision: 9,
    });

    let lastPatch: { id: string; body: Record<string, unknown> } | undefined;
    const onUpdate = vi.fn<TestRouteHandler>(({ params, body }) => {
      lastPatch = {
        id: String(params.routineId),
        body: body as Record<string, unknown>,
      };
      return teamHubErrorResponse(
        409,
        "CONFLICT",
        "Routine was updated elsewhere; reload and retry.",
      );
    });

    const { queryClient, renderResult, runtime, onClose, onSaved } =
      renderDialog({
        routine: routineA,
        onUpdate,
        channels: [{ id: "C_OLD", provider: "telegram", enabled: true }],
      });

    const rerenderWith = (nextRoutine: TeamHubScheduledRoutine | undefined) => {
      renderResult.rerender(
        <QueryClientProvider client={queryClient}>
          <AirgapProvider initialState={{ available: true, enabled: false }}>
            <TeamHubRuntimeProvider runtime={runtime}>
              <RoutineDialogContent
                client={runtime.client}
                mentionActorId={AGENT.id}
                mentionOptions={[AGENT]}
                onClose={onClose}
                onSaved={onSaved}
                roomId={ROOM_ID}
                routine={nextRoutine}
                tenantId={TENANT_ID}
              />
            </TeamHubRuntimeProvider>
          </AirgapProvider>
        </QueryClientProvider>,
      );
    };

    // Simulate background routine.changed refresh updating routineA rev 3 -> 4 with new external target.
    rerenderWith({
      ...routineA,
      results_to_target: "channel:C_NEW_EXTERNAL",
      revision: 4,
    });
    expect(screen.getByTestId("routine-external-update-banner")).toBeVisible();

    // User renames routineA and clicks Save -> sends baseline expected_revision=3, does NOT revert results_to_target, and shows conflict error.
    fireEvent.change(screen.getByLabelText("Name (optional)"), {
      target: { value: "Alpha renamed" },
    });
    await submitWhenReady(screen.getByRole("button", { name: "Save" }));

    await waitFor(() => expect(onUpdate).toHaveBeenCalledTimes(1));
    expect(lastPatch).toEqual({
      id: "rt_alpha",
      body: {
        expected_revision: 3,
        instruction: "Alpha instructions",
        mention_actor_id: "actor_agent_1",
        name: "Alpha renamed",
      },
    });
    expect(await screen.findByTestId("routine-save-error")).toHaveTextContent(
      /updated elsewhere/i,
    );

    // Switching directly from routineA to routineB resets every form field cleanly.
    rerenderWith(routineB);
    expect(screen.getByLabelText("Name (optional)")).toHaveValue(
      "Beta automation",
    );
    expect(screen.getByLabelText("Instruction")).toHaveValue(
      "Beta instructions",
    );
    expect(screen.queryByTestId("routine-save-error")).toBeNull();
  });

  it("[P0-4] masks secret-shaped and ingest-path-shaped webhook display names in both cache and picker", async () => {
    const { queryClient } = renderDialog({
      webhooks: [
        { id: "wh_1111111111111111", name: "wh_0123456789abcdef" },
        { id: "wh_2222222222222222", name: "/webhooks/prod-secret-path" },
        { id: "wh_3333333333333333", name: "Deploy Alerts" },
      ],
    });

    const dialog = screen.getByRole("dialog", { name: "New automation" });
    fireEvent.click(within(dialog).getByRole("tab", { name: "Event wait" }));
    fireEvent.click(
      within(dialog).getByTestId("routine-wait-type-event-listener"),
    );
    const editor = await within(dialog).findByTestId(
      "routine-event-listener-editor",
    );
    const rule0 = within(editor).getByTestId("event-listener-rule-card-0");
    fireEvent.click(within(rule0).getByLabelText("Event source 1"));
    fireEvent.click(await screen.findByRole("option", { name: /Webhook/ }));

    fireEvent.click(await within(rule0).findByLabelText("Webhook source 1"));
    expect(
      await screen.findByRole("option", { name: "Hidden-name webhook #1" }),
    ).toBeVisible();
    expect(
      screen.getByRole("option", { name: "Hidden-name webhook #2" }),
    ).toBeVisible();
    expect(screen.getByRole("option", { name: "Deploy Alerts" })).toBeVisible();

    const fullHtml = document.body.innerHTML;
    expect(fullHtml).not.toContain("wh_0123456789abcdef");
    expect(fullHtml).not.toContain("/webhooks/prod-secret-path");

    // TanStack Query cache must also store sanitized names (null), never raw secret names.
    const cachedWebhooks = queryClient.getQueryData([
      "teamhub",
      TENANT_ID,
      "webhooks",
      "routine-trigger-options",
    ]);
    expect(JSON.stringify(cachedWebhooks)).not.toContain("wh_0123456789abcdef");
    expect(JSON.stringify(cachedWebhooks)).not.toContain(
      "/webhooks/prod-secret-path",
    );
  });

  it("[P1-1] buffers cleared RRULE UNTIL input without flipping to Never and blocks Save until valid or explicit Never", async () => {
    const onCreate = vi.fn<TestRouteHandler>(() => makeScheduledRoutine());
    renderDialog({ onCreate });

    const dialog = screen.getByRole("dialog", { name: "New automation" });
    fireEvent.click(within(dialog).getByLabelText("When"));
    fireEvent.click(
      await screen.findByRole("option", { name: "Custom repeat (RRULE)" }),
    );
    const rruleEditor = await within(dialog).findByTestId(
      "routine-rrule-editor",
    );
    fireEvent.click(within(rruleEditor).getByTestId("rrule-end-until"));
    const untilInput = within(rruleEditor).getByTestId("rrule-until-input");
    fireEvent.change(untilInput, { target: { value: "" } });

    // Input remains visible, UNTIL stays pressed, and inline validation blocks Save.
    expect(within(rruleEditor).getByTestId("rrule-until-input")).toBeVisible();
    expect(within(rruleEditor).getByTestId("rrule-end-until")).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    expect(
      within(rruleEditor).getByTestId("rrule-validation-error"),
    ).toHaveTextContent(/valid end date/i);

    fireEvent.change(within(dialog).getByLabelText("Instruction"), {
      target: { value: "Weekly sync" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "Create" }));
    expect(
      await within(dialog).findByTestId("routine-save-error"),
    ).toHaveTextContent(/valid end date/i);
    expect(onCreate).not.toHaveBeenCalled();

    // Switching explicitly to Never clears the error and removes UNTIL.
    fireEvent.click(within(rruleEditor).getByTestId("rrule-end-never"));
    expect(within(rruleEditor).queryByTestId("rrule-until-input")).toBeNull();
    fireEvent.click(within(dialog).getByRole("button", { name: "Create" }));
    await waitFor(() => expect(onCreate).toHaveBeenCalledTimes(1));
  });

  it("[P1-6, P1-8, P1-9] reports all failed/manual provisioning targets, clarifies from=me allowlist, and clears stale text overrides", async () => {
    const onCreate = vi.fn<TestRouteHandler>(({ body }) => ({
      ...makeScheduledRoutine(),
      cadence: (body as TeamHubRoutine).cadence,
      webhook_provisioning: [
        {
          provider: "github",
          target: "oldwinter/ok-repo",
          status: "active",
          hint: "Active",
        },
        {
          provider: "github",
          target: "oldwinter/manual-repo",
          status: "manual_required",
          hint: "Missing repo admin permission",
        },
        {
          provider: "linear",
          target: "eng",
          status: "air_gapped_blocked",
          hint: "Flight mode active",
        },
      ],
    }));

    renderDialog({ onCreate });

    const dialog = screen.getByRole("dialog", { name: "New automation" });
    fireEvent.click(within(dialog).getByRole("tab", { name: "Event wait" }));
    fireEvent.click(
      within(dialog).getByTestId("routine-wait-type-event-listener"),
    );
    const editor = await within(dialog).findByTestId(
      "routine-event-listener-editor",
    );
    const rule0 = within(editor).getByTestId("event-listener-rule-card-0");

    // Enter Slack channel scope, then switch to GitHub -> stale Slack scope & override must clear.
    fireEvent.click(within(rule0).getByTestId("event-rule-more-filters-0"));
    fireEvent.change(within(rule0).getByLabelText("Channels"), {
      target: { value: "#ops" },
    });
    fireEvent.click(within(rule0).getByLabelText("Event source 1"));
    fireEvent.click(await screen.findByRole("option", { name: /GitHub/ }));
    expect(within(rule0).getByLabelText("Repositories")).toHaveValue("");

    // Switch event to pr_opened -> verify accurate allowlist label (P1-8), check from=me, then switch event -> from text override clears.
    fireEvent.click(within(rule0).getByLabelText("Event 1"));
    fireEvent.click(await screen.findByRole("option", { name: "PR opened" }));
    const fromMeCheckbox = await within(rule0).findByTestId(
      "event-rule-github-from-me-0",
    );
    expect(fromMeCheckbox.parentElement).toHaveTextContent(
      /Only my own PRs \(allowlist; excludes others unless also listed in From\)/i,
    );
    fireEvent.change(within(rule0).getByLabelText("From people"), {
      target: { value: "me, alice" },
    });
    fireEvent.click(within(rule0).getByLabelText("Event 1"));
    fireEvent.click(await screen.findByRole("option", { name: "PR merged" }));
    expect(within(rule0).getByLabelText("From people")).toHaveValue("alice");

    // Submit and verify persistent scrollable provisioning notice surfaces BOTH non-success targets (manual_required + air_gapped_blocked).
    fireEvent.change(within(dialog).getByLabelText("Instruction"), {
      target: { value: "Monitor repos" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "Create" }));

    await waitFor(() => expect(onCreate).toHaveBeenCalledTimes(1));
    const notice = await screen.findByTestId("routine-provisioning-notice");
    expect(notice).toBeVisible();
    expect(notice).toHaveTextContent("oldwinter/manual-repo");
    expect(notice).toHaveTextContent("Missing repo admin permission");
    expect(notice).toHaveTextContent("eng");
    expect(notice).toHaveTextContent("Paused in flight mode");
    expect(getRoutineProvisioningNoticesSnapshot()).toHaveLength(1);
    expect(
      getToastsSnapshot().find((toast) => toast.tone === "danger"),
    ).toBeUndefined();
  });

  it("[P1-7] skips live Slack conversation fetches in flight mode and shows non-replay airgap notice", async () => {
    const slackConvsSpy = vi.fn();
    const { runtime } = renderDialog({ airgap: true });
    runtime.server.on(
      "GET",
      "/v0/external-connections/{externalConnectionId}/slack/conversations",
      () => {
        slackConvsSpy();
        return { conversations: [] };
      },
    );

    const dialog = screen.getByRole("dialog", { name: "New automation" });
    fireEvent.click(within(dialog).getByTestId("routine-advanced-toggle"));
    fireEvent.click(within(dialog).getByLabelText("Send results to"));
    fireEvent.click(
      await screen.findByRole("option", { name: "External channel" }),
    );

    const notice = await within(dialog).findByTestId(
      "routine-external-delivery-airgap-notice",
    );
    expect(notice).toHaveTextContent(/will not be replayed automatically/i);
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(slackConvsSpy).not.toHaveBeenCalled();
  });

  it("[P1-7] aborts in-flight Slack conversations request when leaving external_channel mode", async () => {
    let capturedSignal: AbortSignal | undefined;
    const { runtime } = renderDialog({ airgap: false });
    runtime.client.listSlackConversations = vi.fn(
      (_id, _page, opts) =>
        new Promise<{ conversations: [] }>((_resolve, reject) => {
          capturedSignal = opts?.signal;
          opts?.signal?.addEventListener("abort", () => {
            reject(new DOMException("Aborted", "AbortError"));
          });
        }),
    );

    const dialog = screen.getByRole("dialog", { name: "New automation" });
    fireEvent.click(within(dialog).getByTestId("routine-advanced-toggle"));
    fireEvent.click(within(dialog).getByLabelText("Send results to"));
    fireEvent.click(
      await screen.findByRole("option", { name: "External channel" }),
    );

    await waitFor(() => expect(capturedSignal).toBeDefined());
    expect(capturedSignal?.aborted).toBe(false);

    // Switch back to local Chat -> in-flight Slack request MUST be aborted.
    fireEvent.click(within(dialog).getByLabelText("Send results to"));
    fireEvent.click(await screen.findByRole("option", { name: "Chat" }));
    await waitFor(() => expect(capturedSignal?.aborted).toBe(true));
  });

  it("[P1-2] visually edits FREQ=DAILY;COUNT=3 without fabricating BYHOUR=9;BYMINUTE=0", async () => {
    let patchedBody: Record<string, unknown> | undefined;
    const existing = makeScheduledRoutine({
      id: "rt_rrule_notime",
      name: "Omitted time rule",
      revision: 2,
      cadence: {
        kind: "rrule",
        timezone: "UTC",
        rrule: "FREQ=DAILY;COUNT=3",
      },
    });
    const onUpdate = vi.fn<TestRouteHandler>(({ body }) => {
      patchedBody = body as Record<string, unknown>;
      return { ...existing, revision: 3 };
    });

    renderDialog({ routine: existing, onUpdate });

    const dialog = screen.getByRole("dialog", { name: "Edit automation" });
    const rruleEditor = within(dialog).getByTestId("routine-rrule-editor");
    expect(
      within(rruleEditor).getByTestId("rrule-default-time-row"),
    ).toBeVisible();

    fireEvent.change(within(rruleEditor).getByLabelText("Run count"), {
      target: { value: "5" },
    });
    await submitWhenReady(within(dialog).getByRole("button", { name: "Save" }));

    await waitFor(() => expect(onUpdate).toHaveBeenCalledTimes(1));
    expect(patchedBody).toEqual({
      expected_revision: 2,
      instruction: "Check status",
      mention_actor_id: "actor_agent_1",
      name: "Omitted time rule",
      cadence: {
        kind: "rrule",
        timezone: "UTC",
        rrule: "FREQ=DAILY;COUNT=5",
      },
    });
  });

  it("[P2-4] falls back to localized badge text in RemindersPanel when sanitized external target is empty", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", "/v0/rooms/{roomId}/routines", () => ({
      items: [
        makeScheduledRoutine({
          id: "rt_blank_target",
          name: "External secret target",
          cadence: {
            kind: "rrule",
            timezone: "UTC",
            rrule: "FREQ=WEEKLY;BYDAY=MO;BYHOUR=9;BYMINUTE=0",
          },
          results_to_mode: "external_channel",
          results_to_target: "wh_0123456789abcdef",
        }),
      ],
      page: { has_more: false },
    }));
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    render(
      <QueryClientProvider client={queryClient}>
        <AirgapProvider initialState={{ available: true, enabled: false }}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <RemindersPanel
              mentionOptions={[AGENT]}
              roomId={ROOM_ID}
              tenantId={TENANT_ID}
            />
          </TeamHubRuntimeProvider>
        </AirgapProvider>
      </QueryClientProvider>,
    );

    expect(await screen.findByText("External secret target")).toBeVisible();
    expect(screen.getByText("External channel")).toBeVisible();
    expect(document.body.innerHTML).not.toContain("wh_0123456789abcdef");
  });

  it("[F01] locks two-rule listener when rule A contains [redacted-path] (mixed case/embedded) and omits cadence on rename", async () => {
    let patchedBody: Record<string, unknown> | undefined;
    const maskedPathRoutine = makeScheduledRoutine({
      id: "rt_masked_path",
      name: "Build log watcher",
      revision: 6,
      cadence: {
        kind: "event_listener",
        timezone: "UTC",
        event_rules: [
          {
            source: "slack",
            event: "message",
            contains: "failed reading [Redacted-Path]/build.log",
          },
          {
            source: "github",
            event: "pr_opened",
            in: ["oldwinter/linger"],
          },
        ],
      },
    });
    const onUpdate = vi.fn<TestRouteHandler>(({ body }) => {
      patchedBody = body as Record<string, unknown>;
      return {
        ...maskedPathRoutine,
        name: "Build log watcher v2",
        revision: 7,
      };
    });

    renderDialog({ routine: maskedPathRoutine, onUpdate });

    const dialog = screen.getByRole("dialog", { name: "Edit automation" });
    expect(
      within(dialog).getByTestId("routine-event-listener-rules-readonly"),
    ).toBeVisible();
    expect(
      within(dialog).queryByTestId("event-listener-rule-card-1"),
    ).toBeNull();

    // Name-only rename must succeed while omitting `cadence`.
    fireEvent.change(within(dialog).getByLabelText("Name (optional)"), {
      target: { value: "Build log watcher v2" },
    });
    await submitWhenReady(within(dialog).getByRole("button", { name: "Save" }));

    await waitFor(() => expect(onUpdate).toHaveBeenCalledTimes(1));
    expect(patchedBody).toEqual({
      expected_revision: 6,
      instruction: "Check status",
      mention_actor_id: "actor_agent_1",
      name: "Build log watcher v2",
    });
    expect(patchedBody).not.toHaveProperty("cadence");
  });

  it("[F03/R3-02] masks Bearer-hyphen, Slack app-token, TeamHub token, underscore-delimited GitHub/AWS tokens, raw ID, and ingest path webhook names in both cache and picker UI", async () => {
    const { queryClient } = renderDialog({
      webhooks: [
        { id: "wh_1", name: "Bearer-prod-secret-999" },
        { id: "wh_2", name: "xapp-1-a0123456789-0123456789abcdef" },
        { id: "wh_3", name: "th_pat_abcdef1234567890" },
        { id: "wh_4", name: "wh_0123456789abcdef" },
        { id: "wh_5", name: "/webhooks/secret-ingest" },
        { id: "wh_6", name: "deploy_ghp_1234567890abcdef" },
        { id: "wh_7", name: "prod_AKIAIOSFODNN7EXAMPLE" },
        { id: "wh_8", name: "prod_ASIAIOSFODNN7EXAMPLE" },
        { id: "wh_9", name: "Basic Alerts" },
        { id: "wh_10", name: "Release Alerts" },
      ],
    });

    const dialog = screen.getByRole("dialog", { name: "New automation" });
    fireEvent.click(within(dialog).getByRole("tab", { name: "Event wait" }));
    fireEvent.click(
      within(dialog).getByTestId("routine-wait-type-event-listener"),
    );
    const editor = await within(dialog).findByTestId(
      "routine-event-listener-editor",
    );
    const rule0 = within(editor).getByTestId("event-listener-rule-card-0");
    fireEvent.click(within(rule0).getByLabelText("Event source 1"));
    fireEvent.click(await screen.findByRole("option", { name: /Webhook/ }));

    fireEvent.click(await within(rule0).findByLabelText("Webhook source 1"));
    for (let i = 1; i <= 8; i += 1) {
      expect(
        await screen.findByRole("option", {
          name: `Hidden-name webhook #${i}`,
        }),
      ).toBeVisible();
    }
    expect(screen.getByRole("option", { name: "Basic Alerts" })).toBeVisible();
    expect(
      screen.getByRole("option", { name: "Release Alerts" }),
    ).toBeVisible();

    const fullHtml = document.body.innerHTML;
    const cached = JSON.stringify(
      queryClient.getQueryData([
        "teamhub",
        TENANT_ID,
        "webhooks",
        "routine-trigger-options",
      ]),
    );
    for (const secret of [
      "Bearer-prod-secret-999",
      "xapp-1-a0123456789-0123456789abcdef",
      "th_pat_abcdef1234567890",
      "wh_0123456789abcdef",
      "/webhooks/secret-ingest",
      "deploy_ghp_1234567890abcdef",
      "prod_AKIAIOSFODNN7EXAMPLE",
      "prod_ASIAIOSFODNN7EXAMPLE",
    ]) {
      expect(fullHtml).not.toContain(secret);
      expect(cached).not.toContain(secret);
    }
  });

  it("[F07] retains 4 mixed non-success provisioning outcomes with long hints in a scrollable persistent view across refreshes until dismissed", async () => {
    const longHint1 =
      "Repository oldwinter/alpha requires admin:repo_hook OAuth scope; grant permission in Apps or add a manual GitHub webhook targeting your team inbox.";
    const longHint2 =
      "Linear team OPS provisioning was blocked while pure-local flight mode is active; reconnect and save again or create the webhook manually.";
    const longHint3 =
      "Repository oldwinter/gamma returned 403 Forbidden because your account lacks repository admin rights for webhook management.";
    const longHint4 =
      "Repository oldwinter/delta failed upstream registration after rate-limit backoff; retry saving or register the webhook manually.";

    const onCreate = vi.fn<TestRouteHandler>(({ body }) => ({
      ...makeScheduledRoutine({
        id: "rt_f07_multi",
        name: "Multi-target sync",
      }),
      cadence: (body as TeamHubRoutine).cadence,
      webhook_provisioning: [
        {
          provider: "github",
          target: "oldwinter/ok-repo",
          status: "active",
          hint: "Auto-connected",
        },
        {
          provider: "github",
          target: "oldwinter/alpha",
          status: "manual_required",
          hint: longHint1,
        },
        {
          provider: "linear",
          target: "OPS",
          status: "air_gapped_blocked",
          hint: longHint2,
        },
        {
          provider: "github",
          target: "oldwinter/gamma",
          status: "forbidden",
          hint: longHint3,
        },
        {
          provider: "github",
          target: "oldwinter/delta",
          status: "failed",
          hint: longHint4,
        },
      ],
    }));

    const { accountId, queryClient, renderResult, runtime } = renderDialog({
      onCreate,
    });

    const dialog = screen.getByRole("dialog", { name: "New automation" });
    fireEvent.click(within(dialog).getByRole("tab", { name: "Event wait" }));
    fireEvent.click(
      within(dialog).getByTestId("routine-wait-type-event-listener"),
    );
    fireEvent.change(within(dialog).getByLabelText("Instruction"), {
      target: { value: "Watch 4 targets" },
    });
    await submitWhenReady(
      within(dialog).getByRole("button", { name: "Create" }),
    );

    await waitFor(() => expect(onCreate).toHaveBeenCalledTimes(1));

    // Simulate list refresh (routine queries refreshed WITHOUT webhook_provisioning) + dialog closing.
    queryClient.setQueryData(
      ["teamhub", TENANT_ID, "rooms", ROOM_ID, "routines"],
      {
        items: [
          makeScheduledRoutine({
            id: "rt_f07_multi",
            name: "Multi-target sync",
          }),
        ],
      },
    );
    renderResult.rerender(
      <QueryClientProvider client={queryClient}>
        <AirgapProvider initialState={{ available: true, enabled: false }}>
          <TeamHubRuntimeProvider runtime={runtime}>
            {null}
            <RoutineProvisioningNoticeHost
              accountId={accountId}
              tenantId={TENANT_ID}
            />
          </TeamHubRuntimeProvider>
        </AirgapProvider>
      </QueryClientProvider>,
    );

    const list = await screen.findByTestId("routine-provisioning-notice-list");
    expect(list.className).toContain("overflow-y-auto");
    const items = [0, 1, 2, 3].map((i) =>
      within(list).getByTestId(`routine-provisioning-notice-item-${i}`),
    );
    expect(items[0]).toHaveTextContent("oldwinter/alpha");
    expect(items[0]).toHaveTextContent(longHint1);
    expect(items[1]).toHaveTextContent("OPS");
    expect(items[1]).toHaveTextContent(longHint2);
    expect(items[2]).toHaveTextContent("oldwinter/gamma");
    expect(items[2]).toHaveTextContent("Permission denied");
    expect(items[2]).toHaveTextContent(longHint3);
    expect(items[3]).toHaveTextContent("oldwinter/delta");
    expect(items[3]).toHaveTextContent("Setup failed");
    expect(items[3]).toHaveTextContent(longHint4);
    expect(list).not.toHaveTextContent("oldwinter/ok-repo");

    // Stays open until user explicitly clicks Dismiss.
    fireEvent.click(screen.getByTestId("routine-provisioning-notice-dismiss"));
    expect(screen.queryByTestId("routine-provisioning-notice")).toBeNull();
  });

  it("[F08] accurately describes provisioning on scoped rename, denied hook grant, and flight mode without promising auto-replay", async () => {
    // 1. Editing an existing scoped GitHub listener (rename-only) must NOT promise auto-setup on save.
    const scopedExisting = makeScheduledRoutine({
      id: "rt_scoped_rename",
      name: "Scoped watcher",
      revision: 4,
      cadence: {
        kind: "event_listener",
        timezone: "UTC",
        event_rules: [
          { source: "github", event: "pr_opened", in: ["oldwinter/linger"] },
        ],
      },
    });
    const firstRender = renderDialog({ routine: scopedExisting });
    const editDialog = screen.getByRole("dialog", { name: "Edit automation" });
    expect(
      await within(editDialog).findByTestId("event-listener-rename-noop-hint"),
    ).toHaveTextContent(/renaming alone does not reconfigure webhooks/i);
    firstRender.renderResult.unmount();

    // 2. Flight mode must state blocked offline without auto-activation after reconnecting, with manual/retry guidance.
    const airgapRender = renderDialog({ airgap: true });
    const airgapDialog = screen.getByRole("dialog", { name: "New automation" });
    fireEvent.click(
      within(airgapDialog).getByRole("tab", { name: "Event wait" }),
    );
    fireEvent.click(
      within(airgapDialog).getByTestId("routine-wait-type-event-listener"),
    );
    const airgapEditor = await within(airgapDialog).findByTestId(
      "routine-event-listener-editor",
    );
    const rule0 = within(airgapEditor).getByTestId(
      "event-listener-rule-card-0",
    );
    fireEvent.click(within(rule0).getByLabelText("Event source 1"));
    fireEvent.click(await screen.findByRole("option", { name: /GitHub/ }));
    const airgapHint = await within(airgapEditor).findByTestId(
      "event-listener-airgap-provision-hint",
    );
    expect(airgapHint).toHaveTextContent(
      /will not activate automatically after reconnecting/i,
    );
    expect(airgapHint).toHaveTextContent(
      /save a change to applicable event listener rules to retry automatic setup, or configure a webhook manually in Connectors \u2192 Inbound Webhooks/i,
    );
    expect(airgapHint).not.toHaveTextContent(/\bin settings\b/i);
    expect(airgapHint).not.toHaveTextContent(/save again once online/i);
    airgapRender.renderResult.unmount();

    // 2b. Verify PATCH semantics match R3-06 guidance: rename-only omits cadence,
    //     while an event-rule change submits cadence so TeamHub re-attempts provisioning.
    const patchBodies: Record<string, unknown>[] = [];
    const onPatch = vi.fn<TestRouteHandler>(({ body }) => {
      patchBodies.push(body as Record<string, unknown>);
      return {
        ...scopedExisting,
        ...(body as Partial<TeamHubRoutine>),
        revision: scopedExisting.revision + patchBodies.length,
      };
    });
    const renameRender = renderDialog({
      routine: scopedExisting,
      onUpdate: onPatch,
    });
    const renameDialog = screen.getByRole("dialog", {
      name: "Edit automation",
    });
    fireEvent.change(within(renameDialog).getByLabelText("Name (optional)"), {
      target: { value: "Scoped watcher renamed" },
    });
    await submitWhenReady(
      within(renameDialog).getByRole("button", { name: "Save" }),
    );
    await waitFor(() => expect(onPatch).toHaveBeenCalledTimes(1));
    expect(patchBodies[0]).not.toHaveProperty("cadence");
    renameRender.renderResult.unmount();

    const ruleChangeRender = renderDialog({
      routine: scopedExisting,
      onUpdate: onPatch,
    });
    const ruleDialog = screen.getByRole("dialog", { name: "Edit automation" });
    const editRule0 = within(ruleDialog).getByTestId(
      "event-listener-rule-card-0",
    );
    fireEvent.click(within(editRule0).getByTestId("event-rule-more-filters-0"));
    fireEvent.change(within(editRule0).getByLabelText("Repositories"), {
      target: { value: "oldwinter/linger, oldwinter/docs" },
    });
    await submitWhenReady(
      within(ruleDialog).getByRole("button", { name: "Save" }),
    );
    await waitFor(() => expect(onPatch).toHaveBeenCalledTimes(2));
    expect(patchBodies[1]).toHaveProperty("cadence.kind", "event_listener");
    ruleChangeRender.renderResult.unmount();

    // 3. Denied hook grant outcome surfaces manual/forbidden details after saving applicable rules.
    const onDeniedCreate = vi.fn<TestRouteHandler>(({ body }) => ({
      ...makeScheduledRoutine({ id: "rt_denied_hook", name: "Denied hook" }),
      cadence: (body as TeamHubRoutine).cadence,
      webhook_provisioning: [
        {
          provider: "github",
          target: "oldwinter/linger",
          status: "forbidden",
          hint: "GitHub OAuth grant does not include webhook admin permission.",
        },
      ],
    }));
    renderDialog({ onCreate: onDeniedCreate });
    const createDialog = screen.getByRole("dialog", { name: "New automation" });
    fireEvent.click(
      within(createDialog).getByRole("tab", { name: "Event wait" }),
    );
    fireEvent.click(
      within(createDialog).getByTestId("routine-wait-type-event-listener"),
    );
    const createEditor = await within(createDialog).findByTestId(
      "routine-event-listener-editor",
    );
    const createRule0 = within(createEditor).getByTestId(
      "event-listener-rule-card-0",
    );
    fireEvent.click(within(createRule0).getByLabelText("Event source 1"));
    fireEvent.click(await screen.findByRole("option", { name: /GitHub/ }));
    fireEvent.click(
      within(createRule0).getByTestId("event-rule-more-filters-0"),
    );
    fireEvent.change(within(createRule0).getByLabelText("Repositories"), {
      target: { value: "oldwinter/linger" },
    });
    expect(
      within(createEditor).getByTestId("event-listener-auto-attempt-hint"),
    ).toHaveTextContent(/may fall back to manual setup/i);
    fireEvent.change(within(createDialog).getByLabelText("Instruction"), {
      target: { value: "Watch PRs" },
    });
    fireEvent.click(
      within(createDialog).getByRole("button", { name: "Create" }),
    );
    await waitFor(() => expect(onDeniedCreate).toHaveBeenCalledTimes(1));
    expect(
      await screen.findByTestId("routine-provisioning-notice"),
    ).toHaveTextContent(/does not include webhook admin permission/i);
  });

  it("[F09] clears stale UNTIL error after switching RRULE -> Daily -> RRULE -> Never and saves cleanly", async () => {
    let createdBody: Record<string, unknown> | undefined;
    const onCreate = vi.fn<TestRouteHandler>(({ body }) => {
      createdBody = body as Record<string, unknown>;
      return makeScheduledRoutine({
        cadence: (body as TeamHubRoutine).cadence,
      });
    });
    renderDialog({ onCreate });

    const dialog = screen.getByRole("dialog", { name: "New automation" });
    // 1. Select RRULE
    fireEvent.click(within(dialog).getByLabelText("When"));
    fireEvent.click(
      await screen.findByRole("option", { name: "Custom repeat (RRULE)" }),
    );
    const rruleEditor1 = await within(dialog).findByTestId(
      "routine-rrule-editor",
    );
    // 2. Select On date and clear UNTIL
    fireEvent.click(within(rruleEditor1).getByTestId("rrule-end-until"));
    fireEvent.change(within(rruleEditor1).getByTestId("rrule-until-input"), {
      target: { value: "" },
    });
    expect(
      within(rruleEditor1).getByTestId("rrule-validation-error"),
    ).toHaveTextContent(/valid end date/i);

    // 3. Switch recurring selector to Every day (unmounts RoutineRRuleEditor)
    fireEvent.click(within(dialog).getByLabelText("When"));
    fireEvent.click(await screen.findByRole("option", { name: "Every day" }));
    expect(within(dialog).queryByTestId("routine-rrule-editor")).toBeNull();

    // 4. Switch back to RRULE (remounts RoutineRRuleEditor with null local buffer)
    fireEvent.click(within(dialog).getByLabelText("When"));
    fireEvent.click(
      await screen.findByRole("option", { name: "Custom repeat (RRULE)" }),
    );
    const rruleEditor2 = await within(dialog).findByTestId(
      "routine-rrule-editor",
    );

    // 5. Click Never and Save -> MUST succeed without any stranded UNTIL error!
    fireEvent.click(within(rruleEditor2).getByTestId("rrule-end-never"));
    fireEvent.change(within(dialog).getByLabelText("Instruction"), {
      target: { value: "Weekly check" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "Create" }));

    await waitFor(() => expect(onCreate).toHaveBeenCalledTimes(1));
    expect(within(dialog).queryByTestId("routine-save-error")).toBeNull();
    expect(
      (createdBody?.cadence as { rrule?: string } | undefined)?.rrule,
    ).not.toContain("UNTIL=");
  });

  it("[F10] saves dot-prefixed GitHub repo scope org/.github with manual setup hint and supports editing a sibling rule", async () => {
    let createdBody: Record<string, unknown> | undefined;
    const onCreate = vi.fn<TestRouteHandler>(({ body }) => {
      createdBody = body as Record<string, unknown>;
      return makeScheduledRoutine({
        cadence: (body as TeamHubRoutine).cadence,
      });
    });
    renderDialog({ onCreate });

    const dialog = screen.getByRole("dialog", { name: "New automation" });
    fireEvent.click(within(dialog).getByRole("tab", { name: "Event wait" }));
    fireEvent.click(
      within(dialog).getByTestId("routine-wait-type-event-listener"),
    );
    const editor = await within(dialog).findByTestId(
      "routine-event-listener-editor",
    );
    const rule0 = within(editor).getByTestId("event-listener-rule-card-0");
    fireEvent.click(within(rule0).getByLabelText("Event source 1"));
    fireEvent.click(await screen.findByRole("option", { name: /GitHub/ }));
    fireEvent.click(within(rule0).getByTestId("event-rule-more-filters-0"));
    fireEvent.change(within(rule0).getByLabelText("Repositories"), {
      target: { value: "org/.github" },
    });
    // org/.github is valid for manual filtering but not auto-provisioned -> shows manual hint, does NOT block save.
    expect(
      within(editor).getByTestId("event-listener-github-scope-required"),
    ).toBeVisible();

    // R4-06: `bearer-tools/alerts` is also excluded from automatic OAuth provisioning (matches TeamHub filter.go).
    fireEvent.change(within(rule0).getByLabelText("Repositories"), {
      target: { value: "bearer-tools/alerts" },
    });
    expect(
      within(editor).queryByTestId("event-listener-auto-attempt-hint"),
    ).toBeNull();
    expect(
      within(editor).getByTestId("event-listener-github-scope-required"),
    ).toBeVisible();
    // Restore org/.github for the sibling-rule save check below.
    fireEvent.change(within(rule0).getByLabelText("Repositories"), {
      target: { value: "org/.github" },
    });

    // Add and configure a sibling rule in the same automation.
    fireEvent.click(within(editor).getByTestId("event-listener-add-rule"));
    const rule1 = await within(editor).findByTestId(
      "event-listener-rule-card-1",
    );
    fireEvent.click(within(rule1).getByTestId("event-rule-more-filters-1"));
    fireEvent.change(within(rule1).getByLabelText("Channels"), {
      target: { value: "#ops" },
    });

    fireEvent.change(within(dialog).getByLabelText("Instruction"), {
      target: { value: "Watch org/.github and Slack ops" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "Create" }));

    await waitFor(() => expect(onCreate).toHaveBeenCalledTimes(1));
    expect(createdBody?.cadence).toMatchObject({
      kind: "event_listener",
      event_rules: [
        { source: "github", event: "workflow_finished", in: ["org/.github"] },
        { source: "slack", event: "message", in: ["ops"] },
      ],
    });
  });
});
