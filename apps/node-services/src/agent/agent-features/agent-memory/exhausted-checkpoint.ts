import { decodeExecutionContextKey } from "../../executor/context-ref.js";
import type { MemoryDocument } from "./client.js";
import type { AgentMemoryHost } from "./coordinator.js";

export interface ExhaustedCheckpoint {
  signature: string | undefined;
  revision: number;
  historyRestored?: () => boolean;
  recheck?: boolean;
}

export function canSkipCheckpoint(
  stopped: ExhaustedCheckpoint,
  signature?: string,
): boolean {
  // A direct wake has no scan signature. Bind it on the next scan.
  stopped.signature ??= signature;
  return (
    !stopped.recheck &&
    !stopped.historyRestored?.() &&
    (signature === undefined || signature === stopped.signature)
  );
}

export async function checkpointResetReason({
  pending,
  targetKey,
  readable,
  manual,
  host,
  signal,
}: {
  pending: NonNullable<MemoryDocument["pending"]>;
  targetKey: string;
  readable: boolean;
  manual: boolean;
  host: AgentMemoryHost;
  signal: AbortSignal;
}) {
  // An extract checkpoint cannot be rebuilt without access to the source.
  if (pending.stage === "extract" && !readable) return;
  if (manual) return "manual_tidy";
  if (pending.target !== targetKey) {
    return pending.target === undefined
      ? "legacy_target_unknown"
      : "runtime_changed";
  }
  if (pending.stage !== "extract" || !pending.thread_id) return;
  try {
    const parsed = JSON.parse(pending.prompt) as { source_context?: unknown };
    if (typeof parsed.source_context !== "string") return;
    const page = await host.inspectDebugContextHistory(
      decodeExecutionContextKey(parsed.source_context),
      { limit: 1, signal },
    );
    if (
      page.status === "available" &&
      page.snapshot.threadId !== pending.thread_id
    ) {
      return "thread_changed";
    }
  } catch {
    // Keep the checkpoint if its context key cannot be read.
  }
}
