import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";

import { checkRound44P0MeshTaintDeadlockRatchet as runGuard60 } from "./wave5-round44-p0-mesh-taint-deadlock-ratchet.mjs";

const GUARD_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(GUARD_DIR, "../..");

const LIVE_PATHS_G60 = [
  "apps/web/static-host.mjs",
  "apps/desktop/src/main/mesh/gateway.ts",
  "apps/teamhub/internal/agentauth/action_policy.go",
  "apps/voice-runtime/src/capture-recorder.ts",
  "apps/desktop/src/main/point-chat/controller-helpers.ts",
  "apps/node-services/src/memory/graph/visualize.ts",
];

const ZERO_BASELINE = {
  round44_p0_mesh_taint_deadlock_legacy_gaps: [],
};

function withMutatedLiveRepoG60(mutations, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "evo-g60-test-"));
  try {
    for (const rel of LIVE_PATHS_G60) {
      if (mutations[rel] === null) continue;
      let content = fs.readFileSync(path.join(REPO_ROOT, rel), "utf8");
      if (typeof mutations[rel] === "function") {
        content = mutations[rel](content);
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

const FIX_STATIC_HOST = (src) =>
  src.replace(
    [
      "    const headers = {",
      "      ...request.headers,",
      "      host: target.host,",
      '      "x-forwarded-for": request.socket.remoteAddress ?? "",',
      "    };",
    ].join("\n"),
    [
      "    const headers = {};",
      "    for (const [k, v] of Object.entries(request.headers)) {",
      '      if (k.toLowerCase().startsWith("x-linger-")) continue;',
      "      headers[k] = v;",
      "    }",
      '    const priorXff = request.headers["x-forwarded-for"];',
      '    const peer = request.socket.remoteAddress ?? "";',
      "    headers.host = target.host;",
      '    headers["x-forwarded-for"] = priorXff ? `${priorXff}, ${peer}` : peer;',
    ].join("\n"),
  );

const FIX_MESH_GATEWAY = (src) =>
  src
    .replace(
      "const headers: http.OutgoingHttpHeaders = { ...req.headers };",
      [
        "const headers: http.OutgoingHttpHeaders = {};",
        "    for (const [k, v] of Object.entries(req.headers)) {",
        '      if (k.toLowerCase().startsWith("x-linger-")) continue;',
        "      headers[k] = v;",
        "    }",
      ].join("\n"),
    )
    .replace(
      'const pathname = (req.url ?? "/").split("?", 1)[0] ?? "/";',
      [
        'const pathname = (req.url ?? "/").split("?", 1)[0] ?? "/";',
        '    if (pathname === "/v0/local" || pathname.startsWith("/v0/local/")) {',
        '      sendJson(res, 403, { ok: false, error: "LOCAL_ONLY" });',
        "      return;",
        "    }",
      ].join("\n"),
    );

const FIX_ACTION_POLICY = (src) =>
  src
    .replace(
      '"record_shadow_divergence": {\n\t\tTier:                    ActionTierLegacy,\n\t\tTaskContextAllowed:      true,\n\t\tExternalNonOwnerAllowed: true,',
      '"record_shadow_divergence": {\n\t\tTier:                    ActionTierLegacy,\n\t\tTaskContextAllowed:      true,\n\t\tExternalNonOwnerAllowed: false,',
    )
    .replace(
      '"act_under_mandate": {\n\t\tTier:                    ActionTierLegacy,\n\t\tTaskContextAllowed:      true,\n\t\tExternalNonOwnerAllowed: true,',
      '"act_under_mandate": {\n\t\tTier:                    ActionTierLegacy,\n\t\tTaskContextAllowed:      true,\n\t\tExternalNonOwnerAllowed: false,',
    )
    .replace(
      '"list_proactive_subscriptions": {\n\t\tTier:                    ActionTierLegacy,\n\t\tReadOnlySweepAllowed:    true,\n\t\tTaskContextAllowed:      false,\n\t\tExternalNonOwnerAllowed: true,',
      '"list_proactive_subscriptions": {\n\t\tTier:                    ActionTierLegacy,\n\t\tReadOnlySweepAllowed:    true,\n\t\tTaskContextAllowed:      false,\n\t\tExternalNonOwnerAllowed: false,',
    );

const FIX_CAPTURE_RECORDER = (src) =>
  src.replace(
    'this.ffmpeg.stdin.on("error", () => undefined);',
    'this.ffmpeg.stdin.on("error", () => undefined);\n    this.ffmpeg.stderr.on("data", () => undefined);',
  );

const FIX_POINT_CHAT = (src) =>
  src.replace(
    "export async function openExternalPointChatUrl(\n  rawUrl: string,\n  airgapEnabled: boolean,\n): Promise<boolean> {\n  let parsed: URL;",
    [
      "export async function openExternalPointChatUrl(",
      "  rawUrl: string,",
      "  airgapEnabled: boolean,",
      "): Promise<boolean> {",
      "  const safeHref = sanitizeExternalHttpUrl(rawUrl);",
      "  if (!safeHref) return false;",
      "  if (airgapEnabled && !isAirgapPermittedUrl(safeHref)) return false;",
      "  await shell.openExternal(safeHref);",
      "  return true;",
      "  let parsed: URL;",
    ].join("\n"),
  );

const FIX_WIKI_GRAPH_LOCAL = (src) =>
  src.replace(
    '<script src="https://cdn.jsdelivr.net/npm/d3@7.9.0/dist/d3.min.js"></script>',
    "<script>/* bundled local renderer */</script>",
  );

describe("Guard 60: Round 44 P0/P1/P2 Mesh, Taint & Deadlock monotonic ratchet", () => {
  test("passes monotonically on live repo and detects all 7 active gaps", () => {
    const res = runGuard60(REPO_ROOT);
    assert.equal(res.ok, true, res.violations.join("\n"));
    assert.equal(res.measured.observedGaps.length, 7);
    assert.deepEqual(res.violations, []);
    assert.deepEqual(res.ratchetDownCandidates, []);
  });

  test("fails with all 7 violations under a zero-debt baseline on unfixed live repo", () => {
    const res = runGuard60(REPO_ROOT, ZERO_BASELINE);
    assert.equal(res.ok, false);
    assert.equal(res.violations.length, 7);
  });

  test("clears all 7 gaps and emits 7 ratchetDownCandidates when all Round 44 fixes land", () => {
    withMutatedLiveRepoG60(
      {
        "apps/web/static-host.mjs": FIX_STATIC_HOST,
        "apps/desktop/src/main/mesh/gateway.ts": FIX_MESH_GATEWAY,
        "apps/teamhub/internal/agentauth/action_policy.go": FIX_ACTION_POLICY,
        "apps/voice-runtime/src/capture-recorder.ts": FIX_CAPTURE_RECORDER,
        "apps/desktop/src/main/point-chat/controller-helpers.ts":
          FIX_POINT_CHAT,
        "apps/node-services/src/memory/graph/visualize.ts":
          FIX_WIKI_GRAPH_LOCAL,
      },
      (dir) => {
        const zeroRes = runGuard60(dir, ZERO_BASELINE);
        assert.equal(zeroRes.ok, true, zeroRes.violations.join("\n"));
        assert.deepEqual(zeroRes.measured.observedGaps, []);

        const liveBaseRes = runGuard60(dir);
        assert.equal(liveBaseRes.ok, true);
        assert.equal(liveBaseRes.ratchetDownCandidates.length, 7);
      },
    );
  });

  test("rejects static-host decoy XFF read and unused x-linger string bypasses (#1727)", () => {
    withMutatedLiveRepoG60(
      {
        "apps/web/static-host.mjs": (src) =>
          `const decoy = "x-linger-";\n${src.replace(
            "const headers = {",
            'const ignored = request.headers["x-forwarded-for"];\n    const headers = {',
          )}`,
      },
      (dir) => {
        const res = runGuard60(dir, ZERO_BASELINE);
        assert.ok(
          res.measured.observedGaps.includes(
            "static-host:xff-append-not-overwrite",
          ),
        );
        assert.ok(
          res.measured.observedGaps.includes(
            "static-host:strip-x-linger-headers",
          ),
        );
      },
    );
  });

  test("rejects partial mesh-gateway and partial action_policy fixes (#1727, #1728)", () => {
    withMutatedLiveRepoG60(
      {
        "apps/desktop/src/main/mesh/gateway.ts": (src) =>
          src.replace(
            'const pathname = (req.url ?? "/").split("?", 1)[0] ?? "/";',
            'const pathname = (req.url ?? "/").split("?", 1)[0] ?? "/";\n    if (pathname.startsWith("/v0/local/")) { sendJson(res, 200, { ok: true }); return; }',
          ),
        "apps/teamhub/internal/agentauth/action_policy.go": (src) =>
          src.replace(
            '"record_shadow_divergence": {\n\t\tTier:                    ActionTierLegacy,\n\t\tTaskContextAllowed:      true,\n\t\tExternalNonOwnerAllowed: true,',
            '"record_shadow_divergence": {\n\t\tTier:                    ActionTierLegacy,\n\t\tTaskContextAllowed:      true,\n\t\tExternalNonOwnerAllowed: false,',
          ),
      },
      (dir) => {
        const res = runGuard60(dir, ZERO_BASELINE);
        assert.ok(
          res.measured.observedGaps.includes(
            "mesh-gateway:block-local-and-strip-x-linger",
          ),
        );
        assert.ok(
          res.measured.observedGaps.includes(
            "agentauth:proactive-external-non-owner-denied",
          ),
        );
      },
    );
  });

  test("accepts ignored stderr or SRI-pinned CDN, and rejects dead-branch or discarded-sanitizer bypasses (#1730, #1734)", () => {
    withMutatedLiveRepoG60(
      {
        "apps/voice-runtime/src/capture-recorder.ts": (src) =>
          src.replace(
            '{ stdio: ["pipe", "ignore", "pipe"] }',
            '{ stdio: ["pipe", "ignore", "ignore"] }',
          ),
        "apps/node-services/src/memory/graph/visualize.ts": (src) =>
          src.replace(
            '<script src="https://cdn.jsdelivr.net/npm/d3@7.9.0/dist/d3.min.js"></script>',
            '<script src="https://cdn.jsdelivr.net/npm/d3@7.9.0/dist/d3.min.js" integrity="sha384-abc123==" crossorigin="anonymous"></script>',
          ),
      },
      (dir) => {
        const res = runGuard60(dir, ZERO_BASELINE);
        assert.ok(
          !res.measured.observedGaps.includes(
            "voice-runtime:capture-recorder-drain-ffmpeg-stderr",
          ),
        );
        assert.ok(
          !res.measured.observedGaps.includes(
            "wiki-graph:no-unpinned-external-cdn",
          ),
        );
      },
    );

    withMutatedLiveRepoG60(
      {
        "apps/voice-runtime/src/capture-recorder.ts": (src) =>
          src.replace(
            'this.ffmpeg.stdin.on("error", () => undefined);',
            'this.ffmpeg.stdin.on("error", () => undefined);\n    if (false) { this.ffmpeg.stderr.resume(); }',
          ),
        "apps/desktop/src/main/point-chat/controller-helpers.ts": (src) =>
          src.replace(
            "const href = parsed.toString();",
            "const safe = sanitizeExternalHttpUrl(rawUrl);\n  if (!safe) return false;\n  const href = parsed.toString();",
          ),
        "apps/node-services/src/memory/graph/visualize.ts": (src) =>
          src.replace(
            '<script src="https://cdn.jsdelivr.net/npm/d3@7.9.0/dist/d3.min.js"></script>',
            '<script src="https://cdn.jsdelivr.net/npm/d3@7.9.0/dist/d3.min.js" crossorigin="anonymous"></script>',
          ),
      },
      (dir) => {
        const res = runGuard60(dir, ZERO_BASELINE);
        assert.ok(
          res.measured.observedGaps.includes(
            "voice-runtime:capture-recorder-drain-ffmpeg-stderr",
          ),
        );
        assert.ok(
          res.measured.observedGaps.includes(
            "point-chat:external-url-sanitize",
          ),
        );
        assert.ok(
          res.measured.observedGaps.includes(
            "wiki-graph:no-unpinned-external-cdn",
          ),
        );
      },
    );
  });
});
