import { createHash } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

import type {
  AgentToDaemonEnvelope,
  ComputerToolCall,
  ModelInvoke,
  OperationStart,
} from "@linger/wire-contracts/runner-gateway/types";
import fc from "fast-check";
import { Hono } from "hono";
import { afterEach, describe, expect, it, vi } from "vitest";
import WebSocket from "ws";

import type {
  AgentDeletionOptions,
  AgentManagerApi,
} from "../../src/agent/executor/agent-manager-api.js";
import type { Ghost } from "../../src/agent/executor/ghost.js";
import { createAgentManagerHttpServer } from "../../src/agent/executor/http/agent-manager-http-server.js";
import {
  createLocalComputerRouteHandlers,
  registerLocalComputerLookAroundRoutes,
} from "../../src/agent/executor/http/local-computer-http.js";
import type { LocalRuntimeType } from "../../src/agent/executor/provider.js";
import { createTeamHubMcpContextResolver } from "../../src/agent/executor/teamhub-context-resolvers.js";
import type { RunCancellationStatus } from "../../src/agent/executor/types.js";
import type { RunnerCredentialAuthenticator } from "../../src/agent/runner-gateway/runner-credential-authority.js";
import {
  createRunnerGatewayContext,
  validateRunnerGatewayContext,
} from "../../src/agent/runner-gateway/runner-gateway-context.js";
import {
  attachRunnerGatewayWebSocket,
  RUNNER_DAEMON_IDENTITY_IN_USE_CLOSE_REASON,
  RUNNER_UPGRADE_REQUIRED_CLOSE_REASON,
} from "../../src/agent/runner-gateway/runner-gateway-websocket.js";
import { LocalComputerOfflineError } from "../../src/agent/runner-gateway/local-computer-management.js";
import {
  RunnerDaemonIdentityInUseError,
  RunnerGatewayProtocolError,
  RunnerUpgradeRequiredError,
} from "../../src/agent/runner-gateway/runner-gateway.js";
import {
  attachHerdrCoreStreamRelay,
  HERDR_CORE_CLIENT_ATTACH_PATH,
  HERDR_CORE_DAEMON_STREAM_PATH,
  signHerdrCoreAttachToken,
  verifyHerdrCoreAttachToken,
  type HerdrCoreAttachTokenClaims,
} from "../../src/agent/runner-gateway/runner-herdr-core-stream.js";
import {
  LocalLookAroundSweepError,
  MAX_LOOK_AROUND_MAX_DURATION_SEC,
  MIN_LOOK_AROUND_MAX_DURATION_SEC,
  RUNTIME_SECURITY_CAPABILITIES,
  supportsLookAroundReadOnlySweep,
} from "../../src/agent/runner-gateway/runner-look-around.js";
import { OPERATION_OUTCOME_UNKNOWN } from "../../src/agent/runner-gateway/runner-operation.js";
import type { HttpHost, HttpRoute } from "../../src/http-host.js";
import { createTestLocalComputerRegistry } from "./test-support/local-computer-registry.js";
import { readyContextScope } from "./test-support/ready-context-view.js";
import {
  CURRENT_RUNNER_CAPABILITIES,
  currentRunnerIdentity,
} from "./test-support/runner-capabilities.js";
import { createTestRunnerGateway } from "./test-support/runner-gateway.js";
import {
  acceptReadyConnection,
  acknowledgeEnsuredAgent,
  authenticatedPrincipal,
  defaultAgentPlacement,
  event,
  hello,
  placeAgent,
  RecordingPeer,
  runTarget,
  sequenceIds,
  settlesWithin,
} from "./runner-gateway/runner-gateway-fixtures.js";
import { runtimeDiagnostics } from "./runner-gateway/runtime-diagnostics-fixture.js";

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) {
    await fn().catch(() => undefined);
  }
  vi.restoreAllMocks();
});

const safeIdArb = fc.stringMatching(/^[A-Za-z0-9][A-Za-z0-9_-]{0,16}$/);

const ALL_LOCAL_RUNTIMES: readonly LocalRuntimeType[] = [
  "codex",
  "claude",
  "pi",
  "antigravity",
  "gemini",
  "cursor",
  "opencode",
  "hermes",
];

const SUPPORTED_LOOK_AROUND_RUNTIMES = new Set<LocalRuntimeType>([
  "codex",
  "claude",
  "pi",
  "antigravity",
]);

interface ReceivedFrame {
  readonly isBinary: boolean;
  readonly data: Buffer;
}

function makeWsQueue(ws: WebSocket) {
  const frames: ReceivedFrame[] = [];
  const waiters: Array<(frame: ReceivedFrame) => void> = [];
  ws.on("message", (raw, isBinary) => {
    const data = Buffer.isBuffer(raw)
      ? raw
      : Array.isArray(raw)
        ? Buffer.concat(raw)
        : Buffer.from(raw);
    const frame: ReceivedFrame = { isBinary, data };
    const next = waiters.shift();
    if (next) next(frame);
    else frames.push(frame);
  });
  return {
    next: (): Promise<ReceivedFrame> => {
      const existing = frames.shift();
      if (existing) return Promise.resolve(existing);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error("Timed out waiting for WebSocket frame")),
          3_000,
        );
        waiters.push((frame) => {
          clearTimeout(timer);
          resolve(frame);
        });
      });
    },
    pendingCount: () => frames.length,
  };
}

describe("Canonical Base64 decoding & runner metadata cache invariants (5962bceb6)", () => {
  it("round-trips canonical Base64 Document payloads (including 4 MiB without stack overflow) and rejects non-canonical mutations", async () => {
    const makeDocResponse = (
      content: string,
      sha256: string,
      sizeBytes: number,
    ) => ({
      agent_id: "agent-1",
      context: { kind: "document" as const, document_id: "doc-1" },
      document_comment_runtime: {
        comments_markdown: "# Comments",
        current_document: {
          content,
          document_id: "doc-1",
          filename: "doc.md",
          media_type: "text/markdown",
          sha256,
          size_bytes: sizeBytes,
        },
      },
    });

    await fc.assert(
      fc.asyncProperty(
        fc.uint8Array({ minLength: 0, maxLength: 512 }),
        async (bytes) => {
          const buf = Buffer.from(bytes);
          const encoded = buf.toString("base64");
          const sha256 = createHash("sha256").update(buf).digest("hex");
          const resolver = createTeamHubMcpContextResolver({
            async resolveContext() {
              return makeDocResponse(encoded, sha256, buf.byteLength);
            },
          });
          const res = await resolver.resolve({
            ref: { kind: "document", agentId: "agent-1", documentId: "doc-1" },
            signal: new AbortController().signal,
          });
          expect(res.documentCommentRuntime?.currentDocument.bytes).toEqual(
            new Uint8Array(buf),
          );
          expect(res.documentCommentRuntime?.currentDocument.sha256).toBe(
            sha256,
          );
        },
      ),
      { numRuns: 40 },
    );

    // Explicitly verify a 4 MiB payload does not hit V8 RegExp stack overflow.
    const largeBytes = Buffer.alloc(4 * 1024 * 1024, 0x61);
    const largeSha = createHash("sha256").update(largeBytes).digest("hex");
    const largeResolver = createTeamHubMcpContextResolver({
      async resolveContext() {
        return makeDocResponse(
          largeBytes.toString("base64"),
          largeSha,
          largeBytes.byteLength,
        );
      },
    });
    const largeRes = await largeResolver.resolve({
      ref: { kind: "document", agentId: "agent-1", documentId: "doc-1" },
      signal: new AbortController().signal,
    });
    expect(
      largeRes.documentCommentRuntime?.currentDocument.bytes.byteLength,
    ).toBe(largeBytes.byteLength);

    // Non-canonical mutations are always rejected fail-closed.
    const mutationArb = fc.constantFrom<
      | "strip_padding"
      | "insert_newline"
      | "insert_space"
      | "url_safe_chars"
      | "embedded_padding"
      | "nonzero_pad_bits"
      | "wrong_size"
      | "wrong_sha"
      | "all_padding"
    >(
      "strip_padding",
      "insert_newline",
      "insert_space",
      "url_safe_chars",
      "embedded_padding",
      "nonzero_pad_bits",
      "wrong_size",
      "wrong_sha",
      "all_padding",
    );

    await fc.assert(
      fc.asyncProperty(
        fc.uint8Array({ minLength: 1, maxLength: 64 }),
        mutationArb,
        async (rawBytes, mutation) => {
          let buf = Buffer.from(rawBytes);
          let encoded = buf.toString("base64");
          let sizeOverride: number | undefined;
          let shaOverride: string | undefined;

          switch (mutation) {
            case "strip_padding": {
              // Ensure payload length % 3 !== 0 so canonical base64 has '=' padding.
              if (buf.byteLength % 3 === 0) {
                buf = Buffer.concat([buf, Buffer.from([0x41])]);
                encoded = buf.toString("base64");
              }
              encoded = encoded.replace(/=+$/u, "");
              break;
            }
            case "insert_newline": {
              encoded = `${encoded.slice(0, 2)}\n${encoded.slice(2)}`;
              break;
            }
            case "insert_space": {
              encoded = ` ${encoded} `;
              break;
            }
            case "url_safe_chars": {
              buf = Buffer.from([0xfb, 0xff, 0xbf]);
              encoded = "-_-_";
              break;
            }
            case "embedded_padding": {
              encoded = `YQ==${encoded}`;
              break;
            }
            case "nonzero_pad_bits": {
              buf = Buffer.from([0x00]);
              encoded = "AB==";
              break;
            }
            case "wrong_size": {
              sizeOverride = buf.byteLength + 1;
              break;
            }
            case "wrong_sha": {
              shaOverride = "0".repeat(64);
              break;
            }
            case "all_padding": {
              buf = Buffer.alloc(0);
              encoded = "====";
              break;
            }
          }

          const sha256 =
            shaOverride ?? createHash("sha256").update(buf).digest("hex");
          const resolver = createTeamHubMcpContextResolver({
            async resolveContext() {
              return makeDocResponse(
                encoded,
                sha256,
                sizeOverride ?? buf.byteLength,
              );
            },
          });
          await expect(
            resolver.resolve({
              ref: {
                kind: "document",
                agentId: "agent-1",
                documentId: "doc-1",
              },
              signal: new AbortController().signal,
            }),
          ).rejects.toMatchObject({
            name: "TeamHubMcpContextResolverError",
            code: "invalid_resolver_response",
          });
        },
      ),
      { numRuns: 36 },
    );
  });

  it("validateRunnerGatewayContext rejects out-of-range or non-integer runnerMetadataTtlMs / maxCachedRunnerMetadata", () => {
    const dummyVerifier = {
      verify: async () => undefined,
    };

    fc.assert(
      fc.property(
        fc.oneof(
          fc.integer({ min: -100_000, max: -1 }),
          fc
            .double({ noNaN: false, noDefaultInfinity: false })
            .filter((n) => !Number.isSafeInteger(n) || n < 0),
        ),
        (badTtl) => {
          const ctx = createRunnerGatewayContext({
            computerDaemonIdentityVerifier: dummyVerifier,
            runnerMetadataTtlMs: badTtl,
          });
          expect(() => validateRunnerGatewayContext(ctx)).toThrow(TypeError);
        },
      ),
      { numRuns: 40 },
    );

    fc.assert(
      fc.property(
        fc.oneof(
          fc.integer({ min: -100, max: 0 }),
          fc
            .double({ noNaN: false, noDefaultInfinity: false })
            .filter((n) => !Number.isSafeInteger(n) || n < 1),
        ),
        (badMax) => {
          const ctx = createRunnerGatewayContext({
            computerDaemonIdentityVerifier: dummyVerifier,
            maxCachedRunnerMetadata: badMax,
          });
          expect(() => validateRunnerGatewayContext(ctx)).toThrow(TypeError);
        },
      ),
      { numRuns: 40 },
    );

    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 10_000_000 }),
        fc.integer({ min: 1, max: 100_000 }),
        (goodTtl, goodMax) => {
          const ctx = createRunnerGatewayContext({
            computerDaemonIdentityVerifier: dummyVerifier,
            runnerMetadataTtlMs: goodTtl,
            maxCachedRunnerMetadata: goodMax,
          });
          expect(() => validateRunnerGatewayContext(ctx)).not.toThrow();
        },
      ),
      { numRuns: 30 },
    );
  });

  it("RunnerConnections enforces LRU capacity, post-disconnect TTL eviction, and full cache clearing on close()", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 1, max: 3 }),
        fc.integer({ min: 2, max: 6 }),
        fc.integer({ min: 10_000, max: 60_000 }),
        async (capacity, runnerCount, ttlMs) => {
          let nowMs = 1_700_000_000_000;
          const gateway = createTestRunnerGateway({
            heartbeatIntervalMs: 60_000,
            now: () => nowMs,
            localComputerReconnectWaitMs: 5_000,
            runnerMetadataTtlMs: ttlMs,
            maxCachedRunnerMetadata: capacity,
          });
          cleanups.push(async () => gateway.close());

          // Advance past startup window so reconnect waits come strictly from #lastDisconnectedAtMs.
          nowMs += 10_000;

          let lastObservedEpoch = 0;
          const connectWin = async (runnerId: string) => {
            const peer = new RecordingPeer();
            const conn = await gateway.acceptConnection(
              { ...authenticatedPrincipal(), runnerId },
              { ...hello(), runner_id: runnerId, platform: "win32" },
              peer,
            );
            const welcome = peer.sent.find(
              (frame) => frame.type === "runner.welcome",
            );
            expect(welcome?.connection_epoch).toBeGreaterThan(
              lastObservedEpoch,
            );
            lastObservedEpoch = welcome!.connection_epoch;
            return { conn, peer };
          };

          const ids = Array.from(
            { length: runnerCount },
            (_, idx) => `win-runner-${idx}`,
          );
          for (const id of ids) {
            const { conn } = await connectWin(id);
            await conn.receive({
              type: "runner.runtime_diagnostics",
              protocol_version: "2",
              runner_id: id,
              sent_at: "2026-12-01T00:00:00.000Z",
              revision: 1,
              runtime_diagnostics: runtimeDiagnostics({ ready: ["pi"] }),
              windows_git_bash: true,
            });
            conn.disconnect();
            nowMs += 100;
          }

          // The oldest (runnerCount - capacity) runners must have been evicted by LRU cap.
          const evictedCount = Math.max(0, runnerCount - capacity);
          const evictedIds = ids.slice(0, evictedCount);
          const retainedIds = ids.slice(evictedCount);

          for (const id of evictedIds) {
            const { conn } = await connectWin(id);
            expect(gateway.localComputerHasWindowsGitBash(id)).toBe(false);
            conn.disconnect();
          }

          // Reconnecting retained runners before TTL preserves windowsGitBash, then advancing > TTL evicts it.
          const lastRetained = retainedIds[retainedIds.length - 1]!;
          const freshConn = await connectWin(lastRetained);
          // Re-set true in case previous evicted reconnects bumped LRU.
          await freshConn.conn.receive({
            type: "runner.runtime_diagnostics",
            protocol_version: "2",
            runner_id: lastRetained,
            sent_at: "2026-12-01T00:01:00.000Z",
            revision: 2,
            runtime_diagnostics: runtimeDiagnostics({ ready: ["pi"] }),
            windows_git_bash: true,
          });
          // Staying connected past TTL does not lose state; disconnecting starts TTL clock.
          nowMs += ttlMs + 5_000;
          freshConn.conn.disconnect();
          nowMs += Math.floor(ttlMs / 2);
          const quickReconnect = await connectWin(lastRetained);
          expect(gateway.localComputerHasWindowsGitBash(lastRetained)).toBe(
            true,
          );
          quickReconnect.conn.disconnect();

          // Exceeding TTL after disconnect must evict cached windowsGitBash.
          nowMs += ttlMs + 1;
          const expiredReconnect = await connectWin(lastRetained);
          expect(gateway.localComputerHasWindowsGitBash(lastRetained)).toBe(
            false,
          );

          // close() clears all live connections and metadata caches without resetting connection_epoch.
          const epochBeforeClose = lastObservedEpoch;
          await expiredReconnect.conn.receive({
            type: "runner.runtime_diagnostics",
            protocol_version: "2",
            runner_id: lastRetained,
            sent_at: "2026-12-01T00:02:00.000Z",
            revision: 3,
            runtime_diagnostics: runtimeDiagnostics({ ready: ["pi"] }),
            windows_git_bash: true,
          });
          gateway.close();
          expect(gateway.localComputerPlatform(lastRetained)).toBeUndefined();
          expect(gateway.localComputerHasWindowsGitBash(lastRetained)).toBe(
            false,
          );

          gateway.openConnections();
          const postClose = await connectWin(lastRetained);
          expect(gateway.localComputerHasWindowsGitBash(lastRetained)).toBe(
            false,
          );
          const welcome = postClose.peer.sent.find(
            (frame) => frame.type === "runner.welcome",
          );
          expect(welcome?.connection_epoch).toBeGreaterThan(epochBeforeClose);
          expect(welcome?.connection_epoch).toBeGreaterThan(1);
          postClose.conn.disconnect();
        },
      ),
      { numRuns: 10 },
    );
  });
});

describe("RunnerOperation reconnect, cancel-lease & connection-waiter isolation invariants (57696b25e)", () => {
  it("keeps connection_epoch immutable across reconnects and retires unaccepted starts after MAX_UNACCEPTED_START_RESENDS (3)", async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 1, max: 5 }), async (reconnects) => {
        const gateway = createTestRunnerGateway({
          heartbeatIntervalMs: 60_000,
          createId: sequenceIds(),
        });
        cleanups.push(async () => gateway.close());

        const peer1 = new RecordingPeer();
        let conn = await acceptReadyConnection(gateway, peer1, hello());
        const op = await gateway.startOperation(runTarget());
        const initialStart = peer1.sent.find(
          (cmd): cmd is OperationStart => cmd.type === "operation.start",
        );
        expect(initialStart).toBeDefined();
        const originalEpoch = initialStart!.connection_epoch;
        void op.result.catch(() => undefined);

        let totalResends = 0;
        for (let cycle = 1; cycle <= reconnects; cycle += 1) {
          conn.disconnect();
          const nextPeer = new RecordingPeer();
          conn = await acceptReadyConnection(gateway, nextPeer, hello());
          const resentStarts = nextPeer.sent.filter(
            (cmd): cmd is OperationStart => cmd.type === "operation.start",
          );
          if (cycle <= 3) {
            expect(resentStarts).toHaveLength(1);
            // Invariant: re-sent start keeps its original immutable connection_epoch.
            expect(resentStarts[0]!.connection_epoch).toBe(originalEpoch);
            totalResends += 1;
          } else {
            // Invariant: past MAX_UNACCEPTED_START_RESENDS (3), no further resends occur.
            expect(resentStarts).toHaveLength(0);
          }
        }

        if (reconnects >= 4) {
          expect(totalResends).toBe(3);
          await expect(op.result).rejects.toMatchObject({
            code: OPERATION_OUTCOME_UNKNOWN,
          });
        } else {
          await conn.receive(
            event(initialStart!, 1, {
              type: "operation.accepted",
              command_id: initialStart!.command_id,
              runner_pid: 200,
            }),
          );
          await conn.receive(
            event(initialStart!, 2, {
              type: "operation.completed",
              result: {
                type: "run",
                final_response: "ok",
                session: { thread_id: "t-ok" },
              },
            }),
          );
          await expect(op.result).resolves.toMatchObject({
            type: "run",
            final_response: "ok",
          });
        }
        conn.disconnect();
      }),
      { numRuns: 10 },
    );

    // Also verify any frame with a mismatched connection_epoch is always rejected by identity check.
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 1, max: 50 }), async (epochDelta) => {
        const gateway = createTestRunnerGateway({
          heartbeatIntervalMs: 60_000,
          createId: sequenceIds(),
        });
        cleanups.push(async () => gateway.close());
        const peer = new RecordingPeer();
        const conn = await acceptReadyConnection(gateway, peer, hello());
        const op = await gateway.startOperation(runTarget());
        const start = peer.sent.find(
          (cmd): cmd is OperationStart => cmd.type === "operation.start",
        )!;
        void op.result.catch(() => undefined);

        await expect(
          conn.receive(
            event(
              {
                ...start,
                connection_epoch: start.connection_epoch + epochDelta,
              },
              1,
              {
                type: "operation.accepted",
                command_id: start.command_id,
                runner_pid: 200,
              },
            ),
          ),
        ).rejects.toThrow();
        conn.disconnect();
      }),
      { numRuns: 8 },
    );
  });

  it("releases ModelQueue lease on non-task cancel timeout whether running or waiting_background", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom<"chat" | "agent_message" | "follow_up">(
          "chat",
          "agent_message",
          "follow_up",
        ),
        fc.boolean(),
        async (runKind, enterBackgroundWaiting) => {
          const gateway = createTestRunnerGateway({
            heartbeatIntervalMs: 60_000,
            createId: sequenceIds(),
            operationCancelTimeoutMs: 10,
          });
          cleanups.push(async () => gateway.close());

          const peer = new RecordingPeer();
          const conn = await acceptReadyConnection(gateway, peer, {
            ...hello([], 1),
            runtime_diagnostics: runtimeDiagnostics({ link: "api" }),
          });
          try {
            const run1 = await gateway.startOperation({
              ...runTarget(),
              ...readyContextScope("first"),
              runKind,
            });
            const start1 = peer.sent.find(
              (cmd): cmd is OperationStart => cmd.type === "operation.start",
            )!;
            if (enterBackgroundWaiting) {
              await conn.receive(
                event(start1, 1, {
                  type: "operation.accepted",
                  command_id: start1.command_id,
                  runner_pid: 100,
                }),
              );
              await conn.receive(
                event(start1, 2, {
                  type: "operation.event",
                  event: {
                    type: "run.background_waiting",
                    observed_at_unix_ms: 1_000,
                    tools: [
                      {
                        call_id: "bg-1",
                        tool_name: "schedule",
                        started_at_unix_ms: 1_000,
                      },
                    ],
                  },
                }),
              );
            }

            await run1.cancel("user_stop");
            await expect(run1.result).rejects.toMatchObject({
              code: "cancelled",
            });

            // A subsequent operation acquires the slot immediately with no deadlock/leak.
            const run2Promise = gateway.startOperation({
              ...runTarget(),
              ...readyContextScope("second"),
              runKind: "chat",
            });
            expect(await settlesWithin(run2Promise, 500)).toBe(true);
            const run2 = await run2Promise;
            const start2 = peer.sent
              .filter(
                (cmd): cmd is OperationStart => cmd.type === "operation.start",
              )
              .at(-1)!;
            await conn.receive(
              event(start2, 1, {
                type: "operation.accepted",
                command_id: start2.command_id,
                runner_pid: 101,
              }),
            );
            await conn.receive(
              event(start2, 2, {
                type: "operation.completed",
                result: {
                  type: "run",
                  final_response: "done-2",
                  session: { thread_id: "thread-2" },
                },
              }),
            );
            await expect(run2.result).resolves.toMatchObject({
              type: "run",
              final_response: "done-2",
            });
          } finally {
            conn.disconnect();
          }
        },
      ),
      { numRuns: 8 },
    );
  });

  it("disconnecting a replaced connection rejects only the old connection's waiters without disrupting the replacement connection", async () => {
    await fc.assert(
      fc.asyncProperty(safeIdArb, async (runnerId) => {
        const gateway = createTestRunnerGateway({
          heartbeatIntervalMs: 60_000,
          createId: sequenceIds(),
        });
        cleanups.push(async () => gateway.close());
        placeAgent(
          gateway,
          defaultAgentPlacement({
            computerId: runnerId,
            agentId: "agent-1",
          }),
        );

        const peer1 = new RecordingPeer();
        const conn1 = await gateway.acceptConnection(
          { ...authenticatedPrincipal(), runnerId },
          { ...hello(), runner_id: runnerId },
          peer1,
        );
        await acknowledgeEnsuredAgent(conn1, peer1);
        expect(gateway.isLocalComputerExecutionReady(runnerId)).toBe(true);

        // Start a computer tool call on conn1 BEFORE replacement; replacing conn1 must reject conn1's waiter.
        const oldWaiter = gateway.callComputerTool({
          tenantId: "tenant-acme",
          ownerActorId: "actor-alice",
          computerId: runnerId,
          agentId: "agent-1",
          toolSessionId: "sess-old",
          server: "herdr",
          toolName: "list",
          arguments: {},
          signal: new AbortController().signal,
        });
        const oldWaiterSettled = oldWaiter.then(
          (val) => ({ ok: true as const, val }),
          (err: unknown) => ({ ok: false as const, err }),
        );

        // Replace with conn2 while conn1 is still open.
        const peer2 = new RecordingPeer();
        const conn2 = await gateway.acceptConnection(
          { ...authenticatedPrincipal(), runnerId },
          { ...hello(), runner_id: runnerId },
          peer2,
        );
        await acknowledgeEnsuredAgent(conn2, peer2);
        expect(peer1.closed).toEqual([
          { code: 1012, reason: "Runner connection replaced" },
        ]);
        // Waiter on replaced conn1 must have settled immediately with outcome_unknown (never hung forever).
        const oldResult = await oldWaiterSettled;
        expect(oldResult.ok).toBe(true);
        if (oldResult.ok) {
          expect(oldResult.val).toMatchObject({ status: "outcome_unknown" });
        }

        // Start a computer tool call on conn2 (replacement).
        const toolCallPromise = gateway.callComputerTool({
          tenantId: "tenant-acme",
          ownerActorId: "actor-alice",
          computerId: runnerId,
          agentId: "agent-1",
          toolSessionId: "sess-1",
          server: "herdr",
          toolName: "list",
          arguments: {},
          signal: new AbortController().signal,
        });
        await vi.waitFor(() =>
          expect(
            peer2.sent.some(
              (cmd) => cmd.type === "execute" && cmd.kind === "computer_tool",
            ),
          ).toBe(true),
        );
        const sentCall = peer2.sent.find(
          (cmd): cmd is ComputerToolCall =>
            cmd.type === "execute" && cmd.kind === "computer_tool",
        );
        expect(sentCall).toBeDefined();

        // Late disconnect of the replaced conn1 MUST NOT disturb conn2 or its in-flight waiter!
        conn1.disconnect();
        expect(gateway.isLocalComputerExecutionReady(runnerId)).toBe(true);

        await conn2.receive({
          type: "executed",
          kind: "computer_tool",
          protocol_version: "2",
          command_id: sentCall!.command_id,
          runner_id: sentCall!.runner_id,
          connection_epoch: sentCall!.connection_epoch,
          tenant_id: sentCall!.tenant_id,
          owner_actor_id: sentCall!.owner_actor_id,
          agent_id: sentCall!.agent_id,
          result: { ok: true },
        });
        await expect(toolCallPromise).resolves.toEqual({ ok: true });
        conn2.disconnect();
      }),
      { numRuns: 10 },
    );
  });
});

describe("Daemon Identity conflict WS close mapping invariants (184b6511c)", () => {
  it("maps RunnerDaemonIdentityInUseError to 1008 + identity-in-use reason and never misclassifies other admission errors", async () => {
    const gateway = createTestRunnerGateway({ heartbeatIntervalMs: 60_000 });
    const authenticator: RunnerCredentialAuthenticator = {
      authenticate: async (header) =>
        header === "Bearer test-runner-token"
          ? {
              runnerId: "runner-local",
              token: "test-runner-token",
              credentialGeneration: 0,
              tenantOwners: [
                { tenantId: "tenant-acme", ownerActorId: "actor-alice" },
              ],
            }
          : null,
    };

    const server: Server = createServer((_req, res) => {
      res.statusCode = 404;
      res.end();
    });
    const gatewayWs = attachRunnerGatewayWebSocket({
      server,
      gateway,
      credentialAuthenticators: [authenticator],
    });
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    const { port } = server.address() as AddressInfo;
    const url = `ws://127.0.0.1:${port}/v1/runner-gateway`;

    cleanups.push(async () => {
      await gatewayWs.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      gateway.close();
    });

    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom<
          "daemon_identity_in_use" | "upgrade_required" | "protocol" | "generic"
        >("daemon_identity_in_use", "upgrade_required", "protocol", "generic"),
        fc.string({ minLength: 1, maxLength: 40 }),
        async (errorKind, detail) => {
          const acceptSpy = vi
            .spyOn(gateway, "acceptConnection")
            .mockRejectedValueOnce(
              errorKind === "daemon_identity_in_use"
                ? new RunnerDaemonIdentityInUseError(detail)
                : errorKind === "upgrade_required"
                  ? new RunnerUpgradeRequiredError(detail)
                  : errorKind === "protocol"
                    ? new RunnerGatewayProtocolError(detail)
                    : new Error(detail),
            );

          const ws = new WebSocket(url, {
            headers: { Authorization: "Bearer test-runner-token" },
          });
          await new Promise<void>((resolve, reject) => {
            ws.once("open", () => resolve());
            ws.once("error", reject);
          });
          const closed = new Promise<{ code: number; reason: string }>(
            (resolve) => {
              ws.once("close", (code, reason) =>
                resolve({ code, reason: reason.toString("utf8") }),
              );
            },
          );
          ws.send(JSON.stringify(hello()));
          const closeResult = await closed;
          acceptSpy.mockRestore();

          if (errorKind === "daemon_identity_in_use") {
            expect(closeResult).toEqual({
              code: 1008,
              reason: RUNNER_DAEMON_IDENTITY_IN_USE_CLOSE_REASON,
            });
          } else if (errorKind === "upgrade_required") {
            expect(closeResult).toEqual({
              code: 1008,
              reason: RUNNER_UPGRADE_REQUIRED_CLOSE_REASON,
            });
          } else if (errorKind === "protocol") {
            expect(closeResult.code).toBe(1002);
            expect(closeResult.reason).not.toBe(
              RUNNER_DAEMON_IDENTITY_IN_USE_CLOSE_REASON,
            );
          } else {
            expect(closeResult.code).toBe(1011);
            expect(closeResult.reason).not.toBe(
              RUNNER_DAEMON_IDENTITY_IN_USE_CLOSE_REASON,
            );
          }
        },
      ),
      { numRuns: 16 },
    );
  });
});

describe("Look Around capability gate & HTTP 409 mapping invariants (e769aeea6, 6487a2883)", () => {
  it("covers all 8 LocalRuntimeTypes in RUNTIME_SECURITY_CAPABILITIES, rejects unsupported runtimes fail-closed, and maps to HTTP 409", async () => {
    // 1. Matrix invariant across all 8 LocalRuntimeTypes.
    fc.assert(
      fc.property(fc.constantFrom(...ALL_LOCAL_RUNTIMES), (runtimeType) => {
        const caps = RUNTIME_SECURITY_CAPABILITIES[runtimeType];
        expect(caps).toBeDefined();
        const expected = SUPPORTED_LOOK_AROUND_RUNTIMES.has(runtimeType);
        expect(supportsLookAroundReadOnlySweep(runtimeType)).toBe(expected);
        expect(
          caps.readOnlySweepHardEnforced && !caps.unverifiedIsolation,
        ).toBe(expected);
      }),
      { numRuns: 24 },
    );

    // 2. RunnerLookAround rejects every unsupported runtime before sending any Daemon frame.
    const computerRegistry = createTestLocalComputerRegistry();
    computerRegistry.enroll({
      computerId: "comp-cap",
      tenantId: "t1",
      ownerActorId: "o1",
    });
    const gateway = createTestRunnerGateway({
      heartbeatIntervalMs: 60_000,
      computerRegistry,
    });
    const sent: AgentToDaemonEnvelope[] = [];
    const conn = await gateway.acceptConnection(
      {
        runnerId: "comp-cap",
        credentialGeneration: 0,
        tenantOwners: [{ tenantId: "t1", ownerActorId: "o1" }],
      },
      {
        type: "runner.hello",
        platform: "darwin",
        protocol_version: "2",
        daemon_version: "dev",
        ...currentRunnerIdentity(),
        capabilities: [...CURRENT_RUNNER_CAPABILITIES],
        runner_id: "comp-cap",
        display_name: "Mac",
        connection_nonce: "nonce-cap",
        sent_at: new Date().toISOString(),
        runtimes: ["codex"],
        runtime_diagnostics: runtimeDiagnostics(),
        workspace_grants: [
          {
            grant_id: "grant-1",
            tenant_id: "t1",
            label: "Owner",
            mode: "workspace-write",
            scope: "owner",
          },
        ],
        agent_runners: [],
        active_operations: [],
      },
      {
        send: async (env) => {
          sent.push(env);
        },
        close: () => undefined,
      },
    );
    cleanups.push(async () => {
      conn.disconnect();
      gateway.close();
    });

    const initialSentCount = sent.length;
    const unsupportedArb = fc.constantFrom<LocalRuntimeType>(
      "gemini",
      "cursor",
      "opencode",
      "hermes",
    );

    await fc.assert(
      fc.asyncProperty(
        unsupportedArb,
        safeIdArb,
        async (runtimeType, runId) => {
          await expect(
            gateway.runLookAroundSweep({
              tenantId: "t1",
              ownerActorId: "o1",
              computerId: "comp-cap",
              agentId: "agent-1",
              runId,
              runtimeType,
              modelId: `${runtimeType}-default`,
              workspaceGrantId: "grant-1",
              assignmentRevision: 1,
              policyMode: "read_only_sweep",
              prompt: "Inspect repo",
              maxDurationSec: 30,
            }),
          ).rejects.toMatchObject({
            name: "LocalLookAroundSweepError",
            code: "LOOK_AROUND_RUNTIME_UNSUPPORTED",
          });
        },
      ),
      { numRuns: 16 },
    );
    expect(sent.length).toBe(initialSentCount);

    // 3. HTTP route maps LOOK_AROUND_RUNTIME_UNSUPPORTED to 409 and rejects non-read_only_sweep with 400.
    const app = new Hono();
    const handlers = createLocalComputerRouteHandlers({
      localComputerManagement: {
        removeLocalComputer: vi.fn(),
        runLocalComputerMutation: vi.fn(),
        requireLocalPlacement: vi.fn(),
        runLookAroundSweep: async (cmd) => {
          if (!supportsLookAroundReadOnlySweep(cmd.runtimeType)) {
            throw new LocalLookAroundSweepError(
              "LOOK_AROUND_RUNTIME_UNSUPPORTED",
              `Unsupported runtime ${cmd.runtimeType}`,
              false,
            );
          }
          return {
            runId: cmd.runId,
            operationId: "op-1",
            finalResponse: "ok",
          };
        },
      },
      pathId: (c, name) => c.req.param(name) ?? "",
      readJsonBody: async (c) => c.req.json(),
    });
    registerLocalComputerLookAroundRoutes(app, handlers);
    app.onError((error, context) => {
      const status =
        "status" in error && typeof error.status === "number"
          ? error.status
          : 500;
      const code =
        "errorCode" in error && typeof error.errorCode === "string"
          ? error.errorCode
          : "INTERNAL";
      return context.json(
        { error: { code, message: error.message } },
        status as 400 | 409 | 500,
      );
    });

    await fc.assert(
      fc.asyncProperty(
        unsupportedArb,
        fc
          .string({ minLength: 1, maxLength: 20 })
          .filter((mode) => mode !== "read_only_sweep"),
        async (runtimeType, badPolicyMode) => {
          const unsupportedRes = await app.request(
            "/v1/tenants/t1/owners/o1/local-computers/c1/look-around:run",
            {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({
                run_id: "r1",
                agent_id: "a1",
                runtime_type: runtimeType,
                model_id: "m1",
                workspace_grant_id: "g1",
                assignment_revision: 1,
                policy_mode: "read_only_sweep",
                prompt: "Inspect",
              }),
            },
          );
          expect(unsupportedRes.status).toBe(409);
          expect(
            ((await unsupportedRes.json()) as { error: { code: string } }).error
              .code,
          ).toBe("LOOK_AROUND_RUNTIME_UNSUPPORTED");

          const badPolicyRes = await app.request(
            "/v1/tenants/t1/owners/o1/local-computers/c1/look-around:run",
            {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({
                run_id: "r1",
                agent_id: "a1",
                runtime_type: "codex",
                model_id: "m1",
                workspace_grant_id: "g1",
                assignment_revision: 1,
                policy_mode: badPolicyMode,
                prompt: "Inspect",
              }),
            },
          );
          expect(badPolicyRes.status).toBe(400);
        },
      ),
      { numRuns: 16 },
    );
  });

  it("aligns HTTP max_duration_sec bounds with RunnerLookAround (1..1800) and rejects out-of-range values", async () => {
    const receivedDurations: number[] = [];
    const app = new Hono();
    const handlers = createLocalComputerRouteHandlers({
      localComputerManagement: {
        removeLocalComputer: vi.fn(),
        runLocalComputerMutation: vi.fn(),
        requireLocalPlacement: vi.fn(),
        runLookAroundSweep: async (cmd) => {
          receivedDurations.push(cmd.maxDurationSec);
          return {
            runId: cmd.runId,
            operationId: "op-dur",
            finalResponse: "ok",
          };
        },
      },
      pathId: (c, name) => c.req.param(name) ?? "",
      readJsonBody: async (c) => c.req.json(),
    });
    registerLocalComputerLookAroundRoutes(app, handlers);
    app.onError((error, context) => {
      const status =
        "status" in error && typeof error.status === "number"
          ? error.status
          : 500;
      const code =
        "errorCode" in error && typeof error.errorCode === "string"
          ? error.errorCode
          : "INTERNAL";
      return context.json(
        { error: { code, message: error.message } },
        status as 400 | 500,
      );
    });

    await fc.assert(
      fc.asyncProperty(
        fc.integer({
          min: MIN_LOOK_AROUND_MAX_DURATION_SEC,
          max: MAX_LOOK_AROUND_MAX_DURATION_SEC,
        }),
        async (validDuration) => {
          const before = receivedDurations.length;
          const res = await app.request(
            "/v1/tenants/t1/owners/o1/local-computers/c1/look-around:run",
            {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({
                run_id: "r1",
                agent_id: "a1",
                runtime_type: "codex",
                model_id: "m1",
                workspace_grant_id: "g1",
                assignment_revision: 1,
                policy_mode: "read_only_sweep",
                prompt: "Inspect",
                max_duration_sec: validDuration,
              }),
            },
          );
          expect(res.status).toBe(200);
          expect(receivedDurations[before]).toBe(validDuration);
        },
      ),
      { numRuns: 32 },
    );

    await fc.assert(
      fc.asyncProperty(
        fc.oneof(
          fc.integer({
            min: -10_000,
            max: MIN_LOOK_AROUND_MAX_DURATION_SEC - 1,
          }),
          fc.integer({
            min: MAX_LOOK_AROUND_MAX_DURATION_SEC + 1,
            max: 10_000,
          }),
          fc
            .double({ min: 1, max: 1800, noNaN: true, noDefaultInfinity: true })
            .filter((n) => !Number.isInteger(n)),
        ),
        async (invalidDuration) => {
          const before = receivedDurations.length;
          const res = await app.request(
            "/v1/tenants/t1/owners/o1/local-computers/c1/look-around:run",
            {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({
                run_id: "r1",
                agent_id: "a1",
                runtime_type: "codex",
                model_id: "m1",
                workspace_grant_id: "g1",
                assignment_revision: 1,
                policy_mode: "read_only_sweep",
                prompt: "Inspect",
                max_duration_sec: invalidDuration,
              }),
            },
          );
          expect(res.status).toBe(400);
          expect(
            ((await res.json()) as { error: { code: string } }).error.code,
          ).toBe("LOOK_AROUND_INVALID_REQUEST");
          expect(receivedDurations.length).toBe(before);
        },
      ),
      { numRuns: 32 },
    );
  });
});

describe("HerdrCore attach token & stream relay control-frame invariants (e64c78e00)", () => {
  it("signHerdrCoreAttachToken / verifyHerdrCoreAttachToken round-trip valid claims including resumed and reject invalid bounds/signatures/expiry", () => {
    const signingKey = "herdr-core-pbt-signing-key";
    const nowSec = 1_732_670_400;

    const validClaimsArb = fc.record({
      v: fc.constant(1 as const),
      session_id: safeIdArb,
      computer_id: safeIdArb,
      tenant_id: safeIdArb,
      owner_actor_id: safeIdArb,
      address: fc.stringMatching(/^[a-z0-9/_-]{1,32}$/),
      cols: fc.integer({ min: 1, max: 500 }),
      rows: fc.integer({ min: 1, max: 200 }),
      observe: fc.boolean(),
      history: fc.integer({ min: 0, max: 10_000 }),
      resumed: fc.option(fc.boolean(), { nil: undefined }),
      // Attach tokens enforce MAX_ATTACH_TOKEN_TTL_SECONDS (120) + 30s skew.
      exp: fc.integer({ min: nowSec + 1, max: nowSec + 120 }),
    });

    fc.assert(
      fc.property(validClaimsArb, (rawClaims) => {
        const claims: HerdrCoreAttachTokenClaims = {
          v: rawClaims.v,
          session_id: rawClaims.session_id,
          computer_id: rawClaims.computer_id,
          tenant_id: rawClaims.tenant_id,
          owner_actor_id: rawClaims.owner_actor_id,
          address: rawClaims.address,
          cols: rawClaims.cols,
          rows: rawClaims.rows,
          observe: rawClaims.observe,
          history: rawClaims.history,
          ...(rawClaims.resumed !== undefined
            ? { resumed: rawClaims.resumed }
            : {}),
          exp: rawClaims.exp,
        };
        const token = signHerdrCoreAttachToken(claims, signingKey);
        expect(verifyHerdrCoreAttachToken(token, signingKey, nowSec)).toEqual(
          claims,
        );
        // Wrong key or expired clock always fails.
        expect(
          verifyHerdrCoreAttachToken(token, `${signingKey}-wrong`, nowSec),
        ).toBeNull();
        expect(
          verifyHerdrCoreAttachToken(token, signingKey, claims.exp),
        ).toBeNull();
        // Flipping a significant character in the HMAC-SHA256 signature fails verification.
        const dotIdx = token.indexOf(".");
        const sig = token.slice(dotIdx + 1);
        const tamperedSig = (sig.startsWith("A") ? "B" : "A") + sig.slice(1);
        expect(
          verifyHerdrCoreAttachToken(
            `${token.slice(0, dotIdx)}.${tamperedSig}`,
            signingKey,
            nowSec,
          ),
        ).toBeNull();
      }),
      { numRuns: 50 },
    );

    // Out-of-bounds cols/rows/history, excessive TTL, or invalid resumed types never verify even if signed.
    const badClaimsArb = fc.oneof(
      fc.integer({ min: -100, max: 0 }).map((cols) => ({ cols })),
      fc.integer({ min: 501, max: 2_000 }).map((cols) => ({ cols })),
      fc.integer({ min: -100, max: 0 }).map((rows) => ({ rows })),
      fc.integer({ min: 201, max: 1_000 }).map((rows) => ({ rows })),
      fc.integer({ min: -100, max: -1 }).map((history) => ({ history })),
      fc.integer({ min: 10_001, max: 50_000 }).map((history) => ({ history })),
      fc.integer({ min: nowSec + 151, max: nowSec + 10_000 }).map((exp) => ({
        exp,
      })),
      fc.constantFrom("yes", 1, null).map((resumed) => ({ resumed })),
    );

    fc.assert(
      fc.property(badClaimsArb, (override) => {
        const base: Record<string, unknown> = {
          v: 1,
          session_id: "s1",
          computer_id: "c1",
          tenant_id: "t1",
          owner_actor_id: "o1",
          address: "vps/t1",
          cols: 120,
          rows: 40,
          observe: true,
          history: 200,
          exp: nowSec + 60,
          ...override,
        };
        const token = signHerdrCoreAttachToken(
          base as unknown as HerdrCoreAttachTokenClaims,
          signingKey,
        );
        expect(
          verifyHerdrCoreAttachToken(token, signingKey, nowSec),
        ).toBeNull();
      }),
      { numRuns: 40 },
    );
  });

  it("AttachRelaySession enforces mode cols(1..500)/rows(1..200) and focus boolean validation plus observe-mode gating", async () => {
    const signingKey = "relay-pbt-signing-key";
    const runnerToken = "relay-pbt-runner-token";
    const gateway = createTestRunnerGateway({ heartbeatIntervalMs: 60_000 });
    const sentToDaemon: AgentToDaemonEnvelope[] = [];
    const connection = await gateway.acceptConnection(
      {
        runnerId: "comp-hc",
        credentialGeneration: 0,
        tenantOwners: [{ tenantId: "t1", ownerActorId: "o1" }],
      },
      {
        type: "runner.hello",
        platform: "darwin",
        protocol_version: "2",
        daemon_version: "dev",
        ...currentRunnerIdentity(),
        capabilities: [...CURRENT_RUNNER_CAPABILITIES],
        runner_id: "comp-hc",
        display_name: "Mac",
        connection_nonce: "nonce-hc-pbt",
        sent_at: new Date().toISOString(),
        runtimes: ["codex"],
        runtime_diagnostics: runtimeDiagnostics(),
        workspace_grants: [],
        agent_runners: [],
        active_operations: [],
      },
      {
        send: async (env) => {
          sentToDaemon.push(env);
        },
        close: () => undefined,
      },
    );

    const authenticator: RunnerCredentialAuthenticator = {
      authenticate: async (header) =>
        header === `Bearer ${runnerToken}`
          ? {
              runnerId: "comp-hc",
              token: runnerToken,
              credentialGeneration: 0,
              tenantOwners: [{ tenantId: "t1", ownerActorId: "o1" }],
            }
          : null,
    };

    const server = createServer((_req, res) => {
      res.statusCode = 404;
      res.end();
    });
    const gatewayWs = attachRunnerGatewayWebSocket({
      server,
      gateway,
      credentialAuthenticators: [authenticator],
      ignoredPaths: [
        HERDR_CORE_DAEMON_STREAM_PATH,
        HERDR_CORE_CLIENT_ATTACH_PATH,
      ],
      rejectUnmatchedUpgrades: true,
    });
    const relay = attachHerdrCoreStreamRelay({
      server,
      gateway,
      credentialAuthenticators: [authenticator],
      attachTokenSigningKey: signingKey,
      daemonJoinTimeoutMs: 5_000,
    });
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    const { port } = server.address() as AddressInfo;
    const wsBase = `ws://127.0.0.1:${port}`;

    cleanups.push(async () => {
      await relay.close();
      await gatewayWs.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      connection.disconnect();
      gateway.close();
    });

    const claims: HerdrCoreAttachTokenClaims = {
      v: 1,
      session_id: "sess-hc-pbt",
      computer_id: "comp-hc",
      tenant_id: "t1",
      owner_actor_id: "o1",
      address: "vps/t1",
      cols: 120,
      rows: 36,
      observe: true,
      history: 100,
      resumed: true,
      exp: Math.floor(Date.now() / 1_000) + 120,
    };
    const token = signHerdrCoreAttachToken(claims, signingKey);
    const clientWs = new WebSocket(
      `${wsBase}${HERDR_CORE_CLIENT_ATTACH_PATH}?token=${encodeURIComponent(token)}`,
    );
    cleanups.push(async () => clientWs.close());
    const clientQueue = makeWsQueue(clientWs);
    await new Promise<void>((resolve, reject) => {
      clientWs.once("open", () => resolve());
      clientWs.once("error", reject);
    });

    await vi.waitFor(() =>
      expect(
        sentToDaemon.some(
          (f) =>
            f.type === "execute" &&
            f.kind === "computer_tool" &&
            f.server === "herdr_core" &&
            f.tool_name === "attach",
        ),
      ).toBe(true),
    );
    const attachCall = sentToDaemon.find(
      (f): f is ComputerToolCall =>
        f.type === "execute" &&
        f.kind === "computer_tool" &&
        f.server === "herdr_core" &&
        f.tool_name === "attach",
    )!;
    expect(attachCall.arguments).toMatchObject({ resumed: true });

    await connection.receive({
      type: "executed",
      kind: "computer_tool",
      protocol_version: "2",
      command_id: attachCall.command_id,
      runner_id: attachCall.runner_id,
      connection_epoch: attachCall.connection_epoch,
      tenant_id: attachCall.tenant_id,
      owner_actor_id: attachCall.owner_actor_id,
      agent_id: attachCall.agent_id,
      result: { status: "accepted", session_id: claims.session_id },
    });

    const daemonWs = new WebSocket(
      `${wsBase}${HERDR_CORE_DAEMON_STREAM_PATH}?session_id=${encodeURIComponent(claims.session_id)}`,
      { headers: { authorization: `Bearer ${runnerToken}` } },
    );
    cleanups.push(async () => daemonWs.close());
    const daemonQueue = makeWsQueue(daemonWs);
    await new Promise<void>((resolve, reject) => {
      daemonWs.once("open", () => resolve());
      daemonWs.once("error", reject);
    });

    daemonWs.send(
      JSON.stringify({
        type: "attached",
        address: "vps/t1",
        cols: 120,
        rows: 36,
        observe: true,
        resumed: true,
      }),
    );
    const attachedFrame = await clientQueue.next();
    expect(JSON.parse(attachedFrame.data.toString("utf8"))).toMatchObject({
      type: "attached",
      resumed: true,
    });

    // Invalid mode cols/rows or invalid focus frames ALWAYS return INVALID_CONTROL_FRAME to client without forwarding to daemon.
    const invalidControlArb = fc.oneof(
      fc.integer({ min: -50, max: 0 }).map((cols) => ({
        type: "mode",
        observe: false,
        cols,
        rows: 40,
      })),
      fc.integer({ min: 501, max: 999 }).map((cols) => ({
        type: "mode",
        observe: false,
        cols,
        rows: 40,
      })),
      fc.integer({ min: -50, max: 0 }).map((rows) => ({
        type: "mode",
        observe: false,
        cols: 80,
        rows,
      })),
      fc.integer({ min: 201, max: 999 }).map((rows) => ({
        type: "mode",
        observe: false,
        cols: 80,
        rows,
      })),
      // Only cols provided without rows (partial pair)
      fc.integer({ min: 1, max: 500 }).map((cols) => ({
        type: "mode",
        observe: false,
        cols,
      })),
      // Non-boolean focus
      fc.constantFrom("true", 1, null, 0).map((focused) => ({
        type: "focus",
        focused,
      })),
    );

    await fc.assert(
      fc.asyncProperty(invalidControlArb, async (badFrame) => {
        clientWs.send(JSON.stringify(badFrame));
        const reply = await clientQueue.next();
        expect(JSON.parse(reply.data.toString("utf8"))).toMatchObject({
          type: "error",
          code: "INVALID_CONTROL_FRAME",
        });
        expect(daemonQueue.pendingCount()).toBe(0);
      }),
      { numRuns: 24 },
    );

    // Valid mode frames forward exact cols/rows, and focus is forwarded ONLY when observe === false.
    await fc.assert(
      fc.asyncProperty(
        fc.boolean(),
        fc.integer({ min: 1, max: 500 }),
        fc.integer({ min: 1, max: 200 }),
        fc.boolean(),
        async (observe, cols, rows, focused) => {
          clientWs.send(JSON.stringify({ type: "mode", observe, cols, rows }));
          const forwardedMode = await daemonQueue.next();
          expect(JSON.parse(forwardedMode.data.toString("utf8"))).toEqual({
            type: "mode",
            observe,
            cols,
            rows,
          });

          clientWs.send(JSON.stringify({ type: "focus", focused }));
          if (!observe) {
            const forwardedFocus = await daemonQueue.next();
            expect(JSON.parse(forwardedFocus.data.toString("utf8"))).toEqual({
              type: "focus",
              focused,
            });
          } else {
            // Send a sentinel mode frame after observe-gated focus: daemon must see the sentinel immediately, proving focus was dropped.
            clientWs.send(JSON.stringify({ type: "mode", observe: true }));
            const nextDaemonFrame = await daemonQueue.next();
            expect(JSON.parse(nextDaemonFrame.data.toString("utf8"))).toEqual({
              type: "mode",
              observe: true,
            });
          }
        },
      ),
      { numRuns: 20 },
    );
  });
});

describe("/v1/local-computer-tools:call allowlist & bounds invariants (d6ea3bbee)", () => {
  it("accepts the 5 allowlisted servers with valid identity/arguments/deadline_ms and rejects every out-of-policy payload with 400", async () => {
    const ALLOWED_SERVERS = [
      "browser",
      "playground",
      "herdr",
      "herdr_core",
      "feishu_mail",
    ] as const;

    const serviceToken = "pbt-service-token";
    const recordedCalls: unknown[] = [];
    let mountedRoute: HttpRoute | undefined;

    const fakeHost: HttpHost = {
      host: "127.0.0.1",
      port: 0,
      url: "http://127.0.0.1:0",
      server: {} as Server,
      mount: (route) => {
        mountedRoute = route;
        return () => undefined;
      },
      mountUpgrade: () => () => undefined,
      finishStartup: () => undefined,
      close: async () => undefined,
    };

    const noopApi: AgentManagerApi<never> = {
      cancelLocalRun: async (): Promise<RunCancellationStatus> => "not_found",
      getGhost: async (): Promise<Readonly<Ghost<never>> | null> => null,
      refreshAgent: async (): Promise<Readonly<Ghost<never>> | null> => null,
      deleteAgent: async (
        _agentId: string,
        _options?: AgentDeletionOptions,
      ): Promise<"deleted" | "not_found"> => "not_found",
    };

    const gateway = createTestRunnerGateway({ heartbeatIntervalMs: 60_000 });
    vi.spyOn(gateway, "callComputerTool").mockImplementation(async (req) => {
      recordedCalls.push(req);
      return { ok: true, server: req.server };
    });

    const handle = createAgentManagerHttpServer({
      api: noopApi,
      serviceToken,
      httpHost: fakeHost,
      runnerGateway: gateway,
    });
    await handle.start();
    cleanups.push(async () => {
      await handle.close();
      gateway.close();
    });
    expect(mountedRoute).toBeDefined();

    const postToolCall = (payload: unknown) =>
      mountedRoute!.fetch(
        new Request("http://127.0.0.1/v1/local-computer-tools:call", {
          method: "POST",
          headers: {
            authorization: `Bearer ${serviceToken}`,
            "content-type": "application/json",
          },
          body: JSON.stringify(payload),
        }),
      );

    // Valid requests across all 5 allowlisted servers.
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom(...ALLOWED_SERVERS),
        safeIdArb,
        safeIdArb,
        safeIdArb,
        safeIdArb,
        safeIdArb,
        safeIdArb,
        fc.option(fc.integer({ min: 1_000, max: 120_000 }), { nil: undefined }),
        async (
          serverName,
          tenantId,
          ownerActorId,
          computerId,
          agentId,
          toolSessionId,
          toolName,
          deadlineMs,
        ) => {
          const beforeCount = recordedCalls.length;
          const res = await postToolCall({
            tenant_id: tenantId,
            owner_actor_id: ownerActorId,
            computer_id: computerId,
            agent_id: agentId,
            tool_session_id: toolSessionId,
            server: serverName,
            tool_name: toolName,
            arguments: { key: "value" },
            ...(deadlineMs !== undefined ? { deadline_ms: deadlineMs } : {}),
          });
          expect(res.status).toBe(200);
          expect(recordedCalls.length).toBe(beforeCount + 1);
        },
      ),
      { numRuns: 30 },
    );

    // Invalid payloads: unknown server, blank required identity field, non-object arguments, or out-of-range/non-integer deadline_ms.
    const validBase = {
      tenant_id: "t1",
      owner_actor_id: "o1",
      computer_id: "c1",
      agent_id: "a1",
      tool_session_id: "s1",
      server: "herdr",
      tool_name: "send",
      arguments: {},
    };

    const invalidPayloadArb = fc.oneof(
      // Disallowed server names
      fc
        .string({ minLength: 0, maxLength: 24 })
        .filter((s) => !(ALLOWED_SERVERS as readonly string[]).includes(s))
        .map((server) => ({ ...validBase, server })),
      // Blank or non-string required field
      fc
        .tuple(
          fc.constantFrom(
            "tenant_id",
            "owner_actor_id",
            "computer_id",
            "agent_id",
            "tool_session_id",
            "tool_name",
          ),
          fc.constantFrom("", "   ", "\t\n", null, 42),
        )
        .map(([field, badVal]) => ({ ...validBase, [field]: badVal })),
      // Non-plain-object arguments
      fc
        .constantFrom(null, [], "str", 123, true)
        .map((args) => ({ ...validBase, arguments: args })),
      // Invalid deadline_ms
      fc
        .oneof(
          fc.integer({ min: -10_000, max: 999 }),
          fc.integer({ min: 120_001, max: 500_000 }),
          fc.constantFrom(1_500.5, "5000", null),
        )
        .map((deadlineMs) => ({ ...validBase, deadline_ms: deadlineMs })),
    );

    await fc.assert(
      fc.asyncProperty(invalidPayloadArb, async (payload) => {
        const beforeCount = recordedCalls.length;
        const res = await postToolCall(payload);
        expect(res.status).toBe(400);
        expect(
          ((await res.json()) as { error: { code: string } }).error.code,
        ).toBe("INVALID_REQUEST");
        expect(recordedCalls.length).toBe(beforeCount);
      }),
      { numRuns: 45 },
    );
  });
});

describe("HerdrCore stream epoch, put-filename & pre-ready control guards (2a2764530)", () => {
  it("rejects non-canonical or mismatched daemon connection_epoch with 409, rejects unsafe put filenames, and replies SESSION_NOT_READY before daemon opens (node-services-herdr-core-stream-epoch-filename-and-control-guards)", async () => {
    const signingKey = "relay-2a276-signing-key";
    const runnerToken = "relay-2a276-runner-token";
    const gateway = createTestRunnerGateway({ heartbeatIntervalMs: 60_000 });
    const sentToDaemon: AgentToDaemonEnvelope[] = [];
    const connection = await gateway.acceptConnection(
      {
        runnerId: "comp-hc2",
        credentialGeneration: 0,
        tenantOwners: [{ tenantId: "t1", ownerActorId: "o1" }],
      },
      {
        type: "runner.hello",
        platform: "darwin",
        protocol_version: "2",
        daemon_version: "dev",
        ...currentRunnerIdentity(),
        capabilities: [...CURRENT_RUNNER_CAPABILITIES],
        runner_id: "comp-hc2",
        display_name: "Mac",
        connection_nonce: "nonce-hc2",
        sent_at: new Date().toISOString(),
        runtimes: ["codex"],
        runtime_diagnostics: runtimeDiagnostics(),
        workspace_grants: [],
        agent_runners: [],
        active_operations: [],
      },
      {
        send: async (env) => {
          sentToDaemon.push(env);
        },
        close: () => undefined,
      },
    );

    const authenticator: RunnerCredentialAuthenticator = {
      authenticate: async (header) =>
        header === `Bearer ${runnerToken}`
          ? {
              runnerId: "comp-hc2",
              token: runnerToken,
              credentialGeneration: 0,
              tenantOwners: [{ tenantId: "t1", ownerActorId: "o1" }],
            }
          : null,
    };

    const server = createServer((_req, res) => {
      res.statusCode = 404;
      res.end();
    });
    const gatewayWs = attachRunnerGatewayWebSocket({
      server,
      gateway,
      credentialAuthenticators: [authenticator],
      ignoredPaths: [
        HERDR_CORE_DAEMON_STREAM_PATH,
        HERDR_CORE_CLIENT_ATTACH_PATH,
      ],
      rejectUnmatchedUpgrades: true,
    });
    const relay = attachHerdrCoreStreamRelay({
      server,
      gateway,
      credentialAuthenticators: [authenticator],
      attachTokenSigningKey: signingKey,
      daemonJoinTimeoutMs: 5_000,
    });
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    const { port } = server.address() as AddressInfo;
    const wsBase = `ws://127.0.0.1:${port}`;

    cleanups.push(async () => {
      await relay.close();
      await gatewayWs.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      connection.disconnect();
      gateway.close();
    });

    const claims: HerdrCoreAttachTokenClaims = {
      v: 1,
      session_id: "sess-hc2-pbt",
      computer_id: "comp-hc2",
      tenant_id: "t1",
      owner_actor_id: "o1",
      address: "vps/t1",
      cols: 100,
      rows: 30,
      observe: false,
      history: 100,
      exp: Math.floor(Date.now() / 1_000) + 120,
    };
    const token = signHerdrCoreAttachToken(claims, signingKey);
    const clientWs = new WebSocket(
      `${wsBase}${HERDR_CORE_CLIENT_ATTACH_PATH}?token=${encodeURIComponent(token)}`,
    );
    cleanups.push(async () => clientWs.close());
    const clientQueue = makeWsQueue(clientWs);
    await new Promise<void>((resolve, reject) => {
      clientWs.once("open", () => resolve());
      clientWs.once("error", reject);
    });

    // 1. Before daemon joins, mode/resize/put frames MUST reply SESSION_NOT_READY without mutating dimensions.
    const preReadyFrames = [
      { type: "mode", observe: true, cols: 80, rows: 24 },
      { type: "resize", cols: 80, rows: 24 },
      {
        type: "put",
        name: "ok.txt",
        data_base64: Buffer.from("hi").toString("base64"),
      },
    ];
    for (const frame of preReadyFrames) {
      clientWs.send(JSON.stringify(frame));
      const reply = await clientQueue.next();
      expect(JSON.parse(reply.data.toString("utf8"))).toMatchObject({
        type: "error",
        code: "SESSION_NOT_READY",
      });
    }

    await vi.waitFor(() =>
      expect(
        sentToDaemon.some(
          (f) =>
            f.type === "execute" &&
            f.kind === "computer_tool" &&
            f.server === "herdr_core" &&
            f.tool_name === "attach",
        ),
      ).toBe(true),
    );
    const attachCall = sentToDaemon.find(
      (f): f is ComputerToolCall =>
        f.type === "execute" &&
        f.kind === "computer_tool" &&
        f.server === "herdr_core" &&
        f.tool_name === "attach",
    )!;
    await connection.receive({
      type: "executed",
      kind: "computer_tool",
      protocol_version: "2",
      command_id: attachCall.command_id,
      runner_id: attachCall.runner_id,
      connection_epoch: attachCall.connection_epoch,
      tenant_id: attachCall.tenant_id,
      owner_actor_id: attachCall.owner_actor_id,
      agent_id: attachCall.agent_id,
      result: { status: "accepted", session_id: claims.session_id },
    });

    // 2. Non-canonical or mismatched connection_epoch query parameters on daemon upgrade MUST fail with 409.
    const badEpochArb = fc.constantFrom(
      "0",
      "-1",
      "01",
      "1.5",
      "1e0",
      "999",
      "abc",
      "1 ",
    );
    await fc.assert(
      fc.asyncProperty(badEpochArb, async (badEpoch) => {
        const statusCode = await new Promise<number>((resolve, reject) => {
          const ws = new WebSocket(
            `${wsBase}${HERDR_CORE_DAEMON_STREAM_PATH}?session_id=${encodeURIComponent(claims.session_id)}&connection_epoch=${encodeURIComponent(badEpoch)}`,
            { headers: { authorization: `Bearer ${runnerToken}` } },
          );
          ws.once("unexpected-response", (_req, res) => {
            res.resume();
            resolve(res.statusCode ?? 0);
          });
          ws.once("open", () => {
            ws.close();
            resolve(101);
          });
          ws.once("error", (err) => {
            if (!String(err).includes("Unexpected server response")) {
              reject(err);
            }
          });
        });
        expect(statusCode).toBe(409);
      }),
      { numRuns: 8 },
    );

    // Connect daemon with exact matching canonical connection_epoch.
    const daemonWs = new WebSocket(
      `${wsBase}${HERDR_CORE_DAEMON_STREAM_PATH}?session_id=${encodeURIComponent(claims.session_id)}&connection_epoch=${String(attachCall.connection_epoch)}`,
      { headers: { authorization: `Bearer ${runnerToken}` } },
    );
    cleanups.push(async () => daemonWs.close());
    const daemonQueue = makeWsQueue(daemonWs);
    await new Promise<void>((resolve, reject) => {
      daemonWs.once("open", () => resolve());
      daemonWs.once("error", reject);
    });
    daemonWs.send(
      JSON.stringify({
        type: "attached",
        address: "vps/t1",
        cols: 100,
        rows: 30,
        observe: false,
      }),
    );
    await clientQueue.next();

    // 3. Unsafe put filenames (traversal, slashes, control chars, empty, >255 chars) are always rejected.
    const unsafeNameArb = fc.constantFrom(
      "",
      "   ",
      ".",
      "..",
      "a/b.txt",
      "a\\b.txt",
      "bad\u0000name.txt",
      "bad\nname.txt",
      "x".repeat(256),
    );
    await fc.assert(
      fc.asyncProperty(unsafeNameArb, async (badName) => {
        clientWs.send(
          JSON.stringify({
            type: "put",
            name: badName,
            data_base64: Buffer.from("hi").toString("base64"),
          }),
        );
        const reply = await clientQueue.next();
        expect(JSON.parse(reply.data.toString("utf8"))).toMatchObject({
          type: "error",
          code: "INVALID_CONTROL_FRAME",
        });
        expect(daemonQueue.pendingCount()).toBe(0);
      }),
      { numRuns: 9 },
    );
  });
});

describe("Epoch-scoped model invocation & connection-scoped skill waiter isolation (57696b25e)", () => {
  it("RunnerModelInvocation rejects epoch-1 in-flight calls on replacement while preserving epoch-2 in-flight and queued calls (runner-model-invocation-epoch-scoped-inflight-rejection)", async () => {
    await fc.assert(
      fc.asyncProperty(safeIdArb, async (inputTag) => {
        const gateway = createTestRunnerGateway({
          heartbeatIntervalMs: 60_000,
          createId: sequenceIds(),
        });
        cleanups.push(async () => gateway.close());

        const invokingHello = () => ({
          ...hello(),
          capabilities: [...CURRENT_RUNNER_CAPABILITIES],
          runtime_diagnostics: runtimeDiagnostics({ link: "api" }),
        });

        const peer1 = new RecordingPeer();
        const conn1 = await acceptReadyConnection(
          gateway,
          peer1,
          invokingHello(),
        );
        const invokeReq = (label: string) => ({
          tenantId: "tenant-acme",
          ownerActorId: "actor-alice",
          agentId: "agent-1",
          runtimeType: "codex" as const,
          mode: "structured" as const,
          reasoningEffort: "low" as const,
          instructions: "Summarize.",
          input: `${inputTag}-${label}`,
          outputSchema: { type: "object" },
          timeoutMs: 30_000,
          queue: {
            priority: 20,
            kind: "voice_ask" as const,
            key: `voice_ask:${inputTag}`,
          },
          signal: new AbortController().signal,
        });

        const staleCall = gateway
          .invokeModel("runner-local", invokeReq("epoch1"))
          .catch((err: unknown) => err);
        await vi.waitFor(() =>
          expect(
            peer1.sent.some(
              (f) => f.type === "execute" && f.kind === "model_invoke",
            ),
          ).toBe(true),
        );

        // Replace connection while epoch-1 call is in flight.
        const peer2 = new RecordingPeer();
        const conn2 = await acceptReadyConnection(
          gateway,
          peer2,
          invokingHello(),
        );
        try {
          await expect(staleCall).resolves.toBeInstanceOf(
            LocalComputerOfflineError,
          );

          // Start a live call and a queued waiter on replacement conn2.
          const liveCall = gateway.invokeModel(
            "runner-local",
            invokeReq("epoch2-live"),
          );
          await vi.waitFor(() =>
            expect(
              peer2.sent.filter(
                (f): f is ModelInvoke =>
                  f.type === "execute" && f.kind === "model_invoke",
              ),
            ).toHaveLength(1),
          );
          const queuedCall = gateway.invokeModel(
            "runner-local",
            invokeReq("epoch2-queued"),
          );

          // Delayed disconnect of replaced conn1 MUST NOT reject conn2's live or queued calls!
          conn1.disconnect();
          expect(await settlesWithin(liveCall, 10)).toBe(false);
          expect(await settlesWithin(queuedCall, 10)).toBe(false);

          const cmd1 = peer2.sent.find(
            (f): f is ModelInvoke =>
              f.type === "execute" && f.kind === "model_invoke",
          )!;
          await conn2.receive({
            type: "executed",
            kind: "model_invoke",
            command_id: cmd1.command_id,
            invoke_id: cmd1.invoke_id,
            runner_id: cmd1.runner_id,
            outcome: "completed",
            duration_ms: 5,
            text: '{"ok":true}',
          });
          await expect(liveCall).resolves.toMatchObject({
            outcome: "completed",
          });

          await vi.waitFor(() =>
            expect(
              peer2.sent.filter(
                (f): f is ModelInvoke =>
                  f.type === "execute" && f.kind === "model_invoke",
              ),
            ).toHaveLength(2),
          );
          const cmd2 = peer2.sent
            .filter(
              (f): f is ModelInvoke =>
                f.type === "execute" && f.kind === "model_invoke",
            )
            .at(1)!;
          await conn2.receive({
            type: "executed",
            kind: "model_invoke",
            command_id: cmd2.command_id,
            invoke_id: cmd2.invoke_id,
            runner_id: cmd2.runner_id,
            outcome: "completed",
            duration_ms: 5,
            text: '{"ok":true}',
          });
          await expect(queuedCall).resolves.toMatchObject({
            outcome: "completed",
          });
        } finally {
          conn2.disconnect();
        }
      }),
      { numRuns: 6 },
    );
  });

  it("RunnerLocalCapabilities rejects strictly the disconnected connection's skill waiters while keeping replacement connection's waiters live (runner-local-capabilities-connection-scoped-waiter-rejection)", async () => {
    await fc.assert(
      fc.asyncProperty(safeIdArb, async (scanSuffix) => {
        const gateway = createTestRunnerGateway({
          heartbeatIntervalMs: 60_000,
          createId: sequenceIds(),
        });
        cleanups.push(async () => gateway.close());

        const peer1 = new RecordingPeer();
        const conn1 = await gateway.acceptConnection(
          authenticatedPrincipal(),
          { ...hello(), capabilities: [...CURRENT_RUNNER_CAPABILITIES] },
          peer1,
        );
        const scan1 = gateway
          .scanLocalSkills({
            tenantId: "tenant-acme",
            ownerActorId: "actor-alice",
            computerId: "runner-local",
            commandId: `cmd-old-${scanSuffix}`,
            scanId: `scan-old-${scanSuffix}`,
            runtimeType: "codex",
            expiresAt: "2099-01-01T00:00:00.000Z",
          })
          .catch((err: unknown) => err);

        // Replace with conn2: scan1 must fail with LocalComputerOfflineError.
        const peer2 = new RecordingPeer();
        const conn2 = await gateway.acceptConnection(
          authenticatedPrincipal(),
          { ...hello(), capabilities: [...CURRENT_RUNNER_CAPABILITIES] },
          peer2,
        );
        try {
          await expect(scan1).resolves.toBeInstanceOf(
            LocalComputerOfflineError,
          );

          const scan2 = gateway.scanLocalSkills({
            tenantId: "tenant-acme",
            ownerActorId: "actor-alice",
            computerId: "runner-local",
            commandId: `cmd-new-${scanSuffix}`,
            scanId: `scan-new-${scanSuffix}`,
            runtimeType: "codex",
            expiresAt: "2099-01-01T00:00:00.000Z",
          });
          const sent2 = peer2.sent.at(-1);
          expect(sent2?.type).toBe("execute");

          // Late disconnect of stale conn1 MUST NOT reject scan2!
          conn1.disconnect();
          if (sent2?.type === "execute" && sent2.kind === "skills_scan") {
            await conn2.receive({
              ...sent2,
              type: "executed",
              kind: "skills_scan",
              outcome: "succeeded",
              items: [],
            });
          }
          await expect(scan2).resolves.toMatchObject({
            scanId: `scan-new-${scanSuffix}`,
            items: [],
          });
        } finally {
          conn2.disconnect();
        }
      }),
      { numRuns: 8 },
    );
  });
});
