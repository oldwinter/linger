// Inspired by yetone/alma (MIT License, Copyright (c) 2025-2026 yetone, commit b2511c5411ecae7a0f8262b4f86868805a6c8c7c)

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
  SoulGrowthStore,
  SoulGrowthSymlinkError,
  type SoulGrowthAgentScope,
  type SoulGrowthConfig,
  type SoulGrowthConfigPatch,
  type SoulGrowthDirectMessage,
  type SoulGrowthStatusSnapshot,
  type SoulGrowthStoreOptions,
} from "./store.js";
import {
  assertValidSoulGrowthAgentId,
  assertValidSoulGrowthTenantId,
  formatUtcDate,
  latestTraitTimestampMs,
  type EvolvedTraitEntry,
} from "./traits-md.js";

export const SOUL_GROWTH_STARTUP_DELAY_MS = 2 * 60_000;
export const SOUL_GROWTH_TICK_EVERY_MS = 10 * 60_000;
export const SOUL_GROWTH_QUIET_FOR_MS = 30 * 60_000;
export const SOUL_GROWTH_RETRY_FAILURE_MAX_MS = 12 * 60 * 60_000;
export const SOUL_GROWTH_MIN_DIRECT_MESSAGES = 12;
const DAY_MS = 24 * 60 * 60_000;

export interface SoulGrowthRegisteredAgent {
  readonly tenantId: string;
  readonly agentId: string;
  readonly rawAgentId?: string;
  readonly agentName?: string;
  readonly agentInstructions?: string;
  readonly agentType?: "anotherme" | "general";
  readonly ownerActorId?: string;
  readonly computerId?: string;
  readonly localModel?: string;
}

export type SoulGrowthAuthorizationResult =
  | { readonly authorized: true }
  | {
      readonly authorized: false;
      readonly status: 403 | 404;
      readonly code: "forbidden" | "agent_not_found" | "tenant_not_found";
      readonly message: string;
    };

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
  readonly tenantId?: string;
  readonly agentId?: string;
  readonly outcome?: SoulGrowthRunNowOutcome | "skipped_airgap";
}

export interface SoulGrowthServiceOptions extends SoulGrowthStoreOptions {
  readonly storageDir: string;
  readonly logger: Pick<AgentLogger, "log">;
  readonly modelCall?: ModelCall;
  readonly getLocalModelsSnapshot?: (
    computerId: string,
  ) => LocalModelsSnapshot | undefined;
  /** Override for deterministic tests; defaults to node airgap runtime state. */
  readonly isAirgapEnabled?: () => boolean;
  /** Override for deterministic tests; defaults to checking loaded local models on the agent's computer. */
  readonly hasReadyLocalModel?: (agentId: string, tenantId: string) => boolean;
  /** Override for deterministic tests; defaults to checking standby-only local models. */
  readonly isLocalModelStandbyOnly?: (
    agentId: string,
    tenantId: string,
  ) => boolean;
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

function scopeKey(tenantId: string, agentId: string): string {
  return `${tenantId}\0${agentId}`;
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
 * Lightweight tenant-scoped sidecar soul-growth scheduler and reflection engine.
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
  readonly #hasReadyLocalModelOverride?: (
    agentId: string,
    tenantId: string,
  ) => boolean;
  readonly #isLocalModelStandbyOnlyOverride?: (
    agentId: string,
    tenantId: string,
  ) => boolean;
  readonly #now: () => number;
  readonly #startupDelayMs: number;
  readonly #tickEveryMs: number;
  readonly #quietForMs: number;
  readonly #minDirectMessages: number;

  readonly #registeredAgents = new Map<string, SoulGrowthRegisteredAgent>();
  readonly #traitsCache = new Map<string, readonly EvolvedTraitEntry[]>();
  readonly #enabledCacheByTenant = new Map<string, boolean>();

  #startupTimer: ReturnType<typeof setTimeout> | undefined;
  #tickTimer: ReturnType<typeof setInterval> | undefined;
  #started = false;
  #stopped = false;
  #reflectionInFlight = false;
  #inFlightPromise: Promise<unknown> | undefined;

  constructor(options: SoulGrowthServiceOptions) {
    this.#store = new SoulGrowthStore(options.storageDir, {
      ...(options.beforeAtomicRenameForTest
        ? { beforeAtomicRenameForTest: options.beforeAtomicRenameForTest }
        : {}),
    });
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

  tenantStorageDir(rawTenantId: string): string {
    return this.#store.tenantDir(rawTenantId);
  }

  registerAgent(metadata: SoulGrowthRegisteredAgent): void {
    const tenantId = assertValidSoulGrowthTenantId(metadata.tenantId);
    const agentId = assertValidSoulGrowthAgentId(metadata.agentId);
    const key = scopeKey(tenantId, agentId);
    const prev = this.#registeredAgents.get(key);
    this.#registeredAgents.set(key, {
      ...prev,
      ...metadata,
      tenantId,
      agentId,
    });
  }

  /**
   * Authorizes tenant-level config operations against registered tenant scopes.
   * Fails closed (404) when the tenant has no registered agents.
   */
  authorizeTenant(rawTenantId: string): SoulGrowthAuthorizationResult {
    const tenantId = assertValidSoulGrowthTenantId(rawTenantId);
    for (const meta of this.#registeredAgents.values()) {
      if (meta.tenantId === tenantId) {
        return { authorized: true };
      }
    }
    return {
      authorized: false,
      status: 404,
      code: "tenant_not_found",
      message: "Tenant is not registered for soul-growth",
    };
  }

  /**
   * Strictly authorizes `(tenantId, agentId)` ownership against registered
   * agent metadata before reading, mutating, or triggering reflection.
   * Returns 403 when `agentId` is registered under another tenant, or 404 when
   * `(tenantId, agentId)` is not registered.
   */
  authorizeTenantAgent(
    rawTenantId: string,
    rawAgentId: string,
  ): SoulGrowthAuthorizationResult {
    const tenantId = assertValidSoulGrowthTenantId(rawTenantId);
    const agentId = assertValidSoulGrowthAgentId(rawAgentId);
    if (this.#registeredAgents.has(scopeKey(tenantId, agentId))) {
      return { authorized: true };
    }
    for (const meta of this.#registeredAgents.values()) {
      if (
        meta.tenantId !== tenantId &&
        (meta.agentId === agentId || meta.rawAgentId === agentId)
      ) {
        return {
          authorized: false,
          status: 403,
          code: "forbidden",
          message: "Cross-tenant soul-growth access denied",
        };
      }
    }
    return {
      authorized: false,
      status: 404,
      code: "agent_not_found",
      message: "Agent is not registered for this tenant",
    };
  }

  async refreshCache(
    rawTenantId: string,
    rawAgentId: string,
  ): Promise<CachedInjectionSnapshot> {
    const tenantId = assertValidSoulGrowthTenantId(rawTenantId);
    const agentId = assertValidSoulGrowthAgentId(rawAgentId);
    const [config, doc] = await Promise.all([
      this.#store.getConfig(tenantId),
      this.#store.readTraitsDocument(tenantId, agentId),
    ]);
    this.#enabledCacheByTenant.set(tenantId, config.enabled);
    this.#traitsCache.set(scopeKey(tenantId, agentId), doc.traits);
    return {
      enabled: config.enabled,
      traits: doc.traits,
    };
  }

  /**
   * Synchronous read for `prepareInput`. Uses the warm tenant-scoped in-memory
   * cache first and falls back to symlink-safe `O_NOFOLLOW` local file reads
   * (zero network round trips, zero directory walks; fails closed on symlinks).
   */
  getCachedInjectionTraits(
    rawTenantId: string,
    rawAgentId: string,
  ): CachedInjectionSnapshot {
    const tenantId = assertValidSoulGrowthTenantId(rawTenantId);
    const agentId = assertValidSoulGrowthAgentId(rawAgentId);
    const key = scopeKey(tenantId, agentId);

    const enabled = this.#enabledCacheByTenant.has(tenantId)
      ? this.#enabledCacheByTenant.get(tenantId)!
      : this.#hydrateConfigSync(tenantId);

    if (!enabled) {
      return { enabled: false, traits: [] };
    }

    const traits = this.#traitsCache.has(key)
      ? this.#traitsCache.get(key)!
      : this.#hydrateAgentTraitsSync(tenantId, agentId);

    return {
      enabled,
      traits,
    };
  }

  #hydrateConfigSync(tenantId: string): boolean {
    try {
      const state = this.#store.readStateSync(tenantId);
      this.#enabledCacheByTenant.set(tenantId, state.config.enabled);
      return state.config.enabled;
    } catch (error) {
      this.#logger.log("warn", "soul_growth.sync_config_hydration_rejected", {
        tenant_id: tenantId,
        symlink_violation: error instanceof SoulGrowthSymlinkError,
        error,
      });
      // Fail closed on symlink / unreadable state: never flip enabled to true.
      return false;
    }
  }

  #hydrateAgentTraitsSync(
    tenantId: string,
    agentId: string,
  ): readonly EvolvedTraitEntry[] {
    try {
      const doc = this.#store.readTraitsDocumentSync(tenantId, agentId);
      this.#traitsCache.set(scopeKey(tenantId, agentId), doc.traits);
      return doc.traits;
    } catch (error) {
      this.#logger.log("warn", "soul_growth.sync_traits_hydration_rejected", {
        tenant_id: tenantId,
        agent_id: agentId,
        symlink_violation: error instanceof SoulGrowthSymlinkError,
        error,
      });
      // Fail closed on symlink / unreadable file: never inject untrusted data.
      return [];
    }
  }

  async recordDirectUserMessage(
    rawTenantId: string,
    rawAgentId: string,
    message: SoulGrowthDirectMessage,
  ): Promise<void> {
    await this.#store.appendDirectUserMessage(rawTenantId, rawAgentId, message);
  }

  async getStatus(
    rawTenantId: string,
    rawAgentId: string,
  ): Promise<SoulGrowthStatusSnapshot> {
    const status = await this.#store.getStatus(rawTenantId, rawAgentId);
    this.#enabledCacheByTenant.set(status.tenantId, status.config.enabled);
    this.#traitsCache.set(
      scopeKey(status.tenantId, status.agentId),
      status.traits,
    );
    return status;
  }

  async updateConfig(
    rawTenantId: string,
    patch: SoulGrowthConfigPatch,
  ): Promise<SoulGrowthConfig> {
    const tenantId = assertValidSoulGrowthTenantId(rawTenantId);
    const config = await this.#store.updateConfig(tenantId, patch);
    this.#enabledCacheByTenant.set(tenantId, config.enabled);
    return config;
  }

  async deleteTrait(
    rawTenantId: string,
    rawAgentId: string,
    traitId: string,
  ): Promise<{
    readonly removed: boolean;
    readonly status: SoulGrowthStatusSnapshot;
  }> {
    const result = await this.#store.deleteTrait(
      rawTenantId,
      rawAgentId,
      traitId,
    );
    this.#traitsCache.set(
      scopeKey(result.status.tenantId, result.status.agentId),
      result.status.traits,
    );
    return result;
  }

  async toggleLockTrait(
    rawTenantId: string,
    rawAgentId: string,
    traitId: string,
  ): Promise<{
    readonly locked?: boolean;
    readonly status: SoulGrowthStatusSnapshot;
  }> {
    const result = await this.#store.toggleLockTrait(
      rawTenantId,
      rawAgentId,
      traitId,
    );
    this.#traitsCache.set(
      scopeKey(result.status.tenantId, result.status.agentId),
      result.status.traits,
    );
    return result;
  }

  async restoreReplacedTrait(
    rawTenantId: string,
    rawAgentId: string,
  ): Promise<{
    readonly restored: boolean;
    readonly reason?: "nothing_to_restore" | "all_locked" | "unchanged";
    readonly status: SoulGrowthStatusSnapshot;
  }> {
    const result = await this.#store.restoreReplacedTrait(
      rawTenantId,
      rawAgentId,
      this.#now(),
    );
    this.#traitsCache.set(
      scopeKey(result.status.tenantId, result.status.agentId),
      result.status.traits,
    );
    return result;
  }

  /**
   * Five-gate eligibility check for scheduled background reflection:
   * 1. Tenant `enabled === true`
   * 2. Cooldown elapsed since `lastRunAt` (`everyDays`, or `min(everyDays, 12h)` after failure/airgap skip)
   * 3. Latest trait date in `<agentId>.md` is older than `everyDays`
   * 4. At least 12 unread direct non-automated human messages since `readUpTo`
   * 5. Prompt-cache protection window: at least 30 minutes quiet since last user message
   */
  async isDue(
    rawTenantId: string,
    rawAgentId: string,
    nowMs: number = this.#now(),
  ): Promise<SoulGrowthDueCheck> {
    const tenantId = assertValidSoulGrowthTenantId(rawTenantId);
    const agentId = assertValidSoulGrowthAgentId(rawAgentId);
    const [stateFile, doc] = await Promise.all([
      this.#store.readState(tenantId),
      this.#store.readTraitsDocument(tenantId, agentId),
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
      tenantId,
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
   * and reflects at most ONE due `(tenantId, agentId)` scope per tick.
   */
  async runScheduledTick(): Promise<SoulGrowthTickResult> {
    if (this.#reflectionInFlight) {
      return { status: "busy" };
    }

    const candidates = new Map<string, SoulGrowthAgentScope>();
    for (const meta of this.#registeredAgents.values()) {
      candidates.set(scopeKey(meta.tenantId, meta.agentId), {
        tenantId: meta.tenantId,
        agentId: meta.agentId,
      });
    }
    for (const stored of await this.#store.listStoredAgentScopes()) {
      candidates.set(scopeKey(stored.tenantId, stored.agentId), stored);
    }

    if (candidates.size === 0) {
      return { status: "idle" };
    }

    const nowMs = this.#now();
    let sawEnabledCandidate = false;
    let sawDisabledCandidate = false;

    for (const scope of candidates.values()) {
      const stateFile = await this.#store.readState(scope.tenantId);
      this.#enabledCacheByTenant.set(scope.tenantId, stateFile.config.enabled);
      if (!stateFile.config.enabled) {
        sawDisabledCandidate = true;
        continue;
      }
      sawEnabledCandidate = true;

      const check = await this.isDue(scope.tenantId, scope.agentId, nowMs);
      if (!check.due) continue;

      this.#reflectionInFlight = true;
      const task = this.#executeReflection(
        scope.tenantId,
        scope.agentId,
        "scheduled",
      );
      this.#inFlightPromise = task;
      try {
        const result = await task;
        if (result.outcome === "airgap_no_local_model") {
          return {
            status: "skipped_airgap",
            tenantId: scope.tenantId,
            agentId: scope.agentId,
            outcome: "skipped_airgap",
          };
        }
        if (result.outcome === "failed") {
          return {
            status: "failed",
            tenantId: scope.tenantId,
            agentId: scope.agentId,
            outcome: "failed",
          };
        }
        return {
          status: "reflected",
          tenantId: scope.tenantId,
          agentId: scope.agentId,
          outcome: result.outcome,
        };
      } finally {
        this.#reflectionInFlight = false;
        if (this.#inFlightPromise === task) {
          this.#inFlightPromise = undefined;
        }
      }
    }

    if (!sawEnabledCandidate && sawDisabledCandidate) {
      return { status: "disabled" };
    }
    return { status: "idle" };
  }

  /**
   * Manually triggers one immediate reflection for `(tenantId, agentId)`,
   * bypassing the periodic day cooldown and 30-minute quiet window while
   * strictly preserving the three-layer guard, airgap local-model rules, and
   * concurrent-edit safety.
   */
  async runNow(
    rawTenantId: string,
    rawAgentId: string,
  ): Promise<SoulGrowthRunNowResult> {
    const tenantId = assertValidSoulGrowthTenantId(rawTenantId);
    const agentId = assertValidSoulGrowthAgentId(rawAgentId);
    if (this.#reflectionInFlight) {
      await this.#inFlightPromise?.catch(() => undefined);
    }
    this.#reflectionInFlight = true;
    const task = this.#executeReflection(tenantId, agentId, "manual");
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

  #hasReadyLocalModel(tenantId: string, agentId: string): boolean {
    if (this.#hasReadyLocalModelOverride) {
      return this.#hasReadyLocalModelOverride(agentId, tenantId);
    }
    const meta = this.#registeredAgents.get(scopeKey(tenantId, agentId));
    if (!meta?.computerId || !this.#getLocalModelsSnapshot) {
      return false;
    }
    return hasLoadedLocalModelInSnapshot(
      this.#getLocalModelsSnapshot(meta.computerId),
    );
  }

  #isStandbyOnlyLocal(tenantId: string, agentId: string): boolean {
    if (this.#isLocalModelStandbyOnlyOverride) {
      return this.#isLocalModelStandbyOnlyOverride(agentId, tenantId);
    }
    const meta = this.#registeredAgents.get(scopeKey(tenantId, agentId));
    if (!meta?.computerId || !this.#getLocalModelsSnapshot) {
      return false;
    }
    const snapshot = this.#getLocalModelsSnapshot(meta.computerId);
    if (!snapshot?.available) return false;
    if (hasLoadedLocalModelInSnapshot(snapshot)) return false;
    return isLocalPiModelWakeableStandby(snapshot, meta.localModel);
  }

  #buildModelTarget(
    tenantId: string,
    agentId: string,
    airgap: boolean,
  ): ModelTarget {
    const meta = this.#registeredAgents.get(scopeKey(tenantId, agentId));
    const owner = meta?.ownerActorId
      ? { tenantId, ownerActorId: meta.ownerActorId }
      : undefined;
    return {
      ...(owner ? { owner } : {}),
      ...(airgap ? { preferHeterogeneousFrom: { localOnly: true } } : {}),
    };
  }

  async #executeReflection(
    tenantId: string,
    agentId: string,
    mode: "scheduled" | "manual",
  ): Promise<SoulGrowthRunNowResult> {
    const nowMs = this.#now();
    const nowIso = new Date(nowMs).toISOString();
    const airgap = this.#isAirgapEnabled();

    // Airgap mode: strictly local already-loaded model only, zero network, zero cold wake.
    if (airgap && !this.#hasReadyLocalModel(tenantId, agentId)) {
      await this.#store.updateAgentState(
        tenantId,
        agentId,
        {
          lastRunAt: nowIso,
          outcome: "skipped_airgap",
        },
        ["error"],
      );
      this.#logger.log("info", "soul_growth.skipped_airgap", {
        tenant_id: tenantId,
        agent_id: agentId,
        mode,
      });
      return {
        outcome: "airgap_no_local_model",
        status: await this.getStatus(tenantId, agentId),
      };
    }

    // Never wake a sleeping/standby local model for background soul-growth.
    if (!airgap && this.#isStandbyOnlyLocal(tenantId, agentId)) {
      this.#logger.log("info", "soul_growth.skipped_standby_local_model", {
        tenant_id: tenantId,
        agent_id: agentId,
        mode,
      });
      return {
        outcome: "unchanged",
        status: await this.getStatus(tenantId, agentId),
      };
    }

    const stateFile = await this.#store.readState(tenantId);
    const agentState = stateFile.agents[agentId] ?? {};
    const unread = await this.#store.readDirectMessagesSince(
      tenantId,
      agentId,
      agentState.readUpTo,
    );
    if (unread.totalUnreadCount < this.#minDirectMessages) {
      return {
        outcome: "insufficient_messages",
        status: await this.getStatus(tenantId, agentId),
      };
    }

    if (!this.#modelCall) {
      if (airgap) {
        await this.#store.updateAgentState(
          tenantId,
          agentId,
          { lastRunAt: nowIso, outcome: "skipped_airgap" },
          ["error"],
        );
        return {
          outcome: "airgap_no_local_model",
          status: await this.getStatus(tenantId, agentId),
        };
      }
      const errorMessage = "Model runtime is not available right now";
      await this.#store.updateAgentState(tenantId, agentId, {
        lastRunAt: nowIso,
        outcome: "failed",
        error: errorMessage,
      });
      return {
        outcome: "failed",
        error: errorMessage,
        status: await this.getStatus(tenantId, agentId),
      };
    }

    const beforeDoc = await this.#store.readTraitsDocument(tenantId, agentId);
    const beforeHash = beforeDoc.contentHash;
    const meta = this.#registeredAgents.get(scopeKey(tenantId, agentId));
    const prompt = buildReflectionPrompt({
      agentName: meta?.agentName,
      agentInstructions: meta?.agentInstructions,
      existingTraits: beforeDoc.traits,
      recentMessages: unread.messages,
    });

    try {
      const target = this.#buildModelTarget(tenantId, agentId, airgap);
      const response = await this.#modelCall.call({
        ...target,
        kind: "insight",
        key: `soul-growth:${tenantId}:${agentId}:${unread.latestMessageId ?? nowIso}`,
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
          tenantId,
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
          status: await this.getStatus(tenantId, agentId),
        };
      }

      if (typeof rawTrait !== "string") {
        await this.#store.updateAgentState(
          tenantId,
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
          status: await this.getStatus(tenantId, agentId),
        };
      }

      const guardDecision = evaluateTraitGuard(rawTrait, {
        agentInstructions: meta?.agentInstructions,
      });
      if (!guardDecision.allowed) {
        this.#logger.log("warn", "soul_growth.trait_rejected", {
          tenant_id: tenantId,
          agent_id: agentId,
          reason: guardDecision.reason,
          detail: guardDecision.detail,
        });
        await this.#store.updateAgentState(
          tenantId,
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
          status: await this.getStatus(tenantId, agentId),
        };
      }

      const applied = await this.#store.applyReflectionTrait(
        tenantId,
        agentId,
        {
          trait: guardDecision.trait,
          date: formatUtcDate(nowMs),
          replaces,
          expectedHash: beforeHash,
        },
      );

      if (applied.status === "added") {
        await this.#store.updateAgentState(
          tenantId,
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
        const status = await this.getStatus(tenantId, agentId);
        this.#logger.log("info", "soul_growth.trait_added", {
          tenant_id: tenantId,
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
          tenantId,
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
        const status = await this.getStatus(tenantId, agentId);
        this.#logger.log("info", "soul_growth.trait_replaced", {
          tenant_id: tenantId,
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
        tenantId,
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
        status: await this.getStatus(tenantId, agentId),
      };
    } catch (error) {
      if (
        error instanceof ModelCallError &&
        error.kind === "local_model_standby"
      ) {
        if (airgap) {
          await this.#store.updateAgentState(
            tenantId,
            agentId,
            { lastRunAt: nowIso, outcome: "skipped_airgap" },
            ["error"],
          );
          return {
            outcome: "airgap_no_local_model",
            status: await this.getStatus(tenantId, agentId),
          };
        }
        return {
          outcome: "unchanged",
          status: await this.getStatus(tenantId, agentId),
        };
      }
      const message =
        error instanceof Error
          ? error.message
          : "Soul-growth reflection failed";
      await this.#store.updateAgentState(tenantId, agentId, {
        lastRunAt: nowIso,
        outcome: "failed",
        error: message,
      });
      this.#logger.log("warn", "soul_growth.reflection_failed", {
        tenant_id: tenantId,
        agent_id: agentId,
        mode,
        error,
      });
      return {
        outcome: "failed",
        error: message,
        status: await this.getStatus(tenantId, agentId),
      };
    }
  }
}
