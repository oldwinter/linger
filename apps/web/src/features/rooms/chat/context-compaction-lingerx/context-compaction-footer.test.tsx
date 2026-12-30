import {
  onlineManager,
  QueryClient,
  QueryClientProvider,
  useQuery,
} from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { describe, expect, it, vi } from "vitest";

import type {
  TeamHubLocalRuntimeType,
  TeamHubMessage,
  TeamHubRoomContextTelemetryList,
} from "@/features/teamhub/teamhub-types";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import {
  roomContextTelemetryQueryKey,
  roomMessagesQueryKey,
} from "../../room-queries";
import {
  ComposerContextGauge,
  OPEN_COMPOSER_CONTEXT_GAUGE_EVENT,
} from "../composer-context-gauge";
import { RoomNoticeRow } from "../room-notice-row";
import { ContextCompactionFooter } from "./context-compaction-footer";

const actor = {
  id: "agent",
  kind: "agent",
  display_name: "Assistant",
  tenant_id: "tenant",
} as const;
const notice: TeamHubMessage = {
  author: actor,
  tenant_id: "tenant",
  room_id: "room",
  message_kind: "room_notice",
  id: "notice",
  attachments: [],
  raw_message: "",
  segments: [],
  created_at: "2026-12-24T03:00:00.000Z",
  notice: {
    type: "context_compacted",
    agent: actor,
    model: "test",
    runtime_type: "codex",
    trigger: "manual",
    tokens_before: 8000,
    tokens_after: 2400,
  },
};
async function open(
  runtime: TeamHubLocalRuntimeType,
  working = false,
  busy = false,
  canManage = true,
  cooldown = 0,
  profile?: {
    contextWindow: number;
    autoThreshold: number;
    telemetryThreshold: number;
    model: string;
  },
) {
  const { contextWindow, autoThreshold, telemetryThreshold, model } =
    profile ?? {
      contextWindow: 10000,
      autoThreshold: 7000,
      telemetryThreshold: 9000,
      model: "localmodels-omlx-qwen3/qwen3-8b",
    };
  const { server, client } = createTestTeamHubRuntime();
  const cache = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  let used = Math.max(8000, autoThreshold + 1);
  const readMessages = vi.fn(async () => (used === 2400 ? [notice] : []));
  function Timeline() {
    const { data } = useQuery({
      queryKey: roomMessagesQueryKey("tenant", "room"),
      queryFn: readMessages,
    });
    return data?.map((message) => (
      <RoomNoticeRow
        key={message.id}
        message={message}
        onOpenProfile={vi.fn()}
      />
    ));
  }
  server.on(
    "GET",
    "/v0/rooms/{roomId}/context-telemetry",
    () =>
      ({
        room_id: "room",
        items: [
          {
            agent_actor_id: "agent",
            agent_display_name: "Assistant",
            runtime_type: runtime,
            availability: "exact",
            model: runtime === "pi" ? model : "test",
            context_window: contextWindow,
            compaction_count: 0,
            can_manage_compaction: canManage,
            pi_threshold_control: runtime === "pi",
            ...(runtime === "pi"
              ? {
                  compaction_threshold_tokens: telemetryThreshold,
                }
              : {}),
            is_local: runtime === "pi",
            instruction_tier: "minimal",
            last_usage: {
              input: used,
              output: 0,
              cache_read: 0,
              cache_write: 0,
              reasoning: 0,
              context_used_tokens: used,
              occupancy_pct: (used * 100) / contextWindow,
            },
            session_usage: {
              input: 8000,
              output: 0,
              cache_read: 0,
              cache_write: 0,
              reasoning: 0,
              total_tokens: 8000,
              run_count: 1,
            },
          },
        ],
      }) satisfies TeamHubRoomContextTelemetryList,
  );
  const post = vi.fn((body: unknown) => {
    if (busy) return { status: "busy" };
    const { action, threshold_percent } = body as {
      action: string;
      threshold_percent?: number;
    };
    if (action === "compact") {
      used = 2400;
      return { status: "compacted" };
    }
    return {
      status: action === "inspect" ? "inspected" : "configured",
      threshold_percent: threshold_percent ?? 0,
      compaction_threshold_tokens: threshold_percent
        ? (contextWindow * threshold_percent) / 100
        : autoThreshold,
    };
  });
  server.on("POST", "/v0/rooms/{roomId}/context-compact", ({ body }) => {
    const result = post(body);
    if (result.status === "compacted") cooldown = 0;
    return Response.json(result, {
      headers: { "X-Linger-Compaction-Cooldown-Ms": String(cooldown) },
    });
  });
  render(
    <QueryClientProvider client={cache}>
      <MemoryRouter>
        <Timeline />
        <ComposerContextGauge
          agentActorId="agent"
          client={client}
          roomId="room"
          tenantId="tenant"
          agentWorking={working}
        />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  if (profile) {
    // At 25% usage the gauge may be hidden until /context opens it.
    fireEvent(
      window,
      new CustomEvent(OPEN_COMPOSER_CONTEXT_GAUGE_EVENT, {
        detail: { roomId: "room" },
      }),
    );
  }
  const trigger = await screen.findByTestId("composer-context-gauge-trigger");
  if (!profile) {
    if (canManage) fireEvent.click(trigger);
    else fireEvent.mouseEnter(screen.getByTestId("composer-context-gauge"));
  }
  return {
    post,
    readMessages,
    trigger,
    refreshCooldown: async (ms: number) => {
      cooldown = ms;
      await act(async () => {
        await cache.invalidateQueries({
          queryKey: ["context-compaction", "tenant", "room", "agent", "pi"],
        });
      });
    },
    refresh: async (value: number) => {
      used = value;
      await act(async () => {
        await cache.invalidateQueries({
          queryKey: roomContextTelemetryQueryKey("tenant", "room"),
        });
      });
    },
    get button() {
      return screen.getByRole("button", { name: "Compact context now" });
    },
  };
}
describe("context compaction from the Composer", () => {
  it("refetches the gauge and the server notice only after a completed action", async () => {
    const { button, post, readMessages } = await open("codex");
    expect(screen.queryByRole("note")).toBeNull();
    fireEvent.click(button);
    expect(await screen.findByRole("note")).toHaveAttribute(
      "data-notice-type",
      "context_compacted",
    );
    expect(screen.getByTestId("composer-context-gauge-pct")).toHaveTextContent(
      "24%",
    );
    expect(post).toHaveBeenCalledWith({
      action: "compact",
      agent_actor_id: "agent",
    });
    expect(readMessages).toHaveBeenCalledTimes(2);
    expect(screen.getByTitle(/Manual/)).toBeVisible();
  });
  it.each(["pi", "claude", "antigravity", "codex"] as const)(
    "keeps %s read-only on hover for a non-sponsor",
    async (runtime) => {
      const { post } = await open(runtime, false, false, false);
      expect(
        await screen.findByText(/Context usage is read-only/),
      ).toBeVisible();
      expect(
        screen.queryByRole("button", { name: "Compact context now" }),
      ).toBeNull();
      expect(screen.queryByRole("button", { name: "75%" })).toBeNull();
      expect(post).not.toHaveBeenCalled();
    },
  );
  it.each(["75%", "Compact context now"])(
    "explains how to wake a suspended session for %s",
    async (name) => {
      const { post } = await open("codex");
      post.mockReturnValueOnce({ status: "suspended" });
      fireEvent.click(screen.getByRole("button", { name }));
      expect(
        await screen.findByText(/Send a message to wake it/),
      ).toBeVisible();
      expect(screen.queryByText(/unavailable for this model/)).toBeNull();
    },
  );
  it("keeps the managed Pi ring threshold through closed-popover refreshes", async () => {
    const { trigger, post, refresh } = await open("pi");
    const preset = screen.getByRole("button", { name: "60%" });
    await waitFor(() => expect(preset).toBeEnabled());
    fireEvent.click(preset);
    await waitFor(() => expect(preset).toHaveAttribute("aria-pressed", "true"));
    fireEvent.click(trigger);
    expect(screen.queryByTestId("composer-context-popover")).toBeNull();
    await refresh(5600);
    await waitFor(() =>
      expect(trigger.querySelector("svg")).toHaveAttribute(
        "data-ring-tone",
        "warn",
      ),
    );
    expect(post).toHaveBeenCalledTimes(2);
    fireEvent.click(trigger);
    expect(screen.getByRole("button", { name: "60%" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
  });
  it("disables maintenance while streaming", async () => {
    const { button, post } = await open("claude", true);
    expect(button).toBeDisabled();
    expect(screen.getByRole("button", { name: "75%" })).toBeDisabled();
    fireEvent.click(button);
    expect(post).not.toHaveBeenCalled();
  });
  it("never adds a local divider on busy", async () => {
    const { button, readMessages } = await open("antigravity", false, true);
    fireEvent.click(button);
    expect(await screen.findByText(/Wait for the current reply/)).toBeVisible();
    expect(screen.queryByRole("note")).toBeNull();
    expect(readMessages).toHaveBeenCalledTimes(1);
  });
  it.each(["gemini", "cursor", "opencode", "hermes", "dsh"] as const)(
    "explains unsupported %s",
    async (runtime) => {
      const { button, post } = await open(runtime);
      expect(button).toBeDisabled();
      expect(
        screen.getByText(/does not support context compaction/),
      ).toBeVisible();
      expect(post).not.toHaveBeenCalled();
    },
  );
  it("reads and updates the local Pi threshold without internet connectivity", async () => {
    onlineManager.setOnline(false);
    try {
      const { post } = await open("pi");
      const preset = screen.getByRole("button", { name: "75%" });
      await waitFor(() => expect(preset).toBeEnabled());
      fireEvent.click(preset);
      await waitFor(() =>
        expect(preset).toHaveAttribute("aria-pressed", "true"),
      );
      expect(post).toHaveBeenLastCalledWith({
        action: "configure",
        agent_actor_id: "agent",
        threshold_percent: 75,
        model: "localmodels-omlx-qwen3/qwen3-8b",
      });
      expect(screen.getByTestId("composer-context-popover")).toHaveTextContent(
        "Auto-compacts near 7.5K",
      );
    } finally {
      onlineManager.setOnline(true);
    }
  });
});

it("reports measured headroom, distinguishes low space from cooldown and retries via the manual action", async () => {
  const { refresh, post } = await open("pi", false, false, true, 300000);
  const retry = await screen.findByRole("button", {
    name: "Retry compaction now",
  });
  expect(screen.getByText(/temporarily paused/)).toBeVisible();
  expect(screen.queryByText(/Low context space/)).toBeNull();
  await refresh(9610);
  expect(await screen.findByText(/390 tokens left/)).toBeVisible();
  fireEvent.click(retry);
  await waitFor(() =>
    expect(screen.queryByText(/temporarily paused/)).toBeNull(),
  );
  expect(post).toHaveBeenCalledWith({
    action: "compact",
    agent_actor_id: "agent",
  });
  expect(screen.queryByText(/Low context space/)).toBeNull();
});

it("shows another pause in the same popover after manual recovery at the 128K local threshold", async () => {
  const { refresh, refreshCooldown, post } = await open(
    "pi",
    false,
    false,
    true,
    300000,
    {
      model: "localmodels-lib-omlx-gpt-oss/gpt-oss-20b",
      contextWindow: 131072,
      telemetryThreshold: 114688,
      autoThreshold: 32768,
    },
  );
  const popover = screen.getByTestId("composer-context-popover");
  const retry = { name: "Retry compaction now" };
  expect(await screen.findByRole("button", retry)).toBeEnabled();
  expect(popover).toHaveTextContent("Auto-compacts near 32.8K");
  expect(screen.queryByText(/Low context space/)).toBeNull();
  fireEvent.click(screen.getByRole("button", retry));
  expect(await screen.findByText("Context compacted.")).toBeVisible();
  expect(screen.queryByRole("button", retry)).toBeNull();
  await refresh(32770);
  await refreshCooldown(295000);
  expect(await screen.findByRole("button", retry)).toBeEnabled();
  expect(screen.getByText(/temporarily paused/)).toBeVisible();
  expect(screen.queryByText("Context compacted.")).toBeNull();
  expect(screen.getByTestId("composer-context-popover")).toBe(popover);
  expect(post).toHaveBeenLastCalledWith(
    expect.objectContaining({ action: "inspect" }),
  );
});

it("deduplicates same-tick double-clicks on Retry compaction now and threshold presets via synchronous useRef lock", async () => {
  const { server, client } = createTestTeamHubRuntime();
  const cache = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  let compactCalls = 0;
  let configureCalls = 0;
  let resolveCompact!: () => void;
  let resolveConfigure!: () => void;
  let thresholdPercent = 0;
  let cooldownMs = 300000;

  server.on("GET", "/v0/rooms/{roomId}/context-telemetry", () => ({
    room_id: "room",
    items: [
      {
        agent_actor_id: "agent",
        agent_display_name: "Assistant",
        runtime_type: "pi",
        availability: "exact",
        model: "localmodels-omlx-qwen3/qwen3-8b",
        context_window: 10000,
        compaction_count: 0,
        can_manage_compaction: true,
        pi_threshold_control: true,
        compaction_threshold_tokens: 9000,
        is_local: true,
        instruction_tier: "minimal",
        last_usage: {
          input: 8200,
          output: 0,
          cache_read: 0,
          cache_write: 0,
          reasoning: 0,
          context_used_tokens: 8200,
          occupancy_pct: 82,
        },
        session_usage: {
          input: 8200,
          output: 0,
          cache_read: 0,
          cache_write: 0,
          reasoning: 0,
          total_tokens: 8200,
          run_count: 1,
        },
      },
    ],
  }));

  server.on("POST", "/v0/rooms/{roomId}/context-compact", async ({ body }) => {
    const req = body as { action: string; threshold_percent?: number };
    if (req.action === "inspect") {
      return Response.json(
        {
          status: "inspected",
          threshold_percent: thresholdPercent,
          compaction_threshold_tokens: 7000,
        },
        { headers: { "X-Linger-Compaction-Cooldown-Ms": String(cooldownMs) } },
      );
    }
    if (req.action === "compact") {
      compactCalls += 1;
      await new Promise<void>((resolve) => {
        resolveCompact = resolve;
      });
      cooldownMs = 0;
      return Response.json({ status: "compacted" });
    }
    configureCalls += 1;
    await new Promise<void>((resolve) => {
      resolveConfigure = resolve;
    });
    thresholdPercent = req.threshold_percent ?? 0;
    return Response.json({
      status: "configured",
      threshold_percent: thresholdPercent,
      compaction_threshold_tokens: thresholdPercent
        ? (10000 * thresholdPercent) / 100
        : 7000,
    });
  });

  render(
    <QueryClientProvider client={cache}>
      <MemoryRouter>
        <ComposerContextGauge
          agentActorId="agent"
          client={client}
          roomId="room"
          tenantId="tenant"
          agentWorking={false}
        />
      </MemoryRouter>
    </QueryClientProvider>,
  );

  fireEvent.click(await screen.findByTestId("composer-context-gauge-trigger"));

  // 1. Same-tick double-click on Retry compaction now fires strictly 1 POST compact.
  const retryBtn = await screen.findByRole("button", {
    name: "Retry compaction now",
  });
  const preset75 = screen.getByRole("button", { name: "75%" });
  await waitFor(() => expect(preset75).toBeEnabled());

  retryBtn.click();
  retryBtn.click();
  preset75.click();
  await waitFor(() => expect(compactCalls).toBe(1));
  expect(configureCalls).toBe(0);

  resolveCompact();
  await waitFor(() =>
    expect(
      screen.getByRole("button", { name: "Compact context now" }),
    ).toBeEnabled(),
  );
  expect(compactCalls).toBe(1);

  // 2. After settlement, same-tick double-click on preset 75% fires strictly 1 configure POST.
  const presetAfter = screen.getByRole("button", { name: "75%" });
  const compactAfter = screen.getByRole("button", {
    name: "Compact context now",
  });
  presetAfter.click();
  presetAfter.click();
  compactAfter.click();
  await waitFor(() => expect(configureCalls).toBe(1));
  expect(compactCalls).toBe(1);

  resolveConfigure();
  await waitFor(() =>
    expect(screen.getByRole("button", { name: "75%" })).toHaveAttribute(
      "aria-pressed",
      "true",
    ),
  );
  expect(configureCalls).toBe(1);
});

it.each(["resolve", "reject"] as const)(
  "keeps room B compaction lock intact when room A settles (%s) after an in-place room switch",
  async (roomAOutcome) => {
    const { server, client } = createTestTeamHubRuntime();
    const cache = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const postOrder: string[] = [];
    const deferredByRoom = new Map<
      string,
      { resolve: () => void; reject: (err: Error) => void }
    >();

    server.on("POST", "/v0/rooms/{roomId}/context-compact", ({ params }) => {
      const targetRoom = params.roomId ?? "";
      postOrder.push(targetRoom);
      return new Promise<Response>((resolve, reject) => {
        deferredByRoom.set(targetRoom, {
          resolve: () => resolve(Response.json({ status: "compacted" })),
          reject,
        });
      });
    });

    const baseEntry = {
      agent_actor_id: "agent",
      agent_display_name: "Assistant",
      runtime_type: "codex" as const,
      availability: "exact" as const,
      model: "test",
      context_window: 10000,
      compaction_count: 0,
      can_manage_compaction: true,
      pi_threshold_control: false,
      is_local: false,
      instruction_tier: "minimal" as const,
    };

    const view = render(
      <QueryClientProvider client={cache}>
        <ContextCompactionFooter
          client={client}
          entry={baseEntry}
          inspectingThreshold={false}
          roomId="room-a"
          tenantId="tenant"
          working={false}
        />
      </QueryClientProvider>,
    );

    const btnA = screen.getByRole("button", { name: "Compact context now" });
    btnA.click();
    await waitFor(() => expect(postOrder).toEqual(["room-a"]));

    view.rerender(
      <QueryClientProvider client={cache}>
        <ContextCompactionFooter
          client={client}
          entry={baseEntry}
          inspectingThreshold={false}
          roomId="room-b"
          tenantId="tenant"
          working={false}
        />
      </QueryClientProvider>,
    );

    const btnB = screen.getByRole("button", { name: "Compact context now" });
    btnB.click();
    await waitFor(() => expect(postOrder).toEqual(["room-a", "room-b"]));

    // Settle room A while room B is still pending, then immediately click B again.
    await act(async () => {
      if (roomAOutcome === "resolve") {
        deferredByRoom.get("room-a")!.resolve();
      } else {
        deferredByRoom.get("room-a")!.reject(new Error("room-a failed"));
      }
      await Promise.resolve();
      await Promise.resolve();
    });

    btnB.click();
    expect(postOrder).toEqual(["room-a", "room-b"]);

    await act(async () => {
      deferredByRoom.get("room-b")!.resolve();
    });
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "Compact context now" }),
      ).toBeEnabled(),
    );
    expect(postOrder).toEqual(["room-a", "room-b"]);
  },
);
