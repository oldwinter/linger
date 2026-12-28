import type {
  AgentRunnerSnapshot,
  RuntimeConfig,
} from "@linger/wire-contracts/runner-gateway/types";
import {
  AgentRunnerDesiredState,
  AgentRunnerDesiredStateError,
  agentRunnerKey,
  type AgentRunnerDesiredRecord,
  type AgentRunnerOutcome,
  type AgentRunnerPlacement,
} from "./agent-runner-desired-state.js";
import { AgentRunnerConnectionReconciliation } from "./agent-runner-reconciliation.js";
import {
  findRuntimeModel,
  LocalAgentRunnerReadinessError,
  resolveSupportedReasoningEffort,
  type LocalPlacementRequirement,
  type LocalRuntimeModelCatalog,
} from "./local-computer-management.js";
import {
  runtimeRegistrationId,
  type RunnerPlacement,
} from "./local-computer-registry.js";
import type {
  AgentRunnerStateWaiter,
  ConnectedRunner,
  LocalAgentRunnerOptions,
  RunnerGatewayContext,
  RunnerGatewayControllers,
} from "./runner-gateway-context.js";
import {
  RunnerGatewayError,
  RunnerGatewayProtocolError,
} from "./runner-operation.js";
import { mergeAgentRunnerSnapshots } from "./runner-connections.js";
import { logAgentEvent } from "../observability/agent-log.js";

interface AuthoritativeAgentPlacement {
  readonly ownerComputerId: string | undefined;
  readonly minRevision: number;
  readonly deleted: boolean;
  readonly placement?: RunnerPlacement;
}

interface InFlightConnectToken {
  readonly computerId: string;
  readonly helloRevisions: ReadonlyMap<string, number>;
  readonly minRevisionByAgent: Map<string, number>;
}

/**
 * Keeps each connected Computer's Agent Runners on the placement TeamHub's
 * registration rows name. A Computer's Runners are computed when it connects;
 * a Run, a registration change or a deletion adjusts the connected
 * Computers. A Computer that is not connected learns of a move or deletion
 * when it connects again.
 */
export class AgentRunnerLifecycle {
  readonly #agentRunners = new AgentRunnerDesiredState();

  readonly #rawPlacements = new Map<string, Map<string, RunnerPlacement>>();

  readonly #agentRunnerStateWaiters = new Map<
    string,
    Set<AgentRunnerStateWaiter>
  >();

  readonly #agentMutationTails = new Map<string, Promise<void>>();

  readonly #inFlightConnects = new Set<InFlightConnectToken>();

  readonly #authoritativePlacements = new Map<
    string,
    AuthoritativeAgentPlacement
  >();

  constructor(
    private readonly context: RunnerGatewayContext,
    private readonly owners: Pick<
      RunnerGatewayControllers,
      "cli" | "connections" | "operations" | "preparation"
    >,
  ) {}

  /** Read current authority without creating, moving or waiting for a Runner. */
  readReadyLocalAgentRunnerRevision(options: LocalAgentRunnerOptions): number {
    options.signal?.throwIfAborted();
    this.owners
      .connections()
      .requireLocalPlacement(
        options.placement,
        options.modelId,
        options.reasoningEffort,
      );
    if (
      this.owners.connections().getConnection(options.placement.computerId)
        ?.agentRunnerHandshake
    ) {
      throw new LocalAgentRunnerReadinessError();
    }
    const placement = this.#runnerPlacement(
      options.agentId,
      options.placement,
      {
        type: options.placement.runtimeType,
        model: options.modelId,
        ...(options.reasoningEffort
          ? { reasoning_effort: options.reasoningEffort }
          : {}),
      },
    );
    const record = this.#agentRunners.assertOperation(placement);
    if (
      record.registrationId !== placement.registrationId ||
      record.assignmentRevision !== placement.assignmentRevision
    ) {
      throw new AgentRunnerDesiredStateError(
        "Agent Runner assignment does not match History",
      );
    }
    return record.runnerRevision;
  }

  async ensureReadyLocalAgentRunner(
    options: LocalAgentRunnerOptions,
  ): Promise<number> {
    options.signal?.throwIfAborted();
    return this.runAgentMutation(options.agentId, async () => {
      const computerId = options.placement.computerId;
      const connection = this.owners.connections().getConnection(computerId);
      if (!connection?.connected) {
        throw new LocalAgentRunnerReadinessError("Local Computer disconnected");
      }
      await this.owners
        .connections()
        .awaitInitialRuntimeDiagnostics(
          computerId,
          options.signal,
          options.placement.runtimeType,
        );
      options.signal?.throwIfAborted();
      if (!this.#isSameConnectedInstance(computerId, connection)) {
        throw new LocalAgentRunnerReadinessError("Local Computer disconnected");
      }
      const timeoutMs = this.context.agentRunnerReadyTimeoutMs;
      if (connection.agentRunnerHandshake) {
        // Never bind to the previous connection's record while welcome is in flight.
        // The readiness budget starts after handshake and diagnostics synchronization.
        await waitForHandshake(
          connection.agentRunnerHandshake,
          timeoutMs,
          options.signal,
        );
        options.signal?.throwIfAborted();
      }
      if (!this.#isActiveTargetConnection(computerId, connection)) {
        throw new LocalAgentRunnerReadinessError("Local Computer disconnected");
      }
      this.owners
        .connections()
        .requireLocalPlacement(
          options.placement,
          options.modelId,
          options.reasoningEffort,
        );
      await this.#leaveOtherComputers(
        options.agentId,
        computerId,
        options.placement.assignmentRevision,
      );
      options.signal?.throwIfAborted();
      // Target computer may have disconnected or reconnected to a newer epoch
      // (possibly mid-welcome) while awaiting removal on another computer.
      // Bail out cleanly so the replacement connection's handshake drives ensure.
      if (!this.#isActiveTargetConnection(computerId, connection)) {
        throw new LocalAgentRunnerReadinessError("Local Computer disconnected");
      }
      this.#setRawPlacement(options.placement.computerId, {
        agentId: options.agentId,
        tenantId: options.placement.tenantId,
        ownerActorId: options.placement.ownerActorId,
        runtimeType: options.placement.runtimeType,
        model: options.modelId,
        ...(options.reasoningEffort
          ? { reasoningEffort: options.reasoningEffort }
          : {}),
        workspaceGrantId: options.placement.workspaceGrantId,
        assignmentRevision: options.placement.assignmentRevision,
      });
      const { changed, record } = this.#agentRunners.ensure(
        this.#runnerPlacement(options.agentId, options.placement, {
          type: options.placement.runtimeType,
          model: options.modelId,
          ...(options.reasoningEffort
            ? { reasoning_effort: options.reasoningEffort }
            : {}),
        }),
      );
      await this.#ensureAndWaitForReady(
        record,
        changed,
        timeoutMs,
        options.signal,
        connection,
      );
      options.signal?.throwIfAborted();
      if (
        !this.#isActiveTargetConnection(record.computerId, connection) ||
        this.#agentRunners.observedState(record).state !== "matched"
      ) {
        throw new LocalAgentRunnerReadinessError(
          "Local Agent Runner was superseded",
        );
      }
      return record.runnerRevision;
    });
  }

  /**
   * TeamHub changed the Agent's registration row. The Runner on a Computer it
   * left is removed now when that Computer is connected, and at its next
   * connection otherwise; the new placement is ensured at the next Run.
   */
  async noteAgentPlacement(agentId: string, computerId: string): Promise<void> {
    await this.runAgentMutation(agentId, async () => {
      await this.#leaveOtherComputers(agentId, computerId);
    });
  }

  /** Removes every Runner of a revoked Agent from its connected Computers. */
  async finalizeDeletedLocalAgentRunner(agentId: string): Promise<void> {
    await this.runAgentMutation(agentId, () =>
      this.#leaveOtherComputers(agentId, undefined),
    );
  }

  async #leaveOtherComputers(
    agentId: string,
    computerId: string | undefined,
    explicitAssignmentRevision?: number,
  ): Promise<void> {
    // Synchronously record the monotonic revision / deletion tombstone and
    // update pre-existing in-flight connect tokens for other computers before
    // awaiting any outbound removal write, so an older blocked removal can
    // never retroactively poison a newer connect token carrying a higher
    // authoritative assignmentRevision.
    this.#recordAuthoritativeMutation(
      agentId,
      computerId,
      explicitAssignmentRevision,
    );
    this.#deleteRawPlacement(agentId, computerId);
    for (const record of this.#agentRunners.recordsForAgent(agentId)) {
      if (record.computerId === computerId) continue;
      const otherConnection = this.owners
        .connections()
        .getConnection(record.computerId);
      if (!otherConnection?.connected) {
        this.#agentRunners.forget(record);
        continue;
      }
      if (!this.#isActiveTargetConnection(record.computerId, otherConnection)) {
        // Other computer is still in its pre-start welcome/snapshot window:
        // clear the stale desired record without emitting a premature command;
        // its in-flight connect token filters out stale revisions before
        // start() reconciles hello.agent_runners into an authoritative remove.
        this.#agentRunners.forget(record);
        this.owners.operations().wakeCapacityWaiters();
        continue;
      }
      const removal = this.#agentRunners.remove(record);
      this.owners.operations().wakeCapacityWaiters();
      if (removal) await this.#apply(removal, otherConnection);
    }
  }

  /**
   * Registers an in-flight Computer connection handshake before its initial
   * placement snapshot is fetched from TeamHub so concurrent delete,
   * noteAgentPlacement, migration, or same-computer revision upgrades during
   * connect(), welcome, or registration.snapshot are reconciled monotonically
   * by assignmentRevision rather than rolling back or dropping valid revisions.
   */
  beginConnectionPlacements(
    computerId: string,
    reportedSnapshots: readonly AgentRunnerSnapshot[] = [],
  ): InFlightConnectToken {
    const helloRevisions = new Map<string, number>();
    for (const snapshot of reportedSnapshots) {
      if (
        "assignment_revision" in snapshot &&
        typeof snapshot.assignment_revision === "number"
      ) {
        const previous = helloRevisions.get(snapshot.agent_id) ?? 0;
        if (snapshot.assignment_revision > previous) {
          helloRevisions.set(snapshot.agent_id, snapshot.assignment_revision);
        }
      }
    }
    const token: InFlightConnectToken = {
      computerId,
      helloRevisions,
      minRevisionByAgent: new Map(),
    };
    this.#inFlightConnects.add(token);
    return token;
  }

  endConnectionPlacements(token: InFlightConnectToken): void {
    this.#inFlightConnects.delete(token);
  }

  #recordAuthoritativeMutation(
    agentId: string,
    keepComputerId: string | undefined,
    explicitAssignmentRevision?: number,
  ): void {
    const previous = this.#authoritativePlacements.get(agentId);
    if (keepComputerId === undefined) {
      // Deletion tombstone: reject any snapshot at or below the deleted
      // revision and reject all pre-existing in-flight connect snapshots.
      this.#authoritativePlacements.set(agentId, {
        ownerComputerId: undefined,
        minRevision: previous?.minRevision ?? 0,
        deleted: true,
      });
      for (const pending of this.#inFlightConnects) {
        pending.minRevisionByAgent.set(agentId, Number.POSITIVE_INFINITY);
      }
      return;
    }

    if (explicitAssignmentRevision !== undefined) {
      if (previous && explicitAssignmentRevision < previous.minRevision) {
        return;
      }
      const keepExistingPlacement =
        previous &&
        !previous.deleted &&
        previous.ownerComputerId === keepComputerId &&
        previous.placement &&
        previous.placement.assignmentRevision === explicitAssignmentRevision
          ? previous.placement
          : undefined;
      this.#authoritativePlacements.set(agentId, {
        ownerComputerId: keepComputerId,
        minRevision: explicitAssignmentRevision,
        deleted: false,
        ...(keepExistingPlacement ? { placement: keepExistingPlacement } : {}),
      });
      // Another computer cannot legally hold this agent again until a strictly
      // higher assignmentRevision than the one now owned by keepComputerId.
      const requiredOtherMin = explicitAssignmentRevision + 1;
      for (const pending of this.#inFlightConnects) {
        if (pending.computerId !== keepComputerId) {
          const existingMin = pending.minRevisionByAgent.get(agentId) ?? 0;
          if (requiredOtherMin > existingMin) {
            pending.minRevisionByAgent.set(agentId, requiredOtherMin);
          }
        }
      }
      return;
    }

    // noteAgentPlacement(agentId, keepComputerId) without explicit revision:
    // advance minRevision when ownership changes or clears a tombstone, while
    // keeping idempotent duplicate notifications for the same owner stable.
    const nextMin =
      previous === undefined
        ? 1
        : previous.deleted || previous.ownerComputerId !== keepComputerId
          ? previous.minRevision + 1
          : previous.minRevision;
    const keepExistingPlacement =
      previous &&
      !previous.deleted &&
      previous.ownerComputerId === keepComputerId &&
      previous.placement &&
      previous.placement.assignmentRevision >= nextMin
        ? previous.placement
        : undefined;
    this.#authoritativePlacements.set(agentId, {
      ownerComputerId: keepComputerId,
      minRevision: nextMin,
      deleted: false,
      ...(keepExistingPlacement ? { placement: keepExistingPlacement } : {}),
    });
    for (const pending of this.#inFlightConnects) {
      if (pending.computerId !== keepComputerId) {
        const helloRev = pending.helloRevisions.get(agentId) ?? 0;
        const requiredOtherMin = Math.max(nextMin, helloRev + 1);
        const existingMin = pending.minRevisionByAgent.get(agentId) ?? 0;
        if (requiredOtherMin > existingMin) {
          pending.minRevisionByAgent.set(agentId, requiredOtherMin);
        }
      }
    }
  }

  #reconcileConnectPlacement(
    computerId: string,
    placement: RunnerPlacement,
    connectToken?: InFlightConnectToken,
  ): RunnerPlacement | undefined {
    const tokenMin = connectToken?.minRevisionByAgent.get(placement.agentId);
    const state = this.#authoritativePlacements.get(placement.agentId);
    const rev = placement.assignmentRevision;

    const authoritativeSameComputerPlacement = ():
      | RunnerPlacement
      | undefined =>
      state &&
      !state.deleted &&
      state.ownerComputerId === computerId &&
      state.placement &&
      state.placement.assignmentRevision >= (tokenMin ?? 0)
        ? state.placement
        : undefined;

    if (tokenMin !== undefined && rev < tokenMin) {
      return authoritativeSameComputerPlacement();
    }

    if (!state || rev > state.minRevision) {
      this.#authoritativePlacements.set(placement.agentId, {
        ownerComputerId: computerId,
        minRevision: rev,
        deleted: false,
        placement,
      });
      return placement;
    }

    if (rev === state.minRevision) {
      if (!state.deleted && state.ownerComputerId === computerId) {
        this.#authoritativePlacements.set(placement.agentId, {
          ownerComputerId: computerId,
          minRevision: rev,
          deleted: false,
          placement,
        });
        return placement;
      }
      return undefined;
    }

    // rev < state.minRevision: stale connect snapshot; preserve any newer
    // authoritative placement already active on this same computer so we never
    // roll back assignmentRevision, and filter out stale moved/deleted ones.
    return authoritativeSameComputerPlacement();
  }

  /**
   * The Runners a connecting Computer should hold, from the Agents TeamHub
   * places on it. A placement whose model the Computer cannot run is left out;
   * its next Run reports the model error.
   */
  connectionPlacements(
    computerId: string,
    placements: readonly RunnerPlacement[],
    connectToken?: InFlightConnectToken,
  ): AgentRunnerPlacement[] {
    if (connectToken) {
      this.#inFlightConnects.delete(connectToken);
    }
    const activePlacements: RunnerPlacement[] = [];
    for (const placement of placements) {
      const reconciled = this.#reconcileConnectPlacement(
        computerId,
        placement,
        connectToken,
      );
      if (reconciled) activePlacements.push(reconciled);
    }
    if (activePlacements.length === 0) {
      this.#rawPlacements.delete(computerId);
    } else {
      this.#rawPlacements.set(
        computerId,
        new Map(
          activePlacements.map((placement) => [placement.agentId, placement]),
        ),
      );
    }
    const connection = this.owners.connections().getConnection(computerId);
    const awaitingInitialDiagnostics = Boolean(
      connection?.awaitingInitialRuntimeDiagnosticsSync,
    );
    return activePlacements.flatMap((placement) => {
      // Keep raw TeamHub placements for runtimes that are still backfilling
      // diagnostics while allowing already execution-ready runtimes to
      // reconcile immediately without waiting on unrelated backfilling runtimes.
      if (
        awaitingInitialDiagnostics &&
        !this.owners
          .connections()
          .isInitialRuntimeDiagnosticsReady(computerId, placement.runtimeType)
      ) {
        return [];
      }
      const resolved = this.#tryResolveRawPlacement(computerId, placement, {
        suppressUnavailableWarning: awaitingInitialDiagnostics,
      });
      return resolved ? [resolved] : [];
    });
  }

  /**
   * Synchronously records reported Runner snapshots and their runner_revision
   * floors before a diagnostics frame publishes its updated model catalog or
   * awaits registry I/O, preventing concurrent ensureReadyLocalAgentRunner
   * calls from issuing stale runner_revision=1 commands.
   */
  rememberReportedSnapshots(
    computerId: string,
    reportedSnapshots: readonly AgentRunnerSnapshot[],
  ): void {
    for (const snapshot of reportedSnapshots) {
      this.#agentRunners.rememberReportedSnapshot(computerId, snapshot);
    }
  }

  /**
   * Re-resolves tracked unresolved placements against a Computer's updated
   * runtime model catalog and reconciles any Runner whose effective config
   * changed (for example restoring dynamic reasoning efforts or adopting DSH
   * Runners withheld from `runner.hello` once post-welcome diagnostics arrive).
   */
  async refreshComputerPlacements(
    computerId: string,
    reportedSnapshots?: readonly AgentRunnerSnapshot[],
    expectedConnection?: ConnectedRunner,
  ): Promise<void> {
    const connections = this.owners.connections();
    const resolveActiveConnection = (): ConnectedRunner | undefined => {
      const live = connections.getConnection(computerId);
      if (!live?.connected) return undefined;
      if (
        expectedConnection !== undefined &&
        (live !== expectedConnection ||
          live.connectionEpoch !== expectedConnection.connectionEpoch)
      ) {
        return undefined;
      }
      if (
        typeof connections.isReconciliationStarted === "function" &&
        !connections.isReconciliationStarted(live)
      ) {
        return undefined;
      }
      return live;
    };
    const connection = resolveActiveConnection();
    if (!connection) return;
    if (connection.awaitingPostWelcomeDshSync) {
      connection.pendingPlacementRefresh = true;
      if (reportedSnapshots !== undefined && reportedSnapshots.length > 0) {
        connection.pendingPlacementSnapshots = mergeAgentRunnerSnapshots(
          connection.pendingPlacementSnapshots,
          reportedSnapshots,
        );
      }
      return;
    }
    const awaitingInitialDiagnostics = Boolean(
      connection.awaitingInitialRuntimeDiagnosticsSync,
    );
    if (awaitingInitialDiagnostics) {
      connection.pendingPlacementRefresh = true;
      if (reportedSnapshots !== undefined && reportedSnapshots.length > 0) {
        connection.pendingPlacementSnapshots = mergeAgentRunnerSnapshots(
          connection.pendingPlacementSnapshots,
          reportedSnapshots,
        );
      }
    }
    const reportedByKey = new Map<string, AgentRunnerSnapshot>(
      (reportedSnapshots ?? []).map((snapshot) => [
        agentRunnerKey({
          computerId,
          tenantId: snapshot.tenant_id,
          agentId: snapshot.agent_id,
        }),
        snapshot,
      ]),
    );
    const toApply: AgentRunnerDesiredRecord[] = [];
    const tracked = this.#rawPlacements.get(computerId);
    if (tracked && tracked.size > 0) {
      for (const [agentId, placement] of [...tracked.entries()]) {
        if (this.#rawPlacements.get(computerId)?.get(agentId) !== placement) {
          continue;
        }
        if (resolveActiveConnection() !== connection) {
          return;
        }
        const key = agentRunnerKey({
          computerId,
          tenantId: placement.tenantId,
          agentId: placement.agentId,
        });
        const reported = reportedByKey.get(key);
        reportedByKey.delete(key);
        if (
          awaitingInitialDiagnostics &&
          !connections.isInitialRuntimeDiagnosticsReady(
            computerId,
            placement.runtimeType,
          )
        ) {
          if (reported) {
            this.#agentRunners.rememberReportedSnapshot(computerId, reported);
          }
          continue;
        }
        const resolved = this.#tryResolveRawPlacement(computerId, placement, {
          suppressUnavailableWarning: awaitingInitialDiagnostics,
        });
        if (!resolved) {
          if (reported) {
            this.#agentRunners.rememberReportedSnapshot(computerId, reported);
          }
          continue;
        }
        const { changed, adopted, record } = this.#agentRunners.adoptOrEnsure(
          resolved,
          reported,
        );
        if (adopted) {
          for (const waiter of this.#agentRunnerStateWaiters.get(key) ?? []) {
            if (waiter.runnerRevision === record.runnerRevision) {
              this.#finishAgentRunnerStateWaiter(key, waiter, undefined);
            }
          }
          continue;
        }
        if (changed) {
          for (const waiter of this.#agentRunnerStateWaiters.get(key) ?? []) {
            this.#finishAgentRunnerStateWaiter(
              key,
              waiter,
              new LocalAgentRunnerReadinessError(
                "Local Agent Runner was superseded",
              ),
            );
          }
          toApply.push(record);
        }
      }
    }
    for (const record of toApply) {
      if (resolveActiveConnection() !== connection) {
        return;
      }
      await this.#apply(record, connection);
    }
    if (awaitingInitialDiagnostics) {
      return;
    }
    for (const snapshot of reportedByKey.values()) {
      if (resolveActiveConnection() !== connection) {
        return;
      }
      if (
        this.hasAssignedPlacement(
          computerId,
          snapshot.tenant_id,
          snapshot.agent_id,
        )
      ) {
        this.#agentRunners.rememberReportedSnapshot(computerId, snapshot);
        continue;
      }
      const removal = this.#agentRunners.removeReported(computerId, snapshot);
      if (removal) {
        await this.#apply(removal, connection);
      }
    }
  }

  #setRawPlacement(computerId: string, placement: RunnerPlacement): void {
    const previous = this.#authoritativePlacements.get(placement.agentId);
    if (
      !previous ||
      placement.assignmentRevision > previous.minRevision ||
      (placement.assignmentRevision === previous.minRevision &&
        (previous.deleted || previous.ownerComputerId === computerId))
    ) {
      this.#authoritativePlacements.set(placement.agentId, {
        ownerComputerId: computerId,
        minRevision: placement.assignmentRevision,
        deleted: false,
        placement,
      });
    }
    let placements = this.#rawPlacements.get(computerId);
    if (!placements) {
      placements = new Map();
      this.#rawPlacements.set(computerId, placements);
    }
    placements.set(placement.agentId, placement);
  }

  #deleteRawPlacement(
    agentId: string,
    keepComputerId: string | undefined,
  ): void {
    for (const [trackedComputerId, placements] of this.#rawPlacements) {
      if (trackedComputerId === keepComputerId) continue;
      placements.delete(agentId);
      if (placements.size === 0) {
        this.#rawPlacements.delete(trackedComputerId);
      }
    }
  }

  #tryResolveRawPlacement(
    computerId: string,
    placement: RunnerPlacement,
    options?: { readonly suppressUnavailableWarning?: boolean },
  ): AgentRunnerPlacement | undefined {
    try {
      return this.#runnerPlacement(
        placement.agentId,
        {
          type: "local",
          tenantId: placement.tenantId,
          ownerActorId: placement.ownerActorId,
          computerId,
          runtimeType: placement.runtimeType,
          workspaceGrantId: placement.workspaceGrantId,
          assignmentRevision: placement.assignmentRevision,
        },
        {
          type: placement.runtimeType,
          model: placement.model,
          ...(placement.reasoningEffort
            ? { reasoning_effort: placement.reasoningEffort }
            : {}),
        },
      );
    } catch (error) {
      if (!options?.suppressUnavailableWarning) {
        logAgentEvent("warn", "runner.placement.unavailable", {
          computerId,
          agentId: placement.agentId,
          error,
        });
      }
      return undefined;
    }
  }

  #runnerPlacement(
    agentId: string,
    placement: LocalPlacementRequirement,
    runtime: RuntimeConfig,
  ): AgentRunnerPlacement {
    return {
      computerId: placement.computerId,
      tenantId: placement.tenantId,
      agentId,
      runtime: resolveRuntimeConfig(
        runtime,
        this.owners
          .preparation()
          .runtimeModelsForComputer(placement.computerId),
      ),
      workspaceGrantId: placement.workspaceGrantId,
      registrationId: runtimeRegistrationId(placement, placement.runtimeType),
      assignmentRevision: placement.assignmentRevision,
    };
  }

  #isSameConnectedInstance(
    computerId: string,
    expectedConnection: ConnectedRunner,
  ): boolean {
    const live = this.owners.connections().getConnection(computerId);
    return (
      expectedConnection.connected &&
      live?.connected === true &&
      live === expectedConnection &&
      live.connectionEpoch === expectedConnection.connectionEpoch
    );
  }

  #isActiveTargetConnection(
    computerId: string,
    expectedConnection: ConnectedRunner,
  ): boolean {
    if (!this.#isSameConnectedInstance(computerId, expectedConnection)) {
      return false;
    }
    const connections = this.owners.connections();
    if (
      typeof connections.isReconciliationStarted === "function" &&
      !connections.isReconciliationStarted(expectedConnection)
    ) {
      return false;
    }
    return true;
  }

  async #apply(
    record: AgentRunnerDesiredRecord,
    expectedConnection?: ConnectedRunner,
  ): Promise<void> {
    const connections = this.owners.connections();
    const connection = connections.getConnection(record.computerId);
    if (!connection?.connected) return;
    if (
      expectedConnection !== undefined &&
      !this.#isSameConnectedInstance(record.computerId, expectedConnection)
    ) {
      return;
    }
    if (
      typeof connections.isReconciliationStarted === "function" &&
      !connections.isReconciliationStarted(connection)
    ) {
      return;
    }
    try {
      await connection.agentRunnerReconciliation.apply(record);
    } catch (error) {
      // The next connection computes the Computer's Runners again.
      this.owners.connections().disconnect(connection);
      throw error;
    }
  }

  async runAgentMutation<T>(
    agentId: string,
    operation: () => Promise<T>,
  ): Promise<T> {
    const previous = this.#agentMutationTails.get(agentId);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const current = (previous ?? Promise.resolve())
      .catch(() => undefined)
      .then(() => gate);
    this.#agentMutationTails.set(agentId, current);
    await previous?.catch(() => undefined);
    try {
      return await operation();
    } finally {
      release();
      if (this.#agentMutationTails.get(agentId) === current) {
        this.#agentMutationTails.delete(agentId);
      }
    }
  }

  async receiveAgentRunnerOutcome(
    connection: ConnectedRunner,
    outcome: AgentRunnerOutcome,
  ): Promise<void> {
    this.owners.cli().observeAgentRunnerOutcome(connection, outcome);
    try {
      await connection.agentRunnerReconciliation.receive(outcome);
      if (this.#isSameConnectedInstance(outcome.runner_id, connection)) {
        this.#settleAgentRunnerStateWaiters(outcome);
        this.context.runtimeDiagnosticsWaiters.notify(
          connection.runnerId,
          connection.connectionEpoch,
        );
      }
    } catch (error) {
      if (error instanceof AgentRunnerDesiredStateError) {
        throw new RunnerGatewayProtocolError(error.message);
      }
      throw error;
    }
  }

  #ensureAndWaitForReady(
    record: AgentRunnerDesiredRecord,
    changed: boolean,
    timeoutMs: number,
    signal?: AbortSignal,
    expectedConnection?: ConnectedRunner,
  ): Promise<void> {
    signal?.throwIfAborted();
    const runnerRevision = record.runnerRevision;
    const observed = this.#agentRunners.observedState(record);
    if (observed.state === "matched") return Promise.resolve();
    if (observed.state === "failed") {
      return Promise.reject(
        new LocalAgentRunnerReadinessError(observed.message),
      );
    }
    return new Promise<void>((resolve, reject) => {
      const key = agentRunnerKey(record);
      const waiters = this.#agentRunnerStateWaiters.get(key) ?? new Set();
      const onAbort = signal
        ? () => {
            const reason =
              signal.reason instanceof Error
                ? signal.reason
                : new DOMException(
                    "Local Agent Runner readiness cancelled",
                    "AbortError",
                  );
            this.#finishAgentRunnerStateWaiter(key, waiter, reason);
          }
        : undefined;
      const waiter: AgentRunnerStateWaiter = {
        runnerRevision,
        resolve,
        reject,
        timer: setTimeout(() => {
          this.#finishAgentRunnerStateWaiter(
            key,
            waiter,
            new LocalAgentRunnerReadinessError(),
          );
        }, timeoutMs),
        ...(signal ? { signal } : {}),
        ...(onAbort ? { onAbort } : {}),
      };
      waiters.add(waiter);
      this.#agentRunnerStateWaiters.set(key, waiters);
      signal?.addEventListener("abort", onAbort!, { once: true });
      if (signal?.aborted) {
        onAbort!();
        return;
      }
      // Register before sending. A valid outcome confirms delivery even if
      // the write callback stalls. A failed write disconnects its own peer.
      if (changed) void this.#apply(record, expectedConnection).catch(reject);
    });
  }

  #settleAgentRunnerStateWaiters(outcome: AgentRunnerOutcome): void {
    const key = agentRunnerKey({
      computerId: outcome.runner_id,
      tenantId: outcome.tenant_id,
      agentId: outcome.agent_id,
    });
    const waiters = this.#agentRunnerStateWaiters.get(key);
    if (!waiters) return;
    for (const waiter of [...waiters]) {
      if (waiter.runnerRevision !== outcome.runner_revision) continue;
      if (outcome.state === "ready") {
        this.#finishAgentRunnerStateWaiter(key, waiter, undefined);
      } else if (outcome.state === "failed") {
        this.#finishAgentRunnerStateWaiter(
          key,
          waiter,
          new LocalAgentRunnerReadinessError(outcome.error.message),
        );
      }
    }
  }

  #finishAgentRunnerStateWaiter(
    key: string,
    waiter: AgentRunnerStateWaiter,
    error: Error | undefined,
  ): void {
    clearTimeout(waiter.timer);
    if (waiter.signal && waiter.onAbort) {
      waiter.signal.removeEventListener("abort", waiter.onAbort);
    }
    const waiters = this.#agentRunnerStateWaiters.get(key);
    waiters?.delete(waiter);
    if (waiters?.size === 0) this.#agentRunnerStateWaiters.delete(key);
    if (error) waiter.reject(error);
    else waiter.resolve();
  }

  rejectAgentRunnerStateWaitersForComputer(computerId: string): void {
    for (const [key, waiters] of this.#agentRunnerStateWaiters) {
      if (!key.startsWith(`${computerId}\u0000`)) continue;
      for (const waiter of [...waiters]) {
        this.#finishAgentRunnerStateWaiter(
          key,
          waiter,
          new LocalAgentRunnerReadinessError("Local Computer disconnected"),
        );
      }
    }
  }

  createReconciliation(
    options: Omit<
      ConstructorParameters<typeof AgentRunnerConnectionReconciliation>[0],
      "desiredState" | "isAssignedPlacement"
    >,
  ): AgentRunnerConnectionReconciliation {
    return new AgentRunnerConnectionReconciliation({
      ...options,
      desiredState: this.#agentRunners,
      isAssignedPlacement: (computerId, tenantId, agentId) =>
        this.hasAssignedPlacement(computerId, tenantId, agentId),
    });
  }

  contextReadAuthority(): Pick<AgentRunnerDesiredState, "assertContextView"> {
    return this.#agentRunners;
  }

  /** Whether the Computer should hold a ready Runner for the Agent. */
  places(computerId: string, tenantId: string, agentId: string): boolean {
    return this.#agentRunners.places(computerId, tenantId, agentId);
  }

  /** Observation status of the Agent's desired ready placement on computerId. */
  placementObservationState(
    computerId: string,
    tenantId: string,
    agentId: string,
  ): "none" | "pending" | "ready" | "failed" {
    return this.#agentRunners.placementObservationState({
      computerId,
      tenantId,
      agentId,
    });
  }

  /**
   * Whether TeamHub currently assigns the Agent to the Computer, including
   * placements whose runtime/model catalog is still pending registration.
   */
  hasAssignedPlacement(
    computerId: string,
    tenantId: string,
    agentId: string,
  ): boolean {
    const placement = this.#rawPlacements.get(computerId)?.get(agentId);
    return placement?.tenantId === tenantId;
  }

  desiredAssertOperation(
    ...args: Parameters<AgentRunnerDesiredState["assertOperation"]>
  ): ReturnType<AgentRunnerDesiredState["assertOperation"]> {
    return this.#agentRunners.assertOperation(...args);
  }

  desiredAssertContextView(
    ...args: Parameters<AgentRunnerDesiredState["assertContextView"]>
  ): ReturnType<AgentRunnerDesiredState["assertContextView"]> {
    return this.#agentRunners.assertContextView(...args);
  }

  desiredReadyOperation(
    ...args: Parameters<AgentRunnerDesiredState["readyOperation"]>
  ): ReturnType<AgentRunnerDesiredState["readyOperation"]> {
    return this.#agentRunners.readyOperation(...args);
  }

  forgetComputer(computerId: string): void {
    this.#rawPlacements.delete(computerId);
    for (const [agentId, state] of this.#authoritativePlacements) {
      if (state.ownerComputerId === computerId) {
        this.#authoritativePlacements.delete(agentId);
      }
    }
    this.#agentRunners.forgetComputer(computerId);
  }
}

const resolveRuntimeConfig = (
  runtime: RuntimeConfig,
  catalog: LocalRuntimeModelCatalog,
): RuntimeConfig => {
  if (runtime.model === undefined) {
    return { ...runtime };
  }
  const model = findRuntimeModel(catalog, runtime.type, runtime.model);
  if (!model) {
    throw new RunnerGatewayError(
      `Runner model "${runtime.model}" is unavailable for Runtime "${runtime.type}"`,
    );
  }
  const reasoning_effort = resolveSupportedReasoningEffort(
    model,
    runtime.reasoning_effort,
  );
  return {
    type: runtime.type,
    ...(model.runtimeModel === undefined ? {} : { model: model.runtimeModel }),
    ...(reasoning_effort === undefined ? {} : { reasoning_effort }),
  };
};

function waitForHandshake(
  waiters: Set<() => void>,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const finish = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", wake);
      waiters.delete(wake);
    };
    const wake = () => {
      finish();
      resolve();
    };
    const timer = setTimeout(() => {
      finish();
      reject(new LocalAgentRunnerReadinessError());
    }, timeoutMs);
    waiters.add(wake);
    signal?.addEventListener("abort", wake, { once: true });
  });
}
