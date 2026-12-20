import {
  encodeExecutionContextRef,
  type ExecutionContextKey,
} from "../../executor/context-ref.js";
import type { AgentLogger } from "../../observability/agent-log.js";
import { defineFeature, type FeatureDeclaration } from "../contracts.js";
import type { AgentMemoryCoordinator } from "./coordinator.js";
import type { MemoryTurnGuard } from "./guardrail.js";
import type { AgentMemoryProjection } from "./projection.js";
import {
  renderAgentMemoryNote,
  renderAgentMemoryNoteMinimal,
} from "./prompts.js";
import type { InstructionTier } from "../../prompt/instruction-tier.js";

export const AGENT_MEMORY_FEATURE_ID = "agent-memory";

/** Hook reading and writing a mutable workspace MEMORY.md file for turn-level reconciliation. */
export interface AgentMemoryFileStore {
  read(agentId: string): Promise<string | undefined>;
  write(agentId: string, markdown: string): Promise<void>;
}

/**
 * Narrow assembly dependencies bound once by the composition root: the
 * service-level shared maintenance Coordinator (never created per Context)
 * and the shared activation-scoped memory projection.
 */
export interface AgentMemoryFeatureDeps {
  /** Run counter and wake handle of the shared maintenance Coordinator. */
  readonly agentMemory: Pick<AgentMemoryCoordinator, "recordRun" | "wake">;
  /** Shared projection preparing the memory summary and Runtime View. */
  readonly agentMemoryProjection: AgentMemoryProjection;
  /** Optional turn-convergence guard that restores silently deleted memory lines. */
  readonly memoryTurnGuard?: MemoryTurnGuard;
  /** Optional hook reading and writing a mutable workspace MEMORY.md file for turn-level reconciliation. */
  readonly memoryFileStore?: AgentMemoryFileStore;
  /** Optional structured logger for turn-guard reconciliation failures. */
  readonly logger?: Pick<AgentLogger, "log">;
  /** Optional service-level tracker so close() drains in-flight turn-guard reconciliations. */
  readonly trackBackground?: (task: Promise<unknown>) => void;
}

/** When one Context instance's conversation gets the memory summary. */
interface MemoryNoteState {
  /** A new native Session or a completed compaction awaits its summary. */
  due: boolean;
  /** Summary mapped by the latest Runtime activation; absent before publication. */
  mapped?: string;
  /** Prompt sizing tier of the active Runtime, so minimal renders concisely. */
  instructionTier?: InstructionTier;
  /** Input carrying the latest note, so a replay of it renders the same. */
  carrier?: { readonly messageId: string; readonly text: string };
}

/**
 * The shared Coordinator counts successful Meta Runs across Contexts and
 * schedules extraction. Its budget and reconciliation state live for the service.
 * Runtime activation prepares the read-only Agent Memory projection. The summary does not enter
 * the developer instructions. Publishing does not change the Session prefix or the resident process: the first input of a new native Session
 * and the first input after compaction each append one hidden message carrying the summary of the activation mapping at that time; before any
 * publish exists nothing is appended; other publishes only update the read-only files. Context compaction start also wakes
 * without waiting: native history is append-only, so records from before compaction stay readable.
 */
export const createAgentMemoryFeature = (
  deps: AgentMemoryFeatureDeps,
): FeatureDeclaration => {
  if (
    typeof deps?.agentMemory?.recordRun !== "function" ||
    typeof deps?.agentMemory?.wake !== "function" ||
    !deps.agentMemoryProjection
  )
    throw new Error(
      "agent-memory feature requires agentMemory and agentMemoryProjection",
    );
  // Bound Context instances by ref; an activation reports into its Context.
  const notes = new Map<ExecutionContextKey, MemoryNoteState>();
  // Active Context count per Agent so MemoryTurnGuard drops baselines once the
  // last Context for an Agent tears down.
  const activeContextsByAgent = new Map<string, number>();
  // Per-Agent serialized turn-guard reconciliation promises so concurrent run
  // terminals never interleave read/write and teardown drains cleanly.
  const pendingReconciles = new Map<string, Promise<void>>();

  const trackTask = (task: Promise<void>): Promise<void> => {
    deps.trackBackground?.(task);
    return task;
  };

  const enqueueReconcile = (agentId: string): Promise<void> | undefined => {
    const guard = deps.memoryTurnGuard;
    const store = deps.memoryFileStore;
    if (!guard || !store) return undefined;
    const prior = pendingReconciles.get(agentId) ?? Promise.resolve();
    const task = prior
      .catch(() => {})
      .then(async () => {
        const current = await store.read(agentId);
        if (current === undefined) return;
        const reconciled = guard.reconcileTurn(agentId, current);
        if (reconciled.restored) {
          await store.write(agentId, reconciled.markdown);
        }
      })
      .catch((error: unknown) => {
        deps.logger?.log("warn", "agent_memory.turn_guard_reconcile_failed", {
          agentId,
          error,
        });
      })
      .finally(() => {
        if (pendingReconciles.get(agentId) === task) {
          pendingReconciles.delete(agentId);
        }
      });
    pendingReconciles.set(agentId, task);
    return trackTask(task);
  };

  return defineFeature({
    id: AGENT_MEMORY_FEATURE_ID,
    context: {
      ports: {
        onContextBound: {},
        onRunTerminal: {},
        onMaintenance: {},
        prepareInput: {},
      },
      create: (bound) => {
        const key = encodeExecutionContextRef(bound.ref);
        const agentId = bound.ref.agentId;
        const note: MemoryNoteState = { due: false };
        notes.set(key, note);
        activeContextsByAgent.set(
          agentId,
          (activeContextsByAgent.get(agentId) ?? 0) + 1,
        );
        let released = false;
        const releaseContext = (): Promise<void> => {
          if (released) {
            return pendingReconciles.get(agentId) ?? Promise.resolve();
          }
          released = true;
          if (notes.get(key) === note) notes.delete(key);
          const remaining = (activeContextsByAgent.get(agentId) ?? 1) - 1;
          if (remaining > 0) {
            activeContextsByAgent.set(agentId, remaining);
            return pendingReconciles.get(agentId) ?? Promise.resolve();
          }
          activeContextsByAgent.delete(agentId);
          const pending = pendingReconciles.get(agentId);
          if (!pending) {
            deps.memoryTurnGuard?.forgetAgent(agentId);
            return Promise.resolve();
          }
          return trackTask(
            pending.finally(() => {
              if (!activeContextsByAgent.has(agentId)) {
                deps.memoryTurnGuard?.forgetAgent(agentId);
              }
            }),
          );
        };
        bound.signal.addEventListener(
          "abort",
          () => {
            void releaseContext();
          },
          { once: true },
        );
        return {
          onContextBound: () => ({
            flush: () => pendingReconciles.get(agentId) ?? Promise.resolve(),
            stop: () => releaseContext(),
          }),
          onRunTerminal: (context, event) => {
            void enqueueReconcile(context.ref.agentId);
            // Maintenance reads only Meta Context history.
            if (
              event.terminal.type === "succeeded" &&
              context.ref.kind === "meta"
            )
              void deps.agentMemory.recordRun(context.ref.agentId);
          },
          onMaintenance: (context, event) => {
            if (event.phase === "started" && event.action.kind === "compact")
              void deps.agentMemory.wake(context.ref.agentId);
            // The core suspends a compacted Context, so the reactivation maps
            // the latest summary for the next input.
            if (
              event.phase === "finished" &&
              event.outcome.status === "completed"
            )
              note.due = true;
          },
          prepareInput: (_view, message) => {
            if (note.carrier?.messageId === message.messageId)
              return { text: note.carrier.text };
            if (!note.due) return null;
            note.due = false;
            const renderNote =
              note.instructionTier === "minimal"
                ? renderAgentMemoryNoteMinimal
                : renderAgentMemoryNote;
            note.carrier =
              note.mapped === undefined
                ? undefined
                : {
                    messageId: message.messageId,
                    text: renderNote(note.mapped),
                  };
            return note.carrier ? { text: note.carrier.text } : null;
          },
        };
      },
    },
    activation: {
      ports: { prepareRuntime: {} },
      create: (view) => ({
        prepareRuntime: async (_activation, input) => {
          const prepared = await deps.agentMemoryProjection.prepare(
            view.ref.agentId,
            input.signal,
            view.ref.kind === "meta" ? view.ref.roomId : undefined,
          );
          if (deps.memoryTurnGuard) {
            const baseline =
              prepared.authoritativeMemory ??
              prepared.mapping?.inlineFiles?.["MEMORY.md"];
            if (typeof baseline === "string") {
              deps.memoryTurnGuard.captureBaseline(view.ref.agentId, baseline);
            }
            if (prepared.retiredEntries) {
              deps.memoryTurnGuard.captureRetiredEntries(
                view.ref.agentId,
                prepared.retiredEntries,
              );
            }
          }
          const note = notes.get(encodeExecutionContextRef(view.ref));
          if (note) {
            note.mapped = prepared.summary;
            note.instructionTier = input.instructionTier ?? "full";
            if (input.newSession) note.due = true;
          }
          return {
            runtimeViewMappings: prepared.mapping ? [prepared.mapping] : [],
          };
        },
      }),
    },
  });
};
