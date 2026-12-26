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

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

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
  bodyReadTimeoutMs?: number;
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

interface FallbackChainWaiter {
  currentRequest: Request;
  promise: Promise<void>;
  resolve: () => void;
  url: string;
}

interface PendingNavigation {
  frame: Frame | null;
  outcome: Promise<"committed" | "failed">;
  resolve: (result: "committed" | "failed") => void;
  url: string;
}

const DEFAULT_BODY_READ_TIMEOUT_MS = 1_000;
const DEFAULT_FALLBACK_DRAIN_TIMEOUT_MS = 5_000;
const BODY_READ_TIMED_OUT = Symbol("body_read_timed_out");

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
  // Do not let `settled` alone excuse open-page aborts or protocol errors;
  // require corroborated closure, detachment, or document navigation.
  const closed = Boolean(context.pageClosed || context.frameDetached);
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

function isSessionEndpoint(url: URL): boolean {
  return url.pathname === "/v0/session";
}

function isEnterpriseEndpoint(url: URL): boolean {
  return ENTERPRISE_STATUS_OR_POLICY_RE.test(url.pathname);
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

function isHashOnlyNavigation(
  previousUrl: string | undefined,
  nextUrl: string,
): boolean {
  if (!previousUrl || !nextUrl || previousUrl === nextUrl) return false;
  return sameDocumentUrl(previousUrl, nextUrl);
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

function isLocationRedirectResponse(response: Response): boolean {
  if (!REDIRECT_STATUSES.has(response.status())) return false;
  const headers =
    typeof response.headers === "function"
      ? safeCall(() => response.headers(), {})
      : {};
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === "location" && value.trim().length > 0) {
      return true;
    }
  }
  return false;
}

function pruneSet<T>(set: Set<T>, predicate: (item: T) => boolean) {
  for (const item of set) {
    if (predicate(item)) set.delete(item);
  }
}

async function readResponseTextBounded(
  response: Pick<APIResponse | Response, "text">,
  timeoutMs: number,
): Promise<{ detail?: string; text?: string; timedOut?: boolean }> {
  const textPromise = response.text();
  textPromise.catch(() => undefined);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const result = await Promise.race([
      textPromise,
      new Promise<typeof BODY_READ_TIMED_OUT>((resolve) => {
        timer = setTimeout(() => resolve(BODY_READ_TIMED_OUT), timeoutMs);
      }),
    ]);
    if (result === BODY_READ_TIMED_OUT) {
      return {
        detail: `<body read timed out after ${timeoutMs}ms>`,
        timedOut: true,
      };
    }
    return { text: result };
  } catch (error) {
    return { detail: formatErrorDetail(error) };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

async function readErrorCodeOrUnreadable(
  response: Pick<APIResponse | Response, "text">,
  timeoutMs: number,
): Promise<ParsedErrorCode> {
  const result = await readResponseTextBounded(response, timeoutMs);
  if (result.timedOut) {
    return { code: "body_timeout", detail: result.detail };
  }
  if (result.text === undefined) {
    return { code: "unreadable", detail: result.detail };
  }
  return parseErrorCodeFromBody(result.text);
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
    bodyReadTimeoutMs = DEFAULT_BODY_READ_TIMEOUT_MS,
    drift = false,
    fallbackDrainTimeoutMs = DEFAULT_FALLBACK_DRAIN_TIMEOUT_MS,
  }: ObserveModelErrorsOptions = {},
): Promise<ModelErrorChecker> {
  const errors: ConsoleMessage[] = [];
  const pageErrors: string[] = [];
  const rejections: Promise<ObservedRejection | null>[] = [];
  const inFlightRoutes = new Set<Promise<void>>();
  const observedByRoute = new WeakSet<Request>();
  const routedRejections = new WeakMap<Request, RoutedExpectedRejection>();
  const routedUnexpectedFailures = new WeakSet<Request>();
  const activeFallbackWaiters = new Set<FallbackChainWaiter>();
  const fallbackWaiterByRequest = new Map<Request, FallbackChainWaiter>();
  const awaitingRedirectChild = new Map<Request, FallbackChainWaiter>();
  const frameDocNavEpochs = new WeakMap<Frame, number>();
  const frameLastUrl = new WeakMap<Frame, string>();
  const detachedFrames = new WeakSet<Frame>();
  const pendingNavigations = new Map<Request, PendingNavigation>();
  const committingNavRequests = new Set<Request>();
  const settledNavRequests = new WeakSet<Request>();
  const detachListeners: Array<() => void> = [];
  const registeredRoutes: Array<{
    handler: (route: Route) => Promise<void>;
    pattern: (url: URL) => boolean;
  }> = [];
  let committedDocNavEpoch = 0;
  let deferredNavigationAborts = 0;
  let pageClosed = typeof page.isClosed === "function" && page.isClosed();
  let login = true;
  let settled = false;
  let disposed = false;

  const mainFrameOnInit =
    typeof page.mainFrame === "function"
      ? safeCall(() => page.mainFrame(), null)
      : null;
  if (mainFrameOnInit) {
    const initialUrl = safeGetFrameUrl(mainFrameOnInit);
    if (initialUrl) frameLastUrl.set(mainFrameOnInit, initialUrl);
  }

  const isPageClosed = () =>
    pageClosed || (typeof page.isClosed === "function" && page.isClosed());

  const rememberFrameUrl = (frame: Frame | null) => {
    if (!frame || frameLastUrl.has(frame)) return;
    const currentUrl = safeGetFrameUrl(frame);
    if (currentUrl) frameLastUrl.set(frame, currentUrl);
  };

  const registerFallbackWaiter = (request: Request, url: string) => {
    if (settled || fallbackWaiterByRequest.has(request)) return;
    let resolveWaiter!: () => void;
    const promise = new Promise<void>((resolve) => {
      resolveWaiter = resolve;
    });
    const waiter: FallbackChainWaiter = {
      currentRequest: request,
      promise,
      resolve: resolveWaiter,
      url,
    };
    activeFallbackWaiters.add(waiter);
    fallbackWaiterByRequest.set(request, waiter);
  };

  const finishFallbackWaiter = (request: Request) => {
    const waiter =
      fallbackWaiterByRequest.get(request) ??
      awaitingRedirectChild.get(request);
    if (!waiter) return;
    fallbackWaiterByRequest.delete(request);
    fallbackWaiterByRequest.delete(waiter.currentRequest);
    awaitingRedirectChild.delete(request);
    awaitingRedirectChild.delete(waiter.currentRequest);
    activeFallbackWaiters.delete(waiter);
    waiter.resolve();
  };

  const handOffFallbackWaiter = (parent: Request, child: Request) => {
    const waiter =
      awaitingRedirectChild.get(parent) ?? fallbackWaiterByRequest.get(parent);
    if (!waiter) return;
    awaitingRedirectChild.delete(parent);
    fallbackWaiterByRequest.delete(parent);
    waiter.currentRequest = child;
    waiter.url = child.url();
    fallbackWaiterByRequest.set(child, waiter);
  };

  const settlePendingNavigation = (
    request: Request,
    result: "committed" | "failed",
  ) => {
    settledNavRequests.add(request);
    committingNavRequests.delete(request);
    const pending = pendingNavigations.get(request);
    if (!pending) return;
    pendingNavigations.delete(request);
    pending.resolve(result);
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

  const isFrameOrAncestorDetached = (frame: Frame | null): boolean => {
    let current = frame;
    while (current) {
      if (
        detachedFrames.has(current) ||
        (typeof current.isDetached === "function" && current.isDetached())
      ) {
        return true;
      }
      current = safeGetParentFrame(current);
    }
    return false;
  };

  const getMatchingPendingNavigations = (
    frame: Frame | null,
  ): PendingNavigation[] => {
    if (pendingNavigations.size === 0) return [];
    if (frame === null) return [...pendingNavigations.values()];
    const ancestry = new Set<Frame>();
    let current: Frame | null = frame;
    while (current) {
      ancestry.add(current);
      current = safeGetParentFrame(current);
    }
    const matched: PendingNavigation[] = [];
    for (const pending of pendingNavigations.values()) {
      if (pending.frame === null || ancestry.has(pending.frame)) {
        matched.push(pending);
      }
    }
    return matched;
  };

  const buildLifecycleContext = (
    requestFrame: Frame | null,
    startDocNavEpoch: number,
    startFrameEpochs: Map<Frame, number>,
  ): RouteLifecycleContext => {
    const frameDetached = isFrameOrAncestorDetached(requestFrame);
    let navigated = false;
    if (requestFrame !== null) {
      let current: Frame | null = requestFrame;
      while (current) {
        if (
          (frameDocNavEpochs.get(current) ?? 0) >
          (startFrameEpochs.get(current) ?? 0)
        ) {
          navigated = true;
          break;
        }
        current = safeGetParentFrame(current);
      }
    } else {
      navigated = committedDocNavEpoch > startDocNavEpoch;
    }
    return {
      frameDetached,
      navigated,
      pageClosed: isPageClosed(),
    };
  };

  const retireLoginIfSessionSucceeded = (
    path: string,
    status: number,
    ok: boolean,
  ) => {
    if (path === "/v0/session" && (ok || (status >= 200 && status < 300))) {
      login = false;
    }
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

  // Defer corroboration for navigation-abort errors when a document navigation
  // is currently in flight: pass only if that navigation actually commits (or
  // the page/frame closes), and fail loudly if it fails without committing.
  const handlePossibleLifecycleError = (
    error: unknown,
    requestFrame: Frame | null,
    lifecycleContext: RouteLifecycleContext,
    url: string,
    failureCode: string,
    expectedCode: string,
  ): boolean => {
    if (isRouteLifecycleTerminationError(error, lifecycleContext)) {
      return true;
    }
    const pendingNavs = getMatchingPendingNavigations(requestFrame);
    if (
      pendingNavs.length > 0 &&
      isRouteLifecycleTerminationError(error, {
        ...lifecycleContext,
        navigated: true,
      })
    ) {
      if (!settled) {
        const detail = formatErrorDetail(error);
        deferredNavigationAborts += 1;
        rejections.push(
          (async (): Promise<ObservedRejection | null> => {
            try {
              const outcomes = await Promise.all(
                pendingNavs.map((pending) => pending.outcome),
              );
              if (
                outcomes.includes("committed") ||
                isPageClosed() ||
                isFrameOrAncestorDetached(requestFrame)
              ) {
                return null;
              }
              return {
                allowConsoleError: false,
                code: failureCode,
                detail,
                expected: expectedCode,
                url,
              };
            } finally {
              deferredNavigationAborts -= 1;
            }
          })(),
        );
      }
      return true;
    }
    return false;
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
      readErrorCodeOrUnreadable(response, bodyReadTimeoutMs).then((parsed) => ({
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

  const matchCommittingNavigationRequests = (
    frame: Frame,
    frameUrl: string,
  ): Request[] => {
    const matched: Request[] = [];
    for (const navRequest of committingNavRequests) {
      if (settledNavRequests.has(navRequest)) continue;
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

  // Only advance committed document navigation when a real navigation request
  // received a committable response and actually replaced the document. Ignore
  // same-document SPA pushState/replaceState and hash-only framenavigated events.
  const onFrameNavigated = (frame: Frame) => {
    const previousUrl = frameLastUrl.get(frame);
    const nextUrl = safeGetFrameUrl(frame);
    if (nextUrl) frameLastUrl.set(frame, nextUrl);
    if (isHashOnlyNavigation(previousUrl, nextUrl)) {
      return;
    }
    const matchedCommitting = matchCommittingNavigationRequests(frame, nextUrl);
    if (matchedCommitting.length === 0) {
      return;
    }
    for (const req of matchedCommitting) {
      settlePendingNavigation(req, "committed");
    }
    bumpCommittedDocumentNavigation(frame);
  };

  const onFrameDetached = (frame: Frame) => {
    detachedFrames.add(frame);
    for (const [req, pending] of [...pendingNavigations.entries()]) {
      if (pending.frame === frame) {
        settlePendingNavigation(req, "failed");
      }
    }
    pruneSet(committingNavRequests, (req) => {
      if (safeGetFrame(req) !== frame) return false;
      settledNavRequests.add(req);
      return true;
    });
  };

  const onRequest = (request: Request) => {
    const frame = safeGetFrame(request);
    rememberFrameUrl(frame);
    if (safeIsNavigationRequest(request) && !settledNavRequests.has(request)) {
      let resolveNav!: (result: "committed" | "failed") => void;
      const outcome = new Promise<"committed" | "failed">((resolve) => {
        resolveNav = resolve;
      });
      pendingNavigations.set(request, {
        frame,
        outcome,
        resolve: resolveNav,
        url: request.url(),
      });
    }
    const predecessor = safeRedirectedFrom(request);
    if (predecessor) {
      handOffFallbackWaiter(predecessor, request);
    }
  };

  const onRequestFinished = (request: Request) => {
    if (
      pendingNavigations.has(request) &&
      !committingNavRequests.has(request)
    ) {
      settlePendingNavigation(request, "failed");
    }
  };

  const onRequestFailed = (request: Request) => {
    settlePendingNavigation(request, "failed");
    finishFallbackWaiter(request);
  };

  const onDownload = (download: Download) => {
    const downloadUrl =
      typeof download.url === "function" ? download.url() : "";
    if (!downloadUrl) return;
    for (const [req, pending] of [...pendingNavigations.entries()]) {
      if (sameDocumentUrl(pending.url, downloadUrl)) {
        settlePendingNavigation(req, "failed");
      }
    }
    pruneSet(committingNavRequests, (req) => {
      if (!sameDocumentUrl(req.url(), downloadUrl)) return false;
      settledNavRequests.add(req);
      return true;
    });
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
    rememberFrameUrl(requestFrame);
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
          handlePossibleLifecycleError(
            routeError,
            requestFrame,
            getLifecycleContext(),
            url,
            failureCode,
            expectedCode,
          )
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
          const predecessor = safeRedirectedFrom(request);
          if (predecessor) handOffFallbackWaiter(predecessor, request);
          registerFallbackWaiter(request, url);
        }
        await settleRouteOnce(
          () => route.fallback(),
          "fallback_failed",
          "ROUTE_FALLBACK",
          () => finishFallbackWaiter(request),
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
        const expected =
          path === "/v0/session"
            ? "UNAUTHENTICATED"
            : "ENTERPRISE_MODE_DISABLED";
        if (
          handlePossibleLifecycleError(
            fetchError,
            requestFrame,
            getLifecycleContext(),
            url,
            "fetch_failed",
            expected,
          )
        ) {
          await abortRouteOnce();
          return;
        }
        if (!settled) {
          recordHandlerFailure(url, "fetch_failed", expected, fetchError);
        }
        await abortRouteOnce();
        return;
      }

      const status = response.status();
      const responseUrl = response.url();
      const responsePath = safePathname(responseUrl);
      retireLoginIfSessionSucceeded(path, status, response.ok());
      retireLoginIfSessionSucceeded(responsePath, status, response.ok());

      const redirected =
        !isSameUrl(url, responseUrl) || isRedirectedRequest(request);

      if (redirected) {
        if (status >= 400) {
          routedUnexpectedFailures.add(request);
          const parsed = await readErrorCodeOrUnreadable(
            response,
            bodyReadTimeoutMs,
          );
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
            handlePossibleLifecycleError(
              textError,
              requestFrame,
              getLifecycleContext(),
              url,
              "unreadable",
              expected,
            )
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
        const parsed = await readErrorCodeOrUnreadable(
          response,
          bodyReadTimeoutMs,
        );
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
      isCommittableDocumentStatus(status) &&
      !settledNavRequests.has(request)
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
      retireLoginIfSessionSucceeded(path, status, response.ok());
      retireLoginIfSessionSucceeded(
        safePathname(request.url()),
        status,
        response.ok(),
      );

      if (!isSameUrl(request.url(), url) || isRedirectedRequest(request)) {
        if (status >= 400) {
          recordUnexpectedResponse(response, url, path, status, "redirected");
        }
        return;
      }

      const expected = classifyExpected(method, path, status, response.ok());
      if (expected !== undefined) {
        rejections.push(
          readErrorCodeOrUnreadable(response, bodyReadTimeoutMs).then(
            (parsed) => ({
              allowConsoleError: parsed.code === expected,
              expected,
              url,
              ...parsed,
            }),
          ),
        );
        return;
      }

      if (status >= 400) {
        recordUnexpectedResponse(response, url, path, status);
      }
    } finally {
      const predecessor = safeRedirectedFrom(request);
      if (predecessor && !fallbackWaiterByRequest.has(request)) {
        handOffFallbackWaiter(predecessor, request);
      }
      const waiter = fallbackWaiterByRequest.get(request);
      if (waiter) {
        if (isLocationRedirectResponse(response)) {
          awaitingRedirectChild.set(request, waiter);
        } else {
          finishFallbackWaiter(request);
        }
      }
    }
  };

  const unrouteObserved = async () => {
    const unrouteErrors: unknown[] = [];
    while (registeredRoutes.length > 0) {
      const entry = registeredRoutes.pop()!;
      try {
        await page.unroute(entry.pattern, entry.handler);
      } catch (error) {
        if (
          !isRouteLifecycleTerminationError(error, {
            pageClosed: isPageClosed(),
          })
        ) {
          unrouteErrors.push(error);
        }
      }
    }
    if (unrouteErrors.length === 1) {
      throw unrouteErrors[0];
    }
    if (unrouteErrors.length > 1) {
      throw new AggregateError(
        unrouteErrors,
        `Failed to unroute observed handlers: ${unrouteErrors.map(formatErrorDetail).join("; ")}`,
      );
    }
  };

  const dispose = async () => {
    if (disposed) return;
    disposed = true;
    settled = true;
    for (const waiter of [...activeFallbackWaiters]) {
      waiter.resolve();
    }
    activeFallbackWaiters.clear();
    fallbackWaiterByRequest.clear();
    awaitingRedirectChild.clear();
    for (const req of [...pendingNavigations.keys()]) {
      settlePendingNavigation(req, "failed");
    }
    committingNavRequests.clear();
    while (detachListeners.length > 0) {
      const detach = detachListeners.pop();
      detach?.();
    }
    await unrouteObserved();
  };

  const registerRoute = async (
    pattern: (url: URL) => boolean,
    handler: (route: Route) => Promise<void>,
  ) => {
    await page.route(pattern, handler);
    registeredRoutes.push({ handler, pattern });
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
    await registerRoute(isSessionEndpoint, onRoute);
    await registerRoute(isEnterpriseEndpoint, onRoute);
  } catch (setupError) {
    await dispose().catch(() => undefined);
    throw setupError;
  }

  const drainPendingFallbacks = async () => {
    if (activeFallbackWaiters.size === 0) return;
    const waiters = [...activeFallbackWaiters];
    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        Promise.all(waiters.map((waiter) => waiter.promise)),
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
    if (timedOut && activeFallbackWaiters.size > 0) {
      for (const waiter of [...activeFallbackWaiters]) {
        rejections.push(
          Promise.resolve({
            allowConsoleError: false,
            code: "fallback_drain_timeout",
            detail: `pending fallback response did not settle within ${fallbackDrainTimeoutMs}ms`,
            expected: "FALLBACK_SETTLED",
            url: waiter.url,
          }),
        );
        finishFallbackWaiter(waiter.currentRequest);
      }
    }
  };

  const drainPendingNavigations = async () => {
    if (pendingNavigations.size === 0) return;
    if (deferredNavigationAborts > 0) {
      const pendingEntries = [...pendingNavigations.values()];
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          Promise.all(pendingEntries.map((pending) => pending.outcome)),
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, fallbackDrainTimeoutMs);
          }),
        ]);
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
    }
    for (const req of [...pendingNavigations.keys()]) {
      settlePendingNavigation(req, "failed");
    }
  };

  const check: ModelErrorChecker = Object.assign(
    async () => {
      let checkFailed = false;
      try {
        await unrouteObserved();
        const settledRejections: ObservedRejection[] = [];
        let processed = 0;
        while (
          inFlightRoutes.size > 0 ||
          activeFallbackWaiters.size > 0 ||
          pendingNavigations.size > 0 ||
          processed < rejections.length
        ) {
          if (inFlightRoutes.size > 0) {
            await Promise.all([...inFlightRoutes]);
          }
          if (activeFallbackWaiters.size > 0) {
            await drainPendingFallbacks();
          }
          if (pendingNavigations.size > 0) {
            await drainPendingNavigations();
          }
          if (processed < rejections.length) {
            const batch = rejections.slice(processed);
            processed = rejections.length;
            const resolved = await Promise.all(batch);
            for (const entry of resolved) {
              if (entry !== null) settledRejections.push(entry);
            }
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
      } catch (error) {
        checkFailed = true;
        throw error;
      } finally {
        if (checkFailed) {
          await dispose().catch(() => undefined);
        } else {
          await dispose();
        }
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
