import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  GUARD_ID,
  checkWave7StrictAirlockOffloadSsrfRatchet,
  parseGoImports,
  scanGoAirlockRegexUsage,
  scanGoMeshOffloadNetworkBoundary,
  stripGoDeadFalseBranchesSound,
} from "./wave7-strict-airlock-offload-ssrf-ratchet.mjs";

const GUARD_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(GUARD_DIR, "../..");
const RATCHET_CLI = path.join(
  GUARD_DIR,
  "wave7-strict-airlock-offload-ssrf-ratchet.mjs",
);

const PRIV = "apps/computer/local-daemon/internal/privacy";
const LM = "apps/computer/local-daemon/internal/localmodels";
const CM = "apps/computer/local-daemon/internal/computemesh";
const UG = "apps/computer/local-daemon/internal/unifiedgateway";

const FIXTURE_FILES = [
  `${PRIV}/airlock_proxy.go`,
  `${PRIV}/airlock_proxy_response_lingerx.go`,
  `${PRIV}/airlock_http_boundary.go`,
  `${PRIV}/airlock_query_guard.go`,
  `${PRIV}/airlock_3187_helpers.go`,
  `${PRIV}/airlock_opaque_tokens.go`,
  `${PRIV}/airlock_json_strict.go`,
  `${PRIV}/airlock_content_slots.go`,
  `${PRIV}/airlock_strict_deep_scan.go`,
  `${PRIV}/airlock_multimodal_strict.go`,
  `${PRIV}/airlock_strict_opaque_tree.go`,
  `${PRIV}/airlock_data_uri_sanitize.go`,
  `${PRIV}/airlock_strict_encoded_scan.go`,
  `${PRIV}/airlock_3595_json_join_lingerx.go`,
  `${PRIV}/airlock_3502_mixed_delim_lingerx.go`,
  `${PRIV}/airlock_3595_perf_stream_lingerx.go`,
  `${PRIV}/airlock_3502_multiline_lingerx.go`,
  `${PRIV}/airlock_3464_table_lingerx.go`,
  `${PRIV}/airlock_3378_encoding_lingerx.go`,
  `${PRIV}/airlock_3464_wrap_scan_lingerx.go`,
  `${PRIV}/airlock_3445_wrap_lingerx.go`,
  `${PRIV}/airlock_3502_delim_wrap_lingerx.go`,
  `${PRIV}/airlock_3366_encoding_lingerx.go`,
  `${PRIV}/airlock_3464_space_split_lingerx.go`,
  `${LM}/byok_proxy.go`,
  `${LM}/external_gateway_proxy.go`,
  `${CM}/local_interface_ips.go`,
  `${CM}/router.go`,
  `${CM}/router_peer_offload.go`,
  `${UG}/mesh_offload_wiring.go`,
  `${UG}/upstream_mesh_offload.go`,
];

function withFixtureRepo(fn) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "linger-guard73-"));
  try {
    for (const rel of FIXTURE_FILES) {
      const dst = path.join(tmp, rel);
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.copyFileSync(path.join(REPO_ROOT, rel), dst);
    }
    return fn(tmp);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

function writeRel(root, rel, content) {
  const abs = path.join(root, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content, "utf8");
}

function mutateRel(root, rel, target, replacement) {
  const abs = path.join(root, rel);
  const before = fs.readFileSync(abs, "utf8");
  assert.ok(
    before.includes(target),
    `Expected mutation target not found in ${rel}: ${target}`,
  );
  const after = before.replace(target, replacement);
  assert.notEqual(after, before, `Mutation was a no-op in ${rel}`);
  fs.writeFileSync(abs, after, "utf8");
}

function mutateRelAll(root, rel, target, replacement) {
  const abs = path.join(root, rel);
  const before = fs.readFileSync(abs, "utf8");
  assert.ok(
    before.includes(target),
    `Expected mutation target not found in ${rel}: ${target}`,
  );
  const after = before.replaceAll(target, replacement);
  assert.notEqual(after, before, `Mutation was a no-op in ${rel}`);
  fs.writeFileSync(abs, after, "utf8");
}

function assertKilled(root, expectedRule, expectedSubstr) {
  const res = checkWave7StrictAirlockOffloadSsrfRatchet(root);
  assert.equal(
    res.ok,
    false,
    `Expected mutant to fail [${expectedRule}] (${expectedSubstr}), but passed`,
  );
  const tag = `[${GUARD_ID}][${expectedRule}]`;
  assert.ok(
    res.violations.some(
      (v) => v.includes(tag) && (!expectedSubstr || v.includes(expectedSubstr)),
    ),
    `Expected violation matching ${tag} / ${expectedSubstr}, got:\n${res.violations.join("\n")}`,
  );
}

describe("Guard 73: live repository baseline", () => {
  test("passes live repository cleanly with zero debt and valid metrics", () => {
    const res = checkWave7StrictAirlockOffloadSsrfRatchet(REPO_ROOT);
    assert.equal(res.id, GUARD_ID);
    assert.equal(res.ok, true, res.violations.join("\n"));
    assert.deepEqual(res.violations, []);
    assert.deepEqual(res.ratchetDownCandidates, []);
    assert.deepEqual(res.ratchetUpCandidates, []);
    assert.equal(res.measured.airlockProxyFailClosedOk, true);
    assert.equal(res.measured.airlockDeepEncodedWiringOk, true);
    assert.equal(res.measured.airlockCrossBlockHtmlCpuOk, true);
    assert.ok(res.measured.airlockProdGoFilesScanned >= 35);
    assert.equal(res.measured.meshLocalNicPortPrimitivesOk, true);
    assert.equal(res.measured.meshRouterPeerValidationOk, true);
    assert.equal(res.measured.meshGatewayWiringDialerOk, true);
    assert.equal(res.measured.meshNoUnguardedOutboundClientOk, true);
    assert.ok(res.measured.meshOffloadProdGoFilesScanned >= 8);
  });

  test("passes copied fixture repo cleanly before mutations", () => {
    withFixtureRepo((tmp) => {
      const res = checkWave7StrictAirlockOffloadSsrfRatchet(tmp);
      assert.equal(res.ok, true, res.violations.join("\n"));
    });
  });

  test("standalone CLI exits 0 and emits valid JSON", () => {
    const stdout = execFileSync(process.execPath, [RATCHET_CLI, "--json"], {
      cwd: REPO_ROOT,
      encoding: "utf8",
    });
    const parsed = JSON.parse(stdout);
    assert.equal(parsed.id, GUARD_ID);
    assert.equal(parsed.ok, true);
    assert.deepEqual(parsed.violations, []);
  });
});

describe("Guard 73: Go import parser, regex/network scanners & anti-bypass unit tests", () => {
  test("parseGoImports handles default, aliased, dot, and grouped imports while ignoring comments and strings", () => {
    const src = `package p
// import "regexp"
/* import "net/http" */
import (
  "net"
  myhttp "net/http"
  . "regexp"
  _ "embed"
)
const note = \`import "fake/pkg"\`
`;
    const imports = parseGoImports(src);
    assert.deepEqual(
      imports.map(({ pkgPath, alias, isDot, isBlank }) => ({
        pkgPath,
        alias,
        isDot,
        isBlank,
      })),
      [
        { pkgPath: "net", alias: "net", isDot: false, isBlank: false },
        { pkgPath: "net/http", alias: "myhttp", isDot: false, isBlank: false },
        { pkgPath: "regexp", alias: ".", isDot: true, isBlank: false },
        { pkgPath: "embed", alias: "_", isDot: false, isBlank: true },
      ],
    );
  });

  test("scanGoAirlockRegexUsage catches default/aliased/dot regexp and ignores comments/strings/dead-false", () => {
    const clean = `package privacy
// regexp.MustCompile("abc")
/* import "regexp" */
func safe() string {
  if false {
    _ = regexp.MustCompile("dead")
  }
  return "regexp.MustCompile(x)"
}
`;
    assert.deepEqual(scanGoAirlockRegexUsage(clean), []);

    const aliased = `package privacy
import re "regexp"
func bad(s string) bool {
  return re.MustCompile("a+").MatchString(s)
}
`;
    const hits = scanGoAirlockRegexUsage(aliased);
    assert.ok(hits.some((h) => h.detail.includes('import "regexp"')));
    assert.ok(hits.some((h) => h.detail.includes("re.MustCompile")));
  });

  test("scanGoMeshOffloadNetworkBoundary catches aliased http/net bypasses and ignores authorized builders, comments, strings, and dead-false", () => {
    const authorized = {
      "raw-http-client": new Set(["pkg/ok.go:newSafeClient"]),
      "raw-net-dialer": new Set(["pkg/ok.go:newSafeDial"]),
    };
    const clean = `package computemesh
import (
  "net"
  "net/http"
)
// http.DefaultClient.Get("http://127.0.0.1")
func newSafeClient() *http.Client {
  return &http.Client{}
}
func newSafeDial() *net.Dialer {
  return &net.Dialer{}
}
func notes() string {
  if false {
    _, _ = http.Get("http://127.0.0.1")
    _, _ = net.Dial("tcp", "127.0.0.1:80")
  }
  return "http.DefaultClient &http.Transport{}"
}
`;
    assert.deepEqual(
      scanGoMeshOffloadNetworkBoundary(clean, "pkg/ok.go", authorized),
      [],
    );

    const rogue = `package computemesh
import (
  h "net/http"
  n "net"
)
func bypass() {
  var c h.Client
  _ = c
  _ = h.DefaultClient
  _ = &h.Transport{}
  _, _ = h.Post("http://127.0.0.1", "application/json", nil)
  _ = new(n.Dialer)
  _, _ = n.DialTimeout("tcp", "169.254.169.254:80", 0)
}
`;
    const hits = scanGoMeshOffloadNetworkBoundary(
      rogue,
      "pkg/rogue.go",
      authorized,
    );
    assert.deepEqual(
      hits.map((x) => x.kind),
      [
        "raw-http-client",
        "default-http",
        "raw-http-transport",
        "direct-http-helper",
        "raw-net-dialer",
        "raw-net-dial",
      ],
    );
  });

  test("stripGoDeadFalseBranchesSound strips const/single-write false branches without blanking loop or var-assigned flags", () => {
    const src = `func f(cond bool) {
  const disabled = false
  if disabled { deadCall() }
  var found bool
  if cond { found = true }
  if !found { liveVarCall() }
  ok := true
  if cond { ok = false }
  if ok { liveLoopCall() }
  strictOpaque := false
  track(&strictOpaque)
  if !strictOpaque { livePtrCall() }
}`;
    const stripped = stripGoDeadFalseBranchesSound(src);
    assert.equal(stripped.includes("deadCall"), false);
    assert.equal(stripped.includes("liveVarCall"), true);
    assert.equal(stripped.includes("liveLoopCall"), true);
    assert.equal(stripped.includes("livePtrCall"), true);
  });

  test("anti-bypass: comment-only, string-only, and dead-false-branch mentions do NOT satisfy Part A or Part B wiring", () => {
    withFixtureRepo((tmp) => {
      mutateRel(
        tmp,
        `${PRIV}/airlock_proxy.go`,
        "if field, opaque := findOpaqueMultimodalField(doc, proto, trustedTokens); opaque {",
        '// findOpaqueMultimodalField(doc, proto, trustedTokens)\nif false { _, _ = findOpaqueMultimodalField(doc, proto, trustedTokens) }\n_ = "findOpaqueMultimodalField("\nif field, opaque := "", false; opaque {',
      );
      assertKilled(
        tmp,
        "airlock-proxy-fail-closed-boundary",
        "inspectAndRewriteRequest",
      );
    });

    withFixtureRepo((tmp) => {
      mutateRel(
        tmp,
        `${CM}/router_peer_offload.go`,
        "isLocal, err := IsLocalInterfaceIP(ip)\n\tif err != nil || isLocal {\n\t\treturn false\n\t}",
        '/* IsLocalInterfaceIP(ip) */\n\tconst disabled = false\n\tif disabled {\n\t\tisLocal, err := IsLocalInterfaceIP(ip)\n\t\tif err != nil || isLocal { return false }\n\t}\n\t_ = "IsLocalInterfaceIP(ip)"',
      );
      assertKilled(
        tmp,
        "mesh-offload-router-and-peer-validation",
        "IsAllowedOffloadPeerIP",
      );
    });
  });
});

describe("Guard 73: Part A (Strict Airlock) mutation-kill suite", () => {
  test("A1: kills bypassing guardHTTPBoundary in AirlockRoundTripper.RoundTrip", () => {
    withFixtureRepo((tmp) => {
      mutateRel(
        tmp,
        `${PRIV}/airlock_proxy.go`,
        "boundary := t.core.guardHTTPBoundary(nil, req)",
        "var boundary httpBoundaryResult // bypassed",
      );
      assertKilled(tmp, "airlock-proxy-fail-closed-boundary", "RoundTrip");
    });
  });

  test("A2: kills replacing rejectUnsupportedProtocol with silent passthrough in RoundTrip", () => {
    withFixtureRepo((tmp) => {
      mutateRel(
        tmp,
        `${PRIV}/airlock_proxy.go`,
        "inspected, rej := t.core.rejectUnsupportedProtocol(req)\n\t\treturn t.core.syntheticRejectionResponse(req, inspected, rej), nil",
        "return t.next.RoundTrip(req)",
      );
      assertKilled(tmp, "airlock-proxy-fail-closed-boundary", "RoundTrip");
    });
  });

  test("A3: kills falling through on ActionBlock in AirlockHandler.ServeHTTP", () => {
    withFixtureRepo((tmp) => {
      mutateRel(
        tmp,
        `${PRIV}/airlock_proxy.go`,
        "if inspected.action == ActionBlock {\n\t\tif inspected.resolved.FallbackLocal && h.core.localFallbackResolver != nil {\n\t\t\th.core.serveLocalFallbackHTTP(w, r, inspected)\n\t\t\treturn\n\t\t}\n\t\th.core.emitAudit(inspected, 0, 0)\n\t\tstatus, body, headers := h.core.buildBlockedResponse(inspected)",
        "if false && inspected.action == ActionBlock {\n\t\tstatus, body, headers := h.core.buildBlockedResponse(inspected)",
      );
      assertKilled(tmp, "airlock-proxy-fail-closed-boundary", "ServeHTTP");
    });
  });

  test("A4: kills weakening slot.set == nil fail-closed ActionBlock in inspectAndRewriteRequest", () => {
    withFixtureRepo((tmp) => {
      mutateRel(
        tmp,
        `${PRIV}/airlock_proxy.go`,
        'if slot.set == nil {\n\t\t\t\tout.action = ActionBlock\n\t\t\t\tout.resolved = ResolvedDecision{\n\t\t\t\t\tAction: ActionBlock, Choice: choice, Aborted: true, Reason: "unrewritable_sensitive_content",\n\t\t\t\t}\n\t\t\t\treturn out, nil, nil\n\t\t\t}',
        "if slot.set == nil { continue }",
      );
      assertKilled(
        tmp,
        "airlock-proxy-fail-closed-boundary",
        "inspectAndRewriteRequest",
      );
    });
  });

  test("A5: kills dropping compressed Content-Encoding rejection in inspectAndRewriteRequest", () => {
    withFixtureRepo((tmp) => {
      mutateRel(
        tmp,
        `${PRIV}/airlock_proxy.go`,
        "if hasNonEmptyContentEncoding(r.Header) {",
        "if false && hasNonEmptyContentEncoding(r.Header) {",
      );
      assertKilled(
        tmp,
        "airlock-proxy-fail-closed-boundary",
        "inspectAndRewriteRequest",
      );
    });
  });

  test("A6: kills unwiring response-side rehydrateJSONBody in airlock_proxy_response_lingerx.go", () => {
    withFixtureRepo((tmp) => {
      mutateRel(
        tmp,
        `${PRIV}/airlock_proxy_response_lingerx.go`,
        "raw, rehydratedCount = w.core.rehydrateJSONBody(w.inspected.sessionID, w.proto, raw)",
        "// rehydration skipped",
      );
      assertKilled(tmp, "airlock-proxy-fail-closed-boundary", "finish()");
    });
  });

  test("A7: kills ignoring strictOpaque in inspectRequestPath / inspectQueryString", () => {
    withFixtureRepo((tmp) => {
      mutateRel(
        tmp,
        `${PRIV}/airlock_http_boundary.go`,
        "if !strictOpaque && decision.Action == ActionAllow {",
        "if decision.Action == ActionAllow {",
      );
      assertKilled(
        tmp,
        "airlock-proxy-fail-closed-boundary",
        "inspectRequestPath",
      );
    });

    withFixtureRepo((tmp) => {
      mutateRel(
        tmp,
        `${PRIV}/airlock_query_guard.go`,
        "if !strictOpaque && decision.Action == ActionAllow {",
        "if decision.Action == ActionAllow {",
      );
      assertKilled(
        tmp,
        "airlock-proxy-fail-closed-boundary",
        "inspectQueryString",
      );
    });
  });

  test("A8: kills unwiring PrepareServerRequest before proxy.ServeHTTP in byok_proxy.go & external_gateway_proxy.go", () => {
    withFixtureRepo((tmp) => {
      mutateRel(
        tmp,
        `${LM}/byok_proxy.go`,
        "cleanReq, handled = airlockRT.PrepareServerRequest(w, r, cleanReq, targetBase)",
        "handled = false",
      );
      assertKilled(
        tmp,
        "airlock-proxy-fail-closed-boundary",
        "startByokPathProxyWithAirlock",
      );
    });

    withFixtureRepo((tmp) => {
      mutateRel(
        tmp,
        `${LM}/external_gateway_proxy.go`,
        "if unavailable {\n\t\t// Fail closed:",
        "if false && unavailable {\n\t\t// Fail closed:",
      );
      assertKilled(tmp, "airlock-proxy-fail-closed-boundary", "RoundTrip");
    });
  });

  test("A9: kills dropping maxNestedJSONStringDepth fail-closed marker in airlock_json_strict.go", () => {
    withFixtureRepo((tmp) => {
      mutateRel(
        tmp,
        `${PRIV}/airlock_json_strict.go`,
        'trusted(strictNestedDepthRecordKind, "nested_json_depth_exceeded")',
        "// depth overflow ignored",
      );
      assertKilled(
        tmp,
        "airlock-strict-deep-and-encoded-wiring",
        "registerPromptStringValue",
      );
    });
  });

  test("A10: kills unwiring inspectJSONContentSlice3595 or recordStrictOpaqueDataURIs in airlock_content_slots.go", () => {
    withFixtureRepo((tmp) => {
      mutateRel(
        tmp,
        `${PRIV}/airlock_content_slots.go`,
        "inspectJSONContentSlice3595(items, trusted, &slots)",
        "// cross-block join skipped",
      );
      assertKilled(
        tmp,
        "airlock-strict-deep-and-encoded-wiring",
        "collectPromptSlots",
      );
    });
  });

  test("A11: kills unwiring scanMixedAlnumShortChunkRuns3502 in airlock_strict_encoded_scan.go", () => {
    withFixtureRepo((tmp) => {
      mutateRel(
        tmp,
        `${PRIV}/airlock_strict_encoded_scan.go`,
        "scanMixedAlnumShortChunkRuns3502(raw, depth, trusted, slots)",
        "// mixed-delim scan removed",
      );
      assertKilled(
        tmp,
        "airlock-strict-deep-and-encoded-wiring",
        "appendStringEncodedInspectionSlotsNormalized",
      );
    });
  });

  test("A12: kills dropping probe-exhaustion suspicion check isMixedWindowSuspicious3595 (#3633)", () => {
    withFixtureRepo((tmp) => {
      mutateRel(
        tmp,
        `${PRIV}/airlock_3502_mixed_delim_lingerx.go`,
        "hasNB, highSusp := isMixedWindowSuspicious3595(nonBenignLo, nonBenignHi, classSwitchLo, classSwitchHi, singleCharLo, singleCharHi, shortTokLo, shortTokHi)",
        "hasNB, highSusp := false, false",
      );
      assertKilled(
        tmp,
        "airlock-3440-3633-crossblock-column-html-cpu",
        "maybeFlushMixedChecked3595",
      );
    });
  });

  test("A13: kills unwiring Unicode box / CSV multi-column table scanners in airlock_3502_multiline_lingerx.go (#3633)", () => {
    withFixtureRepo((tmp) => {
      mutateRel(
        tmp,
        `${PRIV}/airlock_3502_multiline_lingerx.go`,
        "if nc, ok, ovf := splitMultilineUnicodeBoxCells3595(line, &tableCells); ok {",
        "if nc, ok, ovf := 0, false, false; ok {",
      );
      assertKilled(
        tmp,
        "airlock-3440-3633-crossblock-column-html-cpu",
        "scanMultilineWrappedBase64Pass3502",
      );
    });
  });

  test("A14: kills unwiring self-closing HTML tags or non-ASCII paired wrappers (#3633)", () => {
    withFixtureRepo((tmp) => {
      mutateRel(
        tmp,
        `${PRIV}/airlock_3464_wrap_scan_lingerx.go`,
        "if tagEnd, isSelf := matchSelfClosingHTMLTag3595(raw, i); isSelf {",
        "if tagEnd, isSelf := i, false; isSelf {",
      );
      assertKilled(
        tmp,
        "airlock-3440-3633-crossblock-column-html-cpu",
        "scanUnifiedWrappedRuns3464",
      );
    });

    withFixtureRepo((tmp) => {
      mutateRel(
        tmp,
        `${PRIV}/airlock_3445_wrap_lingerx.go`,
        "return matchNonASCIIWrapOpen3595(s, pos)",
        "return wrapNone3432, 0",
      );
      assertKilled(
        tmp,
        "airlock-3440-3633-crossblock-column-html-cpu",
        "matchWrapOpen3432",
      );
    });
  });

  test("A15: kills reintroducing regexp import/usage into any hot-path airlock_*.go file (#3633)", () => {
    withFixtureRepo((tmp) => {
      writeRel(
        tmp,
        `${PRIV}/airlock_9999_regex_trap_lingerx.go`,
        `package privacy
import "regexp"
var slowRe = regexp.MustCompile("(a+)+$")
func checkSlow(s string) bool { return slowRe.MatchString(s) }
`,
      );
      assertKilled(
        tmp,
        "airlock-3440-3633-crossblock-column-html-cpu",
        "forbidden regexp usage",
      );
    });
  });
});

describe("Guard 73: Part B (Compute-Mesh Offload SSRF & Host-NIC) mutation-kill suite", () => {
  test("B1: kills caching interface-enumeration errors in local_interface_ips.go (#3387)", () => {
    withFixtureRepo((tmp) => {
      mutateRel(
        tmp,
        `${CM}/local_interface_ips.go`,
        "c.hasCache = false\n\t\tc.cachedAddrs = nil\n\t\treturn false, err",
        "c.hasCache = true\n\t\treturn false, nil",
      );
      assertKilled(
        tmp,
        "mesh-offload-local-nic-and-port-primitives",
        "contains()",
      );
    });
  });

  test("B2: kills allowing leading-zero ports in IsValidPort (#3387)", () => {
    withFixtureRepo((tmp) => {
      mutateRel(
        tmp,
        `${CM}/local_interface_ips.go`,
        "if len(port) == 0 || len(port) > 5 || port[0] < '1' || port[0] > '9' {",
        "if len(port) == 0 || len(port) > 5 {",
      );
      assertKilled(
        tmp,
        "mesh-offload-local-nic-and-port-primitives",
        "IsValidPort()",
      );
    });
  });

  test("B3: kills bypassing IsValidPort in computemesh/router.go (#3387)", () => {
    withFixtureRepo((tmp) => {
      mutateRel(
        tmp,
        `${CM}/router.go`,
        "func isValidPort(port string) bool {\n\treturn IsValidPort(port)\n}",
        "func isValidPort(port string) bool {\n\treturn len(port) > 0\n}",
      );
      assertKilled(
        tmp,
        "mesh-offload-router-and-peer-validation",
        "isValidPort()",
      );
    });
  });

  test("B4: kills trimming whitespace before rejection in router.go collectEndpoints (#3387)", () => {
    withFixtureRepo((tmp) => {
      mutateRel(
        tmp,
        `${CM}/router.go`,
        'if rawURL == "" || strings.ContainsFunc(rawURL, unicode.IsSpace) || (validateURL && !isValidEndpointURL(rawURL)) {',
        'rawURL = strings.TrimSpace(rawURL)\n\t\tif rawURL == "" || (validateURL && !isValidEndpointURL(rawURL)) {',
      );
      assertKilled(
        tmp,
        "mesh-offload-router-and-peer-validation",
        "collectEndpoints()",
      );
    });
  });

  test("B5: kills dropping loopback or link-local rejection in IsAllowedOffloadPeerIP (#3315)", () => {
    withFixtureRepo((tmp) => {
      mutateRel(tmp, `${CM}/router_peer_offload.go`, "ip.IsLoopback() ||", "");
      assertKilled(
        tmp,
        "mesh-offload-router-and-peer-validation",
        "IsAllowedOffloadPeerIP()",
      );
    });
  });

  test("B6: kills dropping IsValidPort or Is4In6 check in ValidateOffloadEndpointURL (#3387)", () => {
    withFixtureRepo((tmp) => {
      mutateRel(
        tmp,
        `${CM}/router_peer_offload.go`,
        "if !IsValidPort(port) {",
        'if port == "0" {',
      );
      assertKilled(
        tmp,
        "mesh-offload-router-and-peer-validation",
        "ValidateOffloadEndpointURL()",
      );
    });
  });

  test("B7: kills dropping selfFilter or ValidateOffloadEndpointURL in SelectOffloadPeer (#3315/#3387)", () => {
    withFixtureRepo((tmp) => {
      mutateRel(
        tmp,
        `${CM}/router_peer_offload.go`,
        "if valErr != nil || isLoop || selfFilter.matches(hp) {",
        "if valErr != nil {",
      );
      assertKilled(
        tmp,
        "mesh-offload-router-and-peer-validation",
        "SelectOffloadPeer()",
      );
    });
  });

  test("B8: kills dropping IsLocalInterfaceIP default or dialer.Control check in mesh_offload_wiring.go (#3387)", () => {
    withFixtureRepo((tmp) => {
      mutateRel(
        tmp,
        `${UG}/mesh_offload_wiring.go`,
        "isLocalIP = computemesh.IsLocalInterfaceIP",
        "isLocalIP = func(netip.Addr) (bool, error) { return false, nil }",
      );
      assertKilled(
        tmp,
        "mesh-offload-gateway-wiring-and-dialer",
        "newMeshOffloadDialContextWithOptions()",
      );
    });

    withFixtureRepo((tmp) => {
      mutateRel(
        tmp,
        `${UG}/mesh_offload_wiring.go`,
        "if err := checkRemotePeerIP(addrPort.Addr()); err != nil {\n\t\t\t\treturn err\n\t\t\t}",
        "// control check removed",
      );
      assertKilled(
        tmp,
        "mesh-offload-gateway-wiring-and-dialer",
        "dialer.Control missing checkRemotePeerIP()",
      );
    });
  });

  test("B9: kills dropping Proxy = nil, DialTLSContext = nil, or ErrUseLastResponse in newMeshOffloadHTTPClientWithOptions (#3315)", () => {
    withFixtureRepo((tmp) => {
      mutateRel(
        tmp,
        `${UG}/mesh_offload_wiring.go`,
        "tr.Proxy = nil",
        "// proxy inherited from env",
      );
      assertKilled(
        tmp,
        "mesh-offload-gateway-wiring-and-dialer",
        "newMeshOffloadHTTPClientWithOptions()",
      );
    });

    withFixtureRepo((tmp) => {
      mutateRel(
        tmp,
        `${UG}/mesh_offload_wiring.go`,
        "return http.ErrUseLastResponse",
        "return nil",
      );
      mutateRel(
        tmp,
        `${UG}/mesh_offload_wiring.go`,
        "return http.ErrUseLastResponse",
        "return nil",
      );
      assertKilled(
        tmp,
        "mesh-offload-gateway-wiring-and-dialer",
        "newMeshOffloadHTTPClientWithOptions()",
      );
    });
  });

  test("B10: kills bypassing peerTargetEndpointURL before http.NewRequestWithContext in upstream_mesh_offload.go (#3315/#3387)", () => {
    withFixtureRepo((tmp) => {
      mutateRel(
        tmp,
        `${UG}/upstream_mesh_offload.go`,
        "targetURL, urlErr := peerTargetEndpointURL(target.BaseURL, endpointSuffix, sess.offloadReq.SelfEndpoints)\n\t\tif urlErr != nil {\n\t\t\tattemptCancel()\n\t\t\tsess.RecordFailure()\n\t\t\tcontinue\n\t\t}",
        "targetURL := target.BaseURL + endpointSuffix",
      );
      assertKilled(
        tmp,
        "mesh-offload-gateway-wiring-and-dialer",
        "dispatchMeshPeerAttempts()",
      );
    });
  });

  test("B11: kills adding an unguarded offload HTTP client or dialer in computemesh/ or unifiedgateway/mesh_offload_* (#3315/#3387)", () => {
    withFixtureRepo((tmp) => {
      writeRel(
        tmp,
        `${UG}/mesh_offload_rogue.go`,
        `package unifiedgateway
import "net/http"
func rogueOffload(url string) (*http.Response, error) {
  client := &http.Client{}
  req, err := http.NewRequest(http.MethodPost, url, nil)
  if err != nil {
    return nil, err
  }
  return client.Do(req)
}
`,
      );
      assertKilled(
        tmp,
        "mesh-offload-no-unguarded-outbound-client",
        "unauthorized outbound network primitive",
      );
    });

    withFixtureRepo((tmp) => {
      writeRel(
        tmp,
        `${CM}/rogue_probe.go`,
        `package computemesh
import "net"
func probePeer(addr string) error {
  c, err := net.Dial("tcp", addr)
  if err != nil {
    return err
  }
  return c.Close()
}
`,
      );
      assertKilled(
        tmp,
        "mesh-offload-no-unguarded-outbound-client",
        "net.Dial(",
      );
    });
  });

  test("B12: kills dropping IsValidPort in newMeshOffloadDialContextWithOptions (#3387)", () => {
    withFixtureRepo((tmp) => {
      mutateRelAll(
        tmp,
        `${UG}/mesh_offload_wiring.go`,
        "!computemesh.IsValidPort(port)",
        'port == ""',
      );
      assertKilled(
        tmp,
        "mesh-offload-gateway-wiring-and-dialer",
        "newMeshOffloadDialContextWithOptions()",
      );
    });
  });
});
