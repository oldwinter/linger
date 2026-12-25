// Inspired by yetone/alma (MIT License, Copyright (c) 2025-2026 yetone, commit b2511c5411ecae7a0f8262b4f86868805a6c8c7c)

import { readFileSync } from "node:fs";
import path from "node:path";

import type { LocalModelsSnapshot } from "@linger/wire-contracts/runner-gateway/types";

import { isNodeAirgapEnabled } from "../../../airgap-runtime.js";
import {
  ModelCallError,
  type ModelCall,
  type ModelTarget,
} from "../../../runtime-model-call.js";
import type { AgentLogger } from "../../observability/agent-log.js";
import { isLocalPiModelWakeableStandby } from "../../runner-gateway/standby-policy.js";
import {
  buildReflectionPrompt,
  evaluateTraitGuard,
  type TraitGuardRejectionReason,
} from "./guard.js";
import {
  DEFAULT_SOUL_GROWTH_ENABLED,
  SoulGrowthStore,
  type SoulGrowthConfig,
  type SoulGrowthConfigPatch,
  type SoulGrowthDirectMessage,
  type SoulGrowthStatusSnapshot,
} from "./store.js";
import {
  assertValidSoulGrowthAgentId,
  formatUtcDate,
  latestTraitTimestampMs,
  parseTraitsMarkdown,
  type EvolvedTraitEntry,
} from "./traits-md.js";

export const SOUL_GROWTH_STARTUP_DELAY_MS = 2 * 60_000;
export const SOUL_GROWTH_TICK_EVERY_MS = 10 * 60_000;
export const SOUL_GROWTH_QUIET_FOR_MS = 30 * 60_000;
export const SOUL_GROWTH_RETRY_FAILURE_MAX_MS = 12 * 60 * 60_000;
export const SOUL_GROWTH_MIN_DIRECT_MESSAGES = 12;
const DAY_MS = 24 * 60 * 60_000;

export interface SoulGrowthRegisteredAgent {
  readonly agentId: string;
  readonly rawAgentId?: string;
  readonly agentName?: string;
  readonly agentInstructions?: string;
  readonly agentType?: "anotherme" | "general";
  readonly tenantId?: string;
  readonly ownerActorId?: string;
  readonly computerId?: string;
  readonly localModel?: string;
}

export type SoulGrowthDueSkipReason =
  | "disabled"
  | "cooldown"
  | "recent_trait"
  | "insufficient_messages"
  | "quiet_window";

export type SoulGrowthDueCheck =
  | { readonly due: true }
  | { readonly due: false; readonly reason: SoulGrowthDueSkipReason };

export type SoulGrowthRunNowOutcome =
  | "added"
  | "replaced"
  | "unchanged"
  | "insufficient_messages"
  | "airgap_no_local_model"
  | "failed";

export interface SoulGrowthRunNowResult {
  readonly outcome: SoulGrowthRunNowOutcome;
  readonly trait?: string;
  readonly replacedTrait?: string;
  readonly rejectedReason?: TraitGuardRejectionReason;
  readonly error?: string;
  readonly status: SoulGrowthStatusSnapshot;
}

export interface SoulGrowthTickResult {
  readonly status:
    | "disabled"
    | "busy"
    | "idle"
    | "reflected"
    | "skipped_airgap"
    | "failed";
  readonly agentId?: string;
  readonly outcome?: SoulGrowthRunNowOutcome | "skipped_airgap";
}

export interface SoulGrowthServiceOptions {
  readonly storageDir: string;
  readonly logger: Pick<AgentLogger, "log">;
  readonly modelCall?: ModelCall;
  readonly getLocalModelsSnapshot?: (
    computerId: string,
  ) => LocalModelsSnapshot | undefined;
  /** Override for deterministic tests; defaults to node airgap runtime state. */
  readonly isAirgapEnabled?: () => boolean;
  /** Override for deterministic tests; defaults to checking loaded local models on the agent's computer. */
  readonly hasReadyLocalModel?: (agentId: string) => boolean;
  /** Override for deterministic tests; defaults to checking standby-only local models. */
  readonly isLocalModelStandbyOnly?: (agentId: string) => boolean;
  readonly now?: () => number;
  readonly startupDelayMs?: number;
  readonly tickEveryMs?: number;
  readonly quietForMs?: number;
  readonly minDirectMessages?: number;
}

export interface CachedInjectionSnapshot {
  readonly enabled: boolean;
  readonly traits: readonly EvolvedTraitEntry[];
}

function hasLoadedLocalModelInSnapshot(
  snapshot: LocalModelsSnapshot | undefined,
): boolean {
  if (!snapshot?.available || !Array.isArray(snapshot.models)) return false;
  return snapshot.models.some(
    (entry) => entry.state === "loaded" && Boolean(entry.pi_model),
  );
}

/**
 * Lightweight sidecar soul-growth scheduler and reflection engine.
 * Covers both `Another Me` and every ordinary `Helper` without touching
 * `agent_registrations`, `instructions`, `## Never`, `## Permanent Rules`,
 * `MEMORY.md`, or `style-profile.md`.
 */
export class SoulGrowthService {
  readonly #store: SoulGrowthStore;
  readonly #logger: Pick<AgentLogger, "log">;
  readonly #modelCall?: ModelCall;
  readonly #getLocalModelsSnapshot?: (
    computerId: string,
  ) => LocalModelsSnapshot | undefined;
  readonly #isAirgapEnabled: () => boolean;
  readonly #hasReadyLocalModelOverride?: (agentId: string) => boolean;
  readonly #isLocalModelStandbyOnlyOverride?: (agentId: string) => boolean;
  readonly #now: () => number;
  readonly #startupDelayMs: number;
  readonly #tickEveryMs: number;
  readonly #quietForMs: number;
  readonly #minDirectMessages: number;

  readonly #registeredAgents = new Map<string, SoulGrowthRegisteredAgent>();
  readonly #traitsCache = new Map<string, readonly EvolvedTraitEntry[]>();
  #enabledCache: boolean = DEFAULT_SOUL_GROWTH_ENABLED;
  #configCacheLoaded = false;

  #startupTimer: ReturnType<typeof setTimeout> | undefined;
  #tickTimer: ReturnType<typeof setInterval> | undefined;
  #started = false;
  #stopped = false;
  #reflectionInFlight = false;
  #inFlightPromise: Promise<unknown> | undefined;

  constructor(options: SoulGrowthServiceOptions) {
    this.#store = new SoulGrowthStore(options.storageDir);
    this.#logger = options.logger;
    this.#modelCall = options.modelCall;
    this.#getLocalModelsSnapshot = options.getLocalModelsSnapshot;
    this.#isAirgapEnabled = options.isAirgapEnabled ?? isNodeAirgapEnabled;
    this.#hasReadyLocalModelOverride = options.hasReadyLocalModel;
    this.#isLocalModelStandbyOnlyOverride = options.isLocalModelStandbyOnly;
    this.#now = options.now ?? Date.now;
    this.#startupDelayMs =
      options.startupDelayMs ?? SOUL_GROWTH_STARTUP_DELAY_MS;
    this.#tickEveryMs = options.tickEveryMs ?? SOUL_GROWTH_TICK_EVERY_MS;
    this.#quietForMs = options.quietForMs ?? SOUL_GROWTH_QUIET_FOR_MS;
    this.#minDirectMessages =
      options.minDirectMessages ?? SOUL_GROWTH_MIN_DIRECT_MESSAGES;
  }

  get storageDir(): string {
    return this.#store.rootDir;
  }

  registerAgent(metadata: SoulGrowthRegisteredAgent): void {
    const agentId = assertValidSoulGrowthAgentId(metadata.agentId);
    const prev = this.#registeredAgents.get(agentId);
    this.#registeredAgents.set(agentId, {
      ...prev,
      ...metadata,
      agentId,
    });
  }

  async refreshCache(rawAgentId: string): Promise<CachedInjectionSnapshot> {
    const agentId = assertValidSoulGrowthAgentId(rawAgentId);
    const [config, doc] = await Promise.all([
      this.#store.getConfig(),
      this.#store.readTraitsDocument(agentId),
    ]);
    this.#enabledCache = config.enabled;
    this.#configCacheLoaded = true;
    this.#traitsCache.set(agentId, doc.traits);
    return {
      enabled: config.enabled,
      traits: doc.traits,
    };
  }

  /**
   * Synchronous read for `prepareInput`. Uses the warm in-memory cache first
   * and falls back to reading the single local `<agentId>.md` and `state.json`
   * files (zero network round trips, zero directory walks).
   */
  getCachedInjectionTraits(rawAgentId: string): CachedInjectionSnapshot {
    const agentId = assertValidSoulGrowthAgentId(rawAgentId);
    if (!this.#configCacheLoaded) {
      this.#hydrateConfigSync();
    }
    if (!this.#traitsCache.has(agentId)) {
      this.#hydrateAgentTraitsSync(agentId);
    }
    return {
      enabled: this.#enabledCache,
      traits: this.#traitsCache.get(agentId) ?? [],
    };
  }

  #hydrateConfigSync(): void {
    this.#configCacheLoaded = true;
    try {
      const raw = readFileSync(
        path.join(this.#store.rootDir, "state.json"),
        "utf8",
      );
      const parsed = JSON.parse(raw) as {
        readonly config?: { readonly enabled?: unknown };
      };
      this.#enabledCache =
        typeof parsed?.config?.enabled === "boolean"
          ? parsed.config.enabled
          : DEFAULT_SOUL_GROWTH_ENABLED;
    } catch {
      this.#enabledCache = DEFAULT_SOUL_GROWTH_ENABLED;
    }
  }

  #hydrateAgentTraitsSync(agentId: string): void {
    try {
      const raw = readFileSync(
        path.join(this.#store.rootDir, `${agentId}.md`),
        "utf8",
      );
      this.#traitsCache.set(agentId, parseTraitsMarkdown(raw).traits);
    } catch {
      this.#traitsCache.set(agentId, []);
    }
  }

  async recordDirectUserMessage(
    rawAgentId: string,
    message: SoulGrowthDirectMessage,
  ): Promise<void> {
    await this.#store.appendDirectUserMessage(rawAgentId, message);
  }

  async getStatus(rawAgentId: string): Promise<SoulGrowthStatusSnapshot> {
    const status = await this.#store.getStatus(rawAgentId);
    this.#enabledCache = status.config.enabled;
    this.#configCacheLoaded = true;
    this.#traitsCache.set(status.agentId, status.traits);
    return status;
  }

  async updateConfig(patch: SoulGrowthConfigPatch): Promise<SoulGrowthConfig> {
    const config = await this.#store.updateConfig(patch);
    this.#enabledCache = config.enabled;
    this.#configCacheLoaded = true;
    return config;
  }

  async deleteTrait(
    rawAgentId: string,
    traitId: string,
  ): Promise<{
    readonly removed: boolean;
    readonly status: SoulGrowthStatusSnapshot;
  }> {
    const result = await this.#store.deleteTrait(rawAgentId, traitId);
    this.#traitsCache.set(result.status.agentId, result.status.traits);
    return result;
  }

  async toggleLockTrait(
    rawAgentId: string,
    traitId: string,
  ): Promise<{
    readonly locked?: boolean;
    readonly status: SoulGrowthStatusSnapshot;
  }> {
    const result = await this.#store.toggleLockTrait(rawAgentId, traitId);
    this.#traitsCache.set(result.status.agentId, result.status.traits);
    return result;
  }

  async restoreReplacedTrait(rawAgentId: string): Promise<{
    readonly restored: boolean;
    readonly reason?: "nothing_to_restore" | "all_locked" | "unchanged";
    readonly status: SoulGrowthStatusSnapshot;
  }> {
    const result = await this.#store.restoreReplacedTrait(
      rawAgentId,
      this.#now(),
    );
    this.#traitsCache.set(result.status.agentId, result.status.traits);
    return result;
  }

  /**
   * Five-gate eligibility check for scheduled background reflection:
   * 1. Global `enabled === true`
   * 2. Cooldown elapsed since `lastRunAt` (`everyDays`, or `min(everyDays, 12h)` after failure/airgap skip)
   * 3. Latest trait date in `<agentId>.md` is older than `everyDays`
   * 4. At least 12 unread direct non-automated human messages since `readUpTo`
   * 5. Prompt-cache protection window: at least 30 minutes quiet since last user message
   */
  async isDue(
    rawAgentId: string,
    nowMs: number = this.#now(),
  ): Promise<SoulGrowthDueCheck> {
    const agentId = assertValidSoulGrowthAgentId(rawAgentId);
    const [stateFile, doc] = await Promise.all([
      this.#store.readState(),
      this.#store.readTraitsDocument(agentId),
    ]);
    if (!stateFile.config.enabled) {
      return { due: false, reason: "disabled" };
    }

    const everyMs = stateFile.config.everyDays * DAY_MS;
    const agentState = stateFile.agents[agentId] ?? {};

    if (agentState.lastRunAt) {
      const lastRunMs = Date.parse(agentState.lastRunAt);
      if (Number.isFinite(lastRunMs)) {
        const retryWindowMs =
          agentState.outcome === "failed" ||
          agentState.outcome === "skipped_airgap"
            ? Math.min(everyMs, SOUL_GROWTH_RETRY_FAILURE_MAX_MS)
            : everyMs;
        if (nowMs - lastRunMs < retryWindowMs) {
          return { due: false, reason: "cooldown" };
        }
      }
    }

    const latestTraitMs = latestTraitTimestampMs(doc);
    if (latestTraitMs !== undefined && nowMs - latestTraitMs < everyMs) {
      return { due: false, reason: "recent_trait" };
    }

    const unread = await this.#store.readDirectMessagesSince(
      agentId,
      agentState.readUpTo,
    );
    if (unread.totalUnreadCount < this.#minDirectMessages) {
      return { due: false, reason: "insufficient_messages" };
    }

    const lastMessageIso =
      agentState.lastUserMessageAt ??
      unread.messages[unread.messages.length - 1]?.at;
    const lastMessageMs = lastMessageIso ? Date.parse(lastMessageIso) : NaN;
    if (
      !Number.isFinite(lastMessageMs) ||
      nowMs - lastMessageMs < this.#quietForMs
    ) {
      return { due: false, reason: "quiet_window" };
    }

    return { due: true };
  }

  start(): void {
    if (this.#started || this.#stopped) return;
    this.#started = true;
    this.#startupTimer = setTimeout(() => {
      this.#startupTimer = undefined;
      if (this.#stopped) return;
      void this.runScheduledTick().catch((error: unknown) => {
        this.#logger.log("warn", "soul_growth.tick_failed", { error });
      });
      this.#tickTimer = setInterval(() => {
        if (this.#stopped) return;
        void this.runScheduledTick().catch((error: unknown) => {
          this.#logger.log("warn", "soul_growth.tick_failed", { error });
        });
      }, this.#tickEveryMs);
      this.#tickTimer.unref?.();
    }, this.#startupDelayMs);
    this.#startupTimer.unref?.();
  }

  async stop(): Promise<void> {
    this.#stopped = true;
    if (this.#startupTimer) {
      clearTimeout(this.#startupTimer);
      this.#startupTimer = undefined;
    }
    if (this.#tickTimer) {
      clearInterval(this.#tickTimer);
      this.#tickTimer = undefined;
    }
    await this.#inFlightPromise?.catch(() => undefined);
  }

  /**
   * Executes one scheduled scheduler tick. Uses a non-blocking in-process mutex
   * and reflects at most ONE due agent per tick.
   */
  async runScheduledTick(): Promise<SoulGrowthTickResult> {
    if (this.#reflectionInFlight) {
      return { status: "busy" };
    }
    const stateFile = await this.#store.readState();
    this.#enabledCache = stateFile.config.enabled;
    this.#configCacheLoaded = true;
    if (!stateFile.config.enabled) {
      return { status: "disabled" };
    }

    const candidates = new Set<string>();
    for (const id of this.#registeredAgents.keys()) candidates.add(id);
    for (const id of Object.keys(stateFile.agents)) candidates.add(id);

    const nowMs = this.#now();
    for (const agentId of candidates) {
      const check = await this.isDue(agentId, nowMs);
      if (!check.due) continue;

      this.#reflectionInFlight = true;
      const task = this.#executeReflection(agentId, "scheduled");
      this.#inFlightPromise = task;
      try {
        const result = await task;
        if (result.outcome === "airgap_no_local_model") {
          return {
            status: "skipped_airgap",
            agentId,
            outcome: "skipped_airgap",
          };
        }
        if (result.outcome === "failed") {
          return { status: "failed", agentId, outcome: "failed" };
        }
        return { status: "reflected", agentId, outcome: result.outcome };
      } finally {
        this.#reflectionInFlight = false;
        if (this.#inFlightPromise === task) {
          this.#inFlightPromise = undefined;
        }
      }
    }

    return { status: "idle" };
  }

  /**
   * Manually triggers one immediate reflection for `agentId`, bypassing the
   * periodic day cooldown and 30-minute quiet window while strictly preserving
   * the three-layer guard, airgap local-model rules, and concurrent-edit safety.
   */
  async runNow(rawAgentId: string): Promise<SoulGrowthRunNowResult> {
    const agentId = assertValidSoulGrowthAgentId(rawAgentId);
    if (this.#reflectionInFlight) {
      await this.#inFlightPromise?.catch(() => undefined);
    }
    this.#reflectionInFlight = true;
    const task = this.#executeReflection(agentId, "manual");
    this.#inFlightPromise = task;
    try {
      return await task;
    } finally {
      this.#reflectionInFlight = false;
      if (this.#inFlightPromise === task) {
        this.#inFlightPromise = undefined;
      }
    }
  }

  #hasReadyLocalModel(agentId: string): boolean {
    if (this.#hasReadyLocalModelOverride) {
      return this.#hasReadyLocalModelOverride(agentId);
    }
    const meta = this.#registeredAgents.get(agentId);
    if (!meta?.computerId || !this.#getLocalModelsSnapshot) {
      return false;
    }
    return hasLoadedLocalModelInSnapshot(
      this.#getLocalModelsSnapshot(meta.computerId),
    );
  }

  #isStandbyOnlyLocal(agentId: string): boolean {
    if (this.#isLocalModelStandbyOnlyOverride) {
      return this.#isLocalModelStandbyOnlyOverride(agentId);
    }
    const meta = this.#registeredAgents.get(agentId);
    if (!meta?.computerId || !this.#getLocalModelsSnapshot) {
      return false;
    }
    const snapshot = this.#getLocalModelsSnapshot(meta.computerId);
    if (!snapshot?.available) return false;
    if (hasLoadedLocalModelInSnapshot(snapshot)) return false;
    return isLocalPiModelWakeableStandby(snapshot, meta.localModel);
  }

  #buildModelTarget(agentId: string, airgap: boolean): ModelTarget {
    const meta = this.#registeredAgents.get(agentId);
    const owner =
      meta?.tenantId && meta.ownerActorId
        ? { tenantId: meta.tenantId, ownerActorId: meta.ownerActorId }
        : undefined;
    return {
      ...(owner ? { owner } : {}),
      ...(airgap ? { preferHeterogeneousFrom: { localOnly: true } } : {}),
    };
  }

  async #executeReflection(
    agentId: string,
    mode: "scheduled" | "manual",
  ): Promise<SoulGrowthRunNowResult> {
    const nowMs = this.#now();
    const nowIso = new Date(nowMs).toISOString();
    const airgap = this.#isAirgapEnabled();

    // Airgap mode: strictly local already-loaded model only, zero network, zero cold wake.
    if (airgap && !this.#hasReadyLocalModel(agentId)) {
      await this.#store.updateAgentState(
        agentId,
        {
          lastRunAt: nowIso,
          outcome: "skipped_airgap",
        },
        ["error"],
      );
      this.#logger.log("info", "soul_growth.skipped_airgap", {
        agent_id: agentId,
        mode,
      });
      return {
        outcome: "airgap_no_local_model",
        status: await this.getStatus(agentId),
      };
    }

    // Never wake a sleeping/standby local model for background soul-growth.
    if (!airgap && this.#isStandbyOnlyLocal(agentId)) {
      this.#logger.log("info", "soul_growth.skipped_standby_local_model", {
        agent_id: agentId,
        mode,
      });
      return {
        outcome: "unchanged",
        status: await this.getStatus(agentId),
      };
    }

    const stateFile = await this.#store.readState();
    const agentState = stateFile.agents[agentId] ?? {};
    const unread = await this.#store.readDirectMessagesSince(
      agentId,
      agentState.readUpTo,
    );
    if (unread.totalUnreadCount < this.#minDirectMessages) {
      return {
        outcome: "insufficient_messages",
        status: await this.getStatus(agentId),
      };
    }

    if (!this.#modelCall) {
      if (airgap) {
        await this.#store.updateAgentState(
          agentId,
          { lastRunAt: nowIso, outcome: "skipped_airgap" },
          ["error"],
        );
        return {
          outcome: "airgap_no_local_model",
          status: await this.getStatus(agentId),
        };
      }
      const errorMessage = "Model runtime is not available right now";
      await this.#store.updateAgentState(agentId, {
        lastRunAt: nowIso,
        outcome: "failed",
        error: errorMessage,
      });
      return {
        outcome: "failed",
        error: errorMessage,
        status: await this.getStatus(agentId),
      };
    }

    const beforeDoc = await this.#store.readTraitsDocument(agentId);
    const beforeHash = beforeDoc.contentHash;
    const meta = this.#registeredAgents.get(agentId);
    const prompt = buildReflectionPrompt({
      agentName: meta?.agentName,
      agentInstructions: meta?.agentInstructions,
      existingTraits: beforeDoc.traits,
      recentMessages: unread.messages,
    });

    try {
      const target = this.#buildModelTarget(agentId, airgap);
      const response = await this.#modelCall.call({
        ...target,
        kind: "insight",
        key: `soul-growth:${agentId}:${unread.latestMessageId ?? nowIso}`,
        effort: "none",
        instructions: prompt.instructions,
        input: prompt.input,
        schemaName: prompt.schemaName,
        outputSchema: prompt.outputSchema,
      });

      const rawTrait = response.output.trait;
      const rawReplaces = response.output.replaces;
      const replaces =
        typeof rawReplaces === "number" && Number.isInteger(rawReplaces)
          ? rawReplaces
          : null;

      if (rawTrait === null || rawTrait === undefined || rawTrait === "") {
        await this.#store.updateAgentState(
          agentId,
          {
            lastRunAt: nowIso,
            outcome: "unchanged",
            ...(unread.latestMessageId
              ? { readUpTo: unread.latestMessageId }
              : {}),
          },
          ["error"],
        );
        return {
          outcome: "unchanged",
          status: await this.getStatus(agentId),
        };
      }

      if (typeof rawTrait !== "string") {
        await this.#store.updateAgentState(
          agentId,
          {
            lastRunAt: nowIso,
            outcome: "unchanged",
            ...(unread.latestMessageId
              ? { readUpTo: unread.latestMessageId }
              : {}),
          },
          ["error"],
        );
        return {
          outcome: "unchanged",
          rejectedReason: "invalid_syntax",
          status: await this.getStatus(agentId),
        };
      }

      const guardDecision = evaluateTraitGuard(rawTrait, {
        agentInstructions: meta?.agentInstructions,
      });
      if (!guardDecision.allowed) {
        this.#logger.log("warn", "soul_growth.trait_rejected", {
          agent_id: agentId,
          reason: guardDecision.reason,
          detail: guardDecision.detail,
        });
        await this.#store.updateAgentState(
          agentId,
          {
            lastRunAt: nowIso,
            outcome: "unchanged",
            ...(unread.latestMessageId
              ? { readUpTo: unread.latestMessageId }
              : {}),
          },
          ["error"],
        );
        return {
          outcome: "unchanged",
          rejectedReason: guardDecision.reason,
          status: await this.getStatus(agentId),
        };
      }

      const applied = await this.#store.applyReflectionTrait(agentId, {
        trait: guardDecision.trait,
        date: formatUtcDate(nowMs),
        replaces,
        expectedHash: beforeHash,
      });

      if (applied.status === "added") {
        await this.#store.updateAgentState(
          agentId,
          {
            lastRunAt: nowIso,
            outcome: "added",
            trait: applied.trait.text,
            traitAt: nowIso,
            ...(unread.latestMessageId
              ? { readUpTo: unread.latestMessageId }
              : {}),
          },
          ["error", "replacedTrait", "replacedAt"],
        );
        const status = await this.getStatus(agentId);
        this.#logger.log("info", "soul_growth.trait_added", {
          agent_id: agentId,
          downgraded_replace: applied.downgradedReplace,
          evicted_oldest: Boolean(applied.evictedTrait),
        });
        return {
          outcome: "added",
          trait: applied.trait.text,
          status,
        };
      }

      if (applied.status === "replaced") {
        await this.#store.updateAgentState(
          agentId,
          {
            lastRunAt: nowIso,
            outcome: "replaced",
            trait: applied.trait.text,
            traitAt: nowIso,
            replacedTrait: applied.replacedTrait.text,
            replacedAt: applied.replacedTrait.date,
            ...(unread.latestMessageId
              ? { readUpTo: unread.latestMessageId }
              : {}),
          },
          ["error"],
        );
        const status = await this.getStatus(agentId);
        this.#logger.log("info", "soul_growth.trait_replaced", {
          agent_id: agentId,
        });
        return {
          outcome: "replaced",
          trait: applied.trait.text,
          replacedTrait: applied.replacedTrait.text,
          status,
        };
      }

      await this.#store.updateAgentState(
        agentId,
        {
          lastRunAt: nowIso,
          outcome: "unchanged",
          ...(unread.latestMessageId
            ? { readUpTo: unread.latestMessageId }
            : {}),
        },
        ["error"],
      );
      return {
        outcome: "unchanged",
        status: await this.getStatus(agentId),
      };
    } catch (error) {
      if (
        error instanceof ModelCallError &&
        error.kind === "local_model_standby"
      ) {
        if (airgap) {
          await this.#store.updateAgentState(
            agentId,
            { lastRunAt: nowIso, outcome: "skipped_airgap" },
            ["error"],
          );
          return {
            outcome: "airgap_no_local_model",
            status: await this.getStatus(agentId),
          };
        }
        return {
          outcome: "unchanged",
          status: await this.getStatus(agentId),
        };
      }
      const message =
        error instanceof Error
          ? error.message
          : "Soul-growth reflection failed";
      await this.#store.updateAgentState(agentId, {
        lastRunAt: nowIso,
        outcome: "failed",
        error: message,
      });
      this.#logger.log("warn", "soul_growth.reflection_failed", {
        agent_id: agentId,
        mode,
        error,
      });
      return {
        outcome: "failed",
        error: message,
        status: await this.getStatus(agentId),
      };
    }
  }
}
