package atlasvideos

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"math"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/secguard-go/networkactivity"
)

func TestHardeningRedirectRejectsCrossOriginAndDifferentLoopbackPort(t *testing.T) {
	secretPayload := bytes.Repeat([]byte("SECRET-LOCAL-SERVICE-"), 16)
	var secretHits atomic.Int32
	secretServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		secretHits.Add(1)
		w.Header().Set("Content-Type", "video/mp4")
		_, _ = w.Write(secretPayload)
	}))
	defer secretServer.Close()

	var upstreamHits atomic.Int32
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		upstreamHits.Add(1)
		http.Redirect(w, r, secretServer.URL+"/v0.8.0/lingerx-v0.8.0-atlas.mp4", http.StatusFound)
	}))
	defer upstream.Close()

	ledger := &networkactivity.Ledger{}
	gw, err := NewGateway(GatewayOptions{
		CacheDirectory: filepath.Join(t.TempDir(), "cache"),
		BearerToken:    "redir-token",
		BaseURL:        upstream.URL,
		Manifest:       testManifestWithHashes([]byte("video"), []byte("poster")),
		Recorder:       ledger,
		Getenv:         func(string) string { return "" },
	})
	if err != nil {
		t.Fatalf("NewGateway failed: %v", err)
	}
	srv := httptest.NewServer(gw.Handler())
	defer srv.Close()

	resp, err := http.Get(srv.URL + "/v0/atlas-videos/media/v0.8.0/video?token=redir-token")
	if err != nil {
		t.Fatalf("request failed: %v", err)
	}
	var body map[string]any
	_ = json.NewDecoder(resp.Body).Decode(&body)
	_ = resp.Body.Close()

	if resp.StatusCode != http.StatusForbidden || body["code"] != CodeSSRFBlocked {
		t.Fatalf("expected 403 %s on cross-port redirect, got status=%d body=%+v", CodeSSRFBlocked, resp.StatusCode, body)
	}
	if secretHits.Load() != 0 {
		t.Fatalf("redirect escaped to different loopback port: hits=%d", secretHits.Load())
	}
	if upstreamHits.Load() != 1 {
		t.Fatalf("expected 1 upstream hit before redirect block, got %d", upstreamHits.Load())
	}
	events := ledger.Snapshot("")
	if len(events) == 0 || events[len(events)-1].State != "blocked" || events[len(events)-1].Reason != "ssrf_blocked" {
		t.Fatalf("expected ssrf_blocked network activity event, got %+v", events)
	}
}

func TestHardeningRedirectRejectsOffOriginPublicHostAndCustomHTTPClient(t *testing.T) {
	// 1) Public R2 BaseURL must reject redirects to a different public HTTPS host.
	gw, err := NewGateway(GatewayOptions{
		CacheDirectory: filepath.Join(t.TempDir(), "cache"),
		BearerToken:    "pub-redir-token",
		BaseURL:        "https://pub-demo.r2.dev",
		Manifest:       testManifestWithHashes([]byte("video"), []byte("poster")),
		Recorder:       &networkactivity.Ledger{},
		Getenv:         func(string) string { return "" },
	})
	if err != nil {
		t.Fatalf("NewGateway failed: %v", err)
	}

	offOriginReq, _ := http.NewRequest(http.MethodGet, "https://attacker.example.com/v0.8.0/lingerx-v0.8.0-atlas.mp4", nil)
	origReq, _ := http.NewRequest(http.MethodGet, "https://pub-demo.r2.dev/v0.8.0/lingerx-v0.8.0-atlas.mp4", nil)
	if checkErr := gw.httpClient.CheckRedirect(offOriginReq, []*http.Request{origReq}); !errors.Is(checkErr, errAtlasSSRFBlocked) {
		t.Fatalf("expected errAtlasSSRFBlocked for off-origin public redirect, got %v", checkErr)
	}

	// Same-origin signed redirect (same host + https + query) should remain allowed.
	sameOriginSigned, _ := http.NewRequest(http.MethodGet, "https://pub-demo.r2.dev/v0.8.0/lingerx-v0.8.0-atlas.mp4?X-Amz-Signature=abc123", nil)
	if checkErr := gw.httpClient.CheckRedirect(sameOriginSigned, []*http.Request{origReq}); checkErr != nil {
		t.Fatalf("expected same-origin signed redirect to be allowed, got %v", checkErr)
	}

	// 2) Injected custom HTTPClient must still enforce redirect origin pinning.
	var evilHits atomic.Int32
	evilSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		evilHits.Add(1)
		w.Header().Set("Content-Type", "video/mp4")
		_, _ = w.Write([]byte("evil-redirect-body"))
	}))
	defer evilSrv.Close()

	goodSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, evilSrv.URL+"/v0.8.0/lingerx-v0.8.0-atlas.mp4", http.StatusFound)
	}))
	defer goodSrv.Close()

	injectedClient := &http.Client{Timeout: 5 * time.Second}
	gwInjected, err := NewGateway(GatewayOptions{
		CacheDirectory: filepath.Join(t.TempDir(), "cache"),
		BearerToken:    "custom-client-token",
		BaseURL:        goodSrv.URL,
		Manifest:       testManifestWithHashes([]byte("video"), []byte("poster")),
		HTTPClient:     injectedClient,
		Recorder:       &networkactivity.Ledger{},
		Getenv:         func(string) string { return "" },
	})
	if err != nil {
		t.Fatalf("NewGateway with custom HTTPClient failed: %v", err)
	}
	if injectedClient.CheckRedirect != nil {
		t.Fatal("NewGateway must not mutate caller-provided HTTPClient")
	}

	srv := httptest.NewServer(gwInjected.Handler())
	defer srv.Close()

	resp, err := http.Get(srv.URL + "/v0/atlas-videos/media/v0.8.0/video?token=custom-client-token")
	if err != nil {
		t.Fatalf("request failed: %v", err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 on cross-origin redirect with custom HTTPClient, got %d", resp.StatusCode)
	}
	if evilHits.Load() != 0 {
		t.Fatalf("custom HTTPClient followed off-origin redirect: hits=%d", evilHits.Load())
	}
}

func TestHardeningParseConfiguredBaseURLRejectsInvalidPortsAndTraversal(t *testing.T) {
	invalid := []string{
		"https://pub-demo.r2.dev:99999",
		"https://pub-demo.r2.dev:0",
		"http://127.0.0.1:0",
		"https://pub-demo.r2.dev/../../etc",
		"https://pub-demo.r2.dev/a/./b",
	}
	for _, raw := range invalid {
		if _, _, err := parseConfiguredBaseURL(raw); err == nil {
			t.Fatalf("expected parseConfiguredBaseURL(%q) to fail, got nil", raw)
		}
	}
}

func TestHardeningCorruptedCacheSelfHealsOnlineAndBlocksAirGapped(t *testing.T) {
	validVideo := bytes.Repeat([]byte("VALID-MP4-DATA-0123456789-"), 32)
	validPoster := []byte("RIFF\x18\x00\x00\x00WEBPVP8 valid-poster")

	var upstreamHits atomic.Int32
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		upstreamHits.Add(1)
		w.Header().Set("Content-Type", "video/mp4")
		_, _ = w.Write(validVideo)
	}))
	defer upstream.Close()

	cacheDir := filepath.Join(t.TempDir(), "cache")
	airGap := &toggleAirGap{}
	ledger := &networkactivity.Ledger{}
	gw, err := NewGateway(GatewayOptions{
		CacheDirectory: cacheDir,
		BearerToken:    "heal-token",
		BaseURL:        upstream.URL,
		Manifest:       testManifestWithHashes(validVideo, validPoster),
		AirGapChecker:  airGap,
		Recorder:       ledger,
		Getenv:         func(string) string { return "" },
	})
	if err != nil {
		t.Fatalf("NewGateway failed: %v", err)
	}
	srv := httptest.NewServer(gw.Handler())
	defer srv.Close()

	targetPath := filepath.Join(cacheDir, "v0.9.0", "lingerx-v0.9.0-atlas.mp4")
	if err := os.MkdirAll(filepath.Dir(targetPath), 0o700); err != nil {
		t.Fatalf("mkdir cache dir: %v", err)
	}

	// Case 1: Truncated file on disk must NOT report cached and MUST self-heal online.
	if err := os.WriteFile(targetPath, []byte("truncated-partial"), 0o600); err != nil {
		t.Fatalf("write truncated cache: %v", err)
	}

	statusReq, _ := http.NewRequest(http.MethodGet, srv.URL+"/v0/atlas-videos/status", nil)
	statusReq.Header.Set("Authorization", "Bearer heal-token")
	statusResp, err := http.DefaultClient.Do(statusReq)
	if err != nil {
		t.Fatalf("status request failed: %v", err)
	}
	var st StatusResponse
	_ = json.NewDecoder(statusResp.Body).Decode(&st)
	_ = statusResp.Body.Close()
	if st.Versions["v0.9.0"].VideoCached {
		t.Fatalf("truncated cache file must not be reported as cached: %+v", st.Versions["v0.9.0"])
	}

	resp, err := http.Get(srv.URL + "/v0/atlas-videos/media/v0.9.0/video?token=heal-token")
	if err != nil {
		t.Fatalf("self-heal fetch failed: %v", err)
	}
	gotBody, _ := io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusOK || !bytes.Equal(gotBody, validVideo) {
		t.Fatalf("expected self-healed 200 valid payload, got status=%d len=%d", resp.StatusCode, len(gotBody))
	}
	if resp.Header.Get("X-Atlas-Video-Cache") != "miss" {
		t.Fatalf("expected X-Atlas-Video-Cache=miss on self-heal, got %q", resp.Header.Get("X-Atlas-Video-Cache"))
	}
	if upstreamHits.Load() != 1 {
		t.Fatalf("expected 1 upstream re-download for self-heal, got %d", upstreamHits.Load())
	}

	// Case 2: Same-length bit-flipped corruption under Air-Gapped Mode must NOT serve
	// tampered bytes and must NOT dial upstream; it must quarantine and return 403.
	tampered := append([]byte(nil), validVideo...)
	tampered[0] ^= 0xff
	if err := os.WriteFile(targetPath, tampered, 0o600); err != nil {
		t.Fatalf("write tampered cache: %v", err)
	}
	airGap.enabled.Store(true)

	agResp, err := http.Get(srv.URL + "/v0/atlas-videos/media/v0.9.0/video?token=heal-token")
	if err != nil {
		t.Fatalf("air-gapped corrupted request failed: %v", err)
	}
	var agErr map[string]any
	_ = json.NewDecoder(agResp.Body).Decode(&agErr)
	_ = agResp.Body.Close()
	if agResp.StatusCode != http.StatusForbidden || agErr["code"] != CodeAirGappedUncached {
		t.Fatalf("expected 403 %s for corrupted cache in air-gap, got status=%d body=%+v", CodeAirGappedUncached, agResp.StatusCode, agErr)
	}
	if upstreamHits.Load() != 1 {
		t.Fatalf("corrupted cache in air-gap must not dial upstream: hits=%d", upstreamHits.Load())
	}
	if _, statErr := os.Lstat(targetPath); !os.IsNotExist(statErr) {
		t.Fatalf("expected corrupted cache file to be quarantined/removed, statErr=%v", statErr)
	}
}

func TestHardeningRejectsHTMLErrorPageAndSizeMismatchOnDownload(t *testing.T) {
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/v0.8.0/lingerx-v0.8.0-atlas.mp4":
			w.Header().Set("Content-Type", "text/html; charset=utf-8")
			_, _ = w.Write([]byte("<!doctype html><html><body>Captive Portal Login</body></html>"))
		case "/v0.9.0/lingerx-v0.9.0-atlas.mp4":
			w.Header().Set("Content-Type", "video/mp4")
			_, _ = w.Write([]byte("short-body"))
		default:
			http.NotFound(w, r)
		}
	}))
	defer upstream.Close()

	manifest := &Manifest{
		SchemaVersion: 1,
		Releases: []ReleaseAsset{
			{
				Version:   "v0.8.0",
				VideoKey:  "v0.8.0/lingerx-v0.8.0-atlas.mp4",
				PosterKey: "v0.8.0/poster.webp",
				Status:    StatusReady,
			},
			{
				Version:   "v0.9.0",
				VideoKey:  "v0.9.0/lingerx-v0.9.0-atlas.mp4",
				PosterKey: "v0.9.0/poster.webp",
				SizeBytes: 128,
				Status:    StatusReady,
			},
		},
	}

	gw, err := NewGateway(GatewayOptions{
		CacheDirectory: filepath.Join(t.TempDir(), "cache"),
		BearerToken:    "ct-token",
		BaseURL:        upstream.URL,
		Manifest:       manifest,
		Recorder:       &networkactivity.Ledger{},
		Getenv:         func(string) string { return "" },
	})
	if err != nil {
		t.Fatalf("NewGateway failed: %v", err)
	}
	srv := httptest.NewServer(gw.Handler())
	defer srv.Close()

	// 1) HTML captive-portal page must be rejected and never cached.
	htmlResp, err := http.Get(srv.URL + "/v0/atlas-videos/media/v0.8.0/video?token=ct-token")
	if err != nil {
		t.Fatalf("html request failed: %v", err)
	}
	var htmlBody map[string]any
	_ = json.NewDecoder(htmlResp.Body).Decode(&htmlBody)
	_ = htmlResp.Body.Close()
	if htmlResp.StatusCode != http.StatusBadGateway || htmlBody["code"] != CodeUpstreamFailed {
		t.Fatalf("expected 502 %s for HTML response, got status=%d body=%+v", CodeUpstreamFailed, htmlResp.StatusCode, htmlBody)
	}
	if _, cached := gw.cachedFileSize("v0.8.0", "v0.8.0/lingerx-v0.8.0-atlas.mp4"); cached {
		t.Fatal("HTML error page must never be persisted to cache")
	}

	// 2) Truncated body violating manifest SizeBytes (even without SHA-256) must fail integrity check.
	shortResp, err := http.Get(srv.URL + "/v0/atlas-videos/media/v0.9.0/video?token=ct-token")
	if err != nil {
		t.Fatalf("short request failed: %v", err)
	}
	var shortBody map[string]any
	_ = json.NewDecoder(shortResp.Body).Decode(&shortBody)
	_ = shortResp.Body.Close()
	if shortResp.StatusCode != http.StatusBadGateway || shortBody["code"] != CodeIntegrityMismatch {
		t.Fatalf("expected 502 %s for size mismatch, got status=%d body=%+v", CodeIntegrityMismatch, shortResp.StatusCode, shortBody)
	}
	if _, cached := gw.cachedFileSize("v0.9.0", "v0.9.0/lingerx-v0.9.0-atlas.mp4"); cached {
		t.Fatal("truncated payload must never be persisted to cache")
	}
}

func TestHardeningSymlinkVersionDirCannotEscapeCacheOnReadOrDelete(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("symlink creation requires elevated privileges on Windows")
	}

	outsideDir := t.TempDir()
	outsideFile := filepath.Join(outsideDir, "lingerx-v0.8.0-atlas.mp4")
	secretContent := []byte("OUTSIDE-CACHE-SECRET-FILE")
	if err := os.WriteFile(outsideFile, secretContent, 0o600); err != nil {
		t.Fatalf("write outside file: %v", err)
	}

	cacheDir := filepath.Join(t.TempDir(), "cache")
	if err := os.MkdirAll(cacheDir, 0o700); err != nil {
		t.Fatalf("mkdir cacheDir: %v", err)
	}
	if err := os.Symlink(outsideDir, filepath.Join(cacheDir, "v0.8.0")); err != nil {
		t.Fatalf("symlink version dir: %v", err)
	}

	gw, err := NewGateway(GatewayOptions{
		CacheDirectory: cacheDir,
		BearerToken:    "sym-token",
		Manifest:       testManifestWithHashes([]byte("video"), []byte("poster")),
		Recorder:       &networkactivity.Ledger{},
		Getenv:         func(string) string { return "" },
	})
	if err != nil {
		t.Fatalf("NewGateway failed: %v", err)
	}
	srv := httptest.NewServer(gw.Handler())
	defer srv.Close()

	// 1) Status must not treat symlink-escaped file as cached.
	statusReq, _ := http.NewRequest(http.MethodGet, srv.URL+"/v0/atlas-videos/status", nil)
	statusReq.Header.Set("Authorization", "Bearer sym-token")
	statusResp, err := http.DefaultClient.Do(statusReq)
	if err != nil {
		t.Fatalf("status request failed: %v", err)
	}
	var st StatusResponse
	_ = json.NewDecoder(statusResp.Body).Decode(&st)
	_ = statusResp.Body.Close()
	if st.Versions["v0.8.0"].VideoCached {
		t.Fatalf("symlinked version dir file must not be reported as cached: %+v", st.Versions["v0.8.0"])
	}

	// 2) Media GET must not serve the file outside cacheDir.
	mediaResp, err := http.Get(srv.URL + "/v0/atlas-videos/media/v0.8.0/video?token=sym-token")
	if err != nil {
		t.Fatalf("media request failed: %v", err)
	}
	mediaBody, _ := io.ReadAll(mediaResp.Body)
	_ = mediaResp.Body.Close()
	if mediaResp.StatusCode == http.StatusOK || bytes.Contains(mediaBody, secretContent) {
		t.Fatalf("symlinked version dir escaped cache on read: status=%d body=%q", mediaResp.StatusCode, string(mediaBody))
	}

	// 3) Cache DELETE must never delete files outside cacheDir.
	delReq, _ := http.NewRequest(http.MethodDelete, srv.URL+"/v0/atlas-videos/cache?version=v0.8.0", nil)
	delReq.Header.Set("Authorization", "Bearer sym-token")
	delResp, err := http.DefaultClient.Do(delReq)
	if err != nil {
		t.Fatalf("delete request failed: %v", err)
	}
	_ = delResp.Body.Close()

	if _, statErr := os.Stat(outsideFile); statErr != nil {
		t.Fatalf("cache DELETE escaped symlinked version dir and removed outside file: %v", statErr)
	}
}

func TestHardeningMidDownloadAirGapAndCloseCancelImmediately(t *testing.T) {
	started := make(chan struct{}, 1)
	releaseUpstream := make(chan struct{})
	defer close(releaseUpstream)

	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "video/mp4")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte("chunk-1-"))
		if f, ok := w.(http.Flusher); ok {
			f.Flush()
		}
		select {
		case started <- struct{}{}:
		default:
		}
		select {
		case <-r.Context().Done():
			return
		case <-releaseUpstream:
			_, _ = w.Write([]byte("chunk-2-after-airgap"))
		}
	}))
	defer upstream.Close()

	cacheDir := filepath.Join(t.TempDir(), "cache")
	ledger := &networkactivity.Ledger{}
	gw, err := NewGateway(GatewayOptions{
		CacheDirectory:  cacheDir,
		BearerToken:     "ag-cancel-token",
		BaseURL:         upstream.URL,
		Manifest:        testManifestWithHashes([]byte("video"), []byte("poster")),
		DownloadTimeout: 10 * time.Second,
		Recorder:        ledger,
		Getenv:          func(string) string { return "" },
	})
	if err != nil {
		t.Fatalf("NewGateway failed: %v", err)
	}
	if err := gw.Start(); err != nil {
		t.Fatalf("Start failed: %v", err)
	}

	done := make(chan int, 1)
	go func() {
		resp, reqErr := http.Get(gw.BaseURL() + "/v0/atlas-videos/media/v0.8.0/video?token=ag-cancel-token")
		if reqErr != nil {
			done <- -1
			return
		}
		_, _ = io.ReadAll(resp.Body)
		_ = resp.Body.Close()
		done <- resp.StatusCode
	}()

	select {
	case <-started:
	case <-time.After(3 * time.Second):
		t.Fatal("upstream download did not start in time")
	}

	// Enabling Air-Gapped Mode mid-download must abort the active transfer promptly.
	gw.SetAirGapped(true)

	select {
	case code := <-done:
		if code != http.StatusForbidden {
			t.Fatalf("expected 403 after mid-download Air-Gap activation, got status=%d", code)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("mid-download SetAirGapped(true) failed to cancel in-flight upstream download")
	}

	if _, cached := gw.cachedFileSize("v0.8.0", "v0.8.0/lingerx-v0.8.0-atlas.mp4"); cached {
		t.Fatal("aborted download must not leave a cached file")
	}

	// Close must also complete promptly (no hanging handlers).
	closeCtx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	if err := gw.Close(closeCtx); err != nil {
		t.Fatalf("Close failed: %v", err)
	}
}

func TestHardeningCloseCancelsInFlightDownloadAndSingleflightHandlesPanicAndCallerCancel(t *testing.T) {
	// 1) Panic inside flightGroup.Do must not crash or permanently deadlock future callers.
	var fg flightGroup
	_, panicErr := fg.Do(context.Background(), "k1", func() (string, error) {
		panic("simulated panic")
	})
	if panicErr == nil || !strings.Contains(panicErr.Error(), "singleflight panic") {
		t.Fatalf("expected recovered singleflight panic error, got %v", panicErr)
	}

	recovered := make(chan string, 1)
	go func() {
		p, _ := fg.Do(context.Background(), "k1", func() (string, error) {
			return "ok-after-panic", nil
		})
		recovered <- p
	}()
	select {
	case got := <-recovered:
		if got != "ok-after-panic" {
			t.Fatalf("unexpected value after panic recovery: %q", got)
		}
	case <-time.After(1 * time.Second):
		t.Fatal("flightGroup deadlocked permanently after panic")
	}

	// 2) Caller A canceling its HTTP request must return promptly without killing
	//    the shared singleflight download for Caller B.
	payload := bytes.Repeat([]byte("SHARED-SINGLEFLIGHT-"), 32)
	var hits atomic.Int32
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		time.Sleep(250 * time.Millisecond)
		w.Header().Set("Content-Type", "video/mp4")
		_, _ = w.Write(payload)
	}))
	defer upstream.Close()

	gw, err := NewGateway(GatewayOptions{
		CacheDirectory:  filepath.Join(t.TempDir(), "cache"),
		BearerToken:     "sf-cancel-token",
		BaseURL:         upstream.URL,
		Manifest:        testManifestWithHashes(payload, []byte("poster")),
		DownloadTimeout: 5 * time.Second,
		Recorder:        &networkactivity.Ledger{},
		Getenv:          func(string) string { return "" },
	})
	if err != nil {
		t.Fatalf("NewGateway failed: %v", err)
	}
	if err := gw.Start(); err != nil {
		t.Fatalf("Start failed: %v", err)
	}

	ctxA, cancelA := context.WithTimeout(context.Background(), 40*time.Millisecond)
	defer cancelA()
	reqA, _ := http.NewRequestWithContext(ctxA, http.MethodGet, gw.BaseURL()+"/v0/atlas-videos/media/v0.9.0/video?token=sf-cancel-token", nil)

	var wg sync.WaitGroup
	wg.Add(2)
	errA := make(chan error, 1)
	resB := make(chan []byte, 1)

	go func() {
		defer wg.Done()
		resp, reqErr := http.DefaultClient.Do(reqA)
		if reqErr == nil {
			_ = resp.Body.Close()
		}
		errA <- reqErr
	}()
	go func() {
		defer wg.Done()
		resp, reqErr := http.Get(gw.BaseURL() + "/v0/atlas-videos/media/v0.9.0/video?token=sf-cancel-token")
		if reqErr != nil {
			resB <- nil
			return
		}
		b, _ := io.ReadAll(resp.Body)
		_ = resp.Body.Close()
		resB <- b
	}()
	wg.Wait()

	if <-errA == nil {
		t.Fatal("expected canceled caller A to receive context error")
	}
	if !bytes.Equal(<-resB, payload) {
		t.Fatal("sibling caller B must still succeed when caller A cancels")
	}
	if hits.Load() != 1 {
		t.Fatalf("expected 1 upstream hit across callers A and B, got %d", hits.Load())
	}

	closeCtx, cancelClose := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancelClose()
	if err := gw.Close(closeCtx); err != nil {
		t.Fatalf("Close failed: %v", err)
	}
}

func TestHardeningPostDownloadDiskFailureStillAuditsNetworkActivity(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("symlink creation requires elevated privileges on Windows")
	}

	payload := []byte("AUDITED-BYTES-DESPITE-RENAME-FAILURE")
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "video/mp4")
		_, _ = w.Write(payload)
	}))
	defer upstream.Close()

	cacheDir := filepath.Join(t.TempDir(), "cache")
	versionDir := filepath.Join(cacheDir, "v0.8.0")
	if err := os.MkdirAll(versionDir, 0o700); err != nil {
		t.Fatalf("mkdir versionDir: %v", err)
	}
	// Place a symlink at finalPath so post-download symlink check rejects persisting.
	if err := os.Symlink(filepath.Join(t.TempDir(), "elsewhere.mp4"), filepath.Join(versionDir, "lingerx-v0.8.0-atlas.mp4")); err != nil {
		t.Fatalf("create symlink: %v", err)
	}

	ledger := &networkactivity.Ledger{}
	gw, err := NewGateway(GatewayOptions{
		CacheDirectory: cacheDir,
		BearerToken:    "audit-token",
		BaseURL:        upstream.URL,
		Manifest:       testManifestWithHashes([]byte("video"), []byte("poster")),
		Recorder:       ledger,
		Getenv:         func(string) string { return "" },
	})
	if err != nil {
		t.Fatalf("NewGateway failed: %v", err)
	}
	srv := httptest.NewServer(gw.Handler())
	defer srv.Close()

	resp, err := http.Get(srv.URL + "/v0/atlas-videos/media/v0.8.0/video?token=audit-token")
	if err != nil {
		t.Fatalf("request failed: %v", err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusBadGateway {
		t.Fatalf("expected 502 on symlink cache target, got %d", resp.StatusCode)
	}

	events := ledger.Snapshot("")
	if len(events) != 1 || events[0].Received != int64(len(payload)) || events[0].State != "failed" {
		t.Fatalf("expected real downloaded bytes to be audited even on post-download disk error, got %+v", events)
	}
}

func TestHardeningHTTPRangeRFC9110RobustnessAndNoImmutable416(t *testing.T) {
	payload := []byte("0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ")
	cacheDir := filepath.Join(t.TempDir(), "cache")
	gw, err := NewGateway(GatewayOptions{
		CacheDirectory: cacheDir,
		BearerToken:    "range-token",
		Manifest:       testManifestWithHashes(payload, []byte("poster")),
		Recorder:       &networkactivity.Ledger{},
		Getenv:         func(string) string { return "" },
	})
	if err != nil {
		t.Fatalf("NewGateway failed: %v", err)
	}
	cachePath := filepath.Join(cacheDir, "v0.9.0", "lingerx-v0.9.0-atlas.mp4")
	if err := os.MkdirAll(filepath.Dir(cachePath), 0o700); err != nil {
		t.Fatalf("mkdir: %v", err)
	}
	if err := os.WriteFile(cachePath, payload, 0o600); err != nil {
		t.Fatalf("write cache: %v", err)
	}

	srv := httptest.NewServer(gw.Handler())
	defer srv.Close()

	// 1) Invalid/unsatisfiable ranges must return 416 with Content-Range: bytes */<size>
	//    and Cache-Control: no-store (never immutable).
	invalidRanges := []string{
		"bytes=36-",
		"bytes=99999-",
		"bytes=10-5",
		"bytes=-0",
		"bytes=99999999999999999999999999999-",
		"bytes=abc-def",
		"bytes=-5-10",
	}
	for _, rng := range invalidRanges {
		req, _ := http.NewRequest(http.MethodGet, srv.URL+"/v0/atlas-videos/media/v0.9.0/video?token=range-token", nil)
		req.Header.Set("Range", rng)
		resp, reqErr := http.DefaultClient.Do(req)
		if reqErr != nil {
			t.Fatalf("range %q failed: %v", rng, reqErr)
		}
		_ = resp.Body.Close()
		if resp.StatusCode != http.StatusRequestedRangeNotSatisfiable {
			t.Fatalf("range %q: got status %d, want 416", rng, resp.StatusCode)
		}
		if gotCR := resp.Header.Get("Content-Range"); gotCR != "bytes */36" {
			t.Fatalf("range %q: got Content-Range %q, want %q", rng, gotCR, "bytes */36")
		}
		if cc := resp.Header.Get("Cache-Control"); strings.Contains(cc, "immutable") || cc != "no-store" {
			t.Fatalf("range %q: 416 response must use Cache-Control: no-store, got %q", rng, cc)
		}
	}

	// 2) Suffix range (bytes=-6) returns last 6 bytes with 206 Partial Content.
	sufReq, _ := http.NewRequest(http.MethodGet, srv.URL+"/v0/atlas-videos/media/v0.9.0/video?token=range-token", nil)
	sufReq.Header.Set("Range", "bytes=-6")
	sufResp, err := http.DefaultClient.Do(sufReq)
	if err != nil {
		t.Fatalf("suffix range failed: %v", err)
	}
	sufBody, _ := io.ReadAll(sufResp.Body)
	_ = sufResp.Body.Close()
	if sufResp.StatusCode != http.StatusPartialContent || string(sufBody) != "UVWXYZ" || sufResp.Header.Get("Content-Range") != "bytes 30-35/36" {
		t.Fatalf("unexpected suffix range: status=%d body=%q cr=%q", sufResp.StatusCode, string(sufBody), sufResp.Header.Get("Content-Range"))
	}

	// 3) Unrecognized range unit must be ignored per RFC 9110 §14.1.2 (200 OK full payload).
	unitReq, _ := http.NewRequest(http.MethodGet, srv.URL+"/v0/atlas-videos/media/v0.9.0/video?token=range-token", nil)
	unitReq.Header.Set("Range", "items=0-5")
	unitResp, err := http.DefaultClient.Do(unitReq)
	if err != nil {
		t.Fatalf("unknown unit request failed: %v", err)
	}
	unitBody, _ := io.ReadAll(unitResp.Body)
	_ = unitResp.Body.Close()
	if unitResp.StatusCode != http.StatusOK || !bytes.Equal(unitBody, payload) {
		t.Fatalf("unknown range unit must fall back to 200 OK full payload, got status=%d len=%d", unitResp.StatusCode, len(unitBody))
	}

	// 4) Multi-range header degrades cleanly to 200 OK video/mp4 (no multipart/byteranges amplification).
	multiReq, _ := http.NewRequest(http.MethodGet, srv.URL+"/v0/atlas-videos/media/v0.9.0/video?token=range-token", nil)
	multiReq.Header.Set("Range", "bytes=0-3, 4-7")
	multiResp, err := http.DefaultClient.Do(multiReq)
	if err != nil {
		t.Fatalf("multi-range request failed: %v", err)
	}
	multiBody, _ := io.ReadAll(multiResp.Body)
	_ = multiResp.Body.Close()
	if multiResp.StatusCode != http.StatusOK || !bytes.Equal(multiBody, payload) || multiResp.Header.Get("Content-Type") != "video/mp4" {
		t.Fatalf("multi-range must degrade to 200 OK video/mp4, got status=%d ct=%q len=%d", multiResp.StatusCode, multiResp.Header.Get("Content-Type"), len(multiBody))
	}

	// 5) HEAD returns 200 OK, Accept-Ranges: bytes, accurate Content-Length, and empty body.
	headReq, _ := http.NewRequest(http.MethodHead, srv.URL+"/v0/atlas-videos/media/v0.9.0/video?token=range-token", nil)
	headResp, err := http.DefaultClient.Do(headReq)
	if err != nil {
		t.Fatalf("HEAD request failed: %v", err)
	}
	headBody, _ := io.ReadAll(headResp.Body)
	_ = headResp.Body.Close()
	if headResp.StatusCode != http.StatusOK || len(headBody) != 0 || headResp.ContentLength != 36 || headResp.Header.Get("Accept-Ranges") != "bytes" {
		t.Fatalf("unexpected HEAD response: status=%d len=%d cl=%d ar=%q", headResp.StatusCode, len(headBody), headResp.ContentLength, headResp.Header.Get("Accept-Ranges"))
	}
}

func TestHardeningManifestValidationAndGatewayImmutability(t *testing.T) {
	baseValid := func() *Manifest {
		return &Manifest{
			SchemaVersion:  1,
			DefaultBaseURL: "https://pub-demo.r2.dev",
			Releases: []ReleaseAsset{
				{
					Version:         "v0.9.0",
					DurationSec:     30.5,
					VideoKey:        "v0.9.0/lingerx-v0.9.0-atlas.mp4",
					PosterKey:       "v0.9.0/poster.webp",
					SizeBytes:       1024,
					PosterSizeBytes: 512,
					Status:          StatusReady,
				},
			},
		}
	}

	cases := []struct {
		name   string
		mutate func(*Manifest)
	}{
		{"negative sizeBytes", func(m *Manifest) { m.Releases[0].SizeBytes = -1 }},
		{"negative posterSizeBytes", func(m *Manifest) { m.Releases[0].PosterSizeBytes = -5 }},
		{"negative durationSec", func(m *Manifest) { m.Releases[0].DurationSec = -0.5 }},
		{"NaN durationSec", func(m *Manifest) { m.Releases[0].DurationSec = math.NaN() }},
		{"Inf durationSec", func(m *Manifest) { m.Releases[0].DurationSec = math.Inf(1) }},
		{"invalid defaultBaseUrl metadata IP", func(m *Manifest) { m.DefaultBaseURL = "http://169.254.169.254" }},
		{"invalid defaultBaseUrl userinfo", func(m *Manifest) { m.DefaultBaseURL = "https://user:pass@pub-demo.r2.dev" }},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			m := baseValid()
			tc.mutate(m)
			if err := m.Validate(); err == nil {
				t.Fatalf("expected Manifest.Validate() to fail for %s", tc.name)
			}
		})
	}

	// Mutating caller's Manifest after NewGateway must not affect live Gateway state.
	payload := []byte("IMMUTABLE-MANIFEST-PAYLOAD")
	callerManifest := testManifestWithHashes(payload, []byte("poster"))
	gw, err := NewGateway(GatewayOptions{
		CacheDirectory: filepath.Join(t.TempDir(), "cache"),
		BearerToken:    "immut-token",
		Manifest:       callerManifest,
		Recorder:       &networkactivity.Ledger{},
		Getenv:         func(string) string { return "" },
	})
	if err != nil {
		t.Fatalf("NewGateway failed: %v", err)
	}

	// Mutate caller slice after construction.
	callerManifest.Releases[0].Status = StatusUpcoming
	callerManifest.Releases[0].SHA256 = ""
	callerManifest.Releases[0].VideoKey = "../../etc/passwd"

	entry, ok := gw.manifest.Lookup("v0.9.0")
	if !ok || entry.Status != StatusReady || entry.SHA256 != sha256Hex(payload) || entry.VideoKey != "v0.9.0/lingerx-v0.9.0-atlas.mp4" {
		t.Fatalf("gateway manifest was mutated by caller slice aliasing: ok=%v entry=%+v", ok, entry)
	}
}

func TestHardeningCloseCancelsStalledDownloadPromptly(t *testing.T) {
	started := make(chan struct{}, 1)
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "video/mp4")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte("partial-"))
		if f, ok := w.(http.Flusher); ok {
			f.Flush()
		}
		select {
		case started <- struct{}{}:
		default:
		}
		<-r.Context().Done()
	}))
	defer upstream.Close()

	gw, err := NewGateway(GatewayOptions{
		CacheDirectory:  filepath.Join(t.TempDir(), "cache"),
		BearerToken:     "close-token",
		BaseURL:         upstream.URL,
		Manifest:        testManifestWithHashes([]byte("video"), []byte("poster")),
		DownloadTimeout: 10 * time.Second,
		Recorder:        &networkactivity.Ledger{},
		Getenv:          func(string) string { return "" },
	})
	if err != nil {
		t.Fatalf("NewGateway failed: %v", err)
	}
	if err := gw.Start(); err != nil {
		t.Fatalf("Start failed: %v", err)
	}

	reqDone := make(chan struct{})
	go func() {
		defer close(reqDone)
		resp, reqErr := http.Get(gw.BaseURL() + "/v0/atlas-videos/media/v0.8.0/video?token=close-token")
		if reqErr == nil {
			_, _ = io.ReadAll(resp.Body)
			_ = resp.Body.Close()
		}
	}()

	select {
	case <-started:
	case <-time.After(3 * time.Second):
		t.Fatal("upstream download did not start in time")
	}

	closeStart := time.Now()
	closeCtx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	if err := gw.Close(closeCtx); err != nil {
		t.Fatalf("Close failed to cancel in-flight download cleanly: %v", err)
	}
	if elapsed := time.Since(closeStart); elapsed > 1500*time.Millisecond {
		t.Fatalf("Close took too long (%v); expected prompt download cancellation", elapsed)
	}
	select {
	case <-reqDone:
	case <-time.After(2 * time.Second):
		t.Fatal("in-flight HTTP request did not unblock after Close")
	}
}

func TestHardeningCacheDeleteSweepsOrphanedTempFiles(t *testing.T) {
	cacheDir := filepath.Join(t.TempDir(), "cache")
	tmpDir := filepath.Join(cacheDir, tempSubdirName)
	if err := os.MkdirAll(tmpDir, 0o700); err != nil {
		t.Fatalf("mkdir tmpDir: %v", err)
	}
	orphan := filepath.Join(tmpDir, "v0.9.0-orphaned.tmp")
	if err := os.WriteFile(orphan, []byte("leftover-crash-bytes"), 0o600); err != nil {
		t.Fatalf("write orphan tmp: %v", err)
	}

	gw, err := NewGateway(GatewayOptions{
		CacheDirectory: cacheDir,
		BearerToken:    "sweep-token",
		Manifest:       testManifestWithHashes([]byte("video"), []byte("poster")),
		Recorder:       &networkactivity.Ledger{},
		Getenv:         func(string) string { return "" },
	})
	if err != nil {
		t.Fatalf("NewGateway failed: %v", err)
	}
	srv := httptest.NewServer(gw.Handler())
	defer srv.Close()

	delReq, _ := http.NewRequest(http.MethodDelete, srv.URL+"/v0/atlas-videos/cache", nil)
	delReq.Header.Set("Authorization", "Bearer sweep-token")
	resp, err := http.DefaultClient.Do(delReq)
	if err != nil {
		t.Fatalf("delete cache failed: %v", err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 OK on cache delete, got %d", resp.StatusCode)
	}
	if _, statErr := os.Lstat(orphan); !os.IsNotExist(statErr) {
		t.Fatalf("expected orphaned temp file to be swept on full cache delete, statErr=%v", statErr)
	}
}
