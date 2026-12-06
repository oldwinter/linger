package websearch

import (
	"context"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

func TestNormalizeAndWebURLRejectSSRFAndMalformedInputs(t *testing.T) {
	blockedURLs := []string{
		"",
		"file:///etc/passwd",
		"javascript:alert(1)",
		"http://127.0.0.1/admin",
		"https://127.0.0.1:8080/secret",
		"http://169.254.169.254/latest/meta-data/",
		"http://10.0.0.1/internal",
		"http://172.16.0.1/internal",
		"http://192.168.1.1/router",
		"http://100.64.0.1/cgnat",
		"http://100.100.100.200/latest/meta-data/",
		"http://[::1]/",
		"http://[::ffff:127.0.0.1]/",
		"http://[::ffff:169.254.169.254]/",
		"http://[fd00:ec2::254]/latest/meta-data/",
		"http://[::1%25eth0]/",
		"http://localhost/admin",
		"http://api.localhost/admin",
		"http://service.local/internal",
		"http://db.internal/status",
		"http://metadata.google.internal/computeMetadata/v1/",
		"http://0x7f000001/",
		"http://2130706433/",
		"http://0177.0.0.1/",
		"http://127.1/",
		"http://:80/no-host",
		"https://user:pass@example.com/secret",
		"https://example.com:99999/bad-port",
		"https://example.com:0/zero-port",
		"https://example.com/a\nb",
		"https://example.com/a\x00b",
		"https://example.com/has space",
	}
	for _, raw := range blockedURLs {
		if webURL(raw) {
			t.Errorf("webURL(%q) = true, want false", raw)
		}
		if _, err := Normalize(Request{Command: CommandOpen, Backend: Tavily, URL: raw}); !errors.Is(err, ErrInvalid) {
			t.Errorf("Normalize(open %q) = %v, want ErrInvalid", raw, err)
		}
	}

	// Private/internal/metadata hosts are also rejected as site filters.
	for _, badSite := range []string{
		"127.0.0.1",
		"169.254.169.254",
		"10.0.0.1",
		"metadata.google.internal",
		"app.localhost",
		"printer.local",
		"svc.internal",
		"0x7f000001",
	} {
		if _, err := Normalize(Request{Command: CommandSearch, Query: "test", Sites: []string{badSite}}); !errors.Is(err, ErrInvalid) {
			t.Errorf("Normalize(site %q) = %v, want ErrInvalid", badSite, err)
		}
	}

	// Control characters in query are rejected, and Normalize must not mutate caller Sites.
	if _, err := Normalize(Request{Command: CommandSearch, Query: "bad\x00query"}); !errors.Is(err, ErrInvalid) {
		t.Fatalf("Normalize(NUL query) = %v, want ErrInvalid", err)
	}
	sites := []string{"Docs.Example.COM"}
	normalized, err := Normalize(Request{Command: CommandSearch, Query: "golang", Sites: sites})
	if err != nil {
		t.Fatalf("Normalize valid sites = %v", err)
	}
	if sites[0] != "Docs.Example.COM" {
		t.Fatalf("Normalize mutated caller Sites slice: %v", sites)
	}
	if normalized.Sites[0] != "docs.example.com" {
		t.Fatalf("normalized.Sites = %v", normalized.Sites)
	}
}

func TestCustomHTTPClientBlocksRedirectsAndNeverLeaksAPIKeys(t *testing.T) {
	var redirectHits atomic.Int32
	redirectTarget := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		redirectHits.Add(1)
		t.Errorf("redirect target was contacted with headers: auth=%q x-api-key=%q token=%q",
			r.Header.Get("Authorization"), r.Header.Get("X-API-Key"), r.Header.Get("X-Subscription-Token"))
		w.WriteHeader(http.StatusOK)
	}))
	defer redirectTarget.Close()

	fake := newFakeProviders(t, func(w http.ResponseWriter, _ seen) {
		w.Header().Set("Location", redirectTarget.URL+"/steal")
		w.WriteHeader(http.StatusTemporaryRedirect)
	})
	// fake.server.Client() has CheckRedirect == nil by default; newProviders must
	// clone it and enforce noRedirect anyway.
	s, keys := newTestService(t, fake)
	for _, b := range []Backend{Tavily, Brave, Firecrawl, Exa, You} {
		saveRaw(t, s, keys, b, string(b)+"-super-secret-key", "verified")
		req := search("security")
		req.Backend = b
		_, err := s.Run(t.Context(), req)
		var failure *Failure
		if !errors.As(err, &failure) || failure.Code != CodeProviderUnavailable {
			t.Fatalf("%s redirect err = %#v, want CodeProviderUnavailable", b, err)
		}
		if strings.Contains(err.Error(), "super-secret-key") {
			t.Fatalf("%s error leaked key: %v", b, err)
		}
	}
	if hits := redirectHits.Load(); hits != 0 {
		t.Fatalf("redirect target received %d hits, want 0", hits)
	}
}

func TestDefaultClientEnforcesHTTPSAndPublicOnlySSRFPolicy(t *testing.T) {
	var localHits atomic.Int32
	localServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		localHits.Add(1)
		writeJSON(w, http.StatusOK, `{"results":[]}`)
	}))
	defer localServer.Close()

	// Without a test Client override, default production transport must reject
	// loopback/private/metadata endpoints and non-HTTPS endpoints before sending keys.
	svc := New(newMemoryStore(), testBox(t), Endpoints{
		Tavily:     localServer.URL,
		Brave:      "https://169.254.169.254",
		Exa:        "https://127.0.0.1:443",
		YouMCP:     localServer.URL,
		DuckDuckGo: "http://localhost:8080",
	}, nil)
	if _, err := svc.SaveKey(t.Context(), Tavily, "tvly-secret-do-not-leak"); !errors.Is(err, ErrProviderUnavailable) {
		t.Fatalf("SaveKey to http loopback = %v, want ErrProviderUnavailable", err)
	}
	if _, err := svc.providers.call(t.Context(), http.MethodGet, "https://169.254.169.254/latest/meta-data/", bearer("secret"), nil); err == nil {
		t.Fatal("expected metadata IP endpoint to fail closed")
	}
	if _, err := svc.providers.call(t.Context(), http.MethodGet, "https://127.0.0.1:443/search", bearer("secret"), nil); err == nil {
		t.Fatal("expected loopback IP endpoint to fail closed")
	}
	if _, err := svc.providers.duckDuckGoSearch(t.Context(), search("q")); err == nil {
		t.Fatal("expected http localhost duckduckgo endpoint to fail closed")
	}
	if _, err := svc.providers.runKeyless(t.Context(), search("q")); err == nil {
		t.Fatal("expected http loopback mcp endpoint to fail closed")
	}
	if localHits.Load() != 0 {
		t.Fatalf("local loopback server received %d hits, want 0", localHits.Load())
	}
}

func TestDuckDuckGoLinkRejectsSpoofedDomainSuffix(t *testing.T) {
	if got := duckDuckGoLink("https://evilduckduckgo.com/l/?uddg=https%3A%2F%2Fphish.example"); got != "https://evilduckduckgo.com/l/?uddg=https%3A%2F%2Fphish.example" {
		t.Fatalf("spoofed suffix unwrapped redirect: %q", got)
	}
	if got := duckDuckGoLink("https://html.duckduckgo.com/l/?uddg=https%3A%2F%2Fdocs.example%2Fpage"); got != "https://docs.example/page" {
		t.Fatalf("subdomain duckduckgo unwrap = %q, want https://docs.example/page", got)
	}
	if got := duckDuckGoLink("//duckduckgo.com/l/?uddg=https%3A%2F%2Fdocs.example%2Fpage"); got != "https://docs.example/page" {
		t.Fatalf("apex duckduckgo unwrap = %q, want https://docs.example/page", got)
	}
}

func TestOversizedResponsesFailClosed(t *testing.T) {
	oversized := strings.Repeat("a", maxResponseBody+64)
	fake := newFakeProviders(t, func(w http.ResponseWriter, _ seen) {
		w.WriteHeader(http.StatusOK)
		_, _ = io.WriteString(w, oversized)
	})
	s, keys := newTestService(t, fake)
	saveRaw(t, s, keys, Tavily, "tavily-key", "verified")

	req := search("oversized")
	req.Backend = Tavily
	_, err := s.Run(t.Context(), req)
	var failure *Failure
	if !errors.As(err, &failure) || failure.Code != CodeProviderUnavailable {
		t.Fatalf("oversized JSON err = %#v, want CodeProviderUnavailable", err)
	}

	req.Backend = DuckDuckGo
	_, err = s.Run(t.Context(), req)
	if !errors.As(err, &failure) || failure.Code != CodeProviderUnavailable {
		t.Fatalf("oversized DDG err = %#v, want CodeProviderUnavailable", err)
	}
}

func TestRetryAfterAndBraveQuotaClampOverflow(t *testing.T) {
	if got := retryAfter(http.Header{"Retry-After": {"9223372036854775807"}}); got != maxRetryAfterSeconds*time.Second {
		t.Fatalf("huge Retry-After = %v, want %v", got, maxRetryAfterSeconds*time.Second)
	}
	if got := retryAfter(http.Header{"Retry-After": {"-5"}}); got != 0 {
		t.Fatalf("negative Retry-After = %v, want 0", got)
	}

	now := time.Date(2026, 12, 6, 10, 0, 0, 0, time.UTC)
	hdr := http.Header{}
	hdr.Set("X-RateLimit-Remaining", "0, 100")
	hdr.Set("X-RateLimit-Limit", "1, 2000")
	hdr.Set("X-RateLimit-Reset", "1, 1e30")
	q := braveQuota(hdr, now)
	if q == nil || q.ResetsAt != nil {
		t.Fatalf("expected huge X-RateLimit-Reset to be ignored without overflow, got %+v", q)
	}
}

func TestSaveReplayedAndRunEnforceNormalization(t *testing.T) {
	fake := newFakeProviders(t, func(w http.ResponseWriter, _ seen) {
		t.Error("provider must not be called for invalid unnormalized request")
		writeJSON(w, http.StatusOK, `{}`)
	})
	s, keys := newTestService(t, fake)
	saveRaw(t, s, keys, Tavily, "tvly-secret", "verified")

	ssrfOpen := Request{Command: CommandOpen, Backend: Tavily, URL: "http://169.254.169.254/latest/meta-data/"}
	if _, err := s.Run(t.Context(), ssrfOpen); !errors.Is(err, ErrInvalid) {
		t.Fatalf("Run(unnormalized SSRF open) = %v, want ErrInvalid", err)
	}
	if _, err := s.SaveReplayed(t.Context(), Tavily, "tvly-new", ssrfOpen); !errors.Is(err, ErrInvalid) {
		t.Fatalf("SaveReplayed(unnormalized SSRF open) = %v, want ErrInvalid", err)
	}
	// Brave open with valid public URL preserves CodeUnsupported replay semantics.
	replay, err := s.SaveReplayed(t.Context(), Brave, "brave-new", Request{Command: CommandOpen, URL: "https://docs.example/page"})
	if err != nil || replay.Failure == nil || replay.Failure.Code != CodeUnsupported {
		t.Fatalf("SaveReplayed(Brave open) = %+v, %v; want CodeUnsupported failure", replay, err)
	}
}

func TestListClonesDefinitionSlicesAndRecoversQuotaPanic(t *testing.T) {
	panicClient := &http.Client{
		Transport: mcpRoundTripper(func(*http.Request) (*http.Response, error) {
			panic("simulated transport panic")
		}),
	}
	keys := newMemoryStore()
	svc := New(keys, testBox(t), Endpoints{Tavily: "https://tavily.example", Client: panicClient}, nil)
	saveRaw(t, svc, keys, Tavily, "tvly-secret", "verified")
	// Also seed an unknown backend row to ensure keys() skips it safely.
	_ = keys.UpsertWebSearchKey(t.Context(), store.UpsertWebSearchKeyParams{
		Backend: "unknown_backend", ApiKeyCiphertext: []byte("corrupt"), State: "verified",
	})

	list, err := svc.List(t.Context(), true)
	if err != nil {
		t.Fatalf("List after quota panic = %v", err)
	}
	for i := range list.Backends {
		if list.Backends[i].ID == Tavily {
			if list.Backends[i].Quota.Reason != "provider_unavailable" {
				t.Fatalf("panicked quota = %+v, want provider_unavailable", list.Backends[i].Quota)
			}
			// Mutating returned slices must not corrupt package definitions.
			list.Backends[i].Commands[0] = "corrupted"
			list.Backends[i].Filters[0] = "corrupted"
		}
	}
	if definitions[Tavily].commands[0] != CommandSearch || definitions[Tavily].filters[0] != FilterRecency {
		t.Fatalf("global definitions mutated: %+v", definitions[Tavily])
	}
}

func TestMCPDrainsErrorBodyValidatesSessionAndStripsNUL(t *testing.T) {
	var bodyClosed, bodyDrained atomic.Bool
	provider := newProviders(Endpoints{
		YouMCP: "http://mcp.example",
		Client: &http.Client{Transport: mcpRoundTripper(func(req *http.Request) (*http.Response, error) {
			return &http.Response{
				StatusCode: http.StatusTooManyRequests,
				Header:     http.Header{"Retry-After": {"999999999"}},
				Body: &trackingReadCloser{
					reader:  strings.NewReader("rate limited error body"),
					drained: &bodyDrained,
					closed:  &bodyClosed,
				},
				Request: req,
			}, nil
		})},
	})
	_, _, err := provider.mcpPost(t.Context(), "", map[string]any{"jsonrpc": "2.0"}, 1)
	var failure *Failure
	if !errors.As(err, &failure) || failure.Code != CodeFreeLimit || failure.RetryAfter != maxRetryAfterSeconds*time.Second {
		t.Fatalf("mcpPost 429 = %#v", err)
	}
	if !bodyDrained.Load() || !bodyClosed.Load() {
		t.Fatalf("expected error body drained=%v closed=%v", bodyDrained.Load(), bodyClosed.Load())
	}

	// Reject malformed session IDs containing control chars or exceeding cap.
	if validMCPSessionID("ok-session_1") != true ||
		validMCPSessionID("bad\r\nX-Injected: 1") ||
		validMCPSessionID("has space") ||
		validMCPSessionID(strings.Repeat("s", maxMCPSessionIDBytes+1)) {
		t.Fatal("validMCPSessionID failed boundary check")
	}

	// NUL bytes are stripped from plainText and pageOutcome.
	if got := plainText("hello\x00world", 50); got != "helloworld" {
		t.Fatalf("plainText with NUL = %q", got)
	}
	out, err := pageOutcome("https://a.example", "https://a.example", "T\x00itle", "body\x00text")
	if err != nil || out.Page.Title != "Title" || out.Page.Markdown != "bodytext" {
		t.Fatalf("pageOutcome with NUL = %+v, %v", out.Page, err)
	}
	// Verify result slice never leaks internal URLs.
	results := appendResult(nil, "Internal", "http://169.254.169.254/latest", "meta", "")
	if len(results) != 0 {
		t.Fatalf("appendResult kept SSRF URL: %+v", results)
	}
	if !slices.Equal(definitions[Tavily].commands, []string{CommandSearch, CommandOpen}) {
		t.Fatal("definitions[Tavily].commands unexpectedly changed")
	}
}

type trackingReadCloser struct {
	reader  *strings.Reader
	drained *atomic.Bool
	closed  *atomic.Bool
}

func (r *trackingReadCloser) Read(p []byte) (int, error) {
	n, err := r.reader.Read(p)
	if errors.Is(err, io.EOF) {
		r.drained.Store(true)
	}
	return n, err
}

func (r *trackingReadCloser) Close() error {
	r.closed.Store(true)
	return nil
}

func TestKeyValidationRejectsInvalidUTF8(t *testing.T) {
	if _, ok := validKey("bad\xffkey"); ok {
		t.Fatal("expected invalid UTF-8 key to be rejected")
	}
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	s := New(newMemoryStore(), testBox(t), Endpoints{}, nil)
	if _, err := s.SaveKey(ctx, Tavily, "tvly-valid-key"); !errors.Is(err, ErrProviderUnavailable) {
		t.Fatalf("cancelled SaveKey = %v, want ErrProviderUnavailable", err)
	}
}
