import type {
  ConsoleMessage,
  Frame,
  Page,
  Request,
  Response,
} from "@playwright/test";
import { describe, expect, it, vi } from "vitest";

import {
  navigateAndAwaitEnterprise,
  observeModelErrors,
  parseErrorCodeFromBody,
  runAndAwaitResponse,
  runWithModelErrorObservation,
} from "../../e2e/local-model-test-support";

type Handler = (...args: unknown[]) => void;

const SESSION_URL = "http://127.0.0.1:3008/v0/session";
const SECURITY_POLICY_URL =
  "http://127.0.0.1:3008/v0/tenants/tenant_acme/enterprise/security-policy";
const ENTERPRISE_STATUS_URL =
  "http://127.0.0.1:3008/v0/tenants/tenant_acme/enterprise/status";
const ROLLBACK_URL =
  "http://127.0.0.1:3008/v0/tenants/tenant_acme/local-computers/cmp_1/local-health/rollback";

interface FakePageHarness {
  activeListenerCount: () => number;
  emitConsole: (url: string, text: string, args?: unknown[]) => void;
  emitFrameNavigated: (url: string, frame?: Frame) => void;
  emitPageError: (message: string) => void;
  emitRequest: (req: Request) => void;
  emitRequestFailed: (req: Request) => void;
  emitRequestFinished: (req: Request) => void;
  emitResponse: (res: Response) => void;
  mainFrame: Frame;
  offCalls: Array<{ event: string; handler: Handler }>;
  onCalls: Array<{ event: string; handler: Handler }>;
  page: Page;
  routeSpy: ReturnType<typeof vi.fn>;
  unrouteAllCalls: unknown[];
  unrouteAllSpy: ReturnType<typeof vi.fn>;
}

function createFakePage(options?: {
  failOnEvent?: string;
  initialUrl?: string;
  onUnrouteAll?: (
    harness: FakePageHarness,
    arg: unknown,
  ) => Promise<void> | void;
}): FakePageHarness {
  const listeners = new Map<string, Set<Handler>>();
  const onCalls: Array<{ event: string; handler: Handler }> = [];
  const offCalls: Array<{ event: string; handler: Handler }> = [];
  const unrouteAllCalls: unknown[] = [];
  const routeSpy = vi.fn(async () => undefined);
  let currentUrl = options?.initialUrl ?? "http://127.0.0.1:3008/login";
  const mainFrame = {
    url: () => currentUrl,
  } as unknown as Frame;

  const emit = (event: string, ...args: unknown[]) => {
    for (const handler of [...(listeners.get(event) ?? [])]) {
      handler(...args);
    }
  };

  const holder: { harness?: FakePageHarness } = {};
  const unrouteAllSpy = vi.fn(async (arg?: unknown) => {
    unrouteAllCalls.push(arg);
    if (holder.harness) await options?.onUnrouteAll?.(holder.harness, arg);
  });

  const page = {
    mainFrame: () => mainFrame,
    on(event: string, handler: Handler) {
      if (options?.failOnEvent === event) {
        throw new Error(`page.on(${event}) failed`);
      }
      onCalls.push({ event, handler });
      let set = listeners.get(event);
      if (!set) {
        set = new Set();
        listeners.set(event, set);
      }
      set.add(handler);
      return page;
    },
    off(event: string, handler: Handler) {
      offCalls.push({ event, handler });
      listeners.get(event)?.delete(handler);
      return page;
    },
    route: routeSpy,
    unrouteAll: unrouteAllSpy,
    url: () => currentUrl,
  } as unknown as Page;

  const harness: FakePageHarness = {
    activeListenerCount: () => {
      let count = 0;
      for (const set of listeners.values()) count += set.size;
      return count;
    },
    emitConsole: (url, text, args = []) => {
      const msg = {
        args: () => args,
        location: () => ({ url }),
        text: () => text,
        type: () => "error",
      } as unknown as ConsoleMessage;
      emit("console", msg);
    },
    emitFrameNavigated: (url, frame = mainFrame) => {
      if (frame === mainFrame) currentUrl = url;
      emit("framenavigated", frame);
    },
    emitPageError: (message) => {
      emit("pageerror", new Error(message));
    },
    emitRequest: (req) => emit("request", req),
    emitRequestFailed: (req) => emit("requestfailed", req),
    emitRequestFinished: (req) => emit("requestfinished", req),
    emitResponse: (res) => emit("response", res),
    mainFrame,
    offCalls,
    onCalls,
    page,
    routeSpy,
    unrouteAllCalls,
    unrouteAllSpy,
  };
  holder.harness = harness;
  return harness;
}

function makeRequest(
  url: string,
  method = "GET",
  redirectedFrom: Request | null = null,
  options?: { frame?: Frame; isNavigationRequest?: boolean },
): Request {
  return {
    frame: () => options?.frame ?? null,
    isNavigationRequest: () => options?.isNavigationRequest ?? false,
    method: () => method,
    redirectedFrom: () => redirectedFrom,
    url: () => url,
  } as unknown as Request;
}

function makeResponse(
  req: Request,
  status: number,
  body: string | (() => Promise<string>),
  responseUrl = req.url(),
  headers: Record<string, string> = {},
): Response {
  return {
    headers: () => headers,
    request: () => req,
    status: () => status,
    text: typeof body === "function" ? body : async () => body,
    url: () => responseUrl,
  } as unknown as Response;
}

function jsonError(code: string) {
  return JSON.stringify({ error: { code } });
}

describe("parseErrorCodeFromBody", () => {
  it("extracts typed error codes and reports structured diagnostics", () => {
    expect(
      parseErrorCodeFromBody(jsonError("ENTERPRISE_MODE_DISABLED")),
    ).toEqual({ code: "ENTERPRISE_MODE_DISABLED" });
    expect(parseErrorCodeFromBody("   ")).toEqual({
      code: "empty_body",
      detail: "empty body",
    });
    expect(parseErrorCodeFromBody("not-json").code).toBe("invalid_json");
    expect(parseErrorCodeFromBody(JSON.stringify({ error: {} }))).toEqual({
      code: "missing_error_code",
      detail: '{"error":{}}',
    });
  });
});

describe("observeModelErrors (strictly passive observer)", () => {
  it("never calls page.route() and reconciles expected 401, 404, and 409 rejections", async () => {
    const h = createFakePage();
    const check = observeModelErrors(h.page, { drift: true });

    expect(h.routeSpy).not.toHaveBeenCalled();

    const sessionReq = makeRequest(SESSION_URL);
    h.emitRequest(sessionReq);
    h.emitResponse(makeResponse(sessionReq, 401, jsonError("UNAUTHENTICATED")));
    h.emitRequestFinished(sessionReq);
    h.emitConsole(
      SESSION_URL,
      "Failed to load resource: the server responded with a status of 401",
    );

    const policyReq = makeRequest(SECURITY_POLICY_URL);
    h.emitRequest(policyReq);
    h.emitResponse(
      makeResponse(policyReq, 404, jsonError("ENTERPRISE_MODE_DISABLED")),
    );
    h.emitRequestFinished(policyReq);
    h.emitConsole(
      SECURITY_POLICY_URL,
      "Failed to load resource: the server responded with a status of 404",
    );

    const statusReq = makeRequest(ENTERPRISE_STATUS_URL);
    h.emitRequest(statusReq);
    h.emitResponse(
      makeResponse(statusReq, 404, jsonError("ENTERPRISE_MODE_DISABLED")),
    );
    h.emitRequestFinished(statusReq);
    h.emitConsole(
      ENTERPRISE_STATUS_URL,
      "Failed to load resource: the server responded with a status of 404",
    );

    const rollbackReq = makeRequest(ROLLBACK_URL, "POST");
    h.emitRequest(rollbackReq);
    h.emitResponse(
      makeResponse(rollbackReq, 409, jsonError("MANUAL_DRIFT_DETECTED")),
    );
    h.emitRequestFinished(rollbackReq);
    h.emitConsole(
      ROLLBACK_URL,
      "Failed to load resource: the server responded with a status of 409",
    );

    await check();
    expect(h.activeListenerCount()).toBe(0);
    expect(h.offCalls).toHaveLength(h.onCalls.length);
  });

  it("fails loudly on missing drift rejection, wrong error code, unreadable body, or app console.error", async () => {
    const hDrift = createFakePage();
    const checkDrift = observeModelErrors(hDrift.page, { drift: true });
    await expect(checkDrift()).rejects.toThrow(
      /Expected a manual drift rollback rejection/,
    );
    expect(hDrift.activeListenerCount()).toBe(0);

    const hWrongCode = createFakePage();
    const checkWrongCode = observeModelErrors(hWrongCode.page);
    const policyReq = makeRequest(SECURITY_POLICY_URL);
    hWrongCode.emitResponse(
      makeResponse(policyReq, 404, jsonError("ROUTE_NOT_FOUND")),
    );
    await expect(checkWrongCode()).rejects.toThrow(/ROUTE_NOT_FOUND/);

    const hUnreadable = createFakePage();
    const checkUnreadable = observeModelErrors(hUnreadable.page);
    hUnreadable.emitResponse(
      makeResponse(policyReq, 404, async () => {
        throw new Error("No resource with given identifier found");
      }),
    );
    await expect(checkUnreadable()).rejects.toThrow(/unreadable/);

    const hAppErr = createFakePage();
    const checkAppErr = observeModelErrors(hAppErr.page);
    hAppErr.emitConsole("http://127.0.0.1:3008/app.js", "boom", ["detail"]);
    await expect(checkAppErr()).rejects.toThrow(/boom/);
  });

  it("rejects redirected /v0/session 401 without consuming the initial login allowance", async () => {
    const h = createFakePage();
    const check = observeModelErrors(h.page);

    const rootReq = makeRequest(SESSION_URL);
    const retryUrl = `${SESSION_URL}?retry=1`;
    const redirectedReq = makeRequest(retryUrl, "GET", rootReq);
    h.emitResponse(
      makeResponse(redirectedReq, 401, jsonError("UNAUTHENTICATED")),
    );
    h.emitConsole(
      retryUrl,
      "Failed to load resource: the server responded with a status of 401",
    );

    await expect(check()).rejects.toThrow(
      /HTTP_401:redirected:UNAUTHENTICATED/,
    );
    expect(h.activeListenerCount()).toBe(0);
  });

  it("retires the initial login allowance on redirected 200 so a later direct 401 fails loudly", async () => {
    const h = createFakePage();
    const check = observeModelErrors(h.page);

    const rootReq = makeRequest(SESSION_URL);
    const redirectedReq = makeRequest(`${SESSION_URL}?retry=1`, "GET", rootReq);
    h.emitResponse(makeResponse(redirectedReq, 200, JSON.stringify({ ok: 1 })));

    const laterReq = makeRequest(SESSION_URL);
    h.emitResponse(makeResponse(laterReq, 401, jsonError("UNAUTHENTICATED")));
    h.emitConsole(
      SESSION_URL,
      "Failed to load resource: the server responded with a status of 401",
    );

    await expect(check()).rejects.toThrow(/HTTP_401:UNAUTHENTICATED/);
  });

  it("retires login on a 200 response whose redirect chain originated at /v0/session", async () => {
    const h = createFakePage();
    const check = observeModelErrors(h.page);

    const rootReq = makeRequest(SESSION_URL);
    const childReq = makeRequest(
      "http://127.0.0.1:3008/v0/session-v2",
      "GET",
      rootReq,
    );
    h.emitResponse(makeResponse(childReq, 200, JSON.stringify({ ok: 1 })));

    const laterReq = makeRequest(SESSION_URL);
    h.emitResponse(makeResponse(laterReq, 401, jsonError("UNAUTHENTICATED")));

    await expect(check()).rejects.toThrow(/HTTP_401:UNAUTHENTICATED/);
  });

  it("never lets an earlier /v0/session 401 mask a later same-URL 500 or second 401", async () => {
    const h500 = createFakePage();
    const check500 = observeModelErrors(h500.page);
    const req1 = makeRequest(SESSION_URL);
    h500.emitResponse(makeResponse(req1, 401, jsonError("UNAUTHENTICATED")));
    // No console error emitted for req1; req2 is a same-URL 500 with a console error.
    const req2 = makeRequest(SESSION_URL);
    h500.emitResponse(makeResponse(req2, 500, jsonError("INTERNAL_ERROR")));
    h500.emitConsole(
      SESSION_URL,
      "Failed to load resource: the server responded with a status of 500",
    );
    await expect(check500()).rejects.toThrow(/HTTP_500:INTERNAL_ERROR/);

    const hSecond401 = createFakePage();
    const checkSecond401 = observeModelErrors(hSecond401.page);
    hSecond401.emitResponse(
      makeResponse(makeRequest(SESSION_URL), 401, jsonError("UNAUTHENTICATED")),
    );
    hSecond401.emitResponse(
      makeResponse(makeRequest(SESSION_URL), 401, jsonError("UNAUTHENTICATED")),
    );
    await expect(checkSecond401()).rejects.toThrow(/HTTP_401:UNAUTHENTICATED/);
  });

  it("fails promptly with body_timeout when response.text() stalls on an unexpected 500", async () => {
    vi.useFakeTimers();
    try {
      const h = createFakePage();
      const check = observeModelErrors(h.page, {
        bodyReadTimeoutMs: 40,
        settleTimeoutMs: 500,
      });
      let rejectLate!: (err: Error) => void;
      const stalledBody = new Promise<string>((_resolve, reject) => {
        rejectLate = reject;
      });
      const req = makeRequest("http://127.0.0.1:3008/v0/rooms/room_1");
      h.emitResponse(makeResponse(req, 500, () => stalledBody));

      let caught: unknown;
      const checkPromise = check().catch((error) => {
        caught = error;
      });
      await vi.advanceTimersByTimeAsync(39);
      expect(caught).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1);
      await checkPromise;
      expect(caught).toBeInstanceOf(Error);
      expect((caught as Error).message).toMatch(/HTTP_500:body_timeout/);

      // Late rejection after timeout must not cause an unhandled rejection.
      rejectLate(new Error("late body abort"));
      await vi.advanceTimersByTimeAsync(10);
    } finally {
      vi.useRealTimers();
    }
  });

  it("settleObservedRequests waits for both in-flight requests and slow body reads, and times out cleanly", async () => {
    const h = createFakePage();
    const check = observeModelErrors(h.page, { settleTimeoutMs: 500 });

    const req = makeRequest(SECURITY_POLICY_URL);
    let resolveBody!: (body: string) => void;
    const bodyPromise = new Promise<string>((resolve) => {
      resolveBody = resolve;
    });

    h.emitRequest(req);
    let settled = false;
    const settling = check.settleObservedRequests().then(() => {
      settled = true;
    });

    await new Promise((resolve) => setTimeout(resolve, 15));
    expect(settled).toBe(false);

    h.emitResponse(makeResponse(req, 404, () => bodyPromise));
    h.emitRequestFinished(req);
    await new Promise((resolve) => setTimeout(resolve, 15));
    // Request finished, but response body read is still pending.
    expect(settled).toBe(false);

    resolveBody(jsonError("ENTERPRISE_MODE_DISABLED"));
    await settling;
    expect(settled).toBe(true);
    await check();

    // Stuck in-flight request fails cleanly with URL context.
    const hStuck = createFakePage();
    const checkStuck = observeModelErrors(hStuck.page, { settleTimeoutMs: 30 });
    const stuckReq = makeRequest(SECURITY_POLICY_URL);
    hStuck.emitRequest(stuckReq);
    await expect(checkStuck.settleObservedRequests()).rejects.toThrow(
      /Timed out waiting 30ms for observed requests.*enterprise\/security-policy/,
    );
    checkStuck.dispose();
    expect(hStuck.activeListenerCount()).toBe(0);
  });
});

describe("runWithModelErrorObservation (production finalizer)", () => {
  const nextMacrotask = async () => {
    await Promise.resolve();
    await new Promise((resolve) => setTimeout(resolve, 0));
  };

  it("awaits page.unrouteAll({ behavior: 'wait' }) and catches async console.error, HTTP 500, and pageerror before detaching listeners", async () => {
    const hConsole = createFakePage({
      onUnrouteAll: async (h) => {
        await nextMacrotask();
        h.emitConsole(
          "http://127.0.0.1:3008/app.js",
          "unroute console bug",
          [1],
        );
      },
    });
    await expect(
      runWithModelErrorObservation(hConsole.page, {}, async () => undefined),
    ).rejects.toThrow(/unroute console bug/);
    expect(hConsole.unrouteAllCalls).toEqual([{ behavior: "wait" }]);
    expect(hConsole.activeListenerCount()).toBe(0);

    const h500 = createFakePage({
      onUnrouteAll: async (h) => {
        await nextMacrotask();
        const req = makeRequest("http://127.0.0.1:3008/v0/rooms/room_9");
        h.emitResponse(makeResponse(req, 500, jsonError("UNROUTE_500")));
      },
    });
    await expect(
      runWithModelErrorObservation(h500.page, {}, async () => undefined),
    ).rejects.toThrow(/HTTP_500:UNROUTE_500/);
    expect(h500.unrouteAllCalls).toEqual([{ behavior: "wait" }]);
    expect(h500.activeListenerCount()).toBe(0);

    const hPageError = createFakePage({
      onUnrouteAll: async (h) => {
        await nextMacrotask();
        h.emitPageError("unhandled exception during unrouteAll");
      },
    });
    await expect(
      runWithModelErrorObservation(hPageError.page, {}, async () => undefined),
    ).rejects.toThrow(/unhandled exception during unrouteAll/);
    expect(hPageError.unrouteAllCalls).toEqual([{ behavior: "wait" }]);
    expect(hPageError.activeListenerCount()).toBe(0);
  });

  it("drains observer diagnostics on failing run or unrouteAll without demanding drift", async () => {
    // 1. Failing run with drift:true + HTTP 500 preserves primary, attaches 500, and does not add a spurious drift error.
    const h500 = createFakePage();
    let err500: unknown;
    try {
      await runWithModelErrorObservation(
        h500.page,
        { drift: true },
        async () => {
          const req = makeRequest("http://127.0.0.1:3008/v0/rooms/room_500");
          h500.emitResponse(
            makeResponse(req, 500, jsonError("EARLY_SERVER_500")),
          );
          throw new Error("primary run failed");
        },
      );
    } catch (error) {
      err500 = error;
    }
    expect(err500).toBeInstanceOf(Error);
    const msg500 = (err500 as Error).message;
    expect(msg500).toMatch(/^primary run failed\n\[cleanup errors: /);
    expect(msg500).toContain("modelErrorObserver:");
    expect(msg500).toContain("HTTP_500:EARLY_SERVER_500");
    expect(msg500).not.toContain("manual drift");
    expect(h500.unrouteAllCalls).toEqual([{ behavior: "wait" }]);
    expect(h500.activeListenerCount()).toBe(0);

    // 2. Failing run with drift:true + console.error attaches console error without spurious drift error.
    const hConsole = createFakePage();
    let errConsole: unknown;
    try {
      await runWithModelErrorObservation(
        hConsole.page,
        { drift: true },
        async () => {
          hConsole.emitConsole(
            "http://127.0.0.1:3008/app.js",
            "secondary console failure",
            ["arg"],
          );
          throw new Error("primary run failed");
        },
      );
    } catch (error) {
      errConsole = error;
    }
    expect((errConsole as Error).message).toMatch(
      /^primary run failed\n\[cleanup errors: modelErrorObserver:[\s\S]*secondary console failure/,
    );
    expect((errConsole as Error).message).not.toContain("manual drift");

    // 3. Failing run with drift:true + pageerror attaches pageerror without spurious drift error.
    const hPageErr = createFakePage();
    let errPage: unknown;
    try {
      await runWithModelErrorObservation(
        hPageErr.page,
        { drift: true },
        async () => {
          hPageErr.emitPageError("secondary pageerror crash");
          throw new Error("primary run failed");
        },
      );
    } catch (error) {
      errPage = error;
    }
    expect((errPage as Error).message).toMatch(
      /^primary run failed\n\[cleanup errors: modelErrorObserver:[\s\S]*secondary pageerror crash/,
    );
    expect((errPage as Error).message).not.toContain("manual drift");

    // 4. Failing run with drift:true and NO observer errors keeps primary error clean (no spurious drift failure).
    const hClean = createFakePage();
    let errClean: unknown;
    try {
      await runWithModelErrorObservation(
        hClean.page,
        { drift: true },
        async () => {
          throw new Error("only primary failure");
        },
      );
    } catch (error) {
      errClean = error;
    }
    expect((errClean as Error).message).toBe("only primary failure");
    expect(hClean.activeListenerCount()).toBe(0);

    // 5. Failing unrouteAll still drains and attaches secondary pageerror without calling unrouteAll twice.
    const hUnrouteFail = createFakePage({
      onUnrouteAll: async (h) => {
        await nextMacrotask();
        h.emitPageError("pageerror during failing unrouteAll");
        throw new Error("unrouteAll threw");
      },
    });
    let errUnroute: unknown;
    try {
      await runWithModelErrorObservation(
        hUnrouteFail.page,
        { drift: true },
        async () => undefined,
      );
    } catch (error) {
      errUnroute = error;
    }
    expect(hUnrouteFail.unrouteAllCalls).toEqual([{ behavior: "wait" }]);
    expect((errUnroute as Error).message).toMatch(
      /^unrouteAll threw\n\[cleanup errors: modelErrorObserver:[\s\S]*pageerror during failing unrouteAll/,
    );
    expect((errUnroute as Error).message).not.toContain("manual drift");
    expect(hUnrouteFail.activeListenerCount()).toBe(0);
  });

  it("detaches listeners symmetrically on setup failure and early test failure", async () => {
    const hSetup = createFakePage({ failOnEvent: "response" });
    await expect(
      runWithModelErrorObservation(hSetup.page, {}, async () => undefined),
    ).rejects.toThrow(/page\.on\(response\) failed/);
    expect(hSetup.onCalls.length).toBeGreaterThan(0);
    expect(hSetup.offCalls).toHaveLength(hSetup.onCalls.length);
    expect(hSetup.activeListenerCount()).toBe(0);
    expect(hSetup.unrouteAllSpy).not.toHaveBeenCalled();

    const hEarly = createFakePage();
    await expect(
      runWithModelErrorObservation(hEarly.page, {}, async () => {
        throw new Error("early assertion failure");
      }),
    ).rejects.toThrow(/early assertion failure/);
    expect(hEarly.unrouteAllSpy).toHaveBeenCalledTimes(1);
    expect(hEarly.offCalls).toHaveLength(hEarly.onCalls.length);
    expect(hEarly.activeListenerCount()).toBe(0);
  });

  it("runs every cleanup independently and preserves both primary and cleanup failures", async () => {
    const order: string[] = [];
    const hBoth = createFakePage();
    await expect(
      runWithModelErrorObservation(hBoth.page, {}, async ({ addCleanup }) => {
        addCleanup("unsnooze:1", () => {
          order.push("unsnooze:1");
          throw new Error("unsnooze returned 500");
        });
        addCleanup("unsnooze:2", () => {
          order.push("unsnooze:2");
        });
        throw new Error("primary test failure");
      }),
    ).rejects.toThrow(
      /primary test failure[\s\S]*\[cleanup errors: unsnooze:1: unsnooze returned 500\]/,
    );
    expect(order).toEqual(["unsnooze:1", "unsnooze:2"]);
    expect(hBoth.activeListenerCount()).toBe(0);

    const orderDrain: string[] = [];
    const hDrain = createFakePage({
      onUnrouteAll: (h) => h.emitPageError("drain pageerror"),
    });
    await expect(
      runWithModelErrorObservation(hDrain.page, {}, async ({ addCleanup }) => {
        addCleanup("restoreAgentRuntime", () => {
          orderDrain.push("restore");
          throw new Error("restore PATCH 409");
        });
        addCleanup("secondCleanup", () => {
          orderDrain.push("second");
        });
      }),
    ).rejects.toThrow(
      /drain pageerror[\s\S]*\[cleanup errors: restoreAgentRuntime: restore PATCH 409\]/,
    );
    expect(orderDrain).toEqual(["restore", "second"]);

    const orderSuccess: string[] = [];
    const hCleanupOnly = createFakePage();
    await expect(
      runWithModelErrorObservation(
        hCleanupOnly.page,
        {},
        async ({ addCleanup }) => {
          addCleanup("restoreAgentRuntime", () => {
            orderSuccess.push("restore");
            throw new Error("restore PATCH 500");
          });
          addCleanup("secondCleanup", () => {
            orderSuccess.push("second");
          });
        },
      ),
    ).rejects.toThrow(/Cleanup failed: restoreAgentRuntime: restore PATCH 500/);
    expect(orderSuccess).toEqual(["restore", "second"]);
  });
});

describe("navigateAndAwaitEnterprise (post-commit enterprise wait)", () => {
  it("ignores pre-commit outgoing Airgap polls and hash-only changes, resolving only on post-commit enterprise responses", async () => {
    const startUrl = "http://127.0.0.1:3008/t/tenant_acme/rooms/room_1/chat";
    const targetUrl =
      "http://127.0.0.1:3008/t/tenant_acme/settings/models?computer=A&tab=local";
    const h = createFakePage({ initialUrl: startUrl });
    const settleObservedRequests = vi.fn(async () => undefined);

    let done = false;
    const navPromise = navigateAndAwaitEnterprise(
      h.page,
      "tenant_acme",
      targetUrl,
      { includeStatus: true, settleObservedRequests },
      async () => {
        // Outgoing Airgap poll and hash change on old doc BEFORE target commit.
        const stalePolicyReq = makeRequest(SECURITY_POLICY_URL);
        h.emitRequest(stalePolicyReq);
        h.emitResponse(
          makeResponse(
            stalePolicyReq,
            404,
            jsonError("ENTERPRISE_MODE_DISABLED"),
          ),
        );
        const staleStatusReq = makeRequest(ENTERPRISE_STATUS_URL);
        h.emitRequest(staleStatusReq);
        h.emitResponse(
          makeResponse(
            staleStatusReq,
            404,
            jsonError("ENTERPRISE_MODE_DISABLED"),
          ),
        );
        h.emitFrameNavigated(`${startUrl}#hash`);

        // Target nav starts, and another pre-commit poll arrives before framenavigated.
        const navReq = makeRequest(targetUrl, "GET", null, {
          frame: h.mainFrame,
          isNavigationRequest: true,
        });
        h.emitRequest(navReq);
        const midNavPolicyReq = makeRequest(SECURITY_POLICY_URL);
        h.emitRequest(midNavPolicyReq);
        h.emitResponse(
          makeResponse(
            midNavPolicyReq,
            404,
            jsonError("ENTERPRISE_MODE_DISABLED"),
          ),
        );
      },
    ).then(() => {
      done = true;
    });

    await new Promise((resolve) => setTimeout(resolve, 15));
    expect(done).toBe(false);

    // Commit main-frame navigation, then emit post-commit enterprise requests.
    h.emitFrameNavigated(targetUrl);
    const postStatusReq = makeRequest(ENTERPRISE_STATUS_URL);
    const postPolicyReq = makeRequest(SECURITY_POLICY_URL);
    h.emitRequest(postStatusReq);
    h.emitRequest(postPolicyReq);
    h.emitResponse(
      makeResponse(postStatusReq, 404, jsonError("ENTERPRISE_MODE_DISABLED")),
    );
    h.emitResponse(
      makeResponse(postPolicyReq, 404, jsonError("ENTERPRISE_MODE_DISABLED")),
    );

    await navPromise;
    expect(done).toBe(true);
    expect(settleObservedRequests).toHaveBeenCalledTimes(1);
    expect(h.activeListenerCount()).toBe(0);
  });

  it("commits on the final URL of a 302-redirected goto and resolves both enterprise waits", async () => {
    const startUrl = "http://127.0.0.1:3008/t/tenant_acme/rooms/room_1/chat";
    const initialTarget =
      "http://127.0.0.1:3008/t/tenant_acme/settings/models?computer=A&tab=local";
    const redirectedTarget =
      "http://127.0.0.1:3008/t/tenant_acme/settings/models?tab=local&computer=A";
    const h = createFakePage({ initialUrl: startUrl });

    let done = false;
    const navPromise = navigateAndAwaitEnterprise(
      h.page,
      "tenant_acme",
      initialTarget,
      {
        includeStatus: true,
        settleObservedRequests: async () => undefined,
      },
      async () => {
        const navReq1 = makeRequest(initialTarget, "GET", null, {
          frame: h.mainFrame,
          isNavigationRequest: true,
        });
        h.emitRequest(navReq1);
        const navReq2 = makeRequest(redirectedTarget, "GET", navReq1, {
          frame: h.mainFrame,
          isNavigationRequest: true,
        });
        h.emitRequest(navReq2);
        h.emitFrameNavigated(redirectedTarget);
      },
    ).then(() => {
      done = true;
    });

    await new Promise((resolve) => setTimeout(resolve, 15));
    expect(done).toBe(false);

    const postStatusReq = makeRequest(ENTERPRISE_STATUS_URL);
    const postPolicyReq = makeRequest(SECURITY_POLICY_URL);
    h.emitRequest(postStatusReq);
    h.emitRequest(postPolicyReq);
    h.emitResponse(
      makeResponse(postStatusReq, 404, jsonError("ENTERPRISE_MODE_DISABLED")),
    );
    h.emitResponse(
      makeResponse(postPolicyReq, 404, jsonError("ENTERPRISE_MODE_DISABLED")),
    );

    await navPromise;
    expect(done).toBe(true);
    expect(h.activeListenerCount()).toBe(0);
  });

  it("handles reload() with non-tautological failed-chain, stale-hash, and partial-response assertions", async () => {
    const currentUrl =
      "http://127.0.0.1:3008/t/tenant_acme/settings/models?computer=A&tab=local";
    const h = createFakePage({ initialUrl: currentUrl });

    let done = false;
    const navPromise = navigateAndAwaitEnterprise(
      h.page,
      "tenant_acme",
      currentUrl,
      {
        includeStatus: true,
        settleObservedRequests: async () => undefined,
        timeoutMs: 1_000,
      },
      async () => undefined,
    ).then(() => {
      done = true;
    });

    await new Promise((resolve) => setTimeout(resolve, 10));

    // 1. Failed reload clears navChain: framenavigated + BOTH stale status & policy must NOT resolve wait.
    const failedNav = makeRequest(currentUrl, "GET", null, {
      frame: h.mainFrame,
      isNavigationRequest: true,
    });
    h.emitRequest(failedNav);
    h.emitRequestFailed(failedNav);
    h.emitFrameNavigated(currentUrl);
    const staleStatus1 = makeRequest(ENTERPRISE_STATUS_URL);
    const stalePolicy1 = makeRequest(SECURITY_POLICY_URL);
    h.emitRequest(staleStatus1);
    h.emitRequest(stalePolicy1);
    h.emitResponse(
      makeResponse(staleStatus1, 404, jsonError("ENTERPRISE_MODE_DISABLED")),
    );
    h.emitResponse(
      makeResponse(stalePolicy1, 404, jsonError("ENTERPRISE_MODE_DISABLED")),
    );
    await new Promise((resolve) => setTimeout(resolve, 15));
    expect(done).toBe(false);

    // 2. Start active second reload; inject stale #hash + BOTH stale status & policy -> must stay pending.
    const reloadReq = makeRequest(currentUrl, "GET", null, {
      frame: h.mainFrame,
      isNavigationRequest: true,
    });
    h.emitRequest(reloadReq);
    h.emitFrameNavigated(`${currentUrl}#stale`);
    const staleStatus2 = makeRequest(ENTERPRISE_STATUS_URL);
    const stalePolicy2 = makeRequest(SECURITY_POLICY_URL);
    h.emitRequest(staleStatus2);
    h.emitRequest(stalePolicy2);
    h.emitResponse(
      makeResponse(staleStatus2, 404, jsonError("ENTERPRISE_MODE_DISABLED")),
    );
    h.emitResponse(
      makeResponse(stalePolicy2, 404, jsonError("ENTERPRISE_MODE_DISABLED")),
    );
    await new Promise((resolve) => setTimeout(resolve, 15));
    expect(done).toBe(false);

    // 3. Real reload commit + fresh status ALONE -> must stay pending until policy arrives.
    h.emitFrameNavigated(currentUrl);
    const postStatusReq = makeRequest(ENTERPRISE_STATUS_URL);
    h.emitRequest(postStatusReq);
    h.emitResponse(
      makeResponse(postStatusReq, 404, jsonError("ENTERPRISE_MODE_DISABLED")),
    );
    await new Promise((resolve) => setTimeout(resolve, 15));
    expect(done).toBe(false);

    // 4. Fresh policy arrives -> resolves cleanly and detaches all listeners.
    const postPolicyReq = makeRequest(SECURITY_POLICY_URL);
    h.emitRequest(postPolicyReq);
    h.emitResponse(
      makeResponse(postPolicyReq, 404, jsonError("ENTERPRISE_MODE_DISABLED")),
    );

    await navPromise;
    expect(done).toBe(true);
    expect(h.activeListenerCount()).toBe(0);
  });

  it("tracks redirect Location fragments (/A -> /B -> 302 /A#new) and resolves both enterprise waits", async () => {
    const startUrl =
      "http://127.0.0.1:3008/t/tenant_acme/settings/models?computer=A&tab=local";
    const intermediateUrl =
      "http://127.0.0.1:3008/t/tenant_acme/rooms/room_1/chat";
    const redirectedWithFragment = `${startUrl}#new`;
    const h = createFakePage({ initialUrl: startUrl });

    let done = false;
    const navPromise = navigateAndAwaitEnterprise(
      h.page,
      "tenant_acme",
      intermediateUrl,
      {
        includeStatus: true,
        settleObservedRequests: async () => undefined,
        timeoutMs: 1_000,
      },
      async () => undefined,
    ).then(() => {
      done = true;
    });

    await new Promise((resolve) => setTimeout(resolve, 10));

    const navReq1 = makeRequest(intermediateUrl, "GET", null, {
      frame: h.mainFrame,
      isNavigationRequest: true,
    });
    h.emitRequest(navReq1);
    h.emitResponse(
      makeResponse(navReq1, 302, "", intermediateUrl, {
        Location: "/t/tenant_acme/settings/models?computer=A&tab=local#new",
      }),
    );
    const navReq2 = makeRequest(startUrl, "GET", navReq1, {
      frame: h.mainFrame,
      isNavigationRequest: true,
    });
    h.emitRequest(navReq2);

    // Wrong fragment on start URL + BOTH enterprise responses must NOT commit or resolve.
    h.emitFrameNavigated(`${startUrl}#wrong`);
    const wrongStatus = makeRequest(ENTERPRISE_STATUS_URL);
    const wrongPolicy = makeRequest(SECURITY_POLICY_URL);
    h.emitRequest(wrongStatus);
    h.emitRequest(wrongPolicy);
    h.emitResponse(
      makeResponse(wrongStatus, 404, jsonError("ENTERPRISE_MODE_DISABLED")),
    );
    h.emitResponse(
      makeResponse(wrongPolicy, 404, jsonError("ENTERPRISE_MODE_DISABLED")),
    );
    await new Promise((resolve) => setTimeout(resolve, 15));
    expect(done).toBe(false);

    // Actual commit with the Location fragment #new -> post-commit responses resolve wait.
    h.emitFrameNavigated(redirectedWithFragment);
    const postStatusReq = makeRequest(ENTERPRISE_STATUS_URL);
    const postPolicyReq = makeRequest(SECURITY_POLICY_URL);
    h.emitRequest(postStatusReq);
    h.emitRequest(postPolicyReq);
    h.emitResponse(
      makeResponse(postStatusReq, 404, jsonError("ENTERPRISE_MODE_DISABLED")),
    );
    h.emitResponse(
      makeResponse(postPolicyReq, 404, jsonError("ENTERPRISE_MODE_DISABLED")),
    );

    await navPromise;
    expect(done).toBe(true);
    expect(h.activeListenerCount()).toBe(0);
  });

  it("clears expected fragment on literal empty # in redirect Location (/A -> /B#old -> 302 /A#)", async () => {
    const startUrl =
      "http://127.0.0.1:3008/t/tenant_acme/settings/models?computer=A&tab=local";
    const targetWithOldHash =
      "http://127.0.0.1:3008/t/tenant_acme/rooms/room_1/chat#old";
    const targetNoHash =
      "http://127.0.0.1:3008/t/tenant_acme/rooms/room_1/chat";
    const h = createFakePage({ initialUrl: startUrl });

    let done = false;
    const navPromise = navigateAndAwaitEnterprise(
      h.page,
      "tenant_acme",
      targetWithOldHash,
      {
        includeStatus: true,
        settleObservedRequests: async () => undefined,
        timeoutMs: 1_000,
      },
      async () => undefined,
    ).then(() => {
      done = true;
    });

    await new Promise((resolve) => setTimeout(resolve, 10));

    const navReq1 = makeRequest(targetNoHash, "GET", null, {
      frame: h.mainFrame,
      isNavigationRequest: true,
    });
    h.emitRequest(navReq1);
    h.emitResponse(
      makeResponse(navReq1, 302, "", targetNoHash, {
        Location: "/t/tenant_acme/settings/models?computer=A&tab=local#",
      }),
    );
    const navReq2 = makeRequest(startUrl, "GET", navReq1, {
      frame: h.mainFrame,
      isNavigationRequest: true,
    });
    h.emitRequest(navReq2);

    // #old was cleared by the literal `#`, so #old + both responses must NOT commit or resolve.
    h.emitFrameNavigated(`${startUrl}#old`);
    const staleStatus = makeRequest(ENTERPRISE_STATUS_URL);
    const stalePolicy = makeRequest(SECURITY_POLICY_URL);
    h.emitRequest(staleStatus);
    h.emitRequest(stalePolicy);
    h.emitResponse(
      makeResponse(staleStatus, 404, jsonError("ENTERPRISE_MODE_DISABLED")),
    );
    h.emitResponse(
      makeResponse(stalePolicy, 404, jsonError("ENTERPRISE_MODE_DISABLED")),
    );
    await new Promise((resolve) => setTimeout(resolve, 15));
    expect(done).toBe(false);

    // Committing on startUrl (empty fragment) accepts post-commit responses and resolves.
    h.emitFrameNavigated(startUrl);
    const postStatus = makeRequest(ENTERPRISE_STATUS_URL);
    const postPolicy = makeRequest(SECURITY_POLICY_URL);
    h.emitRequest(postStatus);
    h.emitRequest(postPolicy);
    h.emitResponse(
      makeResponse(postStatus, 404, jsonError("ENTERPRISE_MODE_DISABLED")),
    );
    h.emitResponse(
      makeResponse(postPolicy, 404, jsonError("ENTERPRISE_MODE_DISABLED")),
    );

    await navPromise;
    expect(done).toBe(true);
    expect(h.activeListenerCount()).toBe(0);
  });

  it("detaches all listeners immediately when navigate() rejects or post-commit wait times out", async () => {
    const hReject = createFakePage({
      initialUrl: "http://127.0.0.1:3008/t/tenant_acme/rooms/room_1/chat",
    });
    await expect(
      navigateAndAwaitEnterprise(
        hReject.page,
        "tenant_acme",
        "http://127.0.0.1:3008/t/tenant_acme/settings/models?computer=A&tab=local",
        {
          includeStatus: true,
          settleObservedRequests: async () => undefined,
          timeoutMs: 1_000,
        },
        async () => {
          throw new Error("navigation aborted");
        },
      ),
    ).rejects.toThrow(/navigation aborted/);
    expect(hReject.activeListenerCount()).toBe(0);
    expect(hReject.offCalls).toHaveLength(hReject.onCalls.length);

    const targetUrl =
      "http://127.0.0.1:3008/t/tenant_acme/settings/models?computer=A&tab=local";
    const hTimeout = createFakePage({
      initialUrl: "http://127.0.0.1:3008/t/tenant_acme/rooms/room_1/chat",
    });
    await expect(
      navigateAndAwaitEnterprise(
        hTimeout.page,
        "tenant_acme",
        targetUrl,
        {
          includeStatus: true,
          settleObservedRequests: async () => undefined,
          timeoutMs: 30,
        },
        async () => {
          const navReq = makeRequest(targetUrl, "GET", null, {
            frame: hTimeout.mainFrame,
            isNavigationRequest: true,
          });
          hTimeout.emitRequest(navReq);
          hTimeout.emitFrameNavigated(targetUrl);
        },
      ),
    ).rejects.toThrow(
      /Timed out after 30ms waiting for post-commit enterprise responses/,
    );
    expect(hTimeout.activeListenerCount()).toBe(0);
    expect(hTimeout.offCalls).toHaveLength(hTimeout.onCalls.length);
  });

  it("waits for staggered 1st and 2nd security-policy GETs on local chat room navigation (requirePolicy: true)", async () => {
    const startUrl = "http://127.0.0.1:3008/t/tenant_acme/rooms";
    const roomUrl = "http://127.0.0.1:3008/t/tenant_acme/rooms/room_1/chat";
    const h = createFakePage({ initialUrl: startUrl });

    let done = false;
    const navPromise = navigateAndAwaitEnterprise(
      h.page,
      "tenant_acme",
      roomUrl,
      {
        requirePolicy: true,
        settleObservedRequests: async () => undefined,
        timeoutMs: 1_000,
      },
      async () => undefined,
    ).then(() => {
      done = true;
    });

    await new Promise((resolve) => setTimeout(resolve, 10));

    const navReq = makeRequest(roomUrl, "GET", null, {
      frame: h.mainFrame,
      isNavigationRequest: true,
    });
    h.emitRequest(navReq);
    h.emitFrameNavigated(roomUrl);

    // 1st security-policy (AirgapProvider) arrives -> must stay pending for 2nd (ComposerPrivacyShield).
    const airgapReq = makeRequest(SECURITY_POLICY_URL);
    h.emitRequest(airgapReq);
    h.emitResponse(
      makeResponse(airgapReq, 404, jsonError("ENTERPRISE_MODE_DISABLED")),
    );
    await new Promise((resolve) => setTimeout(resolve, 15));
    expect(done).toBe(false);

    // Staggered 2nd security-policy (ComposerPrivacyShield) arrives on a later tick -> resolves cleanly.
    const composerReq = makeRequest(SECURITY_POLICY_URL);
    h.emitRequest(composerReq);
    h.emitResponse(
      makeResponse(composerReq, 404, jsonError("ENTERPRISE_MODE_DISABLED")),
    );

    await navPromise;
    expect(done).toBe(true);
    expect(h.activeListenerCount()).toBe(0);
    expect(h.offCalls).toHaveLength(h.onCalls.length);
  });

  it("does not return early when two Airgap polls arrive before waitForReady (composer mount) and drains the composer's 3rd GET", async () => {
    const startUrl = "http://127.0.0.1:3008/t/tenant_acme/rooms";
    const roomUrl = "http://127.0.0.1:3008/t/tenant_acme/rooms/room_1/chat";
    const h = createFakePage({ initialUrl: startUrl });
    const check = observeModelErrors(h.page, { settleTimeoutMs: 1_000 });
    const listenerBaseline = h.activeListenerCount();

    let markComposerReady!: () => void;
    const composerReady = new Promise<void>((resolve) => {
      markComposerReady = resolve;
    });

    let done = false;
    const navPromise = navigateAndAwaitEnterprise(
      h.page,
      "tenant_acme",
      roomUrl,
      {
        requirePolicy: true,
        settleObservedRequests: check.settleObservedRequests,
        timeoutMs: 1_000,
        waitForReady: () => composerReady,
      },
      async () => undefined,
    ).then(() => {
      done = true;
    });

    await new Promise((resolve) => setTimeout(resolve, 10));

    const navReq = makeRequest(roomUrl, "GET", null, {
      frame: h.mainFrame,
      isNavigationRequest: true,
    });
    h.emitRequest(navReq);
    h.emitFrameNavigated(roomUrl);

    // Two Airgap polls arrive BEFORE composer mounts -> count=2 is satisfied,
    // but waitForReady keeps navigateAndAwaitEnterprise pending.
    for (let i = 0; i < 2; i++) {
      const airgapReq = makeRequest(SECURITY_POLICY_URL);
      h.emitRequest(airgapReq);
      h.emitResponse(
        makeResponse(airgapReq, 404, jsonError("ENTERPRISE_MODE_DISABLED")),
      );
      h.emitRequestFinished(airgapReq);
    }
    await new Promise((resolve) => setTimeout(resolve, 15));
    expect(done).toBe(false);

    // Composer finally mounts: dispatches its 3rd security-policy GET (still in-flight)
    // and attaches [data-composer-privacy-shield-trigger].
    const composerReq = makeRequest(SECURITY_POLICY_URL);
    let resolveComposerBody!: (body: string) => void;
    const composerBody = new Promise<string>((resolve) => {
      resolveComposerBody = resolve;
    });
    h.emitRequest(composerReq);
    markComposerReady();

    // Still pending because composer's 3rd GET has not finished + read body yet.
    await new Promise((resolve) => setTimeout(resolve, 15));
    expect(done).toBe(false);

    h.emitResponse(makeResponse(composerReq, 404, () => composerBody));
    h.emitRequestFinished(composerReq);
    await new Promise((resolve) => setTimeout(resolve, 15));
    expect(done).toBe(false);

    resolveComposerBody(jsonError("ENTERPRISE_MODE_DISABLED"));
    await navPromise;
    expect(done).toBe(true);
    // All navigateAndAwaitEnterprise listeners removed (only observeModelErrors remains).
    expect(h.activeListenerCount()).toBe(listenerBaseline);
    await check();
    expect(h.activeListenerCount()).toBe(0);
  });
});

describe("runAndAwaitResponse (cancellable response wait)", () => {
  it("resolves on matching response during or after action, waits for staggered count=2, times out cleanly, and detaches on action error", async () => {
    // 1. Resolves when response arrives during action.
    const hDuring = createFakePage();
    const duringReq = makeRequest(SECURITY_POLICY_URL);
    const duringRes = makeResponse(
      duringReq,
      404,
      jsonError("ENTERPRISE_MODE_DISABLED"),
    );
    const matchedDuring = await runAndAwaitResponse(
      hDuring.page,
      (res) =>
        res.request().method() === "GET" &&
        new URL(res.url()).pathname ===
          "/v0/tenants/tenant_acme/enterprise/security-policy",
      async () => {
        hDuring.emitResponse(duringRes);
      },
      { description: "security-policy", timeoutMs: 200 },
    );
    expect(matchedDuring).toEqual([duringRes]);
    expect(hDuring.activeListenerCount()).toBe(0);
    expect(hDuring.offCalls).toHaveLength(hDuring.onCalls.length);

    // 2. Staggered 1st + 2nd security-policy responses with count=2 stay pending until 2nd arrives.
    const hStaggered = createFakePage();
    const res1 = makeResponse(
      makeRequest(SECURITY_POLICY_URL),
      404,
      jsonError("ENTERPRISE_MODE_DISABLED"),
    );
    const res2 = makeResponse(
      makeRequest(SECURITY_POLICY_URL),
      404,
      jsonError("ENTERPRISE_MODE_DISABLED"),
    );
    let staggeredDone = false;
    const staggeredPromise = runAndAwaitResponse(
      hStaggered.page,
      (res) =>
        res.request().method() === "GET" &&
        new URL(res.url()).pathname ===
          "/v0/tenants/tenant_acme/enterprise/security-policy",
      async () => {
        hStaggered.emitResponse(res1);
      },
      { count: 2, description: "security-policy", timeoutMs: 500 },
    ).then((responses) => {
      staggeredDone = true;
      return responses;
    });
    await new Promise((resolve) => setTimeout(resolve, 15));
    expect(staggeredDone).toBe(false);

    hStaggered.emitResponse(res2);
    expect(await staggeredPromise).toEqual([res1, res2]);
    expect(staggeredDone).toBe(true);
    expect(hStaggered.activeListenerCount()).toBe(0);
    expect(hStaggered.offCalls).toHaveLength(hStaggered.onCalls.length);

    // 3. Times out cleanly with description + progress count and detaches listener.
    const hTimeout = createFakePage();
    await expect(
      runAndAwaitResponse(
        hTimeout.page,
        () => false,
        async () => undefined,
        { description: "local-models", timeoutMs: 25 },
      ),
    ).rejects.toThrow(/Timed out after 25ms waiting for local-models \(0\/1\)/);
    expect(hTimeout.activeListenerCount()).toBe(0);
    expect(hTimeout.offCalls).toHaveLength(hTimeout.onCalls.length);

    // 4. Detaches listener immediately when action throws.
    const hThrow = createFakePage();
    await expect(
      runAndAwaitResponse(
        hThrow.page,
        () => true,
        async () => {
          throw new Error("click failed");
        },
        { description: "local-models", timeoutMs: 500 },
      ),
    ).rejects.toThrow(/click failed/);
    expect(hThrow.activeListenerCount()).toBe(0);
    expect(hThrow.offCalls).toHaveLength(hThrow.onCalls.length);

    // 5. Does not return early when two Airgap polls arrive before waitForReady and drains composer's 3rd GET.
    const hAirgap = createFakePage();
    const obs = observeModelErrors(hAirgap.page, { settleTimeoutMs: 1_000 });
    const baseListeners = hAirgap.activeListenerCount();
    let resolveReady!: () => void;
    const readyGate = new Promise<void>((resolve) => {
      resolveReady = resolve;
    });
    let airgapDone = false;
    const airgapPromise = runAndAwaitResponse(
      hAirgap.page,
      (res) =>
        res.request().method() === "GET" &&
        new URL(res.url()).pathname ===
          "/v0/tenants/tenant_acme/enterprise/security-policy",
      async () => {
        for (let i = 0; i < 2; i++) {
          const r = makeRequest(SECURITY_POLICY_URL);
          hAirgap.emitRequest(r);
          hAirgap.emitResponse(
            makeResponse(r, 404, jsonError("ENTERPRISE_MODE_DISABLED")),
          );
          hAirgap.emitRequestFinished(r);
        }
      },
      {
        count: 2,
        description: "security-policy",
        settleObservedRequests: obs.settleObservedRequests,
        timeoutMs: 1_000,
        waitForReady: () => readyGate,
      },
    ).then(() => {
      airgapDone = true;
    });

    await new Promise((resolve) => setTimeout(resolve, 15));
    expect(airgapDone).toBe(false);

    const composerReq = makeRequest(SECURITY_POLICY_URL);
    hAirgap.emitRequest(composerReq);
    resolveReady();
    await new Promise((resolve) => setTimeout(resolve, 15));
    expect(airgapDone).toBe(false);

    hAirgap.emitResponse(
      makeResponse(composerReq, 404, jsonError("ENTERPRISE_MODE_DISABLED")),
    );
    hAirgap.emitRequestFinished(composerReq);
    await airgapPromise;
    expect(airgapDone).toBe(true);
    expect(hAirgap.activeListenerCount()).toBe(baseListeners);
    await obs();
    expect(hAirgap.activeListenerCount()).toBe(0);
  });
});
