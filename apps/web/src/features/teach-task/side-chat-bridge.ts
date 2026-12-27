// Shared stealth Side Chat runner for Local Teach-a-Task draft refinement and
// safe-sample live preview execution.
import { createRoomSideChat } from "@/features/rooms/side-chat/side-chat-queries";
import { teamHubData } from "@/features/teamhub/teamhub-api";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";

export interface TeachTaskSideChatPromptResult {
  readonly sideChatId: string;
  readonly replyText: string | null;
}

let teachTaskPollIntervalMsForTest: number | null = null;

export function setTeachTaskPollIntervalMsForTest(ms: number | null) {
  teachTaskPollIntervalMsForTest = ms;
}

if (import.meta.env.MODE === "test") {
  const key = Symbol.for("linger.test.resetRegistry");
  const g = globalThis as Record<symbol, Set<() => void> | undefined>;
  (g[key] ??= new Set()).add(() => {
    teachTaskPollIntervalMsForTest = null;
  });
}

export async function runTeachTaskSideChatPrompt(input: {
  readonly client: TeamHubClient;
  readonly roomId: string;
  readonly prompt: string;
  readonly targetAgentActorId?: string;
  readonly pollTimeoutMs?: number;
  readonly pollIntervalMs?: number;
}): Promise<TeachTaskSideChatPromptResult | null> {
  const { client, roomId, prompt, targetAgentActorId } = input;
  const timeoutMs = input.pollTimeoutMs ?? 10_000;
  const intervalMs =
    input.pollIntervalMs ??
    (import.meta.env.MODE === "test" && teachTaskPollIntervalMsForTest !== null
      ? teachTaskPollIntervalMsForTest
      : 800);

  try {
    const created = await createRoomSideChat(client, roomId, {
      kind: "btw",
      initial_prompt: prompt,
      ...(targetAgentActorId
        ? { target_agent_actor_id: targetAgentActorId }
        : {}),
    });

    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, intervalMs));
      const page = await teamHubData(
        client.api.GET("/v0/rooms/{roomId}/messages", {
          params: { path: { roomId: created.id }, query: { limit: 10 } },
        }),
      );
      const reply = [...(page.items ?? [])]
        .reverse()
        .find(
          (msg) =>
            msg.author?.kind === "agent" &&
            typeof msg.raw_message === "string" &&
            msg.raw_message.trim().length > 0,
        );
      if (reply) {
        return {
          sideChatId: created.id,
          replyText: reply.raw_message.trim(),
        };
      }
    }
    return { sideChatId: created.id, replyText: null };
  } catch {
    return null;
  }
}
