package gitgateway

import (
	"bytes"
	"compress/gzip"
	"compress/zlib"
	"crypto/sha1"
	"encoding/binary"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/simplexai-labs/linger/secguard-go/airgap"
)

const testRealPAT = "github_pat_SUPER_SECRET_HOST_CREDENTIAL_999999"

func buildPktLine(payload string) []byte {
	return []byte(fmt.Sprintf("%04x%s", len(payload)+4, payload))
}

func buildTestCommitObject(treeOID string, parents []string, msg string) (string, []byte) {
	var b strings.Builder
	fmt.Fprintf(&b, "tree %s\n", treeOID)
	for _, p := range parents {
		fmt.Fprintf(&b, "parent %s\n", p)
	}
	b.WriteString("author Test <test@example.com> 1700000000 +0000\n")
	b.WriteString("committer Test <test@example.com> 1700000000 +0000\n\n")
	b.WriteString(msg)
	body := []byte(b.String())
	oid := hashGitObject("commit", body, 20)
	return oid, body
}

func buildTestPackfile(commits [][]byte) []byte {
	var buf bytes.Buffer
	buf.WriteString("PACK")
	_ = binary.Write(&buf, binary.BigEndian, uint32(2))
	_ = binary.Write(&buf, binary.BigEndian, uint32(len(commits)))
	for _, commit := range commits {
		size := len(commit)
		first := byte((gitObjCommit << 4) | (size & 0x0f))
		size >>= 4
		if size > 0 {
			first |= 0x80
		}
		buf.WriteByte(first)
		for size > 0 {
			b := byte(size & 0x7f)
			size >>= 7
			if size > 0 {
				b |= 0x80
			}
			buf.WriteByte(b)
		}
		zw := zlib.NewWriter(&buf)
		_, _ = zw.Write(commit)
		_ = zw.Close()
	}
	sum := sha1.Sum(buf.Bytes())
	buf.Write(sum[:])
	return buf.Bytes()
}

func TestGitGatewayPolicyAndProxyEnforcement(t *testing.T) {
	var upstreamHits atomic.Int64
	var lastUpstreamAuth atomic.Value

	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		upstreamHits.Add(1)
		lastUpstreamAuth.Store(r.Header.Get("Authorization"))
		if r.URL.Path == "/api/repos/oldwinter/linger/pulls/999" {
			// Simulate accidental upstream error echoing Authorization/PAT + cookies.
			w.Header().Set("Set-Cookie", "gh_sess=secret")
			w.Header().Set("WWW-Authenticate", "Bearer "+testRealPAT)
			w.WriteHeader(http.StatusBadGateway)
			_, _ = w.Write([]byte("upstream failure leaked " + testRealPAT))
			return
		}
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(`{"ok":true}`))
	}))
	t.Cleanup(upstream.Close)

	var logBuf bytes.Buffer
	logger := slog.New(slog.NewTextHandler(&logBuf, &slog.HandlerOptions{Level: slog.LevelDebug}))

	proxy, err := NewProxy(ProxyOptions{
		Policy: Policy{
			Enabled:       true,
			AllowedRepos:  []string{"oldwinter/linger"},
			AllowPRCreate: true,
			AllowPRMerge:  true, // Must be ignored/forced false in Phase-1!
		},
		Tokens:             NewStaticPATSource(testRealPAT),
		Logger:             logger,
		Transport:          upstream.Client().Transport,
		GitUpstreamBaseURL: upstream.URL + "/git-up",
		APIUpstreamBaseURL: upstream.URL + "/api",
	})
	if err != nil {
		t.Fatalf("NewProxy: %v", err)
	}
	t.Cleanup(func() { _ = proxy.Close() })

	lease, err := proxy.MintLease(OperationLeaseSpec{
		OperationID: "op-1",
		AgentID:     "agent-arch",
	})
	if err != nil {
		t.Fatalf("MintLease: %v", err)
	}
	t.Cleanup(lease.Release)

	sweepLease, err := proxy.MintLease(OperationLeaseSpec{
		OperationID:   "op-sweep",
		AgentID:       "agent-arch",
		ReadOnlySweep: true,
	})
	if err != nil {
		t.Fatalf("MintLease(sweep): %v", err)
	}
	t.Cleanup(sweepLease.Release)

	doReq := func(method, url, token string, body []byte, contentEncoding string) *http.Response {
		t.Helper()
		req, reqErr := http.NewRequest(method, url, bytes.NewReader(body))
		if reqErr != nil {
			t.Fatal(reqErr)
		}
		if token != "" {
			req.Header.Set("Authorization", "Bearer "+token)
		}
		if contentEncoding != "" {
			req.Header.Set("Content-Encoding", contentEncoding)
		}
		resp, doErr := http.DefaultClient.Do(req)
		if doErr != nil {
			t.Fatal(doErr)
		}
		return resp
	}

	treeOID := strings.Repeat("a", 40)
	zeroOID := strings.Repeat("0", 40)
	baseOID, _ := buildTestCommitObject(treeOID, nil, "base commit\n")
	childOID, childBody := buildTestCommitObject(treeOID, []string{baseOID}, "ff child commit\n")
	divergedOID, divergedBody := buildTestCommitObject(treeOID, []string{strings.Repeat("b", 40)}, "amended force commit\n")

	t.Run("missing_token_returns_401_with_zero_upstream_hits", func(t *testing.T) {
		before := upstreamHits.Load()
		resp := doReq(http.MethodGet, lease.APIBaseURL+"/repos/oldwinter/linger/pulls", "", nil, "")
		defer resp.Body.Close()
		if resp.StatusCode != http.StatusUnauthorized {
			t.Fatalf("status = %d, want 401", resp.StatusCode)
		}
		if upstreamHits.Load() != before {
			t.Fatal("unauthorized request reached upstream")
		}
	})

	t.Run("allowlisted_feature_branch_create_and_ff_push_succeed_including_gzip", func(t *testing.T) {
		// 1. Brand new feature branch (old == zero).
		var raw bytes.Buffer
		raw.Write(buildPktLine(fmt.Sprintf("%s %s refs/heads/feat/glass-passport\x00report-status\n", zeroOID, childOID)))
		raw.WriteString("0000")
		raw.Write(buildTestPackfile([][]byte{childBody}))

		resp := doReq(http.MethodPost, lease.GitBaseURL+"/oldwinter/linger.git/git-receive-pack", lease.CapabilityToken, raw.Bytes(), "")
		defer resp.Body.Close()
		if resp.StatusCode != http.StatusOK {
			b, _ := io.ReadAll(resp.Body)
			t.Fatalf("new feature branch push status = %d, body = %s", resp.StatusCode, b)
		}

		// 2. Fast-forward update with gzip Content-Encoding.
		var ff bytes.Buffer
		ff.Write(buildPktLine(fmt.Sprintf("%s %s refs/heads/feat/glass-passport\x00report-status\n", baseOID, childOID)))
		ff.WriteString("0000")
		ff.Write(buildTestPackfile([][]byte{childBody}))
		var gz bytes.Buffer
		zw := gzip.NewWriter(&gz)
		_, _ = zw.Write(ff.Bytes())
		_ = zw.Close()

		resp2 := doReq(http.MethodPost, lease.GitBaseURL+"/oldwinter/linger.git/git-receive-pack", lease.CapabilityToken, gz.Bytes(), "gzip")
		defer resp2.Body.Close()
		if resp2.StatusCode != http.StatusOK {
			b, _ := io.ReadAll(resp2.Body)
			t.Fatalf("gzipped ff push status = %d, body = %s", resp2.StatusCode, b)
		}
	})

	t.Run("hard_fences_block_upstream_main_tags_force_merge_and_sweep_with_zero_upstream_bytes", func(t *testing.T) {
		makeReceivePack := func(oldOID, newOID, ref string, pack [][]byte) []byte {
			var b bytes.Buffer
			b.Write(buildPktLine(fmt.Sprintf("%s %s %s\x00report-status\n", oldOID, newOID, ref)))
			b.WriteString("0000")
			if len(pack) > 0 {
				b.Write(buildTestPackfile(pack))
			}
			return b.Bytes()
		}

		cases := []struct {
			name   string
			method string
			url    string
			token  string
			body   []byte
		}{
			{
				name:   "deny_simplexai_labs_push",
				method: http.MethodPost,
				url:    lease.GitBaseURL + "/simplexai-labs/linger.git/git-receive-pack",
				token:  lease.CapabilityToken,
				body:   makeReceivePack(zeroOID, childOID, "refs/heads/feat/ok", [][]byte{childBody}),
			},
			{
				name:   "deny_refs_heads_main",
				method: http.MethodPost,
				url:    lease.GitBaseURL + "/oldwinter/linger.git/git-receive-pack",
				token:  lease.CapabilityToken,
				body:   makeReceivePack(baseOID, childOID, "refs/heads/main", [][]byte{childBody}),
			},
			{
				name:   "deny_refs_tags",
				method: http.MethodPost,
				url:    lease.GitBaseURL + "/oldwinter/linger.git/git-receive-pack",
				token:  lease.CapabilityToken,
				body:   makeReceivePack(zeroOID, childOID, "refs/tags/v0.99.0", [][]byte{childBody}),
			},
			{
				name:   "deny_non_ff_force_push_amended",
				method: http.MethodPost,
				url:    lease.GitBaseURL + "/oldwinter/linger.git/git-receive-pack",
				token:  lease.CapabilityToken,
				body:   makeReceivePack(baseOID, divergedOID, "refs/heads/feat/glass-passport", [][]byte{divergedBody}),
			},
			{
				name:   "deny_non_ff_force_push_reset_empty_pack",
				method: http.MethodPost,
				url:    lease.GitBaseURL + "/oldwinter/linger.git/git-receive-pack",
				token:  lease.CapabilityToken,
				body:   makeReceivePack(childOID, baseOID, "refs/heads/feat/glass-passport", nil),
			},
			{
				name:   "deny_branch_delete",
				method: http.MethodPost,
				url:    lease.GitBaseURL + "/oldwinter/linger.git/git-receive-pack",
				token:  lease.CapabilityToken,
				body:   makeReceivePack(childOID, zeroOID, "refs/heads/feat/glass-passport", nil),
			},
			{
				name:   "deny_pr_merge_phase1_unconditionally",
				method: http.MethodPut,
				url:    lease.APIBaseURL + "/repos/oldwinter/linger/pulls/42/merge",
				token:  lease.CapabilityToken,
				body:   []byte(`{"merge_method":"squash"}`),
			},
			{
				name:   "deny_secrets_api",
				method: http.MethodGet,
				url:    lease.APIBaseURL + "/repos/oldwinter/linger/actions/secrets",
				token:  lease.CapabilityToken,
			},
			{
				name:   "deny_sweep_receive_pack",
				method: http.MethodPost,
				url:    sweepLease.GitBaseURL + "/oldwinter/linger.git/git-receive-pack",
				token:  sweepLease.CapabilityToken,
				body:   makeReceivePack(zeroOID, childOID, "refs/heads/feat/sweep-escape", [][]byte{childBody}),
			},
			{
				name:   "deny_sweep_receive_pack_discovery",
				method: http.MethodGet,
				url:    sweepLease.GitBaseURL + "/oldwinter/linger.git/info/refs?service=git-receive-pack",
				token:  sweepLease.CapabilityToken,
			},
			{
				name:   "deny_sweep_api_post",
				method: http.MethodPost,
				url:    sweepLease.APIBaseURL + "/repos/oldwinter/linger/pulls",
				token:  sweepLease.CapabilityToken,
				body:   []byte(`{"title":"x","head":"feat/a","base":"main"}`),
			},
			{
				name:   "deny_pr_create_from_protected_head",
				method: http.MethodPost,
				url:    lease.APIBaseURL + "/repos/oldwinter/linger/pulls",
				token:  lease.CapabilityToken,
				body:   []byte(`{"title":"x","head":"main","base":"main"}`),
			},
		}

		for _, tc := range cases {
			t.Run(tc.name, func(t *testing.T) {
				before := upstreamHits.Load()
				resp := doReq(tc.method, tc.url, tc.token, tc.body, "")
				defer resp.Body.Close()
				if resp.StatusCode != http.StatusForbidden {
					b, _ := io.ReadAll(resp.Body)
					t.Fatalf("status = %d, want 403 (body=%s)", resp.StatusCode, b)
				}
				if upstreamHits.Load() != before {
					t.Fatalf("denied request %q forwarded bytes upstream!", tc.name)
				}
			})
		}
	})

	t.Run("sweep_allows_read_only_fetch_and_api_get", func(t *testing.T) {
		resp := doReq(http.MethodGet, sweepLease.GitBaseURL+"/oldwinter/linger.git/info/refs?service=git-upload-pack", sweepLease.CapabilityToken, nil, "")
		defer resp.Body.Close()
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("sweep git-upload-pack status = %d, want 200", resp.StatusCode)
		}
		resp2 := doReq(http.MethodGet, sweepLease.APIBaseURL+"/repos/oldwinter/linger/pulls", sweepLease.CapabilityToken, nil, "")
		defer resp2.Body.Close()
		if resp2.StatusCode != http.StatusOK {
			t.Fatalf("sweep api GET status = %d, want 200", resp2.StatusCode)
		}
	})

	t.Run("pr_create_on_feature_branch_succeeds", func(t *testing.T) {
		resp := doReq(http.MethodPost, lease.APIBaseURL+"/repos/oldwinter/linger/pulls", lease.CapabilityToken, []byte(`{"title":"feat: x","head":"feat/glass-passport","base":"main"}`), "")
		defer resp.Body.Close()
		if resp.StatusCode != http.StatusOK {
			b, _ := io.ReadAll(resp.Body)
			t.Fatalf("PR create status = %d, body = %s", resp.StatusCode, b)
		}
	})

	t.Run("real_pat_never_echoed_in_response_headers_body_or_logs", func(t *testing.T) {
		resp := doReq(http.MethodGet, lease.APIBaseURL+"/repos/oldwinter/linger/pulls/999", lease.CapabilityToken, nil, "")
		defer resp.Body.Close()
		body, readErr := io.ReadAll(resp.Body)
		if readErr != nil {
			t.Fatalf("reading scrubbed upstream error body: %v", readErr)
		}
		if resp.Header.Get("Set-Cookie") != "" || resp.Header.Get("WWW-Authenticate") != "" {
			t.Fatalf("sensitive response headers not stripped: %+v", resp.Header)
		}
		if strings.Contains(string(body), testRealPAT) {
			t.Fatalf("real PAT leaked in error body: %s", body)
		}
		if strings.Contains(logBuf.String(), testRealPAT) {
			t.Fatalf("real PAT leaked in audit logs: %s", logBuf.String())
		}
	})

	t.Run("lease_revocation_takes_effect_immediately", func(t *testing.T) {
		tempLease, err := proxy.MintLease(OperationLeaseSpec{OperationID: "op-revoke"})
		if err != nil {
			t.Fatal(err)
		}
		tempLease.Release()
		resp := doReq(http.MethodGet, tempLease.APIBaseURL+"/repos/oldwinter/linger/pulls", tempLease.CapabilityToken, nil, "")
		defer resp.Body.Close()
		if resp.StatusCode != http.StatusUnauthorized {
			t.Fatalf("revoked lease status = %d, want 401", resp.StatusCode)
		}
	})
}

func TestDefaultPolicyIsFailClosed(t *testing.T) {
	proxy, err := NewProxy(ProxyOptions{
		Policy: Policy{}, // Default Enabled: false
	})
	if err != nil {
		t.Fatal(err)
	}
	defer proxy.Close()
	if _, err := proxy.MintLease(OperationLeaseSpec{OperationID: "op-disabled"}); !errors.Is(err, ErrPolicyDisabled) {
		t.Fatalf("MintLease on disabled policy = %v, want ErrPolicyDisabled", err)
	}
}

func TestValidateCreatePRBodyRejectsCaseVariantDuplicateKeys(t *testing.T) {
	policy := Policy{Enabled: true, AllowedRepos: []string{"oldwinter/linger"}, AllowPRCreate: true}.Normalized()
	for _, body := range []string{
		`{"head":"attacker-org:feat/evil","Head":"oldwinter:feat/clean","base":"main"}`,
		`{"head":"main","Head":"oldwinter:feat/clean","base":"main"}`,
	} {
		if err := validateCreatePRBody([]byte(body), "oldwinter/linger", policy); err == nil {
			t.Fatalf("case-variant duplicate was accepted: %s", body)
		}
	}
}

func TestCheckAPIRouteNormalizesGitSuffixAndEncodedSegments(t *testing.T) {
	policy := Policy{Enabled: true, AllowedRepos: []string{"oldwinter/linger"}, AllowPRCreate: true}.Normalized()
	repo, clean, err := policy.CheckAPIRoute(http.MethodPost, "/repos/oldwinter/linger.git/pulls", false)
	if err != nil || repo != "oldwinter/linger" || clean != "/repos/oldwinter/linger/pulls" {
		t.Fatalf(".git route normalization = %q %q %v", repo, clean, err)
	}
	_, clean, err = policy.CheckAPIRoute(http.MethodGet, "/repos/oldwinter/linger/compare/main...feat%2Fpassport", false)
	if err != nil || clean != "/repos/oldwinter/linger/compare/main...feat%2Fpassport" {
		t.Fatalf("encoded compare branch normalization = %q %v", clean, err)
	}
}

func TestNewProxyDefaultsToDirectPublicOnlyTransport(t *testing.T) {
	proxy, err := NewProxy(ProxyOptions{Policy: Policy{Enabled: true, AllowedRepos: []string{"oldwinter/linger"}}})
	if err != nil {
		t.Fatal(err)
	}
	defer proxy.Close()
	transport, ok := proxy.client.Transport.(*http.Transport)
	if !ok {
		t.Fatalf("transport = %T, want *http.Transport", proxy.client.Transport)
	}
	if transport.Proxy != nil {
		t.Fatal("default GitHub transport inherited an environment proxy")
	}
}

func TestProxyPreservesEscapedSpaceAndUTF8Path(t *testing.T) {
	var escapedPath string
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		escapedPath = r.URL.EscapedPath()
		w.WriteHeader(http.StatusOK)
	}))
	defer upstream.Close()
	proxy, err := NewProxy(ProxyOptions{
		Policy:             Policy{Enabled: true, AllowedRepos: []string{"oldwinter/linger"}},
		Tokens:             NewStaticPATSource("fixture-token"),
		Transport:          upstream.Client().Transport,
		APIUpstreamBaseURL: upstream.URL + "/api",
		GitUpstreamBaseURL: upstream.URL + "/git",
	})
	if err != nil {
		t.Fatal(err)
	}
	defer proxy.Close()
	lease, err := proxy.MintLease(OperationLeaseSpec{OperationID: "path-test"})
	if err != nil {
		t.Fatal(err)
	}
	defer lease.Release()
	for _, tc := range []struct {
		path, want string
	}{
		{lease.APIBaseURL + "/repos/oldwinter/linger/contents/dir%20name/%E4%B8%AD", "/api/repos/oldwinter/linger/contents/dir%20name/%E4%B8%AD"},
		{lease.APIBaseURL + "/repos/oldwinter/linger/contents/100%25.txt", "/api/repos/oldwinter/linger/contents/100%25.txt"},
		{lease.APIBaseURL + "/repos/oldwinter/linger/compare/main...feat%2Fpassport", "/api/repos/oldwinter/linger/compare/main...feat%2Fpassport"},
		{lease.APIBaseURL + "/repos/oldwinter/linger/branches/feat%2Fpassport", "/api/repos/oldwinter/linger/branches/feat%2Fpassport"},
	} {
		req, err := http.NewRequest(http.MethodGet, tc.path, nil)
		if err != nil {
			t.Fatal(err)
		}
		req.Header.Set("Authorization", "Bearer "+lease.CapabilityToken)
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		_ = resp.Body.Close()
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("%s status = %d", tc.path, resp.StatusCode)
		}
		if escapedPath != tc.want {
			t.Fatalf("upstream escaped path = %q, want %q", escapedPath, tc.want)
		}
	}
}

func TestProxyPreservesDoubleEncodedLiteralFilenames(t *testing.T) {
	var escapedPath, decodedPath string
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		escapedPath = r.URL.EscapedPath()
		decodedPath = r.URL.Path
		w.WriteHeader(http.StatusOK)
	}))
	defer upstream.Close()
	proxy, err := NewProxy(ProxyOptions{
		Policy:             Policy{Enabled: true, AllowedRepos: []string{"oldwinter/linger"}},
		Tokens:             NewStaticPATSource("fixture-token"),
		Transport:          upstream.Client().Transport,
		APIUpstreamBaseURL: upstream.URL + "/api",
		GitUpstreamBaseURL: upstream.URL + "/git",
	})
	if err != nil {
		t.Fatal(err)
	}
	defer proxy.Close()
	lease, err := proxy.MintLease(OperationLeaseSpec{OperationID: "double-encoded-filename-test"})
	if err != nil {
		t.Fatal(err)
	}
	defer lease.Release()
	for _, tc := range []struct {
		suffix      string
		wantEscaped string
		wantPath    string
	}{
		{
			suffix:      "/repos/oldwinter/linger/contents/100%2520.txt",
			wantEscaped: "/api/repos/oldwinter/linger/contents/100%2520.txt",
			wantPath:    "/api/repos/oldwinter/linger/contents/100%20.txt",
		},
		{
			suffix:      "/repos/oldwinter/linger/contents/100%2525.txt",
			wantEscaped: "/api/repos/oldwinter/linger/contents/100%2525.txt",
			wantPath:    "/api/repos/oldwinter/linger/contents/100%25.txt",
		},
		{
			suffix:      "/repos/oldwinter/linger/contents/foo%252Fbar",
			wantEscaped: "/api/repos/oldwinter/linger/contents/foo%252Fbar",
			wantPath:    "/api/repos/oldwinter/linger/contents/foo%2Fbar",
		},
	} {
		escapedPath, decodedPath = "", ""
		req, err := http.NewRequest(http.MethodGet, lease.APIBaseURL+tc.suffix, nil)
		if err != nil {
			t.Fatal(err)
		}
		req.Header.Set("Authorization", "Bearer "+lease.CapabilityToken)
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		_ = resp.Body.Close()
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("%s status = %d, want 200", tc.suffix, resp.StatusCode)
		}
		if escapedPath != tc.wantEscaped || decodedPath != tc.wantPath {
			t.Fatalf("%s upstream escaped=%q path=%q; want escaped=%q path=%q", tc.suffix, escapedPath, decodedPath, tc.wantEscaped, tc.wantPath)
		}
	}
}

func TestProxyRejectsExistingLeaseWhenAirgapEnabled(t *testing.T) {
	var hits atomic.Int32
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		w.WriteHeader(http.StatusOK)
	}))
	defer upstream.Close()
	proxy, err := NewProxy(ProxyOptions{
		Policy:             Policy{Enabled: true, AllowedRepos: []string{"oldwinter/linger"}},
		Tokens:             NewStaticPATSource("fixture-token"),
		Transport:          upstream.Client().Transport,
		APIUpstreamBaseURL: upstream.URL,
		GitUpstreamBaseURL: upstream.URL,
	})
	if err != nil {
		t.Fatal(err)
	}
	defer proxy.Close()
	lease, err := proxy.MintLease(OperationLeaseSpec{OperationID: "airgap-test"})
	if err != nil {
		t.Fatal(err)
	}
	defer lease.Release()
	_, _ = airgap.SetEnabled(false, "gitgateway-test", false)
	defer airgap.SetEnabled(false, "gitgateway-test-cleanup", false)
	req, _ := http.NewRequest(http.MethodGet, lease.APIBaseURL+"/repos/oldwinter/linger/pulls", nil)
	req.Header.Set("Authorization", "Bearer "+lease.CapabilityToken)
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("initial request status = %d", resp.StatusCode)
	}
	if _, err := airgap.SetEnabled(true, "gitgateway-test", false); err != nil {
		t.Fatal(err)
	}
	resp, err = http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("airgap request status = %d, want 403", resp.StatusCode)
	}
	if hits.Load() != 1 {
		t.Fatalf("airgap request reached upstream, hits = %d", hits.Load())
	}
}

func TestProxyRejectsEncodedDotDotTraversalEndToEnd(t *testing.T) {
	var upstreamHits atomic.Int32
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		upstreamHits.Add(1)
		w.WriteHeader(http.StatusOK)
	}))
	defer upstream.Close()
	proxy, err := NewProxy(ProxyOptions{
		Policy:             Policy{Enabled: true, AllowedRepos: []string{"oldwinter/linger"}},
		Tokens:             NewStaticPATSource("fixture-token"),
		Transport:          upstream.Client().Transport,
		APIUpstreamBaseURL: upstream.URL,
		GitUpstreamBaseURL: upstream.URL,
	})
	if err != nil {
		t.Fatal(err)
	}
	defer proxy.Close()
	lease, err := proxy.MintLease(OperationLeaseSpec{OperationID: "traversal-test"})
	if err != nil {
		t.Fatal(err)
	}
	defer lease.Release()
	for _, suffix := range []string{
		"/repos/oldwinter/linger/contents/..%2F..%2Fsecrets",
		"/repos/oldwinter/linger/contents/..%2f..%2f..%2fother-repo%2fpulls",
		"/repos/oldwinter/linger/branches/..%2F..%2Fpulls",
		"/repos/oldwinter/linger/contents/%2e%2e%2fsecrets",
		"/repos/oldwinter/linger/contents/%2F..%2Fpulls",
		"/repos/oldwinter/linger/contents/..%252F..%252Fsecrets",
		"/repos/oldwinter/linger/contents/..%252f..%252f..%252fother-repo%252fpulls",
		"/repos/oldwinter/linger/contents/%252e%252e%252fsecrets",
		"/repos/oldwinter/linger/contents/..%25252Fsecrets",
		"/repos/oldwinter/linger/contents/..%252525252Fsecrets",
		"/repos/oldwinter/linger/contents/..%252Fsecrets%25",
		"/repos/oldwinter/linger/contents/..%252F..%252Fsecrets%25ZZ",
		"/repos/oldwinter/linger/contents/..%25252Fsecrets%25",
	} {
		req, err := http.NewRequest(http.MethodGet, lease.APIBaseURL+suffix, nil)
		if err != nil {
			t.Fatal(err)
		}
		req.Header.Set("Authorization", "Bearer "+lease.CapabilityToken)
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		_ = resp.Body.Close()
		if resp.StatusCode != http.StatusForbidden {
			t.Fatalf("%s status = %d, want 403", suffix, resp.StatusCode)
		}
	}
	if upstreamHits.Load() != 0 {
		t.Fatalf("encoded traversal reached upstream %d times", upstreamHits.Load())
	}
}

func TestGatewayAuthHeaderFileAuthenticatesLoopbackOnly(t *testing.T) {
	const realPAT = "github_pat_real_upstream_only"
	var upstreamAuth string
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		upstreamAuth = r.Header.Get("Authorization")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(`{"ok":true}`))
	}))
	defer upstream.Close()
	proxy, err := NewProxy(ProxyOptions{
		Policy:             Policy{Enabled: true, AllowedRepos: []string{"oldwinter/linger"}},
		Tokens:             NewStaticPATSource(realPAT),
		Transport:          upstream.Client().Transport,
		APIUpstreamBaseURL: upstream.URL,
		GitUpstreamBaseURL: upstream.URL,
	})
	if err != nil {
		t.Fatal(err)
	}
	defer proxy.Close()
	lease, err := proxy.MintLease(OperationLeaseSpec{OperationID: "auth-file-test"})
	if err != nil {
		t.Fatal(err)
	}
	defer lease.Release()
	data, err := os.ReadFile(lease.AuthHeaderPath)
	if err != nil {
		t.Fatal(err)
	}
	req, err := http.NewRequest(http.MethodGet, lease.APIBaseURL+"/repos/oldwinter/linger/pulls", nil)
	if err != nil {
		t.Fatal(err)
	}
	line := strings.TrimSpace(string(data))
	key, value, ok := strings.Cut(line, ":")
	if !ok || !strings.EqualFold(strings.TrimSpace(key), "Authorization") {
		t.Fatalf("invalid auth header file: %q", line)
	}
	req.Header.Set("Authorization", strings.TrimSpace(value))
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK || upstreamAuth != "Bearer "+realPAT {
		t.Fatalf("loopback auth status=%d upstream auth=%q", resp.StatusCode, upstreamAuth)
	}
	if strings.Contains(upstreamAuth, lease.CapabilityToken) {
		t.Fatal("capability token leaked upstream")
	}
	configPath, authPath := lease.GlobalConfigPath, lease.AuthHeaderPath
	leaseDir := lease.LeaseDir
	if info, err := os.Stat(leaseDir); err != nil || info.Mode().Perm() != 0o700 {
		t.Fatalf("lease dir mode = %v, err=%v, want 0700", info.Mode().Perm(), err)
	}
	if info, err := os.Stat(filepath.Dir(configPath)); err != nil || info.Mode().Perm() != 0o700 {
		t.Fatalf("gitconfig dir mode = %v, err=%v, want 0700", info.Mode().Perm(), err)
	}
	if info, err := os.Stat(configPath); err != nil || info.Mode().Perm() != 0o600 {
		t.Fatalf("global config mode = %v, err=%v, want 0600", info.Mode().Perm(), err)
	}
	if info, err := os.Stat(authPath); err != nil || info.Mode().Perm() != 0o600 {
		t.Fatalf("auth header mode = %v, err=%v, want 0600", info.Mode().Perm(), err)
	}
	lease.Release()
	for _, path := range []string{leaseDir, configPath, authPath} {
		if _, err := os.Stat(path); !os.IsNotExist(err) {
			t.Fatalf("lease file %q was not removed on release, err=%v", path, err)
		}
	}
}

type trackingTransport struct{ closes atomic.Int32 }

func (t *trackingTransport) RoundTrip(*http.Request) (*http.Response, error) {
	return nil, errors.New("tracking transport should not round trip")
}

func (t *trackingTransport) CloseIdleConnections() { t.closes.Add(1) }

func TestProxyCloseUnregistersAirgapTransport(t *testing.T) {
	transport := &trackingTransport{}
	proxy, err := NewProxy(ProxyOptions{
		Policy:             Policy{Enabled: true, AllowedRepos: []string{"oldwinter/linger"}},
		Transport:          transport,
		APIUpstreamBaseURL: "http://api.test",
		GitUpstreamBaseURL: "http://git.test",
	})
	if err != nil {
		t.Fatal(err)
	}
	_, _ = airgap.SetEnabled(false, "transport-test", false)
	if err := proxy.Close(); err != nil {
		t.Fatal(err)
	}
	closed := transport.closes.Load()
	if _, err := airgap.SetEnabled(true, "transport-test", false); err != nil {
		t.Fatal(err)
	}
	defer airgap.SetEnabled(false, "transport-test-cleanup", false)
	if transport.closes.Load() != closed {
		t.Fatalf("airgap toggling after Proxy.Close used deregistered transport: before=%d after=%d", closed, transport.closes.Load())
	}
}

func TestProxyCloseRemovesActiveLeaseDirectory(t *testing.T) {
	proxy, err := NewProxy(ProxyOptions{
		Policy:             Policy{Enabled: true, AllowedRepos: []string{"oldwinter/linger"}},
		Tokens:             NewStaticPATSource("fixture-token"),
		Transport:          &trackingTransport{},
		APIUpstreamBaseURL: "http://api.test",
		GitUpstreamBaseURL: "http://git.test",
	})
	if err != nil {
		t.Fatal(err)
	}
	lease, err := proxy.MintLease(OperationLeaseSpec{OperationID: "close-cleanup-test"})
	if err != nil {
		_ = proxy.Close()
		t.Fatal(err)
	}
	leaseDir := lease.LeaseDir
	if err := proxy.Close(); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(leaseDir); !os.IsNotExist(err) {
		t.Fatalf("active lease directory survived Proxy.Close: %q, err=%v", leaseDir, err)
	}
}

func TestHexOIDHelper(t *testing.T) {
	validSHA1 := hex.EncodeToString(make([]byte, 20))
	if !isHexOID(validSHA1) || !isZeroOID(validSHA1) {
		t.Fatal("expected valid zero SHA-1 OID")
	}
}

func TestSecurityAuditHardeningPRPathNormalizationEncodingAndPackBomb(t *testing.T) {
	var upstreamHits atomic.Int32
	var lastContentEncoding atomic.Value
	var lastUpstreamPath atomic.Value
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		upstreamHits.Add(1)
		lastContentEncoding.Store(r.Header.Get("Content-Encoding"))
		lastUpstreamPath.Store(r.URL.Path)
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(`{"ok":true}`))
	}))
	defer upstream.Close()

	proxy, err := NewProxy(ProxyOptions{
		Policy: Policy{
			Enabled:       true,
			AllowedRepos:  []string{"oldwinter/linger"},
			AllowPRCreate: true,
		},
		Tokens:             NewStaticPATSource("github_pat_synthetic_audit_token"),
		Transport:          upstream.Client().Transport,
		GitUpstreamBaseURL: upstream.URL + "/git-up",
		APIUpstreamBaseURL: upstream.URL + "/api",
	})
	if err != nil {
		t.Fatal(err)
	}
	defer proxy.Close()
	lease, err := proxy.MintLease(OperationLeaseSpec{OperationID: "op-sec-audit"})
	if err != nil {
		t.Fatal(err)
	}
	defer lease.Release()

	// H-01a: Double trailing slash /pulls// MUST NOT bypass validateCreatePRBody.
	req, _ := http.NewRequest(http.MethodPost, lease.APIBaseURL+"/repos/oldwinter/linger/pulls//", bytes.NewReader([]byte(`{"title":"bypass","head":"main","base":"main"}`)))
	req.Header.Set("Authorization", "Bearer "+lease.CapabilityToken)
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusForbidden || upstreamHits.Load() != 0 {
		t.Fatalf("H-01 double-slash /pulls// bypassed policy! status=%d hits=%d", resp.StatusCode, upstreamHits.Load())
	}
	// H-01a2: A .git repository suffix must normalize before PR interception.
	req, _ = http.NewRequest(http.MethodPost, lease.APIBaseURL+"/repos/oldwinter/linger.git/pulls", bytes.NewReader([]byte(`{"title":"bypass","head":"main","base":"main"}`)))
	req.Header.Set("Authorization", "Bearer "+lease.CapabilityToken)
	resp, err = http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusForbidden || upstreamHits.Load() != 0 {
		t.Fatalf("H-01 .git PR route bypassed policy! status=%d hits=%d", resp.StatusCode, upstreamHits.Load())
	}

	// H-01b: Cross-owner fork PR head rejected with 0 upstream hits.
	req, _ = http.NewRequest(http.MethodPost, lease.APIBaseURL+"/repos/oldwinter/linger/pulls", bytes.NewReader([]byte(`{"title":"fork","head":"attacker-org:feat/evil","base":"main"}`)))
	req.Header.Set("Authorization", "Bearer "+lease.CapabilityToken)
	resp, err = http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusForbidden || upstreamHits.Load() != 0 {
		t.Fatalf("H-01 cross-owner fork head bypassed policy! status=%d hits=%d", resp.StatusCode, upstreamHits.Load())
	}

	// H-01c: Non-allowlisted head branch (not matching AllowedPushRefGlobs) rejected.
	req, _ = http.NewRequest(http.MethodPost, lease.APIBaseURL+"/repos/oldwinter/linger/pulls", bytes.NewReader([]byte(`{"title":"rel","head":"release/v9","base":"main"}`)))
	req.Header.Set("Authorization", "Bearer "+lease.CapabilityToken)
	resp, err = http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusForbidden || upstreamHits.Load() != 0 {
		t.Fatalf("H-01 non-allowlisted head bypassed policy! status=%d hits=%d", resp.StatusCode, upstreamHits.Load())
	}

	// H-01d: Same-owner allowlisted feature branch succeeds and forwards normalized path.
	req, _ = http.NewRequest(http.MethodPost, lease.APIBaseURL+"/repos/oldwinter/linger/pulls//", bytes.NewReader([]byte(`{"title":"ok","head":"oldwinter:feat/clean-pr","base":"main"}`)))
	req.Header.Set("Authorization", "Bearer "+lease.CapabilityToken)
	resp, err = http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusOK || lastUpstreamPath.Load() != "/api/repos/oldwinter/linger/pulls" {
		t.Fatalf("expected normalized /pulls forward: status=%d path=%v", resp.StatusCode, lastUpstreamPath.Load())
	}

	// H-02a: Duplicate Content-Encoding headers rejected fail-closed with 0 additional upstream hits.
	hitsBeforeEnc := upstreamHits.Load()
	_, commitBody := buildTestCommitObject(strings.Repeat("a", 40), nil, "enc test\n")
	var validPktBuf bytes.Buffer
	validPktBuf.Write(buildPktLine(fmt.Sprintf("%s %s refs/heads/feat/enc\x00report-status\n", strings.Repeat("0", 40), strings.Repeat("a", 40))))
	validPktBuf.WriteString("0000")
	validPktBuf.Write(buildTestPackfile([][]byte{commitBody}))
	var gzBuf bytes.Buffer
	gw := gzip.NewWriter(&gzBuf)
	_, _ = gw.Write(validPktBuf.Bytes())
	_ = gw.Close()
	req, _ = http.NewRequest(http.MethodPost, lease.GitBaseURL+"/oldwinter/linger.git/git-receive-pack", bytes.NewReader(gzBuf.Bytes()))
	req.Header.Set("Authorization", "Bearer "+lease.CapabilityToken)
	req.Header.Add("Content-Encoding", "gzip")
	req.Header.Add("Content-Encoding", "identity")
	resp, err = http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusForbidden || upstreamHits.Load() != hitsBeforeEnc {
		t.Fatalf("H-02 duplicate Content-Encoding bypassed policy! status=%d hits=%d vs %d", resp.StatusCode, upstreamHits.Load(), hitsBeforeEnc)
	}

	// H-02b: Valid gzip git-receive-pack forwards verified plaintext with Content-Encoding stripped.
	req, _ = http.NewRequest(http.MethodPost, lease.GitBaseURL+"/oldwinter/linger.git/git-receive-pack", bytes.NewReader(gzBuf.Bytes()))
	req.Header.Set("Authorization", "Bearer "+lease.CapabilityToken)
	req.Header.Set("Content-Encoding", "gzip")
	resp, err = http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusOK || lastContentEncoding.Load() != "" {
		t.Fatalf("expected decompressed forward with empty Content-Encoding, got status=%d enc=%q", resp.StatusCode, lastContentEncoding.Load())
	}

	// H-02c: Packfile zlib decompression bomb trips global budget without OOM.
	var bombPack bytes.Buffer
	bombPack.WriteString("PACK")
	_ = binary.Write(&bombPack, binary.BigEndian, uint32(2))
	_ = binary.Write(&bombPack, binary.BigEndian, uint32(1))
	// Blob type (3) with size 1 MiB (encoded varint).
	bombSize := 1 << 20
	first := byte((3 << 4) | (bombSize & 0x0f))
	rem := bombSize >> 4
	if rem > 0 {
		first |= 0x80
	}
	bombPack.WriteByte(first)
	for rem > 0 {
		b := byte(rem & 0x7f)
		rem >>= 7
		if rem > 0 {
			b |= 0x80
		}
		bombPack.WriteByte(b)
	}
	zw := zlib.NewWriter(&bombPack)
	_, _ = zw.Write(make([]byte, bombSize))
	_ = zw.Close()
	bombPack.Write(make([]byte, 20)) // Trailer placeholder

	if _, bombErr := extractPackCommitParentsWithBudgets(bombPack.Bytes(), 20, 64<<10, 32<<10, 32<<10); bombErr == nil || !strings.Contains(bombErr.Error(), "safety budget") {
		t.Fatalf("H-02 packfile decompression bomb was not blocked by global budget: err=%v", bombErr)
	}
}
