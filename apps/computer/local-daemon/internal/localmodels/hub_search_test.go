package localmodels

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/artifact"
	"github.com/simplexai-labs/linger/secguard-go/airgap"
)

const hubTokenSecret = "hf_supersecrettokenvalue"
const modelScopeTokenSecret = "ms_supersecrettokenvalue"

func TestSearchCustomHubAggregatesConcurrentlyAndSurvivesPartialOutage(t *testing.T) {
	t.Parallel()
	started := make(chan string, 2)
	release := make(chan struct{})
	hf := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !strings.HasPrefix(r.URL.Path, "/api/models") {
			t.Errorf("huggingface path %s", r.URL.Path)
		}
		if got := r.URL.Query().Get("limit"); got != "20" {
			t.Errorf("limit = %s", got)
		}
		select {
		case <-release:
		default:
			started <- "huggingface"
			<-release
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`[
			{"id":"Qwen/Qwen2.5-7B-Instruct-GGUF","downloads":5000,"likes":200,"tags":["gguf","license:apache-2.0"],"gated":false,"lastModified":"2026-01-02T03:04:05Z","library_name":"gguf"},
			{"id":"Qwen/Qwen2.5-7B-Instruct-GGUF","downloads":1,"likes":1,"tags":["gguf"],"library_name":"gguf"},
			{"id":"mlx-community/Qwen2.5-7B-Instruct-4bit","downloads":20,"likes":2,"tags":["mlx"],"library_name":"mlx"},
			{"id":"org/Raw-Safetensors","downloads":9,"likes":1,"tags":["safetensors"],"library_name":"transformers"}
		]`))
	}))
	t.Cleanup(hf.Close)
	ms := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPut || r.URL.Path != "/api/v1/dolphin/models" || r.URL.RawQuery != "" {
			t.Errorf("modelscope request %s %s?%s", r.Method, r.URL.Path, r.URL.RawQuery)
		}
		var body map[string]any
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			t.Errorf("modelscope body: %v", err)
		} else if body["PageSize"] == nil || body["Name"] == nil {
			t.Errorf("modelscope body missing fields: %+v", body)
		}
		select {
		case <-release:
		default:
			started <- "modelscope"
			<-release
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"Data":{"Models":[{"Path":"qwen","Name":"Qwen2.5-7B-Instruct-GGUF","Downloads":1000,"Stars":50,"Tags":["gguf"],"License":"apache-2.0","LastUpdatedTime":1700000000}]}}`))
	}))
	t.Cleanup(ms.Close)

	var (
		response CustomHubSearchResponse
		err      error
		done     = make(chan struct{})
	)
	go func() {
		response, err = SearchCustomHub(context.Background(), CustomHubSearchRequest{
			Hub:                "all",
			Query:              "qwen",
			Format:             "all",
			Platform:           "linux",
			Arch:               "amd64",
			HuggingFaceAPIBase: hf.URL,
			ModelScopeAPIBase:  ms.URL,
		})
		close(done)
	}()
	timeout := time.After(2 * time.Second)
	for i := 0; i < 2; i++ {
		select {
		case <-started:
		case <-timeout:
			t.Fatal("hub searches did not start concurrently")
		}
	}
	close(release)
	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("search did not finish")
	}
	if err != nil {
		t.Fatal(err)
	}
	if !response.OK || len(response.Warnings) != 0 {
		t.Fatalf("expected clean aggregation, got %+v", response.Warnings)
	}
	if len(response.Results) != 4 {
		t.Fatalf("expected deduped results, got %+v", response.Results)
	}
	if response.Results[0].RepoID != "Qwen/Qwen2.5-7B-Instruct-GGUF" || response.Results[0].Downloads != 5000 || response.Results[0].Hub != "huggingface" {
		t.Fatalf("ranking mismatch: %+v", response.Results[0])
	}
	if response.Results[0].License != "apache-2.0" || !response.Results[0].Compatible || response.Results[0].Format != "gguf" {
		t.Fatalf("gguf tagging mismatch: %+v", response.Results[0])
	}
	foundMLX := false
	foundSafe := false
	for _, result := range response.Results {
		if result.Format == "mlx" {
			foundMLX = true
			if result.Compatible || result.IncompatibilityCode != "mlx_unsupported" {
				t.Fatalf("linux mlx should be incompatible: %+v", result)
			}
		}
		if result.Format == "safetensors" {
			foundSafe = true
			if result.Compatible || result.IncompatibilityCode != "raw_safetensors" {
				t.Fatalf("safetensors tagging mismatch: %+v", result)
			}
		}
		if result.Hub == "modelscope" && result.UpdatedAt != time.Unix(1700000000, 0).UTC().Format(time.RFC3339) {
			t.Fatalf("modelscope timestamp = %s", result.UpdatedAt)
		}
	}
	if !foundMLX || !foundSafe {
		t.Fatal("missing format samples")
	}

	compatible, err := SearchCustomHub(context.Background(), CustomHubSearchRequest{
		Hub: "all", Query: "qwen", Format: "compatible", Platform: "linux",
		HuggingFaceAPIBase: hf.URL, ModelScopeAPIBase: ms.URL,
	})
	if err != nil {
		t.Fatal(err)
	}
	for _, result := range compatible.Results {
		if !result.Compatible || result.Format != "gguf" {
			t.Fatalf("compatible filter kept %+v", result)
		}
	}
	darwin, err := SearchCustomHub(context.Background(), CustomHubSearchRequest{
		Hub: "huggingface", Query: "qwen", Format: "auto", Platform: "darwin", Arch: "arm64",
		HuggingFaceAPIBase: hf.URL,
	})
	if err != nil {
		t.Fatal(err)
	}
	sawGGUF, sawMLX := false, false
	for _, result := range darwin.Results {
		if result.Format == "gguf" && result.Compatible {
			sawGGUF = true
		}
		if result.Format == "mlx" && result.Compatible {
			sawMLX = true
		}
		if result.Format == "safetensors" {
			t.Fatal("auto filter kept safetensors")
		}
	}
	if !sawGGUF || !sawMLX {
		t.Fatalf("darwin auto tagging missing formats: %+v", darwin.Results)
	}
}

func TestSearchCustomHubPartialOutageWarning(t *testing.T) {
	t.Parallel()
	hf := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write([]byte(`[{"id":"org/Model-GGUF","downloads":4,"likes":1,"tags":["gguf"]}]`))
	}))
	t.Cleanup(hf.Close)
	ms := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusBadGateway)
		_, _ = w.Write([]byte("upstream failed " + r.Header.Get("Authorization")))
	}))
	t.Cleanup(ms.Close)
	response, err := SearchCustomHub(context.Background(), CustomHubSearchRequest{
		Hub: "all", Query: "qwen", Format: "gguf", Platform: "linux",
		HuggingFaceToken: hubTokenSecret, ModelScopeToken: modelScopeTokenSecret,
		HuggingFaceAPIBase: hf.URL, ModelScopeAPIBase: ms.URL,
	})
	if err != nil {
		t.Fatalf("partial outage returned error: %v", err)
	}
	if len(response.Results) != 1 || response.Results[0].Hub != "huggingface" {
		t.Fatalf("expected surviving huggingface result, got %+v", response.Results)
	}
	if len(response.Warnings) != 1 || response.Warnings[0].Hub != "modelscope" || response.Warnings[0].Code != "HUB_UNREACHABLE" {
		t.Fatalf("unexpected warnings: %+v", response.Warnings)
	}
	if strings.Contains(response.Warnings[0].Detail, modelScopeTokenSecret) || strings.Contains(response.Warnings[0].Detail, hubTokenSecret) {
		t.Fatalf("warning retained token: %s", response.Warnings[0].Detail)
	}
}

func TestSearchCustomHubChinaMirrorFallback(t *testing.T) {
	t.Parallel()
	var mu sync.Mutex
	var hosts []string
	response, err := SearchCustomHub(context.Background(), CustomHubSearchRequest{
		Hub: "huggingface", Query: "qwen", Format: "gguf", Region: "cn",
		HuggingFaceToken: hubTokenSecret,
		roundTripper: roundTripFunc(func(r *http.Request) (*http.Response, error) {
			mu.Lock()
			hosts = append(hosts, r.URL.Hostname())
			mu.Unlock()
			if isHFMirrorHost(r.URL.Hostname()) {
				if r.Header.Get("Authorization") != "" {
					t.Errorf("token forwarded to hf-mirror")
				}
				return &http.Response{
					StatusCode: http.StatusBadGateway,
					Body:       io.NopCloser(strings.NewReader("mirror down")),
					Header:     make(http.Header),
					Request:    r,
				}, nil
			}
			if r.Header.Get("Authorization") != "Bearer "+hubTokenSecret {
				t.Errorf("official host auth = %q", r.Header.Get("Authorization"))
			}
			return &http.Response{
				StatusCode: http.StatusOK,
				Body:       io.NopCloser(strings.NewReader(`[{"id":"org/Model-GGUF","downloads":2,"likes":1,"tags":["gguf"]}]`)),
				Header:     make(http.Header),
				Request:    r,
			}, nil
		}),
	})
	if err != nil {
		t.Fatal(err)
	}
	if len(hosts) < 2 || hosts[0] != "hf-mirror.com" || hosts[1] != "huggingface.co" {
		t.Fatalf("endpoint order = %v", hosts)
	}
	if len(response.Results) != 1 {
		t.Fatalf("expected fallback result, got %+v", response.Results)
	}
	if len(response.Warnings) != 1 || response.Warnings[0].Code != "HUB_FALLBACK" || !strings.Contains(response.Warnings[0].Detail, "hf-mirror.com") {
		t.Fatalf("expected mirror fallback warning, got %+v", response.Warnings)
	}
}

func TestSearchCustomHubStripsAuthorizationOnCrossOriginRedirect(t *testing.T) {
	t.Parallel()
	for _, status := range []int{http.StatusMovedPermanently, http.StatusFound, http.StatusTemporaryRedirect, http.StatusPermanentRedirect} {
		t.Run(http.StatusText(status), func(t *testing.T) {
			var landed atomicAuth
			next := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				landed.set(r.Header.Get("Authorization"))
				_, _ = w.Write([]byte(`[{"id":"org/Model-GGUF","downloads":1,"likes":1,"tags":["gguf"]}]`))
			}))
			t.Cleanup(next.Close)
			origin := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.Header.Get("Authorization") != "Bearer "+hubTokenSecret {
					t.Errorf("origin auth = %q", r.Header.Get("Authorization"))
				}
				http.Redirect(w, r, next.URL+"/api/models", status)
			}))
			t.Cleanup(origin.Close)
			_, err := SearchCustomHub(context.Background(), CustomHubSearchRequest{
				Hub: "huggingface", Query: "qwen", Format: "gguf",
				HuggingFaceToken:   hubTokenSecret,
				HuggingFaceAPIBase: origin.URL,
			})
			if err != nil {
				t.Fatal(err)
			}
			if landed.get() != "" {
				t.Fatalf("redirect kept Authorization %q", landed.get())
			}
		})
	}
}

func TestSearchCustomHubTwoHopRedirectStripsAuthorization(t *testing.T) {
	t.Parallel()
	var landed atomicAuth
	final := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/b" {
			landed.set(r.Header.Get("Authorization"))
			_, _ = w.Write([]byte(`[{"id":"org/Model-GGUF","downloads":1,"likes":1,"tags":["gguf"]}]`))
			return
		}
		http.Redirect(w, r, "/b", http.StatusTemporaryRedirect)
	}))
	t.Cleanup(final.Close)
	origin := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, final.URL+"/a", http.StatusFound)
	}))
	t.Cleanup(origin.Close)
	_, err := SearchCustomHub(context.Background(), CustomHubSearchRequest{
		Hub: "huggingface", Query: "qwen", Format: "gguf",
		HuggingFaceToken:   hubTokenSecret,
		HuggingFaceAPIBase: origin.URL,
	})
	if err != nil {
		t.Fatal(err)
	}
	if landed.get() != "" {
		t.Fatalf("second hop kept Authorization %q", landed.get())
	}
}

func TestSearchCustomHubTimeoutLeavesBudgetForFallback(t *testing.T) {
	t.Parallel()
	ctx, cancel := context.WithTimeout(context.Background(), 200*time.Millisecond)
	defer cancel()
	response, err := SearchCustomHub(ctx, CustomHubSearchRequest{
		Hub: "huggingface", Query: "qwen", Format: "gguf", Region: "cn",
		roundTripper: roundTripFunc(func(r *http.Request) (*http.Response, error) {
			if isHFMirrorHost(r.URL.Hostname()) {
				<-r.Context().Done()
				return nil, r.Context().Err()
			}
			return &http.Response{
				StatusCode: http.StatusOK,
				Body:       io.NopCloser(strings.NewReader(`[{"id":"org/Model-GGUF","downloads":2,"likes":1,"tags":["gguf"]}]`)),
				Header:     make(http.Header),
				Request:    r,
			}, nil
		}),
	})
	if err != nil {
		t.Fatal(err)
	}
	if len(response.Results) != 1 {
		t.Fatalf("expected fallback result, got %+v warnings=%+v", response.Results, response.Warnings)
	}
}

func TestSearchCustomHubScrubsTokenBeforeClipping(t *testing.T) {
	t.Parallel()
	body := strings.Repeat("x", 170) + hubTokenSecret
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusBadGateway)
		_, _ = w.Write([]byte(body))
	}))
	t.Cleanup(server.Close)
	_, err := SearchCustomHub(context.Background(), CustomHubSearchRequest{
		Hub: "huggingface", Query: "qwen", Format: "gguf",
		HuggingFaceToken: hubTokenSecret, HuggingFaceAPIBase: server.URL,
	})
	if err == nil || strings.Contains(err.Error(), "hf_supersec") || strings.Contains(err.Error(), hubTokenSecret) {
		t.Fatalf("token fragment leaked: %v", err)
	}
}

func TestSearchCustomHubRejectsPlainHTTPEndpoint(t *testing.T) {
	t.Parallel()
	_, err := SearchCustomHub(context.Background(), CustomHubSearchRequest{
		Hub: "huggingface", Query: "qwen", Format: "gguf", HFEndpoint: "http://example.com",
		roundTripper: roundTripFunc(func(*http.Request) (*http.Response, error) {
			t.Error("plain HTTP endpoint was dialed")
			return nil, errors.New("dialed")
		}),
	})
	if err == nil {
		t.Fatal("expected invalid endpoint to fail")
	}
}

func TestValidateHubEndpointRejectsPrivateHTTPS(t *testing.T) {
	t.Parallel()
	if err := validateHubEndpoint("https://127.0.0.1:8443", false); err == nil {
		t.Fatal("expected private HTTPS endpoint to be rejected")
	}
	if err := validateHubEndpoint("https://10.0.0.1", false); err == nil {
		t.Fatal("expected RFC1918 HTTPS endpoint to be rejected")
	}
}

func TestPublicHubAddrsRejectsLoopback(t *testing.T) {
	t.Parallel()
	if _, err := publicHubAddrs(context.Background(), "127.0.0.1"); err == nil {
		t.Fatal("expected loopback dial to be rejected")
	}
	addrs, err := publicHubAddrs(context.Background(), "1.1.1.1")
	if err != nil || len(addrs) != 1 {
		t.Fatalf("public address: %v %v", addrs, err)
	}
}

func TestHubRedirectRejectsPublicToLoopback(t *testing.T) {
	t.Parallel()
	public, err := url.Parse("https://huggingface.co/api/models")
	if err != nil {
		t.Fatal(err)
	}
	loopback, err := url.Parse("http://127.0.0.1:9/slots")
	if err != nil {
		t.Fatal(err)
	}
	if err := validateHubRedirect(loopback, public); err == nil {
		t.Fatal("expected public-to-loopback redirect to be rejected")
	}
	metadata, err := url.Parse("https://169.254.169.254/latest/meta-data")
	if err != nil {
		t.Fatal(err)
	}
	if err := validateHubRedirect(metadata, public); err == nil {
		t.Fatal("expected metadata redirect to be rejected")
	}
}

func TestSearchCustomHubRedactsTokenOnError(t *testing.T) {
	t.Parallel()
	_, err := SearchCustomHub(context.Background(), CustomHubSearchRequest{
		Hub: "huggingface", Query: "qwen", Format: "gguf",
		HuggingFaceToken: hubTokenSecret,
		roundTripper: roundTripFunc(func(*http.Request) (*http.Response, error) {
			return nil, errors.New("dial failed for " + hubTokenSecret)
		}),
	})
	if err == nil {
		t.Fatal("expected unreachable error")
	}
	if strings.Contains(err.Error(), hubTokenSecret) {
		t.Fatalf("error retained token: %s", err.Error())
	}
}

func TestSearchCustomHubBoundsMalformedAndOversizedResponses(t *testing.T) {
	t.Parallel()
	t.Run("malformed", func(t *testing.T) {
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			_, _ = w.Write([]byte(`{"not":`))
		}))
		t.Cleanup(server.Close)
		response, err := SearchCustomHub(context.Background(), CustomHubSearchRequest{
			Hub: "huggingface", Query: "qwen", Format: "all", HuggingFaceAPIBase: server.URL,
		})
		if err != nil {
			t.Fatal(err)
		}
		if len(response.Results) != 0 || len(response.Warnings) != 1 || response.Warnings[0].Code != "HUB_SCHEMA_DRIFT" {
			t.Fatalf("unexpected malformed handling: %+v", response)
		}
	})
	t.Run("oversized", func(t *testing.T) {
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			_, _ = w.Write(make([]byte, maxHubSearchBody+8))
		}))
		t.Cleanup(server.Close)
		response, err := SearchCustomHub(context.Background(), CustomHubSearchRequest{
			Hub: "modelscope", Query: "qwen", Format: "all", ModelScopeAPIBase: server.URL,
		})
		if err != nil {
			t.Fatal(err)
		}
		if len(response.Results) != 0 || len(response.Warnings) != 1 || response.Warnings[0].Code != "RESPONSE_TOO_LARGE" {
			t.Fatalf("unexpected oversized handling: %+v", response)
		}
	})
	t.Run("limit_clamp", func(t *testing.T) {
		var limit string
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			limit = r.URL.Query().Get("limit")
			_, _ = w.Write([]byte(`[]`))
		}))
		t.Cleanup(server.Close)
		if _, err := SearchCustomHub(context.Background(), CustomHubSearchRequest{
			Hub: "huggingface", Query: "qwen", Format: "all", Limit: 80, HuggingFaceAPIBase: server.URL,
		}); err != nil {
			t.Fatal(err)
		}
		if limit != "50" {
			t.Fatalf("limit = %s", limit)
		}
	})
}

func TestResolveSearchRegionConsultsInstallerRegionAndResolvesOnce(t *testing.T) {
	t.Parallel()
	writeRegion := func(t *testing.T, path string, payload map[string]any) {
		t.Helper()
		if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
			t.Fatal(err)
		}
		raw, err := json.Marshal(payload)
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, raw, 0o600); err != nil {
			t.Fatal(err)
		}
	}

	root := t.TempDir()
	stateDir := filepath.Join(root, "runtime", "localmodels", "state")
	installerPath := InstallerRegionFile(stateDir)
	legacyPath := LegacyRuntimeRegionFile(stateDir)
	localmodelsPath := filepath.Join(stateDir, "region.json")
	now := time.Now().UTC()

	// $LOCALMODELS_STATE/region.json and non-user legacy runtime/region.json are ignored.
	writeRegion(t, localmodelsPath, map[string]any{
		"schema":      artifact.LegacyRegionSchema,
		"region":      "cn",
		"resolved_at": now.Format(time.RFC3339Nano),
		"method":      "probe",
	})
	writeRegion(t, legacyPath, map[string]any{
		"schema":      artifact.LegacyRegionSchema,
		"region":      "cn",
		"resolved_at": now.Format(time.RFC3339Nano),
		"method":      "probe",
	})
	if got := resolveSearchRegion(CustomHubSearchRequest{
		Env: map[string]string{"LINGER_LOCALMODELS_STATE": stateDir},
	}); got != "global" {
		t.Fatalf("localmodels + legacy probe = %q, want global", got)
	}

	// Relative LINGER_LOCALMODELS_STATE is rejected rather than walking relative to cwd.
	if got := resolveSearchRegion(CustomHubSearchRequest{
		Env: map[string]string{"LINGER_LOCALMODELS_STATE": "relative/runtime/localmodels/state"},
	}); got != "global" {
		t.Fatalf("relative state dir = %q, want global", got)
	}

	// Linger's installer/region.json resolves cn for explicit RegionFile or absolute stateDir.
	writeRegion(t, installerPath, map[string]any{
		"schema":      artifact.InstallerRegionSchema,
		"region":      "cn",
		"resolved_at": now.Format(time.RFC3339Nano),
		"method":      "probe",
	})
	if got := resolveSearchRegion(CustomHubSearchRequest{RegionFile: installerPath}); got != "cn" {
		t.Fatalf("RegionFile probe = %q, want cn", got)
	}
	if got := resolveSearchRegion(CustomHubSearchRequest{
		Region:     "auto",
		RegionFile: installerPath,
		Env:        map[string]string{"SIMPLEX_REGION": "auto"},
	}); got != "cn" {
		t.Fatalf("auto + RegionFile = %q, want cn", got)
	}
	if got := resolveSearchRegion(CustomHubSearchRequest{
		Env: map[string]string{"LINGER_LOCALMODELS_STATE": stateDir},
	}); got != "cn" {
		t.Fatalf("LINGER_LOCALMODELS_STATE = %q, want cn", got)
	}

	// Explicit req.Region and Env["SIMPLEX_REGION"] override installer/region.json.
	if got := resolveSearchRegion(CustomHubSearchRequest{
		Region:     "global",
		RegionFile: installerPath,
	}); got != "global" {
		t.Fatalf("explicit req.Region = %q, want global", got)
	}
	if got := resolveSearchRegion(CustomHubSearchRequest{
		RegionFile: installerPath,
		Env:        map[string]string{"SIMPLEX_REGION": "global"},
	}); got != "global" {
		t.Fatalf("explicit SIMPLEX_REGION = %q, want global", got)
	}

	// Installer probe cache remains usable when daemon proxy env vars are set.
	if got := resolveSearchRegion(CustomHubSearchRequest{
		RegionFile: installerPath,
		Env:        map[string]string{"HTTPS_PROXY": "http://127.0.0.1:7890"},
	}); got != "cn" {
		t.Fatalf("proxied daemon probe = %q, want cn", got)
	}

	// Explicit req.RegionFile must not pull a legacy file from an ambient foreign LINGER_LOCALMODELS_STATE.
	foreignHome := t.TempDir()
	foreignState := filepath.Join(foreignHome, "runtime", "localmodels", "state")
	writeRegion(t, LegacyRuntimeRegionFile(foreignState), map[string]any{
		"schema":      artifact.LegacyRegionSchema,
		"region":      "global",
		"resolved_at": now.Add(-24 * time.Hour).Format(time.RFC3339Nano),
		"method":      "user",
	})
	if got := resolveSearchRegion(CustomHubSearchRequest{
		RegionFile: installerPath,
		Env:        map[string]string{"LINGER_LOCALMODELS_STATE": foreignState},
	}); got != "cn" {
		t.Fatalf("explicit RegionFile with foreign LINGER_LOCALMODELS_STATE = %q, want cn", got)
	}

	// Legacy method:user in runtime/region.json outranks installer probe and drives SearchCustomHub once.
	writeRegion(t, installerPath, map[string]any{
		"schema":      artifact.InstallerRegionSchema,
		"region":      "global",
		"resolved_at": now.Format(time.RFC3339Nano),
		"method":      "probe",
	})
	writeRegion(t, legacyPath, map[string]any{
		"schema":      artifact.LegacyRegionSchema,
		"region":      "cn",
		"resolved_at": now.Add(-48 * time.Hour).Format(time.RFC3339Nano),
		"method":      "user",
	})
	var hosts []string
	var hostsMu sync.Mutex
	_, err := SearchCustomHub(context.Background(), CustomHubSearchRequest{
		Hub:    "all",
		Query:  "qwen",
		Format: "gguf",
		Env: map[string]string{
			"LINGER_LOCALMODELS_STATE": stateDir,
			"HTTPS_PROXY":              "http://127.0.0.1:7890",
		},
		roundTripper: roundTripFunc(func(r *http.Request) (*http.Response, error) {
			// Mutate legacy file mid-search to prove SearchCustomHub resolved region once up front.
			_ = os.Remove(legacyPath)
			hostsMu.Lock()
			hosts = append(hosts, r.URL.Hostname())
			hostsMu.Unlock()
			if r.URL.Hostname() == "modelscope.cn" {
				return &http.Response{
					StatusCode: http.StatusOK,
					Body:       io.NopCloser(strings.NewReader(`{"Code":200,"Data":{"Model":{"Models":[]}}}`)),
					Header:     make(http.Header),
					Request:    r,
				}, nil
			}
			return &http.Response{
				StatusCode: http.StatusOK,
				Body:       io.NopCloser(strings.NewReader(`[]`)),
				Header:     make(http.Header),
				Request:    r,
			}, nil
		}),
	})
	if err != nil {
		t.Fatal(err)
	}
	foundMirror := false
	for _, host := range hosts {
		if host == "hf-mirror.com" {
			foundMirror = true
		}
		if host == "huggingface.co" {
			t.Fatalf("unexpected direct huggingface.co call under resolved cn region: hosts=%v", hosts)
		}
	}
	if !foundMirror {
		t.Fatalf("expected hf-mirror.com under resolved cn region, got hosts=%v", hosts)
	}
}

type atomicAuth struct {
	mu    sync.Mutex
	value string
}

func (a *atomicAuth) set(value string) {
	a.mu.Lock()
	a.value = value
	a.mu.Unlock()
}

func (a *atomicAuth) get() string {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.value
}

func TestSearchCustomHubAppleSiliconOMLXRecognitionAnd24GBFitRanking(t *testing.T) {
	t.Parallel()
	var seenFilter string
	hf := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		seenFilter = r.URL.Query().Get("filter")
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`[
			{"id":"mlx-community/Qwen2.5-72B-Instruct-4bit","downloads":9000,"likes":400,"tags":["mlx"],"library_name":"mlx"},
			{"id":"mlx-community/Qwen3-30B-A3B-4bit","downloads":8000,"likes":350,"tags":["mlx"],"library_name":"mlx"},
			{"id":"Qwen/Qwen2.5-7B-Instruct-GGUF","downloads":5000,"likes":250,"tags":["gguf"],"library_name":"gguf"},
			{"id":"org/Qwen3-8B-MLX-bf16","downloads":4500,"likes":180,"tags":["mlx"],"library_name":"mlx"},
			{"id":"mlx-community/gpt-oss-20b-MXFP4-Q8","downloads":3000,"likes":150,"tags":["mlx","omlx"],"library_name":"mlx-lm"},
			{"id":"org/Qwen3.5-9B-oQ4e","downloads":1200,"likes":90,"tags":["omlx"],"library_name":"omlx"},
			{"id":"lmstudio-community/Qwen3-14B-MLX-4bit","downloads":900,"likes":60,"tags":["mlx"]},
			{"id":"mlx-community/Qwen3-8B-4bit","downloads":700,"likes":50,"tags":["mlx"],"library_name":"mlx"},
			{"id":"org/Raw-Safetensors-7B","downloads":6000,"likes":100,"tags":["safetensors"],"library_name":"transformers"}
		]`))
	}))
	t.Cleanup(hf.Close)

	response, err := SearchCustomHub(context.Background(), CustomHubSearchRequest{
		Hub:                "huggingface",
		Query:              "qwen",
		Format:             "auto",
		Platform:           "darwin",
		Arch:               "arm64",
		TotalMemoryBytes:   24 << 30,
		OMLXAvailable:      true,
		HuggingFaceAPIBase: hf.URL,
	})
	if err != nil {
		t.Fatalf("SearchCustomHub darwin/arm64 auto: %v", err)
	}
	if seenFilter != "" {
		t.Fatalf("darwin/arm64 auto should not restrict HF filter to gguf, got %q", seenFilter)
	}
	if response.MemoryBudget == nil ||
		response.MemoryBudget.SafeBudgetBytes != UnifiedMemory24GiBSafeRedlineBytes ||
		!response.MemoryBudget.Constrained24GB ||
		response.MemoryBudget.SystemReserveBytes != (24<<30)-UnifiedMemory24GiBSafeRedlineBytes {
		t.Fatalf("unexpected 24GB memory budget: %+v", response.MemoryBudget)
	}

	byRepo := make(map[string]CustomHubSearchResult, len(response.Results))
	indexByRepo := make(map[string]int, len(response.Results))
	for i, r := range response.Results {
		byRepo[r.RepoID] = r
		indexByRepo[r.RepoID] = i
	}
	if _, hasSafe := byRepo["org/Raw-Safetensors-7B"]; hasSafe {
		t.Fatal("auto filter should exclude raw safetensors")
	}

	// Verify oQ4e / omlx classification and engine metadata.
	oq4 := byRepo["org/Qwen3.5-9B-oQ4e"]
	if oq4.Format != "mlx" || !oq4.Compatible || oq4.PreferredEngine != EngineOMLX || oq4.Fit != HubFitFitsComfortably {
		t.Fatalf("unexpected oQ4e metadata: %+v", oq4)
	}
	// Verify gpt-oss 20B MXFP4-Q8 lands in tight_fit on 24GB Mac (<= 15.5 GiB).
	gpt20 := byRepo["mlx-community/gpt-oss-20b-MXFP4-Q8"]
	if gpt20.Family != "openai" || gpt20.Fit != HubFitTightFit || gpt20.PreferredEngine != EngineOMLX {
		t.Fatalf("unexpected gpt-oss-20b metadata: %+v", gpt20)
	}
	// Verify 14B 4-bit fits comfortably on 24GB Mac.
	if byRepo["lmstudio-community/Qwen3-14B-MLX-4bit"].Fit != HubFitFitsComfortably {
		t.Fatalf("14B 4bit fit = %+v, want fits_comfortably", byRepo["lmstudio-community/Qwen3-14B-MLX-4bit"])
	}
	// Verify 30B-A3B 4bit, 72B 4bit, and 8B bf16 exceed 15.5 GiB budget.
	for _, oversized := range []string{
		"mlx-community/Qwen2.5-72B-Instruct-4bit",
		"mlx-community/Qwen3-30B-A3B-4bit",
		"org/Qwen3-8B-MLX-bf16",
	} {
		if got := byRepo[oversized].Fit; got != HubFitExceedsBudget {
			t.Fatalf("%s fit = %q (estimated=%d), want %s", oversized, got, byRepo[oversized].EstimatedMemoryBytes, HubFitExceedsBudget)
		}
	}
	// Verify ranking on 24GB Apple Silicon:
	// fitting MLX/oMLX models rank ahead of GGUF, and all fitting models rank ahead of exceeds_budget.
	if indexByRepo["org/Qwen3.5-9B-oQ4e"] >= indexByRepo["Qwen/Qwen2.5-7B-Instruct-GGUF"] {
		t.Fatalf("fitting oMLX model should rank ahead of GGUF on Apple Silicon: %+v", indexByRepo)
	}
	if indexByRepo["mlx-community/gpt-oss-20b-MXFP4-Q8"] >= indexByRepo["Qwen/Qwen2.5-7B-Instruct-GGUF"] {
		t.Fatalf("tight_fit MLX model should rank ahead of GGUF on Apple Silicon: %+v", indexByRepo)
	}
	if indexByRepo["Qwen/Qwen2.5-7B-Instruct-GGUF"] >= indexByRepo["mlx-community/Qwen2.5-72B-Instruct-4bit"] {
		t.Fatalf("fitting GGUF should rank ahead of exceeds_budget 72B MLX: %+v", indexByRepo)
	}

	// Verify format=omlx queries HF with filter=mlx and returns only MLX/oMLX repos.
	omlxOnly, err := SearchCustomHub(context.Background(), CustomHubSearchRequest{
		Hub:                "huggingface",
		Query:              "qwen",
		Format:             "omlx",
		Platform:           "darwin",
		Arch:               "arm64",
		TotalMemoryBytes:   24 << 30,
		HuggingFaceAPIBase: hf.URL,
	})
	if err != nil {
		t.Fatalf("SearchCustomHub format=omlx: %v", err)
	}
	if seenFilter != "mlx" {
		t.Fatalf("format=omlx HF filter = %q, want mlx", seenFilter)
	}
	for _, r := range omlxOnly.Results {
		if r.Format != "mlx" {
			t.Fatalf("format=omlx returned non-mlx result: %+v", r)
		}
	}

	// Verify Linux/amd64 keeps default GGUF preference and does not reorder by Apple Silicon MLX.
	linuxResp, err := SearchCustomHub(context.Background(), CustomHubSearchRequest{
		Hub:                "huggingface",
		Query:              "qwen",
		Format:             "all",
		Platform:           "linux",
		Arch:               "amd64",
		HuggingFaceAPIBase: hf.URL,
	})
	if err != nil {
		t.Fatalf("SearchCustomHub linux/amd64: %v", err)
	}
	if linuxResp.Results[0].RepoID != "mlx-community/Qwen2.5-72B-Instruct-4bit" || linuxResp.Results[0].Compatible {
		t.Fatalf("linux format=all should preserve pure download order and mark mlx incompatible: %+v", linuxResp.Results[0])
	}
}

func TestSearchCustomHubHTTPSecurityBoundaries(t *testing.T) {
	t.Parallel()
	t.Run("empty_and_null_bodies_degrade_cleanly", func(t *testing.T) {
		for name, body := range map[string]string{
			"empty":      "",
			"whitespace": "   \n\t ",
			"null_json":  "null",
		} {
			t.Run(name, func(t *testing.T) {
				srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
					_, _ = w.Write([]byte(body))
				}))
				t.Cleanup(srv.Close)
				resp, err := SearchCustomHub(context.Background(), CustomHubSearchRequest{
					Hub: "huggingface", Query: "qwen", Format: "all", HuggingFaceAPIBase: srv.URL,
				})
				if err != nil {
					t.Fatalf("unexpected error: %v", err)
				}
				if len(resp.Results) != 0 || len(resp.Warnings) != 1 || resp.Warnings[0].Code != "HUB_SCHEMA_DRIFT" {
					t.Fatalf("unexpected response for %s: %+v", name, resp)
				}
			})
		}
	})

	t.Run("redirect_from_loopback_cannot_escape_to_private_or_userinfo", func(t *testing.T) {
		loopbackOrigin, err := url.Parse("http://127.0.0.1:8080/api/models")
		if err != nil {
			t.Fatal(err)
		}
		for _, targetRaw := range []string{
			"https://10.0.0.1/api/models",
			"https://169.254.169.254/latest/meta-data",
			"https://user:pass@huggingface.co/api/models",
		} {
			target, parseErr := url.Parse(targetRaw)
			if parseErr != nil {
				t.Fatal(parseErr)
			}
			if err := validateHubRedirect(target, loopbackOrigin); err == nil {
				t.Fatalf("expected redirect to %q to be rejected", targetRaw)
			}
		}
	})

	t.Run("validate_endpoint_rejects_control_chars_and_opaque", func(t *testing.T) {
		for _, bad := range []string{
			"https://huggingface.co\r\nX-Injected: 1",
			"https:opaque.example.com",
		} {
			if err := validateHubEndpoint(bad, false); err == nil {
				t.Fatalf("expected %q to fail validateHubEndpoint", bad)
			}
		}
	})

	t.Run("mixed_loopback_and_public_bases_do_not_use_loopback_dialer", func(t *testing.T) {
		req := CustomHubSearchRequest{
			HuggingFaceAPIBase: "http://127.0.0.1:9999",
		}
		if hubBasesAreLoopback(req, []string{"huggingface", "modelscope"}) {
			t.Fatal("mixed loopback + public target set must not enable loopback-only dialer")
		}
		if !hubBasesAreLoopback(req, []string{"huggingface"}) {
			t.Fatal("single loopback target should enable loopback-only dialer")
		}
	})

	t.Run("public_addrs_rejects_private_cgnat_imds_and_doc_ips", func(t *testing.T) {
		for _, blocked := range []string{"127.0.0.1", "10.0.0.1", "100.64.0.1", "169.254.169.254", "192.0.2.1", "198.18.0.1"} {
			if _, err := publicHubAddrs(context.Background(), blocked); err == nil {
				t.Fatalf("expected %s to be rejected by publicHubAddrs", blocked)
			}
		}
	})
}

func TestPublicHubDialTUNFakeIPPolicy1756(t *testing.T) {
	t.Parallel()
	fakeIP := netip.MustParseAddr("198.18.0.88")

	t.Run("allows DNS-resolved 198.18.0.0/15 for huggingface.co and modelscope.cn when active TUN exists and Air-Gap is OFF", func(t *testing.T) {
		for _, host := range []string{"huggingface.co", "modelscope.cn"} {
			var dialed []string
			dial := publicHubDialContextWithDeps(time.Second, hubDialDeps{
				lookup: func(_ context.Context, _, gotHost string) ([]netip.Addr, error) {
					if gotHost != host {
						t.Fatalf("lookup host = %q, want %q", gotHost, host)
					}
					// Simulate dual-stack Clash/FlClash Fake-IP returning IPv4 Fake-IP + ULA IPv6.
					return []netip.Addr{fakeIP, netip.MustParseAddr("fc00::88")}, nil
				},
				hasTUNFakeIP:  func() bool { return true },
				airgapEnabled: func() bool { return false },
				rawDial: func(_ context.Context, _, address string) (net.Conn, error) {
					dialed = append(dialed, address)
					c1, c2 := net.Pipe()
					_ = c2.Close()
					return c1, nil
				},
			})
			conn, err := dial(context.Background(), "tcp", net.JoinHostPort(host, "443"))
			if err != nil {
				t.Fatalf("%s: expected TUN Fake-IP dial to succeed, got %v", host, err)
			}
			_ = conn.Close()
			if len(dialed) != 1 || dialed[0] != "198.18.0.88:443" {
				t.Fatalf("%s: dialed = %v, want [198.18.0.88:443]", host, dialed)
			}
		}
	})

	t.Run("rejects DNS-resolved 198.18.0.0/15 when no active TUN interface exists", func(t *testing.T) {
		dial := publicHubDialContextWithDeps(time.Second, hubDialDeps{
			lookup: func(_ context.Context, _, _ string) ([]netip.Addr, error) {
				return []netip.Addr{fakeIP}, nil
			},
			hasTUNFakeIP:  func() bool { return false },
			airgapEnabled: func() bool { return false },
			rawDial: func(_ context.Context, _, address string) (net.Conn, error) {
				t.Fatalf("must not dial %s without active TUN", address)
				return nil, nil
			},
		})
		if _, err := dial(context.Background(), "tcp", "huggingface.co:443"); !errors.Is(err, errHubDialPrivateBlocked) {
			t.Fatalf("err = %v, want errHubDialPrivateBlocked", err)
		}
	})

	t.Run("rejects literal 198.18.x.x, alternative IPv4, internal hosts, and metadata hosts even when TUN is active", func(t *testing.T) {
		dial := publicHubDialContextWithDeps(time.Second, hubDialDeps{
			lookup: func(_ context.Context, _, _ string) ([]netip.Addr, error) {
				return []netip.Addr{fakeIP}, nil
			},
			hasTUNFakeIP:  func() bool { return true },
			airgapEnabled: func() bool { return false },
			rawDial: func(_ context.Context, _, address string) (net.Conn, error) {
				t.Fatalf("must not dial %s", address)
				return nil, nil
			},
		})
		for _, host := range []string{
			"198.18.0.1", "198.19.1.2", "::ffff:198.18.0.1",
			"3323068417", "0xc6120001", "0177.0.0.1",
			"127.0.0.1", "10.0.0.1", "192.168.1.1", "169.254.169.254", "100.100.100.200", "fd00:ec2::254",
			"localhost", "api.localhost", "nas.local", "meta.internal", "metadata.google.internal", "router.home.arpa",
		} {
			if _, err := dial(context.Background(), "tcp", net.JoinHostPort(host, "443")); !errors.Is(err, errHubDialPrivateBlocked) {
				t.Fatalf("dial(%q) err = %v, want errHubDialPrivateBlocked", host, err)
			}
		}
	})

	t.Run("rejects RFC1918, loopback, link-local, IMDS, multicast, and unspecified DNS answers even when TUN is active", func(t *testing.T) {
		for _, badIP := range []string{
			"127.0.0.1", "10.0.0.5", "172.16.0.5", "192.168.1.5",
			"169.254.169.254", "100.100.100.200", "fd00:ec2::254",
			"fe80::1", "224.0.0.1", "0.0.0.0", "100.64.0.1",
		} {
			dial := publicHubDialContextWithDeps(time.Second, hubDialDeps{
				lookup: func(_ context.Context, _, _ string) ([]netip.Addr, error) {
					return []netip.Addr{netip.MustParseAddr(badIP)}, nil
				},
				hasTUNFakeIP:  func() bool { return true },
				airgapEnabled: func() bool { return false },
				rawDial: func(_ context.Context, _, address string) (net.Conn, error) {
					t.Fatalf("must not dial non-public DNS answer %s", address)
					return nil, nil
				},
			})
			if _, err := dial(context.Background(), "tcp", "huggingface.co:443"); !errors.Is(err, errHubDialPrivateBlocked) {
				t.Fatalf("DNS->%s err = %v, want errHubDialPrivateBlocked", badIP, err)
			}
		}
	})

	t.Run("rejects TUN Fake-IP when Air-Gap mode is ON", func(t *testing.T) {
		dial := publicHubDialContextWithDeps(time.Second, hubDialDeps{
			lookup: func(_ context.Context, _, _ string) ([]netip.Addr, error) {
				t.Fatal("must fail closed before DNS lookup when Air-Gap is ON")
				return []netip.Addr{fakeIP}, nil
			},
			hasTUNFakeIP:  func() bool { return true },
			airgapEnabled: func() bool { return true },
			rawDial: func(_ context.Context, _, address string) (net.Conn, error) {
				t.Fatalf("must not dial %s when Air-Gap is ON", address)
				return nil, nil
			},
		})
		if _, err := dial(context.Background(), "tcp", "huggingface.co:443"); !errors.Is(err, airgap.ErrBlocked) {
			t.Fatalf("err = %v, want airgap.ErrBlocked", err)
		}
	})

	t.Run("rejects redirects to literal 198.18.x.x", func(t *testing.T) {
		origin, _ := url.Parse("https://huggingface.co/api/models")
		target, _ := url.Parse("https://198.18.0.1/api/models")
		if err := validateHubRedirect(target, origin); err == nil {
			t.Fatal("expected redirect to literal 198.18.0.1 to be rejected")
		}
	})

	t.Run("socket control blocks arbitrary Fake-IPs not allowlisted for this dial", func(t *testing.T) {
		ctrl := publicHubDialControl(map[netip.Addr]struct{}{fakeIP: {}}, func() bool { return false })
		if err := ctrl("tcp4", "198.18.0.88:443", nil); err != nil {
			t.Fatalf("expected allowlisted Fake-IP to pass control, got %v", err)
		}
		if err := ctrl("tcp4", "198.18.0.99:443", nil); !errors.Is(err, errHubDialPrivateBlocked) {
			t.Fatalf("expected non-allowlisted Fake-IP to fail control, got %v", err)
		}
		if err := ctrl("tcp4", "10.0.0.1:443", nil); !errors.Is(err, errHubDialPrivateBlocked) {
			t.Fatalf("expected RFC1918 to fail control, got %v", err)
		}
	})

	t.Run("classifies Air-Gap and private-dial failures into structured HubSearchError codes", func(t *testing.T) {
		_, errAirgap := SearchCustomHub(context.Background(), CustomHubSearchRequest{
			Hub:   "huggingface",
			Query: "qwen",
			roundTripper: roundTripFunc(func(_ *http.Request) (*http.Response, error) {
				return nil, airgap.ErrBlocked
			}),
		})
		var hubErr *HubSearchError
		if !errors.As(errAirgap, &hubErr) || hubErr.Code != "hub_airgap_blocked" {
			t.Fatalf("airgap err = %#v, want Code=hub_airgap_blocked", errAirgap)
		}

		_, errPriv := SearchCustomHub(context.Background(), CustomHubSearchRequest{
			Hub:   "huggingface",
			Query: "qwen",
			roundTripper: roundTripFunc(func(_ *http.Request) (*http.Response, error) {
				return nil, errHubDialPrivateBlocked
			}),
		})
		hubErr = nil
		if !errors.As(errPriv, &hubErr) || hubErr.Code != "hub_private_address_blocked" {
			t.Fatalf("private err = %#v, want Code=hub_private_address_blocked", errPriv)
		}
	})
}

func TestSearchCustomHubMultiModalityONNXSherpaAndAirgap(t *testing.T) {
	_, _ = airgap.SetEnabled(false, "test-init", false)
	t.Cleanup(func() { _, _ = airgap.SetEnabled(false, "test-cleanup", false) })

	var seenPipelineTag, seenFilter, seenSearch string
	hf := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		seenPipelineTag = r.URL.Query().Get("pipeline_tag")
		seenFilter = r.URL.Query().Get("filter")
		seenSearch = r.URL.Query().Get("search")
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`[
			{"id":"BAAI/bge-m3-onnx","downloads":120000,"likes":600,"tags":["onnx","feature-extraction"],"pipeline_tag":"feature-extraction","library_name":"onnx"},
			{"id":"csukuangfj/sherpa-onnx-sense-voice-zh","downloads":95000,"likes":410,"tags":["sherpa-onnx","automatic-speech-recognition"],"pipeline_tag":"automatic-speech-recognition"}
		]`))
	}))
	t.Cleanup(hf.Close)

	resp, err := SearchCustomHub(context.Background(), CustomHubSearchRequest{
		Hub:                "huggingface",
		Query:              "bge",
		Format:             "onnx",
		Modality:           "embedding",
		Platform:           "linux",
		Arch:               "amd64",
		HuggingFaceAPIBase: hf.URL,
	})
	if err != nil {
		t.Fatalf("SearchCustomHub onnx embedding: %v", err)
	}
	if seenPipelineTag != "feature-extraction" || seenFilter != "onnx" || seenSearch != "bge" {
		t.Fatalf("unexpected HF query params: pipeline_tag=%q filter=%q search=%q", seenPipelineTag, seenFilter, seenSearch)
	}
	if resp.Modality != "embedding" || len(resp.Results) != 1 {
		t.Fatalf("expected 1 embedding result, got modality=%q results=%+v", resp.Modality, resp.Results)
	}
	if resp.Results[0].Format != "onnx" || resp.Results[0].SuggestedEngine != "onnx-runtime" || !resp.Results[0].Compatible {
		t.Fatalf("unexpected onnx embedding metadata: %+v", resp.Results[0])
	}

	sherpaResp, err := SearchCustomHub(context.Background(), CustomHubSearchRequest{
		Hub:                "huggingface",
		Query:              "sense-voice",
		Format:             "sherpa-onnx",
		Modality:           "asr",
		Platform:           "windows",
		Arch:               "amd64",
		HuggingFaceAPIBase: hf.URL,
	})
	if err != nil {
		t.Fatalf("SearchCustomHub sherpa-onnx asr: %v", err)
	}
	if len(sherpaResp.Results) != 1 || sherpaResp.Results[0].Format != "sherpa-onnx" || sherpaResp.Results[0].SuggestedEngine != "sherpa-onnx" || !sherpaResp.Results[0].Compatible {
		t.Fatalf("unexpected sherpa-onnx result: %+v", sherpaResp.Results)
	}

	// Invalid modality rejected.
	if _, err := SearchCustomHub(context.Background(), CustomHubSearchRequest{
		Hub:                "huggingface",
		Modality:           "invalid_modality",
		HuggingFaceAPIBase: hf.URL,
	}); err == nil {
		t.Fatal("expected invalid modality error")
	}

	// Air-Gapped Mode blocks hub search before hitting any HTTP endpoint.
	hit := false
	blockedSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hit = true
		w.WriteHeader(http.StatusOK)
	}))
	t.Cleanup(blockedSrv.Close)

	_, _ = airgap.SetEnabled(true, "test-hub-search", false)
	_, err = SearchCustomHub(context.Background(), CustomHubSearchRequest{
		Hub:                "huggingface",
		Query:              "qwen",
		HuggingFaceAPIBase: blockedSrv.URL,
	})
	var hubErr *HubSearchError
	if !errors.As(err, &hubErr) || hubErr.Code != "hub_airgap_blocked" {
		t.Fatalf("expected hub_airgap_blocked, got %v", err)
	}
	if hit {
		t.Fatal("hub search made an HTTP request while Air-Gapped Mode was enabled")
	}
}

func TestSearchCustomHubStrictModalityNoFallbackAndAllModalities(t *testing.T) {
	_, _ = airgap.SetEnabled(false, "test-init", false)
	t.Cleanup(func() { _, _ = airgap.SetEnabled(false, "test-cleanup", false) })

	// 1. Upstream returns ONLY an LLM; requesting modality=tts MUST return [] (never fall back to LLM!).
	llmOnlyHF := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`[
			{"id":"mlx-community/Qwen3-8B-4bit","downloads":50000,"likes":200,"tags":["mlx","text-generation"],"pipeline_tag":"text-generation"}
		]`))
	}))
	t.Cleanup(llmOnlyHF.Close)

	ttsEmpty, err := SearchCustomHub(context.Background(), CustomHubSearchRequest{
		Hub:                "huggingface",
		Query:              "qwen",
		Format:             "all",
		Modality:           "tts",
		Platform:           "darwin",
		Arch:               "arm64",
		HuggingFaceAPIBase: llmOnlyHF.URL,
	})
	if err != nil {
		t.Fatalf("SearchCustomHub modality=tts: %v", err)
	}
	if len(ttsEmpty.Results) != 0 {
		t.Fatalf("expected empty results when no TTS model matches, never LLM fallback; got %+v", ttsEmpty.Results)
	}

	// 2. VLM, reranker, and video modalities each return their exact matching repositories.
	mixedHF := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`[
			{"id":"mlx-community/Qwen2.5-VL-7B-Instruct-4bit","downloads":40000,"likes":180,"tags":["mlx"],"pipeline_tag":"image-text-to-text"},
			{"id":"BAAI/bge-reranker-v2-m3-onnx","downloads":35000,"likes":150,"tags":["onnx","reranker"]},
			{"id":"Wan-AI/Wan2.1-T2V-1.3B-MLX","downloads":30000,"likes":140,"tags":["mlx"],"pipeline_tag":"text-to-video"},
			{"id":"mlx-community/Qwen3-8B-4bit","downloads":90000,"likes":300,"tags":["mlx"],"pipeline_tag":"text-generation"}
		]`))
	}))
	t.Cleanup(mixedHF.Close)

	for _, tc := range []struct {
		modality string
		wantRepo string
	}{
		{modality: "vlm", wantRepo: "mlx-community/Qwen2.5-VL-7B-Instruct-4bit"},
		{modality: "reranker", wantRepo: "BAAI/bge-reranker-v2-m3-onnx"},
		{modality: "video", wantRepo: "Wan-AI/Wan2.1-T2V-1.3B-MLX"},
	} {
		got, err := SearchCustomHub(context.Background(), CustomHubSearchRequest{
			Hub:                "huggingface",
			Format:             "all",
			Modality:           tc.modality,
			Platform:           "darwin",
			Arch:               "arm64",
			HuggingFaceAPIBase: mixedHF.URL,
		})
		if err != nil {
			t.Fatalf("SearchCustomHub(%s): %v", tc.modality, err)
		}
		if len(got.Results) != 1 || got.Results[0].RepoID != tc.wantRepo || got.Results[0].Modality != tc.modality {
			t.Fatalf("modality=%s: expected [%s], got %+v", tc.modality, tc.wantRepo, got.Results)
		}
	}
}
