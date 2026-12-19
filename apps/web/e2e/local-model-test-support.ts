import type { components } from "@linger/wire-contracts/teamhub-public/types";
import { expect, type ConsoleMessage, type Page } from "@playwright/test";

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

// Chromium logs HTTP rejections as console errors with no JS arguments.
// Reconcile each with an actual response and a typed error code. An app
// console.error, an extra rejection or a server failure must still fail.
export function observeModelErrors(page: Page, { drift = false } = {}) {
  const errors: ConsoleMessage[] = [];
  const rejections: Promise<{ url: string; code: string; expected: string }>[] =
    [];
  let login = true;
  page.on("console", (message) => {
    if (message.type() === "error") errors.push(message);
  });
  page.on("response", (response) => {
    const url = response.url();
    const path = new URL(url).pathname;
    const method = response.request().method();
    if (path === "/v0/session" && response.ok()) login = false;
    let expected: string;
    if (
      login &&
      method === "GET" &&
      path === "/v0/session" &&
      response.status() === 401
    ) {
      login = false;
      expected = "UNAUTHENTICATED";
    } else if (
      method === "GET" &&
      /^\/v0\/tenants\/[^/]+\/enterprise\/(status|security-policy)$/.test(
        path,
      ) &&
      response.status() === 404
    ) {
      expected = "ENTERPRISE_MODE_DISABLED";
    } else if (
      drift &&
      method === "POST" &&
      path.endsWith("/local-health/rollback") &&
      response.status() === 409
    ) {
      drift = false;
      expected = "MANUAL_DRIFT_DETECTED";
    } else return;
    rejections.push(
      response
        .json()
        .then((body) => ({ url, expected, code: body.error.code }))
        .catch(() => ({ url, expected, code: "unreadable" })),
    );
  });
  return async () => {
    for (const { url, code, expected } of await Promise.all(rejections)) {
      expect(code, new URL(url).pathname).toBe(expected);
      const index = errors.findIndex(
        (message) =>
          message.location().url === url && message.args().length === 0,
      );
      if (index !== -1) errors.splice(index, 1);
    }
    expect(drift, "Expected a manual drift rollback rejection").toBe(false);
    expect(errors.map((message) => message.text())).toEqual([]);
  };
}
