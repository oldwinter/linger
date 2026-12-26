import type { components } from "@linger/wire-contracts/teamhub-public/types";
import {
  expect,
  type APIResponse,
  type ConsoleMessage,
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

const ROUTE_LIFECYCLE_TERMINATION_RE =
  /(?:Target page, context or browser has been closed|Target closed|Browser has been closed|Context closed|Page closed|Request context disposed|Execution context was destroyed|Route is already handled|Cannot find context with specified id|Navigation interrupted|net::ERR_ABORTED|(?:The )?request (?:was )?aborted)/i;

export interface ParsedErrorCode {
  code: string;
  detail?: string;
}

interface ObservedRejection {
  code: string;
  detail?: string;
  expected: string;
  url: string;
}

export function isRouteLifecycleTerminationError(
  error: unknown,
  page?: Pick<Page, "isClosed">,
): boolean {
  if (typeof page?.isClosed === "function" && page.isClosed()) {
    return true;
  }
  const message =
    error instanceof Error
      ? error.message
      : typeof error === "string"
        ? error
        : "";
  return ROUTE_LIFECYCLE_TERMINATION_RE.test(message);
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
      detail: error instanceof Error ? error.message : String(error),
    };
  }
  const code = (parsed as { error?: { code?: unknown } } | null)?.error?.code;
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
  const rejections: Promise<ObservedRejection>[] = [];
  const inFlightRoutes = new Set<Promise<void>>();
  const observedByRoute = new WeakSet<Request>();
  let login = true;
  let settled = false;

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

  const onConsole = (message: ConsoleMessage) => {
    if (message.type() === "error") errors.push(message);
  };

  const onRoute = async (route: Route) => {
    const request = route.request();
    const url = request.url();
    const path = new URL(url).pathname;
    const method = request.method();
    if (settled || method !== "GET" || (path === "/v0/session" && !login)) {
      await route.fallback().catch((error: unknown) => {
        if (settled || isRouteLifecycleTerminationError(error, page)) return;
        throw error;
      });
      return;
    }

    observedByRoute.add(request);
    const task = (async () => {
      let response: APIResponse;
      try {
        response = await route.fetch();
      } catch (error) {
        if (settled || isRouteLifecycleTerminationError(error, page)) {
          await route.abort().catch(() => undefined);
          return;
        }
        const expected =
          path === "/v0/session"
            ? "UNAUTHENTICATED"
            : "ENTERPRISE_MODE_DISABLED";
        rejections.push(
          Promise.resolve({
            url,
            expected,
            code: "fetch_failed",
            detail: error instanceof Error ? error.message : String(error),
          }),
        );
        await route.abort().catch(() => undefined);
        return;
      }

      const status = response.status();
      const expected = classifyExpected(method, path, status, response.ok());
      if (expected !== undefined) {
        let parsed: ParsedErrorCode;
        try {
          parsed = parseErrorCodeFromBody(await response.text());
        } catch (error) {
          if (settled || isRouteLifecycleTerminationError(error, page)) {
            await route.abort().catch(() => undefined);
            return;
          }
          parsed = {
            code: "unreadable",
            detail: error instanceof Error ? error.message : String(error),
          };
        }
        // Record before fulfilling so Chromium cannot emit a matching 401/404
        // console error ahead of the rejection entry.
        rejections.push(Promise.resolve({ url, expected, ...parsed }));
      } else if (status >= 400) {
        const parsed = await response
          .text()
          .then(parseErrorCodeFromBody)
          .catch((error: unknown) => ({
            code: "unreadable",
            detail: error instanceof Error ? error.message : String(error),
          }));
        const expectedCode =
          path === "/v0/session"
            ? "OK_OR_INITIAL_UNAUTHENTICATED"
            : "ENTERPRISE_MODE_DISABLED";
        rejections.push(
          Promise.resolve({
            url,
            expected: expectedCode,
            code: `HTTP_${status}:${parsed.code}`,
            detail: parsed.detail,
          }),
        );
      }
      await route.fulfill({ response }).catch(() => undefined);
    })();

    inFlightRoutes.add(task);
    try {
      await task;
    } finally {
      inFlightRoutes.delete(task);
    }
  };

  const onResponse = (response: Response) => {
    if (observedByRoute.has(response.request())) return;
    const url = response.url();
    const path = new URL(url).pathname;
    const method = response.request().method();
    const expected = classifyExpected(
      method,
      path,
      response.status(),
      response.ok(),
    );
    if (expected === undefined) return;
    rejections.push(
      response
        .text()
        .then((bodyText) => ({
          url,
          expected,
          ...parseErrorCodeFromBody(bodyText),
        }))
        .catch((error: unknown) => ({
          url,
          expected,
          code: "unreadable",
          detail: error instanceof Error ? error.message : String(error),
        })),
    );
  };

  page.on("console", onConsole);
  page.on("response", onResponse);
  await page.route(isObservedRealEndpoint, onRoute);

  return async () => {
    try {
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

      for (const { url, code, expected, detail } of settledRejections) {
        const message = detail
          ? `${new URL(url).pathname} (${detail})`
          : new URL(url).pathname;
        expect(code, message).toBe(expected);
        const index = errors.findIndex(
          (consoleMessage) =>
            consoleMessage.location().url === url &&
            consoleMessage.args().length === 0,
        );
        if (index !== -1) errors.splice(index, 1);
      }
      expect(drift, "Expected a manual drift rollback rejection").toBe(false);
      expect(errors.map((message) => message.text())).toEqual([]);
    } finally {
      settled = true;
      page.off("console", onConsole);
      page.off("response", onResponse);
      await page
        .unroute(isObservedRealEndpoint, onRoute)
        .catch(() => undefined);
    }
  };
}
