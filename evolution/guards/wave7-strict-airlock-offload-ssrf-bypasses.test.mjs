import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  GUARD_ID,
  checkWave7StrictAirlockOffloadSsrfRatchet,
  scanGoAirlockRegexUsage,
  scanGoMeshOffloadNetworkBoundary,
} from "./wave7-strict-airlock-offload-ssrf-ratchet.mjs";

const GUARD_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(GUARD_DIR, "../..");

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
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "linger-guard73-r2-"));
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

describe("Guard 73 R2 Decoy-Bypass Mutation Kills (P0-1 through P2-2)", () => {
  test("P0-1a: decoy struct with full Control hook before gutted &net.Dialer{} is killed", () => {
    withFixtureRepo((tmp) => {
      const file = `${UG}/mesh_offload_wiring.go`;
      const abs = path.join(tmp, file);
      const src = fs.readFileSync(abs, "utf8");
      const startMarker = "\tdialer := &net.Dialer{";
      const endMarker =
        "\treturn func(ctx context.Context, network, address string) (net.Conn, error) {";
      const startIdx = src.indexOf(startMarker);
      const endIdx = src.indexOf(endMarker);
      assert.ok(startIdx > 0 && endIdx > startIdx);
      const originalDialerBlock = src.slice(startIdx, endIdx);
      const decoyControl = originalDialerBlock.replace(
        "\tdialer := &net.Dialer{",
        "\ttype decoyCfg struct { Timeout time.Duration; KeepAlive time.Duration; Control func(string, string, syscall.RawConn) error }\n\t_ = &decoyCfg{",
      );
      const guttedDialer = [
        "\tdialer := &net.Dialer{",
        "\t\tTimeout: timeout,",
        "\t\tControl: func(_, _ string, _ syscall.RawConn) error { return nil },",
        "\t}",
        "",
      ].join("\n");
      fs.writeFileSync(
        abs,
        src.slice(0, startIdx) +
          decoyControl +
          guttedDialer +
          src.slice(endIdx),
        "utf8",
      );
      assertKilled(
        tmp,
        "mesh-offload-gateway-wiring-and-dialer",
        "net.Dialer dialer.Control missing",
      );
    });
  });

  test("P0-1b: post-literal dialer.Control overwrite and early return nil inside Control are killed", () => {
    withFixtureRepo((tmp) => {
      mutateRel(
        tmp,
        `${UG}/mesh_offload_wiring.go`,
        "\treturn func(ctx context.Context, network, address string) (net.Conn, error) {",
        "\tdialer.Control = nil\n\treturn func(ctx context.Context, network, address string) (net.Conn, error) {",
      );
      assertKilled(
        tmp,
        "mesh-offload-gateway-wiring-and-dialer",
        "must not reassign dialer or mutate dialer.Control",
      );
    });

    withFixtureRepo((tmp) => {
      mutateRel(
        tmp,
        `${UG}/mesh_offload_wiring.go`,
        "\t\tControl: func(_, address string, _ syscall.RawConn) error {",
        "\t\tControl: func(_, address string, _ syscall.RawConn) error {\n\t\t\treturn nil",
      );
      assertKilled(
        tmp,
        "mesh-offload-gateway-wiring-and-dialer",
        "must not return nil before all guards execute",
      );
    });
  });

  test("P0-2a: early unguarded DNS-arm dialer.DialContext(ctx, network, address) before DNS guards is killed", () => {
    withFixtureRepo((tmp) => {
      mutateRel(
        tmp,
        `${UG}/mesh_offload_wiring.go`,
        "\t\tif !computemesh.IsAllowedOffloadPeerHost(rawHost) {",
        "\t\tif conn, err := dialer.DialContext(ctx, network, address); err == nil { return conn, nil }\n\t\tif !computemesh.IsAllowedOffloadPeerHost(rawHost) {",
      );
      assertKilled(
        tmp,
        "mesh-offload-gateway-wiring-and-dialer",
        "DNS resolution path must invoke",
      );
    });
  });

  test("P0-2b: early DNS-arm dialer.DialContext with synthesized host:port before DNS guards is killed", () => {
    withFixtureRepo((tmp) => {
      mutateRel(
        tmp,
        `${UG}/mesh_offload_wiring.go`,
        "\t\tif !computemesh.IsAllowedOffloadPeerHost(rawHost) {",
        "\t\tif conn, err := dialer.DialContext(ctx, network, net.JoinHostPort(normHost, port)); err == nil { return conn, nil }\n\t\tif !computemesh.IsAllowedOffloadPeerHost(rawHost) {",
      );
      assertKilled(
        tmp,
        "mesh-offload-gateway-wiring-and-dialer",
        "DNS resolution path must invoke",
      );
    });
  });

  test("P0-2c: goroutine-wrapped early raw dial before IP-literal guards (pre-branch and in-branch) is killed", () => {
    withFixtureRepo((tmp) => {
      mutateRel(
        tmp,
        `${UG}/mesh_offload_wiring.go`,
        "\t\tif ip, parseErr := netip.ParseAddr(normHost); parseErr == nil {",
        "\t\tgo dialer.DialContext(ctx, network, address)\n\t\tif ip, parseErr := netip.ParseAddr(normHost); parseErr == nil {",
      );
      assertKilled(
        tmp,
        "mesh-offload-gateway-wiring-and-dialer",
        "must not invoke dialer.DialContext() before IP-literal/DNS validation branches",
      );
    });

    withFixtureRepo((tmp) => {
      mutateRel(
        tmp,
        `${UG}/mesh_offload_wiring.go`,
        "\t\t\tif err := checkRemotePeerIP(ip); err != nil {",
        "\t\t\tgo dialer.DialContext(ctx, network, net.JoinHostPort(ip.String(), port))\n\t\t\tif err := checkRemotePeerIP(ip); err != nil {",
      );
      assertKilled(
        tmp,
        "mesh-offload-gateway-wiring-and-dialer",
        "IP-literal branch must invoke checkRemotePeerIP() before every dialer.DialContext()",
      );
    });
  });

  test("P0-2d: raw address passthrough and IP-literal fallthrough to DNS are killed", () => {
    withFixtureRepo((tmp) => {
      mutateRel(
        tmp,
        `${UG}/mesh_offload_wiring.go`,
        "\t\t\treturn dialer.DialContext(ctx, network, canonHP)",
        "\t\t\treturn dialer.DialContext(ctx, network, address)",
      );
      assertKilled(
        tmp,
        "mesh-offload-gateway-wiring-and-dialer",
        "must not pass raw/literal address",
      );
    });

    withFixtureRepo((tmp) => {
      mutateRel(
        tmp,
        `${UG}/mesh_offload_wiring.go`,
        "\t\t\treturn dialer.DialContext(ctx, network, canonHP)",
        "\t\t\t_, _ = dialer.DialContext(ctx, network, canonHP)",
      );
      assertKilled(
        tmp,
        "mesh-offload-gateway-wiring-and-dialer",
        "IP-literal branch must unconditionally return before DNS resolution",
      );
    });
  });

  test("P1-1a: early RoundTrip call after guardHTTPBoundary before inspectAndRewriteRequest is killed", () => {
    withFixtureRepo((tmp) => {
      mutateRel(
        tmp,
        `${PRIV}/airlock_proxy.go`,
        "\tproto := t.core.resolveWireProtocol(req)",
        "\t_, _ = t.next.RoundTrip(req)\n\tproto := t.core.resolveWireProtocol(req)",
      );
      assertKilled(
        tmp,
        "airlock-proxy-fail-closed-boundary",
        "RoundTrip() invokes t.next.RoundTrip() inside [guardHTTPBoundary, cloneRewrittenRequest)",
      );
    });

    withFixtureRepo((tmp) => {
      mutateRel(
        tmp,
        `${PRIV}/airlock_proxy.go`,
        "\tinspected, rej, err := t.core.inspectAndRewriteRequest(req.Context(), bodyGuard.shallowRequestWithManagedBody(req), proto)",
        "\t_, _ = t.next.RoundTrip(req)\n\tinspected, rej, err := t.core.inspectAndRewriteRequest(req.Context(), bodyGuard.shallowRequestWithManagedBody(req), proto)",
      );
      assertKilled(
        tmp,
        "airlock-proxy-fail-closed-boundary",
        "RoundTrip() invokes t.next.RoundTrip() inside [guardHTTPBoundary, cloneRewrittenRequest)",
      );
    });
  });

  test("P1-1b: early RoundTrip call between rej != nil and ActionBlock, and right before cloneRewrittenRequest, are killed", () => {
    withFixtureRepo((tmp) => {
      mutateRel(
        tmp,
        `${PRIV}/airlock_proxy.go`,
        "\tif inspected.action == ActionBlock {\n\t\tif inspected.resolved.FallbackLocal && t.core.localFallbackResolver != nil {",
        "\t_, _ = t.next.RoundTrip(req)\n\tif inspected.action == ActionBlock {\n\t\tif inspected.resolved.FallbackLocal && t.core.localFallbackResolver != nil {",
      );
      assertKilled(
        tmp,
        "airlock-proxy-fail-closed-boundary",
        "RoundTrip() invokes t.next.RoundTrip() inside [guardHTTPBoundary, cloneRewrittenRequest)",
      );
    });

    withFixtureRepo((tmp) => {
      mutateRel(
        tmp,
        `${PRIV}/airlock_proxy.go`,
        "\toutReq := cloneRewrittenRequest(req, inspected.rewrittenBody)",
        "\t_, _ = t.next.RoundTrip(req)\n\toutReq := cloneRewrittenRequest(req, inspected.rewrittenBody)",
      );
      assertKilled(
        tmp,
        "airlock-proxy-fail-closed-boundary",
        "RoundTrip() invokes t.next.RoundTrip() inside [guardHTTPBoundary, cloneRewrittenRequest)",
      );
    });
  });

  test("P1-1c: early ServeHTTP calls inside [guardHTTPBoundary, cloneRewrittenRequest) are killed", () => {
    withFixtureRepo((tmp) => {
      mutateRel(
        tmp,
        `${PRIV}/airlock_proxy.go`,
        "\tinspected, rej, err := h.core.inspectAndRewriteRequest(r.Context(), r, proto)",
        "\th.next.ServeHTTP(w, r)\n\tinspected, rej, err := h.core.inspectAndRewriteRequest(r.Context(), r, proto)",
      );
      assertKilled(
        tmp,
        "airlock-proxy-fail-closed-boundary",
        "ServeHTTP() invokes h.next.ServeHTTP() inside [guardHTTPBoundary, cloneRewrittenRequest)",
      );
    });

    withFixtureRepo((tmp) => {
      mutateRel(
        tmp,
        `${PRIV}/airlock_proxy.go`,
        "\tif inspected.action == ActionBlock {\n\t\tif inspected.resolved.FallbackLocal && h.core.localFallbackResolver != nil {",
        "\th.next.ServeHTTP(w, r)\n\tif inspected.action == ActionBlock {\n\t\tif inspected.resolved.FallbackLocal && h.core.localFallbackResolver != nil {",
      );
      assertKilled(
        tmp,
        "airlock-proxy-fail-closed-boundary",
        "ServeHTTP() invokes h.next.ServeHTTP() inside [guardHTTPBoundary, cloneRewrittenRequest)",
      );
    });

    withFixtureRepo((tmp) => {
      mutateRel(
        tmp,
        `${PRIV}/airlock_proxy.go`,
        "\toutReq := cloneRewrittenRequest(r, inspected.rewrittenBody)",
        "\th.next.ServeHTTP(w, r)\n\toutReq := cloneRewrittenRequest(r, inspected.rewrittenBody)",
      );
      assertKilled(
        tmp,
        "airlock-proxy-fail-closed-boundary",
        "ServeHTTP() invokes h.next.ServeHTTP() inside [guardHTTPBoundary, cloneRewrittenRequest)",
      );
    });
  });

  test("P1-1d: ProtocolUnknown non-read-only passthrough and disjunction bypass are killed", () => {
    withFixtureRepo((tmp) => {
      mutateRel(
        tmp,
        `${PRIV}/airlock_proxy.go`,
        "\t\tif isSafeReadOnlyMethod(req.Method) {",
        "\t\tif isSafeReadOnlyMethod(req.Method) || true {",
      );
      assertKilled(
        tmp,
        "airlock-proxy-fail-closed-boundary",
        "RoundTrip() invokes t.next.RoundTrip() inside [guardHTTPBoundary, cloneRewrittenRequest)",
      );
    });
  });

  test("P1-2a: dot-imported net/http helpers (Get/Post/Head/PostForm) and var/new(Client|Transport) are killed", () => {
    const httpDotSamples = [
      `func rogue(u string) { _, _ = Get(u) }`,
      `func rogue(u string) { _, _ = Post(u, "text/plain", nil) }`,
      `func rogue(u string) { _, _ = Head(u) }`,
      `func rogue(u string) { _, _ = PostForm(u, nil) }`,
      `func rogue() { var c Client; _ = c }`,
      `func rogue() { _ = new(Client) }`,
      `func rogue() { var tr Transport; _ = tr }`,
      `func rogue() { _ = new(Transport) }`,
      `func rogue() { _ = &Transport{} }`,
      `var (\n\tc Client\n)`,
    ];
    for (const body of httpDotSamples) {
      withFixtureRepo((tmp) => {
        writeRel(
          tmp,
          `${UG}/mesh_offload_dot_http_rogue.go`,
          `package unifiedgateway\nimport . "net/http"\n${body}\n`,
        );
        assertKilled(
          tmp,
          "mesh-offload-no-unguarded-outbound-client",
          "mesh_offload_dot_http_rogue.go",
        );
      });
    }

    // Method call m.Get(...) under dot-import must NOT false-positive.
    const cleanDot = `
      package unifiedgateway
      import . "net/http"
      func readHeader(h Header) string {
        return h.Get("X-Test")
      }
    `;
    const hits = scanGoMeshOffloadNetworkBoundary(
      cleanDot,
      `${UG}/mesh_offload_dot_clean.go`,
      {},
    );
    assert.equal(
      hits.length,
      0,
      `Unexpected false positive on method h.Get(): ${JSON.stringify(hits)}`,
    );
  });

  test("P1-2b: dot-imported net var/new(Dialer) and grouped var Dialer are killed", () => {
    const netDotSamples = [
      `func rogue() { var d Dialer; _ = d }`,
      `func rogue() { _ = new(Dialer) }`,
      `var (\n\td Dialer\n)`,
    ];
    for (const body of netDotSamples) {
      withFixtureRepo((tmp) => {
        writeRel(
          tmp,
          `${UG}/mesh_offload_dot_net_rogue.go`,
          `package unifiedgateway\nimport . "net"\n${body}\n`,
        );
        assertKilled(
          tmp,
          "mesh-offload-no-unguarded-outbound-client",
          "mesh_offload_dot_net_rogue.go",
        );
      });
    }
  });

  test("P2-1: poisoned NewRequestWithContext + client.Do and targetURL/req.URL mutation in dispatchMeshPeerAttempts are killed", () => {
    withFixtureRepo((tmp) => {
      mutateRel(
        tmp,
        `${UG}/upstream_mesh_offload.go`,
        "\t\tbodyBytes, encErr := buildBody(target.ModelID)",
        '\t\tpoison, _ := http.NewRequestWithContext(attemptCtx, http.MethodGet, "http://169.254.169.254/", nil)\n\t\t_, _ = client.Do(poison)\n\t\tbodyBytes, encErr := buildBody(target.ModelID)',
      );
      assertKilled(
        tmp,
        "mesh-offload-gateway-wiring-and-dialer",
        "dispatchMeshPeerAttempts()",
      );
    });

    withFixtureRepo((tmp) => {
      mutateRel(
        tmp,
        `${UG}/upstream_mesh_offload.go`,
        "\t\tbodyBytes, encErr := buildBody(target.ModelID)",
        '\t\ttargetURL = "http://169.254.169.254/"\n\t\tbodyBytes, encErr := buildBody(target.ModelID)',
      );
      assertKilled(
        tmp,
        "mesh-offload-gateway-wiring-and-dialer",
        "must not reassign targetURL",
      );
    });

    withFixtureRepo((tmp) => {
      mutateRel(
        tmp,
        `${UG}/upstream_mesh_offload.go`,
        "\t\tresp, doErr := client.Do(req)",
        '\t\treq.Host = "169.254.169.254"\n\t\tresp, doErr := client.Do(req)',
      );
      assertKilled(
        tmp,
        "mesh-offload-gateway-wiring-and-dialer",
        "must not reassign req or mutate req.URL/.Host",
      );
    });
  });

  test("P2-2: regexp2 imports and *regexp.Regexp / QuoteMeta selectors in airlock_*.go are killed (without comment FP)", () => {
    withFixtureRepo((tmp) => {
      writeRel(
        tmp,
        `${PRIV}/airlock_9998_regexp2.go`,
        `package privacy\nimport re2 "github.com/dlclark/regexp2"\nfunc bad(s string) bool { r := re2.MustCompile("a+", 0); ok, _ := r.MatchString(s); return ok }\n`,
      );
      assertKilled(
        tmp,
        "airlock-3440-3633-crossblock-column-html-cpu",
        "regexp2",
      );
    });

    withFixtureRepo((tmp) => {
      writeRel(
        tmp,
        `${PRIV}/airlock_9997_type_ref.go`,
        `package privacy\nfunc bad(re *regexp.Regexp) bool { return re != nil }\n`,
      );
      assertKilled(
        tmp,
        "airlock-3440-3633-crossblock-column-html-cpu",
        "regexp.Regexp",
      );
    });

    withFixtureRepo((tmp) => {
      writeRel(
        tmp,
        `${PRIV}/airlock_9996_quotemeta.go`,
        `package privacy\nfunc bad(s string) string { return regexp.QuoteMeta(s) }\n`,
      );
      assertKilled(
        tmp,
        "airlock-3440-3633-crossblock-column-html-cpu",
        "regexp.QuoteMeta",
      );
    });

    // Comment-only mentions and string literals must NOT trigger false positives.
    const safeCommentOnly = `
      package privacy
      // Avoid *regexp.Regexp and github.com/dlclark/regexp2 on hot path.
      const note = "regexp.Regexp regexp2.MustCompile"
      func ok(s string) bool { return len(s) > 0 }
    `;
    assert.deepEqual(scanGoAirlockRegexUsage(safeCommentOnly), []);
  });
});
