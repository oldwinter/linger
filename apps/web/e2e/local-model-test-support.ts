import type { components } from "@linger/wire-contracts/teamhub-public/types";
import type {
  ConsoleMessage,
  Frame,
  Page,
  Request,
  Response,
} from "@playwright/test";
import { expect } from "@playwright/test";

type Metrics = components["schemas"]["LocalHealthWindowMetrics"];
type CleanupTask = () => Promise<void> | void;
interface ObserveOpts {
  bodyReadTimeoutMs?: number;
  drift?: boolean;
  settleTimeoutMs?: number;
}

export function buildMetrics(overrides: Partial<Metrics> = {}): Metrics {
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

function probeBody(probe: string, req: Request) {
  const computer_id = new URL(req.url()).pathname.split("/").at(-2);
  const c = { computer_id, online: true, viewer_is_owner: true };
  if (probe === "local-gateway") return { ...c, supported: false };
  if (probe === "local-vaults") return { ...c, supported: true, items: [] };
  if (probe === "skill-scans")
    return {
      computer_id,
      scan_id: crypto.randomUUID(),
      runtime_type: req.postDataJSON()?.runtime_type ?? "codex",
      items: [],
      expires_at: new Date(Date.now() + 600_000).toISOString(),
    };
  return {
    ...c,
    observed_at: new Date().toISOString(),
    runtime_processes: [],
    cpu_percent: 0,
    memory_total_bytes: 32 * 1024 ** 3,
    memory_used_bytes: 0,
  };
}

// Only the Computer is synthetic. Do not intercept Room, identity,
// directory, Memory, or Enterprise APIs.
export async function installComputerProbes(page: Page, tenantId: string) {
  const base = `**/v0/tenants/${tenantId}/local-computers/*/`;
  for (const probe of [
    "system-telemetry",
    "local-gateway",
    "local-vaults",
    "skill-scans",
  ]) {
    await page.route(base + probe, (route) =>
      route.request().method() === (probe === "skill-scans" ? "POST" : "GET")
        ? route.fulfill({ json: probeBody(probe, route.request()) })
        : route.continue(),
    );
  }
}

const ENTERPRISE_RE =
  /^\/v0\/tenants\/[^/]+\/enterprise\/(status|security-policy)$/;
const ROLLBACK_SUFFIX = "/local-health/rollback";
const TIMED_OUT = Symbol("timed_out");
const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e));
const pathOf = (u: string) => URL.parse(u)?.pathname ?? u;
const hrefOf = (u: string) => URL.parse(u)?.href ?? u;
const stripHash = (u: string) => {
  const parsed = URL.parse(u);
  if (!parsed) return u;
  parsed.hash = "";
  return parsed.href;
};
const isLocalHost = (hostname: string) =>
  /^(127\.0\.0\.1|localhost|\[::1\])$/.test(hostname);
const prevReq = (r: Request) =>
  typeof r.redirectedFrom === "function" ? r.redirectedFrom() : null;
const isSessionChain = (req: Request, path: string) => {
  for (let r: Request | null = req; r; r = prevReq(r))
    if (pathOf(r.url()) === "/v0/session") return true;
  return path === "/v0/session";
};
const withTimeout = <T>(p: Promise<T>, ms: number) => {
  p.catch(() => undefined);
  let t: ReturnType<typeof setTimeout> | undefined;
  const timer = new Promise<typeof TIMED_OUT>(
    (r) => (t = setTimeout(r, ms, TIMED_OUT)),
  );
  return Promise.race([p, timer]).finally(() => clearTimeout(t));
};

export function parseErrorCodeFromBody(body: string) {
  if (!body.trim()) return { code: "empty_body", detail: "empty body" };
  try {
    const code = (JSON.parse(body) as { error?: { code?: unknown } } | null)
      ?.error?.code;
    return typeof code === "string" && code.length > 0
      ? { code }
      : { code: "missing_error_code", detail: body.slice(0, 200) };
  } catch (e) {
    return { code: "invalid_json", detail: errMsg(e) };
  }
}

// Strictly passive observer (zero page.route() on identity or Enterprise APIs).
export function observeModelErrors(page: Page, opts: ObserveOpts = {}) {
  const bodyMs = opts.bodyReadTimeoutMs ?? 2_000;
  const settleMs = opts.settleTimeoutMs ?? 5_000;
  let { drift = false } = opts;
  const errors: ConsoleMessage[] = [];
  const pageErrors: string[] = [];
  const pending = new Set<Promise<unknown>>();
  const tracked = new WeakSet<Request>();
  const inFlight = new Map<Request, () => void>();
  const off: Array<() => void> = [];
  let login = true;
  let disposed = false;

  const track = <T>(p: Promise<T>) => {
    pending.add(p);
    void p.finally(() => pending.delete(p));
    return p;
  };
  const readRejection = async (res: Response, redir: boolean, exp?: string) => {
    const url = res.url();
    const path = pathOf(url);
    const raw = await withTimeout(res.text(), bodyMs)
      .then((t) =>
        t === TIMED_OUT
          ? { code: "body_timeout", detail: `timeout ${bodyMs}ms` }
          : parseErrorCodeFromBody(t),
      )
      .catch((e) => ({ code: "unreadable", detail: errMsg(e) }));
    const code = exp
      ? raw.code
      : `HTTP_${res.status()}:${redir ? "redirected:" : ""}${raw.code}`;
    const expected =
      exp ?? (path === "/v0/session" ? "OK_OR_INITIAL_UNAUTHENTICATED" : "OK");
    const label = raw.detail ? `${path} (${raw.detail})` : path;
    return { allow: exp === raw.code, code, expected, label, url };
  };
  const rejections: Array<ReturnType<typeof readRejection>> = [];
  const onConsole = (m: ConsoleMessage) =>
    m.type() === "error" && errors.push(m);
  const onPageError = (e: Error) => pageErrors.push(e.message);
  const onRequest = (req: Request) => {
    const p = pathOf(req.url());
    const m = req.method();
    const prev = prevReq(req);
    const hit =
      (m === "GET" && (p === "/v0/session" || ENTERPRISE_RE.test(p))) ||
      (m === "POST" && p.endsWith(ROLLBACK_SUFFIX)) ||
      (prev !== null && tracked.has(prev));
    if (!hit) return;
    tracked.add(req);
    void track(new Promise<void>((r) => inFlight.set(req, r)));
  };
  const onSettled = (req: Request) => {
    inFlight.get(req)?.();
    inFlight.delete(req);
  };
  const onResponse = (res: Response) => {
    const req = res.request();
    const url = res.url();
    const path = pathOf(url);
    const status = res.status();
    if (status >= 200 && status < 300 && isSessionChain(req, path))
      login = false;
    const redir = hrefOf(req.url()) !== hrefOf(url) || prevReq(req) !== null;
    const key = `${req.method()} ${status}`;
    let exp: string | undefined;
    if (!redir) {
      if (login && key === "GET 401" && path === "/v0/session") {
        login = false;
        exp = "UNAUTHENTICATED";
      } else if (key === "GET 404" && ENTERPRISE_RE.test(path))
        exp = "ENTERPRISE_MODE_DISABLED";
      else if (drift && key === "POST 409" && path.endsWith(ROLLBACK_SUFFIX)) {
        drift = false;
        exp = "MANUAL_DRIFT_DETECTED";
      }
    }
    if (exp || status >= 400)
      rejections.push(track(readRejection(res, redir, exp)));
  };
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    for (const done of inFlight.values()) done();
    inFlight.clear();
    while (off.length > 0) off.pop()?.();
  };
  try {
    page.on("console", onConsole);
    off.push(() => page.off("console", onConsole));
    page.on("pageerror", onPageError);
    off.push(() => page.off("pageerror", onPageError));
    page.on("request", onRequest);
    off.push(() => page.off("request", onRequest));
    page.on("requestfinished", onSettled);
    off.push(() => page.off("requestfinished", onSettled));
    page.on("requestfailed", onSettled);
    off.push(() => page.off("requestfailed", onSettled));
    page.on("response", onResponse);
    off.push(() => page.off("response", onResponse));
  } catch (e) {
    dispose();
    throw e;
  }

  const settleObservedRequests = async (ms = settleMs) => {
    const end = Date.now() + ms;
    while (pending.size > 0) {
      const rem = end - Date.now();
      const hit =
        rem > 0 &&
        (await withTimeout(Promise.all([...pending]), rem)) !== TIMED_OUT;
      if (hit) continue;
      const urls = [...inFlight.keys()].map((r) => r.url()).join(", ");
      throw new Error(
        `Timed out waiting ${ms}ms for observed requests${urls ? `: ${urls}` : ""}`,
      );
    }
  };
  const check = async ({ requireDrift = true } = {}) => {
    try {
      await settleObservedRequests();
      for (const r of await Promise.all(rejections)) {
        expect(r.code, r.label).toBe(r.expected);
        if (!r.allow) continue;
        const i = errors.findIndex(
          (m) => m.location().url === r.url && !m.args().length,
        );
        if (i !== -1) errors.splice(i, 1);
      }
      if (requireDrift)
        expect(drift, "Expected a manual drift rollback rejection").toBe(false);
      expect(errors.map((m) => m.text())).toEqual([]);
      expect(pageErrors).toEqual([]);
    } finally {
      dispose();
    }
  };
  return Object.assign(check, { dispose, settleObservedRequests });
}

export async function runWithModelErrorObservation(
  page: Page,
  options: ObserveOpts,
  run: (ctx: {
    addCleanup: (name: string, task: CleanupTask) => void;
    settleObservedRequests: (ms?: number) => Promise<void>;
  }) => Promise<void>,
) {
  const cleanups: Array<[string, CleanupTask]> = [];
  const errs: Array<[string, unknown]> = [];
  let check: ReturnType<typeof observeModelErrors> | undefined;
  let unrouted = false;
  let checked = false;
  let primary: { error: unknown } | undefined;
  const unroute = () => page.unrouteAll?.({ behavior: "wait" });
  const runSafe = (name: string, task: CleanupTask) =>
    Promise.resolve()
      .then(task)
      .catch((e) => void errs.push([name, e]));
  try {
    const obs = observeModelErrors(page, options);
    check = obs;
    await run({
      addCleanup: (name, task) => cleanups.push([name, task]),
      settleObservedRequests: (ms) => obs.settleObservedRequests(ms),
    });
    unrouted = true;
    await unroute();
    checked = true;
    await obs();
  } catch (error) {
    primary = { error };
  } finally {
    if (check && !unrouted) await runSafe("page.unrouteAll", unroute);
    if (check && !checked) {
      const obs = check;
      await runSafe("modelErrorObserver", () => obs({ requireDrift: false }));
    }
    check?.dispose();
    for (const [name, task] of cleanups) await runSafe(name, task);
  }
  if (errs.length) {
    const msg = errs.map(([n, e]) => `${n}: ${errMsg(e)}`).join("; ");
    if (!primary)
      throw new Error(`Cleanup failed: ${msg}`, { cause: errs[0]![1] });
    const err = primary.error;
    if (err instanceof Error) err.message += `\n[cleanup errors: ${msg}]`;
    throw err instanceof Error
      ? err
      : new Error(`${errMsg(err)}\n[cleanup errors: ${msg}]`, { cause: err });
  }
  if (primary) throw primary.error;
}

export function waitForComposerPrivacyShield(page: Page) {
  return page
    .locator('[data-composer-privacy-shield-trigger="true"]')
    .waitFor({ state: "attached" });
}

export async function navigateAndAwaitEnterprise(
  page: Page,
  tenantId: string,
  targetUrl: string,
  {
    includeStatus = false,
    policyCount,
    requirePolicy = false,
    settleObservedRequests,
    timeoutMs = 15_000,
    waitForReady,
  }: {
    includeStatus?: boolean;
    policyCount?: number;
    requirePolicy?: boolean;
    settleObservedRequests: () => Promise<void>;
    timeoutMs?: number;
    waitForReady?: () => Promise<void>;
  },
  navigate: () => Promise<unknown>,
) {
  await settleObservedRequests();
  const beforeNoHash = stripHash(page.url());
  const resolvedTarget = new URL(targetUrl, page.url());
  const targetNoHash = stripHash(resolvedTarget.href);
  const remaining = new Map<string, number>();
  const addExpected = (path: string, count: number) => {
    if (count > 0) remaining.set(path, (remaining.get(path) ?? 0) + count);
  };
  if (includeStatus) {
    addExpected(`/v0/tenants/${tenantId}/enterprise/status`, 1);
  }
  const expectedPolicyCount =
    policyCount ??
    (isLocalHost(resolvedTarget.hostname) ? 1 : 0) + (requirePolicy ? 1 : 0);
  addExpected(
    `/v0/tenants/${tenantId}/enterprise/security-policy`,
    expectedPolicyCount,
  );
  if (remaining.size === 0) {
    await navigate();
    if (waitForReady) {
      await waitForReady();
      await settleObservedRequests();
    }
    return;
  }

  const mainFrame = page.mainFrame();
  const navChain = new Set<Request>();
  const postCommitRequests = new WeakSet<Request>();
  let latestNavReq: Request | null = null;
  let expectedCommitUrl: string | null = null;
  let expectedHash = resolvedTarget.hash;
  let committed = false;
  let resolveMatched!: () => void;
  const allMatched = new Promise<void>((resolve) => {
    resolveMatched = resolve;
  });

  const onRequest = (req: Request) => {
    if (!committed && req.isNavigationRequest() && req.frame() === mainFrame) {
      const prev = prevReq(req);
      const reqNoHash = stripHash(req.url());
      if (
        (navChain.size === 0 && reqNoHash === targetNoHash) ||
        (prev !== null && navChain.has(prev))
      ) {
        navChain.add(req);
        latestNavReq = req;
        expectedCommitUrl = reqNoHash;
      }
    }
    if (committed) postCommitRequests.add(req);
  };
  const onRequestFailed = (req: Request) => {
    if (req !== latestNavReq) return;
    navChain.clear();
    latestNavReq = null;
    expectedCommitUrl = null;
    expectedHash = resolvedTarget.hash;
  };
  const onFrameNavigated = (frame: Frame) => {
    if (
      committed ||
      frame !== mainFrame ||
      navChain.size === 0 ||
      expectedCommitUrl === null
    ) {
      return;
    }
    const frameUrl = frame.url();
    if (stripHash(frameUrl) !== expectedCommitUrl) return;
    if (expectedCommitUrl === beforeNoHash) {
      if ((URL.parse(frameUrl)?.hash ?? "") !== expectedHash) return;
    }
    committed = true;
  };
  const onResponse = (res: Response) => {
    const req = res.request();
    const status = res.status();
    if (!committed && status >= 300 && status < 400 && navChain.has(req)) {
      const headers = typeof res.headers === "function" ? res.headers() : {};
      const locKey = Object.keys(headers).find(
        (k) => k.toLowerCase() === "location",
      );
      const loc = locKey ? headers[locKey] : undefined;
      if (loc) {
        const locUrl = URL.parse(loc, res.url());
        if (locUrl && loc.includes("#")) expectedHash = locUrl.hash;
      }
    }
    if (!postCommitRequests.has(req) || req.method() !== "GET") return;
    const p = pathOf(res.url());
    const left = remaining.get(p);
    if (left === undefined) return;
    if (left <= 1) remaining.delete(p);
    else remaining.set(p, left - 1);
    if (remaining.size === 0) resolveMatched();
  };

  let timer: ReturnType<typeof setTimeout> | undefined;
  const waitForMatched = async () => {
    if (remaining.size === 0) return;
    try {
      const timedOut = await Promise.race([
        allMatched.then(() => false),
        new Promise<boolean>((resolve) => {
          timer = setTimeout(() => resolve(true), timeoutMs);
        }),
      ]);
      if (timedOut) {
        const missing = [...remaining.entries()]
          .map(([p, n]) => (n > 1 ? `${p} (x${n})` : p))
          .join(", ");
        throw new Error(
          `Timed out after ${timeoutMs}ms waiting for post-commit enterprise responses: ${missing}`,
        );
      }
    } finally {
      clearTimeout(timer);
    }
  };
  try {
    page.on("request", onRequest);
    page.on("requestfailed", onRequestFailed);
    page.on("framenavigated", onFrameNavigated);
    page.on("response", onResponse);
    await navigate();
    if (waitForReady) {
      await Promise.all([waitForMatched(), waitForReady()]);
      await settleObservedRequests();
    } else {
      await waitForMatched();
    }
  } finally {
    clearTimeout(timer);
    page.off("request", onRequest);
    page.off("requestfailed", onRequestFailed);
    page.off("framenavigated", onFrameNavigated);
    page.off("response", onResponse);
  }
}

export async function runAndAwaitResponse(
  page: Page,
  predicate: (response: Response) => boolean,
  action: () => Promise<unknown>,
  {
    count = 1,
    description = "matching response",
    settleObservedRequests,
    timeoutMs = 15_000,
    waitForReady,
  }: {
    count?: number;
    description?: string;
    settleObservedRequests?: () => Promise<void>;
    timeoutMs?: number;
    waitForReady?: () => Promise<void>;
  } = {},
): Promise<Response[]> {
  if (count <= 0) {
    await action();
    if (waitForReady) {
      await waitForReady();
      await settleObservedRequests?.();
    }
    return [];
  }
  const matched: Response[] = [];
  let resolveMatched!: (responses: Response[]) => void;
  const matchedPromise = new Promise<Response[]>((resolve) => {
    resolveMatched = resolve;
  });
  const onResponse = (res: Response) => {
    if (matched.length >= count) return;
    try {
      if (!predicate(res)) return;
    } catch {
      return;
    }
    matched.push(res);
    if (matched.length === count) resolveMatched(matched);
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const waitForMatched = async (): Promise<Response[]> => {
    if (matched.length >= count) return matched;
    try {
      const result = await Promise.race([
        matchedPromise,
        new Promise<typeof TIMED_OUT>((resolve) => {
          timer = setTimeout(resolve, timeoutMs, TIMED_OUT);
        }),
      ]);
      if (result === TIMED_OUT) {
        throw new Error(
          `Timed out after ${timeoutMs}ms waiting for ${description} (${matched.length}/${count})`,
        );
      }
      return result;
    } finally {
      clearTimeout(timer);
    }
  };
  try {
    page.on("response", onResponse);
    await action();
    let result: Response[];
    if (waitForReady) {
      [result] = await Promise.all([waitForMatched(), waitForReady()]);
      await settleObservedRequests?.();
    } else {
      result = await waitForMatched();
    }
    return result;
  } finally {
    clearTimeout(timer);
    page.off("response", onResponse);
  }
}
