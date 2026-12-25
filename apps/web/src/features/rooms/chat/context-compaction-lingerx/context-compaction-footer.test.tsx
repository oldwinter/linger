import {
  onlineManager,
  QueryClient,
  QueryClientProvider,
  useQuery,
} from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { describe, expect, it, vi } from "vitest";

import type {
  TeamHubLocalRuntimeType,
  TeamHubMessage,
  TeamHubRoomContextTelemetryList,
} from "@/features/teamhub/teamhub-types";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import { roomMessagesQueryKey } from "../../room-queries";
import { ComposerContextGauge } from "../composer-context-gauge";
import { RoomNoticeRow } from "../room-notice-row";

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
    trigger: "auto",
    tokens_before: 8000,
    tokens_after: 2400,
  },
};
async function open(
  runtime: TeamHubLocalRuntimeType,
  working = false,
  busy = false,
) {
  const { server, client } = createTestTeamHubRuntime();
  const cache = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  let used = 8000;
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
            model:
              runtime === "pi" ? "localmodels-omlx-qwen3/qwen3-8b" : "test",
            context_window: 10000,
            compaction_count: 0,
            pi_threshold_control: runtime === "pi",
            is_local: runtime === "pi",
            instruction_tier: "minimal",
            last_usage: {
              input: used,
              output: 0,
              cache_read: 0,
              cache_write: 0,
              reasoning: 0,
              context_used_tokens: used,
              occupancy_pct: used / 100,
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
      compaction_threshold_tokens: (threshold_percent ?? 70) * 100,
    };
  });
  server.on("POST", "/v0/rooms/{roomId}/context-compact", ({ body }) =>
    post(body),
  );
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
  fireEvent.click(await screen.findByTestId("composer-context-gauge-trigger"));
  return {
    post,
    readMessages,
    button: screen.getByRole("button", { name: "Compact context now" }),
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
