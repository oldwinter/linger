import { QueryClientProvider } from "@tanstack/react-query";
import { render, waitFor } from "@testing-library/react";
import { type ComponentProps, useContext } from "react";
import { MemoryRouter } from "react-router";
import { expect, it, vi } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import {
  acceptRoomMessages,
  createTestTeamHubRuntime,
} from "@/test/teamhub-test-runtime";
import { AgentAvatarStatusContext } from "../members/agent-avatar-status-context";
import type { MessageRow } from "./message-row";
import {
  appendCommittedMessage,
  message,
  renderRoomChat,
  TestRoomChrome,
  testQueryClient,
} from "./room-chat.fixtures";
import { ThreadPanel } from "./thread-panel";

const observe = vi.fn();
vi.mock("./message-row", () => ({
  MessageRow(props: ComponentProps<typeof MessageRow>) {
    observe(props, useContext(AgentAvatarStatusContext));
    return null;
  },
}));

it("keeps the local metrics target for previous replies when the timeline grows", async () => {
  const runtime = createTestTeamHubRuntime();
  const agent = runtime.seed.tenantAgents[0]!;
  agent.runtime = {
    ...agent.runtime,
    model: "localmodels-lib-qwen35-9b/qwen35-9b",
    placement: { type: "local", computer_id: "computer_1", runtime_type: "pi" },
  };
  const queryClient = testQueryClient();
  await renderRoomChat(runtime, queryClient);
  const target = (id: string) =>
    observe.mock.calls.findLast(([props]) => props.message.id === id)?.[0]
      .localModelMetricsTarget;
  await waitFor(() =>
    expect(target("message-2")?.agentActorId).toBe(agent.actor.id),
  );
  const before = target("message-2");
  appendCommittedMessage(queryClient, message("reply-new", "Another reply"));
  await waitFor(() => expect(target("reply-new")).toBeDefined());
  expect(target("reply-new")).toBe(before);
  expect(target("message-2")).toBe(before);
});

it("keeps the thread avatar context and mention action across unrelated rerenders", async () => {
  const runtime = createTestTeamHubRuntime();
  acceptRoomMessages(runtime);
  const queryClient = testQueryClient();
  const root = message("root", "Planning");
  const panel = (nonce: number) => (
    <QueryClientProvider client={queryClient}>
      <TeamHubRuntimeProvider runtime={runtime}>
        <TestRoomChrome>
          <MemoryRouter>
            <ThreadPanel
              accountId="account-jenny"
              rootMessage={root}
              tenantId="tenant-northstar"
              linkedJumpNonce={nonce}
            />
          </MemoryRouter>
        </TestRoomChrome>
      </TeamHubRuntimeProvider>
    </QueryClientProvider>
  );
  const { rerender } = render(panel(1));
  const row = () =>
    observe.mock.calls.findLast(([props]) => props.message.id === root.id);
  await waitFor(() =>
    expect(row()?.[0].actorDisplayNames["actor-codex"]).toBe("Codex"),
  );
  const [props, context] = row()!;
  expect(props.onMentionAuthor).toBeTypeOf("function");
  expect(context.onOpenActivityLog).toBeTypeOf("function");
  observe.mockClear();
  rerender(panel(2));
  expect.soft(row()![1]).toBe(context);
  expect(row()![0].onMentionAuthor).toBe(props.onMentionAuthor);
});
