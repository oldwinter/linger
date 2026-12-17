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

  test("catches Companion HMAC drop, localDisplay loop bypass, signingKey OR bypass, and loopback host bypass (#1727)", () => {
    withMutatedLiveRepoG61(
      {
        "apps/teamhub/internal/app/handlers_mobile_phones.go": (src) =>
          src.replace(
            "if !hmac.Equal(signature, mac.Sum(nil)) {",
            "if !hmac.Equal(signature, mac.Sum(nil)) && false {",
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
    withMutatedLiveRepoG61(
      {
        "apps/teamhub/internal/app/feature_network_activity.go": (src) =>
          src.replace(
            "if len(r.Header.Values(name)) != 0 {\n\t\t\treturn false\n\t\t}",
            "if len(r.Header.Values(name)) != 0 {\n\t\t\t_ = name\n\t\t}",
          ),
      },
      (dir) => {
        const res = runGuard61(dir);
        assert.equal(res.ok, false);
        assert.ok(res.violations.some((v) => v.includes("localDisplay")));
      },
    );
    withMutatedLiveRepoG61(
      {
        "apps/desktop/src/main/companion/gateway.ts": (src) =>
          src.replace(
            "isLoopbackHost(new URL(teamhubBase).hostname)",
            "(isLoopbackHost(new URL(teamhubBase).hostname) || true)",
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
    withMutatedLiveRepoG61(
      {
        "apps/desktop/src/main/companion/network.ts": (src) =>
          src.replace(
            'return isLoopbackHost(options.peerAddress ?? "");',
            "return true;",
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

  test("catches proactive AllowsOwnerAction OR bypass, jsonContainsNUL bypass, NUL route unwiring, and web/open breaker regression (#1728, #1729)", () => {
    withMutatedLiveRepoG61(
      {
        "apps/teamhub/internal/proactive/service.go": (src) =>
          src.replace(
            "!auth.ExternalAttribution.ExternalNonOwner",
            "!auth.ExternalAttribution.ExternalNonOwner || true",
          ),
      },
      (dir) => {
        const res = runGuard61(dir);
        assert.equal(res.ok, false);
        assert.ok(res.violations.some((v) => v.includes("AllowsOwnerAction")));
      },
    );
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
    withMutatedLiveRepoG61(
      {
        "apps/teamhub/internal/app/routes_public.go": (src) =>
          src.replace(
            'route(http.MethodGet, "/v0/rooms/:roomId/work-items", httpapi.ListRoomWorkItemsParams{}, a.validateWorkItemCursor, session, a.listRoomWorkItems)',
            'route(http.MethodGet, "/v0/rooms/:roomId/work-items", httpapi.ListRoomWorkItemsParams{}, session, a.listRoomWorkItems)',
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
    withMutatedLiveRepoG61(
      {
        "apps/teamhub/internal/websearch/websearch.go": (src) =>
          src.replace(
            'guardTarget = outboundguard.WebSearchTargetPrefix + "open:" + norm',
            "guardTarget = norm",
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

  test("catches offline Wiki graph CDN re-introduction, Air-Gap auto-toggle or confirmation drop, and voice/jury null guard drops (#1733, #1734, #1742)", () => {
    withMutatedLiveRepoG61(
      {
        "apps/teamhub/internal/app/handlers_personal_wiki.go": (src) =>
          src.replace(
            "script-src 'unsafe-inline';",
            "script-src 'unsafe-inline' https://cdn.jsdelivr.net;",
          ),
      },
      (dir) => {
        const res = runGuard61(dir);
        assert.equal(res.ok, false);
        assert.ok(res.violations.some((v) => v.includes("offline-only CSP")));
      },
    );
    withMutatedLiveRepoG61(
      {
        "apps/web/src/features/local-vaults/deep-link-bridge.tsx": (src) =>
          src.replace(
            'void navigate(resolveSettingsSectionPath(tenantId, "airgap"));',
            'void fetch("/v0/local/airgap", { method: "PUT" });',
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
    withMutatedLiveRepoG61(
      {
        "apps/web/src/features/local-vaults/deep-link-bridge.tsx": (src) =>
          src.replace('event.action === "toggle"', "false"),
      },
      (dir) => {
        const res = runGuard61(dir);
        assert.equal(res.ok, false);
        assert.ok(
          res.violations.some((v) => v.includes("deep-link-bridge.tsx")),
        );
      },
    );
    withMutatedLiveRepoG61(
      {
        "apps/web/src/features/voice-settings/voice-inventory.ts": (src) =>
          src.replace(
            'typeof entry?.id === "string" && entry.id.length > 0',
            "entry.id.length > 0",
          ),
      },
      (dir) => {
        const res = runGuard61(dir);
        assert.equal(res.ok, false);
        assert.ok(res.violations.some((v) => v.includes("voice-inventory.ts")));
      },
    );
  });
});
