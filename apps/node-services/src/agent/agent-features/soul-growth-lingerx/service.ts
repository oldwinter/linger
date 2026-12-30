// Inspired by yetone/alma (MIT License, Copyright (c) 2025-2026 yetone, commit b2511c5411ecae7a0f8262b4f86868805a6c8c7c)

import type { LocalModelsSnapshot } from "@linger/wire-contracts/runner-gateway/types";

import { isNodeAirgapEnabled } from "../../../airgap-runtime.js";
import {
  isLocalRuntimeExplicitlyUnavailable,
  isLocalRuntimeYielded,
  isStrictPrivacyOrAirgapActive,
  type HybridRouterBridgeProvider,
} from "../../../task-tier-routing.js";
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

export type SoulGrowthScopeOwnershipCheck =
  | "authorized"
  | "forbidden"
  | "not_found";

export interface SoulGrowthResolvedAgentMetadata {
  readonly rawAgentId?: string;
  readonly agentName?: string;
  readonly agentInstructions?: string;
  readonly agentType?: "anotherme" | "general";
  readonly ownerActorId?: string;
  readonly computerId?: string;
  readonly localModel?: string;
}

export type SoulGrowthScopeOwnershipDecision =
  | SoulGrowthScopeOwnershipCheck
  | {
      readonly status: "authorized";
      readonly metadata?: SoulGrowthResolvedAgentMetadata;
    }
  | {
      readonly status: "forbidden" | "not_found";
    };

export interface SoulGrowthAuthorizationResolver {
  /** Returns true when `tenantId` is a known tenant on this host. */
  readonly hasTenant?: (tenantId: string) => boolean | Promise<boolean>;
  /**
   * Read-only ownership check for `(tenantId, agentId)` when no local disk
   * state or live execution registration exists yet (e.g. first-run reads),
   * optionally returning fresh agent metadata (`ownerActorId`,
   * `agentInstructions`, routing fields).
   */
  readonly checkTenantAgent?: (
    tenantId: string,
    agentId: string,
  ) =>
    | SoulGrowthScopeOwnershipDecision
    | Promise<SoulGrowthScopeOwnershipDecision>;
  /**
   * Optional read-only metadata lookup used to hydrate or refresh
   * `ownerActorId` and `agentInstructions` before cold-start reflection.
   * When omitted, falls back to `checkTenantAgent` when it returns metadata.
   */
  readonly resolveAgentMetadata?: (
    tenantId: string,
    agentId: string,
  ) =>
    | SoulGrowthResolvedAgentMetadata
    | undefined
    | Promise<SoulGrowthResolvedAgentMetadata | undefined>;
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
  readonly hybridRouterBridge?: HybridRouterBridgeProvider;
  /**
   * Optional read-only ownership resolver for fresh installs where neither
   * live registrations nor persisted sidecar files exist on disk yet.
   */
  readonly authorizationResolver?: SoulGrowthAuthorizationResolver;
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

function registrationFingerprint(meta: SoulGrowthRegisteredAgent): string {
  return JSON.stringify([
    meta.rawAgentId ?? null,
    meta.agentName ?? null,
    meta.agentInstructions ?? null,
    meta.agentType ?? null,
    meta.ownerActorId ?? null,
    meta.computerId ?? null,
    meta.localModel ?? null,
  ]);
}

function normalizeOwnershipDecision(
  decision: SoulGrowthScopeOwnershipDecision,
): {
  readonly status: SoulGrowthScopeOwnershipCheck;
  readonly metadata?: SoulGrowthResolvedAgentMetadata;
} {
  if (typeof decision === "string") {
    return { status: decision };
  }
  if (decision.status === "authorized") {
    return {
      status: "authorized",
      ...(decision.metadata ? { metadata: decision.metadata } : {}),
    };
  }
  return { status: decision.status };
}

function mergeRegisteredAgent(
  prev: SoulGrowthRegisteredAgent | undefined,
  next: SoulGrowthRegisteredAgent,
  tenantId: string,
  agentId: string,
): SoulGrowthRegisteredAgent {
  return {
    ...(prev ?? {}),
    ...(next.rawAgentId !== undefined ? { rawAgentId: next.rawAgentId } : {}),
    ...(next.agentName !== undefined ? { agentName: next.agentName } : {}),
    ...(next.agentInstructions !== undefined
      ? { agentInstructions: next.agentInstructions }
      : {}),
    ...(next.agentType !== undefined ? { agentType: next.agentType } : {}),
    ...(next.ownerActorId !== undefined
      ? { ownerActorId: next.ownerActorId }
      : {}),
    ...(next.computerId !== undefined ? { computerId: next.computerId } : {}),
    ...(next.localModel !== undefined ? { localModel: next.localModel } : {}),
    tenantId,
    agentId,
  };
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
  readonly #hybridRouterBridge?: HybridRouterBridgeProvider;
  readonly #authorizationResolver?: SoulGrowthAuthorizationResolver;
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
  readonly #persistedRegistryFingerprints = new Map<string, string>();
  readonly #traitsCache = new Map<string, readonly EvolvedTraitEntry[]>();
  readonly #enabledCacheByTenant = new Map<string, boolean>();

  #startupTimer: ReturnType<typeof setTimeout> | undefined;
  #tickTimer: ReturnType<typeof setInterval> | undefined;
  #started = false;
  #stopped = false;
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
    this.#hybridRouterBridge = options.hybridRouterBridge;
    this.#authorizationResolver = options.authorizationResolver;
    this.#isAirgapEnabled =
      options.isAirgapEnabled ??
      (() =>
        isNodeAirgapEnabled() ||
        isStrictPrivacyOrAirgapActive(this.#hybridRouterBridge));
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
    const prev =
      this.#registeredAgents.get(key) ??
      this.#readPersistedAgentMetaSync(tenantId, agentId);
    const merged = mergeRegisteredAgent(prev, metadata, tenantId, agentId);
    this.#registeredAgents.set(key, merged);
    this.#persistRegisteredAgentSync(key, merged);
  }

  #readPersistedAgentMetaSync(
    tenantId: string,
    agentId: string,
  ): SoulGrowthRegisteredAgent | undefined {
    try {
      const persisted = this.#store.readPersistedAgentSync(tenantId, agentId);
      if (!persisted) return undefined;
      return {
        tenantId,
        agentId,
        ...(persisted.rawAgentId ? { rawAgentId: persisted.rawAgentId } : {}),
        ...(persisted.agentName ? { agentName: persisted.agentName } : {}),
        ...(persisted.agentInstructions !== undefined
          ? { agentInstructions: persisted.agentInstructions }
          : {}),
        ...(persisted.agentType ? { agentType: persisted.agentType } : {}),
        ...(persisted.ownerActorId
          ? { ownerActorId: persisted.ownerActorId }
          : {}),
        ...(persisted.computerId ? { computerId: persisted.computerId } : {}),
        ...(persisted.localModel ? { localModel: persisted.localModel } : {}),
      };
    } catch {
      return undefined;
    }
  }

  #getAgentMetadata(
    tenantId: string,
    agentId: string,
  ): SoulGrowthRegisteredAgent | undefined {
    return (
      this.#registeredAgents.get(scopeKey(tenantId, agentId)) ??
      this.#readPersistedAgentMetaSync(tenantId, agentId)
    );
  }

  #persistRegisteredAgentSync(
    key: string,
    metadata: SoulGrowthRegisteredAgent,
  ): void {
    const fingerprint = registrationFingerprint(metadata);
    const hasRegistryOnDisk = (() => {
      try {
        return this.#store.hasRegistryFileSync(metadata.tenantId);
      } catch {
        return false;
      }
    })();
    if (
      hasRegistryOnDisk &&
      this.#persistedRegistryFingerprints.get(key) === fingerprint
    ) {
      return;
    }
    if (!hasRegistryOnDisk) {
      const prefix = `${metadata.tenantId}\0`;
      for (const cachedKey of this.#persistedRegistryFingerprints.keys()) {
        if (cachedKey.startsWith(prefix)) {
          this.#persistedRegistryFingerprints.delete(cachedKey);
        }
      }
    }
    try {
      this.#store.upsertRegisteredAgentSync(
        metadata.tenantId,
        metadata.agentId,
        {
          ...(metadata.rawAgentId ? { rawAgentId: metadata.rawAgentId } : {}),
          ...(metadata.agentName ? { agentName: metadata.agentName } : {}),
          ...(metadata.agentInstructions !== undefined
            ? { agentInstructions: metadata.agentInstructions }
            : {}),
          ...(metadata.agentType ? { agentType: metadata.agentType } : {}),
          ...(metadata.ownerActorId
            ? { ownerActorId: metadata.ownerActorId }
            : {}),
          ...(metadata.computerId ? { computerId: metadata.computerId } : {}),
          ...(metadata.localModel ? { localModel: metadata.localModel } : {}),
        },
        new Date(this.#now()).toISOString(),
        {
          onCorruptQuarantined: (backupFilename) => {
            this.#logger.log(
              "warn",
              "soul_growth.registry_corrupt_quarantined",
              {
                tenant_id: metadata.tenantId,
                agent_id: metadata.agentId,
                backup_filename: backupFilename,
              },
            );
          },
        },
      );
      this.#persistedRegistryFingerprints.set(key, fingerprint);
    } catch (error) {
      this.#logger.log("warn", "soul_growth.registry_persist_failed", {
        tenant_id: metadata.tenantId,
        agent_id: metadata.agentId,
        symlink_violation: error instanceof SoulGrowthSymlinkError,
        error,
      });
    }
  }

  #hasInMemoryTenant(tenantId: string): boolean {
    for (const meta of this.#registeredAgents.values()) {
      if (meta.tenantId === tenantId) return true;
    }
    return false;
  }

  #isOwnedByOtherTenantLocal(tenantId: string, agentId: string): boolean {
    for (const meta of this.#registeredAgents.values()) {
      if (
        meta.tenantId !== tenantId &&
        (meta.agentId === agentId || meta.rawAgentId === agentId)
      ) {
        return true;
      }
    }
    try {
      return this.#store.isAgentOwnedByOtherTenantSync(tenantId, agentId);
    } catch (error) {
      this.#logger.log("warn", "soul_growth.authorization_scan_rejected", {
        tenant_id: tenantId,
        agent_id: agentId,
        symlink_violation: error instanceof SoulGrowthSymlinkError,
        error,
      });
      return false;
    }
  }

  #inspectLocalTenantAuthorization(tenantId: string): {
    readonly authorized: boolean;
    readonly rejected: boolean;
  } {
    if (this.#hasInMemoryTenant(tenantId)) {
      return { authorized: true, rejected: false };
    }
    try {
      return {
        authorized: this.#store.hasPersistedTenantSync(tenantId),
        rejected: false,
      };
    } catch (error) {
      this.#logger.log("warn", "soul_growth.authorization_disk_rejected", {
        tenant_id: tenantId,
        symlink_violation: error instanceof SoulGrowthSymlinkError,
        error,
      });
      return { authorized: false, rejected: true };
    }
  }

  #inspectLocalAgentAuthorization(
    tenantId: string,
    agentId: string,
  ): { readonly authorized: boolean; readonly rejected: boolean } {
    if (this.#registeredAgents.has(scopeKey(tenantId, agentId))) {
      return { authorized: true, rejected: false };
    }
    try {
      if (this.#store.hasPersistedAgentSync(tenantId, agentId)) {
        return { authorized: true, rejected: false };
      }
      if (agentId === "anotherme") {
        const tenantCheck = this.#inspectLocalTenantAuthorization(tenantId);
        return tenantCheck;
      }
      return { authorized: false, rejected: false };
    } catch (error) {
      this.#logger.log("warn", "soul_growth.authorization_disk_rejected", {
        tenant_id: tenantId,
        agent_id: agentId,
        symlink_violation: error instanceof SoulGrowthSymlinkError,
        error,
      });
      return { authorized: false, rejected: true };
    }
  }

  /**
   * Authorizes tenant-level config operations against live registrations and
   * validated persisted tenant state on disk. Fails closed (404) when the
   * tenant is unknown, corrupted, or symlinked.
   */
  authorizeTenant(rawTenantId: string): SoulGrowthAuthorizationResult {
    const tenantId = assertValidSoulGrowthTenantId(rawTenantId);
    if (this.#inspectLocalTenantAuthorization(tenantId).authorized) {
      return { authorized: true };
    }
    return {
      authorized: false,
      status: 404,
      code: "tenant_not_found",
      message: "Tenant is not registered for soul-growth",
    };
  }

  /**
   * Async tenant authorization used by HTTP routes; checks live registrations
   * and persisted disk state first, then falls back to an injected read-only
   * ownership resolver when present (failing closed on symlink violations or
   * resolver errors).
   */
  async resolveTenantAuthorization(
    rawTenantId: string,
  ): Promise<SoulGrowthAuthorizationResult> {
    const tenantId = assertValidSoulGrowthTenantId(rawTenantId);
    const local = this.#inspectLocalTenantAuthorization(tenantId);
    if (local.authorized) {
      return { authorized: true };
    }
    if (local.rejected) {
      return {
        authorized: false,
        status: 404,
        code: "tenant_not_found",
        message: "Tenant is not registered for soul-growth",
      };
    }
    if (this.#authorizationResolver) {
      try {
        if (this.#authorizationResolver.hasTenant) {
          if (
            (await this.#authorizationResolver.hasTenant(tenantId)) === true
          ) {
            return { authorized: true };
          }
        } else if (this.#authorizationResolver.checkTenantAgent) {
          const decision = normalizeOwnershipDecision(
            await this.#authorizationResolver.checkTenantAgent(
              tenantId,
              "anotherme",
            ),
          );
          if (decision.status === "authorized") {
            return { authorized: true };
          }
        }
      } catch (error) {
        this.#logger.log("warn", "soul_growth.authorization_resolver_failed", {
          tenant_id: tenantId,
          error,
        });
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
   * Strictly authorizes `(tenantId, agentId)` ownership against live
   * registrations and validated persisted disk state before reading, mutating,
   * or triggering reflection. Returns 403 when `agentId` is owned by another
   * tenant, or 404 when `(tenantId, agentId)` is unknown.
   */
  authorizeTenantAgent(
    rawTenantId: string,
    rawAgentId: string,
  ): SoulGrowthAuthorizationResult {
    const tenantId = assertValidSoulGrowthTenantId(rawTenantId);
    const agentId = assertValidSoulGrowthAgentId(rawAgentId);
    const local = this.#inspectLocalAgentAuthorization(tenantId, agentId);
    if (local.authorized) {
      return { authorized: true };
    }
    if (local.rejected) {
      return {
        authorized: false,
        status: 404,
        code: "agent_not_found",
        message: "Agent is not registered for this tenant",
      };
    }
    if (this.#isOwnedByOtherTenantLocal(tenantId, agentId)) {
      return {
        authorized: false,
        status: 403,
        code: "forbidden",
        message: "Cross-tenant soul-growth access denied",
      };
    }
    return {
      authorized: false,
      status: 404,
      code: "agent_not_found",
      message: "Agent is not registered for this tenant",
    };
  }

  /**
   * Async agent authorization used by HTTP routes; combines live registrations,
   * persisted disk ownership, cross-tenant conflict detection, and any
   * injected read-only ownership resolver while failing closed on errors.
   */
  async resolveTenantAgentAuthorization(
    rawTenantId: string,
    rawAgentId: string,
  ): Promise<SoulGrowthAuthorizationResult> {
    const tenantId = assertValidSoulGrowthTenantId(rawTenantId);
    const agentId = assertValidSoulGrowthAgentId(rawAgentId);
    const local = this.#inspectLocalAgentAuthorization(tenantId, agentId);
    if (local.authorized) {
      return { authorized: true };
    }
    if (local.rejected) {
      return {
        authorized: false,
        status: 404,
        code: "agent_not_found",
        message: "Agent is not registered for this tenant",
      };
    }

    const ownedByOther = this.#isOwnedByOtherTenantLocal(tenantId, agentId);
    // Helper IDs already owned by another tenant on disk or in memory are
    // strictly rejected regardless of any external resolver.
    if (agentId !== "anotherme" && ownedByOther) {
      return {
        authorized: false,
        status: 403,
        code: "forbidden",
        message: "Cross-tenant soul-growth access denied",
      };
    }

    if (this.#authorizationResolver) {
      try {
        if (this.#authorizationResolver.checkTenantAgent) {
          const decision = normalizeOwnershipDecision(
            await this.#authorizationResolver.checkTenantAgent(
              tenantId,
              agentId,
            ),
          );
          if (decision.status === "authorized") {
            return { authorized: true };
          }
          if (decision.status === "forbidden") {
            return {
              authorized: false,
              status: 403,
              code: "forbidden",
              message: "Cross-tenant soul-growth access denied",
            };
          }
        }
        if (
          agentId === "anotherme" &&
          this.#authorizationResolver.hasTenant &&
          (await this.#authorizationResolver.hasTenant(tenantId)) === true
        ) {
          return { authorized: true };
        }
      } catch (error) {
        this.#logger.log("warn", "soul_growth.authorization_resolver_failed", {
          tenant_id: tenantId,
          agent_id: agentId,
          error,
        });
      }
    }

    if (ownedByOther) {
      return {
        authorized: false,
        status: 403,
        code: "forbidden",
        message: "Cross-tenant soul-growth access denied",
      };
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
    if (this.#inFlightPromise) return { status: "busy" };
    return this.#enqueueReflection(() => this.#scanAndReflect());
  }

  // Reserve the entire operation before any async reads. Each manual caller
  // waits for its immediate predecessor, including after a failed attempt.
  #enqueueReflection<T>(run: () => Promise<T>): Promise<T> {
    const previous = this.#inFlightPromise ?? Promise.resolve();
    const task = previous.then(run, run).finally(() => {
      if (this.#inFlightPromise === task) this.#inFlightPromise = undefined;
    });
    this.#inFlightPromise = task;
    return task;
  }

  async #scanAndReflect(): Promise<SoulGrowthTickResult> {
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

      const result = await this.#executeReflection(
        scope.tenantId,
        scope.agentId,
        "scheduled",
      );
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
    return this.#enqueueReflection(() =>
      this.#executeReflection(tenantId, agentId, "manual"),
    );
  }

  #hasReadyLocalModel(tenantId: string, agentId: string): boolean {
    if (this.#hasReadyLocalModelOverride) {
      return this.#hasReadyLocalModelOverride(agentId, tenantId);
    }
    if (
      isLocalRuntimeYielded(this.#hybridRouterBridge) ||
      isLocalRuntimeExplicitlyUnavailable(this.#hybridRouterBridge)
    ) {
      return false;
    }
    const meta = this.#getAgentMetadata(tenantId, agentId);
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
    const meta = this.#getAgentMetadata(tenantId, agentId);
    if (!meta?.computerId || !this.#getLocalModelsSnapshot) {
      return false;
    }
    const snapshot = this.#getLocalModelsSnapshot(meta.computerId);
    if (!snapshot?.available) return false;
    if (hasLoadedLocalModelInSnapshot(snapshot)) return false;
    return isLocalPiModelWakeableStandby(snapshot, meta.localModel);
  }

  async #hydrateAgentMetadataForReflection(
    tenantId: string,
    agentId: string,
    airgap: boolean,
  ): Promise<SoulGrowthRegisteredAgent | undefined> {
    const existing = this.#getAgentMetadata(tenantId, agentId);
    if (airgap || !this.#authorizationResolver) {
      return existing;
    }

    let resolved: SoulGrowthResolvedAgentMetadata | undefined;
    try {
      if (this.#authorizationResolver.resolveAgentMetadata) {
        resolved = await this.#authorizationResolver.resolveAgentMetadata(
          tenantId,
          agentId,
        );
      } else if (this.#authorizationResolver.checkTenantAgent) {
        const decision = normalizeOwnershipDecision(
          await this.#authorizationResolver.checkTenantAgent(tenantId, agentId),
        );
        if (decision.status === "authorized") {
          resolved = decision.metadata;
        }
      }
    } catch (error) {
      this.#logger.log("warn", "soul_growth.metadata_hydration_failed", {
        tenant_id: tenantId,
        agent_id: agentId,
        error,
      });
      return existing;
    }

    if (!resolved) {
      return existing;
    }

    const key = scopeKey(tenantId, agentId);
    const merged = mergeRegisteredAgent(
      existing,
      {
        tenantId,
        agentId,
        ...resolved,
      },
      tenantId,
      agentId,
    );
    this.#registeredAgents.set(key, merged);
    this.#persistRegisteredAgentSync(key, merged);
    return merged;
  }

  #buildModelTarget(
    tenantId: string,
    agentId: string,
    airgap: boolean,
    metaOverride?: SoulGrowthRegisteredAgent,
  ): ModelTarget {
    const meta = metaOverride ?? this.#getAgentMetadata(tenantId, agentId);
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
    const meta = await this.#hydrateAgentMetadataForReflection(
      tenantId,
      agentId,
      airgap,
    );
    if (typeof meta?.agentInstructions !== "string") {
      const errorMessage =
        "Agent instructions are unavailable; refusing reflection without boundary guardrails";
      await this.#store.updateAgentState(tenantId, agentId, {
        lastRunAt: nowIso,
        outcome: "failed",
        error: errorMessage,
      });
      this.#logger.log("warn", "soul_growth.missing_guardrail_instructions", {
        tenant_id: tenantId,
        agent_id: agentId,
        mode,
      });
      return {
        outcome: "failed",
        error: errorMessage,
        status: await this.getStatus(tenantId, agentId),
      };
    }

    const prompt = buildReflectionPrompt({
      agentName: meta.agentName,
      agentInstructions: meta.agentInstructions,
      existingTraits: beforeDoc.traits,
      recentMessages: unread.messages,
    });

    try {
      const target = this.#buildModelTarget(tenantId, agentId, airgap, meta);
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
