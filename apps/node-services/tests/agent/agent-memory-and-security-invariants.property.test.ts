import {
  createHash,
  createHmac,
  generateKeyPairSync,
  randomUUID,
  sign as cryptoSign,
} from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import type { RunnerHello } from "@linger/wire-contracts/runner-gateway/types";
import { parseDaemonToAgentEnvelope } from "@linger/wire-contracts/runner-gateway/validator";
import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";

import { composeContextFeatures } from "../../src/agent/agent-features/compose.js";
import { createAgentMemoryFeature } from "../../src/agent/agent-features/agent-memory/feature.js";
import {
  applyExplicitForget,
  MemoryTurnGuard,
  nextFenceState,
  reconcileSilentMemoryDeletions,
} from "../../src/agent/agent-features/agent-memory/guardrail.js";
import {
  applyMemoryEdits,
  extractExplicitForgetsFromEdits,
  InvalidMemoryOutputError,
} from "../../src/agent/agent-features/agent-memory/sections.js";
import type { ExecutionContextRef } from "../../src/agent/executor/context-ref.js";
import {
  ProviderRunCleanupError,
  ProviderRunInterruptedError,
  type AgentInput,
  type AgentProvider,
  type AgentRun,
  type ExecutionSpec,
  type ProviderSessionOptions,
  type ProviderSteerOptions,
  type RunResult,
  type RuntimeSession,
} from "../../src/agent/executor/provider.js";
import { RunLoop } from "../../src/agent/executor/run-loop.js";
import type { Message } from "../../src/agent/executor/types.js";
import { createAgentContextHost } from "../../src/agent/executor/workspace.js";
import {
  createAgentLogger,
  type AgentLogger,
} from "../../src/agent/observability/agent-log.js";
import { mergePromptInputContribution } from "../../src/agent/prompt/input-contribution-merger.js";
import {
  computerDaemonIdentityProofPayload,
  ComputerDaemonIdentityStaleError,
  createComputerDaemonIdentityVerifier,
} from "../../src/agent/runner-gateway/daemon-identity-verifier.js";
import { LocalMcpRelay } from "../../src/agent/runner-gateway/local-mcp-relay.js";
import { TeamHubRunnerCredentialAuthority } from "../../src/agent/runner-gateway/runner-credential-authority.js";
import { LocalTtsSynthesizeFailedError } from "../../src/agent/runner-gateway/runner-local-tts.js";
import { RunnerOperationState } from "../../src/agent/runner-gateway/runner-operation.js";
import { TestContextRuntimeState } from "./test-support/context-runtime-state.js";
import { createTestFeatureAssembly } from "./test-support/executor-features.js";
import { Deferred } from "./test-support/fake-activator.js";
import { createTestLocalComputerRegistry } from "./test-support/local-computer-registry.js";
import { readyContextScope } from "./test-support/ready-context-view.js";
import { CURRENT_RUNNER_CAPABILITIES } from "./test-support/runner-capabilities.js";
import { createTestRunnerGateway } from "./test-support/runner-gateway.js";
import {
  authenticatedPrincipal,
  hello,
  RecordingPeer,
  sequenceIds,
} from "./runner-gateway/runner-gateway-fixtures.js";

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) {
    await fn().catch(() => undefined);
  }
  await Promise.all(
    tempDirs
      .splice(0)
      .map((dir) => fs.rm(dir, { recursive: true, force: true })),
  );
  vi.restoreAllMocks();
});

const silentLogger: AgentLogger = {
  log: () => undefined,
  child: () => silentLogger,
};

const safeIdArb = fc.stringMatching(/^[A-Za-z0-9][A-Za-z0-9_-]{0,14}$/);
const safeFactArb = fc.stringMatching(/^[A-Za-z][A-Za-z0-9 ]{2,24}$/);

describe("Agent Memory CommonMark fences, scoped forgets, edits & serialized feature reconciliation (bb37a450b)", () => {
  it("nextFenceState obeys CommonMark opening/closing fence rules (agent-memory-commonmark-fence-state-machine)", () => {
    const fenceCharArb = fc.constantFrom<"`" | "~">("`", "~");
    const indentArb = fc.integer({ min: 0, max: 5 });
    const countArb = fc.integer({ min: 1, max: 7 });

    // Opening fence rules when currentFence === undefined.
    fc.assert(
      fc.property(
        indentArb,
        fenceCharArb,
        countArb,
        fc.constantFrom("", "ts", "md info", "has`backtick"),
        (indent, ch, count, info) => {
          const line = `${" ".repeat(indent)}${ch.repeat(count)}${info}`;
          const res = nextFenceState(line, undefined);
          const shouldOpen =
            indent <= 3 && count >= 3 && !(ch === "`" && info.includes("`"));
          if (shouldOpen) {
            expect(res).toEqual({ fence: ch.repeat(count), isFenceLine: true });
          } else {
            expect(res).toEqual({ fence: undefined, isFenceLine: false });
          }
        },
      ),
      { numRuns: 100 },
    );

    // Closing fence rules when currentFence is active.
    fc.assert(
      fc.property(
        fenceCharArb,
        fc.integer({ min: 3, max: 6 }),
        indentArb,
        fenceCharArb,
        fc.integer({ min: 1, max: 8 }),
        fc.constantFrom("", "  ", "\t", " trailing-info"),
        (openCh, openLen, indent, closeCh, closeLen, suffix) => {
          const currentFence = openCh.repeat(openLen);
          const line = `${" ".repeat(indent)}${closeCh.repeat(closeLen)}${suffix}`;
          const res = nextFenceState(line, currentFence);
          const hasTrailingInfo = suffix.trim().length > 0;
          const shouldClose =
            indent <= 3 &&
            closeCh === openCh &&
            closeLen >= openLen &&
            !hasTrailingInfo;
          if (shouldClose) {
            expect(res).toEqual({ fence: undefined, isFenceLine: true });
          } else {
            expect(res).toEqual({ fence: currentFence, isFenceLine: false });
          }
        },
      ),
      { numRuns: 120 },
    );
  });

  it("reconcileSilentMemoryDeletions is idempotent, preserves unforgotten copies across sections, and applyExplicitForget protects fenced code (agent-memory-scoped-forget-and-silent-delete-reconciliation)", () => {
    fc.assert(
      fc.property(
        safeFactArb,
        safeFactArb,
        safeFactArb,
        (sharedFact, onlyAFact, codeLine) => {
          fc.pre(
            sharedFact.trim() !== onlyAFact.trim() &&
              sharedFact.trim() !== codeLine.trim() &&
              onlyAFact.trim() !== codeLine.trim(),
          );
          const baseline = [
            "## Section A",
            `- ${sharedFact}`,
            `- ${onlyAFact}`,
            "```md",
            `- ${sharedFact}`,
            `- ${codeLine}`,
            "```",
            "",
            "## Section B",
            `- ${sharedFact}`,
            "",
          ].join("\n");

          // Explicit forget scoped to Section A removes sharedFact ONLY in Section A (outside fences),
          // leaving fenced code and Section B intact.
          const forgot = applyExplicitForget(baseline, {
            forgottenSectionLines: [
              { section: "Section A", line: `- ${sharedFact}` },
            ],
          });
          expect(forgot.markdown).toContain("```md");
          expect(forgot.markdown).toContain(`- ${codeLine}`);
          const secBIdx = forgot.markdown.indexOf("## Section B");
          expect(secBIdx).toBeGreaterThan(-1);
          expect(forgot.markdown.slice(secBIdx)).toContain(`- ${sharedFact}`);

          // Reconciling a candidate that drops Section B's copy while only Section A was forgotten
          // MUST restore Section B's copy and be strictly idempotent.
          const droppedBoth = [
            "## Section A",
            `- ${onlyAFact}`,
            "",
            "## Section B",
            "",
          ].join("\n");
          const rec1 = reconcileSilentMemoryDeletions(baseline, droppedBoth, {
            forgottenSectionLines: [
              { section: "Section A", line: `- ${sharedFact}` },
            ],
          });
          expect(rec1.restored).toBe(true);
          expect(
            rec1.restoredEntries.some(
              (e) =>
                e.section === "Section B" && e.line.includes(sharedFact.trim()),
            ),
          ).toBe(true);

          const rec2 = reconcileSilentMemoryDeletions(baseline, rec1.markdown, {
            forgottenSectionLines: [
              { section: "Section A", line: `- ${sharedFact}` },
            ],
          });
          expect(rec2.restored).toBe(false);
          expect(rec2.restoredEntries).toEqual([]);

          // MemoryTurnGuard.clear() empties both baselines and explicit forgets.
          const guard = new MemoryTurnGuard();
          guard.captureBaseline("a1", baseline);
          guard.recordExplicitForget("a1", {
            forgottenLines: [`- ${onlyAFact}`],
          });
          guard.clear();
          expect(guard.getBaseline("a1")).toBeUndefined();
        },
      ),
      { numRuns: 40 },
    );
  });

  it("applyMemoryEdits rejects unclosed fences and heading injection, protects fenced lines on forget, and extractExplicitForgetsFromEdits emits scoped targets (agent-memory-section-edits-unclosed-fence-and-scoped-forgets)", () => {
    fc.assert(
      fc.property(
        fc.constantFrom("```", "~~~~"),
        safeFactArb,
        safeFactArb,
        (fence, fact, fencedLine) => {
          fc.pre(fact.trim() !== fencedLine.trim());
          const initial = [
            "## Facts",
            "",
            `- ${fact}`,
            fence,
            `- ${fact}`,
            `- ${fencedLine}`,
            fence,
            "",
          ].join("\n");

          // Unclosed fence in add or replace throws InvalidMemoryOutputError.
          expect(() =>
            applyMemoryEdits(initial, [
              { op: "add", heading: "NewSec", content: `${fence}\n- dangling` },
            ]),
          ).toThrow(InvalidMemoryOutputError);

          expect(() =>
            applyMemoryEdits(initial, [
              {
                op: "replace",
                heading: "Facts",
                content: `${fence}\n- unclosed`,
              },
            ]),
          ).toThrow(InvalidMemoryOutputError);

          // Injecting another section heading outside a fence throws InvalidMemoryOutputError.
          expect(() =>
            applyMemoryEdits(initial, [
              {
                op: "add",
                heading: "Another",
                content: `- ok\n## Injected\n- bad`,
              },
            ]),
          ).toThrow(InvalidMemoryOutputError);

          // Forget edit removes unfenced target line while keeping fenced block & interior intact.
          const afterForget = applyMemoryEdits(initial, [
            { op: "forget", heading: "Facts", content: `- ${fact}` },
          ]);
          expect(afterForget).toContain(
            `${fence}\n- ${fact}\n- ${fencedLine}\n${fence}`,
          );

          // extractExplicitForgetsFromEdits emits section-scoped forgottenSectionLines (never global forgottenLines)
          // and skips empty headings.
          const extracted = extractExplicitForgetsFromEdits([
            { op: "forget", heading: "## Facts", content: `- ${fact}` },
            { op: "forget", heading: "###  ", content: "- ignored" },
            { op: "forget", heading: "Obsolete", content: "*" },
          ]);
          expect(extracted.forgottenLines).toBeUndefined();
          expect(extracted.forgottenSectionLines).toEqual([
            { section: "Facts", line: `- ${fact.trim()}` },
          ]);
          expect(extracted.forgottenHeadings).toEqual(["Obsolete"]);
        },
      ),
      { numRuns: 35 },
    );
  });

  it("createAgentMemoryFeature serializes per-agent reconciles, survives errors, and forgets agent only when refcount reaches 0 after settlement (agent-memory-feature-serialized-reconcile-and-context-refcount)", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 2, max: 4 }),
        fc.boolean(),
        fc.boolean(),
        async (terminalCount, failFirstWrite, rebindBeforeSettle) => {
          const guard = new MemoryTurnGuard();
          const baseline = "## Notes\n\n- keep-me\n";
          guard.captureBaseline("agent-ser", baseline);

          let inFlight = 0;
          let maxInFlight = 0;
          let readCount = 0;
          let writeCount = 0;
          const gates: Deferred<void>[] = [];
          const trackedTasks: Promise<unknown>[] = [];

          const feature = createAgentMemoryFeature({
            agentMemory: {
              recordRun: async () => undefined,
              wake: async () => undefined,
            },
            agentMemoryProjection: {
              prepare: async () => ({}),
            },
            memoryTurnGuard: guard,
            memoryFileStore: {
              read: async () => {
                inFlight += 1;
                maxInFlight = Math.max(maxInFlight, inFlight);
                readCount += 1;
                const gate = new Deferred<void>();
                gates.push(gate);
                try {
                  await gate.promise;
                  return "## Notes\n\n";
                } finally {
                  inFlight -= 1;
                }
              },
              write: async () => {
                inFlight += 1;
                maxInFlight = Math.max(maxInFlight, inFlight);
                writeCount += 1;
                try {
                  if (failFirstWrite && writeCount === 1) {
                    throw new Error("transient write fault");
                  }
                } finally {
                  inFlight -= 1;
                }
              },
            },
            logger: silentLogger,
            trackBackground: (task) => {
              trackedTasks.push(task);
            },
          });

          const bindContext = (roomId: string) => {
            const ref: ExecutionContextRef = {
              kind: "meta",
              agentId: "agent-ser",
              roomId,
            };
            const controller = new AbortController();
            const composed = composeContextFeatures({
              context: {
                ref,
                configurationRevision: "1",
                runtime: { type: "local" },
                identity: {
                  actorId: "actor-1",
                  agentType: "general",
                  sponsor: { actorId: "sponsor-1", displayName: "Sponsor" },
                },
                actorId: "actor-1",
                tenantId: "t1",
                agentName: "Bot",
                agent: { name: "Bot", instructions: "Test." },
                capabilities: [],
                signal: controller.signal,
                activeRunId: () => undefined,
                steer: async () => ({ status: "accepted" }),
                followUp: async () => ({ status: "accepted" }),
              },
              features: [feature],
              mergeInputContribution: mergePromptInputContribution,
              logger: () => undefined,
            });
            return { ref, composed, controller };
          };

          const ctx1 = bindContext("room-1");
          const ctx2 = bindContext("room-2");
          await ctx1.composed.bindSources({ bootstrap: "new" });
          await ctx2.composed.bindSources({ bootstrap: "new" });

          // Fire concurrent terminal events for the same agent.
          for (let i = 0; i < terminalCount; i += 1) {
            ctx1.composed.onRunTerminal({
              runId: `run-${i}`,
              terminal: { type: "succeeded", finalResponse: "ok" },
            });
          }

          // Releasing ctx1 while ctx2 is still active must NOT forget the agent
          // (release awaits pending reconciles, so start it before draining gates).
          const release1 = ctx1.composed.release();
          expect(guard.getBaseline("agent-ser")).toBeDefined();

          // Start releasing ctx2 while reconciles are still in flight.
          const release2 = ctx2.composed.release();
          let ctx3: ReturnType<typeof bindContext> | undefined;
          if (rebindBeforeSettle) {
            ctx3 = bindContext("room-3");
            await ctx3.composed.bindSources({ bootstrap: "new" });
          }

          // Drain serialized reconcile gates one by one.
          for (let i = 0; i < terminalCount; i += 1) {
            await vi.waitFor(() => expect(gates.length).toBe(i + 1));
            expect(maxInFlight).toBe(1);
            gates[i]!.resolve();
          }

          await Promise.all([release1, release2]);
          await Promise.allSettled(trackedTasks);

          // Invariant 1: at most 1 reconcile ever ran concurrently, and error never blocked later ones.
          expect(maxInFlight).toBe(1);
          expect(readCount).toBe(terminalCount);

          // Invariant 2: baseline is forgotten iff refcount reached 0 with no new context bound.
          if (rebindBeforeSettle) {
            expect(guard.getBaseline("agent-ser")).toBeDefined();
            await ctx3!.composed.release();
            expect(guard.getBaseline("agent-ser")).toBeUndefined();
          } else {
            expect(guard.getBaseline("agent-ser")).toBeUndefined();
          }
        },
      ),
      { numRuns: 10 },
    );
  });
});

describe("Security, confinement, relay, credential & backpressure invariants (c8126360c, 4fc2b2e5b)", () => {
  it("MemoryTurnGuard bounds baselines to 1024 LRU and never logs raw restoredLines (agent-memory-turn-guard-lru-eviction-and-log-redaction)", () => {
    const loggedFields: Record<string, unknown>[] = [];
    const guard = new MemoryTurnGuard({
      logger: {
        log: (_level, _event, fields) => {
          if (fields) loggedFields.push(fields);
        },
      },
    });

    // Populate > 1024 agents and refresh agent-0 recency before overflow.
    for (let i = 0; i < 1_024; i += 1) {
      guard.captureBaseline(`agent-${i}`, `## Notes\n\n- secret-${i}\n`);
    }
    guard.recordExplicitForget("agent-1", { forgottenLines: ["- secret-1"] });
    // Refresh agent-0 so agent-1 becomes the oldest LRU entry.
    guard.captureBaseline("agent-0", "## Notes\n\n- refreshed-secret-0\n");
    // Adding agent-1024 evicts agent-1 (and its explicit-forget state).
    guard.captureBaseline("agent-1024", "## Notes\n\n- secret-1024\n");

    expect(guard.getBaseline("agent-1")).toBeUndefined();
    expect(guard.getBaseline("agent-0")).toBe(
      "## Notes\n\n- refreshed-secret-0\n",
    );
    expect(guard.getBaseline("agent-1024")).toBe("## Notes\n\n- secret-1024\n");

    // Trigger silent-delete restoration across arbitrary secret lines and verify warning log omits restoredLines.
    fc.assert(
      fc.property(safeFactArb, (secretLine) => {
        loggedFields.length = 0;
        guard.captureBaseline(
          "agent-log-check",
          `## Secrets\n\n- ${secretLine}\n`,
        );
        const res = guard.reconcileTurn("agent-log-check", "## Secrets\n\n");
        expect(res.restored).toBe(true);
        expect(loggedFields).toHaveLength(1);
        expect(loggedFields[0]).not.toHaveProperty("restoredLines");
        expect(JSON.stringify(loggedFields[0])).not.toContain(secretLine);
        guard.forgetAgent("agent-log-check");
        expect(guard.getBaseline("agent-log-check")).toBeUndefined();
      }),
      { numRuns: 20 },
    );
  });

  it("createAgentContextHost rejects traversal/unsafe IDs and creates zero directories outside workspace root (agent-workspace-safe-id-and-directory-confinement)", async () => {
    const parentDir = await fs.mkdtemp(path.join(os.tmpdir(), "pbt-ws-host-"));
    tempDirs.push(parentDir);
    const rootPath = path.join(parentDir, "root");
    const host = await createAgentContextHost({
      rootPath,
      logger: silentLogger,
    });

    const badIdArb = fc.constantFrom(
      "",
      "..",
      "../escape",
      "a/b",
      "a\\b",
      "-leading-dash",
      "bad\u0000id",
      "space id",
      "x".repeat(257),
    );

    const refKindArb = fc.constantFrom<"meta" | "alter_ego" | "document">(
      "meta",
      "alter_ego",
      "document",
    );

    await fc.assert(
      fc.asyncProperty(
        badIdArb,
        refKindArb,
        fc.boolean(),
        async (badId, kind, corruptAgentId) => {
          const ref: ExecutionContextRef =
            kind === "meta"
              ? {
                  kind: "meta",
                  agentId: corruptAgentId ? badId : "agent_ok",
                  roomId: corruptAgentId ? "room_ok" : badId,
                }
              : kind === "alter_ego"
                ? {
                    kind: "alter_ego",
                    agentId: corruptAgentId ? badId : "agent_ok",
                    taskId: corruptAgentId ? "task_ok" : badId,
                  }
                : {
                    kind: "document",
                    agentId: corruptAgentId ? badId : "agent_ok",
                    documentId: corruptAgentId ? "doc_ok" : badId,
                  };
          await expect(host.prepareRuntimeView(ref)).rejects.toThrow();
        },
      ),
      { numRuns: 30 },
    );

    // Parent directory must still contain ONLY "root" — zero directories escaped!
    const parentEntries = await fs.readdir(parentDir);
    expect(parentEntries).toEqual(["root"]);
  });

  it("createComputerDaemonIdentityVerifier prunes nonces by monotonic server time and enforces replay/staleness bounds (runner-gateway-daemon-identity-nonce-pruning)", () => {
    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    const spki = publicKey.export({ format: "der", type: "spki" });
    const rawPub = spki.subarray(spki.length - 32);
    const daemonId = createHash("sha256").update(rawPub).digest("base64url");

    const buildSignedHello = (nonce: string, sentAtMs: number): RunnerHello => {
      const base = {
        ...hello(),
        connection_nonce: nonce,
        sent_at: new Date(sentAtMs).toISOString(),
        daemon_identity: {
          identity_version: 1,
          daemon_id: daemonId,
          public_key: rawPub.toString("base64"),
          proof: "",
        },
      };
      const proof = cryptoSign(
        null,
        computerDaemonIdentityProofPayload(base),
        privateKey,
      ).toString("base64");
      return {
        ...base,
        daemon_identity: {
          ...base.daemon_identity,
          proof,
        },
      };
    };

    fc.assert(
      fc.property(
        fc.integer({ min: 1_000, max: 30_000 }),
        fc.integer({ min: 1, max: 5 }),
        (proofMaxAgeMs, offsetStep) => {
          let nowMs = 1_700_000_000_000;
          const verifier = createComputerDaemonIdentityVerifier({
            now: () => nowMs,
            proofMaxAgeMs,
          });

          // 1. Future-dated hello inside +proofMaxAgeMs is accepted, and replay within retention fails.
          const futureOffset = Math.min(proofMaxAgeMs, offsetStep * 100);
          const firstHello = buildSignedHello(
            "nonce-future",
            nowMs + futureOffset,
          );
          verifier.verify({ computerId: "c1", hello: firstHello });
          expect(() =>
            verifier.verify({ computerId: "c1", hello: firstHello }),
          ).toThrow(/replayed/i);

          // 2. Stale proofs beyond +/-proofMaxAgeMs always throw ComputerDaemonIdentityStaleError.
          const tooOld = buildSignedHello(
            "nonce-old",
            nowMs - proofMaxAgeMs - 1,
          );
          expect(() =>
            verifier.verify({ computerId: "c1", hello: tooOld }),
          ).toThrow(ComputerDaemonIdentityStaleError);
          const tooFuture = buildSignedHello(
            "nonce-far",
            nowMs + proofMaxAgeMs + 1,
          );
          expect(() =>
            verifier.verify({ computerId: "c1", hello: tooFuture }),
          ).toThrow(ComputerDaemonIdentityStaleError);

          // 3. Advancing monotonic server clock past acceptedServerTime + 2*proofMaxAgeMs prunes
          // nonce-future even though its client sent_at was in the future.
          nowMs += proofMaxAgeMs * 2 + 1;
          const triggerPrune = buildSignedHello("nonce-prune", nowMs);
          verifier.verify({ computerId: "c1", hello: triggerPrune });
          // Re-submitting nonce-future with fresh sent_at now succeeds because it was pruned.
          const refreshedSameNonce = buildSignedHello("nonce-future", nowMs);
          expect(() =>
            verifier.verify({ computerId: "c1", hello: refreshedSameNonce }),
          ).not.toThrow();
        },
      ),
      { numRuns: 15 },
    );
  });

  it("LocalMcpRelay rejects invalid/non-object JSON with 400 and scrubs forbidden client and upstream headers (local-mcp-relay-body-and-header-scrubbing)", async () => {
    const runIdentity = {
      computerId: "c1",
      tenantId: "t1",
      agentId: "a1",
      runnerRevision: 1,
      workspaceGrantId: "g1",
      executionRunRef: "run-1",
      executionContextKey: "ctx-1",
      runtimeInstanceId: "inst-1",
      viewDigest: "d".repeat(64),
    };

    const capturedUpstreamHeadersList: Headers[] = [];
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async (_input, init) => {
        capturedUpstreamHeadersList.push(new Headers(init?.headers));
        return new Response(
          JSON.stringify({ jsonrpc: "2.0", id: 1, result: {} }),
          {
            status: 200,
            headers: {
              "content-type": "application/json",
              "content-encoding": "gzip",
              "content-length": "999",
              "set-cookie": "sid=secret",
              "x-linger-internal": "leak",
              connection: "x-hop-secret",
              "x-hop-secret": "drop-me",
              "x-safe-header": "keep-me",
            },
          },
        );
      });

    const relay = new LocalMcpRelay({
      publicOrigin: "https://agent.test",
      authorizer: { authorizeLocalMcpRelay: () => undefined },
      auditLog: silentLogger,
    });
    cleanups.push(async () => relay.close());

    const [descriptor] = relay.register({
      run: runIdentity,
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      servers: [
        {
          name: "srv",
          url: "https://mcp.upstream.test/rpc",
          toolNames: ["ping"],
        },
      ],
    });
    const relayId = new URL(descriptor!.relay_url).pathname.split("/").at(-1)!;

    // 1. Invalid JSON or primitive/null JSON bodies ALWAYS fail closed with HTTP 400 before upstream dispatch.
    const invalidBodyArb = fc.constantFrom(
      "{not-json",
      "null",
      "true",
      "42",
      '"just-a-string"',
    );
    await fc.assert(
      fc.asyncProperty(invalidBodyArb, async (badBody) => {
        const beforeCalls = fetchSpy.mock.calls.length;
        const res = await relay.handle(
          relayId,
          new Request(descriptor!.relay_url, {
            method: "POST",
            headers: {
              authorization: `Bearer ${descriptor!.relay_token}`,
              "content-type": "application/json",
              "x-linger-operation-id": "op-1",
              "x-linger-execution-lease-id": "lease-1",
            },
            body: badBody,
          }),
        );
        expect(res.status).toBe(400);
        expect(fetchSpy.mock.calls.length).toBe(beforeCalls);
      }),
      { numRuns: 10 },
    );

    // 2. Valid JSON-RPC request scrubs hop-by-hop, Connection-nominated, x-linger-*, x-forwarded-* client headers,
    // and response scrubs set-cookie, x-linger-*, Connection-nominated, content-encoding & content-length.
    await fc.assert(
      fc.asyncProperty(safeIdArb, async (customHop) => {
        const nominated = `x-nom-${customHop.toLowerCase()}`;
        capturedUpstreamHeadersList.length = 0;
        const res = await relay.handle(
          relayId,
          new Request(descriptor!.relay_url, {
            method: "POST",
            headers: {
              authorization: `Bearer ${descriptor!.relay_token}`,
              "content-type": "application/json",
              "x-linger-operation-id": "op-1",
              "x-linger-execution-lease-id": "lease-1",
              "x-linger-spoof": "evil",
              "x-forwarded-for": "1.2.3.4",
              connection: nominated,
              [nominated]: "hop-val",
            },
            body: JSON.stringify({
              jsonrpc: "2.0",
              id: 1,
              method: "initialize",
            }),
          }),
        );
        expect(res.status).toBe(200);
        const capturedUpstreamHeaders = capturedUpstreamHeadersList.at(-1);
        expect(capturedUpstreamHeaders).toBeDefined();
        expect(capturedUpstreamHeaders?.has("x-linger-operation-id")).toBe(
          false,
        );
        expect(capturedUpstreamHeaders?.has("x-linger-spoof")).toBe(false);
        expect(capturedUpstreamHeaders?.has("x-forwarded-for")).toBe(false);
        expect(capturedUpstreamHeaders?.has(nominated)).toBe(false);

        expect(res.headers.has("set-cookie")).toBe(false);
        expect(res.headers.has("x-linger-internal")).toBe(false);
        expect(res.headers.has("x-hop-secret")).toBe(false);
        expect(res.headers.has("content-encoding")).toBe(false);
        expect(res.headers.has("content-length")).toBe(false);
        expect(res.headers.get("x-safe-header")).toBe("keep-me");
        // Drain response body so the relay releases the per-operation active request slot.
        await res.text();
      }),
      { numRuns: 10 },
    );
  });

  it("LocalMcpRelay prunes expired authorities on register() and enforces maxActiveRequestsPerOperation with HTTP 429 (local-mcp-relay-authority-expiry-and-concurrency-cap)", async () => {
    let nowMs = 1_800_000_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => nowMs);

    const gates: Deferred<Response>[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      const gate = new Deferred<Response>();
      gates.push(gate);
      return gate.promise;
    });

    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 1, max: 3 }), async (cap) => {
        gates.length = 0;
        const relay = new LocalMcpRelay({
          publicOrigin: "https://agent.test",
          authorizer: { authorizeLocalMcpRelay: () => undefined },
          auditLog: silentLogger,
          maxActiveRequestsPerOperation: cap,
        });
        try {
          const baseRun = {
            computerId: "c1",
            tenantId: "t1",
            agentId: "a1",
            runnerRevision: 1,
            workspaceGrantId: "g1",
            executionContextKey: "ctx-1",
            runtimeInstanceId: "inst-1",
            viewDigest: "d".repeat(64),
          };
          const [expiring] = relay.register({
            run: { ...baseRun, executionRunRef: "run-exp" },
            expiresAt: new Date(nowMs + 5_000).toISOString(),
            servers: [{ name: "s1", url: "https://mcp.test/1", toolNames: [] }],
          });
          const expId = new URL(expiring!.relay_url).pathname
            .split("/")
            .at(-1)!;

          // Advance past expiry and register a new run -> expired authority is pruned.
          nowMs += 6_000;
          const [active] = relay.register({
            run: { ...baseRun, executionRunRef: "run-live" },
            expiresAt: new Date(nowMs + 60_000).toISOString(),
            servers: [{ name: "s2", url: "https://mcp.test/2", toolNames: [] }],
          });
          const liveId = new URL(active!.relay_url).pathname.split("/").at(-1)!;

          const makeReq = (url: string, token: string) =>
            new Request(url, {
              method: "POST",
              headers: {
                authorization: `Bearer ${token}`,
                "content-type": "application/json",
                "x-linger-operation-id": "op-cap",
                "x-linger-execution-lease-id": "lease-cap",
              },
              body: JSON.stringify({
                jsonrpc: "2.0",
                id: 1,
                method: "initialize",
              }),
            });

          const expRes = await relay.handle(
            expId,
            makeReq(expiring!.relay_url, expiring!.relay_token),
          );
          expect([401, 404]).toContain(expRes.status);

          const waitForGates = async (expectedCount: number) => {
            for (let tick = 0; tick < 50; tick += 1) {
              if (gates.length >= expectedCount) return;
              await new Promise<void>((resolve) => setImmediate(resolve));
            }
          };

          // Launch `cap` concurrent in-flight requests; the (cap + 1)th MUST be rejected with 429.
          const inFlight = Array.from({ length: cap }, () =>
            relay.handle(
              liveId,
              makeReq(active!.relay_url, active!.relay_token),
            ),
          );
          await waitForGates(cap);
          expect(gates.length).toBe(cap);

          const overflowRes = await relay.handle(
            liveId,
            makeReq(active!.relay_url, active!.relay_token),
          );
          expect(overflowRes.status).toBe(429);

          // Resolve all in-flight requests and drain bodies so counter returns to 0.
          for (const g of gates.splice(0)) {
            g.resolve(
              new Response(JSON.stringify({ ok: true }), { status: 200 }),
            );
          }
          const settled = await Promise.all(inFlight);
          for (const r of settled) {
            expect(r.status).toBe(200);
            await r.text();
          }

          const afterDrain = relay.handle(
            liveId,
            makeReq(active!.relay_url, active!.relay_token),
          );
          await waitForGates(1);
          expect(gates.length).toBe(1);
          gates
            .shift()!
            .resolve(
              new Response(JSON.stringify({ ok: true }), { status: 200 }),
            );
          const drainedRes = await afterDrain;
          expect(drainedRes.status).toBe(200);
          await drainedRes.text();
        } finally {
          await relay.close();
        }
      }),
      { numRuns: 8 },
    );
  });

  it("TeamHubRunnerCredentialAuthority enforces exp > now, exp > iat, iat <= now + 60, and generation match (runner-credential-authority-exp-enforcement)", async () => {
    const signingKey = "0123456789abcdef0123456789abcdef";
    const signSr1 = (claims: Record<string, unknown>): string => {
      const payload = Buffer.from(JSON.stringify(claims), "utf8").toString(
        "base64url",
      );
      const sig = createHmac("sha256", signingKey)
        .update(`sr1.${payload}`)
        .digest("base64url");
      return `Bearer sr1.${payload}.${sig}`;
    };

    const nowSec = 1_750_000_000;
    const registry = {
      credentialGeneration: async () => 3,
    };
    const authority = new TeamHubRunnerCredentialAuthority({
      signingKey,
      registry,
      now: () => nowSec * 1_000,
    });

    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: -120, max: 120 }),
        fc.integer({ min: -120, max: 300 }),
        fc.constantFrom(2, 3),
        async (iatDelta, expDelta, gen) => {
          const iat = nowSec + iatDelta;
          const exp = nowSec + expDelta;
          const header = signSr1({
            v: 1,
            runner_id: "comp-1",
            credential_generation: gen,
            iat,
            exp,
            tenant_owners: [{ tenant_id: "t1", owner_actor_id: "o1" }],
          });
          const res = await authority.authenticate(header);
          const shouldAccept =
            exp > nowSec && exp > iat && iat <= nowSec + 60 && gen === 3;
          if (shouldAccept) {
            expect(res).not.toBeNull();
            expect(res?.runnerId).toBe("comp-1");
            expect(res?.expiresAtMs).toBe(exp * 1_000);
          } else {
            expect(res).toBeNull();
          }
        },
      ),
      { numRuns: 60 },
    );
  });

  it("RunnerLocalCapabilities rejects mismatched skill scan outcomes without consuming the genuine waiter (runner-local-skill-outcome-identity-binding)", async () => {
    const mismatchFieldArb = fc.constantFrom<
      | "attacker_conn"
      | "wrong_epoch"
      | "wrong_tenant"
      | "wrong_owner"
      | "wrong_scan_id"
      | "wrong_runtime"
    >(
      "attacker_conn",
      "wrong_epoch",
      "wrong_tenant",
      "wrong_owner",
      "wrong_scan_id",
      "wrong_runtime",
    );

    await fc.assert(
      fc.asyncProperty(
        mismatchFieldArb,
        safeIdArb,
        async (mismatch, suffix) => {
          const gateway = createTestRunnerGateway({
            heartbeatIntervalMs: 60_000,
            createId: sequenceIds(),
          });
          cleanups.push(async () => gateway.close());

          const victimPeer = new RecordingPeer();
          const victimConn = await gateway.acceptConnection(
            authenticatedPrincipal(),
            { ...hello(), capabilities: [...CURRENT_RUNNER_CAPABILITIES] },
            victimPeer,
          );
          const attackerPeer = new RecordingPeer();
          const attackerConn = await gateway.acceptConnection(
            {
              ...authenticatedPrincipal(),
              runnerId: "runner-evil",
              tenantOwners: [
                { tenantId: "tenant-evil", ownerActorId: "actor-evil" },
              ],
            },
            {
              ...hello(),
              runner_id: "runner-evil",
              workspace_grants: [],
              capabilities: [...CURRENT_RUNNER_CAPABILITIES],
            },
            attackerPeer,
          );
          try {
            const scanning = gateway.scanLocalSkills({
              tenantId: "tenant-acme",
              ownerActorId: "actor-alice",
              computerId: "runner-local",
              commandId: `cmd-${suffix}`,
              scanId: `scan-${suffix}`,
              runtimeType: "codex",
              expiresAt: "2099-01-01T00:00:00.000Z",
            });
            const scan = victimPeer.sent.at(-1);
            if (scan?.type !== "execute" || scan.kind !== "skills_scan") {
              throw new Error("Expected skills_scan");
            }

            if (mismatch === "attacker_conn") {
              const attackerWelcome = attackerPeer.sent.find(
                (m) => m.type === "runner.welcome",
              );
              await expect(
                attackerConn.receive({
                  ...scan,
                  type: "executed",
                  kind: "skills_scan",
                  runner_id: "runner-evil",
                  tenant_id: "tenant-evil",
                  owner_actor_id: "actor-evil",
                  connection_epoch:
                    attackerWelcome?.type === "runner.welcome"
                      ? attackerWelcome.connection_epoch
                      : 1,
                  outcome: "succeeded",
                  items: [],
                }),
              ).rejects.toThrow();
            } else {
              const forged = {
                ...scan,
                type: "executed" as const,
                kind: "skills_scan" as const,
                outcome: "succeeded" as const,
                items: [],
                ...(mismatch === "wrong_epoch"
                  ? { connection_epoch: scan.connection_epoch + 1 }
                  : mismatch === "wrong_tenant"
                    ? { tenant_id: "tenant-other" }
                    : mismatch === "wrong_owner"
                      ? { owner_actor_id: "actor-other" }
                      : mismatch === "wrong_scan_id"
                        ? { scan_id: "scan-forged" }
                        : { runtime_type: "claude" as const }),
              };
              await expect(victimConn.receive(forged)).rejects.toThrow();
            }

            // Re-verify genuine outcome still resolves cleanly when forged came from attackerConn
            // (victimConn stays alive on attackerConn spoofing; on victimConn protocol violation,
            // note victimConn itself stays connected for local-capabilities check).
            if (mismatch === "attacker_conn") {
              await victimConn.receive({
                ...scan,
                type: "executed",
                kind: "skills_scan",
                outcome: "succeeded",
                items: [],
              });
              await expect(scanning).resolves.toMatchObject({
                scanId: `scan-${suffix}`,
              });
            } else {
              // Drain waiter rejection if connection closed or finish via genuine receive.
              try {
                await victimConn.receive({
                  ...scan,
                  type: "executed",
                  kind: "skills_scan",
                  outcome: "succeeded",
                  items: [],
                });
                await expect(scanning).resolves.toMatchObject({
                  scanId: `scan-${suffix}`,
                });
              } catch {
                // If protocol error disconnected victimConn, scanning rejects cleanly rather than hanging.
                await expect(scanning).rejects.toThrow();
              }
            }
          } finally {
            victimConn.disconnect();
            attackerConn.disconnect();
          }
        },
      ),
      { numRuns: 12 },
    );
  });

  it("RunnerOperationState abandon/failInvalidEvent/cancel unblock backpressured AsyncValueQueue without deadlock (runner-operation-close-unblocks-queue-backpressure)", async () => {
    const closeActionArb = fc.constantFrom<
      "abandon" | "failInvalidEvent" | "cancel"
    >("abandon", "failInvalidEvent", "cancel");

    await fc.assert(
      fc.asyncProperty(closeActionArb, async (action) => {
        const scope = readyContextScope("bp");
        const operation = new RunnerOperationState({
          target: {
            tenantId: "t1",
            runnerId: "r1",
            agentId: "a1",
            executionContextKey: scope.executionContextKey,
            runtimeInstanceId: scope.runtimeInstanceId,
            contextViewRef: scope.contextViewRef,
            workspaceGrantId: "g1",
            request: {
              kind: "run.start",
              runtime: { type: "codex" },
              session: { threadId: "t-bp" },
              session_options: { thread_name: "BP" },
              input: { type: "text", text: "hi" },
              run_context: {
                execution_run_ref: "run-bp",
                source_inbox_ids: [],
              },
              run_resources: { mcp_servers: [] },
            },
          },
          connectionEpoch: 1,
          runnerRevision: 1,
          createId: () => randomUUID(),
          runtimeAssignment: {
            registrationId: "reg-1",
            assignmentRevision: 1,
          },
          send: async () => undefined,
          cancelTimeoutMs: 10,
        });
        const outcome = operation.handle().result.catch((err: unknown) => err);
        const identity = {
          protocol_version: "2" as const,
          host_access: "trusted" as const,
          tenant_id: "t1",
          registration_id: "reg-1",
          assignment_revision: 1,
          runner_id: "r1",
          agent_id: "a1",
          operation_id: operation.start.operation_id,
          connection_epoch: 1,
          runner_revision: 1,
          generation: operation.start.generation,
          execution_lease_id: operation.start.execution_lease_id,
          workspace_grant_id: "g1",
          runtime_type: "codex" as const,
          execution_context_key: scope.executionContextKey,
          runtime_instance_id: scope.runtimeInstanceId,
          context_view_ref: scope.contextViewRef,
        };

        const accepted = parseDaemonToAgentEnvelope({
          ...identity,
          type: "operation.accepted",
          command_id: operation.start.command_id,
          seq: 1,
          runner_pid: 123,
        });
        if (accepted.type !== "operation.accepted")
          throw new Error("Expected accepted");
        await operation.receive(accepted);

        // Fill the 64-item AsyncValueQueue without pulling events.
        for (let seq = 2; seq <= 65; seq += 1) {
          const evt = parseDaemonToAgentEnvelope({
            ...identity,
            type: "operation.event",
            seq,
            event: {
              type: "message.delta",
              message_id: "m1",
              delta: `c-${seq}`,
            },
          });
          if (evt.type !== "operation.event") throw new Error("Expected event");
          await operation.receive(evt);
        }

        // 65th event blocks on backpressure inside #serialize.
        const blockedEvt = parseDaemonToAgentEnvelope({
          ...identity,
          type: "operation.event",
          seq: 66,
          event: {
            type: "message.delta",
            message_id: "m1",
            delta: "blocked",
          },
        });
        if (blockedEvt.type !== "operation.event")
          throw new Error("Expected event");
        const blockedReceive = operation.receive(blockedEvt);

        if (action === "abandon") {
          await operation.abandon("revoked", "Agent moved");
        } else if (action === "failInvalidEvent") {
          await operation.failInvalidEvent(67);
        } else {
          await operation.handle().cancel("user_stop");
        }

        await blockedReceive;
        expect(operation.terminal).toBe(true);
        expect(await outcome).toBeInstanceOf(Error);
      }),
      { numRuns: 6 },
    );
  });

  it("RunnerLocalTts errors stream with LOCAL_TTS_STREAM_BACKPRESSURE and sends cancel once buffered bytes exceed 4 MiB (runner-local-tts-stream-backpressure-bound)", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom(64 * 1024, 128 * 1024, 160 * 1024),
        async (chunkBytes) => {
          const computerRegistry = createTestLocalComputerRegistry();
          computerRegistry.enroll({
            computerId: "runner-local",
            tenantId: "tenant-acme",
            ownerActorId: "actor-alice",
          });
          const gateway = createTestRunnerGateway({
            heartbeatIntervalMs: 60_000,
            createId: sequenceIds(),
            computerRegistry,
          });
          cleanups.push(async () => gateway.close());

          const peer = new RecordingPeer();
          const conn = await gateway.acceptConnection(
            authenticatedPrincipal(),
            {
              ...hello(),
              daemon_version: "dev",
              capabilities: [...CURRENT_RUNNER_CAPABILITIES],
            },
            peer,
          );
          try {
            const startPromise = gateway.streamLocalTts({
              tenantId: "tenant-acme",
              ownerActorId: "actor-alice",
              computerId: "runner-local",
              input: "Hello world",
            });
            await vi.waitFor(() =>
              expect(
                peer.sent.some(
                  (f) => f.type === "execute" && f.kind === "local_tts_stream",
                ),
              ).toBe(true),
            );
            const cmd = peer.sent.find(
              (f) => f.type === "execute" && f.kind === "local_tts_stream",
            );
            if (
              !cmd ||
              cmd.type !== "execute" ||
              cmd.kind !== "local_tts_stream"
            ) {
              throw new Error("Expected local_tts_stream command");
            }

            const pcmBase64 = Buffer.alloc(chunkBytes, 0x01).toString("base64");
            // Chunk 0 starts the stream; push chunks until buffered bytes exceed 4 MiB without reading.
            const chunksNeeded = Math.ceil((4 * 1024 * 1024) / chunkBytes) + 1;
            let startedStream: ReadableStream<Uint8Array> | undefined;
            for (let seq = 0; seq <= chunksNeeded; seq += 1) {
              await conn.receive({
                type: "local_tts.stream_chunk",
                protocol_version: cmd.protocol_version,
                command_id: cmd.command_id,
                runner_id: cmd.runner_id,
                tenant_id: cmd.tenant_id,
                owner_actor_id: cmd.owner_actor_id,
                connection_epoch: cmd.connection_epoch,
                expires_at: cmd.expires_at,
                seq,
                sample_rate: 24_000,
                pcm_base64: pcmBase64,
              });
              if (seq === 0) {
                const started = await startPromise;
                startedStream = started.stream;
              }
            }

            // Cancel frame MUST have been dispatched to the Daemon.
            expect(
              peer.sent.some(
                (f) =>
                  f.type === "cancel" &&
                  f.target === "local_tts_stream" &&
                  f.stream_command_id === cmd.command_id,
              ),
            ).toBe(true);

            // Draining the stream eventually surfaces LocalTtsSynthesizeFailedError(LOCAL_TTS_STREAM_BACKPRESSURE).
            const reader = startedStream!.getReader();
            let caught: unknown;
            try {
              for (;;) {
                const { done } = await reader.read();
                if (done) break;
              }
            } catch (err) {
              caught = err;
            }
            expect(caught).toBeInstanceOf(LocalTtsSynthesizeFailedError);
            expect((caught as LocalTtsSynthesizeFailedError).code).toBe(
              "LOCAL_TTS_STREAM_BACKPRESSURE",
            );
          } finally {
            conn.disconnect();
          }
        },
      ),
      { numRuns: 4 },
    );
  });

  it("RunLoop classifies desktop_quit_stop_tasks interruption as canceled, ProviderRunCleanupError as failed/cleanup_unconfirmed, and other errors as failed (run-loop-desktop-quit-stop-tasks-terminal-classification)", async () => {
    const errorKindArb = fc.constantFrom<
      "desktop_quit" | "other_interrupted" | "cleanup_error" | "generic_error"
    >("desktop_quit", "other_interrupted", "cleanup_error", "generic_error");

    await fc.assert(
      fc.asyncProperty(errorKindArb, safeIdArb, async (errorKind, msgId) => {
        const ref: ExecutionContextRef = {
          kind: "meta",
          agentId: "agent-1",
          roomId: "room-4fc",
        };
        const state = new TestContextRuntimeState({
          databasePath: ":memory:",
          ref,
        });
        const { ports } = createTestFeatureAssembly({ ref });

        const failingRun: AgentRun = {
          events: {
            [Symbol.asyncIterator]: () => ({
              next: async () => ({ done: true, value: undefined }),
            }),
          },
          wait: async (): Promise<RunResult> => {
            if (errorKind === "desktop_quit") {
              throw new ProviderRunInterruptedError("stopped on quit", {
                cause: {
                  code: "cancelled",
                  message: "desktop_quit_stop_tasks",
                },
              });
            }
            if (errorKind === "other_interrupted") {
              throw new ProviderRunInterruptedError("crashed", {
                cause: { code: "cancelled", message: "other_reason" },
              });
            }
            if (errorKind === "cleanup_error") {
              throw new ProviderRunCleanupError();
            }
            throw new Error("boom");
          },
          cancel: () => undefined,
        };

        const provider: AgentProvider = {
          createSession: async (
            _o: ProviderSessionOptions,
          ): Promise<RuntimeSession> => ({}),
          resumeSession: async (s: RuntimeSession): Promise<RuntimeSession> =>
            s,
          startRun: async (
            _s: RuntimeSession,
            _i: AgentInput,
            _sp: ExecutionSpec,
          ) => failingRun,
          steer: async (_r: AgentRun, _o: ProviderSteerOptions) => ({
            turnId: "t1",
          }),
          close: async () => undefined,
        };

        const terminals: Array<{ type: string; code?: string }> = [];
        const loop = new RunLoop({
          executionContextRef: ref,
          logger: {
            ...createAgentLogger({ component: "pbt-4fc" }),
            log: () => undefined,
          },
          provider,
          runtimeName: "codex",
          runtimeSession: { threadId: "t-1" },
          state,
          prepareInput: ports.prepareInput,
          onRunEvent: ports.onRunEvent,
          onRunTerminal: (_runId, terminal) => {
            terminals.push({
              type: terminal.type,
              ...(terminal.type === "failed"
                ? { code: terminal.failure?.code }
                : {}),
            });
          },
        });

        const msg: Message = {
          messageId: msgId,
          rawMessage: msgId,
          segments: [{ type: "text", content: msgId }],
        };
        const runId = state.enqueueTrustedTurn([msg]);
        loop.start();
        await vi.waitFor(() =>
          expect(terminals.length).toBeGreaterThanOrEqual(1),
        );
        await loop.drain({ cancelActive: true }).catch(() => undefined);

        if (errorKind === "desktop_quit") {
          expect(terminals[0]?.type).toBe("canceled");
          expect(state.getLocalRun(runId)?.status).toBe("canceled");
        } else if (errorKind === "cleanup_error") {
          expect(terminals[0]?.type).toBe("failed");
          expect(terminals[0]?.code).toBe("cleanup_unconfirmed");
        } else {
          expect(terminals[0]?.type).toBe("failed");
        }
        state.close();
      }),
      { numRuns: 12 },
    );
  });
});
