import type { ModelLease } from "../../model-tasks.js";
import type {
  ActiveOperation,
  DaemonToAgentEnvelope,
  OperationPrepare,
  OperationPrepared,
  RunnerHello,
} from "@linger/wire-contracts/runner-gateway/types";
import { isRecord } from "@linger/service-kit";
import { isDeepStrictEqual } from "node:util";
import { runPriorities, RunPriority } from "../../model-tasks.js";
import { logAgentEvent } from "../observability/agent-log.js";
import {
  FIRST_AGENT_TASK_WORKTREE_COMPUTER_VERSION,
  FIRST_LOCAL_HEALTH_TUNING_COMPUTER_VERSION,
  FIRST_PREVIOUS_SESSION_COMPUTER_VERSION,
  FIRST_STOP_HOOK_COMPUTER_VERSION,
  findRuntimeModelOverride,
  isComputerVersionAtLeast,
  LocalComputerOfflineError,
  resolveOperationModel,
} from "./local-computer-management.js";
import {
  buildOverloadModelSignal,
  ProactiveRateLimitCooldownTracker,
} from "./rate-limit-cooldown.js";
import { runtimeRegistrationId } from "./local-computer-registry.js";
import {
  resolveQueueEndpoint,
  sameModelEndpoint,
  type ModelEndpoint,
} from "./model-queue.js";
import { isServingConnection } from "./runner-connections.js";
import type {
  CapacitySignal,
  ConnectedRunner,
  InvalidOperationFrame,
  RetiredOperationPreparation,
  RunnerGatewayContext,
  RunnerGatewayControllers,
} from "./runner-gateway-context.js";
import type {
  RunnerCapacityPermit,
  RunnerCapacityTarget,
} from "./runner-operation.js";
import {
  acknowledgeDroppedOperationEvent,
  createOrphanCancel,
  RunnerGatewayError,
  RunnerGatewayProtocolError,
  RunnerOperationState,
  type OperationEnvelope,
  type RunnerOperation,
  type RunnerOperationTarget,
} from "./runner-operation.js";

type ModelResponded = Extract<
  Extract<DaemonToAgentEnvelope, { type: "operation.event" }>["event"],
  { type: "model.responded" }
>;

interface PlannedReservedOperation {
  readonly connection: ConnectedRunner;
  readonly desiredRunner: ReturnType<
    ReturnType<RunnerGatewayControllers["lifecycle"]>["desiredAssertOperation"]
  >;
  readonly resolvedTarget: RunnerOperationTarget;
  readonly effectiveRegistrationId: string;
  readonly endpoint: ModelEndpoint;
  readonly logOverride?: () => void;
}

/** Runtime failure codes that mean the model endpoint refused the work. */
const OVERLOAD_FAILURES = new Set(["rate_limited", "model_service_error"]);

// These events only change what the Room shows while a Run works; nothing the
// Run settles on reads them.
const DISPLAY_EVENT_TYPES = new Set([
  "status.changed",
  "plan.updated",
  "activity.started",
  "activity.updated",
  "activity.finished",
]);
const EVENT_KIND = /^[a-z_.]{1,64}$/;
const EVENT_FIELD = /^[a-z_]{1,64}$/;

/** The kind and field names of an invalid Run event, without values. */
const invalidEvent = (
  frame: OperationEnvelope,
): { kind: string; fields: string } | undefined => {
  if (frame.type !== "operation.event") return undefined;
  const event: unknown = (frame as { event?: unknown }).event;
  if (
    !isRecord(event) ||
    typeof event.type !== "string" ||
    !EVENT_KIND.test(event.type)
  )
    return undefined;
  return {
    kind: event.type,
    fields: Object.keys(event)
      .filter((key) => EVENT_FIELD.test(key))
      .slice(0, 16)
      .join(","),
  };
};

/**
 * The Runner Operations this Agent Service process started, kept in memory.
 * An Operation is admitted on the current connection of the Computer TeamHub
 * places its Agent on; anything a Computer reports for an Operation this
 * process does not hold is acknowledged and dropped.
 */
export class RunnerOperations {
  readonly #operations = new Map<string, RunnerOperationState>();

  // Retired Operations whose inputs still await a closed receipt from the
  // Daemon. They hold no capacity or lease; only receipts are routed to them.
  readonly #awaitingInputReceipts = new Map<string, RunnerOperationState>();

  // Each Operation's model place, keyed by operation id, held until it retires.
  readonly #leases = new Map<string, ModelLease>();

  // The exact queue endpoint each Operation acquired its lease from, so
  // observations and yields stay on the same lane even if model catalogs shift.
  readonly #leaseEndpoints = new Map<string, ModelEndpoint>();

  // Reconstructible reservations only: TeamHub remains the durable Run queue.
  readonly #capacityReservations = new Map<
    string,
    {
      target: RunnerCapacityTarget;
      connection: ConnectedRunner;
      operationId?: string;
    }
  >();

  #capacitySignal = capacitySignal();
  readonly #proactiveRateLimits = new ProactiveRateLimitCooldownTracker();

  constructor(
    private readonly context: RunnerGatewayContext,
    private readonly owners: Pick<
      RunnerGatewayControllers,
      "connections" | "lifecycle" | "preparation" | "queue"
    >,
  ) {}

  // Every change that can free capacity or end a wait calls this.
  wakeCapacityWaiters(): void {
    const { notify } = this.#capacitySignal;
    this.#capacitySignal = capacitySignal();
    notify();
  }

  async acquireOperationCapacity(
    target: RunnerCapacityTarget,
    signal: AbortSignal,
    onQueueWait?: (queueAhead: number) => void,
  ): Promise<RunnerCapacityPermit> {
    let notifiedCapacityWait = false;
    for (;;) {
      signal.throwIfAborted();
      // Taken before any read, so a change during the reads still wakes us.
      const { changed } = this.#capacitySignal;
      const connection = this.owners
        .connections()
        .getConnection(target.runnerId);
      if (!isServingConnection(connection)) {
        // Waiting for capacity is not waiting for connectivity: an offline
        // Computer fails the Run visibly.
        throw new LocalComputerOfflineError(
          "Local Computer is offline or not yet reconciled",
        );
      }
      const sameContext = (other: RunnerCapacityTarget) =>
        other.runnerId === target.runnerId &&
        other.tenantId === target.tenantId &&
        other.executionContextKey === target.executionContextKey;
      const busy =
        connection.draining ||
        this.activeOperations(target.runnerId).some(
          ({ start }) =>
            start.tenant_id === target.tenantId &&
            start.execution_context_key === target.executionContextKey,
        ) ||
        [...this.#capacityReservations.values()].some(
          (reservation) =>
            !reservation.operationId && sameContext(reservation.target),
        );
      if (!busy) {
        if (notifiedCapacityWait) {
          onQueueWait?.(0);
        }
        const id = this.context.createId();
        this.#capacityReservations.set(id, { target, connection });
        return {
          id,
          release: () => {
            if (this.#capacityReservations.delete(id))
              this.wakeCapacityWaiters();
          },
        };
      }
      if (!notifiedCapacityWait) {
        notifiedCapacityWait = true;
        onQueueWait?.(1);
      }
      await waitForCapacityChange(changed, signal);
    }
  }

  async startOperation(
    target: RunnerOperationTarget,
    recoveryEpoch?: number,
  ): Promise<RunnerOperation> {
    // Readiness is checked once, after any capacity wait.
    const priority =
      target.priority ??
      new RunPriority(runPriorities[target.runKind ?? "chat"]);
    const signal = target.signal ?? new AbortController().signal;
    const waitSignal = target.preemptSignal
      ? AbortSignal.any([signal, target.preemptSignal])
      : signal;
    const permit =
      target.capacityPermit ??
      (await this.acquireOperationCapacity(
        target,
        waitSignal,
        target.onQueueWait,
      ));
    try {
      // Resolve effective target runtime, model, and queue endpoint BEFORE
      // acquiring a slot (handling unnamed overrides and unavailable overrides
      // cleanly), then re-verify after waiting and re-enqueue if the resolved
      // endpoint changed while queued.
      let endpoint = this.#resolveInitialOperationEndpoint(target);
      this.#proactiveRateLimits.assertStartReady(
        target,
        endpoint,
        this.owners.preparation().runtimeModelsForComputer(target.runnerId),
        this.context.now(),
      );
      const maxSlotReacquires = 2;
      for (let slotAttempt = 0; ; slotAttempt += 1) {
        const lease = await this.owners.queue().acquire(
          endpoint,
          {
            priority,
            kind: target.runKind ?? "chat",
            key: target.request.run_context.execution_run_ref,
            botId: target.agentId,
            affinity: JSON.stringify([
              "run",
              target.tenantId,
              target.agentId,
              target.executionContextKey,
              target.request.session.sessionId ??
                target.request.session.threadId,
            ]),
          },
          waitSignal,
          target.onQueueWait,
        );
        try {
          if (target.beforeYieldResume) await target.beforeYieldResume();
          waitSignal.throwIfAborted();
          const reservation = this.#capacityReservations.get(permit.id);
          if (
            !reservation ||
            // The retry may have waited for fresh capacity on a replacement.
            (recoveryEpoch !== undefined &&
              reservation.connection.connectionEpoch !== recoveryEpoch) ||
            reservation.operationId ||
            reservation.target.runnerId !== target.runnerId ||
            reservation.target.agentId !== target.agentId ||
            reservation.target.executionContextKey !==
              target.executionContextKey ||
            reservation.connection !==
              this.owners.connections().getConnection(target.runnerId)
          ) {
            throw new RunnerGatewayError(
              "Operation capacity reservation is no longer valid",
            );
          }
          const planned = this.#planReservedOperation(
            { ...target, priority },
            reservation.connection,
          );
          if (!sameModelEndpoint(planned.endpoint, endpoint)) {
            if (slotAttempt + 1 >= maxSlotReacquires) {
              throw new RunnerGatewayError(
                "Operation target model changed repeatedly while waiting for a queue slot",
              );
            }
            lease.release({ outcome: "not_sent" });
            endpoint = planned.endpoint;
            continue;
          }
          return await this.#startReservedOperation(
            planned,
            permit.id,
            lease,
            endpoint,
          );
        } catch (error) {
          lease.release({ outcome: "not_sent" });
          throw error;
        }
      }
    } finally {
      permit.release();
    }
  }

  /** The running Operations on an endpoint, and why each cannot yield, for
   * the log of a stalled interactive wait. */
  describeHolders(endpoint: ModelEndpoint): Record<string, unknown>[] {
    return this.activeOperations(endpoint.computerId)
      .filter((operation) =>
        sameModelEndpoint(this.#operationEndpoint(operation), endpoint),
      )
      .map((operation) => ({
        operation_id: operation.start.operation_id,
        execution_context_key: operation.start.execution_context_key,
        runtime_type: operation.start.runtime_type,
        priority: operation.priority,
        phase: operation.phase,
        ...(operation.phase === "waiting_background"
          ? {
              background_tools: operation.backgroundTools.map((tool) => ({
                call_id: tool.callId,
                tool_name: tool.toolName,
                started_at_unix_ms: tool.startedAtUnixMs,
              })),
            }
          : {}),
        yield_blocker: operation.yieldBlocker ?? null,
      }));
  }

  /** Interactive work waiting on the endpoint swaps out a lower Run there. */
  yieldFor(endpoint: ModelEndpoint, priority: number): void {
    yieldLowerRun(
      this.activeOperations(endpoint.computerId).filter(
        (operation) =>
          sameModelEndpoint(this.#operationEndpoint(operation), endpoint) &&
          !this.#leases.get(operation.start.operation_id)?.suspended,
      ),
      priority,
    );
  }

  /** Pins the reviewed Operation's place until its approval has settled. */
  borrowModelPlace(operationId: string | undefined, endpoint: ModelEndpoint) {
    if (!operationId) return undefined;
    const operation = this.#operations.get(operationId);
    if (
      operation &&
      sameModelEndpoint(this.#operationEndpoint(operation), endpoint)
    )
      return this.#leases.get(operationId)?.borrow();
    return undefined;
  }

  #resolveInitialOperationEndpoint(
    target: RunnerOperationTarget,
  ): ModelEndpoint {
    const runtimeCatalog = this.owners
      .preparation()
      .runtimeModelsForComputer(target.runnerId);
    const connection = this.owners.connections().getConnection(target.runnerId);
    const overrideRuntime = target.runtimeOverride;
    if (
      overrideRuntime !== undefined &&
      overrideRuntime !== target.request.runtime.type
    ) {
      const overrideReady = Boolean(
        connection &&
        isServingConnection(connection) &&
        connection.hello.runtime_diagnostics.some(
          ({ type, status }) => type === overrideRuntime && status === "ready",
        ),
      );
      const overrideModel = target.modelOverride?.trim()
        ? findRuntimeModelOverride(
            runtimeCatalog,
            overrideRuntime,
            target.modelOverride,
          )
        : (runtimeCatalog[overrideRuntime]?.find((entry) => entry.isDefault) ??
          runtimeCatalog[overrideRuntime]?.[0]);
      if (overrideReady && overrideModel) {
        return resolveQueueEndpoint(
          target.runnerId,
          overrideRuntime,
          overrideModel.id,
          runtimeCatalog,
        );
      }
      // Override unavailable -> queue on the actual primary runtime endpoint.
      return resolveQueueEndpoint(
        target.runnerId,
        target.request.runtime.type,
        target.request.runtime.model,
        runtimeCatalog,
      );
    }
    const sameRuntimeOverrideModel = target.modelOverride?.trim()
      ? findRuntimeModelOverride(
          runtimeCatalog,
          target.request.runtime.type,
          target.modelOverride,
        )
      : undefined;
    return resolveQueueEndpoint(
      target.runnerId,
      target.request.runtime.type,
      sameRuntimeOverrideModel?.id ?? target.request.runtime.model,
      runtimeCatalog,
    );
  }

  #planReservedOperation(
    target: RunnerOperationTarget,
    connection: ConnectedRunner,
  ): PlannedReservedOperation {
    if (!isServingConnection(connection)) {
      throw new RunnerGatewayError(`Runner "${target.runnerId}" is not ready`);
    }
    const model = this.owners
      .preparation()
      .requireEligibleRunner(target, target.request.runtime);
    const baseResolvedTarget = resolveOperationModel(target, model);
    const desiredRunner = this.owners.lifecycle().desiredAssertOperation(
      {
        computerId: baseResolvedTarget.runnerId,
        tenantId: baseResolvedTarget.tenantId,
        agentId: baseResolvedTarget.agentId,
        runtime: baseResolvedTarget.request.runtime,
        workspaceGrantId: baseResolvedTarget.workspaceGrantId,
      },
      model,
    );
    const ownerActorId = baseResolvedTarget.ownerActorId;
    if (!ownerActorId) {
      throw new RunnerGatewayError("Operation target lacks the Computer owner");
    }
    const runtimeCatalog = this.owners
      .preparation()
      .runtimeModelsForComputer(target.runnerId);
    let resolvedTarget = baseResolvedTarget;
    let effectiveRegistrationId = desiredRunner.registrationId;
    let logOverride: (() => void) | undefined;

    const overrideRuntime = target.runtimeOverride;
    if (
      overrideRuntime !== undefined &&
      overrideRuntime !== target.request.runtime.type
    ) {
      const overrideReady = connection.hello.runtime_diagnostics.some(
        ({ type, status }) => type === overrideRuntime && status === "ready",
      );
      const overrideModel = target.modelOverride?.trim()
        ? findRuntimeModelOverride(
            runtimeCatalog,
            overrideRuntime,
            target.modelOverride,
          )
        : (runtimeCatalog[overrideRuntime]?.find((entry) => entry.isDefault) ??
          runtimeCatalog[overrideRuntime]?.[0]);
      if (overrideReady && overrideModel) {
        const overriddenRuntimeTarget: RunnerOperationTarget = {
          ...target,
          request: {
            ...target.request,
            runtime: {
              type: overrideRuntime,
              model: overrideModel.id,
              ...(target.reasoningEffortOverride
                ? { reasoning_effort: target.reasoningEffortOverride }
                : {}),
            },
            session: overrideRuntime === "codex" ? { threadId: "" } : {},
          },
        };
        resolvedTarget = resolveOperationModel(
          overriddenRuntimeTarget,
          overrideModel,
        );
        effectiveRegistrationId = runtimeRegistrationId(
          {
            tenantId: resolvedTarget.tenantId,
            ownerActorId,
          },
          overrideRuntime,
        );
        logOverride = () =>
          logAgentEvent("info", "runner.operation.runtime_override_applied", {
            runnerId: target.runnerId,
            agentId: target.agentId,
            runId: target.request.run_context.execution_run_ref,
            primaryRuntimeType: target.request.runtime.type,
            overrideRuntimeType: overrideRuntime,
            requestedModelOverride: target.modelOverride ?? null,
            resolvedModel:
              resolvedTarget.request.runtime.model ?? overrideModel.id,
          });
      } else {
        logOverride = () =>
          logAgentEvent(
            "warn",
            "runner.operation.runtime_override_unavailable",
            {
              runnerId: target.runnerId,
              agentId: target.agentId,
              runId: target.request.run_context.execution_run_ref,
              primaryRuntimeType: target.request.runtime.type,
              overrideRuntimeType: overrideRuntime,
              overrideReady,
              requestedModelOverride: target.modelOverride ?? null,
              fallbackModel: baseResolvedTarget.request.runtime.model,
            },
          );
      }
    } else if (target.modelOverride && target.modelOverride.trim().length > 0) {
      const overrideModel = findRuntimeModelOverride(
        runtimeCatalog,
        target.request.runtime.type,
        target.modelOverride,
      );
      if (overrideModel) {
        const modelTarget = target.reasoningEffortOverride
          ? {
              ...target,
              request: {
                ...target.request,
                runtime: {
                  ...target.request.runtime,
                  reasoning_effort: target.reasoningEffortOverride,
                },
              },
            }
          : target;
        resolvedTarget = resolveOperationModel(modelTarget, overrideModel);
        logOverride = () =>
          logAgentEvent("info", "runner.operation.model_override_applied", {
            runnerId: target.runnerId,
            agentId: target.agentId,
            runId: target.request.run_context.execution_run_ref,
            runtimeType: target.request.runtime.type,
            primaryModel: baseResolvedTarget.request.runtime.model,
            requestedModelOverride: target.modelOverride,
            resolvedModel:
              resolvedTarget.request.runtime.model ?? overrideModel.id,
          });
      } else {
        // Preserve independent reasoning_effort override even when modelOverride
        // was unavailable and fell back to the primary model.
        if (target.reasoningEffortOverride) {
          resolvedTarget = resolveOperationModel(
            {
              ...target,
              request: {
                ...target.request,
                runtime: {
                  ...target.request.runtime,
                  reasoning_effort: target.reasoningEffortOverride,
                },
              },
            },
            model,
          );
        }
        logOverride = () =>
          logAgentEvent("warn", "runner.operation.model_override_unavailable", {
            runnerId: target.runnerId,
            agentId: target.agentId,
            runId: target.request.run_context.execution_run_ref,
            runtimeType: target.request.runtime.type,
            requestedModelOverride: target.modelOverride,
            fallbackModel: baseResolvedTarget.request.runtime.model,
            offeredModelCount: (
              runtimeCatalog[target.request.runtime.type] ?? []
            ).length,
          });
      }
    } else if (target.reasoningEffortOverride) {
      // Same-runtime, same-model effort-only override (e.g. Look Around
      // setting reasoning_effort="none" without changing the model).
      resolvedTarget = resolveOperationModel(
        {
          ...target,
          request: {
            ...target.request,
            runtime: {
              ...target.request.runtime,
              reasoning_effort: target.reasoningEffortOverride,
            },
          },
        },
        model,
      );
    }

    const endpoint = resolveQueueEndpoint(
      resolvedTarget.runnerId,
      resolvedTarget.request.runtime.type,
      resolvedTarget.request.runtime.model,
      runtimeCatalog,
    );
    return {
      connection,
      desiredRunner,
      resolvedTarget,
      effectiveRegistrationId,
      endpoint,
      ...(logOverride ? { logOverride } : {}),
    };
  }

  /**
   * Admits an Operation on the Computer's current connection. Admission needs
   * the ready Agent Runner of the placement TeamHub's registration row named
   * for this Run: the Runner's revision and the connection epoch fence the
   * Operation on the Computer, so a Runner or connection replaced later ends
   * it there.
   */
  async #startReservedOperation(
    planned: PlannedReservedOperation,
    capacityPermitId: string,
    lease: ModelLease,
    leaseEndpoint: ModelEndpoint,
  ): Promise<RunnerOperation> {
    const {
      connection,
      desiredRunner,
      resolvedTarget,
      effectiveRegistrationId,
      logOverride,
    } = planned;
    logOverride?.();
    const reservation = this.#capacityReservations.get(capacityPermitId);
    if (!reservation)
      throw new RunnerGatewayError(
        "Operation reservation was released before admission",
      );
    if (!sameModelEndpoint(planned.endpoint, leaseEndpoint)) {
      throw new RunnerGatewayError(
        "Operation queue slot does not match resolved target endpoint",
      );
    }
    const targetForDaemon = filterOperationTargetForDaemon(
      resolvedTarget,
      connection.hello.daemon_version,
      lease.queuedMs,
      connection.mcpToolsBaselineSupported,
    );
    const operation: RunnerOperationState = new RunnerOperationState({
      target: targetForDaemon,
      connectionEpoch: connection.connectionEpoch,
      runnerRevision: desiredRunner.runnerRevision,
      createId: this.context.createId,
      send: (command) => this.owners.connections().sendToCurrentRunner(command),
      cancelTimeoutMs: this.context.operationCancelTimeoutMs,
      yieldDeadlineMs: this.context.operationYieldDeadlineMs,
      stoppedTaskGraceMs: this.context.stoppedTaskGraceMs,
      onSchedulingChange: () => this.#schedulingChanged(operation),
      runtimeAssignment: {
        registrationId: effectiveRegistrationId,
        assignmentRevision: desiredRunner.assignmentRevision,
      },
    });
    this.#operations.set(operation.start.operation_id, operation);
    this.#leases.set(operation.start.operation_id, lease);
    this.#leaseEndpoints.set(operation.start.operation_id, leaseEndpoint);
    reservation.operationId = operation.start.operation_id;
    const prepare = operation.prepareCommand();
    try {
      if (prepare) await this.owners.connections().send(connection, prepare);
      // Admission was validated against this exact connection.
      await this.owners.connections().send(connection, operation.start);
    } catch (error) {
      if (prepare) retireOperationPreparation(connection, prepare);
      this.#operations.delete(operation.start.operation_id);
      this.#releaseLease(operation, "not_sent");
      if (reservation.operationId === operation.start.operation_id)
        reservation.operationId = undefined;
      this.wakeCapacityWaiters();
      throw error;
    }
    this.#recordRunOperation(operation);
    return operation.handle();
  }

  /**
   * Records a run.start Operation on its Run, the Runtime turn it started, and
   * its usage once it ends. Message activities and usage totals read the
   * record; the Run's own outcome never waits for it.
   */
  #recordRunOperation(operation: RunnerOperationState): void {
    const record = this.context.options.recordRunOperation;
    const epoch = operation.epoch;
    if (!record || !epoch || operation.start.request.kind !== "run.start")
      return;
    const usage = operation.terminal ? operation.usage : undefined;
    if (operation.terminal && !usage) return;
    // The turn goes with run.started and usage goes alone, so a TeamHub
    // that rejects optional fields during a rolling deploy still lands usage.
    const turnId = operation.terminal ? undefined : operation.turnId;
    const estimatedContextBreakdown =
      operation.terminal || turnId !== undefined
        ? undefined
        : operation.estimatedContextBreakdown;
    void record({
      contextKey: operation.start.execution_context_key,
      epoch,
      runId: operation.start.request.run_context.execution_run_ref,
      operationId: operation.start.operation_id,
      runtimeType: operation.start.runtime_type,
      ...(operation.runKind ? { runKind: operation.runKind } : {}),
      ...(operation.reasoningEffort
        ? { reasoningEffort: operation.reasoningEffort }
        : {}),
      ...(turnId ? { turnId } : {}),
      ...(usage ? { usage } : {}),
      ...(estimatedContextBreakdown ? { estimatedContextBreakdown } : {}),
    }).catch((error: unknown) =>
      logAgentEvent("warn", "runner.operation.record_failed", {
        operationId: operation.start.operation_id,
        terminal: operation.terminal,
        error,
      }),
    );
  }

  // One invalid event must not close every later connection: the Daemon
  // would replay it on each one. A frame whose identity matches a known
  // Operation fails that Operation; either way it is acknowledged. An invalid
  // display event of a running Operation is dropped instead: the Run goes on
  // and the Room keeps the last valid status.
  async receiveInvalidOperation(
    connection: ConnectedRunner,
    { frame, details }: InvalidOperationFrame,
  ): Promise<void> {
    this.owners.connections().assertCurrentConnection(connection);
    if (frame.runner_id !== connection.runnerId) {
      throw new RunnerGatewayProtocolError("Invalid Runner Gateway envelope");
    }
    const operation = this.#operations.get(frame.operation_id);
    operation?.assertIdentity(frame);
    const event = invalidEvent(frame);
    if (
      operation &&
      !operation.terminal &&
      event &&
      DISPLAY_EVENT_TYPES.has(event.kind)
    ) {
      const acknowledgement = await operation.receiveUnapplied(frame);
      logAgentEvent("error", "runner.operation.invalid_display_event_dropped", {
        runnerId: connection.runnerId,
        operationId: frame.operation_id,
        sequence: frame.seq,
        eventKind: event.kind,
        eventFields: event.fields,
        schemaErrors: details,
      });
      await this.owners.connections().send(connection, acknowledgement);
      return;
    }
    const failedActive = operation?.terminal === false;
    if (operation) {
      await operation.failInvalidEvent(frame.seq);
      this.#retireOperation(operation);
    }
    logAgentEvent("error", "runner.operation.invalid_event_rejected", {
      runnerId: connection.runnerId,
      operationId: frame.operation_id,
      eventType: frame.type,
      eventKind: event?.kind,
      eventFields: event?.fields,
      sequence: frame.seq,
      failedActiveOperation: failedActive,
      schemaErrors: details,
    });
    await this.owners
      .connections()
      .send(
        connection,
        acknowledgeDroppedOperationEvent(frame, this.context.createId()),
      );
  }

  /**
   * Runs once the connection's Agent Runners match the registration rows.
   * Operations of an Agent no longer placed on this Computer end here and
   * are cancelled there; the others resume by operation_id. An Operation the
   * Computer reports that this process does not hold is cancelled.
   */
  async completeOperationReconciliation(
    connection: ConnectedRunner,
  ): Promise<void> {
    this.owners.connections().assertCurrentConnection(connection);
    if (!connection.operationReconciled) {
      const abandoned = new Set<string>();
      const retainedByDaemon = new Set(
        connection.reportedActiveOperations.map(
          (operation) => operation.operation_id,
        ),
      );
      for (const operation of this.retainedOperations(connection.runnerId)) {
        if (
          operation.terminal ||
          this.owners
            .lifecycle()
            .places(
              connection.runnerId,
              operation.start.tenant_id,
              operation.start.agent_id,
            )
        )
          continue;
        if (
          this.owners
            .lifecycle()
            .hasAssignedPlacement(
              connection.runnerId,
              operation.start.tenant_id,
              operation.start.agent_id,
            )
        ) {
          if (
            connection.awaitingPostWelcomeDshSync &&
            (connection.deferredPostWelcomeRuntimes?.has(
              operation.start.runtime_type,
            ) ??
              operation.start.runtime_type === "dsh") &&
            !retainedByDaemon.has(operation.start.operation_id)
          ) {
            // A mixed-environment Daemon withholds DSH catalog/active_operations
            // from runner.hello until runner.welcome confirms dsh_runtime, and
            // replays retained DSH events (including offline completions) before
            // its post-welcome diagnostics sync barrier. Defer host_restart
            // classification and reconnectCommands until that barrier arrives
            // (if waiting times out, the connection disconnects cleanly so
            // retained events stay queued for replay).
            (connection.deferredDshReconcileOperations ??= new Set()).add(
              operation.start.operation_id,
            );
            continue;
          }
          // TeamHub still assigns this Agent to this Computer; its Runner was
          // simply not yet resolvable from the initial runner.hello catalog
          // (for example local or dynamic models arrive right after a host or
          // update restart). Keep retained Operations alive, and if the Daemon
          // lost the Operation across a restart, classify as host_restart
          // instead of agent_moved.
          if (retainedByDaemon.has(operation.start.operation_id)) {
            continue;
          }
          await operation.abandon(
            "host_restart",
            "The Computer restarted before this Agent Runner finished re-initializing",
            false,
          );
          abandoned.add(operation.start.operation_id);
          this.#retireOperation(operation);
          continue;
        }
        await operation.abandon(
          "agent_moved",
          "The Agent no longer runs on this Computer",
        );
        abandoned.add(operation.start.operation_id);
        this.#retireOperation(operation);
      }
      for (const operation of this.retainedOperations(connection.runnerId)) {
        if (
          connection.deferredDshReconcileOperations?.has(
            operation.start.operation_id,
          )
        ) {
          continue;
        }
        for (const command of operation.reconnectCommands({
          retainedByDaemon: retainedByDaemon.has(operation.start.operation_id),
        })) {
          await this.owners.connections().send(connection, command);
        }
        // Retire any Operation that is now terminal, including an unaccepted
        // start past its re-send bound or a local timeout.
        if (operation.terminal) this.#retireOperation(operation);
      }
      for (const orphan of connection.reportedActiveOperations) {
        if (
          !this.#operations.has(orphan.operation_id) &&
          !abandoned.has(orphan.operation_id)
        ) {
          await this.owners
            .connections()
            .send(
              connection,
              createOrphanCancel(orphan, this.context.createId()),
            );
        }
      }
      connection.operationReconciled = true;
    }
    this.owners.connections().assertCurrentConnection(connection);
    // Later Agent Runner changes call this again; the Computer is already ready.
    if (connection.phase === "ready") return;
    // Disconnect drops queued resumes. Try them again before new work can take a slot.
    const active = this.activeOperations(connection.runnerId).sort(
      (a, b) => a.priority - b.priority,
    );
    for (const operation of active) {
      if (operation.phase === "running") void this.#resumeModelLease(operation);
    }
    await this.context.computerRegistry?.touch(connection.runnerId, {
      status: "online",
      seenAt: new Date().toISOString(),
      activeOperations: this.activeOperations(connection.runnerId).length,
    });
    connection.phase = "ready";
    this.owners.connections().notifyLocalComputerReady(connection.runnerId);
    await this.owners.connections().send(connection, {
      type: "runner.reconciled",
      protocol_version: connection.hello.protocol_version,
      runner_id: connection.runnerId,
      connection_epoch: connection.connectionEpoch,
    });
    this.owners.connections().armHeartbeat(connection);
  }

  /**
   * Reconciles DSH Operations deferred during initial `runner.hello` once the
   * explicit post-welcome `dsh_runtime` diagnostics sync barrier arrives (on
   * timeout, the connection disconnects cleanly without retiring deferred
   * operations so retained Daemon events remain queued for replay).
   */
  async completeDeferredDshReconciliation(
    connection: ConnectedRunner,
    addedActiveOperations: readonly ActiveOperation[] = [],
  ): Promise<void> {
    if (!connection.connected) return;
    this.owners.connections().assertCurrentConnection(connection);
    const deferredIds = connection.deferredDshReconcileOperations;
    delete connection.deferredDshReconcileOperations;
    const abandoned = new Set<string>();
    const retainedByDaemon = new Set(
      connection.reportedActiveOperations.map(
        (operation) => operation.operation_id,
      ),
    );
    if (deferredIds && deferredIds.size > 0) {
      for (const operation of this.retainedOperations(connection.runnerId)) {
        if (!deferredIds.has(operation.start.operation_id)) continue;
        if (
          operation.terminal ||
          this.owners
            .lifecycle()
            .places(
              connection.runnerId,
              operation.start.tenant_id,
              operation.start.agent_id,
            )
        ) {
          continue;
        }
        if (
          this.owners
            .lifecycle()
            .hasAssignedPlacement(
              connection.runnerId,
              operation.start.tenant_id,
              operation.start.agent_id,
            )
        ) {
          if (retainedByDaemon.has(operation.start.operation_id)) {
            continue;
          }
          await operation.abandon(
            "host_restart",
            "The Computer restarted before this Agent Runner finished re-initializing",
            false,
          );
          abandoned.add(operation.start.operation_id);
          this.#retireOperation(operation);
          continue;
        }
        await operation.abandon(
          "agent_moved",
          "The Agent no longer runs on this Computer",
        );
        abandoned.add(operation.start.operation_id);
        this.#retireOperation(operation);
      }
      for (const operation of this.retainedOperations(connection.runnerId)) {
        if (!deferredIds.has(operation.start.operation_id)) continue;
        for (const command of operation.reconnectCommands({
          retainedByDaemon: retainedByDaemon.has(operation.start.operation_id),
        })) {
          await this.owners.connections().send(connection, command);
        }
        if (operation.terminal) {
          this.#retireOperation(operation);
        } else if (operation.phase === "running") {
          void this.#resumeModelLease(operation);
        }
      }
    }
    await this.cancelOrphanActiveOperations(
      connection,
      addedActiveOperations,
      abandoned,
    );
  }

  /** Cancels active Operations reported post-welcome that this Gateway does not hold. */
  async cancelOrphanActiveOperations(
    connection: ConnectedRunner,
    activeOperations: readonly ActiveOperation[],
    alreadyAbandoned?: ReadonlySet<string>,
  ): Promise<void> {
    for (const orphan of activeOperations) {
      if (
        !this.#operations.has(orphan.operation_id) &&
        !alreadyAbandoned?.has(orphan.operation_id)
      ) {
        await this.owners
          .connections()
          .send(
            connection,
            createOrphanCancel(orphan, this.context.createId()),
          );
      }
    }
  }

  retainedOperations(runnerId: string): RunnerOperationState[] {
    return [...this.#operations.values()].filter(
      (operation) => operation.start.runner_id === runnerId,
    );
  }

  activeOperations(runnerId: string): RunnerOperationState[] {
    return this.retainedOperations(runnerId).filter(
      (operation) => !operation.terminal,
    );
  }

  /**
   * The Computer's connection closed or was replaced. A receipt answers on
   * the connection that carried its input, and a terminal Operation never
   * resends one, so its inputs still awaiting a receipt are uncertain now.
   */
  expireInputReceipts(runnerId: string): void {
    for (const operation of this.#awaitingInputReceipts.values())
      if (operation.start.runner_id === runnerId)
        operation.expireInputReceipts();
  }

  /** A Run that has just become able to yield, or whose yield is overdue,
   * lets the work waiting on its endpoint ask again. */
  #recheckYields(operation: RunnerOperationState): void {
    this.owners
      .queue()
      .recheckInteractiveWait(this.#operationEndpoint(operation));
    this.wakeCapacityWaiters();
  }

  #schedulingChanged(operation: RunnerOperationState): void {
    if (operation.terminal) this.#retireOperation(operation);
    else this.#recheckYields(operation);
  }

  #retireOperation(operation: RunnerOperationState): void {
    const operationId = operation.start.operation_id;
    if (this.#operations.get(operationId) !== operation) {
      return;
    }
    // A terminal Operation no longer counts against capacity.
    this.wakeCapacityWaiters();
    this.#recordRunOperation(operation);
    const prepare = operation.prepareCommand();
    const connection = this.owners
      .connections()
      .getConnection(operation.start.runner_id);
    // Preparation can finish after the terminal wins the transport race.
    // Keep only its authenticated identity; the terminal owns measurement.
    if (prepare && connection) retireOperationPreparation(connection, prepare);
    this.#operations.delete(operationId);
    this.#releaseLease(
      operation,
      operation.yielded ? "yielded" : (operation.outcomeType ?? "retired"),
    );
    const receipts = operation.inputReceipts();
    if (receipts) {
      this.#awaitingInputReceipts.set(operationId, operation);
      void receipts.then(() => {
        if (this.#awaitingInputReceipts.get(operationId) === operation)
          this.#awaitingInputReceipts.delete(operationId);
      });
    }
  }

  #releaseLease(operation: RunnerOperationState, outcome: string): void {
    const operationId = operation.start.operation_id;
    const usage = operation.usage;
    const failure = operation.failure;
    const nowMs = this.context.now();
    if (failure && OVERLOAD_FAILURES.has(failure.code))
      this.owners
        .queue()
        .observe(
          this.#operationEndpoint(operation),
          buildOverloadModelSignal(failure, nowMs),
        );
    this.#proactiveRateLimits.observeRelease(
      operation,
      outcome,
      this.owners
        .preparation()
        .runtimeModelsForComputer(operation.start.runner_id),
      nowMs,
    );
    this.#leases.get(operationId)?.release({
      outcome,
      ...(usage ? { usage } : {}),
    });
    this.#leases.delete(operationId);
    this.#leaseEndpoints.delete(operationId);
  }

  async #resumeModelLease(operation: RunnerOperationState): Promise<void> {
    const operationId = operation.start.operation_id;
    try {
      await this.#leases.get(operationId)?.resume(undefined, (queueAhead) => {
        operation.pushLeaseQueueStatus(queueAhead);
      });
      operation.clearLeaseQueueStatus();
    } catch (error) {
      if (error instanceof LocalComputerOfflineError) return;
      logAgentEvent("warn", "runner.operation.model_lease_resume_failed", {
        operation_id: operationId,
        error,
      });
    }
  }

  /** A hello must report this process's Operations with their own identity. */
  validateReconciliationInventory(hello: RunnerHello): void {
    this.validateActiveOperations(hello.active_operations);
  }

  /** Active Operation snapshots reported by a Daemon must match known identities. */
  validateActiveOperations(activeOperations: readonly ActiveOperation[]): void {
    for (const active of activeOperations)
      this.#operations.get(active.operation_id)?.assertIdentity(active);
  }

  async receiveOperation(
    connection: ConnectedRunner,
    envelope: Extract<DaemonToAgentEnvelope, { operation_id: string }>,
  ): Promise<void> {
    if (
      envelope.type === "operation.input_result" &&
      envelope.outcome === "closed"
    ) {
      // An input closed by an Operation this process no longer holds needs
      // no answer.
      await (
        this.#operations.get(envelope.operation_id) ??
        this.#awaitingInputReceipts.get(envelope.operation_id)
      )?.receiveClosedInput(envelope);
      return;
    }
    if (envelope.type === "prepared") {
      const operation = this.#operations.get(envelope.operation_id);
      if (!operation) {
        const retired = connection.retiredOperationPreparations.get(
          envelope.operation_id,
        );
        if (retired) {
          if (!operationPreparedMatches(retired, envelope)) {
            throw new RunnerGatewayProtocolError(
              "Runner emitted an unmatched Operation MCP prepare outcome",
            );
          }
          return;
        }
        throw new RunnerGatewayProtocolError(
          "Runner MCP prepare outcome targets an unknown operation",
        );
      }
      await operation.receivePrepared(envelope);
      return;
    }
    const operation = this.#operations.get(envelope.operation_id);
    if (!operation || operation.start.runner_id !== connection.runnerId) {
      logAgentEvent("warn", "runner.operation.late_event_dropped", {
        runnerId: connection.runnerId,
        operationId: envelope.operation_id,
        agentId: envelope.agent_id,
        eventType: envelope.type,
        sequence: envelope.seq,
      });
      await this.owners
        .connections()
        .send(
          connection,
          acknowledgeDroppedOperationEvent(envelope, this.context.createId()),
        );
      return;
    }
    const wasYieldable = operation.yieldBlocker === undefined;
    const acknowledgement = await operation.receive(envelope);
    if (!operation.terminal) {
      const lease = this.#leases.get(operation.start.operation_id);
      if (operation.phase === "waiting_background") {
        lease?.suspend();
      } else {
        // The terminal event can free a place while the lease is waiting.
        void this.#resumeModelLease(operation);
      }
    }
    if (
      envelope.type === "operation.event" &&
      envelope.event.type === "model.responded"
    )
      this.#observeModelResponse(operation, envelope.event);
    // The turn is recorded as soon as it starts, so a live Run's activities
    // can already read it.
    if (
      envelope.type === "operation.event" &&
      envelope.event.type === "run.started" &&
      operation.turnId !== undefined &&
      !operation.terminal
    )
      this.#recordRunOperation(operation);
    if (
      !operation.terminal &&
      !wasYieldable &&
      operation.yieldBlocker === undefined
    )
      this.#recheckYields(operation);
    if (operation.terminal) this.#retireOperation(operation);
    if (acknowledgement)
      await this.owners.connections().send(connection, acknowledgement);
  }

  /** Time to the first item covers queueing and prompt processing, which is
   * where a busy endpoint shows; later items depend on what the model wrote.
   * Work counts only fresh prompt tokens: a hosted model writes its prompt
   * cache at no visible cost, and local servers report no cache writes. */
  #observeModelResponse(
    operation: RunnerOperationState,
    response: ModelResponded,
  ): void {
    if (response.first_item_at_unix_ms === undefined) return;
    this.owners.queue().observe(this.#operationEndpoint(operation), {
      type: "latency",
      source: "run",
      latencyMs: response.first_item_at_unix_ms - response.started_at_unix_ms,
      // The report arrives once the whole response is written.
      endedMsAgo: Math.max(
        0,
        response.responded_at_unix_ms - response.first_item_at_unix_ms,
      ),
      workTokens: response.usage.input,
    });
  }

  #operationEndpoint(operation: RunnerOperationState): ModelEndpoint {
    return (
      this.#leaseEndpoints.get(operation.start.operation_id) ??
      operationEndpoint(operation)
    );
  }

  getOperation(operationId: string): RunnerOperationState | undefined {
    return this.#operations.get(operationId);
  }

  allOperations(): IterableIterator<RunnerOperationState> {
    return this.#operations.values();
  }
}

const capacitySignal = (): CapacitySignal => {
  let notify!: () => void;
  const changed = new Promise<void>((resolve) => {
    notify = resolve;
  });
  return { changed, notify };
};

// A missed wake costs at most this long.
const CAPACITY_RECHECK_INTERVAL_MS = 5_000;

const waitForCapacityChange = (
  changed: Promise<void>,
  signal: AbortSignal,
): Promise<void> =>
  new Promise<void>((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason);
      return;
    }
    const finish = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", abort);
    };
    const abort = () => {
      finish();
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      finish();
      resolve();
    }, CAPACITY_RECHECK_INTERVAL_MS);
    signal.addEventListener("abort", abort, { once: true });
    void changed.then(() => {
      finish();
      resolve();
    });
  });

const MAX_RETIRED_OPERATION_PREPARATIONS = 1_024;

const retireOperationPreparation = (
  connection: ConnectedRunner,
  prepare: OperationPrepare,
): void => {
  const retired = connection.retiredOperationPreparations;
  if (
    retired.size >= MAX_RETIRED_OPERATION_PREPARATIONS &&
    !retired.has(prepare.operation_id)
  ) {
    const oldestOperationId = retired.keys().next().value;
    if (oldestOperationId !== undefined) retired.delete(oldestOperationId);
  }
  retired.set(prepare.operation_id, {
    commandId: prepare.command_id,
    identity: operationMCPPrepareIdentity(prepare),
  });
};

const operationPreparedMatches = (
  prepare: RetiredOperationPreparation,
  outcome: OperationPrepared,
): boolean =>
  outcome.command_id === prepare.commandId &&
  outcome.prepare_command_id === prepare.commandId &&
  isDeepStrictEqual(operationMCPPrepareIdentity(outcome), prepare.identity);

export const operationMCPPrepareIdentity = (
  value: OperationPrepare | OperationPrepared,
) => ({
  protocol_version: value.protocol_version,
  host_access: value.host_access,
  tenant_id: value.tenant_id,
  registration_id: value.registration_id,
  assignment_revision: value.assignment_revision,
  runner_id: value.runner_id,
  execution_context_key: value.execution_context_key,
  runtime_instance_id: value.runtime_instance_id,
  context_view_ref: value.context_view_ref,
  agent_id: value.agent_id,
  operation_id: value.operation_id,
  connection_epoch: value.connection_epoch,
  runner_revision: value.runner_revision,
  generation: value.generation,
  execution_lease_id: value.execution_lease_id,
  workspace_grant_id: value.workspace_grant_id,
  runtime_type: value.runtime_type,
});

function operationEndpoint(operation: RunnerOperationState): ModelEndpoint {
  const model = operation.start.request.runtime.model;
  return {
    computerId: operation.start.runner_id,
    runtimeType: operation.start.runtime_type,
    ...(model ? { model } : {}),
  };
}

/**
 * Asks the lowest-priority Run below priority that can yield to do so. One
 * yield at a time: the place it frees goes to the waiter that asked.
 */
function yieldLowerRun(
  operations: readonly RunnerOperationState[],
  priority: number,
): void {
  if (operations.some((operation) => operation.yielding)) return;
  const lower = operations
    .filter((operation) => operation.priority > priority)
    .sort((a, b) => b.priority - a.priority);
  for (const operation of lower) if (operation.requestYield()) return;
}

export function filterOperationTargetForDaemon(
  target: RunnerOperationTarget,
  daemonVersion: string,
  queueWaitMs?: number,
  supportsMcpToolsBaseline = true,
): RunnerOperationTarget {
  const supportsQueueWaitMs = isComputerVersionAtLeast(
    daemonVersion,
    FIRST_LOCAL_HEALTH_TUNING_COMPUTER_VERSION,
  );
  const attachQueueWaitMs =
    supportsQueueWaitMs &&
    queueWaitMs !== undefined &&
    Number.isFinite(queueWaitMs) &&
    queueWaitMs >= 0;
  const stripQueueWaitMs =
    !supportsQueueWaitMs && target.request.queue_wait_ms !== undefined;
  const stripStopHook =
    !isComputerVersionAtLeast(
      daemonVersion,
      FIRST_STOP_HOOK_COMPUTER_VERSION,
    ) && target.request.run_context.stop_hook !== undefined;
  const stripWorktreeIsolation =
    !isComputerVersionAtLeast(
      daemonVersion,
      FIRST_AGENT_TASK_WORKTREE_COMPUTER_VERSION,
    ) && target.request.run_context.worktree_isolation !== undefined;
  const stripPreviousSession =
    !isComputerVersionAtLeast(
      daemonVersion,
      FIRST_PREVIOUS_SESSION_COMPUTER_VERSION,
    ) && target.request.previous_session !== undefined;
  const stripMcpBaselineIdentity =
    !supportsMcpToolsBaseline &&
    target.request.run_resources.mcp_servers.some(
      (server) =>
        server.server_id !== undefined ||
        server.transport !== undefined ||
        server.endpoint_fingerprint !== undefined,
    );
  if (
    !attachQueueWaitMs &&
    !stripQueueWaitMs &&
    !stripStopHook &&
    !stripWorktreeIsolation &&
    !stripPreviousSession &&
    !stripMcpBaselineIdentity
  ) {
    return target;
  }
  const filteredRequest = { ...target.request };
  if (attachQueueWaitMs) {
    filteredRequest.queue_wait_ms = Math.trunc(queueWaitMs);
  } else if (stripQueueWaitMs) {
    delete filteredRequest.queue_wait_ms;
  }
  if (stripStopHook || stripWorktreeIsolation) {
    const filteredRunContext = { ...filteredRequest.run_context };
    if (stripStopHook) {
      delete filteredRunContext.stop_hook;
    }
    if (stripWorktreeIsolation) {
      delete filteredRunContext.worktree_isolation;
    }
    filteredRequest.run_context = filteredRunContext;
  }
  if (stripPreviousSession) {
    delete filteredRequest.previous_session;
  }
  if (stripMcpBaselineIdentity) {
    filteredRequest.run_resources = {
      ...filteredRequest.run_resources,
      mcp_servers: filteredRequest.run_resources.mcp_servers.map(
        ({
          server_id: _serverId,
          transport: _transport,
          endpoint_fingerprint: _endpointFingerprint,
          ...legacyDescriptor
        }) => legacyDescriptor,
      ),
    };
  }
  return {
    ...target,
    request: filteredRequest,
  };
}
