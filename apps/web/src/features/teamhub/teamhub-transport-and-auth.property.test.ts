import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { EventSourceLike } from "./event-stream";
import {
  createTeamHubApi,
  startSilentAuthenticationRequest,
} from "./teamhub-api";
import {
  beginTeamHubSignOut,
  reportTeamHubAuthenticationRequired,
  subscribeTeamHubSignOut,
  teamHubAuthenticationSignals,
} from "./teamhub-authentication";
import type { TeamHubClient } from "./teamhub-client";
import { createVoiceEventTransport } from "./voice-event-transport";

// Covers commits 3321f332c (teamhub-signout-suppression-depth, teamhub-silent-auth-probe-suppression)
// and 34cf41fcb (voice-event-transport-cancellation-and-watchdog-cleanup).

describe("teamhub-authentication sign-out suppression depth [3321f332c]", () => {
  type SignOutOp =
    | { kind: "begin" }
    | { kind: "end"; handleIndex: number }
    | { kind: "report" };

  const signOutOpArb: fc.Arbitrary<SignOutOp> = fc.oneof(
    fc.constant({ kind: "begin" as const }),
    fc.record({
      handleIndex: fc.integer({ min: 0, max: 12 }),
      kind: fc.constant("end" as const),
    }),
    fc.constant({ kind: "report" as const }),
  );

  it("suppresses auth-required events while any sign-out scope is open and keeps cleanup idempotent", () => {
    fc.assert(
      fc.property(fc.array(signOutOpArb, { maxLength: 40 }), (ops) => {
        const received: string[] = [];
        const unsubscribeAuth = teamHubAuthenticationSignals.subscribe(
          (kind) => {
            received.push(kind);
          },
        );
        let signOutNotifications = 0;
        const unsubscribeSignOut = subscribeTeamHubSignOut(() => {
          signOutNotifications += 1;
        });

        const handles: { ended: boolean; release: () => void }[] = [];
        let activeScopes = 0;
        let expectedSignOuts = 0;
        let expectedReports = 0;

        try {
          for (const op of ops) {
            if (op.kind === "begin") {
              const release = beginTeamHubSignOut();
              handles.push({ ended: false, release });
              activeScopes += 1;
              expectedSignOuts += 1;
              expect(signOutNotifications).toBe(expectedSignOuts);
            } else if (op.kind === "end") {
              if (handles.length === 0) continue;
              const entry = handles[op.handleIndex % handles.length]!;
              // Calling release repeatedly must be a safe no-op without underflow.
              entry.release();
              if (!entry.ended) {
                entry.ended = true;
                activeScopes -= 1;
              }
            } else {
              const before = received.length;
              reportTeamHubAuthenticationRequired("session-expired");
              if (activeScopes > 0) {
                expect(received.length).toBe(before);
              } else {
                expectedReports += 1;
                expect(received.length).toBe(expectedReports);
              }
            }
          }

          // Releasing all remaining scopes resumes reporting.
          for (const entry of handles) {
            entry.release();
            entry.release();
          }
          activeScopes = 0;

          const beforeFinal = received.length;
          reportTeamHubAuthenticationRequired("session-expired");
          expect(received.length).toBe(beforeFinal + 1);
        } finally {
          for (const entry of handles) {
            entry.release();
          }
          unsubscribeSignOut();
          unsubscribeAuth();
        }
      }),
      { numRuns: 80 },
    );
  });
});

describe("teamhub-api silent auth probe suppression [3321f332c]", () => {
  type ProbeStep =
    | {
        kind: "request";
        pathKind: "authenticated" | "logout" | "session" | "login";
        silentDepth: number;
        status: number;
      }
    | { kind: "throwing-silent"; depth: number };

  const stepArb: fc.Arbitrary<ProbeStep> = fc.oneof(
    fc.record({
      kind: fc.constant("request" as const),
      pathKind: fc.constantFrom(
        "authenticated" as const,
        "logout" as const,
        "session" as const,
        "login" as const,
      ),
      silentDepth: fc.integer({ min: 0, max: 3 }),
      status: fc.constantFrom(200, 401, 403, 404, 500),
    }),
    fc.record({
      depth: fc.integer({ min: 1, max: 4 }),
      kind: fc.constant("throwing-silent" as const),
    }),
  );

  function runNestedSilent<T>(depth: number, fn: () => T): T {
    if (depth <= 0) return fn();
    return startSilentAuthenticationRequest(() =>
      runNestedSilent(depth - 1, fn),
    );
  }

  it("never reports auth-required for silent probes or unauthenticated paths, and unwinds depth on throws", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(stepArb, { minLength: 1, maxLength: 10 }),
        async (steps) => {
          let nextStatus = 200;
          const onAuthenticationRequired = vi.fn();
          const api = createTeamHubApi({
            baseUrl: new URL("https://teamhub.example.test"),
            fetchRequest: async () =>
              new Response(
                JSON.stringify(
                  nextStatus === 200
                    ? {}
                    : { error: { code: "ERR", message: "fail" } },
                ),
                {
                  headers: { "content-type": "application/json" },
                  status: nextStatus,
                },
              ),
            onAuthenticationRequired,
          });

          let expectedAlerts = 0;

          for (const step of steps) {
            if (step.kind === "throwing-silent") {
              expect(() =>
                runNestedSilent(step.depth, () => {
                  throw new Error("probe failure");
                }),
              ).toThrow("probe failure");
              continue;
            }

            nextStatus = step.status;
            const execute = () => {
              if (step.pathKind === "logout") {
                return api.POST("/v0/auth/logout");
              }
              if (step.pathKind === "session") {
                return api.GET("/v0/session");
              }
              if (step.pathKind === "login") {
                return api.POST("/v0/auth/login", {
                  body: { identifier: "a@b.test", password: "secret" },
                });
              }
              return api.GET("/v0/tenants/{tenantId}/rooms", {
                params: { path: { tenantId: "tenant-1" } },
              });
            };

            const call = runNestedSilent(step.silentDepth, execute);
            if (step.status >= 400) {
              await expect(call).rejects.toThrow();
            } else {
              await call;
            }

            if (
              step.status === 401 &&
              step.pathKind === "authenticated" &&
              step.silentDepth === 0
            ) {
              expectedAlerts += 1;
            }
            expect(onAuthenticationRequired).toHaveBeenCalledTimes(
              expectedAlerts,
            );
          }

          // Verify depth returned cleanly to 0 after all steps: a non-silent 401 triggers alert.
          nextStatus = 401;
          await expect(
            api.GET("/v0/tenants/{tenantId}/rooms", {
              params: { path: { tenantId: "tenant-1" } },
            }),
          ).rejects.toThrow();
          expect(onAuthenticationRequired).toHaveBeenCalledTimes(
            expectedAlerts + 1,
          );
        },
      ),
      { numRuns: 30 },
    );
  });
});

interface FakeEventSource extends EventSourceLike {
  closed: boolean;
  emit(type: string, data?: string): void;
}

function createFakeEventSource(): FakeEventSource {
  const listeners = new Map<string, Set<(event: MessageEvent) => void>>();
  return {
    closed: false,
    addEventListener(type, listener) {
      let set = listeners.get(type);
      if (!set) {
        set = new Set();
        listeners.set(type, set);
      }
      set.add(listener);
    },
    close() {
      this.closed = true;
    },
    emit(type, data = "{}") {
      for (const listener of [...(listeners.get(type) ?? [])]) {
        listener({ data } as MessageEvent);
      }
    },
  };
}

describe("createVoiceEventTransport cancellation and watchdog cleanup [34cf41fcb]", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("never re-arms watchdog after stop() and cleans up AbortSignal listeners on catchUp()", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(
          fc.constantFrom(
            "ready" as const,
            "events" as const,
            "partial" as const,
            "error" as const,
          ),
          { maxLength: 6 },
        ),
        fc.constantFrom(
          "pre-aborted" as const,
          "abort-mid-flight" as const,
          "unaborted" as const,
        ),
        fc.integer({ min: 1, max: 5 }),
        async (sseSequence, catchUpMode, postStopEmits) => {
          vi.useFakeTimers();
          let activeSources: FakeEventSource[] = [];
          let resolveBootstrap!: () => void;
          const bootstrapGate = new Promise<void>((resolve) => {
            resolveBootstrap = resolve;
          });
          let nextSeq = 1;
          const sessionId = "vs-prop-1";

          const fakeClient: Pick<TeamHubClient, "api"> = {
            api: {
              GET: vi.fn(async (path: string) => {
                if (
                  path ===
                  "/v0/voice-sessions/{voiceSessionId}/transcript-events"
                ) {
                  await bootstrapGate;
                  return {
                    data: {
                      event_cursor: `${sessionId}:${nextSeq}`,
                      items: [],
                    },
                  };
                }
                nextSeq += 1;
                return {
                  data: {
                    has_more: false,
                    items: [],
                    next_cursor: `${sessionId}:${nextSeq}`,
                  },
                };
              }),
            } as unknown as TeamHubClient["api"],
          };

          const transport = createVoiceEventTransport({
            baseUrl: "https://teamhub.example.test",
            client: fakeClient,
            eventSourceFactory: () => {
              const source = createFakeEventSource();
              activeSources.push(source);
              return source;
            },
            random: () => 0,
          });

          const feed = transport.subscribe({
            onAccessLost: vi.fn(),
            onEvents: vi.fn(),
            onMode: vi.fn(),
            onTranscriptPage: vi.fn(),
            voiceSessionId: sessionId,
          });

          const callerController = new AbortController();
          let attachedAbortListeners = 0;
          const originalAdd = callerController.signal.addEventListener.bind(
            callerController.signal,
          );
          const originalRemove =
            callerController.signal.removeEventListener.bind(
              callerController.signal,
            );
          vi.spyOn(
            callerController.signal,
            "addEventListener",
          ).mockImplementation((type, listener, options) => {
            if (type === "abort") attachedAbortListeners += 1;
            return originalAdd(type, listener, options);
          });
          vi.spyOn(
            callerController.signal,
            "removeEventListener",
          ).mockImplementation((type, listener, options) => {
            if (type === "abort") attachedAbortListeners -= 1;
            return originalRemove(type, listener, options);
          });

          if (catchUpMode === "pre-aborted") {
            callerController.abort(new Error("pre-aborted"));
            await expect(feed.catchUp(callerController.signal)).rejects.toThrow(
              "pre-aborted",
            );
            expect(attachedAbortListeners).toBe(0);
            resolveBootstrap();
            await vi.advanceTimersByTimeAsync(0);
          } else if (catchUpMode === "abort-mid-flight") {
            const catchUpPromise = feed.catchUp(callerController.signal);
            callerController.abort(new Error("mid-flight-abort"));
            await expect(catchUpPromise).rejects.toThrow("mid-flight-abort");
            expect(attachedAbortListeners).toBe(0);
            resolveBootstrap();
            await vi.advanceTimersByTimeAsync(0);
          } else {
            const catchUpPromise = feed.catchUp(callerController.signal);
            resolveBootstrap();
            await catchUpPromise;
            expect(attachedAbortListeners).toBe(0);
          }

          // Drive generated SSE events before stop()
          for (const eventKind of sseSequence) {
            const current = activeSources.at(-1);
            if (!current || current.closed) break;
            if (eventKind === "ready") {
              current.emit("voice.ready");
            } else if (eventKind === "events") {
              nextSeq += 1;
              current.emit(
                "voice.events",
                JSON.stringify({
                  has_more: false,
                  items: [],
                  next_cursor: `${sessionId}:${nextSeq}`,
                }),
              );
            } else if (eventKind === "partial") {
              current.emit(
                "voice.partial",
                JSON.stringify({
                  event_cursor: `${sessionId}:${nextSeq}`,
                  items: [],
                }),
              );
            } else {
              current.emit("error");
            }
          }

          // Stop the feed and verify zero timers remain even if stale SSE events arrive.
          feed();
          expect(vi.getTimerCount()).toBe(0);

          for (let i = 0; i < postStopEmits; i += 1) {
            for (const source of activeSources) {
              source.emit("voice.ready");
              source.emit(
                "voice.events",
                JSON.stringify({
                  has_more: false,
                  items: [],
                  next_cursor: `${sessionId}:${nextSeq + i + 1}`,
                }),
              );
              source.emit("error");
            }
          }
          expect(vi.getTimerCount()).toBe(0);

          // catchUp after stop() must reject immediately without leaking listeners.
          const postStopController = new AbortController();
          await expect(
            feed.catchUp(postStopController.signal),
          ).rejects.toThrow();
          expect(vi.getTimerCount()).toBe(0);

          activeSources = [];
          vi.useRealTimers();
        },
      ),
      { numRuns: 30 },
    );
  });
});
