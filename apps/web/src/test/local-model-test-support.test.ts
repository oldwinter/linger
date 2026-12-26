import type {
  APIResponse,
  ConsoleMessage,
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

interface FakePageHarness {
  emitConsoleError: (url: string, text: string, args?: unknown[]) => void;
  emitResponse: (options: {
    bodyText?: string;
    method?: string;
    request?: Request;
    status: number;
    textError?: Error;
    url: string;
  }) => void;
  dispatchRoute: (options: {
    bodyText: string;
    fallbackError?: Error;
    fetchError?: Error;
    fulfillError?: Error;
    method?: string;
    status: number;
    textError?: Error;
    url: string;
  }) => Promise<{
    aborted: boolean;
    fellBack: boolean;
    fulfilled: boolean;
    request: Request;
  }>;
  page: Page;
  setClosed: (closed: boolean) => void;
}

function createFakePage(): FakePageHarness {
  const consoleListeners = new Set<(message: ConsoleMessage) => void>();
  const responseListeners = new Set<(response: Response) => void>();
  const routes: Array<{ handler: RouteHandler; predicate: RoutePredicate }> =
    [];
  let closed = false;

  const page = {
    isClosed: vi.fn(() => closed),
    on: vi.fn((event: string, listener: (...args: never[]) => void) => {
      if (event === "console") {
        consoleListeners.add(listener as (message: ConsoleMessage) => void);
      } else if (event === "response") {
        responseListeners.add(listener as (response: Response) => void);
      }
      return page;
    }),
    off: vi.fn((event: string, listener: (...args: never[]) => void) => {
      if (event === "console") {
        consoleListeners.delete(listener as (message: ConsoleMessage) => void);
      } else if (event === "response") {
        responseListeners.delete(listener as (response: Response) => void);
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

  const emitResponse = ({
    bodyText = "",
    method = "GET",
    request,
    status,
    textError,
    url,
  }: {
    bodyText?: string;
    method?: string;
    request?: Request;
    status: number;
    textError?: Error;
    url: string;
  }) => {
    const req =
      request ??
      ({
        method: () => method,
        url: () => url,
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
    bodyText,
    fallbackError,
    fetchError,
    fulfillError,
    method = "GET",
    status,
    textError,
    url,
  }: {
    bodyText: string;
    fallbackError?: Error;
    fetchError?: Error;
    fulfillError?: Error;
    method?: string;
    status: number;
    textError?: Error;
    url: string;
  }) => {
    const request = {
      method: () => method,
      url: () => url,
    } as unknown as Request;
    let aborted = false;
    let fellBack = false;
    let fulfilled = false;

    const apiResponse = {
      ok: () => status >= 200 && status < 300,
      status: () => status,
      text: async () => {
        if (textError) throw textError;
        return bodyText;
      },
      url: () => url,
    } as unknown as APIResponse;

    const route = {
      abort: async () => {
        aborted = true;
      },
      fallback: async () => {
        if (fallbackError) throw fallbackError;
        fellBack = true;
      },
      fetch: async () => {
        if (fetchError) throw fetchError;
        return apiResponse;
      },
      fulfill: async () => {
        if (fulfillError) throw fulfillError;
        fulfilled = true;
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
    return { aborted, fellBack, fulfilled, request };
  };

  return {
    dispatchRoute,
    emitConsoleError,
    emitResponse,
    page,
    setClosed: (next: boolean) => {
      closed = next;
    },
  };
}

const POLICY_URL =
  "http://127.0.0.1:3008/v0/tenants/tenant_acme/enterprise/security-policy";
const SESSION_URL = "http://127.0.0.1:3008/v0/session";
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
  it("verifies buffered enterprise 404 body even when Chromium evicts CDP response body during page navigation", async () => {
    const harness = createFakePage();
    const checkConsole = await observeModelErrors(harness.page);

    const { fulfilled, request } = await harness.dispatchRoute({
      bodyText: JSON.stringify({
        error: { code: "ENTERPRISE_MODE_DISABLED" },
      }),
      fulfillError: new Error(
        "Target page, context or browser has been closed",
      ),
      status: 404,
      url: POLICY_URL,
    });
    expect(fulfilled).toBe(false);

    // Even if Chromium emits a console error and response event whose CDP body
    // was evicted by navigation, the request was already verified in Node.
    harness.emitConsoleError(
      POLICY_URL,
      "Failed to load resource: the server responded with a status of 404 (Not Found)",
    );
    harness.emitResponse({
      request,
      status: 404,
      textError: new Error(
        "Protocol error (Network.getResponseBody): No resource with given identifier found",
      ),
      url: POLICY_URL,
    });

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

  it("ignores Playwright lifecycle closure errors during route.fetch without false-positive fetch_failed", async () => {
    for (const message of [
      "Target page, context or browser has been closed",
      "Request context disposed",
      "Navigation interrupted: net::ERR_ABORTED",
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
      await expect(checkConsole()).resolves.toBeUndefined();
    }
  });

  it("strictly fails with fetch_failed on real transport errors even when page.isClosed() is true", async () => {
    for (const message of [
      "connect ECONNREFUSED 127.0.0.1:8080",
      "ETIMEDOUT",
      "socket hang up",
    ]) {
      const harness = createFakePage();
      const checkConsole = await observeModelErrors(harness.page);

      harness.setClosed(true);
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

  it("ignores lifecycle closure errors on route.fallback and expected-404 response.text without unhandled rejections", async () => {
    const harness = createFakePage();
    const checkConsole = await observeModelErrors(harness.page);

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

  it("strictly fails on HTTP 500 even if response.text hits a lifecycle error after headers arrive", async () => {
    const harness = createFakePage();
    const checkConsole = await observeModelErrors(harness.page);

    await harness.dispatchRoute({
      bodyText: "",
      status: 500,
      textError: new Error("Request context disposed"),
      url: POLICY_URL,
    });

    await expect(checkConsole()).rejects.toThrow(/HTTP_500:unreadable/);
  });
});

describe("isRouteLifecycleTerminationError", () => {
  it("distinguishes Playwright lifecycle closures from real backend transport errors", () => {
    expect(
      isRouteLifecycleTerminationError(
        new Error("Target page, context or browser has been closed"),
      ),
    ).toBe(true);
    expect(
      isRouteLifecycleTerminationError(new Error("Request context disposed")),
    ).toBe(true);
    expect(
      isRouteLifecycleTerminationError(new Error("Route is already handled")),
    ).toBe(true);
    expect(
      isRouteLifecycleTerminationError(
        new Error("Navigation interrupted: net::ERR_ABORTED"),
      ),
    ).toBe(true);

    expect(
      isRouteLifecycleTerminationError(
        new Error("connect ECONNREFUSED 127.0.0.1:8080"),
      ),
    ).toBe(false);
    expect(isRouteLifecycleTerminationError(new Error("socket hang up"))).toBe(
      false,
    );
    expect(isRouteLifecycleTerminationError(new Error("read ECONNRESET"))).toBe(
      false,
    );
    expect(isRouteLifecycleTerminationError(new Error("ETIMEDOUT"))).toBe(
      false,
    );
  });
});
