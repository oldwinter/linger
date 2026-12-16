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
import { AirgapProvider } from "@/features/airgap/airgap-context";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubActorRef,
  TeamHubRoutine,
  TeamHubScheduledRoutine,
} from "@/features/teamhub/teamhub-types";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import type { TestRouteHandler } from "@/test/teamhub-test-server";

import RoutineDialogContent from "./routine-dialog-content";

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
  runtime.seed.externalSources.connections = [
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
  const onSaved = vi.fn().mockResolvedValue(undefined);
  const onClose = vi.fn();

  render(
    <QueryClientProvider client={queryClient}>
      <AirgapProvider
        initialState={{ available: true, enabled: Boolean(options.airgap) }}
      >
        <TeamHubRuntimeProvider runtime={runtime}>
          <RoutineDialogContent
            client={runtime.client}
            mentionActorId={AGENT.id}
            mentionOptions={[AGENT]}
            onClose={onClose}
            onSaved={onSaved}
            roomId={ROOM_ID}
            routine={options.routine}
            tenantId={TENANT_ID}
          />
        </TeamHubRuntimeProvider>
      </AirgapProvider>
    </QueryClientProvider>,
  );
  return { onClose, onSaved, runtime };
}

describe("RoutineDialog P2 visual editors", () => {
  beforeEach(() => clearToasts());
  afterEach(() => clearToasts());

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

    // Add Rule 2 -> GitHub workflow_finished (OAuth auto-webhook banner should show GitHub auto-ready).
    fireEvent.click(within(editor).getByTestId("event-listener-add-rule"));
    const rule1 = await within(editor).findByTestId(
      "event-listener-rule-card-1",
    );
    fireEvent.click(within(rule1).getByLabelText("Event source 2"));
    fireEvent.click(await screen.findByRole("option", { name: /GitHub/ }));

    expect(
      await within(editor).findByTestId("event-listener-oauth-status"),
    ).toHaveTextContent(/Automatic webhook setup is ready/i);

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
        { source: "github", event: "workflow_finished" },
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
      results_to_mode: "room",
      results_to_target: null,
    });
  });
});
