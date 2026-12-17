import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";

import { loadGuardBaseline } from "./wave4-static-analysis-helpers.mjs";
import { checkRound44P0MeshTaintDeadlockRatchet as runGuard60 } from "./wave5-round44-p0-mesh-taint-deadlock-ratchet.mjs";

const GUARD_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(GUARD_DIR, "../..");

const BASELINE_KEY = "round44_p0_mesh_taint_deadlock_legacy_gaps";
const ZERO_BASELINE = { [BASELINE_KEY]: [] };
const ORIGINAL_GAPS = [
  "agentauth:proactive-external-non-owner-denied",
  "mesh-gateway:block-local-and-strip-x-linger",
  "point-chat:external-url-sanitize",
  "static-host:strip-x-linger-headers",
  "static-host:xff-append-not-overwrite",
  "voice-runtime:capture-recorder-drain-ffmpeg-stderr",
  "wiki-graph:no-unpinned-external-cdn",
];

// Keep the original seven cases reproducible as each live component is fixed.
// Only the temporary tree receives these source fragments.
const UNFIXED = {
  "apps/web/static-host.mjs": `function createServiceProxy(request, target) {
    const headers = {
      ...request.headers,
      host: target.host,
      "x-forwarded-for": request.socket.remoteAddress ?? "",
    };
    return headers;
  }`,
  "apps/desktop/src/main/mesh/gateway.ts": `class Gateway {
  #handleRequest(req, res) {
    const pathname = (req.url ?? "/").split("?", 1)[0] ?? "/";
    return this.proxy(pathname);
  }
  #buildUpstreamHeaders(req) {
    const headers: http.OutgoingHttpHeaders = { ...req.headers };
    return headers;
  }
}`,
  "apps/teamhub/internal/agentauth/action_policy.go": `var policy = map[string]ActionPolicy{
    "record_shadow_divergence": {ExternalNonOwnerAllowed: true},
    "act_under_mandate": {ExternalNonOwnerAllowed: true},
    "list_proactive_subscriptions": {ExternalNonOwnerAllowed: true},
}`,
  "apps/voice-runtime/src/capture-recorder.ts": `class EpochRecording {
  start() {
    this.ffmpeg = spawn("ffmpeg", args, { stdio: ["pipe", "ignore", "pipe"] });
    this.ffmpeg.stdin.on("error", () => undefined);
  }
}`,
  "apps/desktop/src/main/point-chat/controller-helpers.ts": `export async function openExternalPointChatUrl(
  rawUrl: string,
  airgapEnabled: boolean,
): Promise<boolean> {
  let parsed: URL;
  parsed = new URL(rawUrl);
  const href = parsed.toString();
  await shell.openExternal(href);
  return true;
}`,
  "apps/node-services/src/memory/graph/visualize.ts": `function renderGraphVisualization() {
  return '<script src="https://cdn.jsdelivr.net/npm/d3@7.9.0/dist/d3.min.js"></script>';
}`,
};

function withFixture(mutations, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "evo-g60-test-"));
  try {
    for (const [rel, original] of Object.entries(UNFIXED)) {
      const content = mutations[rel] ? mutations[rel](original) : original;
      if (mutations[rel]) assert.notEqual(content, original, rel);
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
  src.replaceAll(
    "ExternalNonOwnerAllowed: true",
    "ExternalNonOwnerAllowed: false",
  );

const FIX_CAPTURE_RECORDER = (src) =>
  src.replace(
    'this.ffmpeg.stdin.on("error", () => undefined);',
    'this.ffmpeg.stdin.on("error", () => undefined);\n    this.ffmpeg.stderr.on("data", () => undefined);',
  );

const FIX_POINT_CHAT = () =>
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
    "}",
  ].join("\n");

const FIX_WIKI_GRAPH_LOCAL = (src) =>
  src.replace(
    '<script src="https://cdn.jsdelivr.net/npm/d3@7.9.0/dist/d3.min.js"></script>',
    "<script>/* bundled local renderer */</script>",
  );

describe("Guard 60: Round 44 P0/P1/P2 Mesh, Taint & Deadlock monotonic ratchet", () => {
  test("matches the remaining live gaps to the checked-in baseline", () => {
    const res = runGuard60(REPO_ROOT);
    assert.equal(res.ok, true, res.violations.join("\n"));
    assert.deepEqual(
      res.measured.observedGaps,
      loadGuardBaseline()[BASELINE_KEY],
    );
    assert.deepEqual(res.violations, []);
    assert.deepEqual(res.ratchetDownCandidates, []);
  });

  test("rejects all seven original gaps under a zero-debt baseline", () => {
    withFixture({}, (dir) => {
      const res = runGuard60(dir, ZERO_BASELINE);
      assert.equal(res.ok, false);
      assert.deepEqual(res.measured.observedGaps, ORIGINAL_GAPS);
      assert.equal(res.violations.length, 7);
    });
  });

  test("clears all 7 gaps and emits 7 ratchetDownCandidates when all Round 44 fixes land", () => {
    withFixture(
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

        const original = runGuard60(dir, { [BASELINE_KEY]: ORIGINAL_GAPS });
        assert.equal(original.ok, true);
        assert.equal(original.ratchetDownCandidates.length, 7);
      },
    );
  });

  test("rejects static-host decoy XFF read and unused x-linger string bypasses (#1727)", () => {
    withFixture(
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
    withFixture(
      {
        "apps/desktop/src/main/mesh/gateway.ts": (src) =>
          src.replace(
            'const pathname = (req.url ?? "/").split("?", 1)[0] ?? "/";',
            'const pathname = (req.url ?? "/").split("?", 1)[0] ?? "/";\n    if (pathname.startsWith("/v0/local/")) { sendJson(res, 200, { ok: true }); return; }',
          ),
        "apps/teamhub/internal/agentauth/action_policy.go": (src) =>
          src.replace(
            "ExternalNonOwnerAllowed: true",
            "ExternalNonOwnerAllowed: false",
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
    withFixture(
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

    withFixture(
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

  test("catches all 12 #1751 G60-1..12 semantic regressions directly on live repo source", () => {
    const liveFiles = Object.keys(UNFIXED);
    const withLiveMutation = (mutations, fn) => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "evo-g60-live-"));
      try {
        for (const rel of liveFiles) {
          const original = fs.readFileSync(path.join(REPO_ROOT, rel), "utf8");
          const content = mutations[rel] ? mutations[rel](original) : original;
          if (mutations[rel]) assert.notEqual(content, original, rel);
          const dst = path.join(dir, rel);
          fs.mkdirSync(path.dirname(dst), { recursive: true });
          fs.writeFileSync(dst, content, "utf8");
        }
        return fn(dir);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    };

    const assertGap = (mutations, expectedGap) => {
      withLiveMutation(mutations, (dir) => {
        const res = runGuard60(dir, ZERO_BASELINE);
        assert.equal(res.ok, false, `expected ${expectedGap} to fail`);
        assert.ok(
          res.measured.observedGaps.includes(expectedGap),
          `expected gap ${expectedGap}, got ${JSON.stringify(res.measured.observedGaps)}`,
        );
      });
    };

    // G60-1: static-host drops chain in x-forwarded-for
    assertGap(
      {
        "apps/web/static-host.mjs": (s) =>
          s.replace(
            '"x-forwarded-for": chain ? `${chain}, ${peer}` : peer,',
            '"x-forwarded-for": peer,',
          ),
      },
      "static-host:xff-append-not-overwrite",
    );
    // G60-2: static-host inverts !clientLingerHeaders.has(name)
    assertGap(
      {
        "apps/web/static-host.mjs": (s) =>
          s.replace(
            "!clientLingerHeaders.has(name)",
            "clientLingerHeaders.has(name)",
          ),
      },
      "static-host:strip-x-linger-headers",
    );
    // G60-3: static-host replaces delete headers[name] with void name
    assertGap(
      {
        "apps/web/static-host.mjs": (s) =>
          s.replace("delete headers[name];", "void name;"),
      },
      "static-host:strip-x-linger-headers",
    );
    // G60-4: mesh/gateway drops isLocalOnlyPath(req.url) from #handleUpgrade
    assertGap(
      {
        "apps/desktop/src/main/mesh/gateway.ts": (s) =>
          s.replace(
            "if (!gate.ok || isLocalOnlyPath(req.url)) {",
            "if (!gate.ok) {",
          ),
      },
      "mesh-gateway:block-local-and-strip-x-linger",
    );
    // G60-5: mesh/gateway replaces delete headers[name] with void name
    assertGap(
      {
        "apps/desktop/src/main/mesh/gateway.ts": (s) =>
          s.replace("delete headers[name];", "void name;"),
      },
      "mesh-gateway:block-local-and-strip-x-linger",
    );
    // G60-6: mesh/gateway isLocalOnlyPath discards regex test and returns false
    assertGap(
      {
        "apps/desktop/src/main/mesh/gateway.ts": (s) =>
          s.replace(
            "return /^\\/v0\\/local(?:\\/|$)/u.test(posix.normalize(path));",
            "void /^\\/v0\\/local(?:\\/|$)/u.test(posix.normalize(path));\n    return false;",
          ),
      },
      "mesh-gateway:block-local-and-strip-x-linger",
    );
    // G60-7: action_policy.go sets ExternalNonOwnerAllowed: !false
    assertGap(
      {
        "apps/teamhub/internal/agentauth/action_policy.go": (s) =>
          s.replace(
            '"act_under_mandate": {\n\t\tTier:                    ActionTierLegacy,\n\t\tTaskContextAllowed:      true,\n\t\tExternalNonOwnerAllowed: false,',
            '"act_under_mandate": {\n\t\tTier:                    ActionTierLegacy,\n\t\tTaskContextAllowed:      true,\n\t\tExternalNonOwnerAllowed: !false,',
          ),
      },
      "agentauth:proactive-external-non-owner-denied",
    );
    // G60-8: capture-recorder.ts puts stderr.on("data", ...) inside conditional if
    assertGap(
      {
        "apps/voice-runtime/src/capture-recorder.ts": (s) =>
          s
            .replace(
              'this.ffmpeg.stderr.on("data", (chunk: Buffer) => {',
              'if (process.env.DEBUG_FFMPEG) { this.ffmpeg.stderr.on("data", (chunk: Buffer) => {',
            )
            .replace(
              "    this.ffmpeg.stdin.on(",
              "    }\n    this.ffmpeg.stdin.on(",
            ),
      },
      "voice-runtime:capture-recorder-drain-ffmpeg-stderr",
    );
    // G60-9: point-chat non-Linux branch opens rawUrl instead of href
    assertGap(
      {
        "apps/desktop/src/main/point-chat/controller-helpers.ts": (s) =>
          s.replace(
            "else await shell.openExternal(href);",
            "else await shell.openExternal(rawUrl);",
          ),
      },
      "point-chat:external-url-sanitize",
    );
    // G60-10: point-chat weakens !href || (...) to !href && airgapEnabled
    assertGap(
      {
        "apps/desktop/src/main/point-chat/controller-helpers.ts": (s) =>
          s.replace(
            "if (!href || (airgapEnabled && !isAirgapPermittedUrl(href)))",
            "if (!href && airgapEnabled)",
          ),
      },
      "point-chat:external-url-sanitize",
    );
    // G60-11: visualize.ts embeds protocol-relative //cdn.jsdelivr.net script
    assertGap(
      {
        "apps/node-services/src/memory/graph/visualize.ts": (s) =>
          s.replace(
            "<script>${script}</script>",
            '<script src="//cdn.jsdelivr.net/npm/d3@7.9.0/dist/d3.min.js"></script><script>${script}</script>',
          ),
      },
      "wiki-graph:no-unpinned-external-cdn",
    );
    // G60-12: visualize.ts embeds dynamic template ${cdnUrl} script
    assertGap(
      {
        "apps/node-services/src/memory/graph/visualize.ts": (s) =>
          s.replace(
            "<script>${script}</script>",
            '<script src="${cdnUrl}"></script><script>${script}</script>',
          ),
      },
      "wiki-graph:no-unpinned-external-cdn",
    );
  });
});
