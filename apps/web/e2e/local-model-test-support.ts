import type { components } from "@linger/wire-contracts/teamhub-public/types";
import {
  expect,
  type APIResponse,
  type ConsoleMessage,
  type Frame,
  type Page,
  type Request,
  type Response,
  type Route,
} from "@playwright/test";

type Schemas = components["schemas"];

export function buildMetrics(
  overrides: Partial<Schemas["LocalHealthWindowMetrics"]> = {},
): Schemas["LocalHealthWindowMetrics"] {
  return {
    cache_hit_rate_pct: 74,
    cold_load_rate_pct: 6.2,
    decode_tok_s_avg: 39.4,
    decode_tok_s_p50: 38.2,
    decode_tok_s_p95: 47.6,
    error_rate_pct: 1.4,
    omlx_stall_count: 0,
    oom_stepdown_count: 3,
    queued_ms_p95: 4_250,
    reasoning_token_ratio_pct: 22,
    standby_reject_count: 0,
    thermal_throttle_count: 0,
    ttft_ms_p50: 1_420,
    ttft_ms_p95: 2_890,
    user_cancel_rate_pct: 4.5,
    valid_turns: 64,
    ...overrides,
  };
}

// Only the Computer is synthetic. Do not intercept Room, identity,
// directory, Memory, or Enterprise APIs.
export async function installComputerProbes(page: Page, tenantId: string) {
  const computer = `**/v0/tenants/${tenantId}/local-computers/*/`;
  for (const probe of [
    "system-telemetry",
    "local-gateway",
    "local-vaults",
    "skill-scans",
  ]) {
    await page.route(computer + probe, async (route) => {
      const request = route.request();
      if (request.method() !== (probe === "skill-scans" ? "POST" : "GET")) {
        await route.continue();
        return;
      }
      const computer_id = new URL(request.url()).pathname.split("/").at(-2);
      const common = { computer_id, online: true, viewer_is_owner: true };
      switch (probe) {
        case "system-telemetry":
          await route.fulfill({
            json: {
              ...common,
              observed_at: new Date().toISOString(),
              runtime_processes: [],
              cpu_percent: 0,
              memory_total_bytes: 32 * 1024 ** 3,
              memory_used_bytes: 0,
            },
          });
          return;
        case "local-gateway":
          await route.fulfill({ json: { ...common, supported: false } });
          return;
        case "local-vaults":
          await route.fulfill({
            json: { ...common, supported: true, items: [] },
          });
          return;
        case "skill-scans":
          await route.fulfill({
            json: {
              computer_id,
              scan_id: crypto.randomUUID(),
              runtime_type: request.postDataJSON()?.runtime_type ?? "codex",
              items: [],
              expires_at: new Date(Date.now() + 600_000).toISOString(),
            },
          });
      }
    });
  }
}

const ENTERPRISE_STATUS_OR_POLICY_RE =
  /^\/v0\/tenants\/[^/]+\/enterprise\/(status|security-policy)$/;

const ROUTE_CLOSURE_TERMINATION_RE =
  /(?:Target page, context or browser has been closed|Target closed|Browser has been closed|Context closed|Page closed|Request context disposed)/i;

const ROUTE_NAVIGATION_TERMINATION_RE =
  /(?:Execution context was destroyed|Cannot find context with specified id|Navigation interrupted|net::ERR_ABORTED|(?:The )?request (?:was )?aborted)/i;

export interface ParsedErrorCode {
  code: string;
  detail?: string;
}

export interface RouteLifecycleContext {
  frameDetached?: boolean;
  navigated?: boolean;
  pageClosed?: boolean;
  settled?: boolean;
}

interface ObservedRejection {
  allowConsoleError: boolean;
  code: string;
  detail?: string;
  expected: string;
  url: string;
}

interface RoutedExpectedRejection {
  entry: ObservedRejection;
  status: number;
}

function formatErrorDetail(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  return String(error);
}

export function isRouteLifecycleTerminationError(
  error: unknown,
  context: RouteLifecycleContext = {},
): boolean {
  const message =
    error instanceof Error
      ? error.message
      : typeof error === "string"
        ? error
        : "";
  const closed = Boolean(
    context.pageClosed || context.frameDetached || context.settled,
  );
  if (ROUTE_CLOSURE_TERMINATION_RE.test(message)) {
    return closed;
  }
  if (ROUTE_NAVIGATION_TERMINATION_RE.test(message)) {
    return Boolean(context.navigated || closed);
  }
  return false;
}

export function parseErrorCodeFromBody(bodyText: string): ParsedErrorCode {
  if (!bodyText.trim()) {
    return { code: "empty_body", detail: "empty response body" };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(bodyText);
  } catch (error) {
    return {
      code: "invalid_json",
      detail: formatErrorDetail(error),
    };
  }
  const errorField =
    typeof parsed === "object" && parsed !== null && "error" in parsed
      ? (parsed as { error?: unknown }).error
      : undefined;
  const code =
    typeof errorField === "object" &&
    errorField !== null &&
    "code" in errorField
      ? (errorField as { code?: unknown }).code
      : undefined;
  if (typeof code !== "string" || code.length === 0) {
    return {
      code: "missing_error_code",
      detail: `unexpected body: ${bodyText.slice(0, 200)}`,
    };
  }
  return { code };
}

function isObservedRealEndpoint(url: URL): boolean {
  return (
    url.pathname === "/v0/session" ||
    ENTERPRISE_STATUS_OR_POLICY_RE.test(url.pathname)
  );
}

function expectedCodeForUnexpectedStatus(path: string): string {
  if (path === "/v0/session") return "OK_OR_INITIAL_UNAUTHENTICATED";
  if (ENTERPRISE_STATUS_OR_POLICY_RE.test(path)) {
    return "ENTERPRISE_MODE_DISABLED";
  }
  return "OK";
}

function safePathname(url: string): string {
  try {
    return new URL(url).pathname;
  } catch {
    return url;
  }
}

function isSameUrl(expectedUrl: string, actualUrl: string): boolean {
  try {
    return new URL(expectedUrl).href === new URL(actualUrl).href;
  } catch {
    return expectedUrl === actualUrl;
  }
}

function safeGetFrame(request: Request): Frame | null {
  if (typeof request.frame !== "function") return null;
  try {
    return request.frame();
  } catch {
    return null;
  }
}

function safeGetParentFrame(frame: Frame): Frame | null {
  if (typeof frame.parentFrame !== "function") return null;
  try {
    return frame.parentFrame();
  } catch {
    return null;
  }
}

async function readErrorCodeOrUnreadable(
  response: Pick<APIResponse | Response, "text">,
): Promise<ParsedErrorCode> {
  try {
    return parseErrorCodeFromBody(await response.text());
  } catch (error) {
    return {
      code: "unreadable",
      detail: formatErrorDetail(error),
    };
  }
}

// Chromium logs HTTP rejections as console errors with no JS arguments.
// Reconcile each with an actual response and a typed error code. An app
// console.error, an extra rejection or a server failure must still fail.
//
// Transparent pass-through observation via page.route + route.fetch buffers the
// real TeamHub response body in Node before forwarding it unmodified to
// Chromium. Full-page navigations (page.goto / page.reload) or SPA query aborts
// therefore cannot evict Chromium's CDP Network.getResponseBody cache before
// the real server status and error code are verified.
export async function observeModelErrors(page: Page, { drift = false } = {}) {
  const errors: ConsoleMessage[] = [];
  const pageErrors: string[] = [];
  const rejections: Promise<ObservedRejection>[] = [];
  const inFlightRoutes = new Set<Promise<void>>();
  const observedByRoute = new WeakSet<Request>();
  const routedRejections = new WeakMap<Request, RoutedExpectedRejection>();
  const routedUnexpectedFailures = new WeakSet<Request>();
  const frameNavEpochs = new WeakMap<Frame, number>();
  const detachedFrames = new WeakSet<Frame>();
  const pendingNavRequests = new Set<Request>();
  let navigationEpoch = 0;
  let pageClosed = typeof page.isClosed === "function" && page.isClosed();
  let login = true;
  let settled = false;
  let unrouted = false;

  const isPageClosed = () =>
    pageClosed || (typeof page.isClosed === "function" && page.isClosed());

  const bumpFrameNavigation = (frame: Frame | null) => {
    navigationEpoch += 1;
    if (frame) {
      frameNavEpochs.set(frame, (frameNavEpochs.get(frame) ?? 0) + 1);
    }
  };

  const clearPendingNavigationsForFrame = (frame: Frame) => {
    for (const req of pendingNavRequests) {
      if (safeGetFrame(req) === frame) {
        pendingNavRequests.delete(req);
      }
    }
  };

  const captureFrameEpochs = (frame: Frame | null): Map<Frame, number> => {
    const epochs = new Map<Frame, number>();
    let current = frame;
    while (current) {
      epochs.set(current, frameNavEpochs.get(current) ?? 0);
      current = safeGetParentFrame(current);
    }
    return epochs;
  };

  const hasPendingNavigation = (frame: Frame | null): boolean => {
    if (pendingNavRequests.size === 0) return false;
    if (frame === null) return true;
    const ancestry = new Set<Frame>();
    let current: Frame | null = frame;
    while (current) {
      ancestry.add(current);
      current = safeGetParentFrame(current);
    }
    for (const navRequest of pendingNavRequests) {
      const navFrame = safeGetFrame(navRequest);
      if (navFrame === null || ancestry.has(navFrame)) return true;
    }
    return false;
  };

  const buildLifecycleContext = (
    requestFrame: Frame | null,
    startNavEpoch: number,
    startFrameEpochs: Map<Frame, number>,
  ): RouteLifecycleContext => {
    let frameDetached = false;
    let navigated = false;
    if (requestFrame !== null) {
      let current: Frame | null = requestFrame;
      while (current) {
        if (
          detachedFrames.has(current) ||
          (typeof current.isDetached === "function" && current.isDetached())
        ) {
          frameDetached = true;
        }
        if (
          (frameNavEpochs.get(current) ?? 0) >
          (startFrameEpochs.get(current) ?? 0)
        ) {
          navigated = true;
        }
        current = safeGetParentFrame(current);
      }
      if (!navigated && hasPendingNavigation(requestFrame)) {
        navigated = true;
      }
    } else {
      navigated =
        navigationEpoch > startNavEpoch || pendingNavRequests.size > 0;
    }
    return {
      frameDetached,
      navigated,
      pageClosed: isPageClosed(),
      settled,
    };
  };

  const classifyExpected = (
    method: string,
    path: string,
    status: number,
    ok: boolean,
  ): string | undefined => {
    if (path === "/v0/session" && ok) {
      login = false;
      return undefined;
    }
    if (login && method === "GET" && path === "/v0/session" && status === 401) {
      login = false;
      return "UNAUTHENTICATED";
    }
    if (
      method === "GET" &&
      ENTERPRISE_STATUS_OR_POLICY_RE.test(path) &&
      status === 404
    ) {
      return "ENTERPRISE_MODE_DISABLED";
    }
    if (
      drift &&
      method === "POST" &&
      path.endsWith("/local-health/rollback") &&
      status === 409
    ) {
      drift = false;
      return "MANUAL_DRIFT_DETECTED";
    }
    return undefined;
  };

  const recordHandlerFailure = (
    url: string,
    code: string,
    expected: string,
    error: unknown,
  ) => {
    rejections.push(
      Promise.resolve({
        allowConsoleError: false,
        code,
        detail: formatErrorDetail(error),
        expected,
        url,
      }),
    );
  };

  const recordUnexpectedResponse = (
    response: Response,
    url: string,
    path: string,
    status: number,
    detailPrefix?: string,
  ) => {
    const expectedCode = expectedCodeForUnexpectedStatus(path);
    rejections.push(
      readErrorCodeOrUnreadable(response).then((parsed) => ({
        allowConsoleError: false,
        code: detailPrefix
          ? `HTTP_${status}:${detailPrefix}:${parsed.code}`
          : `HTTP_${status}:${parsed.code}`,
        detail:
          detailPrefix && parsed.detail
            ? `${detailPrefix}: ${parsed.detail}`
            : (parsed.detail ?? detailPrefix),
        expected: expectedCode,
        url,
      })),
    );
  };

  const onClose = () => {
    pageClosed = true;
  };

  const onFrameNavigated = (frame: Frame) => {
    bumpFrameNavigation(frame);
    clearPendingNavigationsForFrame(frame);
  };

  const onFrameDetached = (frame: Frame) => {
    detachedFrames.add(frame);
    bumpFrameNavigation(frame);
    clearPendingNavigationsForFrame(frame);
  };

  const onRequest = (request: Request) => {
    if (
      typeof request.isNavigationRequest === "function" &&
      request.isNavigationRequest()
    ) {
      pendingNavRequests.add(request);
      bumpFrameNavigation(safeGetFrame(request));
    }
  };

  const onRequestEnd = (request: Request) => {
    pendingNavRequests.delete(request);
  };

  const onConsole = (message: ConsoleMessage) => {
    if (message.type() === "error") errors.push(message);
  };

  const onPageError = (error: Error) => {
    pageErrors.push(error.message);
  };

  const onRoute = async (route: Route) => {
    const request = route.request();
    const url = request.url();
    const path = safePathname(url);
    const method = request.method();
    const requestFrame = safeGetFrame(request);
    const startNavEpoch = navigationEpoch;
    const startFrameEpochs = captureFrameEpochs(requestFrame);
    const getLifecycleContext = () =>
      buildLifecycleContext(requestFrame, startNavEpoch, startFrameEpochs);
    let routeHandled = false;

    const abortRouteOnce = async () => {
      if (routeHandled) return;
      routeHandled = true;
      try {
        await route.abort();
      } catch (abortError) {
        if (
          isRouteLifecycleTerminationError(abortError, getLifecycleContext())
        ) {
          return;
        }
        if (!settled) {
          recordHandlerFailure(
            url,
            "abort_failed",
            "ROUTE_ABORTED",
            abortError,
          );
        }
      }
    };

    const fulfillRouteOnce = async (response: APIResponse) => {
      if (routeHandled) return;
      routeHandled = true;
      try {
        await route.fulfill({ response });
      } catch (fulfillError) {
        if (
          isRouteLifecycleTerminationError(fulfillError, getLifecycleContext())
        ) {
          return;
        }
        if (!settled) {
          recordHandlerFailure(
            url,
            "fulfill_failed",
            "ROUTE_FULFILLED",
            fulfillError,
          );
        }
      }
    };

    if (settled || method !== "GET" || (path === "/v0/session" && !login)) {
      const fallbackTask = (async () => {
        if (routeHandled) return;
        routeHandled = true;
        try {
          await route.fallback();
        } catch (fallbackError) {
          if (
            isRouteLifecycleTerminationError(
              fallbackError,
              getLifecycleContext(),
            )
          ) {
            return;
          }
          if (!settled) {
            recordHandlerFailure(
              url,
              "fallback_failed",
              "ROUTE_FALLBACK",
              fallbackError,
            );
          }
        }
      })();
      inFlightRoutes.add(fallbackTask);
      try {
        await fallbackTask;
      } finally {
        inFlightRoutes.delete(fallbackTask);
      }
      return;
    }

    observedByRoute.add(request);
    const task = (async () => {
      let response: APIResponse;
      try {
        response = await route.fetch({ maxRedirects: 0 });
      } catch (fetchError) {
        if (
          isRouteLifecycleTerminationError(fetchError, getLifecycleContext())
        ) {
          await abortRouteOnce();
          return;
        }
        if (!settled) {
          const expected =
            path === "/v0/session"
              ? "UNAUTHENTICATED"
              : "ENTERPRISE_MODE_DISABLED";
          recordHandlerFailure(url, "fetch_failed", expected, fetchError);
        }
        await abortRouteOnce();
        return;
      }

      const status = response.status();
      const responseUrl = response.url();
      const sameUrl = isSameUrl(url, responseUrl);

      if (!sameUrl) {
        if (status >= 400) {
          routedUnexpectedFailures.add(request);
          const parsed = await readErrorCodeOrUnreadable(response);
          rejections.push(
            Promise.resolve({
              allowConsoleError: false,
              code: `HTTP_${status}:redirected:${parsed.code}`,
              detail: parsed.detail
                ? `redirected to ${responseUrl} (${parsed.detail})`
                : `redirected to ${responseUrl}`,
              expected: expectedCodeForUnexpectedStatus(path),
              url,
            }),
          );
        }
        await fulfillRouteOnce(response);
        return;
      }

      const expected = classifyExpected(method, path, status, response.ok());
      if (expected !== undefined) {
        let parsed: ParsedErrorCode;
        try {
          parsed = parseErrorCodeFromBody(await response.text());
        } catch (textError) {
          if (
            isRouteLifecycleTerminationError(textError, getLifecycleContext())
          ) {
            await abortRouteOnce();
            return;
          }
          parsed = {
            code: "unreadable",
            detail: formatErrorDetail(textError),
          };
        }
        // Record before fulfilling so Chromium cannot emit a matching response
        // event ahead of the routed rejection map entry. Console-error
        // allowance stays false until page.on("response") confirms actual
        // browser delivery for this exact Request.
        const entry: ObservedRejection = {
          allowConsoleError: false,
          expected,
          url,
          ...parsed,
        };
        if (parsed.code === expected) {
          routedRejections.set(request, { entry, status });
        } else {
          routedUnexpectedFailures.add(request);
        }
        rejections.push(Promise.resolve(entry));
      } else if (status >= 400) {
        routedUnexpectedFailures.add(request);
        const parsed = await readErrorCodeOrUnreadable(response);
        rejections.push(
          Promise.resolve({
            allowConsoleError: false,
            code: `HTTP_${status}:${parsed.code}`,
            detail: parsed.detail,
            expected: expectedCodeForUnexpectedStatus(path),
            url,
          }),
        );
      }

      await fulfillRouteOnce(response);
    })();

    inFlightRoutes.add(task);
    try {
      await task;
    } finally {
      inFlightRoutes.delete(task);
    }
  };

  const onResponse = (response: Response) => {
    const request = response.request();
    const routed = routedRejections.get(request);
    if (routed) {
      if (
        response.status() === routed.status &&
        isSameUrl(routed.entry.url, response.url())
      ) {
        routed.entry.allowConsoleError = true;
      } else if (response.status() >= 400) {
        const url = response.url();
        recordUnexpectedResponse(
          response,
          url,
          safePathname(url),
          response.status(),
        );
      }
      return;
    }
    if (observedByRoute.has(request)) {
      if (response.status() >= 400 && !routedUnexpectedFailures.has(request)) {
        const url = response.url();
        recordUnexpectedResponse(
          response,
          url,
          safePathname(url),
          response.status(),
        );
      }
      return;
    }

    const url = response.url();
    const path = safePathname(url);
    const method = request.method();
    const status = response.status();
    if (!isSameUrl(request.url(), url)) {
      if (status >= 400) {
        recordUnexpectedResponse(response, url, path, status, "redirected");
      }
      return;
    }

    const expected = classifyExpected(method, path, status, response.ok());
    if (expected !== undefined) {
      rejections.push(
        readErrorCodeOrUnreadable(response).then((parsed) => ({
          allowConsoleError: parsed.code === expected,
          expected,
          url,
          ...parsed,
        })),
      );
      return;
    }

    if (status >= 400) {
      recordUnexpectedResponse(response, url, path, status);
    }
  };

  const unrouteObserved = async () => {
    if (unrouted) return;
    unrouted = true;
    await page.unroute(isObservedRealEndpoint, onRoute).catch(() => undefined);
  };

  page.on("close", onClose);
  page.on("framenavigated", onFrameNavigated);
  page.on("framedetached", onFrameDetached);
  page.on("request", onRequest);
  page.on("requestfinished", onRequestEnd);
  page.on("requestfailed", onRequestEnd);
  page.on("console", onConsole);
  page.on("response", onResponse);
  page.on("pageerror", onPageError);
  await page.route(isObservedRealEndpoint, onRoute);

  return async () => {
    try {
      await unrouteObserved();
      const settledRejections: ObservedRejection[] = [];
      let processed = 0;
      while (inFlightRoutes.size > 0 || processed < rejections.length) {
        if (inFlightRoutes.size > 0) {
          await Promise.all([...inFlightRoutes]);
        }
        if (processed < rejections.length) {
          const batch = rejections.slice(processed);
          processed = rejections.length;
          settledRejections.push(...(await Promise.all(batch)));
        }
      }

      for (const {
        allowConsoleError,
        code,
        detail,
        expected,
        url,
      } of settledRejections) {
        const message = detail
          ? `${safePathname(url)} (${detail})`
          : safePathname(url);
        expect(code, message).toBe(expected);
        if (!allowConsoleError) continue;
        const index = errors.findIndex(
          (consoleMessage) =>
            consoleMessage.location().url === url &&
            consoleMessage.args().length === 0,
        );
        if (index !== -1) errors.splice(index, 1);
      }
      expect(drift, "Expected a manual drift rollback rejection").toBe(false);
      expect(errors.map((message) => message.text())).toEqual([]);
      expect(pageErrors).toEqual([]);
    } finally {
      settled = true;
      page.off("close", onClose);
      page.off("framenavigated", onFrameNavigated);
      page.off("framedetached", onFrameDetached);
      page.off("request", onRequest);
      page.off("requestfinished", onRequestEnd);
      page.off("requestfailed", onRequestEnd);
      page.off("console", onConsole);
      page.off("response", onResponse);
      page.off("pageerror", onPageError);
      await unrouteObserved();
    }
  };
}
