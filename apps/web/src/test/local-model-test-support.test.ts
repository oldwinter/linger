import type {
  APIResponse,
  ConsoleMessage,
  Frame,
  Page,
  Request,
  Response,
  Route,
} from "@playwright/test";
import { describe, expect, it, vi } from "vitest";

import {
  isRouteLifecycleTerminationError,
  observeModelErrors,
  parseErrorCodeFromBody,
  runWithModelErrorObservation,
} from "../../e2e/local-model-test-support";

type RoutePredicate = (url: URL) => boolean;
type RouteHandler = (route: Route) => Promise<void> | void;

interface FakeFrameControl {
  detach: () => void;
  frame: Frame;
  setUrl: (nextUrl: string) => void;
}

interface FakePageOptions {
  failRouteOnCall?: number;
  routeError?: Error;
  unrouteAllHandler?: (helpers: {
    emitPageError: (error: Error) => void;
  }) => Promise<void> | void;
  unrouteError?: Error;
}

interface FakePageHarness {
  createFrame: (parent?: Frame | null, initialUrl?: string) => FakeFrameControl;
  dispatchRoute: (options: {
    abortError?: Error;
    beforeFetch?: () => Promise<void> | void;
    beforeFulfill?: () => Promise<void> | void;
    bodyText: string;
    deliverOnFulfill?: boolean;
    fallbackError?: Error;
    fetchError?: Error;
    frame?: Frame;
    fulfillError?: Error;
    method?: string;
    redirectTarget?: { bodyText: string; status: number; url: string };
    redirectedFrom?: Request | null;
    responseUrl?: string;
    status: number;
    textError?: Error;
    url: string;
  }) => Promise<{
    aborted: boolean;
    fellBack: boolean;
    fetchOptions: Parameters<Route["fetch"]>[0] | undefined;
    fulfilled: boolean;
    request: Request;
    settlementCount: number;
  }>;
  emitClose: () => void;
  emitConsoleError: (url: string, text: string, args?: unknown[]) => void;
  emitFrameDetached: (frame: Frame) => void;
  emitFrameNavigated: (frame?: Frame, nextUrl?: string) => void;
  emitNavigationRequest: (
    url: string,
    frame?: Frame,
  ) => {
    commit: (status?: number) => void;
    fail: () => void;
    finish: () => void;
    request: Request;
    respond: (status?: number) => void;
  };
  emitPageError: (error: Error) => void;
  emitRequest: (options: {
    frame?: Frame;
    isNavigationRequest?: boolean;
    method?: string;
    redirectedFrom?: Request | null;
    url: string;
  }) => Request;
  emitRequestFailed: (request: Request) => void;
  emitResponse: (options: {
    bodyText?: string;
    headers?: Record<string, string>;
    method?: string;
    neverResolveText?: boolean;
    redirectedFrom?: Request | null;
    request?: Request;
    requestUrl?: string;
    status: number;
    textError?: Error;
    url: string;
  }) => void;
  emitSpaPushState: (nextUrl: string, frame?: Frame) => void;
  getListenerStats: () => {
    activeCount: number;
    offCount: number;
    onCount: number;
    routeCount: number;
    unrouteCalls: number;
  };
  mainFrame: Frame;
  page: Page;
  setClosed: (closed: boolean) => void;
}

function createFakePage(options: FakePageOptions = {}): FakePageHarness {
  const listenersByEvent = new Map<string, Set<(...args: unknown[]) => void>>();
  const frameControls = new WeakMap<Frame, FakeFrameControl>();
  const routes: Array<{ handler: RouteHandler; predicate: RoutePredicate }> =
    [];
  let closed = false;
  let onCount = 0;
  let offCount = 0;
  let routeCallCount = 0;
  let unrouteCalls = 0;

  const getEventSet = (event: string) => {
    let set = listenersByEvent.get(event);
    if (!set) {
      set = new Set();
      listenersByEvent.set(event, set);
    }
    return set;
  };

  const emit = (event: string, ...args: unknown[]) => {
    const set = listenersByEvent.get(event);
    if (!set) return;
    for (const listener of [...set]) listener(...args);
  };

  const createFrame = (
    parent: Frame | null = null,
    initialUrl = "http://127.0.0.1:3008/start",
  ): FakeFrameControl => {
    let detached = false;
    let currentUrl = initialUrl;
    const frame = {
      isDetached: () => detached,
      parentFrame: () => parent,
      url: () => currentUrl,
    } as unknown as Frame;
    const control: FakeFrameControl = {
      detach: () => {
        detached = true;
      },
      frame,
      setUrl: (nextUrl: string) => {
        currentUrl = nextUrl;
      },
    };
    frameControls.set(frame, control);
    return control;
  };

  const mainFrameControl = createFrame(null);
  const mainFrame = mainFrameControl.frame;

  const page = {
    isClosed: vi.fn(() => closed),
    mainFrame: vi.fn(() => mainFrame),
    on: vi.fn((event: string, listener: (...args: unknown[]) => void) => {
      onCount += 1;
      getEventSet(event).add(listener);
      return page;
    }),
    off: vi.fn((event: string, listener: (...args: unknown[]) => void) => {
      offCount += 1;
      listenersByEvent.get(event)?.delete(listener);
      return page;
    }),
    route: vi.fn(async (predicate: RoutePredicate, handler: RouteHandler) => {
      routeCallCount += 1;
      if (
        options.routeError &&
        (options.failRouteOnCall === undefined ||
          routeCallCount === options.failRouteOnCall)
      ) {
        throw options.routeError;
      }
      routes.push({ handler, predicate });
    }),
    unroute: vi.fn(
      async (predicate: RoutePredicate, handler?: RouteHandler) => {
        unrouteCalls += 1;
        if (options.unrouteError) {
          throw options.unrouteError;
        }
        for (let i = routes.length - 1; i >= 0; i -= 1) {
          const entry = routes[i]!;
          if (
            entry.predicate === predicate &&
            (!handler || entry.handler === handler)
          ) {
            routes.splice(i, 1);
          }
        }
      },
    ),
    unrouteAll: vi.fn(async () => {
      if (options.unrouteAllHandler) {
        await options.unrouteAllHandler({ emitPageError });
      }
      routes.length = 0;
    }),
  } as unknown as Page;

  const createRequest = ({
    frame = mainFrame,
    isNavigationRequest = false,
    method = "GET",
    redirectedFrom = null,
    url,
  }: {
    frame?: Frame;
    isNavigationRequest?: boolean;
    method?: string;
    redirectedFrom?: Request | null;
    url: string;
  }): Request =>
    ({
      frame: () => frame,
      isNavigationRequest: () => isNavigationRequest,
      method: () => method,
      redirectedFrom: () => redirectedFrom,
      url: () => url,
    }) as unknown as Request;

  const emitClose = () => {
    closed = true;
    emit("close", page);
  };

  const emitConsoleError = (
    url: string,
    text: string,
    args: unknown[] = [],
  ) => {
    const message = {
      args: () => args,
      location: () => ({ columnNumber: 0, lineNumber: 0, url }),
      text: () => text,
      type: () => "error",
    } as unknown as ConsoleMessage;
    emit("console", message);
  };

  const emitFrameDetached = (frame: Frame) => {
    frameControls.get(frame)?.detach();
    emit("framedetached", frame);
  };

  const emitFrameNavigated = (frame: Frame = mainFrame, nextUrl?: string) => {
    if (nextUrl) frameControls.get(frame)?.setUrl(nextUrl);
    emit("framenavigated", frame);
  };

  const emitSpaPushState = (nextUrl: string, frame: Frame = mainFrame) => {
    emitFrameNavigated(frame, nextUrl);
  };

  const emitRequest = (reqOptions: {
    frame?: Frame;
    isNavigationRequest?: boolean;
    method?: string;
    redirectedFrom?: Request | null;
    url: string;
  }) => {
    const request = createRequest(reqOptions);
    emit("request", request);
    return request;
  };

  const emitRequestFailed = (request: Request) => {
    emit("requestfailed", request);
  };

  const emitResponse = ({
    bodyText = "",
    headers = {},
    method = "GET",
    neverResolveText = false,
    redirectedFrom = null,
    request,
    requestUrl,
    status,
    textError,
    url,
  }: {
    bodyText?: string;
    headers?: Record<string, string>;
    method?: string;
    neverResolveText?: boolean;
    redirectedFrom?: Request | null;
    request?: Request;
    requestUrl?: string;
    status: number;
    textError?: Error;
    url: string;
  }) => {
    const req =
      request ??
      createRequest({
        method,
        redirectedFrom,
        url: requestUrl ?? url,
      });
    const res = {
      headers: () => headers,
      ok: () => status >= 200 && status < 300,
      request: () => req,
      status: () => status,
      text: async () => {
        if (neverResolveText) {
          return new Promise<string>(() => undefined);
        }
        if (textError) throw textError;
        return bodyText;
      },
      url: () => url,
    } as unknown as Response;
    emit("response", res);
  };

  const emitNavigationRequest = (url: string, frame: Frame = mainFrame) => {
    const request = emitRequest({
      frame,
      isNavigationRequest: true,
      url,
    });
    const respond = (status = 200) => {
      emitResponse({ bodyText: "<html></html>", request, status, url });
    };
    const finish = () => {
      emit("requestfinished", request);
    };
    const fail = () => {
      emit("requestfailed", request);
    };
    const commit = (status = 200) => {
      respond(status);
      emitFrameNavigated(frame, url);
      finish();
    };
    return { commit, fail, finish, request, respond };
  };

  const emitPageError = (error: Error) => {
    emit("pageerror", error);
  };

  const dispatchRoute = async ({
    abortError,
    beforeFetch,
    beforeFulfill,
    bodyText,
    deliverOnFulfill = true,
    fallbackError,
    fetchError,
    frame = mainFrame,
    fulfillError,
    method = "GET",
    redirectTarget,
    redirectedFrom = null,
    responseUrl,
    status,
    textError,
    url,
  }: {
    abortError?: Error;
    beforeFetch?: () => Promise<void> | void;
    beforeFulfill?: () => Promise<void> | void;
    bodyText: string;
    deliverOnFulfill?: boolean;
    fallbackError?: Error;
    fetchError?: Error;
    frame?: Frame;
    fulfillError?: Error;
    method?: string;
    redirectTarget?: { bodyText: string; status: number; url: string };
    redirectedFrom?: Request | null;
    responseUrl?: string;
    status: number;
    textError?: Error;
    url: string;
  }) => {
    const request = createRequest({
      frame,
      method,
      redirectedFrom,
      url,
    });
    let aborted = false;
    let fellBack = false;
    let fulfilled = false;
    let settlementCount = 0;
    let fetchOptions: Parameters<Route["fetch"]>[0] | undefined;
    let activeStatus = status;
    let activeBodyText = bodyText;
    let activeResponseUrl = responseUrl ?? url;

    const buildApiResponse = (
      nextStatus: number,
      nextBodyText: string,
      nextUrl: string,
    ): APIResponse =>
      ({
        ok: () => nextStatus >= 200 && nextStatus < 300,
        status: () => nextStatus,
        text: async () => {
          if (textError) throw textError;
          return nextBodyText;
        },
        url: () => nextUrl,
      }) as unknown as APIResponse;

    const route = {
      abort: async () => {
        settlementCount += 1;
        if (abortError) throw abortError;
        aborted = true;
      },
      fallback: async () => {
        settlementCount += 1;
        if (fallbackError) throw fallbackError;
        fellBack = true;
      },
      fetch: async (fetchOpts?: Parameters<Route["fetch"]>[0]) => {
        fetchOptions = fetchOpts;
        if (beforeFetch) await beforeFetch();
        if (fetchError) throw fetchError;
        if (redirectTarget && fetchOpts?.maxRedirects !== 0) {
          activeStatus = redirectTarget.status;
          activeBodyText = redirectTarget.bodyText;
          activeResponseUrl = redirectTarget.url;
        }
        return buildApiResponse(
          activeStatus,
          activeBodyText,
          activeResponseUrl,
        );
      },
      fulfill: async () => {
        settlementCount += 1;
        if (beforeFulfill) await beforeFulfill();
        if (fulfillError) throw fulfillError;
        fulfilled = true;
        if (deliverOnFulfill) {
          emitResponse({
            bodyText: activeBodyText,
            method,
            request,
            status: activeStatus,
            url: activeResponseUrl,
          });
        }
      },
      request: () => request,
    } as unknown as Route;

    const parsedUrl = new URL(url);
    for (let i = routes.length - 1; i >= 0; i -= 1) {
      const entry = routes[i]!;
      if (entry.predicate(parsedUrl)) {
        await entry.handler(route);
        break;
      }
    }
    return {
      aborted,
      fellBack,
      fetchOptions,
      fulfilled,
      request,
      settlementCount,
    };
  };

  const getListenerStats = () => {
    let activeCount = 0;
    for (const set of listenersByEvent.values()) {
      activeCount += set.size;
    }
    return {
      activeCount,
      offCount,
      onCount,
      routeCount: routes.length,
      unrouteCalls,
    };
  };

  return {
    createFrame,
    dispatchRoute,
    emitClose,
    emitConsoleError,
    emitFrameDetached,
    emitFrameNavigated,
    emitNavigationRequest,
    emitPageError,
    emitRequest,
    emitRequestFailed,
    emitResponse,
    emitSpaPushState,
    getListenerStats,
    mainFrame,
    page,
    setClosed: (next: boolean) => {
      closed = next;
    },
  };
}

const POLICY_URL =
  "http://127.0.0.1:3008/v0/tenants/tenant_acme/enterprise/security-policy";
const STATUS_URL =
  "http://127.0.0.1:3008/v0/tenants/tenant_acme/enterprise/status";
const SESSION_URL = "http://127.0.0.1:3008/v0/session";
const SESSION_RETRY_URL = "http://127.0.0.1:3008/v0/session?retry=1";
const UNRELATED_AUTH_URL = "http://127.0.0.1:3008/auth/external-login";
const ROLLBACK_URL =
  "http://127.0.0.1:3008/v0/tenants/tenant_acme/local-computers/cmp_1/local-health/rollback";

describe("parseErrorCodeFromBody", () => {
  it("extracts typed TeamHub error codes and diagnoses malformed payloads", () => {
    expect(
      parseErrorCodeFromBody(
        JSON.stringify({
          error: { code: "ENTERPRISE_MODE_DISABLED", message: "disabled" },
        }),
      ),
    ).toEqual({ code: "ENTERPRISE_MODE_DISABLED" });
    expect(parseErrorCodeFromBody("")).toMatchObject({ code: "empty_body" });
    expect(parseErrorCodeFromBody("<html>404</html>")).toMatchObject({
      code: "invalid_json",
    });
    expect(parseErrorCodeFromBody(JSON.stringify({ ok: false }))).toMatchObject(
      { code: "missing_error_code" },
    );
  });
});

describe("observeModelErrors", () => {
  it("verifies buffered enterprise 404 body even when Chromium evicts CDP response body during corroborated document navigation", async () => {
    const harness = createFakePage();
    const checkConsole = await observeModelErrors(harness.page);

    const { fulfilled, request } = await harness.dispatchRoute({
      beforeFulfill: () => {
        const nav = harness.emitNavigationRequest(
          "http://127.0.0.1:3008/t/acme/settings/models",
        );
        nav.commit();
      },
      bodyText: JSON.stringify({
        error: { code: "ENTERPRISE_MODE_DISABLED" },
      }),
      fulfillError: new Error("Navigation interrupted: net::ERR_ABORTED"),
      status: 404,
      url: POLICY_URL,
    });
    expect(fulfilled).toBe(false);

    harness.emitResponse({
      request,
      status: 404,
      textError: new Error(
        "Protocol error (Network.getResponseBody): No resource with given identifier found",
      ),
      url: POLICY_URL,
    });
    harness.emitConsoleError(
      POLICY_URL,
      "Failed to load resource: the server responded with a status of 404 (Not Found)",
    );

    await expect(checkConsole()).resolves.toBeUndefined();
    expect(harness.getListenerStats().activeCount).toBe(0);
  });

  it("reconciles initial /v0/session 401 and synthetic rollback 409 when drift is expected", async () => {
    const harness = createFakePage();
    const checkConsole = await observeModelErrors(harness.page, {
      drift: true,
    });

    await harness.dispatchRoute({
      bodyText: JSON.stringify({ error: { code: "UNAUTHENTICATED" } }),
      status: 401,
      url: SESSION_URL,
    });
    harness.emitConsoleError(
      SESSION_URL,
      "Failed to load resource: the server responded with a status of 401 (Unauthorized)",
    );

    const secondSession = await harness.dispatchRoute({
      bodyText: JSON.stringify({ id: "sess_1" }),
      status: 200,
      url: SESSION_URL,
    });
    expect(secondSession.fellBack).toBe(true);
    harness.emitResponse({
      bodyText: JSON.stringify({ id: "sess_1" }),
      request: secondSession.request,
      status: 200,
      url: SESSION_URL,
    });

    harness.emitResponse({
      bodyText: JSON.stringify({ error: { code: "MANUAL_DRIFT_DETECTED" } }),
      method: "POST",
      status: 409,
      url: ROLLBACK_URL,
    });
    harness.emitConsoleError(
      ROLLBACK_URL,
      "Failed to load resource: the server responded with a status of 409 (Conflict)",
    );

    await expect(checkConsole()).resolves.toBeUndefined();
    expect(harness.getListenerStats().activeCount).toBe(0);
  });

  it("drains delayed fallback responses arriving after route.fallback resolves and catches second 401 and 500", async () => {
    for (const scenario of [
      {
        code: "UNAUTHENTICATED",
        expectedMatch: /HTTP_401:UNAUTHENTICATED/,
        status: 401,
      },
      {
        code: "INTERNAL_ERROR",
        expectedMatch: /HTTP_500:INTERNAL_ERROR/,
        status: 500,
      },
    ]) {
      const harness = createFakePage();
      const checkConsole = await observeModelErrors(harness.page, {
        fallbackDrainTimeoutMs: 500,
      });

      await harness.dispatchRoute({
        bodyText: JSON.stringify({ error: { code: "UNAUTHENTICATED" } }),
        status: 401,
        url: SESSION_URL,
      });
      harness.emitConsoleError(
        SESSION_URL,
        "Failed to load resource: the server responded with a status of 401 (Unauthorized)",
      );

      // Second /v0/session falls back; route.fallback() resolves immediately
      // while the browser response arrives asynchronously after checkConsole starts.
      const fallbackSession = await harness.dispatchRoute({
        bodyText: JSON.stringify({ error: { code: scenario.code } }),
        status: scenario.status,
        url: SESSION_URL,
      });
      expect(fallbackSession.fellBack).toBe(true);

      const checkPromise = checkConsole();
      setTimeout(() => {
        harness.emitResponse({
          bodyText: JSON.stringify({ error: { code: scenario.code } }),
          request: fallbackSession.request,
          status: scenario.status,
          url: SESSION_URL,
        });
        harness.emitConsoleError(
          SESSION_URL,
          `Failed to load resource: the server responded with a status of ${scenario.status}`,
        );
      }, 15);

      await expect(checkPromise).rejects.toThrow(scenario.expectedMatch);
      expect(harness.getListenerStats().activeCount).toBe(0);
    }
  });

  it("fails with fallback_drain_timeout when a fallback request never settles and settles cleanly on requestfailed", async () => {
    const timeoutHarness = createFakePage();
    const checkTimeout = await observeModelErrors(timeoutHarness.page, {
      fallbackDrainTimeoutMs: 30,
    });

    const unsettled = await timeoutHarness.dispatchRoute({
      bodyText: "",
      method: "POST",
      status: 200,
      url: SESSION_URL,
    });
    expect(unsettled.fellBack).toBe(true);
    await expect(checkTimeout()).rejects.toThrow(/fallback_drain_timeout/);
    expect(timeoutHarness.getListenerStats().activeCount).toBe(0);

    const failedHarness = createFakePage();
    const checkFailed = await observeModelErrors(failedHarness.page, {
      fallbackDrainTimeoutMs: 500,
    });
    const abortedFallback = await failedHarness.dispatchRoute({
      bodyText: "",
      method: "POST",
      status: 0,
      url: SESSION_URL,
    });
    expect(abortedFallback.fellBack).toBe(true);
    const checkPromise = checkFailed();
    setTimeout(() => {
      failedHarness.emitRequestFailed(abortedFallback.request);
    }, 10);
    await expect(checkPromise).resolves.toBeUndefined();
    expect(failedHarness.getListenerStats().activeCount).toBe(0);
  });

  it("does not allow a buffered initial /v0/session 401 lost before browser delivery to mask a later same-URL HTTP 500", async () => {
    const harness = createFakePage();
    const checkConsole = await observeModelErrors(harness.page);

    const initialSession = await harness.dispatchRoute({
      beforeFulfill: () => {
        const nav = harness.emitNavigationRequest(
          "http://127.0.0.1:3008/login-next",
        );
        nav.commit();
      },
      bodyText: JSON.stringify({ error: { code: "UNAUTHENTICATED" } }),
      fulfillError: new Error("Navigation interrupted: net::ERR_ABORTED"),
      status: 401,
      url: SESSION_URL,
    });
    expect(initialSession.fulfilled).toBe(false);

    const fallbackSession = await harness.dispatchRoute({
      bodyText: JSON.stringify({ error: { code: "INTERNAL_ERROR" } }),
      status: 500,
      url: SESSION_URL,
    });
    expect(fallbackSession.fellBack).toBe(true);
    harness.emitResponse({
      bodyText: JSON.stringify({ error: { code: "INTERNAL_ERROR" } }),
      request: fallbackSession.request,
      status: 500,
      url: SESSION_URL,
    });
    harness.emitConsoleError(
      SESSION_URL,
      "Failed to load resource: the server responded with a status of 500 (Internal Server Error)",
    );

    await expect(checkConsole()).rejects.toThrow(/HTTP_500:INTERNAL_ERROR/);
  });

  it("never credits a console-error allowance when a buffered /v0/session 401 was not delivered to the browser", async () => {
    const harness = createFakePage();
    const checkConsole = await observeModelErrors(harness.page);

    const initialSession = await harness.dispatchRoute({
      bodyText: JSON.stringify({ error: { code: "UNAUTHENTICATED" } }),
      deliverOnFulfill: false,
      status: 401,
      url: SESSION_URL,
    });
    expect(initialSession.fulfilled).toBe(true);

    harness.emitConsoleError(
      SESSION_URL,
      "Failed to load resource: the server responded with a status of 500 (Internal Server Error)",
    );

    await expect(checkConsole()).rejects.toThrow(/status of 500/);
  });

  it("independently fails unexpected fallback statuses on /v0/session even after a delivered initial 401", async () => {
    const harness = createFakePage();
    const checkConsole = await observeModelErrors(harness.page);

    await harness.dispatchRoute({
      bodyText: JSON.stringify({ error: { code: "UNAUTHENTICATED" } }),
      status: 401,
      url: SESSION_URL,
    });

    const fallbackSession = await harness.dispatchRoute({
      bodyText: JSON.stringify({ error: { code: "INTERNAL_ERROR" } }),
      status: 500,
      url: SESSION_URL,
    });
    expect(fallbackSession.fellBack).toBe(true);
    harness.emitResponse({
      bodyText: JSON.stringify({ error: { code: "INTERNAL_ERROR" } }),
      request: fallbackSession.request,
      status: 500,
      url: SESSION_URL,
    });
    harness.emitConsoleError(
      SESSION_URL,
      "Failed to load resource: the server responded with a status of 500 (Internal Server Error)",
    );

    await expect(checkConsole()).rejects.toThrow(/HTTP_500:INTERNAL_ERROR/);
  });

  it("strictly fails when enterprise 404 carries an unexpected error code", async () => {
    const harness = createFakePage();
    const checkConsole = await observeModelErrors(harness.page);

    await harness.dispatchRoute({
      bodyText: JSON.stringify({ error: { code: "INTERNAL_ERROR" } }),
      status: 404,
      url: POLICY_URL,
    });
    harness.emitConsoleError(
      POLICY_URL,
      "Failed to load resource: the server responded with a status of 404 (Not Found)",
    );

    await expect(checkConsole()).rejects.toThrow(/INTERNAL_ERROR/);
  });

  it("strictly fails when enterprise 404 returns non-JSON or empty body", async () => {
    const harness = createFakePage();
    const checkConsole = await observeModelErrors(harness.page);

    await harness.dispatchRoute({
      bodyText: "<html>not found</html>",
      status: 404,
      url: POLICY_URL,
    });

    await expect(checkConsole()).rejects.toThrow(/invalid_json/);
  });

  it("strictly fails when enterprise endpoint returns HTTP 500 even without a browser console error", async () => {
    const harness = createFakePage();
    const checkConsole = await observeModelErrors(harness.page);

    await harness.dispatchRoute({
      bodyText: JSON.stringify({ error: { code: "INTERNAL_ERROR" } }),
      status: 500,
      url: POLICY_URL,
    });

    await expect(checkConsole()).rejects.toThrow(/HTTP_500:INTERNAL_ERROR/);
  });

  it("strictly fails on genuine application console.error or unmatched HTTP rejections", async () => {
    const harness = createFakePage();
    const checkConsole = await observeModelErrors(harness.page);

    harness.emitConsoleError(POLICY_URL, "Uncaught TypeError: boom", [
      "TypeError",
    ]);

    await expect(checkConsole()).rejects.toThrow(/Uncaught TypeError: boom/);
  });

  it("strictly fails when drift rollback rejection never occurred", async () => {
    const harness = createFakePage();
    const checkConsole = await observeModelErrors(harness.page, {
      drift: true,
    });

    await expect(checkConsole()).rejects.toThrow(
      /Expected a manual drift rollback rejection/,
    );
  });

  it("records open-page route.fulfill protocol failures on 200 and 404 responses instead of swallowing them", async () => {
    for (const status of [200, 404]) {
      const harness = createFakePage();
      const checkConsole = await observeModelErrors(harness.page);

      const result = await harness.dispatchRoute({
        bodyText:
          status === 200
            ? JSON.stringify({ enabled: true })
            : JSON.stringify({ error: { code: "ENTERPRISE_MODE_DISABLED" } }),
        fulfillError: new Error(
          "Protocol error (Fetch.fulfillRequest): Unsafe header",
        ),
        status,
        url: POLICY_URL,
      });
      expect(result.fulfilled).toBe(false);
      expect(result.settlementCount).toBe(1);

      await expect(checkConsole()).rejects.toThrow(/fulfill_failed/);
    }
  });

  it("records route.abort failures as abort_failed instead of swallowing them", async () => {
    const harness = createFakePage();
    const checkConsole = await observeModelErrors(harness.page);

    const result = await harness.dispatchRoute({
      abortError: new Error("Protocol error (Fetch.failRequest): bad state"),
      beforeFetch: () => {
        const nav = harness.emitNavigationRequest("http://127.0.0.1:3008/next");
        nav.commit();
      },
      bodyText: "",
      fetchError: new Error("Navigation interrupted: net::ERR_ABORTED"),
      status: 0,
      url: POLICY_URL,
    });
    expect(result.aborted).toBe(false);
    expect(result.settlementCount).toBe(1);

    await expect(checkConsole()).rejects.toThrow(/abort_failed/);
  });

  it("never treats double handling or bare request abort without corroborated navigation/closure as benign", async () => {
    for (const message of [
      "Route is already handled!",
      "net::ERR_ABORTED",
      "The request was aborted",
      "Navigation interrupted: net::ERR_ABORTED",
    ]) {
      const fetchHarness = createFakePage();
      const checkFetch = await observeModelErrors(fetchHarness.page);
      const fetchResult = await fetchHarness.dispatchRoute({
        bodyText: "",
        fetchError: new Error(message),
        status: 0,
        url: POLICY_URL,
      });
      expect(fetchResult.aborted).toBe(true);
      expect(fetchResult.settlementCount).toBe(1);
      await expect(checkFetch()).rejects.toThrow(/fetch_failed/);

      const fulfillHarness = createFakePage();
      const checkFulfill = await observeModelErrors(fulfillHarness.page);
      const fulfillResult = await fulfillHarness.dispatchRoute({
        bodyText: JSON.stringify({ id: "sess_1" }),
        fulfillError: new Error(message),
        status: 200,
        url: SESSION_URL,
      });
      expect(fulfillResult.fulfilled).toBe(false);
      expect(fulfillResult.settlementCount).toBe(1);
      await expect(checkFulfill()).rejects.toThrow(/fulfill_failed/);

      const fallbackHarness = createFakePage();
      const checkFallback = await observeModelErrors(fallbackHarness.page);
      const fallbackResult = await fallbackHarness.dispatchRoute({
        bodyText: "",
        fallbackError: new Error(message),
        method: "POST",
        status: 200,
        url: SESSION_URL,
      });
      expect(fallbackResult.fellBack).toBe(false);
      expect(fallbackResult.settlementCount).toBe(1);
      await expect(checkFallback()).rejects.toThrow(/fallback_failed/);
    }

    const closedHarness = createFakePage();
    const checkClosed = await observeModelErrors(closedHarness.page);
    closedHarness.emitClose();
    await closedHarness.dispatchRoute({
      bodyText: JSON.stringify({ ok: true }),
      fulfillError: new Error("Route is already handled!"),
      status: 200,
      url: POLICY_URL,
    });
    await expect(checkClosed()).rejects.toThrow(/fulfill_failed/);
  });

  it("does not allow failed document navigation or SPA pushState to corroborate a later bare net::ERR_ABORTED", async () => {
    // 1. A failed navigation request during route.fetch must NOT corroborate a bare abort.
    const failedNavHarness = createFakePage();
    const checkFailedNav = await observeModelErrors(failedNavHarness.page);

    await failedNavHarness.dispatchRoute({
      beforeFetch: () => {
        const nav = failedNavHarness.emitNavigationRequest(
          "http://127.0.0.1:3008/unreachable",
        );
        nav.fail();
      },
      bodyText: "",
      fetchError: new Error("net::ERR_ABORTED"),
      status: 0,
      url: POLICY_URL,
    });
    await expect(checkFailedNav()).rejects.toThrow(/fetch_failed/);

    // 2. A same-document SPA pushState (framenavigated with no navigation request)
    // must NOT corroborate a bare abort on the open document.
    const spaHarness = createFakePage();
    const checkSpa = await observeModelErrors(spaHarness.page);

    await spaHarness.dispatchRoute({
      beforeFetch: () => {
        spaHarness.emitSpaPushState("http://127.0.0.1:3008/t/acme/rooms/1");
      },
      bodyText: "",
      fetchError: new Error("net::ERR_ABORTED"),
      status: 0,
      url: POLICY_URL,
    });
    await expect(checkSpa()).rejects.toThrow(/fetch_failed/);

    const spaFulfillHarness = createFakePage();
    const checkSpaFulfill = await observeModelErrors(spaFulfillHarness.page);

    await spaFulfillHarness.dispatchRoute({
      beforeFulfill: () => {
        spaFulfillHarness.emitSpaPushState(
          "http://127.0.0.1:3008/t/acme/settings/models",
        );
      },
      bodyText: JSON.stringify({ enabled: false }),
      fulfillError: new Error("Navigation interrupted: net::ERR_ABORTED"),
      status: 200,
      url: POLICY_URL,
    });
    await expect(checkSpaFulfill()).rejects.toThrow(/fulfill_failed/);
  });

  it("keeps fallback chain waiter alive across a 302 Location redirect when child request and 401/500 arrive on separate event turns", async () => {
    for (const scenario of [
      {
        code: "UNAUTHENTICATED",
        expectedMatch: /HTTP_401:redirected:UNAUTHENTICATED/,
        status: 401,
      },
      {
        code: "INTERNAL_ERROR",
        expectedMatch: /HTTP_500:redirected:INTERNAL_ERROR/,
        status: 500,
      },
    ]) {
      const harness = createFakePage();
      const checkConsole = await observeModelErrors(harness.page, {
        fallbackDrainTimeoutMs: 500,
      });

      await harness.dispatchRoute({
        bodyText: JSON.stringify({ error: { code: "UNAUTHENTICATED" } }),
        status: 401,
        url: SESSION_URL,
      });
      harness.emitConsoleError(
        SESSION_URL,
        "Failed to load resource: the server responded with a status of 401 (Unauthorized)",
      );

      const fallbackSession = await harness.dispatchRoute({
        bodyText: "",
        status: 302,
        url: SESSION_URL,
      });
      expect(fallbackSession.fellBack).toBe(true);

      const checkPromise = checkConsole();

      // Turn 1: parent fallback receives 302 with Location header.
      setTimeout(() => {
        harness.emitResponse({
          headers: { Location: SESSION_RETRY_URL },
          request: fallbackSession.request,
          status: 302,
          url: SESSION_URL,
        });

        // Turn 2: Playwright emits the child redirect request on a later turn.
        setTimeout(() => {
          const childReq = harness.emitRequest({
            redirectedFrom: fallbackSession.request,
            url: SESSION_RETRY_URL,
          });

          // Turn 3: child receives terminal 401 or 500 response.
          setTimeout(() => {
            harness.emitResponse({
              bodyText: JSON.stringify({ error: { code: scenario.code } }),
              request: childReq,
              status: scenario.status,
              url: SESSION_RETRY_URL,
            });
            harness.emitConsoleError(
              SESSION_RETRY_URL,
              `Failed to load resource: the server responded with a status of ${scenario.status}`,
            );
          }, 5);
        }, 5);
      }, 5);

      await expect(checkPromise).rejects.toThrow(scenario.expectedMatch);
      expect(harness.getListenerStats().activeCount).toBe(0);
    }

    // If a fallback 302 Location never produces a child request, bounded drain fails cleanly.
    const orphanHarness = createFakePage();
    const checkOrphan = await observeModelErrors(orphanHarness.page, {
      fallbackDrainTimeoutMs: 30,
    });
    const orphanFallback = await orphanHarness.dispatchRoute({
      bodyText: "",
      method: "POST",
      status: 302,
      url: SESSION_URL,
    });
    orphanHarness.emitResponse({
      headers: { location: SESSION_RETRY_URL },
      request: orphanFallback.request,
      status: 302,
      url: SESSION_URL,
    });
    await expect(checkOrphan()).rejects.toThrow(/fallback_drain_timeout/);
  });

  it("fails promptly with body_timeout on an unexpected 500 whose response.text stalls forever", async () => {
    const harness = createFakePage();
    const checkConsole = await observeModelErrors(harness.page, {
      bodyReadTimeoutMs: 30,
      fallbackDrainTimeoutMs: 500,
    });

    await harness.dispatchRoute({
      bodyText: JSON.stringify({ error: { code: "UNAUTHENTICATED" } }),
      status: 401,
      url: SESSION_URL,
    });
    harness.emitConsoleError(
      SESSION_URL,
      "Failed to load resource: the server responded with a status of 401 (Unauthorized)",
    );

    const stalledFallback = await harness.dispatchRoute({
      bodyText: "",
      status: 500,
      url: SESSION_URL,
    });
    expect(stalledFallback.fellBack).toBe(true);
    harness.emitResponse({
      neverResolveText: true,
      request: stalledFallback.request,
      status: 500,
      url: SESSION_URL,
    });

    const startMs = Date.now();
    await expect(checkConsole()).rejects.toThrow(/HTTP_500:body_timeout/);
    expect(Date.now() - startMs).toBeLessThan(1_000);
    expect(harness.getListenerStats().activeCount).toBe(0);
  });

  it("retires initial /v0/session login allowance when a redirected /v0/session?retry=1 returns 200 so a later direct 401 fails", async () => {
    // 1. Redirected 200 passes through page.route
    const routeHarness = createFakePage();
    const checkRoute = await observeModelErrors(routeHarness.page);

    const firstRoute = await routeHarness.dispatchRoute({
      bodyText: "",
      status: 302,
      url: SESSION_URL,
    });
    await routeHarness.dispatchRoute({
      bodyText: JSON.stringify({ id: "sess_1" }),
      redirectedFrom: firstRoute.request,
      status: 200,
      url: SESSION_RETRY_URL,
    });

    // Subsequent direct /v0/session 401 must fall back and fail loudly.
    const laterDirect = await routeHarness.dispatchRoute({
      bodyText: JSON.stringify({ error: { code: "UNAUTHENTICATED" } }),
      status: 401,
      url: SESSION_URL,
    });
    expect(laterDirect.fellBack).toBe(true);
    routeHarness.emitResponse({
      bodyText: JSON.stringify({ error: { code: "UNAUTHENTICATED" } }),
      request: laterDirect.request,
      status: 401,
      url: SESSION_URL,
    });
    routeHarness.emitConsoleError(
      SESSION_URL,
      "Failed to load resource: the server responded with a status of 401 (Unauthorized)",
    );
    await expect(checkRoute()).rejects.toThrow(/HTTP_401:UNAUTHENTICATED/);

    // 2. Redirected 200 arrives directly on page.on("response")
    const responseHarness = createFakePage();
    const checkResponse = await observeModelErrors(responseHarness.page);

    const firstResp = await responseHarness.dispatchRoute({
      bodyText: "",
      status: 302,
      url: SESSION_URL,
    });
    responseHarness.emitResponse({
      bodyText: JSON.stringify({ id: "sess_1" }),
      redirectedFrom: firstResp.request,
      status: 200,
      url: SESSION_RETRY_URL,
    });

    const laterRespDirect = await responseHarness.dispatchRoute({
      bodyText: JSON.stringify({ error: { code: "UNAUTHENTICATED" } }),
      status: 401,
      url: SESSION_URL,
    });
    expect(laterRespDirect.fellBack).toBe(true);
    responseHarness.emitResponse({
      bodyText: JSON.stringify({ error: { code: "UNAUTHENTICATED" } }),
      request: laterRespDirect.request,
      status: 401,
      url: SESSION_URL,
    });
    responseHarness.emitConsoleError(
      SESSION_URL,
      "Failed to load resource: the server responded with a status of 401 (Unauthorized)",
    );
    await expect(checkResponse()).rejects.toThrow(/HTTP_401:UNAUTHENTICATED/);
  });

  it("does not advance document navigation on pending reload + hash change when reload fails, and ignores late responses for settled navigations", async () => {
    const harness = createFakePage();
    const checkConsole = await observeModelErrors(harness.page);

    const baseUrl = "http://127.0.0.1:3008/start";
    const reload = harness.emitNavigationRequest(baseUrl);

    // Same-document hash change while reload is pending must NOT advance epoch.
    harness.emitSpaPushState(`${baseUrl}#details`);

    // An abort emitted while the reload is still pending must wait for outcome
    // and fail once the reload fails without committing.
    const inFlightAbort = await harness.dispatchRoute({
      bodyText: "",
      fetchError: new Error("net::ERR_ABORTED"),
      status: 0,
      url: POLICY_URL,
    });
    expect(inFlightAbort.aborted).toBe(true);

    reload.fail();

    // A late response for the already-failed reload must not re-add it to committing navs.
    reload.respond(200);
    harness.emitSpaPushState(baseUrl);

    await expect(checkConsole()).rejects.toThrow(/fetch_failed/);

    // Subsequent open-page bare abort after failed reload + hash change must also fail.
    const postReloadHarness = createFakePage();
    const checkPostReload = await observeModelErrors(postReloadHarness.page);
    const failedReload = postReloadHarness.emitNavigationRequest(baseUrl);
    postReloadHarness.emitSpaPushState(`${baseUrl}#section`);
    failedReload.fail();
    failedReload.respond(200);
    postReloadHarness.emitSpaPushState(baseUrl);

    await postReloadHarness.dispatchRoute({
      bodyText: "",
      fetchError: new Error("net::ERR_ABORTED"),
      status: 0,
      url: STATUS_URL,
    });
    await expect(checkPostReload()).rejects.toThrow(/fetch_failed/);
  });

  it("ignores Playwright lifecycle errors during route.fetch only when corroborated by closure or committed document navigation", async () => {
    for (const message of [
      "Target page, context or browser has been closed",
      "Request context disposed",
    ]) {
      const harness = createFakePage();
      const checkConsole = await observeModelErrors(harness.page);

      const result = await harness.dispatchRoute({
        beforeFetch: () => harness.emitClose(),
        bodyText: "",
        fetchError: new Error(message),
        status: 0,
        url: POLICY_URL,
      });
      expect(result.aborted).toBe(true);
      await expect(checkConsole()).resolves.toBeUndefined();
    }

    // 1. Committed document navigation corroborates the in-flight abort with 0 failures.
    const committedNavHarness = createFakePage();
    const checkCommittedNav = await observeModelErrors(
      committedNavHarness.page,
    );
    const navResult = await committedNavHarness.dispatchRoute({
      beforeFetch: () => {
        const nav = committedNavHarness.emitNavigationRequest(
          "http://127.0.0.1:3008/next",
        );
        nav.commit();
      },
      bodyText: "",
      fetchError: new Error("Navigation interrupted: net::ERR_ABORTED"),
      status: 0,
      url: POLICY_URL,
    });
    expect(navResult.aborted).toBe(true);
    await expect(checkCommittedNav()).resolves.toBeUndefined();

    // 2. A subsequent request started AFTER that navigation completed must still
    // fail loudly on an uncorroborated bare net::ERR_ABORTED.
    const postNavHarness = createFakePage();
    const checkPostNav = await observeModelErrors(postNavHarness.page);
    const committedNav = postNavHarness.emitNavigationRequest(
      "http://127.0.0.1:3008/next",
    );
    committedNav.commit();

    const postNavResult = await postNavHarness.dispatchRoute({
      bodyText: "",
      fetchError: new Error("net::ERR_ABORTED"),
      status: 0,
      url: STATUS_URL,
    });
    expect(postNavResult.aborted).toBe(true);
    await expect(checkPostNav()).rejects.toThrow(
      /enterprise\/status.*net::ERR_ABORTED|fetch_failed/,
    );
  });

  it("strictly fails with fetch_failed on real transport errors even when page.isClosed() is true", async () => {
    for (const message of [
      "connect ECONNREFUSED 127.0.0.1:8080",
      "ETIMEDOUT",
      "socket hang up",
    ]) {
      const harness = createFakePage();
      const checkConsole = await observeModelErrors(harness.page);

      harness.emitClose();
      const result = await harness.dispatchRoute({
        bodyText: "",
        fetchError: new Error(message),
        status: 0,
        url: POLICY_URL,
      });
      expect(result.aborted).toBe(true);
      await expect(checkConsole()).rejects.toThrow(/fetch_failed/);
    }
  });

  it("ignores corroborated lifecycle closure errors on route.fallback and expected-404 response.text without unhandled rejections", async () => {
    const harness = createFakePage();
    const checkConsole = await observeModelErrors(harness.page);

    harness.emitClose();
    await harness.dispatchRoute({
      bodyText: "",
      fallbackError: new Error(
        "Target page, context or browser has been closed",
      ),
      method: "PUT",
      status: 200,
      url: POLICY_URL,
    });

    const textAborted = await harness.dispatchRoute({
      bodyText: "",
      status: 404,
      textError: new Error("Request context disposed"),
      url: POLICY_URL,
    });
    expect(textAborted.aborted).toBe(true);
    await expect(checkConsole()).resolves.toBeUndefined();
  });

  it("strictly fails with fetch_failed when route.fetch hits a real transport error on an open page", async () => {
    for (const message of [
      "connect ECONNREFUSED 127.0.0.1:8080",
      "socket hang up",
      "read ECONNRESET",
    ]) {
      const harness = createFakePage();
      const checkConsole = await observeModelErrors(harness.page);

      const result = await harness.dispatchRoute({
        bodyText: "",
        fetchError: new Error(message),
        status: 0,
        url: POLICY_URL,
      });
      expect(result.aborted).toBe(true);
      await expect(checkConsole()).rejects.toThrow(/fetch_failed/);
    }
  });

  it("strictly fails on HTTP 500 even if response.text hits a corroborated lifecycle closure error after headers arrive", async () => {
    const harness = createFakePage();
    const checkConsole = await observeModelErrors(harness.page);

    harness.emitClose();
    await harness.dispatchRoute({
      bodyText: "",
      status: 500,
      textError: new Error("Request context disposed"),
      url: POLICY_URL,
    });

    await expect(checkConsole()).rejects.toThrow(/HTTP_500:unreadable/);
  });

  it("passes maxRedirects: 0 on route.fetch so a redirect to an unrelated 401 is not accepted as /v0/session", async () => {
    const harness = createFakePage();
    const checkConsole = await observeModelErrors(harness.page);

    const redirected = await harness.dispatchRoute({
      bodyText: "",
      redirectTarget: {
        bodyText: JSON.stringify({ error: { code: "UNAUTHENTICATED" } }),
        status: 401,
        url: UNRELATED_AUTH_URL,
      },
      status: 302,
      url: SESSION_URL,
    });
    expect(redirected.fetchOptions).toEqual({ maxRedirects: 0 });
    expect(redirected.fulfilled).toBe(true);

    harness.emitResponse({
      bodyText: JSON.stringify({ error: { code: "UNAUTHENTICATED" } }),
      redirectedFrom: redirected.request,
      status: 401,
      url: UNRELATED_AUTH_URL,
    });
    harness.emitConsoleError(
      UNRELATED_AUTH_URL,
      "Failed to load resource: the server responded with a status of 401 (Unauthorized)",
    );

    await expect(checkConsole()).rejects.toThrow(
      /HTTP_401:redirected:UNAUTHENTICATED/,
    );
  });

  it("rejects a redirected 302 -> /v0/session?retry=1 typed 401 via redirectedFrom on both route and response paths", async () => {
    // 1. Redirected request enters page.route handler
    const routeHarness = createFakePage();
    const checkRoute = await observeModelErrors(routeHarness.page);

    const first = await routeHarness.dispatchRoute({
      bodyText: "",
      status: 302,
      url: SESSION_URL,
    });
    expect(first.fetchOptions).toEqual({ maxRedirects: 0 });

    await routeHarness.dispatchRoute({
      bodyText: JSON.stringify({ error: { code: "UNAUTHENTICATED" } }),
      redirectedFrom: first.request,
      status: 401,
      url: SESSION_RETRY_URL,
    });
    routeHarness.emitConsoleError(
      SESSION_RETRY_URL,
      "Failed to load resource: the server responded with a status of 401 (Unauthorized)",
    );

    await expect(checkRoute()).rejects.toThrow(
      /HTTP_401:redirected:UNAUTHENTICATED/,
    );

    // 2. Redirected request arrives directly on page.on("response")
    const responseHarness = createFakePage();
    const checkResponse = await observeModelErrors(responseHarness.page);

    const initial = await responseHarness.dispatchRoute({
      bodyText: "",
      status: 302,
      url: SESSION_URL,
    });
    responseHarness.emitResponse({
      bodyText: JSON.stringify({ error: { code: "UNAUTHENTICATED" } }),
      redirectedFrom: initial.request,
      status: 401,
      url: SESSION_RETRY_URL,
    });
    responseHarness.emitConsoleError(
      SESSION_RETRY_URL,
      "Failed to load resource: the server responded with a status of 401 (Unauthorized)",
    );

    await expect(checkResponse()).rejects.toThrow(
      /HTTP_401:redirected:UNAUTHENTICATED/,
    );
  });

  it("rejects a 401 whose response URL differs from /v0/session even if a redirect was followed downstream", async () => {
    const harness = createFakePage();
    const checkConsole = await observeModelErrors(harness.page);

    const mismatched = await harness.dispatchRoute({
      bodyText: JSON.stringify({ error: { code: "UNAUTHENTICATED" } }),
      responseUrl: UNRELATED_AUTH_URL,
      status: 401,
      url: SESSION_URL,
    });
    expect(mismatched.fetchOptions).toEqual({ maxRedirects: 0 });

    await expect(checkConsole()).rejects.toThrow(
      /HTTP_401:redirected:UNAUTHENTICATED/,
    );
  });

  it("catches a pageerror emitted while checkConsole drains an in-flight route", async () => {
    const harness = createFakePage();
    const specPageErrors: string[] = [];
    const checkConsole = await observeModelErrors(harness.page);
    harness.page.on("pageerror", (error) => specPageErrors.push(error.message));

    let releaseFetch!: () => void;
    const fetchGate = new Promise<void>((resolve) => {
      releaseFetch = resolve;
    });

    const pendingRoute = harness.dispatchRoute({
      beforeFetch: async () => {
        await fetchGate;
      },
      beforeFulfill: () => {
        harness.emitPageError(new Error("Uncaught TypeError: drain crash"));
      },
      bodyText: JSON.stringify({
        error: { code: "ENTERPRISE_MODE_DISABLED" },
      }),
      status: 404,
      url: POLICY_URL,
    });

    await Promise.resolve();
    const checkPromise = checkConsole();
    releaseFetch();
    await pendingRoute;

    await expect(checkPromise).rejects.toThrow(
      /Uncaught TypeError: drain crash/,
    );
    expect(specPageErrors).toEqual(["Uncaught TypeError: drain crash"]);
  });

  it("detaches every registered listener and unroutes partial route registrations when setup rejects or dispose runs on early test failure", async () => {
    // 1. Setup failure on first route registration
    const failingSetupHarness = createFakePage({
      routeError: new Error("Protocol error: route registration failed"),
    });
    await expect(observeModelErrors(failingSetupHarness.page)).rejects.toThrow(
      /route registration failed/,
    );
    const setupStats = failingSetupHarness.getListenerStats();
    expect(setupStats.onCount).toBeGreaterThan(0);
    expect(setupStats.offCount).toBe(setupStats.onCount);
    expect(setupStats.activeCount).toBe(0);
    expect(setupStats.routeCount).toBe(0);

    // 2. Partial setup failure: route 1 succeeds, route 2 throws -> route 1 must be unrouted
    const partialSetupHarness = createFakePage({
      failRouteOnCall: 2,
      routeError: new Error("Protocol error: second route failed"),
    });
    await expect(observeModelErrors(partialSetupHarness.page)).rejects.toThrow(
      /second route failed/,
    );
    const partialStats = partialSetupHarness.getListenerStats();
    expect(partialStats.offCount).toBe(partialStats.onCount);
    expect(partialStats.activeCount).toBe(0);
    expect(partialStats.routeCount).toBe(0);
    expect(partialStats.unrouteCalls).toBe(1);

    // 3. Early test failure (caller calls dispose() without calling checkConsole())
    const earlyFailureHarness = createFakePage();
    const checkConsole = await observeModelErrors(earlyFailureHarness.page);
    expect(earlyFailureHarness.getListenerStats().activeCount).toBeGreaterThan(
      0,
    );
    await checkConsole.dispose();
    await checkConsole.dispose(); // idempotent
    const disposeStats = earlyFailureHarness.getListenerStats();
    expect(disposeStats.offCount).toBe(disposeStats.onCount);
    expect(disposeStats.activeCount).toBe(0);
    expect(disposeStats.routeCount).toBe(0);
  });

  it("retains unexpected page.unroute and page.unrouteAll errors on an open page instead of swallowing them", async () => {
    const unrouteHarness = createFakePage({
      unrouteError: new Error("Protocol error (Fetch.disable): unroute failed"),
    });
    await expect(
      runWithModelErrorObservation(unrouteHarness.page, {}, async () => {
        // Test body succeeds; open-page unroute failure must surface.
      }),
    ).rejects.toThrow(/unroute failed/);
    expect(unrouteHarness.getListenerStats().activeCount).toBe(0);

    // Open-page net::ERR_ABORTED during page.unrouteAll must NOT be excused by settled=true.
    const unrouteAllHarness = createFakePage({
      unrouteAllHandler: () => {
        throw new Error("net::ERR_ABORTED");
      },
    });
    await expect(
      runWithModelErrorObservation(unrouteAllHarness.page, {}, async () => {
        // Test body succeeds; open-page unrouteAll abort must surface in cleanupErrors.
      }),
    ).rejects.toThrow(
      /Cleanup failed after test: page\.unrouteAll: net::ERR_ABORTED/,
    );
    expect(unrouteAllHarness.getListenerStats().activeCount).toBe(0);
  });
});

describe("runWithModelErrorObservation", () => {
  it("catches a post-drain pageerror emitted during page.unrouteAll and detaches all listeners", async () => {
    const harness = createFakePage({
      unrouteAllHandler: async ({ emitPageError }) => {
        await Promise.resolve();
        emitPageError(new Error("Uncaught ReferenceError: late drain"));
      },
    });

    const ranCleanup: string[] = [];
    await expect(
      runWithModelErrorObservation(harness.page, {}, async ({ addCleanup }) => {
        addCleanup("restore", () => {
          ranCleanup.push("restore");
        });
      }),
    ).rejects.toThrow(/Uncaught ReferenceError: late drain/);

    expect(ranCleanup).toEqual(["restore"]);
    const stats = harness.getListenerStats();
    expect(stats.offCount).toBe(stats.onCount);
    expect(stats.activeCount).toBe(0);
    expect(stats.routeCount).toBe(0);
  });

  it("detaches all listeners symmetrically on setup failure and early test failure", async () => {
    const setupHarness = createFakePage({
      routeError: new Error("route setup boom"),
    });
    await expect(
      runWithModelErrorObservation(setupHarness.page, {}, async () => {
        throw new Error("should not run");
      }),
    ).rejects.toThrow(/route setup boom/);
    expect(setupHarness.getListenerStats()).toMatchObject({
      activeCount: 0,
      routeCount: 0,
    });
    expect(setupHarness.getListenerStats().offCount).toBe(
      setupHarness.getListenerStats().onCount,
    );

    const earlyHarness = createFakePage();
    await expect(
      runWithModelErrorObservation(earlyHarness.page, {}, async () => {
        throw new Error("early assertion failure");
      }),
    ).rejects.toThrow(/early assertion failure/);
    expect(earlyHarness.getListenerStats()).toMatchObject({
      activeCount: 0,
      routeCount: 0,
    });
    expect(earlyHarness.getListenerStats().offCount).toBe(
      earlyHarness.getListenerStats().onCount,
    );
  });

  it("preserves primary test error and post-drain pageerror when cleanup fails while still running all remaining restores", async () => {
    // 1. Primary test error preserved even when first cleanup task fails
    const primaryHarness = createFakePage();
    const primaryRestores: string[] = [];
    await expect(
      runWithModelErrorObservation(
        primaryHarness.page,
        {},
        async ({ addCleanup }) => {
          addCleanup("unsnooze:1", () => {
            primaryRestores.push("unsnooze:1");
            throw new Error("unsnooze 500");
          });
          addCleanup("unsnooze:2", () => {
            primaryRestores.push("unsnooze:2");
          });
          addCleanup("standaloneServer.close", () => {
            primaryRestores.push("standaloneServer.close");
          });
          throw new Error("primary test assertion failed");
        },
      ),
    ).rejects.toThrow(/primary test assertion failed/);
    expect(primaryRestores).toEqual([
      "unsnooze:1",
      "unsnooze:2",
      "standaloneServer.close",
    ]);
    expect(primaryHarness.getListenerStats().activeCount).toBe(0);

    // 2. Post-drain pageerror preserved even when first cleanup task fails
    const drainHarness = createFakePage({
      unrouteAllHandler: ({ emitPageError }) => {
        emitPageError(new Error("Uncaught Error: post-drain"));
      },
    });
    const drainRestores: string[] = [];
    await expect(
      runWithModelErrorObservation(
        drainHarness.page,
        {},
        async ({ addCleanup }) => {
          addCleanup("unsnooze:1", () => {
            drainRestores.push("unsnooze:1");
            throw new Error("unsnooze failed");
          });
          addCleanup("unsnooze:2", () => {
            drainRestores.push("unsnooze:2");
          });
        },
      ),
    ).rejects.toThrow(/Uncaught Error: post-drain/);
    expect(drainRestores).toEqual(["unsnooze:1", "unsnooze:2"]);
    expect(drainHarness.getListenerStats().activeCount).toBe(0);

    // 3. When primary and drain succeed, cleanup failure surfaces and still runs remaining restores
    const cleanupHarness = createFakePage();
    const cleanupRestores: string[] = [];
    await expect(
      runWithModelErrorObservation(
        cleanupHarness.page,
        {},
        async ({ addCleanup }) => {
          addCleanup("unsnooze:1", () => {
            cleanupRestores.push("unsnooze:1");
            throw new Error("unsnooze 503");
          });
          addCleanup("unsnooze:2", () => {
            cleanupRestores.push("unsnooze:2");
          });
        },
      ),
    ).rejects.toThrow(/Cleanup failed after test: unsnooze:1: unsnooze 503/);
    expect(cleanupRestores).toEqual(["unsnooze:1", "unsnooze:2"]);
    expect(cleanupHarness.getListenerStats().activeCount).toBe(0);
  });
});

describe("isRouteLifecycleTerminationError", () => {
  it("requires corroborated closure or navigation and rejects double handling, bare aborts, and transport/protocol errors", () => {
    expect(
      isRouteLifecycleTerminationError(
        new Error("Target page, context or browser has been closed"),
      ),
    ).toBe(false);
    expect(
      isRouteLifecycleTerminationError(new Error("Request context disposed")),
    ).toBe(false);
    expect(
      isRouteLifecycleTerminationError(
        new Error("Navigation interrupted: net::ERR_ABORTED"),
      ),
    ).toBe(false);
    expect(
      isRouteLifecycleTerminationError(new Error("net::ERR_ABORTED")),
    ).toBe(false);
    expect(
      isRouteLifecycleTerminationError(new Error("The request was aborted")),
    ).toBe(false);
    expect(
      isRouteLifecycleTerminationError(new Error("net::ERR_ABORTED"), {
        settled: true,
      }),
    ).toBe(false);
    expect(
      isRouteLifecycleTerminationError(
        new Error("Target page, context or browser has been closed"),
        { settled: true },
      ),
    ).toBe(false);

    expect(
      isRouteLifecycleTerminationError(new Error("Route is already handled"), {
        frameDetached: true,
        navigated: true,
        pageClosed: true,
        settled: true,
      }),
    ).toBe(false);

    expect(
      isRouteLifecycleTerminationError(
        new Error("Target page, context or browser has been closed"),
        { pageClosed: true },
      ),
    ).toBe(true);
    expect(
      isRouteLifecycleTerminationError(new Error("Request context disposed"), {
        pageClosed: true,
      }),
    ).toBe(true);
    expect(
      isRouteLifecycleTerminationError(new Error("Request context disposed"), {
        navigated: true,
      }),
    ).toBe(false);

    expect(
      isRouteLifecycleTerminationError(
        new Error("Navigation interrupted: net::ERR_ABORTED"),
        { navigated: true },
      ),
    ).toBe(true);
    expect(
      isRouteLifecycleTerminationError(new Error("net::ERR_ABORTED"), {
        frameDetached: true,
      }),
    ).toBe(true);

    for (const message of [
      "connect ECONNREFUSED 127.0.0.1:8080",
      "socket hang up",
      "read ECONNRESET",
      "ETIMEDOUT",
      "Protocol error (Fetch.fulfillRequest): Unsafe header",
    ]) {
      expect(
        isRouteLifecycleTerminationError(new Error(message), {
          frameDetached: true,
          navigated: true,
          pageClosed: true,
          settled: true,
        }),
      ).toBe(false);
    }
  });
});
