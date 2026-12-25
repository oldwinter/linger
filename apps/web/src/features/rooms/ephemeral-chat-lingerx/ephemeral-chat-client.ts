import type { components } from "@linger/wire-contracts/teamhub-public/types";
import { teamHubData, type TeamHubApi } from "@/features/teamhub/teamhub-api";

export type TemporaryModel =
  components["schemas"]["EphemeralChatCatalog"]["items"][number];
type ChatRequest = components["schemas"]["EphemeralChatRequest"];
export type TemporaryMessage = ChatRequest["messages"][number];

export async function loadTemporaryModels(
  api: TeamHubApi,
  tenantId: string,
  signal: AbortSignal,
) {
  const catalog = await teamHubData(
    api.GET("/v0/tenants/{tenantId}/ephemeral-chat/models", {
      params: { path: { tenantId } },
      signal,
      cache: "no-store",
    }),
  );
  return catalog.items;
}

// Keep the response and prompt outside the query cache, including on failure.
export async function streamTemporaryChat(
  api: TeamHubApi,
  tenantId: string,
  body: ChatRequest,
  signal: AbortSignal,
  onDelta: (text: string) => void,
): Promise<string> {
  const { response } = await api.POST(
    "/v0/tenants/{tenantId}/ephemeral-chat/stream",
    {
      params: { path: { tenantId } },
      body,
      parseAs: "stream",
      signal,
      cache: "no-store",
      redirect: "error",
    },
  );
  if (!response.body) throw new Error("Empty response");
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const cancel = () => {
    void reader.cancel().catch(() => undefined);
  };
  signal.addEventListener("abort", cancel, { once: true });
  let buffer = "";
  let bytes = 0;
  try {
    signal.throwIfAborted();
    while (true) {
      const { done, value } = await reader.read();
      signal.throwIfAborted();
      if (done) throw new Error("Missing final answer");
      bytes += value.length;
      if (bytes > 16 * 1024 * 1024) throw new Error("Response too large");
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        const record: unknown = JSON.parse(line);
        if (!record || typeof record !== "object")
          throw new Error("Invalid response");
        if (
          "done" in record &&
          typeof record.done === "string" &&
          record.done.trim()
        )
          return record.done;
        if (!("delta" in record) || typeof record.delta !== "string")
          throw new Error("Incomplete answer");
        onDelta(record.delta);
      }
    }
  } finally {
    signal.removeEventListener("abort", cancel);
    cancel();
  }
}
