import { assert, choice, host, test, type Choice } from "@anomaly/tear/mbt";

import type { AgentRunnerCommand } from "./agent-runner-desired-state.js";
import { AgentRunnerLifecycle } from "./agent-runner-lifecycle.js";
import type {
  ConnectedRunner,
  RunnerGatewayContext,
  RunnerGatewayControllers,
} from "./runner-gateway-context.js";

type CompId = "comp-1" | "comp-2";

type Act =
  | { op: "ensureOn"; computerId: CompId; modelId: string }
  | { op: "notePlacement"; computerId: CompId }
  | { op: "deleteAgent" }
  | { op: "refreshPlacements"; computerId: CompId }
  | { op: "toggleModelEffort"; computerId: CompId; effort: "low" | "high" }
  | { op: "resolveSend"; sendId: number; state: "ready" | "removed" }
  | { op: "disconnect"; computerId: CompId }
  | { op: "connect"; computerId: CompId };

interface Reply {
  op: string;
  detail?: string;
}

interface Deferred<T> {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
  readonly reject: (reason?: unknown) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

interface PendingSend {
  readonly id: number;
  readonly computerId: CompId;
  readonly command: AgentRunnerCommand;
  readonly deferred: Deferred<void>;
  settled: boolean;
}

interface Snap {
  readonly placesComp1: boolean;
  readonly placesComp2: boolean;
  readonly rawAssignedComp1: boolean;
  readonly rawAssignedComp2: boolean;
  readonly pendingSends: number;
  readonly deletedYetPlaced: boolean;
  readonly placedOnMultipleComputers: boolean;
  readonly staleEnsureAfterDelete: boolean;
}

const TENANT_ID = "tenant-1";
const AGENT_ID = "agent-1";

class LifecycleHarness {
  readonly lifecycle: AgentRunnerLifecycle;
  readonly connections = new Map<CompId, ConnectedRunner>();
  readonly connected = new Map<CompId, boolean>([
    ["comp-1", true],
    ["comp-2", true],
  ]);
  readonly efforts = new Map<CompId, readonly string[]>([
    ["comp-1", ["low"]],
    ["comp-2", ["low"]],
  ]);
  readonly pendingSends: PendingSend[] = [];
  nextSendId = 1;
  nextCommandId = 1;
  assignmentRevision = 1;
  agentDeleted = false;
  pendingMutations = 0;
  staleEnsureAfterDelete = false;

  constructor() {
    const context = {
      agentRunnerReadyTimeoutMs: 60_000,
    } as unknown as RunnerGatewayContext;

    const owners = {
      cli: () => ({
        observeAgentRunnerOutcome: () => undefined,
      }),
      connections: () => ({
        getConnection: (computerId: string) =>
          this.connected.get(computerId as CompId)
            ? this.connections.get(computerId as CompId)
            : undefined,
        requireLocalPlacement: (placement: { computerId: string }) => {
          if (!this.connected.get(placement.computerId as CompId)) {
            throw new Error("computer offline");
          }
        },
        disconnect: (conn: ConnectedRunner) => {
          this.connected.set(conn.runnerId as CompId, false);
          this.lifecycle.rejectAgentRunnerStateWaitersForComputer(
            conn.runnerId,
          );
        },
      }),
      operations: () => ({
        wakeCapacityWaiters: () => undefined,
      }),
      preparation: () => ({
        runtimeModelsForComputer: (computerId: string) => ({
          codex: [
            {
              id: "gpt-5",
              runtimeModel: "gpt-5",
              reasoningEfforts: [
                ...(this.efforts.get(computerId as CompId) ?? ["low"]),
              ],
            },
          ],
        }),
      }),
    } as unknown as Pick<
      RunnerGatewayControllers,
      "cli" | "connections" | "operations" | "preparation"
    >;

    this.lifecycle = new AgentRunnerLifecycle(context, owners);
    this.initConnection("comp-1");
    this.initConnection("comp-2");
  }

  private initConnection(computerId: CompId): void {
    const recon = this.lifecycle.createReconciliation({
      computerId,
      connectionEpoch: 1,
      createId: () => `cmd-${this.nextCommandId++}`,
      send: (command) => {
        const deferred = createDeferred<void>();
        this.pendingSends.push({
          id: this.nextSendId++,
          computerId,
          command,
          deferred,
          settled: false,
        });
        return deferred.promise;
      },
      onReady: async () => undefined,
    });
    const conn = {
      computerId,
      connected: true,
      agentRunnerReconciliation: recon,
    } as unknown as ConnectedRunner;
    this.connections.set(computerId, conn);
    this.connected.set(computerId, true);
  }

  private async settle(): Promise<void> {
    for (let i = 0; i < 6; i += 1) {
      await Promise.resolve();
    }
  }

  async perform(a: Act): Promise<Reply> {
    switch (a.op) {
      case "ensureOn": {
        this.agentDeleted = false;
        const rev = ++this.assignmentRevision;
        this.pendingMutations += 1;
        void this.lifecycle
          .ensureReadyLocalAgentRunner({
            agentId: AGENT_ID,
            modelId: a.modelId,
            reasoningEffort: "high",
            placement: {
              type: "local",
              tenantId: TENANT_ID,
              ownerActorId: "u1",
              computerId: a.computerId,
              runtimeType: "codex",
              workspaceGrantId: "wg-1",
              assignmentRevision: rev,
            },
          })
          .catch(() => undefined)
          .finally(() => {
            this.pendingMutations -= 1;
          });
        await this.settle();
        return { op: "ensureOn", detail: a.computerId };
      }

      case "notePlacement": {
        this.agentDeleted = false;
        this.pendingMutations += 1;
        void this.lifecycle
          .noteAgentPlacement(AGENT_ID, a.computerId)
          .catch(() => undefined)
          .finally(() => {
            this.pendingMutations -= 1;
          });
        await this.settle();
        return { op: "notePlacement", detail: a.computerId };
      }

      case "deleteAgent": {
        // Like ensure and placement, record intent in mutation submission order.
        // A delayed completion must not undo a later queued ensure.
        this.agentDeleted = true;
        this.pendingMutations += 1;
        void this.lifecycle
          .finalizeDeletedLocalAgentRunner(AGENT_ID)
          .catch(() => undefined)
          .finally(() => {
            this.pendingMutations -= 1;
          });
        await this.settle();
        return { op: "deleteAgent" };
      }

      case "refreshPlacements": {
        void this.lifecycle
          .refreshComputerPlacements(a.computerId)
          .catch(() => undefined);
        await this.settle();
        return { op: "refreshPlacements", detail: a.computerId };
      }

      case "toggleModelEffort": {
        this.efforts.set(
          a.computerId,
          a.effort === "high" ? ["low", "high"] : ["low"],
        );
        return {
          op: "toggleModelEffort",
          detail: `${a.computerId}:${a.effort}`,
        };
      }

      case "resolveSend": {
        const item = this.pendingSends.find(
          (s) => s.id === a.sendId && !s.settled,
        );
        if (!item) return { op: "resolveSend", detail: "missing" };
        item.settled = true;
        item.deferred.resolve();
        await this.settle();
        const conn = this.connections.get(item.computerId);
        if (conn && this.connected.get(item.computerId)) {
          if (item.command.type === "agent_runner.ensure") {
            await this.lifecycle
              .receiveAgentRunnerOutcome(conn, {
                type: "agent_runner.state",
                protocol_version: "2",
                command_id: item.command.command_id,
                connection_epoch: item.command.connection_epoch,
                runner_id: item.computerId,
                tenant_id: item.command.tenant_id,
                agent_id: item.command.agent_id,
                runner_revision: item.command.runner_revision,
                runner_pid: 1001,
                state: "ready",
                registration_id: item.command.registration_id,
                assignment_revision: item.command.assignment_revision,
              })
              .catch(() => undefined);
          } else {
            await this.lifecycle
              .receiveAgentRunnerOutcome(conn, {
                type: "agent_runner.state",
                protocol_version: "2",
                command_id: item.command.command_id,
                connection_epoch: item.command.connection_epoch,
                runner_id: item.computerId,
                tenant_id: item.command.tenant_id,
                agent_id: item.command.agent_id,
                runner_revision: item.command.runner_revision,
                state: "removed",
              })
              .catch(() => undefined);
          }
        }
        await this.settle();
        return { op: "resolveSend", detail: item.command.type };
      }

      case "disconnect": {
        this.connected.set(a.computerId, false);
        const conn = this.connections.get(a.computerId);
        if (conn) (conn as { connected: boolean }).connected = false;
        this.lifecycle.rejectAgentRunnerStateWaitersForComputer(a.computerId);
        await this.settle();
        return { op: "disconnect", detail: a.computerId };
      }

      case "connect": {
        this.initConnection(a.computerId);
        const conn = this.connections.get(a.computerId)!;
        const placements = this.lifecycle.connectionPlacements(
          a.computerId,
          [],
        );
        await conn.agentRunnerReconciliation
          .start(placements, [])
          .catch(() => undefined);
        await this.settle();
        return { op: "connect", detail: a.computerId };
      }
    }
  }

  observe(): Snap {
    const placesComp1 = this.lifecycle.places("comp-1", TENANT_ID, AGENT_ID);
    const placesComp2 = this.lifecycle.places("comp-2", TENANT_ID, AGENT_ID);
    const rawAssignedComp1 = this.lifecycle.hasAssignedPlacement(
      "comp-1",
      TENANT_ID,
      AGENT_ID,
    );
    const rawAssignedComp2 = this.lifecycle.hasAssignedPlacement(
      "comp-2",
      TENANT_ID,
      AGENT_ID,
    );
    const pendingSends = this.pendingSends.filter((s) => !s.settled).length;
    const stuckMutationWithNoPendingWork =
      this.pendingMutations > 0 &&
      pendingSends === 0 &&
      Boolean(this.connected.get("comp-1")) &&
      Boolean(this.connected.get("comp-2"));

    return {
      placesComp1,
      placesComp2,
      rawAssignedComp1,
      rawAssignedComp2,
      pendingSends,
      deletedYetPlaced:
        this.agentDeleted &&
        this.pendingMutations === 0 &&
        pendingSends === 0 &&
        (placesComp1 || placesComp2),
      placedOnMultipleComputers:
        this.pendingMutations === 0 &&
        pendingSends === 0 &&
        placesComp1 &&
        placesComp2,
      staleEnsureAfterDelete: stuckMutationWithNoPendingWork,
    };
  }

  close(): void {
    for (const s of this.pendingSends) {
      if (!s.settled) {
        s.settled = true;
        s.deferred.reject(new Error("closed"));
      }
    }
    this.lifecycle.rejectAgentRunnerStateWaitersForComputer("comp-1");
    this.lifecycle.rejectAgentRunnerStateWaitersForComputer("comp-2");
  }
}

const lifecycleHost = host<LifecycleHarness, Act, Reply, Snap>({
  open: () => new LifecycleHarness(),
  act: (app, a) => app.perform(a),
  round: (app, actions) => Promise.all(actions.map((a) => app.perform(a))),
  observe: (app) => app.observe(),
  close: (app) => app.close(),
});

export default test<Act, Record<string, never>, { lc: typeof lifecycleHost }>({
  id: "agent-runner-lifecycle",
  maxSteps: 14,
  hosts: { lc: lifecycleHost },
  choices(w): Choice<Act>[] {
    const app = w.apps.lc;
    const out: Choice<Act>[] = [
      choice({ op: "ensureOn", computerId: "comp-1", modelId: "gpt-5" }, 3),
      choice({ op: "ensureOn", computerId: "comp-2", modelId: "gpt-5" }, 2),
      choice({ op: "notePlacement", computerId: "comp-2" }, 2),
      choice({ op: "deleteAgent" }, 2),
      choice({ op: "refreshPlacements", computerId: "comp-1" }, 4),
      choice({ op: "refreshPlacements", computerId: "comp-2" }, 2),
      choice(
        { op: "toggleModelEffort", computerId: "comp-1", effort: "high" },
        3,
      ),
      choice(
        { op: "toggleModelEffort", computerId: "comp-1", effort: "low" },
        2,
      ),
    ];
    if (app.connected.get("comp-1")) {
      out.push(choice({ op: "disconnect", computerId: "comp-1" }));
    } else {
      out.push(choice({ op: "connect", computerId: "comp-1" }, 2));
    }
    for (const s of app.pendingSends) {
      if (!s.settled) {
        out.push(
          choice({ op: "resolveSend", sendId: s.id, state: "ready" }, 4),
        );
      }
    }
    return out;
  },
  act(w, a) {
    w.hosts.lc.send(a);
  },
  check(w) {
    const s = w.snapshots.lc;
    assert(
      !s.deletedYetPlaced,
      "deleted-agent-not-placed",
      "deleted agent still has desired placement after mutations settled",
    );
    assert(
      !s.placedOnMultipleComputers,
      "agent-placed-on-at-most-one-computer",
      "agent has desired placements on both comp-1 and comp-2 after settling",
    );
    assert(
      !s.staleEnsureAfterDelete,
      "ensure-not-stuck-after-reconcile-settles",
      "ensureReadyLocalAgentRunner is still waiting for readiness even though all daemon commands settled and both computers are connected",
    );
  },
});
