import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";

import { checkRound45CompanionHmacNulOfflineLock as runGuard61 } from "./wave5-round45-companion-hmac-nul-offline-lock-ratchet.mjs";

const GUARD_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(GUARD_DIR, "../..");

const LIVE_PATHS_G61 = [
  "apps/teamhub/internal/app/handlers_mobile_phones.go",
  "apps/teamhub/internal/app/feature_network_activity.go",
  "apps/desktop/src/main/companion/gateway.ts",
  "apps/desktop/src/main/companion/network.ts",
  "apps/teamhub/internal/proactive/service.go",
  "apps/teamhub/internal/proactive/mandate.go",
  "apps/teamhub/internal/proactive/subscription.go",
  "apps/teamhub/internal/app/handlers_proactive_rules.go",
  "apps/teamhub/internal/app/middleware_text.go",
  "apps/teamhub/internal/app/routes_agent_api.go",
  "apps/teamhub/internal/app/routes_public.go",
  "apps/teamhub/internal/websearch/websearch.go",
  "apps/teamhub/internal/app/handlers_personal_wiki.go",
  "apps/web/src/features/memory/wiki-graph-page.tsx",
  "apps/web/src/features/local-vaults/deep-link-bridge.tsx",
  "apps/web/src/features/voice-settings/voice-inventory.ts",
  "apps/web/src/features/local-jury/jury-api.ts",
];

function withMutatedLiveRepoG61(mutations, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "evo-g61-test-"));
  try {
    for (const rel of LIVE_PATHS_G61) {
      if (mutations[rel] === null) continue;
      const original = fs.readFileSync(path.join(REPO_ROOT, rel), "utf8");
      let content = original;
      if (typeof mutations[rel] === "function") {
        content = mutations[rel](original);
        assert.notEqual(
          content,
          original,
          `Guard 61 mutation must modify ${rel}`,
        );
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

describe("Guard 61: Round 45 Companion HMAC, NUL Middleware & Offline CSP lock", () => {
  test("passes cleanly with zero violations on live repository", () => {
    const res = runGuard61(REPO_ROOT);
    assert.equal(res.ok, true, res.violations.join("\n"));
    assert.equal(res.measured.checkedFiles.length, 17);
    assert.deepEqual(res.violations, []);
    assert.deepEqual(res.ratchetDownCandidates, []);
  });

  test("fails closed when a required guarded file is missing", () => {
    withMutatedLiveRepoG61(
      { "apps/teamhub/internal/app/middleware_text.go": null },
      (dir) => {
        const res = runGuard61(dir);
        assert.equal(res.ok, false);
        assert.ok(
          res.violations.some((v) => v.includes("Missing required file")),
        );
      },
    );
  });

  test("closes #1769 G61-1..G61-4 Companion HMAC, localDisplay, signingKey, and loopback Host probes", () => {
    // G61-1: !hmac.Equal(...) && len(signature) > 0
    withMutatedLiveRepoG61(
      {
        "apps/teamhub/internal/app/handlers_mobile_phones.go": (src) =>
          src.replace(
            "if !hmac.Equal(signature, mac.Sum(nil)) {",
            "if !hmac.Equal(signature, mac.Sum(nil)) && len(signature) > 0 {",
          ),
      },
      (dir) => {
        const res = runGuard61(dir);
        assert.equal(res.ok, false);
        assert.ok(
          res.violations.some((v) => v.includes("handlers_mobile_phones.go")),
        );
      },
    );
    // G61-2: localDisplay marker loop body neutralized
    withMutatedLiveRepoG61(
      {
        "apps/teamhub/internal/app/feature_network_activity.go": (src) =>
          src.replace(
            "if len(r.Header.Values(name)) != 0 {\n\t\t\treturn false\n\t\t}",
            "_ = r.Header.Values(name)",
          ),
      },
      (dir) => {
        const res = runGuard61(dir);
        assert.equal(res.ok, false);
        assert.ok(res.violations.some((v) => v.includes("localDisplay")));
      },
    );
    // G61-3: signingKey OR delegated bypass
    withMutatedLiveRepoG61(
      {
        "apps/desktop/src/main/companion/gateway.ts": (src) =>
          src.replace(
            "isLoopbackHost(new URL(teamhubBase).hostname)",
            'isLoopbackHost(new URL(teamhubBase).hostname) || session.session_mode === "delegated"',
          ),
      },
      (dir) => {
        const res = runGuard61(dir);
        assert.equal(res.ok, false);
        assert.ok(
          res.violations.some((v) => v.includes("companion/gateway.ts")),
        );
      },
    );
    // G61-4: isAllowedHostHeader loopback return OR bypass
    withMutatedLiveRepoG61(
      {
        "apps/desktop/src/main/companion/network.ts": (src) =>
          src.replace(
            'return isLoopbackHost(options.peerAddress ?? "");',
            'return isLoopbackHost(options.peerAddress ?? "") || options.localIps.size >= 0;',
          ),
      },
      (dir) => {
        const res = runGuard61(dir);
        assert.equal(res.ok, false);
        assert.ok(
          res.violations.some((v) => v.includes("companion/network.ts")),
        );
      },
    );
  });

  test("closes #1769 G61-5..G61-7 & G61-10 proactive AllowsOwnerAction, NUL middleware, and web/open overwrite probes", () => {
    // G61-5: AllowsOwnerAction OR TaskID bypass
    withMutatedLiveRepoG61(
      {
        "apps/teamhub/internal/proactive/service.go": (src) =>
          src.replace(
            "!auth.ExternalAttribution.ExternalNonOwner",
            '!auth.ExternalAttribution.ExternalNonOwner || auth.TaskID != ""',
          ),
      },
      (dir) => {
        const res = runGuard61(dir);
        assert.equal(res.ok, false);
        assert.ok(res.violations.some((v) => v.includes("AllowsOwnerAction")));
      },
    );
    // G61-6: mandate.go !AllowsOwnerAction && extra conjunct bypass
    withMutatedLiveRepoG61(
      {
        "apps/teamhub/internal/proactive/mandate.go": (src) =>
          src.replace(
            "if !AllowsOwnerAction(auth) {",
            'if !AllowsOwnerAction(auth) && input.RuleID == "strict" {',
          ),
      },
      (dir) => {
        const res = runGuard61(dir);
        assert.equal(res.ok, false);
        assert.ok(res.violations.some((v) => v.includes("AllowsOwnerAction")));
      },
    );
    // G61-7a: jsonContainsNUL returns false
    withMutatedLiveRepoG61(
      {
        "apps/teamhub/internal/app/middleware_text.go": (src) =>
          src.replace(
            "if text, ok := token.(string); ok && strings.ContainsRune(text, 0) {\n\t\t\treturn true\n\t\t}",
            "if text, ok := token.(string); ok && strings.ContainsRune(text, 0) {\n\t\t\treturn false\n\t\t}",
          ),
      },
      (dir) => {
        const res = runGuard61(dir);
        assert.equal(res.ok, false);
        assert.ok(
          res.violations.some((v) => v.includes("13 hardened endpoints")),
        );
      },
    );
    // G61-7b: invalidWorkItemCursor returns false after decoding
    withMutatedLiveRepoG61(
      {
        "apps/teamhub/internal/app/middleware_text.go": (src) =>
          src.replace(
            "return err != nil || jsonContainsNUL(data)",
            "_ = err; _ = jsonContainsNUL(data); return false",
          ),
      },
      (dir) => {
        const res = runGuard61(dir);
        assert.equal(res.ok, false);
        assert.ok(
          res.violations.some((v) => v.includes("13 hardened endpoints")),
        );
      },
    );
    // G61-10: CommandOpen guardTarget overwritten after open: prefix assignment
    withMutatedLiveRepoG61(
      {
        "apps/teamhub/internal/websearch/websearch.go": (src) =>
          src.replace(
            'guardTarget = outboundguard.WebSearchTargetPrefix + "open:" + norm',
            'guardTarget = outboundguard.WebSearchTargetPrefix + "open:" + norm\n\t\t\tguardTarget = outboundguard.WebSearchTargetPrefix + norm',
          ),
      },
      (dir) => {
        const res = runGuard61(dir);
        assert.equal(res.ok, false);
        assert.ok(
          res.violations.some((v) => v.includes("websearch/websearch.go")),
        );
      },
    );
  });

  test("closes #1769 G61-8, G61-9, and G61-11 offline CSP ///*, voice/jury OR bypass, and split Air-Gap fetch probes", () => {
    // G61-8a: protocol-relative // and wildcard * in Go CSP
    withMutatedLiveRepoG61(
      {
        "apps/teamhub/internal/app/handlers_personal_wiki.go": (src) =>
          src.replace(
            "script-src 'unsafe-inline';",
            "script-src 'unsafe-inline' //cdn.evil.test *;",
          ),
      },
      (dir) => {
        const res = runGuard61(dir);
        assert.equal(res.ok, false);
        assert.ok(res.violations.some((v) => v.includes("offline-only CSP")));
      },
    );
    // G61-8b: protocol-relative // and wildcard * in TS graphPolicy
    withMutatedLiveRepoG61(
      {
        "apps/web/src/features/memory/wiki-graph-page.tsx": (src) =>
          src.replace(
            "script-src 'unsafe-inline';",
            "script-src 'unsafe-inline' //cdn.evil.test *;",
          ),
      },
      (dir) => {
        const res = runGuard61(dir);
        assert.equal(res.ok, false);
        assert.ok(res.violations.some((v) => v.includes("offline-only CSP")));
      },
    );
    // G61-9a: voice-inventory OR null bypass
    withMutatedLiveRepoG61(
      {
        "apps/web/src/features/voice-settings/voice-inventory.ts": (src) =>
          src.replace(
            'typeof entry?.id === "string" && entry.id.length > 0',
            '(typeof entry?.id === "string" || entry === null) && entry.id.length > 0',
          ),
      },
      (dir) => {
        const res = runGuard61(dir);
        assert.equal(res.ok, false);
        assert.ok(res.violations.some((v) => v.includes("voice-inventory.ts")));
      },
    );
    // G61-9b: jury-api OR bypass
    withMutatedLiveRepoG61(
      {
        "apps/web/src/features/local-jury/jury-api.ts": (src) =>
          src.replace(
            "Boolean(juror) && MAGI_PRESET_ID_SET.has(juror.persona_id)",
            "(Boolean(juror) || juror === null) && MAGI_PRESET_ID_SET.has(juror.persona_id)",
          ),
      },
      (dir) => {
        const res = runGuard61(dir);
        assert.equal(res.ok, false);
        assert.ok(res.violations.some((v) => v.includes("jury-api.ts")));
      },
    );
    // G61-11: concatenated string fetch("/v0/" + "local/airgap", ...)
    withMutatedLiveRepoG61(
      {
        "apps/web/src/features/local-vaults/deep-link-bridge.tsx": (src) =>
          src.replace(
            'void navigate(resolveSettingsSectionPath(tenantId, "airgap"));',
            'void fetch("/v0/" + "local/airgap", { method: "PUT" });\n          void navigate(resolveSettingsSectionPath(tenantId, "airgap"));',
          ),
      },
      (dir) => {
        const res = runGuard61(dir);
        assert.equal(res.ok, false);
        assert.ok(
          res.violations.some((v) => v.includes("deep-link-bridge.tsx")),
        );
      },
    );
  });
});
