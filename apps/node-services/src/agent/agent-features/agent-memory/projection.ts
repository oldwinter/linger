import type { RuntimeViewMapping } from "../../executor/workspace.js";
import type { MemoryClient } from "./client.js";
import type { RetiredMemoryEntry } from "./tidyup.js";

export interface AgentMemoryProjection {
  /** Both are absent before the first publication. */
  prepare(
    agentId: string,
    signal: AbortSignal,
    roomId?: string,
  ): Promise<{
    mapping?: RuntimeViewMapping;
    summary?: string;
    retiredEntries?: readonly RetiredMemoryEntry[];
  }>;
}

export function createMemoryProjection(
  client: MemoryClient,
  onActivation?: (agentId: string) => void,
): AgentMemoryProjection {
  return {
    async prepare(agentId, signal, roomId) {
      const document = await client.read(
        agentId,
        signal,
        roomId ? { roomId } : {},
      );
      onActivation?.(agentId);
      const journals = document.journals ?? {};
      const journalEntries = Object.entries(journals);
      const retiredEntries = document.retired_entries;
      // Before the first publication or work journal there is nothing to read or describe.
      if (!document.summary && !document.memory && journalEntries.length === 0)
        return retiredEntries?.length ? { retiredEntries } : {};
      const files: Record<string, string> = {
        "summary.md": document.summary,
        "MEMORY.md": document.memory,
      };
      for (const [key, session] of Object.entries(document.sessions)) {
        if (!/^[a-f0-9]{64}$/u.test(key))
          throw new Error("Invalid memory session key");
        files[`session_summaries/${key}.md`] = session.summary;
      }
      for (const [month, markdown] of journalEntries) {
        if (!/^\d{4}-\d{2}$/u.test(month))
          throw new Error("Invalid memory journal month key");
        files[`journal/${month}.md`] = markdown;
      }
      signal.throwIfAborted();
      return {
        mapping: {
          kind: "memory",
          inlineFiles: Object.freeze(files),
          targetPath: "/workspace/agent-memory",
          access: "read_only",
        },
        ...(document.summary ? { summary: document.summary } : {}),
        ...(retiredEntries?.length ? { retiredEntries } : {}),
      };
    },
  };
}
