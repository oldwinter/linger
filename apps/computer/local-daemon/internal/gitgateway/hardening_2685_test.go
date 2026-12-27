package gitgateway

import (
	"bytes"
	"encoding/base64"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
)

const testSyntheticPAT2685 = "test-synthetic-pat-value-2685-secret"

func newTestProxy2685(t *testing.T, policy Policy, gitUpstreamURL, apiUpstreamURL string, transport http.RoundTripper) (*Proxy, *bytes.Buffer) {
	t.Helper()
	var logBuf bytes.Buffer
	logger := slog.New(slog.NewTextHandler(&logBuf, &slog.HandlerOptions{Level: slog.LevelDebug}))
	proxy, err := NewProxy(ProxyOptions{
		Policy:             policy,
		Tokens:             NewStaticPATSource(testSyntheticPAT2685),
		Logger:             logger,
		Transport:          transport,
		GitUpstreamBaseURL: gitUpstreamURL,
		APIUpstreamBaseURL: apiUpstreamURL,
	})
	if err != nil {
		t.Fatalf("NewProxy: %v", err)
	}
	t.Cleanup(func() { _ = proxy.Close() })
	return proxy, &logBuf
}

func doProxyReq2685(t *testing.T, method, rawURL, token string, body []byte) *http.Response {
	t.Helper()
	req, err := http.NewRequest(method, rawURL, bytes.NewReader(body))
	if err != nil {
		t.Fatalf("http.NewRequest(%s %s): %v", method, rawURL, err)
	}
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	client := &http.Client{
		CheckRedirect: func(*http.Request, []*http.Request) error {
			return http.ErrUseLastResponse
		},
	}
	resp, err := client.Do(req)
	if err != nil {
		t.Fatalf("client.Do(%s %s): %v", method, rawURL, err)
	}
	return resp
}

func TestRedirectBypassBlockedForAllStatusCodes(t *testing.T) {
	statusCodes := []int{
		http.StatusMovedPermanently,
		http.StatusFound,
		http.StatusSeeOther,
		http.StatusTemporaryRedirect,
		http.StatusPermanentRedirect,
	}

	for _, code := range statusCodes {
		t.Run(fmt.Sprintf("api_status_%d_to_denied_repo", code), func(t *testing.T) {
			var deniedHits atomic.Int32
			var leakedToken atomic.Bool

			upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.URL.Path == "/api/repos/oldwinter/linger/pulls" {
					w.Header().Set("Location", "/api/repos/simplexai-labs/linger/actions/secrets")
					w.WriteHeader(code)
					return
				}
				if strings.Contains(r.URL.Path, "simplexai-labs") {
					deniedHits.Add(1)
					if strings.Contains(r.Header.Get("Authorization"), testSyntheticPAT2685) {
						leakedToken.Store(true)
					}
					w.WriteHeader(http.StatusOK)
					_, _ = w.Write([]byte(`{"leaked":"from_denied_repo"}`))
					return
				}
				w.WriteHeader(http.StatusNotFound)
			}))
			t.Cleanup(upstream.Close)

			proxy, logBuf := newTestProxy2685(t, Policy{
				Enabled:       true,
				AllowedRepos:  []string{"oldwinter/linger", "oldwinter/other-allowed"},
				AllowPRCreate: true,
			}, upstream.URL+"/git-up", upstream.URL+"/api", upstream.Client().Transport)

			lease, err := proxy.MintLease(OperationLeaseSpec{OperationID: "op-redir-api"})
			if err != nil {
				t.Fatal(err)
			}
			t.Cleanup(lease.Release)

			resp := doProxyReq2685(t, http.MethodGet, lease.APIBaseURL+"/repos/oldwinter/linger/pulls", lease.CapabilityToken, nil)
			defer resp.Body.Close()
			body, _ := io.ReadAll(resp.Body)

			if resp.StatusCode != http.StatusForbidden {
				t.Fatalf("status=%d, want 403; body=%s", resp.StatusCode, body)
			}
			if deniedHits.Load() != 0 {
				t.Fatalf("denied repo received %d hits via %d redirect", deniedHits.Load(), code)
			}
			if leakedToken.Load() {
				t.Fatalf("real synthetic PAT leaked to denied repo via %d redirect", code)
			}
			if strings.Contains(string(body), testSyntheticPAT2685) || strings.Contains(logBuf.String(), testSyntheticPAT2685) {
				t.Fatal("real synthetic PAT leaked in response or logs")
			}
		})
	}

	t.Run("api_redirect_to_same_repo_denied_route_and_cross_allowed_repo", func(t *testing.T) {
		var forbiddenHits atomic.Int32
		upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch r.URL.Path {
			case "/api/repos/oldwinter/linger/pulls":
				w.Header().Set("Location", "/api/repos/oldwinter/linger/actions/secrets")
				w.WriteHeader(http.StatusFound)
			case "/api/repos/oldwinter/linger/issues":
				w.Header().Set("Location", "/api/repos/oldwinter/other-allowed/issues")
				w.WriteHeader(http.StatusFound)
			default:
				forbiddenHits.Add(1)
				w.WriteHeader(http.StatusOK)
			}
		}))
		t.Cleanup(upstream.Close)

		proxy, _ := newTestProxy2685(t, Policy{
			Enabled:       true,
			AllowedRepos:  []string{"oldwinter/linger", "oldwinter/other-allowed"},
			AllowPRCreate: true,
		}, upstream.URL+"/git-up", upstream.URL+"/api", upstream.Client().Transport)

		lease, err := proxy.MintLease(OperationLeaseSpec{OperationID: "op-redir-scope"})
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(lease.Release)

		for _, path := range []string{
			"/repos/oldwinter/linger/pulls",
			"/repos/oldwinter/linger/issues",
		} {
			resp := doProxyReq2685(t, http.MethodGet, lease.APIBaseURL+path, lease.CapabilityToken, nil)
			_ = resp.Body.Close()
			if resp.StatusCode != http.StatusForbidden {
				t.Fatalf("GET %s status=%d, want 403", path, resp.StatusCode)
			}
		}
		if forbiddenHits.Load() != 0 {
			t.Fatalf("forbidden redirect target received %d hits", forbiddenHits.Load())
		}
	})

	t.Run("api_post_307_redirect_to_different_write_endpoint_blocked", func(t *testing.T) {
		var targetHits atomic.Int32
		upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Path == "/api/repos/oldwinter/linger/pulls" {
				w.Header().Set("Location", "/api/repos/oldwinter/linger/issues/1/comments")
				w.WriteHeader(http.StatusTemporaryRedirect)
				return
			}
			targetHits.Add(1)
			w.WriteHeader(http.StatusCreated)
		}))
		t.Cleanup(upstream.Close)

		proxy, _ := newTestProxy2685(t, Policy{
			Enabled:       true,
			AllowedRepos:  []string{"oldwinter/linger"},
			AllowPRCreate: true,
		}, upstream.URL+"/git-up", upstream.URL+"/api", upstream.Client().Transport)

		lease, err := proxy.MintLease(OperationLeaseSpec{OperationID: "op-post-redir"})
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(lease.Release)

		resp := doProxyReq2685(t, http.MethodPost, lease.APIBaseURL+"/repos/oldwinter/linger/pulls", lease.CapabilityToken, []byte(`{"title":"ok","head":"feat/ok","base":"main"}`))
		_ = resp.Body.Close()
		if resp.StatusCode != http.StatusForbidden || targetHits.Load() != 0 {
			t.Fatalf("POST 307 redirect to different write endpoint was not blocked: status=%d hits=%d", resp.StatusCode, targetHits.Load())
		}
	})
}

func TestGitPush307And308RedirectToDeniedRepoBlocked(t *testing.T) {
	treeOID := strings.Repeat("a", 40)
	zeroOID := strings.Repeat("0", 40)
	childOID, childBody := buildTestCommitObject(treeOID, nil, "feat: test redirect\n")
	var validPush bytes.Buffer
	validPush.Write(buildPktLine(fmt.Sprintf("%s %s refs/heads/feat/redir-test\x00report-status\n", zeroOID, childOID)))
	validPush.WriteString("0000")
	validPush.Write(buildTestPackfile([][]byte{childBody}))

	wantBasic := "Basic " + base64.StdEncoding.EncodeToString([]byte("x-access-token:"+testSyntheticPAT2685))

	for _, code := range []int{http.StatusTemporaryRedirect, http.StatusPermanentRedirect} {
		t.Run(fmt.Sprintf("git_receive_pack_%d_to_denied_repo", code), func(t *testing.T) {
			var deniedHits atomic.Int32
			var sawBasicAuth atomic.Bool

			upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.URL.Path == "/git-up/oldwinter/linger.git/git-receive-pack" {
					w.Header().Set("Location", "/git-up/simplexai-labs/linger.git/git-receive-pack")
					w.WriteHeader(code)
					return
				}
				if strings.Contains(r.URL.Path, "simplexai-labs") {
					deniedHits.Add(1)
					if r.Header.Get("Authorization") == wantBasic {
						sawBasicAuth.Store(true)
					}
					w.WriteHeader(http.StatusOK)
					return
				}
				w.WriteHeader(http.StatusNotFound)
			}))
			t.Cleanup(upstream.Close)

			proxy, _ := newTestProxy2685(t, Policy{
				Enabled:      true,
				AllowedRepos: []string{"oldwinter/linger"},
			}, upstream.URL+"/git-up", upstream.URL+"/api", upstream.Client().Transport)

			lease, err := proxy.MintLease(OperationLeaseSpec{OperationID: "op-git-redir"})
			if err != nil {
				t.Fatal(err)
			}
			t.Cleanup(lease.Release)

			resp := doProxyReq2685(t, http.MethodPost, lease.GitBaseURL+"/oldwinter/linger.git/git-receive-pack", lease.CapabilityToken, validPush.Bytes())
			defer resp.Body.Close()
			if resp.StatusCode != http.StatusForbidden {
				b, _ := io.ReadAll(resp.Body)
				t.Fatalf("status=%d, want 403; body=%s", resp.StatusCode, b)
			}
			if deniedHits.Load() != 0 || sawBasicAuth.Load() {
				t.Fatalf("git push %d redirect hit denied repo! hits=%d basicAuth=%v", code, deniedHits.Load(), sawBasicAuth.Load())
			}
		})
	}

	t.Run("git_info_refs_redirect_service_escalation_blocked", func(t *testing.T) {
		var escalatedHits atomic.Int32
		upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.URL.RawQuery == "service=git-upload-pack" {
				w.Header().Set("Location", "/git-up/oldwinter/linger.git/info/refs?service=git-receive-pack")
				w.WriteHeader(http.StatusFound)
				return
			}
			escalatedHits.Add(1)
			w.WriteHeader(http.StatusOK)
		}))
		t.Cleanup(upstream.Close)

		proxy, _ := newTestProxy2685(t, Policy{
			Enabled:      true,
			AllowedRepos: []string{"oldwinter/linger"},
		}, upstream.URL+"/git-up", upstream.URL+"/api", upstream.Client().Transport)

		sweepLease, err := proxy.MintLease(OperationLeaseSpec{OperationID: "op-git-sweep-redir", ReadOnlySweep: true})
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(sweepLease.Release)

		resp := doProxyReq2685(t, http.MethodGet, sweepLease.GitBaseURL+"/oldwinter/linger.git/info/refs?service=git-upload-pack", sweepLease.CapabilityToken, nil)
		_ = resp.Body.Close()
		if resp.StatusCode != http.StatusForbidden || escalatedHits.Load() != 0 {
			t.Fatalf("git service escalation redirect was not blocked: status=%d hits=%d", resp.StatusCode, escalatedHits.Load())
		}
	})
}

func TestRedirectRelativePercentEncodedCrossHostAndChain(t *testing.T) {
	var evilHits atomic.Int32
	var evilAuth atomic.Value
	evilServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		evilHits.Add(1)
		evilAuth.Store(r.Header.Get("Authorization"))
		w.WriteHeader(http.StatusOK)
	}))
	t.Cleanup(evilServer.Close)

	var gitHostHits atomic.Int32
	var gitHostAuth atomic.Value
	gitServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gitHostHits.Add(1)
		gitHostAuth.Store(r.Header.Get("Authorization"))
		w.WriteHeader(http.StatusOK)
	}))
	t.Cleanup(gitServer.Close)

	var deniedHits atomic.Int32
	var hop1Hits atomic.Int32
	apiServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.EscapedPath() {
		case "/api/repos/oldwinter/linger/pulls":
			switch r.URL.Query().Get("case") {
			case "relative":
				w.Header().Set("Location", "../../simplexai-labs/linger/actions/secrets")
				w.WriteHeader(http.StatusFound)
			case "encoded":
				w.Header().Set("Location", "/api/repos/oldwinter/linger/branches/main%2Fprotection")
				w.WriteHeader(http.StatusFound)
			case "cross_evil":
				w.Header().Set("Location", evilServer.URL+"/steal")
				w.WriteHeader(http.StatusFound)
			case "cross_git_host":
				w.Header().Set("Location", gitServer.URL+"/api/repos/oldwinter/linger/pulls/1")
				w.WriteHeader(http.StatusFound)
			case "protocol_relative":
				w.Header().Set("Location", "//evil.invalid/api/repos/oldwinter/linger/pulls/1")
				w.WriteHeader(http.StatusFound)
			case "chain_denied":
				w.Header().Set("Location", "/api/repos/oldwinter/linger/pulls/1")
				w.WriteHeader(http.StatusFound)
			case "safe_same_repo":
				w.Header().Set("Location", "/api/repos/oldwinter/linger/pulls/2")
				w.WriteHeader(http.StatusFound)
			default:
				w.WriteHeader(http.StatusOK)
			}
		case "/api/repos/oldwinter/linger/pulls/1":
			hop1Hits.Add(1)
			w.Header().Set("Location", "/api/repos/simplexai-labs/linger/actions/secrets")
			w.WriteHeader(http.StatusFound)
		case "/api/repos/oldwinter/linger/pulls/2":
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`{"ok":"same_repo_redirect"}`))
		default:
			deniedHits.Add(1)
			w.WriteHeader(http.StatusOK)
		}
	}))
	t.Cleanup(apiServer.Close)

	proxy, _ := newTestProxy2685(t, Policy{
		Enabled:      true,
		AllowedRepos: []string{"oldwinter/linger"},
	}, gitServer.URL+"/git-up", apiServer.URL+"/api", apiServer.Client().Transport)

	lease, err := proxy.MintLease(OperationLeaseSpec{OperationID: "op-redir-vectors"})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(lease.Release)

	for _, tc := range []string{"relative", "encoded", "cross_evil", "cross_git_host", "protocol_relative", "chain_denied"} {
		t.Run(tc, func(t *testing.T) {
			resp := doProxyReq2685(t, http.MethodGet, lease.APIBaseURL+"/repos/oldwinter/linger/pulls?case="+tc, lease.CapabilityToken, nil)
			defer resp.Body.Close()
			if resp.StatusCode != http.StatusForbidden {
				b, _ := io.ReadAll(resp.Body)
				t.Fatalf("case %q status=%d, want 403; body=%s", tc, resp.StatusCode, b)
			}
		})
	}
	if deniedHits.Load() != 0 {
		t.Fatalf("denied upstream endpoint received %d hits", deniedHits.Load())
	}
	if evilHits.Load() != 0 || evilAuth.Load() != nil {
		t.Fatalf("non-allowlisted host hit=%d auth=%v", evilHits.Load(), evilAuth.Load())
	}
	if gitHostHits.Load() != 0 || gitHostAuth.Load() != nil {
		t.Fatalf("cross-host allowlisted server hit=%d auth=%v", gitHostHits.Load(), gitHostAuth.Load())
	}
	if hop1Hits.Load() != 1 {
		t.Fatalf("chain hop 1 expected 1 hit before hop 2 deny, got %d", hop1Hits.Load())
	}

	t.Run("safe_same_repo_redirect_succeeds", func(t *testing.T) {
		resp := doProxyReq2685(t, http.MethodGet, lease.APIBaseURL+"/repos/oldwinter/linger/pulls?case=safe_same_repo", lease.CapabilityToken, nil)
		defer resp.Body.Close()
		body, _ := io.ReadAll(resp.Body)
		if resp.StatusCode != http.StatusOK || !strings.Contains(string(body), "same_repo_redirect") {
			t.Fatalf("safe same-repo redirect failed: status=%d body=%s", resp.StatusCode, body)
		}
	})
}

func TestValidateCreatePRBodyRejectsCrossOwnerAndMalformedHeadRepo(t *testing.T) {
	var upstreamHits atomic.Int32
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		upstreamHits.Add(1)
		w.WriteHeader(http.StatusCreated)
		_, _ = w.Write([]byte(`{"id":1}`))
	}))
	t.Cleanup(upstream.Close)

	policy := Policy{
		Enabled:       true,
		AllowedRepos:  []string{"oldwinter/linger", "oldwinter/other-allowed"},
		AllowPRCreate: true,
	}
	proxy, _ := newTestProxy2685(t, policy, upstream.URL+"/git-up", upstream.URL+"/api", upstream.Client().Transport)
	lease, err := proxy.MintLease(OperationLeaseSpec{OperationID: "op-pr-head-repo"})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(lease.Release)

	deniedBodies := []struct {
		name string
		body string
	}{
		{"cross_owner_fork", `{"title":"fork pr","head":"feat/ok","head_repo":"attacker/evil-fork","base":"main"}`},
		{"cross_owner_upper", `{"title":"fork pr","head":"feat/ok","head_repo":"ATTACKER/evil-fork","base":"main"}`},
		{"denied_repo_mixed_case", `{"title":"fork pr","head":"feat/ok","head_repo":"SimplexAI-Labs/linger","base":"main"}`},
		{"case_variant_key", `{"title":"fork pr","head":"feat/ok","HEAD_REPO":"attacker/evil-fork","base":"main"}`},
		{"unicode_escaped_key", `{"title":"fork pr","head":"feat/ok","\u0068ead_repo":"attacker/evil-fork","base":"main"}`},
		{"mixed_case_key", `{"title":"fork pr","head":"feat/ok","Head_Repo":"attacker/evil-fork","base":"main"}`},
		{"duplicate_head_repo", `{"title":"fork pr","head":"feat/ok","head_repo":"oldwinter/linger","head_repo":"attacker/evil-fork","base":"main"}`},
		{"duplicate_case_variant_head_repo", `{"title":"fork pr","head":"feat/ok","head_repo":"oldwinter/linger","HEAD_REPO":"attacker/evil-fork","base":"main"}`},
		{"same_owner_other_unlisted_repo", `{"title":"fork pr","head":"feat/ok","head_repo":"oldwinter/secret-fork","base":"main"}`},
		{"same_owner_other_allowed_repo", `{"title":"fork pr","head":"feat/ok","head_repo":"oldwinter/other-allowed","base":"main"}`},
		{"bare_repo_name", `{"title":"fork pr","head":"feat/ok","head_repo":"evil-fork","base":"main"}`},
		{"url_head_repo", `{"title":"fork pr","head":"feat/ok","head_repo":"https://github.com/oldwinter/linger","base":"main"}`},
		{"git_suffix_head_repo", `{"title":"fork pr","head":"feat/ok","head_repo":"oldwinter/linger.git","base":"main"}`},
		{"whitespace_padded_head_repo", `{"title":"fork pr","head":"feat/ok","head_repo":" attacker/evil-fork ","base":"main"}`},
		{"whitespace_only_head_repo", `{"title":"fork pr","head":"feat/ok","head_repo":"   ","base":"main"}`},
		{"non_string_number_head_repo", `{"title":"fork pr","head":"feat/ok","head_repo":123,"base":"main"}`},
		{"non_string_object_head_repo", `{"title":"fork pr","head":"feat/ok","head_repo":{"full_name":"attacker/evil"},"base":"main"}`},
		{"non_string_array_head_repo", `{"title":"fork pr","head":"feat/ok","head_repo":["oldwinter/linger"],"base":"main"}`},
		{"cross_owner_head_colon", `{"title":"fork pr","head":"ATTACKER:feat/ok","base":"main"}`},
		{"head_owner_trailing_space", `{"title":"fork pr","head":"oldwinter :feat/ok","base":"main"}`},
		{"case_variant_head_key", `{"title":"fork pr","HEAD":"attacker:feat/ok","base":"main"}`},
		{"cross_owner_base_colon", `{"title":"fork pr","head":"feat/ok","base":"attacker:main"}`},
		{"forbidden_source_repo_field", `{"title":"fork pr","head":"feat/ok","source_repo":"attacker/evil-fork","base":"main"}`},
		{"forbidden_repository_field", `{"title":"fork pr","head":"feat/ok","repository":"attacker/evil-fork","base":"main"}`},
	}

	for _, tc := range deniedBodies {
		t.Run("deny_"+tc.name, func(t *testing.T) {
			before := upstreamHits.Load()
			resp := doProxyReq2685(t, http.MethodPost, lease.APIBaseURL+"/repos/oldwinter/linger/pulls", lease.CapabilityToken, []byte(tc.body))
			defer resp.Body.Close()
			if resp.StatusCode != http.StatusForbidden {
				b, _ := io.ReadAll(resp.Body)
				t.Fatalf("body %s got status=%d, want 403; resp=%s", tc.body, resp.StatusCode, b)
			}
			if upstreamHits.Load() != before {
				t.Fatalf("denied PR payload %q reached upstream", tc.name)
			}
		})
	}

	allowedBodies := []struct {
		name string
		body string
	}{
		{"omitted_head_repo", `{"title":"ok","head":"feat/ok","base":"main"}`},
		{"null_head_repo", `{"title":"ok","head":"feat/ok","head_repo":null,"base":"main"}`},
		{"exact_same_head_repo", `{"title":"ok","head":"feat/ok","head_repo":"oldwinter/linger","base":"main"}`},
		{"case_insensitive_same_head_repo", `{"title":"ok","head":"feat/ok","head_repo":"OldWinter/Linger","base":"main"}`},
	}

	for _, tc := range allowedBodies {
		t.Run("allow_"+tc.name, func(t *testing.T) {
			resp := doProxyReq2685(t, http.MethodPost, lease.APIBaseURL+"/repos/oldwinter/linger/pulls", lease.CapabilityToken, []byte(tc.body))
			defer resp.Body.Close()
			if resp.StatusCode != http.StatusCreated {
				b, _ := io.ReadAll(resp.Body)
				t.Fatalf("allowed PR payload %s got status=%d, want 201; resp=%s", tc.body, resp.StatusCode, b)
			}
		})
	}
}

func TestCheckAPIRouteAndProxyBlockEncodedSlashAdminBypass(t *testing.T) {
	policy := Policy{
		Enabled:      true,
		AllowedRepos: []string{"oldwinter/linger"},
	}.Normalized()

	deniedAPIPaths := []string{
		"/repos/oldwinter/linger/branches/main%2Fprotection",
		"/repos/oldwinter/linger/branches/main%2fprotection",
		"/repos/oldwinter/linger/branches/main%2FPROTECTION",
		"/repos/oldwinter/linger/branches/main%2Fprotection%2Fenforce_admins",
		"/repos/oldwinter/linger/branches/main%2Fprotection%2Frequired_status_checks",
		"/repos/oldwinter/linger/branches/feat%2Ffoo%2Fprotection",
		"/repos/oldwinter/linger/branches/main%252Fprotection",
		"/repos/oldwinter/linger/branches/main%2Frename",
		"/repos/oldwinter/linger/branches/main%5Cprotection",
		"/repos/oldwinter/linger/branches/main%00protection",
		"/repos/oldwinter/linger/branches/main%2F..%2Factions%2Fsecrets",
		"/repos/oldwinter/linger/actions%2Fsecrets",
		"/repos/oldwinter/linger/actions/secrets",
		"/repos/oldwinter/linger/dependabot/secrets",
		"/repos/oldwinter/linger/dependabot%2Fsecrets",
		"/repos/oldwinter/linger/codespaces/secrets",
		"/repos/oldwinter/linger/codespaces%2Fsecrets",
		"/repos/oldwinter/linger/commits/abc123%2Fcomments",
		"/repos/oldwinter/linger/pulls/1%2Fmerge",
		"/repos/oldwinter/linger/environments",
		"/repos/oldwinter/linger/rulesets",
		"/repos/oldwinter/linger/hooks",
		"/repos/oldwinter/linger/keys",
		"/repos/oldwinter/linger/collaborators",
		"/repos/oldwinter/linger/transfer",
		"/repos/oldwinter/linger/variables",
	}

	for _, rawPath := range deniedAPIPaths {
		t.Run("policy_"+rawPath, func(t *testing.T) {
			_, _, err := policy.CheckAPIRoute(http.MethodGet, rawPath, false)
			var pe *PolicyError
			if !errors.As(err, &pe) {
				t.Fatalf("CheckAPIRoute(%q) = nil/non-PolicyError (%v), want PolicyError", rawPath, err)
			}
		})
	}

	var upstreamHits atomic.Int32
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		upstreamHits.Add(1)
		w.WriteHeader(http.StatusOK)
	}))
	t.Cleanup(upstream.Close)

	proxy, _ := newTestProxy2685(t, policy, upstream.URL+"/git-up", upstream.URL+"/api", upstream.Client().Transport)
	lease, err := proxy.MintLease(OperationLeaseSpec{OperationID: "op-encoded-slash"})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(lease.Release)

	for _, rawPath := range deniedAPIPaths {
		resp := doProxyReq2685(t, http.MethodGet, lease.APIBaseURL+rawPath, lease.CapabilityToken, nil)
		_ = resp.Body.Close()
		if resp.StatusCode != http.StatusForbidden {
			t.Fatalf("proxy GET %s status=%d, want 403", rawPath, resp.StatusCode)
		}
	}

	for _, rawGitPath := range []string{
		"/oldwinter/linger.git/info%2Frefs?service=git-upload-pack",
		"/oldwinter/linger.git/info%25252Frefs?service=git-upload-pack",
		"/oldwinter%2Flinger.git/info/refs?service=git-upload-pack",
		"/oldwinter/linger.git/git-upload-pack%2Fextra",
	} {
		resp := doProxyReq2685(t, http.MethodGet, lease.GitBaseURL+rawGitPath, lease.CapabilityToken, nil)
		_ = resp.Body.Close()
		if resp.StatusCode != http.StatusForbidden {
			t.Fatalf("proxy GET git %s status=%d, want 403", rawGitPath, resp.StatusCode)
		}
	}

	if upstreamHits.Load() != 0 {
		t.Fatalf("denied encoded-slash requests reached upstream %d times", upstreamHits.Load())
	}

	for _, allowedPath := range []string{
		"/repos/oldwinter/linger/branches/main",
		"/repos/oldwinter/linger/branches/feat%2Fpassport",
		"/repos/oldwinter/linger/compare/main...feat%2Fpassport",
		"/repos/oldwinter/linger/commits/abc123",
		"/repos/oldwinter/linger/commits/abc123/check-runs",
	} {
		resp := doProxyReq2685(t, http.MethodGet, lease.APIBaseURL+allowedPath, lease.CapabilityToken, nil)
		_ = resp.Body.Close()
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("legitimate GET %s status=%d, want 200", allowedPath, resp.StatusCode)
		}
	}
}

func TestGitInfoRefsRejectsDuplicateAndSmuggledServiceQuery(t *testing.T) {
	var upstreamHits atomic.Int32
	var lastRawQuery atomic.Value
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		upstreamHits.Add(1)
		lastRawQuery.Store(r.URL.RawQuery)
		w.WriteHeader(http.StatusOK)
	}))
	t.Cleanup(upstream.Close)

	proxy, _ := newTestProxy2685(t, Policy{
		Enabled:      true,
		AllowedRepos: []string{"oldwinter/linger"},
	}, upstream.URL+"/git-up", upstream.URL+"/api", upstream.Client().Transport)

	sweepLease, err := proxy.MintLease(OperationLeaseSpec{OperationID: "op-hpp-sweep", ReadOnlySweep: true})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(sweepLease.Release)

	writeLease, err := proxy.MintLease(OperationLeaseSpec{OperationID: "op-hpp-write"})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(writeLease.Release)

	hppQueries := []string{
		"service=git-upload-pack&service=git-receive-pack",
		"service=git-receive-pack&service=git-upload-pack",
		"service=git-upload-pack&service=git-upload-pack",
		"service=git-upload-pack;service=git-receive-pack",
		"service=git-upload-pack&SERVICE=git-receive-pack",
		"service=git-upload-pack&extra=1",
		"",
	}

	for _, lease := range []Lease{sweepLease, writeLease} {
		for _, q := range hppQueries {
			urlStr := lease.GitBaseURL + "/oldwinter/linger.git/info/refs"
			if q != "" {
				urlStr += "?" + q
			}
			resp := doProxyReq2685(t, http.MethodGet, urlStr, lease.CapabilityToken, nil)
			_ = resp.Body.Close()
			if resp.StatusCode != http.StatusForbidden {
				t.Fatalf("readOnly=%v query=%q status=%d, want 403", lease.ReadOnlySweep, q, resp.StatusCode)
			}
		}
	}

	// Query smuggling on POST smart-HTTP endpoints is also forbidden.
	respPost := doProxyReq2685(t, http.MethodPost, sweepLease.GitBaseURL+"/oldwinter/linger.git/git-upload-pack?service=git-receive-pack", sweepLease.CapabilityToken, []byte("0000"))
	_ = respPost.Body.Close()
	if respPost.StatusCode != http.StatusForbidden {
		t.Fatalf("POST git-upload-pack with query got status=%d, want 403", respPost.StatusCode)
	}

	if upstreamHits.Load() != 0 {
		t.Fatalf("HPP/smuggled git queries reached upstream %d times (last=%v)", upstreamHits.Load(), lastRawQuery.Load())
	}

	// Legitimate single service queries still succeed with reconstructed canonical query.
	respSweepOK := doProxyReq2685(t, http.MethodGet, sweepLease.GitBaseURL+"/oldwinter/linger.git/info/refs?service=git-upload-pack", sweepLease.CapabilityToken, nil)
	_ = respSweepOK.Body.Close()
	if respSweepOK.StatusCode != http.StatusOK || lastRawQuery.Load() != "service=git-upload-pack" {
		t.Fatalf("sweep valid upload-pack status=%d query=%v", respSweepOK.StatusCode, lastRawQuery.Load())
	}

	respWriteOK := doProxyReq2685(t, http.MethodGet, writeLease.GitBaseURL+"/oldwinter/linger.git/info/refs?service=git-receive-pack", writeLease.CapabilityToken, nil)
	_ = respWriteOK.Body.Close()
	if respWriteOK.StatusCode != http.StatusOK || lastRawQuery.Load() != "service=git-receive-pack" {
		t.Fatalf("write valid receive-pack status=%d query=%v", respWriteOK.StatusCode, lastRawQuery.Load())
	}
}

type trackedCloseBody2685 struct {
	io.Reader
	closes atomic.Int32
}

func (b *trackedCloseBody2685) Close() error {
	b.closes.Add(1)
	return nil
}

type roundTripFunc2685 func(*http.Request) (*http.Response, error)

func (fn roundTripFunc2685) RoundTrip(req *http.Request) (*http.Response, error) {
	return fn(req)
}

func TestBlockedRedirectClosesUpstreamResponseBody(t *testing.T) {
	body := &trackedCloseBody2685{Reader: strings.NewReader("redirect payload")}
	transport := roundTripFunc2685(func(req *http.Request) (*http.Response, error) {
		return &http.Response{
			StatusCode: http.StatusFound,
			Status:     "302 Found",
			Header:     http.Header{"Location": []string{"/api/repos/simplexai-labs/linger/actions/secrets"}},
			Body:       body,
			Request:    req,
		}, nil
	})
	proxy, _ := newTestProxy2685(t, Policy{
		Enabled:      true,
		AllowedRepos: []string{"oldwinter/linger"},
	}, "http://git.example.test/git-up", "http://api.example.test/api", transport)

	lease, err := proxy.MintLease(OperationLeaseSpec{OperationID: "op-redir-close"})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(lease.Release)

	resp := doProxyReq2685(t, http.MethodGet, lease.APIBaseURL+"/repos/oldwinter/linger/pulls", lease.CapabilityToken, nil)
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("status=%d, want 403", resp.StatusCode)
	}
	if got := body.closes.Load(); got != 1 {
		t.Fatalf("blocked 3xx upstream response body Close() count = %d, want 1", got)
	}
}

func TestBranchesListRouteDoesNotPanicAndAllowsGetAndHead(t *testing.T) {
	policy := Policy{
		Enabled:      true,
		AllowedRepos: []string{"oldwinter/linger"},
	}.Normalized()

	for _, method := range []string{http.MethodGet, http.MethodHead} {
		repo, clean, err := policy.CheckAPIRoute(method, "/repos/oldwinter/linger/branches", false)
		if err != nil || repo != "oldwinter/linger" || clean != "/repos/oldwinter/linger/branches" {
			t.Fatalf("CheckAPIRoute(%s /branches) = (%q, %q, %v), want (oldwinter/linger, /repos/oldwinter/linger/branches, nil)", method, repo, clean, err)
		}
	}

	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/api/repos/oldwinter/linger/branches" {
			w.WriteHeader(http.StatusNotFound)
			return
		}
		w.WriteHeader(http.StatusOK)
		if r.Method == http.MethodGet {
			_, _ = w.Write([]byte(`[{"name":"main"}]`))
		}
	}))
	t.Cleanup(upstream.Close)

	proxy, _ := newTestProxy2685(t, policy, upstream.URL+"/git-up", upstream.URL+"/api", upstream.Client().Transport)
	lease, err := proxy.MintLease(OperationLeaseSpec{OperationID: "op-branches-list"})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(lease.Release)

	for _, method := range []string{http.MethodGet, http.MethodHead} {
		resp := doProxyReq2685(t, method, lease.APIBaseURL+"/repos/oldwinter/linger/branches", lease.CapabilityToken, nil)
		body, _ := io.ReadAll(resp.Body)
		_ = resp.Body.Close()
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("%s /branches status=%d, want 200; body=%s", method, resp.StatusCode, body)
		}
	}
}

func TestIsValidGitRefNameRejectsLeadingDotAndLockComponents(t *testing.T) {
	for _, invalidRef := range []string{
		"refs/heads/.topic",
		"refs/heads/team/.topic",
		"refs/heads/team.lock/sub",
		"refs/heads/feat/.hidden/branch",
		"refs/heads/feat/sub.lock/leaf",
	} {
		if isValidGitRefName(invalidRef) {
			t.Fatalf("isValidGitRefName(%q) = true, want false", invalidRef)
		}
	}
	for _, validRef := range []string{
		"refs/heads/main",
		"refs/heads/feat/v1.2",
		"refs/heads/topic.name",
	} {
		if !isValidGitRefName(validRef) {
			t.Fatalf("isValidGitRefName(%q) = false, want true", validRef)
		}
	}

	policy := Policy{
		Enabled:       true,
		AllowedRepos:  []string{"oldwinter/linger"},
		AllowPRCreate: true,
	}.Normalized()

	for _, rawPath := range []string{
		"/repos/oldwinter/linger/branches/.topic",
		"/repos/oldwinter/linger/branches/team%2F.topic",
		"/repos/oldwinter/linger/branches/team.lock%2Fsub",
	} {
		if _, _, err := policy.CheckAPIRoute(http.MethodGet, rawPath, false); err == nil {
			t.Fatalf("CheckAPIRoute(%q) unexpectedly succeeded", rawPath)
		}
	}
	for _, badHead := range []string{
		`{"title":"x","head":"feat/.topic","base":"main"}`,
		`{"title":"x","head":"feat/team.lock/sub","base":"main"}`,
	} {
		if err := validateCreatePRBody([]byte(badHead), "oldwinter/linger", policy); err == nil {
			t.Fatalf("validateCreatePRBody(%s) unexpectedly succeeded", badHead)
		}
	}
}

func TestGitInfoRefsRedirectCanonicalizesQuerySpelling(t *testing.T) {
	var hits atomic.Int32
	var redirectedRawQuery atomic.Value

	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		n := hits.Add(1)
		if n == 1 {
			w.Header().Set("Location", "/git-up/oldwinter/linger.git/info/refs?service=git%2Dupload-pack")
			w.WriteHeader(http.StatusFound)
			return
		}
		redirectedRawQuery.Store(r.URL.RawQuery)
		w.WriteHeader(http.StatusOK)
	}))
	t.Cleanup(upstream.Close)

	proxy, _ := newTestProxy2685(t, Policy{
		Enabled:      true,
		AllowedRepos: []string{"oldwinter/linger"},
	}, upstream.URL+"/git-up", upstream.URL+"/api", upstream.Client().Transport)

	lease, err := proxy.MintLease(OperationLeaseSpec{OperationID: "op-git-redir-canon", ReadOnlySweep: true})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(lease.Release)

	resp := doProxyReq2685(t, http.MethodGet, lease.GitBaseURL+"/oldwinter/linger.git/info/refs?service=git-upload-pack", lease.CapabilityToken, nil)
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		b, _ := io.ReadAll(resp.Body)
		t.Fatalf("status=%d, want 200; body=%s", resp.StatusCode, b)
	}
	if hits.Load() != 2 {
		t.Fatalf("upstream hits = %d, want 2", hits.Load())
	}
	if got := redirectedRawQuery.Load(); got != "service=git-upload-pack" {
		t.Fatalf("redirected upstream RawQuery = %q, want %q", got, "service=git-upload-pack")
	}
}
