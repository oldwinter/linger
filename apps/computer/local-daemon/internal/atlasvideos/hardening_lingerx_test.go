package atlasvideos

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"math"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/secguard-go/airgap"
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
	_, panicErr := fg.Do(context.Background(), "k1", func(context.Context) (string, error) {
		panic("simulated panic")
	})
	if panicErr == nil || !strings.Contains(panicErr.Error(), "singleflight panic") {
		t.Fatalf("expected recovered singleflight panic error, got %v", panicErr)
	}

	recovered := make(chan string, 1)
	go func() {
		p, _ := fg.Do(context.Background(), "k1", func(context.Context) (string, error) {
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

type stubRoundTripper struct {
	calls atomic.Int32
	fn    func(*http.Request) (*http.Response, error)
}

func (s *stubRoundTripper) RoundTrip(req *http.Request) (*http.Response, error) {
	s.calls.Add(1)
	if s.fn != nil {
		return s.fn(req)
	}
	return &http.Response{
		StatusCode: http.StatusOK,
		Header:     http.Header{"Content-Type": []string{"video/mp4"}},
		Body:       io.NopCloser(strings.NewReader("stub-video-bytes")),
		Request:    req,
	}, nil
}

func TestHardeningSingleflightAllWaitersCancelAbortsUpstream(t *testing.T) {
	started := make(chan struct{}, 2)
	aborted := make(chan struct{}, 2)
	var hits atomic.Int32
	var allowComplete atomic.Bool

	payload := bytes.Repeat([]byte("FRESH-AFTER-CANCEL-"), 16)
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		w.Header().Set("Content-Type", "video/mp4")
		w.WriteHeader(http.StatusOK)
		if allowComplete.Load() {
			_, _ = w.Write(payload)
			return
		}
		_, _ = w.Write([]byte("partial-stream-"))
		if f, ok := w.(http.Flusher); ok {
			f.Flush()
		}
		select {
		case started <- struct{}{}:
		default:
		}
		<-r.Context().Done()
		select {
		case aborted <- struct{}{}:
		default:
		}
	}))
	defer upstream.Close()

	cacheDir := filepath.Join(t.TempDir(), "cache")
	gw, err := NewGateway(GatewayOptions{
		CacheDirectory:  cacheDir,
		BearerToken:     "all-cancel-token",
		BaseURL:         upstream.URL,
		Manifest:        testManifestWithHashes(payload, []byte("poster")),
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
	defer func() {
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		_ = gw.Close(ctx)
	}()

	ctx1, cancel1 := context.WithCancel(context.Background())
	ctx2, cancel2 := context.WithCancel(context.Background())
	defer cancel1()
	defer cancel2()

	var wg sync.WaitGroup
	wg.Add(2)
	for _, c := range []context.Context{ctx1, ctx2} {
		go func(reqCtx context.Context) {
			defer wg.Done()
			req, _ := http.NewRequestWithContext(reqCtx, http.MethodGet, gw.BaseURL()+"/v0/atlas-videos/media/v0.9.0/video?token=all-cancel-token", nil)
			resp, reqErr := http.DefaultClient.Do(req)
			if reqErr == nil {
				_, _ = io.ReadAll(resp.Body)
				_ = resp.Body.Close()
			}
		}(c)
	}

	select {
	case <-started:
	case <-time.After(3 * time.Second):
		t.Fatal("upstream did not start streaming")
	}

	// Give second waiter a moment to join the same singleflight call.
	time.Sleep(30 * time.Millisecond)

	// Canceling only waiter 1 must NOT abort the upstream download.
	cancel1()
	select {
	case <-aborted:
		t.Fatal("upstream aborted prematurely while waiter 2 was still active")
	case <-time.After(80 * time.Millisecond):
	}

	// Canceling the last remaining waiter (waiter 2) MUST abort upstream within 200ms.
	cancelAt := time.Now()
	cancel2()
	select {
	case <-aborted:
		if elapsed := time.Since(cancelAt); elapsed > 200*time.Millisecond {
			t.Fatalf("upstream abort took %v, want <200ms", elapsed)
		}
	case <-time.After(500 * time.Millisecond):
		t.Fatal("upstream download did not abort when all singleflight waiters canceled")
	}
	wg.Wait()

	if _, cached := gw.cachedFileSize("v0.9.0", "v0.9.0/lingerx-v0.9.0-atlas.mp4"); cached {
		t.Fatal("canceled download must not persist partial cache")
	}

	// Subsequent fresh non-canceled caller must succeed cleanly.
	allowComplete.Store(true)
	resp, err := http.Get(gw.BaseURL() + "/v0/atlas-videos/media/v0.9.0/video?token=all-cancel-token")
	if err != nil {
		t.Fatalf("fresh caller after cancel failed: %v", err)
	}
	body, _ := io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusOK || !bytes.Equal(body, payload) {
		t.Fatalf("fresh caller expected 200 valid payload, got status=%d len=%d", resp.StatusCode, len(body))
	}
	if hits.Load() != 2 {
		t.Fatalf("expected 2 total upstream hits (1 aborted + 1 fresh), got %d", hits.Load())
	}
}

func TestHardeningWriteCacheRootRejectsSymlinkVersionDirTmpAndTarget(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("symlink creation requires elevated privileges on Windows")
	}

	payload := []byte("NO-ESCAPE-WRITE-PAYLOAD")
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "video/mp4")
		_, _ = w.Write(payload)
	}))
	defer upstream.Close()

	t.Run("symlinked_version_dir", func(t *testing.T) {
		outsideDir := t.TempDir()
		cacheDir := filepath.Join(t.TempDir(), "cache")
		if err := os.MkdirAll(cacheDir, 0o700); err != nil {
			t.Fatalf("mkdir cacheDir: %v", err)
		}
		if err := os.Symlink(outsideDir, filepath.Join(cacheDir, "v0.8.0")); err != nil {
			t.Fatalf("symlink versionDir: %v", err)
		}

		gw, err := NewGateway(GatewayOptions{
			CacheDirectory: cacheDir,
			BearerToken:    "write-sym-token",
			BaseURL:        upstream.URL,
			Manifest:       testManifestWithHashes([]byte("v"), []byte("p")),
			Recorder:       &networkactivity.Ledger{},
			Getenv:         func(string) string { return "" },
		})
		if err != nil {
			t.Fatalf("NewGateway failed: %v", err)
		}
		srv := httptest.NewServer(gw.Handler())
		defer srv.Close()

		resp, err := http.Get(srv.URL + "/v0/atlas-videos/media/v0.8.0/video?token=write-sym-token")
		if err != nil {
			t.Fatalf("request failed: %v", err)
		}
		_ = resp.Body.Close()
		if resp.StatusCode != http.StatusBadGateway {
			t.Fatalf("expected 502 on symlinked version dir, got %d", resp.StatusCode)
		}
		entries, err := os.ReadDir(outsideDir)
		if err != nil || len(entries) != 0 {
			t.Fatalf("write escaped symlinked version dir into outsideDir: entries=%v err=%v", entries, err)
		}
	})

	t.Run("symlinked_tmp_dir", func(t *testing.T) {
		outsideDir := t.TempDir()
		cacheDir := filepath.Join(t.TempDir(), "cache")
		if err := os.MkdirAll(cacheDir, 0o700); err != nil {
			t.Fatalf("mkdir cacheDir: %v", err)
		}
		if err := os.Symlink(outsideDir, filepath.Join(cacheDir, tempSubdirName)); err != nil {
			t.Fatalf("symlink tmpDir: %v", err)
		}

		gw, err := NewGateway(GatewayOptions{
			CacheDirectory: cacheDir,
			BearerToken:    "write-tmp-token",
			BaseURL:        upstream.URL,
			Manifest:       testManifestWithHashes([]byte("v"), []byte("p")),
			Recorder:       &networkactivity.Ledger{},
			Getenv:         func(string) string { return "" },
		})
		if err != nil {
			t.Fatalf("NewGateway failed: %v", err)
		}
		srv := httptest.NewServer(gw.Handler())
		defer srv.Close()

		resp, err := http.Get(srv.URL + "/v0/atlas-videos/media/v0.8.0/video?token=write-tmp-token")
		if err != nil {
			t.Fatalf("request failed: %v", err)
		}
		_ = resp.Body.Close()
		if resp.StatusCode != http.StatusBadGateway {
			t.Fatalf("expected 502 on symlinked .tmp dir, got %d", resp.StatusCode)
		}
		entries, err := os.ReadDir(outsideDir)
		if err != nil || len(entries) != 0 {
			t.Fatalf("write escaped symlinked .tmp dir into outsideDir: entries=%v err=%v", entries, err)
		}
	})

	t.Run("symlinked_target_file", func(t *testing.T) {
		outsideFile := filepath.Join(t.TempDir(), "outside-target.mp4")
		cacheDir := filepath.Join(t.TempDir(), "cache")
		versionDir := filepath.Join(cacheDir, "v0.8.0")
		if err := os.MkdirAll(versionDir, 0o700); err != nil {
			t.Fatalf("mkdir versionDir: %v", err)
		}
		if err := os.Symlink(outsideFile, filepath.Join(versionDir, "lingerx-v0.8.0-atlas.mp4")); err != nil {
			t.Fatalf("symlink target: %v", err)
		}

		gw, err := NewGateway(GatewayOptions{
			CacheDirectory: cacheDir,
			BearerToken:    "write-target-token",
			BaseURL:        upstream.URL,
			Manifest:       testManifestWithHashes([]byte("v"), []byte("p")),
			Recorder:       &networkactivity.Ledger{},
			Getenv:         func(string) string { return "" },
		})
		if err != nil {
			t.Fatalf("NewGateway failed: %v", err)
		}
		srv := httptest.NewServer(gw.Handler())
		defer srv.Close()

		resp, err := http.Get(srv.URL + "/v0/atlas-videos/media/v0.8.0/video?token=write-target-token")
		if err != nil {
			t.Fatalf("request failed: %v", err)
		}
		_ = resp.Body.Close()
		if resp.StatusCode != http.StatusBadGateway {
			t.Fatalf("expected 502 on symlinked cache target, got %d", resp.StatusCode)
		}
		if _, statErr := os.Stat(outsideFile); !os.IsNotExist(statErr) {
			t.Fatalf("write escaped symlinked target file: statErr=%v", statErr)
		}
	})
}

func TestHardeningInjectedHTTPClientEnforcesAirGapOriginAndSafeTransportWithoutMutation(t *testing.T) {
	// 1) Guarded RoundTripper (via package-internal test seam): transport layer
	//    must enforce Air-Gap and same-origin with zero invocations on violation.
	rt := &stubRoundTripper{}
	gw, err := NewGateway(GatewayOptions{
		CacheDirectory:   filepath.Join(t.TempDir(), "cache"),
		BearerToken:      "rt-guard-token",
		BaseURL:          "https://pub-demo.r2.dev",
		Manifest:         testManifestWithHashes([]byte("v"), []byte("p")),
		Recorder:         &networkactivity.Ledger{},
		Getenv:           func(string) string { return "" },
		testRoundTripper: rt,
	})
	if err != nil {
		t.Fatalf("NewGateway failed: %v", err)
	}

	// Off-origin request directly through gw.httpClient must fail at transport layer before calling rt.
	offReq, _ := http.NewRequest(http.MethodGet, "https://attacker.example.com/v0.8.0/lingerx-v0.8.0-atlas.mp4", nil)
	if _, doErr := gw.httpClient.Do(offReq); !errors.Is(doErr, errAtlasSSRFBlocked) {
		t.Fatalf("expected errAtlasSSRFBlocked from transport guard, got %v", doErr)
	}
	if rt.calls.Load() != 0 {
		t.Fatalf("custom RoundTripper was invoked %d times for off-origin URL, want 0", rt.calls.Load())
	}

	// Air-Gapped Mode active must block at transport layer before calling rt.
	gw.SetAirGapped(true)
	sameReq, _ := http.NewRequest(http.MethodGet, "https://pub-demo.r2.dev/v0.8.0/lingerx-v0.8.0-atlas.mp4", nil)
	if _, doErr := gw.httpClient.Do(sameReq); doErr == nil {
		t.Fatal("expected Air-Gap error from transport guard, got nil")
	}
	if rt.calls.Load() != 0 {
		t.Fatalf("custom RoundTripper was invoked %d times under Air-Gap, want 0", rt.calls.Load())
	}

	// 2) Standard *http.Transport with nil DialContext/DialTLSContext must be cloned
	//    (caller's *http.Client and *http.Transport unmutated) and fitted with safe socket dial guard.
	origTransport := &http.Transport{
		Proxy: http.ProxyFromEnvironment,
	}
	origStdClient := &http.Client{
		Transport: origTransport,
		Timeout:   5 * time.Second,
	}
	gwStd, err := NewGateway(GatewayOptions{
		CacheDirectory: filepath.Join(t.TempDir(), "cache"),
		BearerToken:    "std-tr-token",
		BaseURL:        "https://pub-demo.r2.dev",
		Manifest:       testManifestWithHashes([]byte("v"), []byte("p")),
		HTTPClient:     origStdClient,
		Recorder:       &networkactivity.Ledger{},
		Getenv:         func(string) string { return "" },
	})
	if err != nil {
		t.Fatalf("NewGateway std transport failed: %v", err)
	}
	if origStdClient.Transport != origTransport || origStdClient.CheckRedirect != nil {
		t.Fatal("NewGateway mutated caller-provided *http.Client")
	}
	if origTransport.DialContext != nil || origTransport.Proxy == nil {
		t.Fatal("NewGateway mutated caller-provided *http.Transport")
	}
	guarded, ok := gwStd.httpClient.Transport.(*guardedRoundTripper)
	if !ok {
		t.Fatalf("expected wrapped *guardedRoundTripper, got %T", gwStd.httpClient.Transport)
	}
	clonedTr, ok := guarded.base.(*http.Transport)
	if !ok || clonedTr == origTransport {
		t.Fatalf("expected cloned *http.Transport, got %T (same=%v)", guarded.base, clonedTr == origTransport)
	}
	if clonedTr.DialContext == nil {
		t.Fatal("expected safe DialContext installed on cloned *http.Transport")
	}
	for _, blockedAddr := range []string{"127.0.0.1:443", "10.0.0.1:443", "169.254.169.254:443", "[::ffff:127.0.0.1]:443"} {
		if _, dialErr := clonedTr.DialContext(context.Background(), "tcp", blockedAddr); !errors.Is(dialErr, errAtlasSSRFBlocked) {
			t.Fatalf("cloned transport DialContext(%q) got %v, want errAtlasSSRFBlocked", blockedAddr, dialErr)
		}
	}
}

func TestHardeningRedirectDistinguishesSSRFAndRedirectLimitExceeded(t *testing.T) {
	// 1) Same-origin redirect loop exceeding maxUpstreamRedirects -> 502 + redirect_limit_exceeded.
	var loopSrv *httptest.Server
	loopSrv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, loopSrv.URL+"/v0.8.0/lingerx-v0.8.0-atlas.mp4?hop=next", http.StatusFound)
	}))
	defer loopSrv.Close()

	ledger := &networkactivity.Ledger{}
	gw, err := NewGateway(GatewayOptions{
		CacheDirectory: filepath.Join(t.TempDir(), "cache"),
		BearerToken:    "loop-token",
		BaseURL:        loopSrv.URL,
		Manifest:       testManifestWithHashes([]byte("v"), []byte("p")),
		Recorder:       ledger,
		Getenv:         func(string) string { return "" },
	})
	if err != nil {
		t.Fatalf("NewGateway failed: %v", err)
	}
	srv := httptest.NewServer(gw.Handler())
	defer srv.Close()

	resp, err := http.Get(srv.URL + "/v0/atlas-videos/media/v0.8.0/video?token=loop-token")
	if err != nil {
		t.Fatalf("loop request failed: %v", err)
	}
	var body map[string]any
	_ = json.NewDecoder(resp.Body).Decode(&body)
	_ = resp.Body.Close()

	if resp.StatusCode != http.StatusBadGateway || body["code"] != CodeRedirectLimitExceeded {
		t.Fatalf("expected 502 %s on same-origin redirect loop, got status=%d body=%+v", CodeRedirectLimitExceeded, resp.StatusCode, body)
	}
	if _, cached := gw.cachedFileSize("v0.8.0", "v0.8.0/lingerx-v0.8.0-atlas.mp4"); cached {
		t.Fatal("redirect loop must not persist cache")
	}
	events := ledger.Snapshot("")
	if len(events) == 0 || events[len(events)-1].State != "blocked" || events[len(events)-1].Reason != "redirect_limit_exceeded" {
		t.Fatalf("expected redirect_limit_exceeded network activity event, got %+v", events)
	}

	// 2) Cross-origin redirect on final hop must still classify as 403 ssrf_blocked, not redirect limit.
	otherSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte("other"))
	}))
	defer otherSrv.Close()

	var hopCount atomic.Int32
	var chainSrv *httptest.Server
	chainSrv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		n := hopCount.Add(1)
		if n < maxUpstreamRedirects {
			http.Redirect(w, r, chainSrv.URL+"/v0.8.0/lingerx-v0.8.0-atlas.mp4?hop=same", http.StatusFound)
			return
		}
		http.Redirect(w, r, otherSrv.URL+"/v0.8.0/lingerx-v0.8.0-atlas.mp4", http.StatusFound)
	}))
	defer chainSrv.Close()

	chainLedger := &networkactivity.Ledger{}
	chainGw, err := NewGateway(GatewayOptions{
		CacheDirectory: filepath.Join(t.TempDir(), "cache"),
		BearerToken:    "chain-token",
		BaseURL:        chainSrv.URL,
		Manifest:       testManifestWithHashes([]byte("v"), []byte("p")),
		Recorder:       chainLedger,
		Getenv:         func(string) string { return "" },
	})
	if err != nil {
		t.Fatalf("NewGateway chain failed: %v", err)
	}
	chainHTTP := httptest.NewServer(chainGw.Handler())
	defer chainHTTP.Close()

	cResp, err := http.Get(chainHTTP.URL + "/v0/atlas-videos/media/v0.8.0/video?token=chain-token")
	if err != nil {
		t.Fatalf("chain request failed: %v", err)
	}
	var cBody map[string]any
	_ = json.NewDecoder(cResp.Body).Decode(&cBody)
	_ = cResp.Body.Close()

	if cResp.StatusCode != http.StatusForbidden || cBody["code"] != CodeSSRFBlocked {
		t.Fatalf("expected 403 %s on final-hop cross-origin redirect, got status=%d body=%+v", CodeSSRFBlocked, cResp.StatusCode, cBody)
	}
	chainEvents := chainLedger.Snapshot("")
	if len(chainEvents) == 0 || chainEvents[len(chainEvents)-1].Reason != "ssrf_blocked" {
		t.Fatalf("expected ssrf_blocked event on final-hop cross-origin redirect, got %+v", chainEvents)
	}
}

func TestHardeningRangeWhitespaceAndGuaranteedContentRangeOn416(t *testing.T) {
	payload := []byte("0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ")
	cacheDir := filepath.Join(t.TempDir(), "cache")
	gw, err := NewGateway(GatewayOptions{
		CacheDirectory: cacheDir,
		BearerToken:    "ws-range-token",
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

	// 1) Non-"bytes=" prefix (including whitespace before '=') and multi-range degrade to 200 OK full payload.
	degradeCases := []string{
		"bytes = 0-5",
		"bytes =0-5",
		"items=0-5",
		"bytes=0-3, 4-7",
	}
	for _, rng := range degradeCases {
		req, _ := http.NewRequest(http.MethodGet, srv.URL+"/v0/atlas-videos/media/v0.9.0/video?token=ws-range-token", nil)
		req.Header.Set("Range", rng)
		resp, reqErr := http.DefaultClient.Do(req)
		if reqErr != nil {
			t.Fatalf("range %q failed: %v", rng, reqErr)
		}
		body, _ := io.ReadAll(resp.Body)
		_ = resp.Body.Close()
		if resp.StatusCode != http.StatusOK || !bytes.Equal(body, payload) {
			t.Fatalf("range %q: got status=%d len=%d content-range=%q, want 200 full payload", rng, resp.StatusCode, len(body), resp.Header.Get("Content-Range"))
		}
	}

	// 2) "bytes= 0-5" (OWS after '=' before valid single spec) serves 206 Partial Content.
	owsReq, _ := http.NewRequest(http.MethodGet, srv.URL+"/v0/atlas-videos/media/v0.9.0/video?token=ws-range-token", nil)
	owsReq.Header.Set("Range", "bytes= 0-5")
	owsResp, err := http.DefaultClient.Do(owsReq)
	if err != nil {
		t.Fatalf("range 'bytes= 0-5' failed: %v", err)
	}
	owsBody, _ := io.ReadAll(owsResp.Body)
	_ = owsResp.Body.Close()
	if owsResp.StatusCode != http.StatusPartialContent || string(owsBody) != "012345" || owsResp.Header.Get("Content-Range") != "bytes 0-5/36" {
		t.Fatalf("range 'bytes= 0-5': got status=%d body=%q cr=%q", owsResp.StatusCode, string(owsBody), owsResp.Header.Get("Content-Range"))
	}

	// 3) Invalid / unsatisfiable "bytes=" ranges (including spaces around '-') MUST return
	//    416 with Content-Range: bytes */36 and Cache-Control: no-store.
	invalidBytesRanges := []string{
		"bytes=0 - 5",
		"bytes=36-",
		"bytes=10-5",
		"bytes=-0",
	}
	for _, rng := range invalidBytesRanges {
		req, _ := http.NewRequest(http.MethodGet, srv.URL+"/v0/atlas-videos/media/v0.9.0/video?token=ws-range-token", nil)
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
			t.Fatalf("range %q: missing or wrong Content-Range %q, want %q", rng, gotCR, "bytes */36")
		}
		if cc := resp.Header.Get("Cache-Control"); cc != "no-store" {
			t.Fatalf("range %q: got Cache-Control %q, want no-store", rng, cc)
		}
	}
}

type panicAfterChunkReader struct {
	sent bool
}

func (p *panicAfterChunkReader) Read(buf []byte) (int, error) {
	if !p.sent {
		p.sent = true
		n := copy(buf, "partial-before-panic-")
		return n, nil
	}
	panic("simulated panic in response body Read")
}

func (p *panicAfterChunkReader) Close() error { return nil }

func TestHardeningConcurrentCacheDeletePreservesActiveTempAndSweepsOrphans(t *testing.T) {
	payload := bytes.Repeat([]byte("ACTIVE-TMP-SURVIVES-SWEEP-"), 64)
	started := make(chan struct{}, 1)
	release := make(chan struct{})

	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "video/mp4")
		w.WriteHeader(http.StatusOK)
		half := len(payload) / 2
		_, _ = w.Write(payload[:half])
		if f, ok := w.(http.Flusher); ok {
			f.Flush()
		}
		select {
		case started <- struct{}{}:
		default:
		}
		<-release
		_, _ = w.Write(payload[half:])
	}))
	defer upstream.Close()

	cacheDir := filepath.Join(t.TempDir(), "cache")
	tmpDir := filepath.Join(cacheDir, tempSubdirName)
	if err := os.MkdirAll(tmpDir, 0o700); err != nil {
		t.Fatalf("mkdir tmpDir: %v", err)
	}
	orphan := filepath.Join(tmpDir, "v0.9.0-stale-orphan.tmp")
	if err := os.WriteFile(orphan, []byte("stale-orphan-bytes"), 0o600); err != nil {
		t.Fatalf("write orphan: %v", err)
	}

	gw, err := NewGateway(GatewayOptions{
		CacheDirectory: cacheDir,
		BearerToken:    "concurrent-del-token",
		BaseURL:        upstream.URL,
		Manifest:       testManifestWithHashes(payload, []byte("poster")),
		Recorder:       &networkactivity.Ledger{},
		Getenv:         func(string) string { return "" },
	})
	if err != nil {
		t.Fatalf("NewGateway failed: %v", err)
	}
	srv := httptest.NewServer(gw.Handler())
	defer srv.Close()

	dlRes := make(chan error, 1)
	go func() {
		resp, reqErr := http.Get(srv.URL + "/v0/atlas-videos/media/v0.9.0/video?token=concurrent-del-token")
		if reqErr != nil {
			dlRes <- reqErr
			return
		}
		got, readErr := io.ReadAll(resp.Body)
		_ = resp.Body.Close()
		if readErr != nil || resp.StatusCode != http.StatusOK || !bytes.Equal(got, payload) {
			dlRes <- errors.New("download failed or payload mismatch during concurrent cache delete")
			return
		}
		dlRes <- nil
	}()

	select {
	case <-started:
	case <-time.After(3 * time.Second):
		t.Fatal("download did not start in time")
	}

	// Hammer full cache DELETE concurrently while the download holds an active .tmp file.
	var delWG sync.WaitGroup
	for i := 0; i < 6; i++ {
		delWG.Add(1)
		go func() {
			defer delWG.Done()
			req, _ := http.NewRequest(http.MethodDelete, srv.URL+"/v0/atlas-videos/cache", nil)
			req.Header.Set("Authorization", "Bearer concurrent-del-token")
			resp, delErr := http.DefaultClient.Do(req)
			if delErr == nil {
				_, _ = io.ReadAll(resp.Body)
				_ = resp.Body.Close()
			}
		}()
	}
	delWG.Wait()

	// Stale orphan must be swept while active download temp file survived.
	if _, statErr := os.Lstat(orphan); !os.IsNotExist(statErr) {
		t.Fatalf("expected stale orphan to be removed by concurrent DELETE, statErr=%v", statErr)
	}

	close(release)
	if err := <-dlRes; err != nil {
		t.Fatalf("active download must survive concurrent full cache DELETE: %v", err)
	}

	gw.mu.Lock()
	remainingActive := len(gw.activeTmpPaths)
	gw.mu.Unlock()
	if remainingActive != 0 {
		t.Fatalf("expected 0 active temp paths after download completion, got %d", remainingActive)
	}
	entries, err := os.ReadDir(tmpDir)
	if err != nil || len(entries) != 0 {
		t.Fatalf("expected 0 leftover temp files in .tmp, entries=%v err=%v", entries, err)
	}
}

func TestHardeningBodyReadPanicCleansUpTempFileAndActiveSet(t *testing.T) {
	var shouldPanic atomic.Bool
	shouldPanic.Store(true)
	validPayload := []byte("RECOVERED-AFTER-BODY-PANIC-VIDEO")

	rt := &stubRoundTripper{
		fn: func(req *http.Request) (*http.Response, error) {
			if shouldPanic.Load() {
				return &http.Response{
					StatusCode:    http.StatusOK,
					ContentLength: -1,
					Header:        http.Header{"Content-Type": []string{"video/mp4"}},
					Body:          &panicAfterChunkReader{},
					Request:       req,
				}, nil
			}
			return &http.Response{
				StatusCode:    http.StatusOK,
				ContentLength: int64(len(validPayload)),
				Header:        http.Header{"Content-Type": []string{"video/mp4"}},
				Body:          io.NopCloser(bytes.NewReader(validPayload)),
				Request:       req,
			}, nil
		},
	}

	cacheDir := filepath.Join(t.TempDir(), "cache")
	gw, err := NewGateway(GatewayOptions{
		CacheDirectory:   cacheDir,
		BearerToken:      "panic-clean-token",
		BaseURL:          "https://pub-demo.r2.dev",
		Manifest:         testManifestWithHashes(validPayload, []byte("poster")),
		Recorder:         &networkactivity.Ledger{},
		Getenv:           func(string) string { return "" },
		testRoundTripper: rt,
	})
	if err != nil {
		t.Fatalf("NewGateway failed: %v", err)
	}
	srv := httptest.NewServer(gw.Handler())
	defer srv.Close()

	// 1) First request panics mid-io.Copy: flightGroup recovers cleanly (502),
	//    and zero .tmp files or active entries leak.
	resp, err := http.Get(srv.URL + "/v0/atlas-videos/media/v0.9.0/video?token=panic-clean-token")
	if err != nil {
		t.Fatalf("request failed: %v", err)
	}
	_, _ = io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusBadGateway {
		t.Fatalf("expected 502 after recovered Body.Read panic, got %d", resp.StatusCode)
	}

	tmpDir := filepath.Join(cacheDir, tempSubdirName)
	entries, readErr := os.ReadDir(tmpDir)
	if readErr != nil && !os.IsNotExist(readErr) {
		t.Fatalf("read .tmp dir failed: %v", readErr)
	}
	if len(entries) != 0 {
		t.Fatalf("panic in io.Copy leaked %d temp file(s): %v", len(entries), entries)
	}
	gw.mu.Lock()
	remainingActive := len(gw.activeTmpPaths)
	gw.mu.Unlock()
	if remainingActive != 0 {
		t.Fatalf("panic in io.Copy leaked %d activeTmpPaths entries", remainingActive)
	}

	// 2) Subsequent normal request succeeds cleanly with full payload.
	shouldPanic.Store(false)
	okResp, err := http.Get(srv.URL + "/v0/atlas-videos/media/v0.9.0/video?token=panic-clean-token")
	if err != nil {
		t.Fatalf("follow-up request failed: %v", err)
	}
	got, _ := io.ReadAll(okResp.Body)
	_ = okResp.Body.Close()
	if okResp.StatusCode != http.StatusOK || !bytes.Equal(got, validPayload) {
		t.Fatalf("expected 200 valid payload after panic recovery, got status=%d len=%d", okResp.StatusCode, len(got))
	}
}

type wrappedRoundTripper struct {
	base http.RoundTripper
}

func (w *wrappedRoundTripper) RoundTrip(req *http.Request) (*http.Response, error) {
	return w.base.RoundTrip(req)
}

func TestHardening2610RejectsCustomRoundTripperFailClosed(t *testing.T) {
	var typedNilTransport *http.Transport

	cases := []struct {
		name      string
		transport http.RoundTripper
	}{
		{
			name:      "wrapped default transport",
			transport: &wrappedRoundTripper{base: http.DefaultTransport.(*http.Transport).Clone()},
		},
		{
			name:      "arbitrary custom round tripper",
			transport: &stubRoundTripper{},
		},
		{
			name:      "typed nil *http.Transport",
			transport: typedNilTransport,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			origClient := &http.Client{
				Transport: tc.transport,
				Timeout:   5 * time.Second,
			}
			gw, err := NewGateway(GatewayOptions{
				CacheDirectory: filepath.Join(t.TempDir(), "cache"),
				BearerToken:    "reject-rt-token",
				BaseURL:        "https://videos.example.com",
				Manifest:       testManifestWithHashes([]byte("video"), []byte("poster")),
				HTTPClient:     origClient,
				Recorder:       &networkactivity.Ledger{},
				Getenv:         func(string) string { return "" },
			})
			if err == nil || gw != nil {
				t.Fatalf("expected NewGateway to fail closed for %s, got gw=%v err=%v", tc.name, gw, err)
			}
			if origClient.Transport != tc.transport || origClient.CheckRedirect != nil {
				t.Fatal("NewGateway mutated caller-provided *http.Client on rejection")
			}
		})
	}
}

func TestHardening2610ClonedDefaultTransportClearsProxyAndEnforcesDialGuard(t *testing.T) {
	var proxyHits atomic.Int32
	var proxyFuncCalls atomic.Int32
	proxySrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		proxyHits.Add(1)
		http.Error(w, "proxy reached", http.StatusTeapot)
	}))
	defer proxySrv.Close()

	proxyURL, err := url.Parse(proxySrv.URL)
	if err != nil {
		t.Fatalf("parse proxySrv.URL: %v", err)
	}
	proxyFunc := func(*http.Request) (*url.URL, error) {
		proxyFuncCalls.Add(1)
		return proxyURL, nil
	}

	// 1) Injected cloned http.DefaultTransport (with deterministic custom Proxy
	//    returning proxySrv.URL) must clear Proxy and enforce SSRF/Airgap dial guard
	//    without mutating caller transport or issuing real DNS lookups.
	clonedDefault := http.DefaultTransport.(*http.Transport).Clone()
	clonedDefault.Proxy = proxyFunc
	origClient := &http.Client{
		Transport: clonedDefault,
		Timeout:   2 * time.Second,
	}
	gw, err := NewGateway(GatewayOptions{
		CacheDirectory: filepath.Join(t.TempDir(), "cache"),
		BearerToken:    "proxy-bypass-token",
		BaseURL:        "https://videos.example.com",
		Manifest:       testManifestWithHashes([]byte("video"), []byte("poster")),
		HTTPClient:     origClient,
		Recorder:       &networkactivity.Ledger{},
		Getenv:         func(string) string { return "" },
	})
	if err != nil {
		t.Fatalf("NewGateway failed: %v", err)
	}
	if clonedDefault.Proxy == nil || clonedDefault.DialContext == nil {
		t.Fatal("NewGateway mutated caller-provided cloned *http.Transport")
	}

	guarded, ok := gw.httpClient.Transport.(*guardedRoundTripper)
	if !ok {
		t.Fatalf("expected *guardedRoundTripper, got %T", gw.httpClient.Transport)
	}
	trCopy, ok := guarded.base.(*http.Transport)
	if !ok || trCopy == clonedDefault {
		t.Fatalf("expected cloned *http.Transport, got %T (same=%v)", guarded.base, trCopy == clonedDefault)
	}
	if trCopy.Proxy != nil {
		t.Fatal("expected trCopy.Proxy to be nil on injected *http.Transport")
	}
	if trCopy.Dial != nil || trCopy.DialTLS != nil || trCopy.DialTLSContext != nil {
		t.Fatal("expected legacy/TLS dial hooks to be cleared on injected *http.Transport")
	}

	// Also verify an unmodified http.DefaultTransport clone (with ProxyFromEnvironment) clears Proxy.
	gwDefaultProxy, err := NewGateway(GatewayOptions{
		CacheDirectory: filepath.Join(t.TempDir(), "cache-default-proxy"),
		BearerToken:    "default-proxy-token",
		BaseURL:        "https://videos.example.com",
		Manifest:       testManifestWithHashes([]byte("video"), []byte("poster")),
		HTTPClient:     &http.Client{Transport: http.DefaultTransport.(*http.Transport).Clone(), Timeout: 2 * time.Second},
		Recorder:       &networkactivity.Ledger{},
		Getenv:         func(string) string { return "" },
	})
	if err != nil {
		t.Fatalf("NewGateway default proxy clone failed: %v", err)
	}
	defaultCopy := gwDefaultProxy.httpClient.Transport.(*guardedRoundTripper).base.(*http.Transport)
	if defaultCopy.Proxy != nil {
		t.Fatal("expected defaultCopy.Proxy to be nil on unmodified cloned DefaultTransport")
	}

	for _, blockedAddr := range []string{"127.0.0.1:443", "10.0.0.1:443", "169.254.169.254:443"} {
		if _, dialErr := trCopy.DialContext(context.Background(), "tcp", blockedAddr); !errors.Is(dialErr, errAtlasSSRFBlocked) {
			t.Fatalf("cloned transport DialContext(%q) got %v, want errAtlasSSRFBlocked", blockedAddr, dialErr)
		}
	}

	gw.SetAirGapped(true)
	if _, dialErr := trCopy.DialContext(context.Background(), "tcp", "93.184.216.34:443"); !errors.Is(dialErr, airgap.ErrBlocked) {
		t.Fatalf("cloned transport DialContext under Air-Gap got %v, want airgap.ErrBlocked", dialErr)
	}
	airGapReq, err := http.NewRequestWithContext(context.Background(), http.MethodGet, "https://videos.example.com/atlas/demo.mp4", nil)
	if err != nil {
		t.Fatalf("NewRequest failed: %v", err)
	}
	airGapResp, airGapErr := gw.httpClient.Do(airGapReq)
	if airGapResp != nil {
		_ = airGapResp.Body.Close()
	}
	if !errors.Is(airGapErr, airgap.ErrBlocked) {
		t.Fatalf("expected airgap.ErrBlocked under Air-Gap, got %v", airGapErr)
	}
	if proxyFuncCalls.Load() != 0 || proxyHits.Load() != 0 {
		t.Fatalf("custom proxy was consulted under Air-Gap: calls=%d hits=%d", proxyFuncCalls.Load(), proxyHits.Load())
	}
	gw.SetAirGapped(false)

	// 2) Injected *http.Transport with custom Dial / DialTLS / DialTLSContext hooks
	//    must clear all of them and enforce g.dialContext() without mutating caller's transport.
	var customDialHits atomic.Int32
	customTr := &http.Transport{
		Proxy: proxyFunc,
		Dial: func(network, addr string) (net.Conn, error) {
			customDialHits.Add(1)
			return nil, errors.New("custom dial invoked")
		},
		DialTLS: func(network, addr string) (net.Conn, error) {
			customDialHits.Add(1)
			return nil, errors.New("custom dialtls invoked")
		},
		DialContext: func(ctx context.Context, network, addr string) (net.Conn, error) {
			customDialHits.Add(1)
			return nil, errors.New("custom dialcontext invoked")
		},
		DialTLSContext: func(ctx context.Context, network, addr string) (net.Conn, error) {
			customDialHits.Add(1)
			return nil, errors.New("custom dialtlscontext invoked")
		},
	}
	gwCustom, err := NewGateway(GatewayOptions{
		CacheDirectory: filepath.Join(t.TempDir(), "cache-custom"),
		BearerToken:    "custom-dial-token",
		BaseURL:        "https://videos.example.com",
		Manifest:       testManifestWithHashes([]byte("video"), []byte("poster")),
		HTTPClient:     &http.Client{Transport: customTr, Timeout: 2 * time.Second},
		Recorder:       &networkactivity.Ledger{},
		Getenv:         func(string) string { return "" },
	})
	if err != nil {
		t.Fatalf("NewGateway custom transport failed: %v", err)
	}
	if customTr.Proxy == nil || customTr.Dial == nil || customTr.DialTLS == nil || customTr.DialContext == nil || customTr.DialTLSContext == nil {
		t.Fatal("NewGateway mutated caller-provided custom *http.Transport")
	}
	customGuarded := gwCustom.httpClient.Transport.(*guardedRoundTripper)
	customCopy := customGuarded.base.(*http.Transport)
	if customCopy.Proxy != nil || customCopy.Dial != nil || customCopy.DialTLS != nil || customCopy.DialTLSContext != nil {
		t.Fatal("expected Proxy and all legacy/TLS dial hooks cleared on custom *http.Transport")
	}
	if _, dialErr := customCopy.DialContext(context.Background(), "tcp", "127.0.0.1:443"); !errors.Is(dialErr, errAtlasSSRFBlocked) {
		t.Fatalf("custom transport DialContext(loopback) got %v, want errAtlasSSRFBlocked", dialErr)
	}
	if customDialHits.Load() != 0 {
		t.Fatalf("caller custom dial hook was invoked %d times, want 0", customDialHits.Load())
	}

	// 3) Deterministic live loopback fetch with cloned DefaultTransport carrying
	//    custom Proxy func proves Proxy is cleared (neither proxyFunc nor proxySrv is hit).
	payload := []byte("loopback-media-payload")
	loopUpstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "video/mp4")
		_, _ = w.Write(payload)
	}))
	defer loopUpstream.Close()

	loopTr := http.DefaultTransport.(*http.Transport).Clone()
	loopTr.Proxy = proxyFunc
	gwLoop, err := NewGateway(GatewayOptions{
		CacheDirectory: filepath.Join(t.TempDir(), "cache-loop"),
		BearerToken:    "loop-ok-token",
		BaseURL:        loopUpstream.URL,
		Manifest:       testManifestWithHashes(payload, []byte("poster")),
		HTTPClient:     &http.Client{Transport: loopTr, Timeout: 5 * time.Second},
		Recorder:       &networkactivity.Ledger{},
		Getenv:         func(string) string { return "" },
	})
	if err != nil {
		t.Fatalf("NewGateway loopback failed: %v", err)
	}
	loopCopy := gwLoop.httpClient.Transport.(*guardedRoundTripper).base.(*http.Transport)
	if loopCopy.Proxy != nil {
		t.Fatal("expected loopCopy.Proxy to be nil on loopback gateway")
	}
	loopSrv := httptest.NewServer(gwLoop.Handler())
	defer loopSrv.Close()

	loopResp, err := http.Get(loopSrv.URL + "/v0/atlas-videos/media/v0.9.0/video?token=loop-ok-token")
	if err != nil {
		t.Fatalf("loopback media request failed: %v", err)
	}
	got, _ := io.ReadAll(loopResp.Body)
	_ = loopResp.Body.Close()
	if loopResp.StatusCode != http.StatusOK || !bytes.Equal(got, payload) {
		t.Fatalf("expected 200 loopback payload, got status=%d len=%d", loopResp.StatusCode, len(got))
	}
	if proxyFuncCalls.Load() != 0 || proxyHits.Load() != 0 {
		t.Fatalf("custom proxy was consulted during loopback request: calls=%d hits=%d", proxyFuncCalls.Load(), proxyHits.Load())
	}
}

func TestHardening2610TransportVariantsAndForceAttemptHTTP2(t *testing.T) {
	payload := []byte("variant-media-payload")
	manifest := testManifestWithHashes(payload, []byte("poster"))

	t.Run("transport_nil", func(t *testing.T) {
		origClient := &http.Client{Timeout: 3 * time.Second}
		gw, err := NewGateway(GatewayOptions{
			CacheDirectory: filepath.Join(t.TempDir(), "cache"),
			BearerToken:    "nil-tr-token",
			BaseURL:        "https://videos.example.com",
			Manifest:       manifest,
			HTTPClient:     origClient,
			Recorder:       &networkactivity.Ledger{},
			Getenv:         func(string) string { return "" },
		})
		if err != nil {
			t.Fatalf("NewGateway with nil Transport failed: %v", err)
		}
		if origClient.Transport != nil || origClient.CheckRedirect != nil {
			t.Fatal("NewGateway mutated caller *http.Client with nil Transport")
		}
		trCopy, ok := gw.httpClient.Transport.(*guardedRoundTripper).base.(*http.Transport)
		if !ok {
			t.Fatalf("expected *http.Transport base, got %T", gw.httpClient.Transport.(*guardedRoundTripper).base)
		}
		if trCopy.Proxy != nil || trCopy.Dial != nil || trCopy.DialTLS != nil || trCopy.DialTLSContext != nil {
			t.Fatal("expected safe default transport to clear proxy and legacy/TLS dial hooks")
		}
		if trCopy.DialContext == nil {
			t.Fatal("expected safe default transport to install DialContext")
		}
		if !trCopy.ForceAttemptHTTP2 {
			t.Fatal("expected safe default transport to preserve ForceAttemptHTTP2=true")
		}
		if _, dialErr := trCopy.DialContext(context.Background(), "tcp", "127.0.0.1:443"); !errors.Is(dialErr, errAtlasSSRFBlocked) {
			t.Fatalf("nil-transport DialContext(loopback) got %v, want errAtlasSSRFBlocked", dialErr)
		}
		gw.SetAirGapped(true)
		if _, dialErr := trCopy.DialContext(context.Background(), "tcp", "93.184.216.34:443"); !errors.Is(dialErr, airgap.ErrBlocked) {
			t.Fatalf("nil-transport DialContext(airgap) got %v, want airgap.ErrBlocked", dialErr)
		}
	})

	t.Run("dial_tls_context_only", func(t *testing.T) {
		tlsUpstream := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "video/mp4")
			_, _ = w.Write(payload)
		}))
		defer tlsUpstream.Close()

		var hookHits atomic.Int32
		origTr := &http.Transport{
			TLSClientConfig: tlsUpstream.Client().Transport.(*http.Transport).TLSClientConfig.Clone(),
			DialTLSContext: func(ctx context.Context, network, addr string) (net.Conn, error) {
				hookHits.Add(1)
				return nil, errors.New("DialTLSContext must not be called")
			},
		}
		gw, err := NewGateway(GatewayOptions{
			CacheDirectory: filepath.Join(t.TempDir(), "cache"),
			BearerToken:    "dialtlscontext-token",
			BaseURL:        tlsUpstream.URL,
			Manifest:       manifest,
			HTTPClient:     &http.Client{Transport: origTr, Timeout: 5 * time.Second},
			Recorder:       &networkactivity.Ledger{},
			Getenv:         func(string) string { return "" },
		})
		if err != nil {
			t.Fatalf("NewGateway DialTLSContext-only failed: %v", err)
		}
		if origTr.DialTLSContext == nil || origTr.DialContext != nil {
			t.Fatal("NewGateway mutated caller DialTLSContext-only *http.Transport")
		}
		trCopy := gw.httpClient.Transport.(*guardedRoundTripper).base.(*http.Transport)
		if trCopy.DialTLSContext != nil || trCopy.DialTLS != nil || trCopy.Dial != nil || trCopy.Proxy != nil || trCopy.DialContext == nil {
			t.Fatal("expected DialTLSContext cleared and safe DialContext installed")
		}
		srv := httptest.NewServer(gw.Handler())
		defer srv.Close()

		resp, err := http.Get(srv.URL + "/v0/atlas-videos/media/v0.9.0/video?token=dialtlscontext-token")
		if err != nil {
			t.Fatalf("HTTPS request failed: %v", err)
		}
		got, _ := io.ReadAll(resp.Body)
		_ = resp.Body.Close()
		if resp.StatusCode != http.StatusOK || !bytes.Equal(got, payload) {
			t.Fatalf("expected 200 payload via DialContext+TLSClientConfig, got status=%d len=%d", resp.StatusCode, len(got))
		}
		if hookHits.Load() != 0 {
			t.Fatalf("DialTLSContext hook was invoked %d times, want 0", hookHits.Load())
		}

		gwPub, err := NewGateway(GatewayOptions{
			CacheDirectory: filepath.Join(t.TempDir(), "cache-pub"),
			BearerToken:    "dialtlscontext-pub-token",
			BaseURL:        "https://videos.example.com",
			Manifest:       manifest,
			HTTPClient:     &http.Client{Transport: origTr, Timeout: 2 * time.Second},
			Recorder:       &networkactivity.Ledger{},
			Getenv:         func(string) string { return "" },
		})
		if err != nil {
			t.Fatalf("NewGateway public DialTLSContext-only failed: %v", err)
		}
		pubCopy := gwPub.httpClient.Transport.(*guardedRoundTripper).base.(*http.Transport)
		if _, dialErr := pubCopy.DialContext(context.Background(), "tcp", "127.0.0.1:443"); !errors.Is(dialErr, errAtlasSSRFBlocked) {
			t.Fatalf("public DialTLSContext-only DialContext(loopback) got %v, want errAtlasSSRFBlocked", dialErr)
		}
	})

	t.Run("dial_tls_only", func(t *testing.T) {
		tlsUpstream := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "video/mp4")
			_, _ = w.Write(payload)
		}))
		defer tlsUpstream.Close()

		var hookHits atomic.Int32
		origTr := &http.Transport{
			TLSClientConfig: tlsUpstream.Client().Transport.(*http.Transport).TLSClientConfig.Clone(),
			DialTLS: func(network, addr string) (net.Conn, error) {
				hookHits.Add(1)
				return nil, errors.New("DialTLS must not be called")
			},
		}
		gw, err := NewGateway(GatewayOptions{
			CacheDirectory: filepath.Join(t.TempDir(), "cache"),
			BearerToken:    "dialtls-token",
			BaseURL:        tlsUpstream.URL,
			Manifest:       manifest,
			HTTPClient:     &http.Client{Transport: origTr, Timeout: 5 * time.Second},
			Recorder:       &networkactivity.Ledger{},
			Getenv:         func(string) string { return "" },
		})
		if err != nil {
			t.Fatalf("NewGateway DialTLS-only failed: %v", err)
		}
		if origTr.DialTLS == nil || origTr.DialContext != nil {
			t.Fatal("NewGateway mutated caller DialTLS-only *http.Transport")
		}
		trCopy := gw.httpClient.Transport.(*guardedRoundTripper).base.(*http.Transport)
		if trCopy.DialTLS != nil || trCopy.DialTLSContext != nil || trCopy.Dial != nil || trCopy.Proxy != nil || trCopy.DialContext == nil {
			t.Fatal("expected DialTLS cleared and safe DialContext installed")
		}
		srv := httptest.NewServer(gw.Handler())
		defer srv.Close()

		resp, err := http.Get(srv.URL + "/v0/atlas-videos/media/v0.9.0/video?token=dialtls-token")
		if err != nil {
			t.Fatalf("HTTPS request failed: %v", err)
		}
		got, _ := io.ReadAll(resp.Body)
		_ = resp.Body.Close()
		if resp.StatusCode != http.StatusOK || !bytes.Equal(got, payload) {
			t.Fatalf("expected 200 payload via DialContext+TLSClientConfig, got status=%d len=%d", resp.StatusCode, len(got))
		}
		if hookHits.Load() != 0 {
			t.Fatalf("DialTLS hook was invoked %d times, want 0", hookHits.Load())
		}
	})

	t.Run("dial_only", func(t *testing.T) {
		httpUpstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "video/mp4")
			_, _ = w.Write(payload)
		}))
		defer httpUpstream.Close()

		var hookHits atomic.Int32
		origTr := &http.Transport{
			Dial: func(network, addr string) (net.Conn, error) {
				hookHits.Add(1)
				return nil, errors.New("Dial must not be called")
			},
		}
		gw, err := NewGateway(GatewayOptions{
			CacheDirectory: filepath.Join(t.TempDir(), "cache"),
			BearerToken:    "dial-only-token",
			BaseURL:        httpUpstream.URL,
			Manifest:       manifest,
			HTTPClient:     &http.Client{Transport: origTr, Timeout: 5 * time.Second},
			Recorder:       &networkactivity.Ledger{},
			Getenv:         func(string) string { return "" },
		})
		if err != nil {
			t.Fatalf("NewGateway Dial-only failed: %v", err)
		}
		if origTr.Dial == nil || origTr.DialContext != nil {
			t.Fatal("NewGateway mutated caller Dial-only *http.Transport")
		}
		trCopy := gw.httpClient.Transport.(*guardedRoundTripper).base.(*http.Transport)
		if trCopy.Dial != nil || trCopy.DialTLS != nil || trCopy.DialTLSContext != nil || trCopy.Proxy != nil || trCopy.DialContext == nil {
			t.Fatal("expected Dial cleared and safe DialContext installed")
		}
		srv := httptest.NewServer(gw.Handler())
		defer srv.Close()

		resp, err := http.Get(srv.URL + "/v0/atlas-videos/media/v0.9.0/video?token=dial-only-token")
		if err != nil {
			t.Fatalf("HTTP request failed: %v", err)
		}
		got, _ := io.ReadAll(resp.Body)
		_ = resp.Body.Close()
		if resp.StatusCode != http.StatusOK || !bytes.Equal(got, payload) {
			t.Fatalf("expected 200 payload via safe DialContext, got status=%d len=%d", resp.StatusCode, len(got))
		}
		if hookHits.Load() != 0 {
			t.Fatalf("Dial hook was invoked %d times, want 0", hookHits.Load())
		}
	})

	t.Run("force_attempt_http2", func(t *testing.T) {
		var observedProtoMajor atomic.Int32
		h2Upstream := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			observedProtoMajor.Store(int32(r.ProtoMajor))
			w.Header().Set("Content-Type", "video/mp4")
			_, _ = w.Write(payload)
		}))
		h2Upstream.EnableHTTP2 = true
		h2Upstream.StartTLS()
		defer h2Upstream.Close()

		var poisonHits atomic.Int32
		h2Tr := h2Upstream.Client().Transport.(*http.Transport).Clone()
		h2Tr.ForceAttemptHTTP2 = true
		h2Tr.DialTLSContext = func(ctx context.Context, network, addr string) (net.Conn, error) {
			poisonHits.Add(1)
			return nil, errors.New("DialTLSContext must not be called for HTTP/2")
		}

		gwH2, err := NewGateway(GatewayOptions{
			CacheDirectory: filepath.Join(t.TempDir(), "cache-h2"),
			BearerToken:    "h2-token",
			BaseURL:        h2Upstream.URL,
			Manifest:       manifest,
			HTTPClient:     &http.Client{Transport: h2Tr, Timeout: 5 * time.Second},
			Recorder:       &networkactivity.Ledger{},
			Getenv:         func(string) string { return "" },
		})
		if err != nil {
			t.Fatalf("NewGateway HTTP/2 failed: %v", err)
		}
		h2Copy := gwH2.httpClient.Transport.(*guardedRoundTripper).base.(*http.Transport)
		if !h2Copy.ForceAttemptHTTP2 {
			t.Fatal("expected ForceAttemptHTTP2=true to be preserved on cloned transport")
		}
		if h2Copy.DialTLSContext != nil || h2Copy.Proxy != nil {
			t.Fatal("expected DialTLSContext and Proxy cleared on HTTP/2 transport")
		}

		srv := httptest.NewServer(gwH2.Handler())
		defer srv.Close()
		resp, err := http.Get(srv.URL + "/v0/atlas-videos/media/v0.9.0/video?token=h2-token")
		if err != nil {
			t.Fatalf("HTTP/2 upstream fetch failed: %v", err)
		}
		got, _ := io.ReadAll(resp.Body)
		_ = resp.Body.Close()
		if resp.StatusCode != http.StatusOK || !bytes.Equal(got, payload) {
			t.Fatalf("expected 200 payload over HTTP/2, got status=%d len=%d", resp.StatusCode, len(got))
		}
		if observedProtoMajor.Load() != 2 {
			t.Fatalf("expected upstream HTTP/2 negotiation (ProtoMajor=2), got %d", observedProtoMajor.Load())
		}
		if poisonHits.Load() != 0 {
			t.Fatalf("poison DialTLSContext was called %d times, want 0", poisonHits.Load())
		}

		// Explicit ForceAttemptHTTP2=false must also be preserved while enforcing safe DialContext.
		noH2Tr := &http.Transport{ForceAttemptHTTP2: false}
		gwNoH2, err := NewGateway(GatewayOptions{
			CacheDirectory: filepath.Join(t.TempDir(), "cache-noh2"),
			BearerToken:    "noh2-token",
			BaseURL:        "https://videos.example.com",
			Manifest:       manifest,
			HTTPClient:     &http.Client{Transport: noH2Tr, Timeout: 2 * time.Second},
			Recorder:       &networkactivity.Ledger{},
			Getenv:         func(string) string { return "" },
		})
		if err != nil {
			t.Fatalf("NewGateway ForceAttemptHTTP2=false failed: %v", err)
		}
		noH2Copy := gwNoH2.httpClient.Transport.(*guardedRoundTripper).base.(*http.Transport)
		if noH2Copy.ForceAttemptHTTP2 {
			t.Fatal("expected ForceAttemptHTTP2=false to be preserved")
		}
		if _, dialErr := noH2Copy.DialContext(context.Background(), "tcp", "127.0.0.1:443"); !errors.Is(dialErr, errAtlasSSRFBlocked) {
			t.Fatalf("ForceAttemptHTTP2=false DialContext(loopback) got %v, want errAtlasSSRFBlocked", dialErr)
		}
	})
}

func TestHardening2610RejectsEmptyHostHTTP10AndPreservesLoopbackHost(t *testing.T) {
	gw, err := NewGateway(GatewayOptions{
		CacheDirectory: filepath.Join(t.TempDir(), "cache"),
		BearerToken:    "host-guard-token",
		BaseURL:        "https://videos.example.com",
		Manifest:       testManifestWithHashes([]byte("video"), []byte("poster")),
		Recorder:       &networkactivity.Ledger{},
		Getenv:         func(string) string { return "" },
	})
	if err != nil {
		t.Fatalf("NewGateway failed: %v", err)
	}
	handler := gw.Handler()

	// 1) Empty, whitespace, and malformed loopback-prefixed Host headers must fail closed (403 forbidden_host).
	for _, tc := range []struct {
		name string
		host string
	}{
		{name: "empty host HTTP/1.0", host: ""},
		{name: "whitespace host HTTP/1.0", host: "   "},
		{name: "leading whitespace", host: " localhost:9999"},
		{name: "trailing whitespace", host: "localhost:9999 "},
		{name: "internal whitespace before port", host: "localhost :9999"},
		{name: "non-numeric port", host: "localhost:abc"},
		{name: "empty port", host: "localhost:"},
		{name: "zero port", host: "localhost:0"},
		{name: "out-of-range port", host: "localhost:65536"},
		{name: "signed port", host: "localhost:+80"},
		{name: "leading-zero port", host: "localhost:080"},
		{name: "double trailing dot localhost", host: "localhost.."},
		{name: "double trailing dot localhost with port", host: "localhost..:9999"},
		{name: "trailing dot ipv4", host: "127.0.0.1."},
		{name: "trailing dot ipv4 with port", host: "127.0.0.1.:9999"},
		{name: "ipv4 non-numeric port", host: "127.0.0.1:abc"},
		{name: "ipv6 non-numeric port", host: "[::1]:abc"},
		{name: "ipv6 zero port", host: "[::1]:0"},
		{name: "ipv6 unclosed bracket", host: "[::1"},
		{name: "ipv6 unbracketed", host: "::1"},
		{name: "bracketed ipv4", host: "[127.0.0.1]:9999"},
		{name: "bracketed localhost", host: "[localhost]:9999"},
		{name: "extra colon", host: "localhost:80:80"},
		{name: "localhost subdomain", host: "localhost.evil.com:9999"},
		{name: "ipv4 subdomain", host: "127.0.0.1.evil.com"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if isLoopbackRequestHost(tc.host) {
				t.Fatalf("isLoopbackRequestHost(%q) = true, want false", tc.host)
			}
			req := httptest.NewRequest(http.MethodGet, "/v0/atlas-videos/status", nil)
			req.Proto = "HTTP/1.0"
			req.ProtoMajor = 1
			req.ProtoMinor = 0
			req.Host = tc.host
			req.Header.Set("Authorization", "Bearer host-guard-token")

			rec := httptest.NewRecorder()
			handler.ServeHTTP(rec, req)
			if rec.Code != http.StatusForbidden {
				t.Fatalf("got status %d, want 403; body=%s", rec.Code, rec.Body.String())
			}
			var body map[string]any
			if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
				t.Fatalf("decode error JSON: %v", err)
			}
			if body["code"] != "forbidden_host" {
				t.Fatalf("got error code %v, want forbidden_host", body["code"])
			}
		})
	}

	// 2) Normal loopback Host values remain allowed (200 OK).
	for _, host := range []string{
		"127.0.0.1",
		"127.0.0.1:9999",
		"localhost",
		"localhost.",
		"localhost:9999",
		"localhost.:9999",
		"LOCALHOST:9999",
		"[::1]",
		"[::1]:9999",
	} {
		req := httptest.NewRequest(http.MethodGet, "/v0/atlas-videos/status", nil)
		req.Host = host
		req.Header.Set("Authorization", "Bearer host-guard-token")

		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, req)
		if rec.Code != http.StatusOK {
			t.Fatalf("loopback host %q got status %d, want 200; body=%s", host, rec.Code, rec.Body.String())
		}
	}

	// 3) Real raw TCP HTTP/1.0 request without Host header against live listener must return 403.
	if err := gw.Start(); err != nil {
		t.Fatalf("gw.Start failed: %v", err)
	}
	defer func() {
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		_ = gw.Close(ctx)
	}()

	addr := strings.TrimPrefix(gw.BaseURL(), "http://")
	conn, err := net.DialTimeout("tcp", addr, 2*time.Second)
	if err != nil {
		t.Fatalf("dial live gateway failed: %v", err)
	}
	defer func() { _ = conn.Close() }()
	_ = conn.SetDeadline(time.Now().Add(2 * time.Second))

	rawReq := "GET /v0/atlas-videos/status HTTP/1.0\r\nAuthorization: Bearer host-guard-token\r\n\r\n"
	if _, err := io.WriteString(conn, rawReq); err != nil {
		t.Fatalf("write raw HTTP/1.0 request failed: %v", err)
	}
	resp, err := http.ReadResponse(bufio.NewReader(conn), nil)
	if err != nil {
		t.Fatalf("read HTTP/1.0 response failed: %v", err)
	}
	defer func() { _ = resp.Body.Close() }()
	if resp.StatusCode != http.StatusForbidden {
		rawBody, _ := io.ReadAll(resp.Body)
		t.Fatalf("raw HTTP/1.0 without Host got status %d, want 403; body=%s", resp.StatusCode, string(rawBody))
	}
}
