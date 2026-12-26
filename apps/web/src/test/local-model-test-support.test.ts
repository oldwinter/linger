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
} from "../../e2e/local-model-test-support";

type RoutePredicate = (url: URL) => boolean;
type RouteHandler = (route: Route) => Promise<void> | void;

interface FakeFrameControl {
  detach: () => void;
  frame: Frame;
}

interface FakePageHarness {
  createFrame: (parent?: Frame | null) => FakeFrameControl;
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
  emitFrameNavigated: (frame?: Frame) => void;
  emitNavigationRequest: (
    url: string,
    frame?: Frame,
  ) => { fail: () => void; finish: () => void; request: Request };
  emitPageError: (error: Error) => void;
  emitResponse: (options: {
    bodyText?: string;
    method?: string;
    request?: Request;
    requestUrl?: string;
    status: number;
    textError?: Error;
    url: string;
  }) => void;
  mainFrame: Frame;
  page: Page;
  setClosed: (closed: boolean) => void;
}

function createFakePage(): FakePageHarness {
  const closeListeners = new Set<(page: Page) => void>();
  const consoleListeners = new Set<(message: ConsoleMessage) => void>();
  const frameDetachedListeners = new Set<(frame: Frame) => void>();
  const frameNavigatedListeners = new Set<(frame: Frame) => void>();
  const pageErrorListeners = new Set<(error: Error) => void>();
  const requestFailedListeners = new Set<(request: Request) => void>();
  const requestFinishedListeners = new Set<(request: Request) => void>();
  const requestListeners = new Set<(request: Request) => void>();
  const responseListeners = new Set<(response: Response) => void>();
  const routes: Array<{ handler: RouteHandler; predicate: RoutePredicate }> =
    [];
  let closed = false;

  const createFrame = (parent: Frame | null = null): FakeFrameControl => {
    let detached = false;
    const frame = {
      isDetached: () => detached,
      parentFrame: () => parent,
    } as unknown as Frame;
    return {
      detach: () => {
        detached = true;
      },
      frame,
    };
  };

  const mainFrameControl = createFrame(null);
  const mainFrame = mainFrameControl.frame;

  const page = {
    isClosed: vi.fn(() => closed),
    on: vi.fn((event: string, listener: (...args: never[]) => void) => {
      switch (event) {
        case "close":
          closeListeners.add(listener as (p: Page) => void);
          break;
        case "console":
          consoleListeners.add(listener as (message: ConsoleMessage) => void);
          break;
        case "framedetached":
          frameDetachedListeners.add(listener as (frame: Frame) => void);
          break;
        case "framenavigated":
          frameNavigatedListeners.add(listener as (frame: Frame) => void);
          break;
        case "pageerror":
          pageErrorListeners.add(listener as (error: Error) => void);
          break;
        case "request":
          requestListeners.add(listener as (request: Request) => void);
          break;
        case "requestfailed":
          requestFailedListeners.add(listener as (request: Request) => void);
          break;
        case "requestfinished":
          requestFinishedListeners.add(listener as (request: Request) => void);
          break;
        case "response":
          responseListeners.add(listener as (response: Response) => void);
          break;
      }
      return page;
    }),
    off: vi.fn((event: string, listener: (...args: never[]) => void) => {
      switch (event) {
        case "close":
          closeListeners.delete(listener as (p: Page) => void);
          break;
        case "console":
          consoleListeners.delete(
            listener as (message: ConsoleMessage) => void,
          );
          break;
        case "framedetached":
          frameDetachedListeners.delete(listener as (frame: Frame) => void);
          break;
        case "framenavigated":
          frameNavigatedListeners.delete(listener as (frame: Frame) => void);
          break;
        case "pageerror":
          pageErrorListeners.delete(listener as (error: Error) => void);
          break;
        case "request":
          requestListeners.delete(listener as (request: Request) => void);
          break;
        case "requestfailed":
          requestFailedListeners.delete(listener as (request: Request) => void);
          break;
        case "requestfinished":
          requestFinishedListeners.delete(
            listener as (request: Request) => void,
          );
          break;
        case "response":
          responseListeners.delete(listener as (response: Response) => void);
          break;
      }
      return page;
    }),
    route: vi.fn(async (predicate: RoutePredicate, handler: RouteHandler) => {
      routes.push({ handler, predicate });
    }),
    unroute: vi.fn(
      async (predicate: RoutePredicate, handler?: RouteHandler) => {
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
  } as unknown as Page;

  const emitClose = () => {
    closed = true;
    for (const listener of closeListeners) listener(page);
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
    for (const listener of consoleListeners) listener(message);
  };

  const emitFrameDetached = (frame: Frame) => {
    for (const listener of frameDetachedListeners) listener(frame);
  };

  const emitFrameNavigated = (frame: Frame = mainFrame) => {
    for (const listener of frameNavigatedListeners) listener(frame);
  };

  const emitNavigationRequest = (url: string, frame: Frame = mainFrame) => {
    const request = {
      frame: () => frame,
      isNavigationRequest: () => true,
      method: () => "GET",
      url: () => url,
    } as unknown as Request;
    for (const listener of requestListeners) listener(request);
    return {
      fail: () => {
        for (const listener of requestFailedListeners) listener(request);
      },
      finish: () => {
        for (const listener of requestFinishedListeners) listener(request);
      },
      request,
    };
  };

  const emitPageError = (error: Error) => {
    for (const listener of pageErrorListeners) listener(error);
  };

  const emitResponse = ({
    bodyText = "",
    method = "GET",
    request,
    requestUrl,
    status,
    textError,
    url,
  }: {
    bodyText?: string;
    method?: string;
    request?: Request;
    requestUrl?: string;
    status: number;
    textError?: Error;
    url: string;
  }) => {
    const req =
      request ??
      ({
        frame: () => mainFrame,
        isNavigationRequest: () => false,
        method: () => method,
        url: () => requestUrl ?? url,
      } as unknown as Request);
    const res = {
      ok: () => status >= 200 && status < 300,
      request: () => req,
      status: () => status,
      text: async () => {
        if (textError) throw textError;
        return bodyText;
      },
      url: () => url,
    } as unknown as Response;
    for (const listener of responseListeners) listener(res);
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
    responseUrl?: string;
    status: number;
    textError?: Error;
    url: string;
  }) => {
    const request = {
      frame: () => frame,
      isNavigationRequest: () => false,
      method: () => method,
      url: () => url,
    } as unknown as Request;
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
      fetch: async (options?: Parameters<Route["fetch"]>[0]) => {
        fetchOptions = options;
        if (beforeFetch) await beforeFetch();
        if (fetchError) throw fetchError;
        if (redirectTarget && options?.maxRedirects !== 0) {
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

  return {
    createFrame,
    dispatchRoute,
    emitClose,
    emitConsoleError,
    emitFrameDetached,
    emitFrameNavigated,
    emitNavigationRequest,
    emitPageError,
    emitResponse,
    mainFrame,
    page,
    setClosed: (next: boolean) => {
      closed = next;
    },
  };
}

const POLICY_URL =
  "http://127.0.0.1:3008/v0/tenants/tenant_acme/enterprise/security-policy";
const SESSION_URL = "http://127.0.0.1:3008/v0/session";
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
  it("verifies buffered enterprise 404 body even when Chromium evicts CDP response body during corroborated page navigation", async () => {
    const harness = createFakePage();
    const checkConsole = await observeModelErrors(harness.page);

    const { fulfilled, request } = await harness.dispatchRoute({
      beforeFulfill: () => harness.emitFrameNavigated(),
      bodyText: JSON.stringify({
        error: { code: "ENTERPRISE_MODE_DISABLED" },
      }),
      fulfillError: new Error("Navigation interrupted: net::ERR_ABORTED"),
      status: 404,
      url: POLICY_URL,
    });
    expect(fulfilled).toBe(false);

    // Chromium delivered the response and emitted the 404 console error for
    // this exact Request before navigation evicted its CDP body cache.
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
  });

  it("does not allow a buffered initial /v0/session 401 lost before browser delivery to mask a later same-URL HTTP 500", async () => {
    const harness = createFakePage();
    const checkConsole = await observeModelErrors(harness.page);

    // Initial /v0/session 401 is buffered in Node, then aborted by corroborated
    // navigation before Chromium ever receives a response for it.
    const initialSession = await harness.dispatchRoute({
      beforeFulfill: () => harness.emitFrameNavigated(),
      bodyText: JSON.stringify({ error: { code: "UNAUTHENTICATED" } }),
      fulfillError: new Error("Navigation interrupted: net::ERR_ABORTED"),
      status: 401,
      url: SESSION_URL,
    });
    expect(initialSession.fulfilled).toBe(false);

    // Later same-URL /v0/session falls back and hits HTTP 500.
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

    // Without a browser-delivered response for that Request, a later same-URL
    // zero-arg console error must remain unconsumed and fail loudly.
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

    // Even when the page closes or navigates, Route is already handled must fail.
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

  it("ignores Playwright lifecycle errors during route.fetch only when corroborated by closure or in-flight navigation", async () => {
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

    // Corroborated navigation during route.fetch allows net::ERR_ABORTED,
    // while a later request on the quiescent open page still fails on bare abort.
    const navHarness = createFakePage();
    const checkNav = await observeModelErrors(navHarness.page);

    const navResult = await navHarness.dispatchRoute({
      beforeFetch: () => {
        const nav = navHarness.emitNavigationRequest(
          "http://127.0.0.1:3008/next",
        );
        navHarness.emitFrameNavigated();
        nav.finish();
      },
      bodyText: "",
      fetchError: new Error("Navigation interrupted: net::ERR_ABORTED"),
      status: 0,
      url: POLICY_URL,
    });
    expect(navResult.aborted).toBe(true);

    // Next request starts after the previous navigation finished: bare abort must fail.
    await navHarness.dispatchRoute({
      bodyText: "",
      fetchError: new Error("net::ERR_ABORTED"),
      status: 0,
      url: POLICY_URL,
    });
    await expect(checkNav()).rejects.toThrow(/fetch_failed/);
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

    // /v0/session responds with a 302 redirect to an unrelated URL that returns 401.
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

    // Browser follows the 302 to the unrelated URL and receives 401.
    harness.emitResponse({
      bodyText: JSON.stringify({ error: { code: "UNAUTHENTICATED" } }),
      status: 401,
      url: UNRELATED_AUTH_URL,
    });
    harness.emitConsoleError(
      UNRELATED_AUTH_URL,
      "Failed to load resource: the server responded with a status of 401 (Unauthorized)",
    );

    await expect(checkConsole()).rejects.toThrow(/HTTP_401:UNAUTHENTICATED/);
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

    // Wait a tick so the route handler registers in inFlightRoutes, then invoke
    // checkConsole() while the route is still draining.
    await Promise.resolve();
    const checkPromise = checkConsole();
    releaseFetch();
    await pendingRoute;

    await expect(checkPromise).rejects.toThrow(
      /Uncaught TypeError: drain crash/,
    );
    expect(specPageErrors).toEqual(["Uncaught TypeError: drain crash"]);
  });

  it("catches a post-drain pageerror when specs assert pageErrors after draining routes", async () => {
    const harness = createFakePage();
    const specPageErrors: string[] = [];
    const checkConsole = await observeModelErrors(harness.page);
    harness.page.on("pageerror", (error) => specPageErrors.push(error.message));

    let releaseDrain!: () => void;
    const drainGate = new Promise<void>((resolve) => {
      releaseDrain = resolve;
    });
    const unrouteAll = async () => {
      await drainGate;
      harness.emitPageError(new Error("Uncaught ReferenceError: late drain"));
    };

    const runSpec = async () => {
      let testFailed = false;
      try {
        await checkConsole();
        expect(specPageErrors).toEqual([]);
      } catch (error) {
        testFailed = true;
        throw error;
      } finally {
        const drainPromise = unrouteAll();
        releaseDrain();
        await drainPromise;
        const postDrainPageErrors = [...specPageErrors];
        if (!testFailed) {
          expect(postDrainPageErrors, postDrainPageErrors.join("\n")).toEqual(
            [],
          );
        }
      }
    };

    await expect(runSpec()).rejects.toThrow(
      /Uncaught ReferenceError: late drain/,
    );
    expect(specPageErrors).toEqual(["Uncaught ReferenceError: late drain"]);
  });
});

describe("isRouteLifecycleTerminationError", () => {
  it("requires corroborated closure or navigation and rejects double handling, bare aborts, and transport/protocol errors", () => {
    // Uncorroborated errors never classify as benign lifecycle termination.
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

    // Double handling is never benign even with closure/navigation signals.
    expect(
      isRouteLifecycleTerminationError(new Error("Route is already handled"), {
        frameDetached: true,
        navigated: true,
        pageClosed: true,
        settled: true,
      }),
    ).toBe(false);

    // Closure errors require closure/detachment/teardown corroboration.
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

    // Navigation errors require corroborated navigation or closure.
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

    // Real backend transport and CDP protocol errors always fail.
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
