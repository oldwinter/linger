import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";

import { checkRound43WebAccessAuthAndRRuleLock as runGuard59 } from "./wave5-round43-webaccess-auth-rrule-lock-ratchet.mjs";

const GUARD_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(GUARD_DIR, "../..");

const LIVE_PATHS_G59 = [
  "apps/computer/local-daemon/internal/linger/webaccess/public_proxy.go",
  "apps/computer/local-daemon/internal/linger/webaccess/free_sources.go",
  "apps/computer/local-daemon/internal/linger/webaccess/network.go",
  "apps/computer/local-daemon/internal/linger/webaccess/login_window.go",
  "apps/computer/local-daemon/internal/linger/webaccess/bridge.go",
  "apps/computer/local-daemon/internal/linger/webaccess/budgets.go",
  "apps/chrome-extension/src/cdp-policy.ts",
  "apps/chrome-extension/src/client-session.ts",
  "apps/chrome-extension/src/owned-tab.ts",
  "apps/teamhub-cli/src/web-daemon-client.ts",
  "apps/teamhub/internal/app/contract_server_agent_web_search.go",
  "apps/teamhub/internal/app/feature_web_search.go",
  "apps/teamhub/internal/typedcard/decision_web_site_auth.go",
  "apps/teamhub/internal/reminder/event_upgrade.go",
  "apps/teamhub/internal/reminder/rrule_advance.go",
  "mobile/corebridge/work_routine_actions.go",
  "mobile/android/app/src/main/kotlin/dev/oldwinter/lingerx/core/WorkRoutineP2Models.kt",
  "apps/web/src/features/wiki/wiki-document-links.ts",
  "apps/web/src/features/rooms/task-sidebar/routine-dialog-helpers.ts",
  "apps/web/src/features/rooms/task-sidebar/routine-event-rules.ts",
];

function withMutatedLiveRepo(mutations, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "evo-g59-test-"));
  try {
    for (const rel of LIVE_PATHS_G59) {
      if (mutations[rel] === null) continue;
      const original = fs.readFileSync(path.join(REPO_ROOT, rel), "utf8");
      let content = original;
      if (typeof mutations[rel] === "function") {
        content = mutations[rel](original);
        assert.notEqual(content, original, `expected mutation on ${rel}`);
      } else if (typeof mutations[rel] === "string") {
        content = mutations[rel];
      }
      const dst = path.join(dir, rel);
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.writeFileSync(dst, content, "utf8");
    }
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

describe("Guard 59: Round 43 WebAccess, Auth & RRULE zero-debt lock", () => {
  test("passes cleanly with zero violations on live repository", () => {
    const res = runGuard59(REPO_ROOT);
    assert.equal(res.ok, true, res.violations.join("\n"));
    assert.equal(res.measured.checkedFiles.length, 20);
    assert.deepEqual(res.violations, []);
    assert.deepEqual(res.ratchetDownCandidates, []);
  });

  test("fails closed when a required guarded file is missing", () => {
    withMutatedLiveRepo(
      { "apps/teamhub-cli/src/web-daemon-client.ts": null },
      (dir) => {
        const res = runGuard59(dir);
        assert.equal(res.ok, false);
        assert.ok(
          res.violations.some((v) => v.includes("Missing required file")),
        );
      },
    );
  });

  test("catches public_proxy port-22 CONNECT bypass and ServeHTTP auth drop (#1706)", () => {
    const rel =
      "apps/computer/local-daemon/internal/linger/webaccess/public_proxy.go";
    withMutatedLiveRepo(
      {
        [rel]: (src) =>
          src.replace('(port != "80" && port != "443")', '(port == "")'),
      },
      (dir) => {
        const res = runGuard59(dir);
        assert.equal(res.ok, false);
        assert.ok(
          res.violations.some((v) => v.includes("ports strictly to 80/443")),
        );
      },
    );
    withMutatedLiveRepo(
      {
        [rel]: (src) =>
          src.replace("if !p.authorize(r) {", "if false && !p.authorize(r) {"),
      },
      (dir) => {
        const res = runGuard59(dir);
        assert.equal(res.ok, false);
        assert.ok(res.violations.some((v) => v.includes("peer authorization")));
      },
    );
  });

  test("catches free_sources redirect SSRF re-enabling and network airgap bypass (#1706)", () => {
    const freeRel =
      "apps/computer/local-daemon/internal/linger/webaccess/free_sources.go";
    const netRel =
      "apps/computer/local-daemon/internal/linger/webaccess/network.go";
    withMutatedLiveRepo(
      {
        [freeRel]: (src) =>
          src.replace("return http.ErrUseLastResponse", "return nil"),
      },
      (dir) => {
        const res = runGuard59(dir);
        assert.equal(res.ok, false);
        assert.ok(res.violations.some((v) => v.includes("ErrUseLastResponse")));
      },
    );
    withMutatedLiveRepo(
      {
        [netRel]: (src) =>
          src.replace("return airgap.ErrBlocked", "return nil"),
      },
      (dir) => {
        const res = runGuard59(dir);
        assert.equal(res.ok, false);
        assert.ok(
          res.violations.some((v) => v.includes("air-gap fail-closed")),
        );
      },
    );
  });

  test("catches login_window ExternalNonOwner bypass, post-read budget, and windowTarget drop (#1707)", () => {
    const rel =
      "apps/computer/local-daemon/internal/linger/webaccess/login_window.go";
    withMutatedLiveRepo(
      {
        [rel]: (src) => src.replace("claims.ExternalNonOwner || ", ""),
      },
      (dir) => {
        const res = runGuard59(dir);
        assert.equal(res.ok, false);
        assert.ok(res.violations.some((v) => v.includes("tainted/sweep")));
      },
    );
    withMutatedLiveRepo(
      {
        [rel]: (src) =>
          src
            .replace(
              "taskUsed, dailyUsed, err := r.opts.Budgets.Consume(req.AgentID, taskKey, siteDomain)",
              "var taskUsed, dailyUsed int",
            )
            .replace(
              "finalURL, err := validateWindowSnapshotURLs(openCtx, snap)",
              "taskUsed, dailyUsed, err = r.opts.Budgets.Consume(req.AgentID, taskKey, siteDomain)\n\tfinalURL, err := validateWindowSnapshotURLs(openCtx, snap)",
            ),
      },
      (dir) => {
        const res = runGuard59(dir);
        assert.equal(res.ok, false);
        assert.ok(res.violations.some((v) => v.includes("BEFORE ReadWindow")));
      },
    );
    withMutatedLiveRepo(
      {
        [rel]: (src) =>
          src.replace(
            "else if windowTarget(req.URL) != windowTarget(finalURL) {",
            "else if false && windowTarget(req.URL) != windowTarget(finalURL) {",
          ),
      },
      (dir) => {
        const res = runGuard59(dir);
        assert.equal(res.ok, false);
        assert.ok(res.violations.some((v) => v.includes("windowTarget")));
      },
    );
  });

  test("catches bridge POST airgap drop and budgets task-cap/day-clear drop (#1706, #1707)", () => {
    const bridgeRel =
      "apps/computer/local-daemon/internal/linger/webaccess/bridge.go";
    const budgetsRel =
      "apps/computer/local-daemon/internal/linger/webaccess/budgets.go";
    withMutatedLiveRepo(
      {
        [bridgeRel]: (src) =>
          src.replace("if r.Method == http.MethodPost {", "if false {"),
      },
      (dir) => {
        const res = runGuard59(dir);
        assert.equal(res.ok, false);
        assert.ok(res.violations.some((v) => v.includes("bridge.go")));
      },
    );
    withMutatedLiveRepo(
      {
        [budgetsRel]: (src) => src.replace("clear(t.taskUsed)", ""),
      },
      (dir) => {
        const res = runGuard59(dir);
        assert.equal(res.ok, false);
        assert.ok(res.violations.some((v) => v.includes("budgets.go")));
      },
    );
  });

  test("catches extension CDP Fetch/ExtraInfo/flatten/attached bypasses (#1711)", () => {
    withMutatedLiveRepo(
      {
        "apps/chrome-extension/src/cdp-policy.ts": (src) =>
          src.replace('"Fetch.",', ""),
      },
      (dir) => {
        const res = runGuard59(dir);
        assert.equal(res.ok, false);
        assert.ok(
          res.violations.some((v) => v.includes("chrome-extension CDP")),
        );
      },
    );
    withMutatedLiveRepo(
      {
        "apps/chrome-extension/src/client-session.ts": (src) =>
          src.replace("{ exclude: true },", ""),
      },
      (dir) => {
        const res = runGuard59(dir);
        assert.equal(res.ok, false);
        assert.ok(
          res.violations.some((v) => v.includes("chrome-extension CDP")),
        );
      },
    );
    withMutatedLiveRepo(
      {
        "apps/chrome-extension/src/owned-tab.ts": (src) =>
          src.replace('method.endsWith("ExtraInfo")', "false"),
      },
      (dir) => {
        const res = runGuard59(dir);
        assert.equal(res.ok, false);
        assert.ok(
          res.violations.some((v) => v.includes("chrome-extension CDP")),
        );
      },
    );
  });

  test("catches CLI web-daemon-client fencing and O_NOFOLLOW bypasses (#1711)", () => {
    const rel = "apps/teamhub-cli/src/web-daemon-client.ts";
    withMutatedLiveRepo(
      {
        [rel]: (src) =>
          src.replace("wrapUntrustedData(data.text, fence)", "data.text"),
      },
      (dir) => {
        const res = runGuard59(dir);
        assert.equal(res.ok, false);
        assert.ok(
          res.violations.some((v) => v.includes("web-daemon-client.ts")),
        );
      },
    );
    withMutatedLiveRepo(
      {
        [rel]: (src) =>
          src.replace(
            "open(configPath, constants.O_RDONLY | constants.O_NOFOLLOW)",
            "void constants.O_NOFOLLOW;\n    handle = await open(configPath, constants.O_RDONLY)",
          ),
      },
      (dir) => {
        const res = runGuard59(dir);
        assert.equal(res.ok, false);
        assert.ok(res.violations.some((v) => v.includes("O_NOFOLLOW")));
      },
    );
  });

  test("catches TeamHub web-search policy, IDN punycode, and ReportSourceFailure regressions (#1708, #1709, #1688)", () => {
    withMutatedLiveRepo(
      {
        "apps/teamhub/internal/app/feature_web_search.go": (src) =>
          src.replace(
            "func (a *App) clearWebSearchDefault(c *gin.Context) {\n\tif !a.enforceEnterpriseWebSearchPolicy(c) {\n\t\treturn\n\t}",
            "func (a *App) clearWebSearchDefault(c *gin.Context) {",
          ),
      },
      (dir) => {
        const res = runGuard59(dir);
        assert.equal(res.ok, false);
        assert.ok(res.violations.some((v) => v.includes("all 5 web search")));
      },
    );
    withMutatedLiveRepo(
      {
        "apps/teamhub/internal/typedcard/decision_web_site_auth.go": (src) =>
          src.replace('strings.HasPrefix(label, "xn--")', "false"),
      },
      (dir) => {
        const res = runGuard59(dir);
        assert.equal(res.ok, false);
        assert.ok(res.violations.some((v) => v.includes("xn-- punycode")));
      },
    );
    withMutatedLiveRepo(
      {
        "apps/teamhub/internal/reminder/event_upgrade.go": (src) =>
          src.replace(
            "if authority.ActorID != record.CreatedByActorID && !record.TemplateRoutineKey.Valid {",
            "if bound && authority.ActorID != record.CreatedByActorID && !record.TemplateRoutineKey.Valid {",
          ),
      },
      (dir) => {
        const res = runGuard59(dir);
        assert.equal(res.ok, false);
        assert.ok(res.violations.some((v) => v.includes("not gated on bound")));
      },
    );
  });

  test("catches RRULE bound bloat, mobile span drop, Wiki // link, and Basic redaction regressions (#1712, #1710, #1713)", () => {
    withMutatedLiveRepo(
      {
        "apps/teamhub/internal/reminder/rrule_advance.go": (src) =>
          src.replace(
            "maxFilteredHourlyDays  = 16_384",
            "maxFilteredHourlyDays  = 999_999",
          ),
      },
      (dir) => {
        const res = runGuard59(dir);
        assert.equal(res.ok, false);
        assert.ok(res.violations.some((v) => v.includes("rrule_advance.go")));
      },
    );
    withMutatedLiveRepo(
      {
        "mobile/corebridge/work_routine_actions.go": (src) =>
          src.replace(
            'if cad.Kind == "rrule" && !validRoutineRRuleSpan(*cad.RRule) {',
            "if false {",
          ),
      },
      (dir) => {
        const res = runGuard59(dir);
        assert.equal(res.ok, false);
        assert.ok(res.violations.some((v) => v.includes("mobile CoreBridge")));
      },
    );
    withMutatedLiveRepo(
      {
        "apps/web/src/features/wiki/wiki-document-links.ts": (src) =>
          src.replace(
            "/^(?:#|\\/\\/|\\/t\\/|[a-z][a-z\\d+.-]*:)/i",
            "/^(?:#|\\t)/i",
          ),
      },
      (dir) => {
        const res = runGuard59(dir);
        assert.equal(res.ok, false);
        assert.ok(
          res.violations.some((v) => v.includes("wiki-document-links.ts")),
        );
      },
    );
    withMutatedLiveRepo(
      {
        "apps/web/src/features/rooms/task-sidebar/routine-dialog-helpers.ts": (
          src,
        ) =>
          src.replace(
            'return typeof raw === "string" ? redactProvisioningSecrets(raw.trim()) : "";',
            'redactProvisioningSecrets(raw ?? "");\n  return raw ?? "";',
          ),
      },
      (dir) => {
        const res = runGuard59(dir);
        assert.equal(res.ok, false);
        assert.ok(res.violations.some((v) => v.includes("Basic credentials")));
      },
    );
  });

  test("catches #1751 G59-1..5 public_proxy and login_window semantic regressions", () => {
    const proxyPath =
      "apps/computer/local-daemon/internal/linger/webaccess/public_proxy.go";
    const loginPath =
      "apps/computer/local-daemon/internal/linger/webaccess/login_window.go";
    // G59-1: inverted airgap.OnChange(enabled)
    withMutatedLiveRepo(
      {
        [proxyPath]: (src) =>
          src.replace(
            "if enabled {\n\t\t\tp.disconnect(false)",
            "if !enabled {\n\t\t\tp.disconnect(false)",
          ),
      },
      (dir) => assert.equal(runGuard59(dir).ok, false),
    );
    // G59-2: post-init transport.Proxy mutation
    withMutatedLiveRepo(
      {
        [proxyPath]: (src) =>
          src.replace(
            "p := &publicProxy{",
            "transport.Proxy = http.ProxyFromEnvironment\n\tp := &publicProxy{",
          ),
      },
      (dir) => assert.equal(runGuard59(dir).ok, false),
    );
    // G59-3: &&-weakened !p.authorize(r)
    withMutatedLiveRepo(
      {
        [proxyPath]: (src) =>
          src.replace(
            "if !p.authorize(r) {",
            'if !p.authorize(r) && r.Header.Get("X-Strict") != "" {',
          ),
      },
      (dir) => assert.equal(runGuard59(dir).ok, false),
    );
    // G59-4: discarded Budgets.Consume error
    withMutatedLiveRepo(
      {
        [loginPath]: (src) =>
          src.replace(
            "taskUsed, dailyUsed, err := r.opts.Budgets.Consume(req.AgentID, taskKey, siteDomain)\n\tif err != nil {\n\t\treturn LoginOpenResponse{}, err\n\t}",
            "taskUsed, dailyUsed, _ := r.opts.Budgets.Consume(req.AgentID, taskKey, siteDomain)",
          ),
      },
      (dir) => assert.equal(runGuard59(dir).ok, false),
    );
    // G59-5: &&-weakened decoded.TenantID != tenantID
    withMutatedLiveRepo(
      {
        [loginPath]: (src) =>
          src.replace(
            "if decoded.TenantID != tenantID {",
            'if decoded.TenantID != "" && decoded.TenantID != tenantID {',
          ),
      },
      (dir) => assert.equal(runGuard59(dir).ok, false),
    );
  });

  test("catches #1751 G59-6..8 CDP domains check, loopback hostname check, and 0o600 && weakening", () => {
    // G59-6: deleting BLOCKED_CDP_DOMAINS_LOWER.some(...) call site
    withMutatedLiveRepo(
      {
        "apps/chrome-extension/src/cdp-policy.ts": (src) =>
          src.replace(
            "BLOCKED_CDP_DOMAINS_LOWER.some((prefix) =>\n      normalizedMethod.startsWith(prefix),\n    ) ||",
            "",
          ),
      },
      (dir) => assert.equal(runGuard59(dir).ok, false),
    );
    // G59-7: deleting loopback hostname check from isLoopbackHttpURL
    withMutatedLiveRepo(
      {
        "apps/teamhub-cli/src/web-daemon-client.ts": (src) =>
          src.replace(
            '&&\n      (parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost")',
            "",
          ),
      },
      (dir) => assert.equal(runGuard59(dir).ok, false),
    );
    // G59-8: weakening uid || mode !== 0o600 to &&
    withMutatedLiveRepo(
      {
        "apps/teamhub-cli/src/web-daemon-client.ts": (src) =>
          src.replace(
            "(stat.uid !== process.getuid() || (stat.mode & 0o777) !== 0o600)",
            "(stat.uid !== process.getuid() && (stat.mode & 0o777) !== 0o600)",
          ),
      },
      (dir) => assert.equal(runGuard59(dir).ok, false),
    );
  });

  test("catches #1751 G59-9..13 action routing, enterprise discard, site auth, Kotlin bounds, and Basic noop", () => {
    // G59-9: routing sensitive case back to webSearchAction
    withMutatedLiveRepo(
      {
        "apps/teamhub/internal/app/contract_server_agent_web_search.go": (
          src,
        ) =>
          src.replace(
            'case *api.WebSiteAuthCheckRequest:\n\t\treturn "check_web_site_authorization"',
            'case *api.WebSiteAuthCheckRequest:\n\t\t_ = "check_web_site_authorization"\n\t\treturn webSearchAction',
          ),
      },
      (dir) => assert.equal(runGuard59(dir).ok, false),
    );
    // G59-10: discarding requireEnterpriseOrgAdmin and EnforceExternalCapability
    withMutatedLiveRepo(
      {
        "apps/teamhub/internal/app/feature_web_search.go": (src) =>
          src.replace(
            'if !a.requireEnterpriseServiceReady(c) || !a.requireEnterpriseOrgAdmin(c, "web_search_settings_denied", "Only administrators can change web search settings") {\n\t\treturn false\n\t}',
            '_ = a.requireEnterpriseOrgAdmin(c, "web_search_settings_denied", "Only administrators can change web search settings")',
          ),
      },
      (dir) => assert.equal(runGuard59(dir).ok, false),
    );
    withMutatedLiveRepo(
      {
        "apps/teamhub/internal/app/feature_web_search.go": (src) =>
          src
            .replace(
              "if err := a.enterprise.EnforceExternalCapability(",
              "_ = a.enterprise.EnforceExternalCapability(",
            )
            .replace(
              '); err != nil {\n\t\ta.writeEnterpriseError(c, "enforce enterprise web search policy", err)\n\t\treturn false\n\t}',
              ")",
            ),
      },
      (dir) => assert.equal(runGuard59(dir).ok, false),
    );
    // G59-11: dropping unicode.IsControl, parsed.User != nil, and weakening >= 0 to > len(host)
    withMutatedLiveRepo(
      {
        "apps/teamhub/internal/typedcard/decision_web_site_auth.go": (src) =>
          src.replace(" || strings.IndexFunc(raw, unicode.IsControl) >= 0", ""),
      },
      (dir) => assert.equal(runGuard59(dir).ok, false),
    );
    withMutatedLiveRepo(
      {
        "apps/teamhub/internal/typedcard/decision_web_site_auth.go": (src) =>
          src.replace("parsed.User != nil || ", ""),
      },
      (dir) => assert.equal(runGuard59(dir).ok, false),
    );
    withMutatedLiveRepo(
      {
        "apps/teamhub/internal/typedcard/decision_web_site_auth.go": (src) =>
          src.replace(
            "func(r rune) bool { return r >= utf8.RuneSelf }) >= 0",
            "func(r rune) bool { return r >= utf8.RuneSelf }) > len(host)",
          ),
      },
      (dir) => assert.equal(runGuard59(dir).ok, false),
    );
    // G59-12: Android maxSpanByFreq set to Int.MAX_VALUE
    withMutatedLiveRepo(
      {
        "mobile/android/app/src/main/kotlin/dev/oldwinter/lingerx/core/WorkRoutineP2Models.kt":
          (src) =>
            src.replace('"HOURLY" to 2_562_047', '"HOURLY" to Int.MAX_VALUE'),
      },
      (dir) => assert.equal(runGuard59(dir).ok, false),
    );
    // G59-13: BASIC_AUTH_INLINE_RE callback returning match verbatim
    withMutatedLiveRepo(
      {
        "apps/web/src/features/rooms/task-sidebar/routine-event-rules.ts": (
          src,
        ) =>
          src.replace(
            '? match.replace(/basic[ \\t]+.+$/iu, "[redacted]")',
            "? match",
          ),
      },
      (dir) => assert.equal(runGuard59(dir).ok, false),
    );
  });
});
