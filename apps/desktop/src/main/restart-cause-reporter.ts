import type { components } from "@linger/wire-contracts/teamhub-public/types";

import type { Logger } from "./log.js";

type Schemas = components["schemas"];
type RestartResumeShutdownHintCause = Schemas["RestartResumeShutdownHintCause"];
type RestartResumeShutdownHintRequest =
  Schemas["RestartResumeShutdownHintRequest"];

const DEFAULT_TIMEOUT_MS = 1_200;

export type DesktopShutdownHintCause = RestartResumeShutdownHintCause;

export interface DesktopShutdownConfigSnapshot {
  readonly serverUrl?: string;
  readonly tenantId?: string;
  readonly computerId?: string;
}

export interface DesktopShutdownConfigSource {
  get(): DesktopShutdownConfigSnapshot;
}

export interface DesktopShutdownLifecycleSource {
  shouldDetachDaemonOnUpdate(): boolean;
}

export interface ReportDesktopShutdownCauseOptions {
  readonly serverUrl: string | undefined;
  readonly tenantId: string | undefined;
  readonly computerId?: string | undefined;
  readonly cause: DesktopShutdownHintCause;
  // Session cookie header of the signed-in web session. Never logged.
  readonly sessionCookie: (serverUrl: string) => Promise<string | undefined>;
  readonly log: Pick<Logger, "info" | "warn">;
  readonly fetchImpl?: typeof fetch;
  readonly timeoutMs?: number;
}

export interface ResolveShutdownHintInput {
  readonly stopReason: "quit" | "update";
  readonly detachDaemonOnUpdate: boolean;
  readonly forceSwitchUpdate?: boolean;
}

/**
 * Resolves the structured L2 restart-resume shutdown cause hint for Desktop
 * teardown. Returns `null` on the L1 zero-interrupt update path
 * (`stopReason === "update" && detachDaemonOnUpdate === true`) so L1 live
 * Daemon detachment stays completely untouched.
 */
export function resolveDesktopShutdownHintCause(
  input: ResolveShutdownHintInput,
): DesktopShutdownHintCause | null {
  if (input.forceSwitchUpdate) {
    return "force_switch_update";
  }
  if (input.stopReason === "quit") {
    return "manual_quit";
  }
  if (input.stopReason === "update") {
    return input.detachDaemonOnUpdate ? null : "clean_restart_update";
  }
  return null;
}

/**
 * Best-effort reports a structured Desktop shutdown cause hint to TeamHub
 * before teardown. Strictly bounded by a short timeout and completely
 * fail-safe so quit/update latency is never blocked.
 */
export async function reportDesktopShutdownCause(
  options: ReportDesktopShutdownCauseOptions,
): Promise<boolean> {
  const { serverUrl, tenantId, computerId, cause } = options;
  if (!serverUrl || !tenantId) {
    return false;
  }
  const fetchFn = options.fetchImpl ?? fetch;
  const rawTimeout = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const timeoutMs =
    Number.isFinite(rawTimeout) && rawTimeout >= 0
      ? Math.min(DEFAULT_TIMEOUT_MS, Math.round(rawTimeout))
      : DEFAULT_TIMEOUT_MS;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  try {
    const cookie = await options.sessionCookie(serverUrl);
    if (!cookie) {
      return false;
    }
    const base = serverUrl.replace(/\/+$/u, "");
    const payload: RestartResumeShutdownHintRequest = {
      cause,
      ...(computerId ? { computer_id: computerId } : {}),
    };
    const response = await fetchFn(
      `${base}/v1/tenants/${encodeURIComponent(tenantId)}/restart-resume-shutdown-hint`,
      {
        method: "POST",
        headers: {
          Accept: "application/json",
          "Content-Type": "application/json",
          Cookie: cookie,
        },
        body: JSON.stringify(payload),
        signal: controller.signal,
      },
    );
    if (!response.ok) {
      options.log.warn("desktop.restart_shutdown_hint_rejected", {
        cause,
        status: response.status,
      });
      return false;
    }
    options.log.info("desktop.restart_shutdown_hint_reported", { cause });
    return true;
  } catch (error) {
    options.log.warn("desktop.restart_shutdown_hint_failed", {
      cause,
      error: error instanceof Error ? error.message : String(error),
    });
    return false;
  } finally {
    clearTimeout(timer);
  }
}

export function createQuitShutdownCauseReporter(
  config: DesktopShutdownConfigSource,
  sessionCookie: (serverUrl: string) => Promise<string | undefined>,
  lifecycle: DesktopShutdownLifecycleSource,
  log: Pick<Logger, "info" | "warn">,
  fetchImpl?: typeof fetch,
): (
  context: { readonly stopReason: "quit" | "update" },
  budgetMs?: number,
) => Promise<void> {
  return async (context, budgetMs) => {
    const cause = resolveDesktopShutdownHintCause({
      stopReason: context.stopReason,
      detachDaemonOnUpdate: lifecycle.shouldDetachDaemonOnUpdate(),
    });
    if (!cause) return;
    const current = config.get();
    await reportDesktopShutdownCause({
      serverUrl: current.serverUrl,
      tenantId: current.tenantId,
      computerId: current.computerId,
      cause,
      sessionCookie,
      log,
      ...(fetchImpl ? { fetchImpl } : {}),
      ...(budgetMs !== undefined ? { timeoutMs: budgetMs } : {}),
    });
  };
}

export async function reportForceSwitchShutdownCause(
  config: DesktopShutdownConfigSource,
  sessionCookie: (serverUrl: string) => Promise<string | undefined>,
  log: Pick<Logger, "info" | "warn">,
  fetchImpl?: typeof fetch,
): Promise<boolean> {
  const current = config.get();
  return reportDesktopShutdownCause({
    serverUrl: current.serverUrl,
    tenantId: current.tenantId,
    computerId: current.computerId,
    cause: "force_switch_update",
    sessionCookie,
    log,
    ...(fetchImpl ? { fetchImpl } : {}),
  });
}

export const forQuit = createQuitShutdownCauseReporter;
export const reportForceSwitch = reportForceSwitchShutdownCause;
