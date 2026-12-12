import type { AgentUserMemory } from "../../executor/types.js";
import {
  renderUserMemory,
  renderUserMemoryUpdate,
  userMemoryContentHash,
  userMemoryEffectiveBodyHash,
  type UserMemoryHeldState,
  type UserMemoryTracker,
} from "../user-memory/index.js";
import { encodeExecutionContextRef } from "../../executor/context-ref.js";
import { defineFeature, type FeatureDeclaration } from "../contracts.js";

export const USER_MEMORY_UPDATE_FEATURE_ID = "user-memory-update";

/**
 * Content-hashed delta delivery of memory.md via prepareInput.
 *
 * The system prompt never carries <user-memory>, so prompt caches stay byte-
 * identical across memory revisions. Instead:
 * - On the first turn of a new session, after compaction, or after session
 *   reset, the first input carries <user-memory version="N">.
 * - On subsequent turns when the effective memory content hash is unchanged,
 *   0 extra bytes are injected.
 * - When a new revision changes the effective content hash (or a Context moves
 *   from truncated minimal tier to compact/full), the next input carries
 *   <user-memory-update version="M"> once.
 * - Delivery is confirmed only when the Run carrying it succeeds; a failed or
 *   canceled Run offers it again on retry.
 */
export function createUserMemoryUpdateFeature(deps: {
  readonly memories: UserMemoryTracker;
}): FeatureDeclaration {
  return defineFeature({
    id: USER_MEMORY_UPDATE_FEATURE_ID,
    match: { agentTypes: ["anotherme"] },
    context: {
      ports: {
        prepareInput: {},
        onRunTerminal: {},
        onMaintenance: {},
        onSessionCleared: {},
      },
      create: () => {
        // Formatting the same message again yields the same text.
        const decided = new Map<string, string | null>();
        // memory.md formatted into the current Run but not yet confirmed.
        let offered: UserMemoryHeldState | undefined;
        return {
          prepareInput: (view, message) => {
            if (message.trustedNotification) return null;
            const contextKey = encodeExecutionContextRef(view.ref);
            const key = `${contextKey}\u0000${message.messageId}`;
            if (!decided.has(key)) {
              const latest = deps.memories.latest(view.ref.agentId);
              const held = deps.memories.held(contextKey);
              const tier = deps.memories.instructionTier(contextKey);
              const effective: AgentUserMemory = latest ?? {
                version: 0,
                markdown: "",
              };
              const contentHash = userMemoryContentHash(effective.markdown);
              const effectiveBodyHash = userMemoryEffectiveBodyHash(
                effective.markdown,
                tier,
              );
              let text: string | null = null;
              if (!held) {
                if (
                  !offered ||
                  offered.effectiveBodyHash !== effectiveBodyHash ||
                  effective.version > offered.version
                ) {
                  offered = {
                    version: effective.version,
                    markdown: effective.markdown,
                    contentHash,
                    effectiveBodyHash,
                  };
                  text = renderUserMemory(latest, tier);
                }
              } else if (latest && latest.version >= held.version) {
                if (effectiveBodyHash === held.effectiveBodyHash) {
                  // Content hash unchanged (e.g. rollback republishing
                  // identical text under a newer version): inject 0 bytes.
                  if (latest.version > held.version) {
                    deps.memories.hold(contextKey, latest, effectiveBodyHash);
                  }
                } else if (
                  !offered ||
                  (offered.effectiveBodyHash !== effectiveBodyHash &&
                    latest.version >= offered.version)
                ) {
                  offered = {
                    version: latest.version,
                    markdown: latest.markdown,
                    contentHash,
                    effectiveBodyHash,
                  };
                  text = renderUserMemoryUpdate(latest, tier);
                }
              }
              decided.set(key, text);
            }
            const text = decided.get(key);
            return text ? { text } : null;
          },
          onRunTerminal: (bound, event) => {
            const contextKey = encodeExecutionContextRef(bound.ref);
            if (event.terminal.type === "succeeded" && offered) {
              deps.memories.hold(
                contextKey,
                { version: offered.version, markdown: offered.markdown },
                offered.effectiveBodyHash,
              );
            }
            offered = undefined;
          },
          onMaintenance: (bound, event) => {
            if (
              event.phase === "finished" &&
              event.outcome.status === "completed"
            ) {
              deps.memories.clearHeld(encodeExecutionContextRef(bound.ref));
              offered = undefined;
            }
          },
          onSessionCleared: (bound) => {
            deps.memories.clearHeld(encodeExecutionContextRef(bound.ref));
            offered = undefined;
            decided.clear();
          },
        };
      },
    },
  });
}
