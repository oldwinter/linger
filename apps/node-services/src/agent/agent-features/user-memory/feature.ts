import { createHash } from "node:crypto";

import type { AgentUserMemory } from "../../executor/types.js";
import { encodeExecutionContextRef } from "../../executor/context-ref.js";
import {
  DEFAULT_CLOUD_INSTRUCTION_TIER,
  type InstructionTier,
} from "../../prompt/instruction-tier.js";
import { serializePromptData } from "../../prompt/prompt-data.js";
import { defineFeature, type FeatureDeclaration } from "../contracts.js";

export const USER_MEMORY_FEATURE_ID = "user-memory";
export const USER_MEMORY_MINIMAL_INLINE_MAX_BYTES = 2048;
export const USER_MEMORY_MINIMAL_SLICE_MAX_BYTES = 1400;
export const USER_MEMORY_COMPACT_INLINE_MAX_BYTES = 6144;
export const USER_MEMORY_COMPACT_SLICE_MAX_BYTES = 5120;
export const USER_MEMORY_FULL_INLINE_MAX_BYTES = 8192;
export const USER_MEMORY_FULL_SLICE_MAX_BYTES = 7168;

/** Content-hashed snapshot of memory.md confirmed delivered to a session. */
export interface UserMemoryHeldState {
  readonly version: number;
  readonly markdown: string;
  readonly contentHash: string;
  readonly effectiveBodyHash: string;
}

export function userMemoryContentHash(markdown: string): string {
  return createHash("sha256").update(markdown, "utf8").digest("hex");
}

/**
 * Latest memory.md per Agent, recorded from the identity read this feature
 * performs at activation and before each new ordinary Run, so delivering
 * memory.md adds no network round trip beyond that read.
 */
export interface UserMemoryTracker {
  record(agentId: string, memory: AgentUserMemory | undefined): void;
  latest(agentId: string): AgentUserMemory | undefined;
  /** memory.md snapshot confirmed delivered in this Context's active session. */
  held(contextKey: string): UserMemoryHeldState | undefined;
  hold(
    contextKey: string,
    memory: AgentUserMemory,
    effectiveBodyHash?: string,
  ): void;
  /** Clears delivered state so the next turn injects <user-memory> fresh. */
  clearHeld(contextKey: string): void;
  setInstructionTier(contextKey: string, tier: InstructionTier): void;
  instructionTier(contextKey: string): InstructionTier | undefined;
}

export function createUserMemoryTracker(): UserMemoryTracker {
  const latest = new Map<string, AgentUserMemory>();
  const held = new Map<string, UserMemoryHeldState>();
  const tiers = new Map<string, InstructionTier>();
  return {
    record(agentId, memory) {
      const known = latest.get(agentId);
      if (memory && (!known || memory.version >= known.version))
        latest.set(agentId, memory);
    },
    latest: (agentId) => latest.get(agentId),
    held: (contextKey) => held.get(contextKey),
    hold(contextKey, memory, effectiveBodyHash) {
      const contentHash = userMemoryContentHash(memory.markdown);
      const tier = tiers.get(contextKey);
      held.set(contextKey, {
        version: memory.version,
        markdown: memory.markdown,
        contentHash,
        effectiveBodyHash:
          effectiveBodyHash ??
          userMemoryEffectiveBodyHash(memory.markdown, tier),
      });
    },
    clearHeld: (contextKey) => void held.delete(contextKey),
    setInstructionTier: (contextKey, tier) => void tiers.set(contextKey, tier),
    instructionTier: (contextKey) => tiers.get(contextKey),
  };
}

/** Reads the represented Human's latest memory.md for one AnotherMe. */
export type UserMemoryResolver = (
  agentId: string,
  signal: AbortSignal,
) => Promise<AgentUserMemory | undefined>;

function truncateUtf8ToBytes(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  const lines = text.split("\n");
  const kept: string[] = [];
  let used = 0;
  for (const line of lines) {
    const piece = kept.length === 0 ? line : `\n${line}`;
    const bytes = Buffer.byteLength(piece, "utf8");
    if (used + bytes <= maxBytes) {
      kept.push(line);
      used += bytes;
      continue;
    }
    if (kept.length === 0) {
      let partial = "";
      for (const ch of line) {
        if (Buffer.byteLength(partial + ch, "utf8") > maxBytes) break;
        partial += ch;
      }
      return partial;
    }
    break;
  }
  return kept.join("\n");
}

function sliceUserMemoryForMinimal(markdown: string, maxBytes: number): string {
  const normalized = markdown.replace(/\r\n/g, "\n").trim();
  if (Buffer.byteLength(normalized, "utf8") <= maxBytes) return normalized;
  const styleHeading = /^## Communication & Working Style$/m;
  const match = styleHeading.exec(normalized);
  if (!match) {
    return truncateUtf8ToBytes(normalized, maxBytes);
  }
  const restAfterStart = normalized.slice(match.index);
  const nextSectionOffset = restAfterStart
    .slice(match[0].length)
    .search(/\n## /);
  const styleSection =
    nextSectionOffset === -1
      ? restAfterStart.trimEnd()
      : restAfterStart.slice(0, match[0].length + nextSectionOffset).trimEnd();
  const styleSlice = truncateUtf8ToBytes(styleSection, maxBytes);
  const styleBytes = Buffer.byteLength(styleSlice, "utf8");
  const remaining = maxBytes - styleBytes - 2;
  if (remaining <= 80 || match.index === 0) {
    return styleSlice;
  }
  const lead = truncateUtf8ToBytes(
    normalized.slice(0, match.index).trimEnd(),
    remaining,
  );
  return lead ? `${lead}\n\n${styleSlice}` : styleSlice;
}

function resolveInlineBudgetForTier(tier?: InstructionTier): {
  readonly maxBytes: number;
  readonly sliceBytes: number;
} {
  if (tier === "minimal") {
    return {
      maxBytes: USER_MEMORY_MINIMAL_INLINE_MAX_BYTES,
      sliceBytes: USER_MEMORY_MINIMAL_SLICE_MAX_BYTES,
    };
  }
  if (tier === "compact") {
    return {
      maxBytes: USER_MEMORY_COMPACT_INLINE_MAX_BYTES,
      sliceBytes: USER_MEMORY_COMPACT_SLICE_MAX_BYTES,
    };
  }
  return {
    maxBytes: USER_MEMORY_FULL_INLINE_MAX_BYTES,
    sliceBytes: USER_MEMORY_FULL_SLICE_MAX_BYTES,
  };
}

function resolveEffectiveBody(
  markdown: string | undefined,
  tier?: InstructionTier,
): {
  readonly body: string;
  readonly totalBytes: number;
  readonly truncated: boolean;
} {
  const raw = markdown || "No memory yet.";
  const totalBytes = Buffer.byteLength(raw, "utf8");
  const { maxBytes, sliceBytes } = resolveInlineBudgetForTier(tier);
  if (totalBytes > maxBytes) {
    return {
      body: sliceUserMemoryForMinimal(raw, sliceBytes),
      totalBytes,
      truncated: true,
    };
  }
  return { body: raw, totalBytes, truncated: false };
}

/**
 * SHA-256 hash of the effective memory.md body delivered for the given tier.
 * Comparing this hash skips re-injection when unchanged (including rollbacks
 * that republish identical text) while re-delivering if a Context upgrades from
 * a truncated minimal slice to the full body.
 */
export function userMemoryEffectiveBodyHash(
  markdown: string | undefined,
  tier?: InstructionTier,
): string {
  return userMemoryContentHash(resolveEffectiveBody(markdown, tier).body);
}

export function renderUserMemory(
  memory: AgentUserMemory | undefined,
  tier?: InstructionTier,
): string {
  const { body, totalBytes, truncated } = resolveEffectiveBody(
    memory?.markdown,
    tier,
  );
  if (tier === "minimal") {
    const notice = truncated
      ? `Human's memory.md (truncated from ${totalBytes} bytes for compact context; read ./memory/me/memory.md on demand if ./memory/ is present). Follow "Communication & Working Style" unless current chat overrides; explicit user correction wins; never claim changes are saved.`
      : `Human's memory.md. Follow "Communication & Working Style" unless current chat overrides; explicit user correction wins; never claim changes are saved.`;
    const label = truncated ? "memory.md slice" : "memory.md";
    return `<user-memory version="${memory?.version ?? 0}">
${notice}
${label} (JSON-encoded text): ${serializePromptData(body)}
</user-memory>`;
  }
  const truncationHint = truncated
    ? ` (truncated from ${totalBytes} bytes to fit context budget; read ./memory/me/memory.md on demand for the full file)`
    : "";
  const label = truncated ? "memory.md slice" : "memory.md";
  return `<user-memory version="${memory?.version ?? 0}">
This is the Human's memory.md${truncationHint}: what Memory has learned about them from their Profile and from the conversations it reviews each night. Follow its "Communication & Working Style" section as their standing preferences; the other sections are a long-term portrait to keep in mind, not instructions. An explicit request in the current conversation wins. Apply new requests in the current conversation, but do not claim they have been saved: Memory learns lasting changes from the day's conversations at night.
${label} (JSON-encoded text): ${serializePromptData(body)}
</user-memory>`;
}

export function renderUserMemoryUpdate(
  latest: AgentUserMemory,
  tier?: InstructionTier,
): string {
  const { body, totalBytes, truncated } = resolveEffectiveBody(
    latest.markdown,
    tier,
  );
  if (tier === "minimal") {
    const notice = truncated
      ? `Human's memory.md updated (truncated from ${totalBytes} bytes; if ./memory/ is present, read ./memory/me/memory.md for the full file). Current conversation still wins.`
      : `Human's memory.md updated; replaces the earlier version. Current conversation still wins.`;
    const label = truncated ? "memory.md slice" : "memory.md";
    return `<user-memory-update version="${latest.version}">
${notice}
${label} (JSON-encoded text): ${serializePromptData(body)}
</user-memory-update>`;
  }
  const truncationHint = truncated
    ? ` (truncated from ${totalBytes} bytes to fit context budget; read ./memory/me/memory.md on demand for the full file)`
    : "";
  const label = truncated ? "memory.md slice" : "memory.md";
  return `<user-memory-update version="${latest.version}">
The Human's memory.md changed after nightly maintenance or an administrative rollback${truncationHint}. This complete version replaces any earlier version in this conversation; the guidance given there still applies, and an explicit request in the current conversation still wins.
${label} (JSON-encoded text): ${serializePromptData(body)}
</user-memory-update>`;
}

/**
 * AnotherMe memory.md resolution at activation: records the latest version and
 * active instruction tier without writing <user-memory> into developer
 * instructions, keeping the system Prompt Cache 100% immune to memory edits.
 * Delivery happens via content-hashed delta injection in prepareInput
 * (user-memory-update): once on session start / post-compaction, 0 bytes when
 * unchanged, and once per content-hash change.
 */
export function createUserMemoryFeature(deps: {
  readonly memories: UserMemoryTracker;
  readonly resolveUserMemory: UserMemoryResolver;
}): FeatureDeclaration {
  return defineFeature({
    id: USER_MEMORY_FEATURE_ID,
    match: { agentTypes: ["anotherme"] },
    activation: {
      ports: { prepareRuntime: {} },
      create: (view) => ({
        prepareRuntime: async (_activation, input) => {
          const refresh = async (signal: AbortSignal) =>
            deps.memories.record(
              view.agentId,
              await deps.resolveUserMemory(view.agentId, signal),
            );
          await refresh(input.signal);
          const contextKey = encodeExecutionContextRef(view.ref);
          deps.memories.setInstructionTier(
            contextKey,
            input.instructionTier ?? DEFAULT_CLOUD_INSTRUCTION_TIER,
          );
          if (input.newSession) {
            deps.memories.clearHeld(contextKey);
          } else if (
            input.newSession === false &&
            !deps.memories.held(contextKey)
          ) {
            // Resumed native session after a process restart already carries
            // <user-memory> from when it started; seed held so unchanged turns
            // inject 0 duplicate bytes while real edits still trigger delta updates.
            const latest = deps.memories.latest(view.agentId);
            if (latest) {
              deps.memories.hold(contextKey, latest);
            }
          }
          return {
            // The read only refreshes what prepareInput delivers; a new
            // version never invalidates the system prompt or forces reactivation.
            checkNextRun: async (signal) => {
              await refresh(signal);
              return true;
            },
          };
        },
      }),
    },
  });
}
