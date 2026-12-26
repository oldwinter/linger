import type { components } from "@linger/wire-contracts/teamhub-public/types";
import {
  expect,
  type APIResponse,
  type ConsoleMessage,
  type Download,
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

export interface ObserveModelErrorsOptions {
  drift?: boolean;
  fallbackDrainTimeoutMs?: number;
}

export interface ModelErrorChecker {
  (): Promise<void>;
  dispose: () => Promise<void>;
}

export interface ModelErrorObservationContext {
  addCleanup: (name: string, task: () => Promise<void> | void) => void;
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

interface PendingFallback {
  promise: Promise<void>;
  resolve: () => void;
  url: string;
}

const DEFAULT_FALLBACK_DRAIN_TIMEOUT_MS = 5_000;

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

function safeCall<T>(fn: () => T, fallback: T): T {
  try {
    return fn();
  } catch {
    return fallback;
  }
}

function safePathname(url: string): string {
  return safeCall(() => new URL(url).pathname, url);
}

function isSameUrl(expectedUrl: string, actualUrl: string): boolean {
  return safeCall(
    () => new URL(expectedUrl).href === new URL(actualUrl).href,
    expectedUrl === actualUrl,
  );
}

function sameDocumentUrl(firstUrl: string, secondUrl: string): boolean {
  return safeCall(() => {
    const first = new URL(firstUrl);
    const second = new URL(secondUrl);
    return (
      first.origin === second.origin &&
      first.pathname === second.pathname &&
      first.search === second.search
    );
  }, firstUrl === secondUrl);
}

const safeGetFrame = (request: Request): Frame | null =>
  typeof request.frame === "function"
    ? safeCall(() => request.frame(), null)
    : null;

const safeGetFrameUrl = (frame: Frame): string =>
  typeof frame.url === "function" ? safeCall(() => frame.url(), "") : "";

const safeGetParentFrame = (frame: Frame): Frame | null =>
  typeof frame.parentFrame === "function"
    ? safeCall(() => frame.parentFrame(), null)
    : null;

const safeIsNavigationRequest = (request: Request): boolean =>
  typeof request.isNavigationRequest === "function"
    ? safeCall(() => request.isNavigationRequest(), false)
    : false;

const safeRedirectedFrom = (request: Request): Request | null =>
  typeof request.redirectedFrom === "function"
    ? safeCall(() => request.redirectedFrom(), null)
    : null;

const isRedirectedRequest = (request: Request): boolean =>
  safeRedirectedFrom(request) !== null;

const isCommittableDocumentStatus = (status: number): boolean =>
  status !== 204 && status !== 205 && (status < 300 || status >= 400);

function pruneSet<T>(set: Set<T>, predicate: (item: T) => boolean) {
  for (const item of set) {
    if (predicate(item)) set.delete(item);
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
export async function observeModelErrors(
  page: Page,
  {
    drift = false,
    fallbackDrainTimeoutMs = DEFAULT_FALLBACK_DRAIN_TIMEOUT_MS,
  }: ObserveModelErrorsOptions = {},
): Promise<ModelErrorChecker> {
  const errors: ConsoleMessage[] = [];
  const pageErrors: string[] = [];
  const rejections: Promise<ObservedRejection>[] = [];
  const inFlightRoutes = new Set<Promise<void>>();
  const observedByRoute = new WeakSet<Request>();
  const routedRejections = new WeakMap<Request, RoutedExpectedRejection>();
  const routedUnexpectedFailures = new WeakSet<Request>();
  const fallbackRequests = new WeakSet<Request>();
  const pendingFallbacks = new Map<Request, PendingFallback>();
  const frameDocNavEpochs = new WeakMap<Frame, number>();
  const detachedFrames = new WeakSet<Frame>();
  const pendingNavRequests = new Set<Request>();
  const committingNavRequests = new Set<Request>();
  const detachListeners: Array<() => void> = [];
  let committedDocNavEpoch = 0;
  let pageClosed = typeof page.isClosed === "function" && page.isClosed();
  let login = true;
  let settled = false;
  let unrouted = false;
  let disposed = false;

  const isPageClosed = () =>
    pageClosed || (typeof page.isClosed === "function" && page.isClosed());

  const registerPendingFallback = (request: Request, url: string) => {
    if (settled || pendingFallbacks.has(request)) return;
    let resolveFallback!: () => void;
    const promise = new Promise<void>((resolve) => {
      resolveFallback = resolve;
    });
    pendingFallbacks.set(request, { promise, resolve: resolveFallback, url });
  };

  const settlePendingFallback = (request: Request) => {
    const entry = pendingFallbacks.get(request);
    if (!entry) return;
    pendingFallbacks.delete(request);
    entry.resolve();
  };

  const bumpCommittedDocumentNavigation = (frame: Frame | null) => {
    committedDocNavEpoch += 1;
    if (frame) {
      frameDocNavEpochs.set(frame, (frameDocNavEpochs.get(frame) ?? 0) + 1);
    }
  };

  const captureFrameEpochs = (frame: Frame | null): Map<Frame, number> => {
    const epochs = new Map<Frame, number>();
    let current = frame;
    while (current) {
      epochs.set(current, frameDocNavEpochs.get(current) ?? 0);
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
    startDocNavEpoch: number,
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
          (frameDocNavEpochs.get(current) ?? 0) >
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
        committedDocNavEpoch > startDocNavEpoch || pendingNavRequests.size > 0;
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

  const matchDocumentNavigationRequest = (
    pool: Set<Request>,
    frame: Frame,
    frameUrl: string,
  ): Request[] => {
    const matched: Request[] = [];
    for (const navRequest of pool) {
      const navFrame = safeGetFrame(navRequest);
      if (navFrame !== null && navFrame !== frame) continue;
      if (frameUrl && !sameDocumentUrl(frameUrl, navRequest.url())) continue;
      matched.push(navRequest);
    }
    return matched;
  };

  const onClose = () => {
    pageClosed = true;
  };

  // Only confirm full document replacement when a real document navigation
  // request matches this frame commit; same-document SPA pushState/replaceState
  // fires framenavigated with no navigation request and must not corroborate aborts.
  const onFrameNavigated = (frame: Frame) => {
    const frameUrl = safeGetFrameUrl(frame);
    const matchedCommitting = matchDocumentNavigationRequest(
      committingNavRequests,
      frame,
      frameUrl,
    );
    const matchedPending = matchDocumentNavigationRequest(
      pendingNavRequests,
      frame,
      frameUrl,
    );
    if (matchedCommitting.length === 0 && matchedPending.length === 0) {
      return;
    }
    for (const req of matchedCommitting) {
      committingNavRequests.delete(req);
      pendingNavRequests.delete(req);
    }
    for (const req of matchedPending) {
      pendingNavRequests.delete(req);
      committingNavRequests.delete(req);
    }
    bumpCommittedDocumentNavigation(frame);
  };

  const onFrameDetached = (frame: Frame) => {
    detachedFrames.add(frame);
    pruneSet(pendingNavRequests, (req) => safeGetFrame(req) === frame);
    pruneSet(committingNavRequests, (req) => safeGetFrame(req) === frame);
  };

  const onRequest = (request: Request) => {
    if (safeIsNavigationRequest(request)) {
      pendingNavRequests.add(request);
    }
    const predecessor = safeRedirectedFrom(request);
    if (predecessor && fallbackRequests.has(predecessor)) {
      fallbackRequests.add(request);
      registerPendingFallback(request, request.url());
    }
  };

  const onRequestFinished = (request: Request) => {
    pendingNavRequests.delete(request);
  };

  const onRequestFailed = (request: Request) => {
    pendingNavRequests.delete(request);
    committingNavRequests.delete(request);
    settlePendingFallback(request);
  };

  const onDownload = (download: Download) => {
    const downloadUrl =
      typeof download.url === "function" ? download.url() : "";
    if (!downloadUrl) return;
    pruneSet(pendingNavRequests, (req) =>
      sameDocumentUrl(req.url(), downloadUrl),
    );
    pruneSet(committingNavRequests, (req) =>
      sameDocumentUrl(req.url(), downloadUrl),
    );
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
    const startDocNavEpoch = committedDocNavEpoch;
    const startFrameEpochs = captureFrameEpochs(requestFrame);
    const getLifecycleContext = () =>
      buildLifecycleContext(requestFrame, startDocNavEpoch, startFrameEpochs);
    let routeHandled = false;
    const settleRouteOnce = async (
      action: () => Promise<void>,
      failureCode: string,
      expectedCode: string,
      onError?: () => void,
    ) => {
      if (routeHandled) return;
      routeHandled = true;
      try {
        await action();
      } catch (routeError) {
        onError?.();
        if (
          isRouteLifecycleTerminationError(routeError, getLifecycleContext())
        ) {
          return;
        }
        if (!settled) {
          recordHandlerFailure(url, failureCode, expectedCode, routeError);
        }
      }
    };
    const abortRouteOnce = () =>
      settleRouteOnce(() => route.abort(), "abort_failed", "ROUTE_ABORTED");
    const fulfillRouteOnce = (response: APIResponse) =>
      settleRouteOnce(
        () => route.fulfill({ response }),
        "fulfill_failed",
        "ROUTE_FULFILLED",
      );

    if (settled || method !== "GET" || (path === "/v0/session" && !login)) {
      const fallbackTask = (async () => {
        if (!settled) {
          fallbackRequests.add(request);
          registerPendingFallback(request, url);
        }
        await settleRouteOnce(
          () => route.fallback(),
          "fallback_failed",
          "ROUTE_FALLBACK",
          () => settlePendingFallback(request),
        );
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
      const redirected =
        !isSameUrl(url, responseUrl) || isRedirectedRequest(request);

      if (redirected) {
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
    const status = response.status();
    if (
      safeIsNavigationRequest(request) &&
      isCommittableDocumentStatus(status)
    ) {
      committingNavRequests.add(request);
    }

    try {
      const routed = routedRejections.get(request);
      if (routed) {
        if (
          status === routed.status &&
          isSameUrl(routed.entry.url, response.url())
        ) {
          routed.entry.allowConsoleError = true;
        } else if (status >= 400) {
          const url = response.url();
          recordUnexpectedResponse(response, url, safePathname(url), status);
        }
        return;
      }
      if (observedByRoute.has(request)) {
        if (status >= 400 && !routedUnexpectedFailures.has(request)) {
          const url = response.url();
          recordUnexpectedResponse(response, url, safePathname(url), status);
        }
        return;
      }

      const url = response.url();
      const path = safePathname(url);
      const method = request.method();
      if (!isSameUrl(request.url(), url) || isRedirectedRequest(request)) {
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
    } finally {
      settlePendingFallback(request);
    }
  };

  const unrouteObserved = async () => {
    if (unrouted) return;
    unrouted = true;
    await page.unroute(isObservedRealEndpoint, onRoute).catch(() => undefined);
  };

  const dispose = async () => {
    if (disposed) return;
    disposed = true;
    settled = true;
    for (const entry of pendingFallbacks.values()) {
      entry.resolve();
    }
    pendingFallbacks.clear();
    pendingNavRequests.clear();
    committingNavRequests.clear();
    while (detachListeners.length > 0) {
      const detach = detachListeners.pop();
      detach?.();
    }
    await unrouteObserved();
  };

  try {
    page.on("close", onClose);
    detachListeners.push(() => page.off("close", onClose));
    page.on("framenavigated", onFrameNavigated);
    detachListeners.push(() => page.off("framenavigated", onFrameNavigated));
    page.on("framedetached", onFrameDetached);
    detachListeners.push(() => page.off("framedetached", onFrameDetached));
    page.on("request", onRequest);
    detachListeners.push(() => page.off("request", onRequest));
    page.on("requestfinished", onRequestFinished);
    detachListeners.push(() => page.off("requestfinished", onRequestFinished));
    page.on("requestfailed", onRequestFailed);
    detachListeners.push(() => page.off("requestfailed", onRequestFailed));
    page.on("download", onDownload);
    detachListeners.push(() => page.off("download", onDownload));
    page.on("console", onConsole);
    detachListeners.push(() => page.off("console", onConsole));
    page.on("response", onResponse);
    detachListeners.push(() => page.off("response", onResponse));
    page.on("pageerror", onPageError);
    detachListeners.push(() => page.off("pageerror", onPageError));
    await page.route(isObservedRealEndpoint, onRoute);
  } catch (setupError) {
    unrouted = true;
    await dispose();
    throw setupError;
  }

  const drainPendingFallbacks = async () => {
    if (pendingFallbacks.size === 0) return;
    const pendingEntries = [...pendingFallbacks.values()];
    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        Promise.all(pendingEntries.map((entry) => entry.promise)),
        new Promise<void>((resolve) => {
          timer = setTimeout(() => {
            timedOut = true;
            resolve();
          }, fallbackDrainTimeoutMs);
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
    if (timedOut && pendingFallbacks.size > 0) {
      for (const entry of pendingFallbacks.values()) {
        rejections.push(
          Promise.resolve({
            allowConsoleError: false,
            code: "fallback_drain_timeout",
            detail: `pending fallback response did not settle within ${fallbackDrainTimeoutMs}ms`,
            expected: "FALLBACK_SETTLED",
            url: entry.url,
          }),
        );
        entry.resolve();
      }
      pendingFallbacks.clear();
    }
  };

  const check: ModelErrorChecker = Object.assign(
    async () => {
      try {
        await unrouteObserved();
        const settledRejections: ObservedRejection[] = [];
        let processed = 0;
        while (
          inFlightRoutes.size > 0 ||
          pendingFallbacks.size > 0 ||
          processed < rejections.length
        ) {
          if (inFlightRoutes.size > 0) {
            await Promise.all([...inFlightRoutes]);
          }
          if (pendingFallbacks.size > 0) {
            await drainPendingFallbacks();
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
        await dispose();
      }
    },
    { dispose },
  );

  return check;
}

export async function runWithModelErrorObservation(
  page: Page,
  options: ObserveModelErrorsOptions,
  run: (context: ModelErrorObservationContext) => Promise<void>,
): Promise<void> {
  const pageErrors: string[] = [];
  const onPageError = (error: Error) => {
    pageErrors.push(error.message);
  };
  const cleanupTasks: Array<{
    name: string;
    task: () => Promise<void> | void;
  }> = [];

  page.on("pageerror", onPageError);
  let checkConsole: ModelErrorChecker | undefined;
  let primaryError: unknown;
  let hasPrimaryError = false;
  let drainError: unknown;
  let hasDrainError = false;
  const cleanupErrors: Array<{ error: unknown; name: string }> = [];

  try {
    checkConsole = await observeModelErrors(page, options);
    await run({
      addCleanup: (name, task) => {
        cleanupTasks.push({ name, task });
      },
    });
    await checkConsole();
    expect(pageErrors, pageErrors.join("\n")).toEqual([]);
  } catch (error) {
    primaryError = error;
    hasPrimaryError = true;
  } finally {
    if (checkConsole) {
      try {
        await checkConsole.dispose();
      } catch (error) {
        cleanupErrors.push({ error, name: "observeModelErrors.dispose" });
      }
    }
    if (typeof page.unrouteAll === "function") {
      try {
        await page.unrouteAll({ behavior: "wait" });
      } catch (error) {
        if (
          !isRouteLifecycleTerminationError(error, {
            pageClosed: typeof page.isClosed === "function" && page.isClosed(),
            settled: true,
          })
        ) {
          cleanupErrors.push({ error, name: "page.unrouteAll" });
        }
      }
    }

    const postDrainPageErrors = [...pageErrors];
    page.off("pageerror", onPageError);

    if (!hasPrimaryError && postDrainPageErrors.length > 0) {
      try {
        expect(postDrainPageErrors, postDrainPageErrors.join("\n")).toEqual([]);
      } catch (error) {
        drainError = error;
        hasDrainError = true;
      }
    }

    for (const { name, task } of cleanupTasks) {
      try {
        await task();
      } catch (error) {
        cleanupErrors.push({ error, name });
      }
    }
  }

  if (hasPrimaryError) {
    throw primaryError;
  }
  if (hasDrainError) {
    throw drainError;
  }
  if (cleanupErrors.length > 0) {
    const summary = cleanupErrors
      .map(({ error, name }) => `${name}: ${formatErrorDetail(error)}`)
      .join("; ");
    throw new Error(`Cleanup failed after test: ${summary}`, {
      cause: cleanupErrors[0]?.error,
    });
  }
}
