import { describe, expect, it, vi } from "vitest";
import { createBuiltinAgentFeatures } from "../../../src/agent/agent-features/builtin.js";
import {
  createContextRuntimeActivator,
  createContextViewSessions,
  type ContextRuntimeBackendActivation,
} from "../../../src/agent/executor/activation.js";
import {
  encodeExecutionContextRef,
  type ExecutionContextRef,
} from "../../../src/agent/executor/context-ref.js";
import type {
  AgentProvider,
  AgentRun,
  RuntimeSession,
} from "../../../src/agent/executor/provider.js";
import type { AgentLogger } from "../../../src/agent/observability/agent-log.js";
import { AgentRunnerDesiredStateError } from "../../../src/agent/runner-gateway/agent-runner-desired-state.js";
import { LocalRuntimeAdmissionUnavailableError } from "../../../src/agent/runner-gateway/local-computer-management.js";

const metaRef = (): ExecutionContextRef => ({
  kind: "meta",
  agentId: "agent-test",
  roomId: "room-test",
});

const silentLogger = (): AgentLogger => {
  const logger: AgentLogger = {
    log: vi.fn(),
    child: () => logger,
  };
  return logger;
};

const fakeProvider = (
  overrides: Partial<AgentProvider> = {},
): AgentProvider => ({
  async createSession(): Promise<RuntimeSession> {
    return { threadId: "thread-1" };
  },
  async resumeSession(session: RuntimeSession): Promise<RuntimeSession> {
    return session;
  },
  async startRun(): Promise<AgentRun> {
    return {
      events: (async function* () {})(),
      cancel() {},
      async wait() {
        return {
          finalResponse: "ok",
          session: { threadId: "thread-1" },
          usage: undefined,
        };
      },
    };
  },
  async steer() {
    return { turnId: "turn-1" };
  },
  async close() {},
  ...overrides,
});

const fakeBackendActivation = (
  provider: AgentProvider,
  overrides: Partial<ContextRuntimeBackendActivation> = {},
): ContextRuntimeBackendActivation => ({
  provider,
  runtimeName: "fake-runtime",
  sessionSpec: {
    workingDirectory: "/runtime/workspace",
    threadName: "Test Agent",
    sandboxMode: "workspace-write",
    resources: { mcpServers: [] },
  },
  setActiveRunContext() {},
  async synchronize() {},
  async deactivate() {},
  ...overrides,
});

describe("ContextRuntimeActivator placement drift handling", () => {
  it("prepareNextRun returns false after resolveInstructionTier when placement drifted", async () => {
    const callOrder: string[] = [];
    let placementCurrent = true;
    const provider = fakeProvider();
    const ref = metaRef();
    const activator = createContextRuntimeActivator({
      features: createBuiltinAgentFeatures({
        services: { logger: silentLogger() },
      }),
      contextHost: {
        prepareRuntimeView: async () => ({
          ref,
          contextKey: encodeExecutionContextRef(ref),
          mappings: [],
        }),
        async releaseRuntimeView() {},
      },
      viewSessions: createContextViewSessions(),
      resolveBackend: () => ({
        async preflight() {
          return { instructionTier: "compact" };
        },
        async activate() {
          return fakeBackendActivation(provider, {
            resolveInstructionTier: async () => {
              callOrder.push("resolveInstructionTier");
              return "compact";
            },
            isPlacementCurrent: () => {
              callOrder.push("isPlacementCurrent");
              return placementCurrent;
            },
          });
        },
      }),
      logger: silentLogger(),
    });
    const active = await activator.activate({
      ref,
      tenantId: "tenant-test",
      actorId: "actor-test",
      mode: "start",
      agent: { name: "Test Agent", instructions: "base" },
      runtime: { type: "local" },
      resources: { skills: [], mcpServers: [] },
      checkpointRuntimeSession: vi.fn(),
    });
    try {
      expect(await active.prepareNextRun?.(new AbortController().signal)).toBe(
        true,
      );
      expect(callOrder).toEqual([
        "resolveInstructionTier",
        "isPlacementCurrent",
      ]);

      placementCurrent = false;
      expect(await active.prepareNextRun?.(new AbortController().signal)).toBe(
        false,
      );
    } finally {
      await active.deactivate();
    }
  });

  it("converts AgentRunnerDesiredStateError and LocalRuntimeAdmissionUnavailableError from provider.startRun", async () => {
    let startError: Error = new AgentRunnerDesiredStateError(
      "Agent Runner placement does not match Operation",
    );
    const provider = fakeProvider({
      async startRun() {
        throw startError;
      },
    });
    const ref = metaRef();
    const activator = createContextRuntimeActivator({
      features: createBuiltinAgentFeatures({
        services: { logger: silentLogger() },
      }),
      contextHost: {
        prepareRuntimeView: async () => ({
          ref,
          contextKey: encodeExecutionContextRef(ref),
          mappings: [],
        }),
        async releaseRuntimeView() {},
      },
      viewSessions: createContextViewSessions(),
      resolveBackend: () => ({
        async activate() {
          return fakeBackendActivation(provider);
        },
      }),
      logger: silentLogger(),
    });
    const active = await activator.activate({
      ref,
      tenantId: "tenant-test",
      actorId: "actor-test",
      mode: "start",
      agent: { name: "Test Agent", instructions: "base" },
      runtime: { type: "local" },
      resources: { skills: [], mcpServers: [] },
      checkpointRuntimeSession: vi.fn(),
    });
    try {
      await expect(
        active.provider.startRun(
          active.runtimeSession,
          { type: "text", text: "turn 2" },
          {},
        ),
      ).rejects.toMatchObject({
        name: "ProviderRunStartError",
        effect: "definitely_not_started",
        message: "Agent Runner placement does not match Operation",
      });

      startError = new LocalRuntimeAdmissionUnavailableError(
        'Local Computer runtime "pi" is unavailable (status: error)',
      );
      await expect(
        active.provider.startRun(
          active.runtimeSession,
          { type: "text", text: "turn 2" },
          {},
        ),
      ).rejects.toMatchObject({
        name: "ProviderRunAdmissionUnavailableError",
        effect: "definitely_not_started",
        message: 'Local Computer runtime "pi" is unavailable (status: error)',
      });
    } finally {
      await active.deactivate();
    }
  });
});
