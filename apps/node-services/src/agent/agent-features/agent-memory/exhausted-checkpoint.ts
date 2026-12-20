import {
  decodeExecutionContextKey,
  type ExecutionContextRef,
} from "../../executor/context-ref.js";

interface ExhaustedCheckpoint {
  signature: string | undefined;
  revision: number;
  historyRestored?: () => boolean;
  epoch: number;
}

export interface CheckpointPending {
  stage: string;
  target?: string;
  thread_id?: string;
  prompt: string;
}

export interface CheckpointHistoryHost {
  inspectDebugContextHistory(
    ref: ExecutionContextRef,
    options: { limit: number; signal: AbortSignal },
  ): Promise<
    | { status: "available"; snapshot: { threadId?: string } }
    | { status: string; snapshot?: { threadId?: string } }
  >;
}

export class ExhaustedCheckpoints {
  readonly #epochs = new Map<string, number>();
  readonly #stopped = new Map<string, ExhaustedCheckpoint>();

  activate(agentId: string): void {
    this.#epochs.set(agentId, this.#epoch(agentId) + 1);
  }

  #epoch(agentId: string): number {
    return this.#epochs.get(agentId) ?? 0;
  }

  begin(agentId: string) {
    const stopped = this.#stopped.get(agentId);
    this.#stopped.delete(agentId);
    return { stopped, epoch: this.#epoch(agentId) };
  }

  forget(agentId: string): void {
    this.#epochs.delete(agentId);
    this.#stopped.delete(agentId);
  }

  record(agentId: string, checkpoint: ExhaustedCheckpoint): void {
    // Retain the epoch from before the first await. An activation during the
    // pass invalidates this checkpoint just like one after the pass.
    this.#stopped.set(agentId, checkpoint);
  }

  canSkip(agentId: string, signature?: string): boolean {
    const stopped = this.#stopped.get(agentId);
    // A direct wake cannot attest to the inputs observed by a later scan.
    return (
      stopped !== undefined &&
      stopped.epoch === this.#epoch(agentId) &&
      !stopped.historyRestored?.() &&
      (signature === undefined || signature === stopped.signature)
    );
  }
}

export async function checkpointResetReason({
  pending,
  targetKey,
  readable,
  manual,
  scheduledDream,
  host,
  signal,
}: {
  pending: CheckpointPending;
  targetKey: string;
  readable: boolean;
  manual: boolean;
  scheduledDream?: boolean;
  host: CheckpointHistoryHost;
  signal: AbortSignal;
}) {
  // An extract checkpoint cannot be rebuilt without access to the source.
  if (pending.stage === "extract" && !readable) return;
  if (manual) return "manual_tidy";
  if (scheduledDream && pending.stage === "consolidate") {
    return "scheduled_dream";
  }
  if (pending.target !== targetKey) {
    return pending.target === undefined
      ? "legacy_target_unknown"
      : "runtime_changed";
  }
  if (pending.stage !== "extract" || !pending.thread_id) return;
  let ref: ExecutionContextRef;
  try {
    const parsed = JSON.parse(pending.prompt) as { source_context?: unknown };
    if (typeof parsed.source_context !== "string") return;
    ref = decodeExecutionContextKey(parsed.source_context);
  } catch {
    // Only a malformed persisted context is non-retryable.
    return;
  }
  signal.throwIfAborted();
  const page = await host.inspectDebugContextHistory(ref, { limit: 1, signal });
  if (
    page.status === "available" &&
    page.snapshot?.threadId !== pending.thread_id
  ) {
    return "thread_changed";
  }
}
