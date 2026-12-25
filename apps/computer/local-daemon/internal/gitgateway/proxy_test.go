package gitgateway

import (
	"bytes"
	"compress/gzip"
	"compress/zlib"
	"crypto/sha1"
	"encoding/binary"
	"encoding/hex"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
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
		body, _ := io.ReadAll(resp.Body)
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
	if _, err := proxy.MintLease(OperationLeaseSpec{OperationID: "op-disabled"}); err != ErrPolicyDisabled {
		t.Fatalf("MintLease on disabled policy = %v, want ErrPolicyDisabled", err)
	}
}

func TestHexOIDHelper(t *testing.T) {
	validSHA1 := hex.EncodeToString(make([]byte, 20))
	if !isHexOID(validSHA1) || !isZeroOID(validSHA1) {
		t.Fatal("expected valid zero SHA-1 OID")
	}
}
