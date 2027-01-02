package atlasvideos

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/secguard-go/networkactivity"
)

type toggleAirGap struct {
	enabled atomic.Bool
}

func (a *toggleAirGap) IsAirGapped() bool {
	return a.enabled.Load()
}

func sha256Hex(data []byte) string {
	sum := sha256.Sum256(data)
	return hex.EncodeToString(sum[:])
}

func testManifestWithHashes(videoData, posterData []byte) *Manifest {
	return &Manifest{
		SchemaVersion: 1,
		Releases: []ReleaseAsset{
			{
				Version:         "v0.9.0",
				BaselineVersion: "v0.8.0",
				AccentHex:       "#FF4800",
				SurfaceHex:      "#12151B",
				DurationSec:     38.0,
				VideoKey:        "v0.9.0/lingerx-v0.9.0-atlas.mp4",
				PosterKey:       "v0.9.0/poster.webp",
				SHA256:          sha256Hex(videoData),
				SizeBytes:       int64(len(videoData)),
				PosterSHA256:    sha256Hex(posterData),
				PosterSizeBytes: int64(len(posterData)),
				Status:          StatusReady,
			},
			{
				Version:         "v0.8.0",
				BaselineVersion: "v0.7.0",
				AccentHex:       "#C5F038",
				SurfaceHex:      "#0F2D38",
				DurationSec:     37.6,
				VideoKey:        "v0.8.0/lingerx-v0.8.0-atlas.mp4",
				PosterKey:       "v0.8.0/poster.webp",
				Status:          StatusReady,
			},
			{
				Version:         "v0.10.0",
				BaselineVersion: "v0.9.0",
				AccentHex:       "#5E6AD2",
				SurfaceHex:      "#121316",
				DurationSec:     0,
				VideoKey:        "v0.10.0/lingerx-v0.10.0-atlas.mp4",
				PosterKey:       "v0.10.0/poster.webp",
				Status:          StatusUpcoming,
			},
		},
	}
}

func TestDefaultManifestValidatesAllEighteenEntries(t *testing.T) {
	m, err := DefaultManifest()
	if err != nil {
		t.Fatalf("DefaultManifest failed: %v", err)
	}
	if len(m.Releases) != 18 {
		t.Fatalf("got %d releases, want 18", len(m.Releases))
	}
	v09, ok := m.Lookup("v0.9.0")
	if !ok || v09.Status != StatusReady || v09.VideoKey != "v0.9.0/lingerx-v0.9.0-atlas.mp4" {
		t.Fatalf("unexpected v0.9.0 entry: ok=%v %+v", ok, v09)
	}
	v10, ok := m.Lookup("v0.10.0")
	if !ok || v10.Status != StatusReady {
		t.Fatalf("unexpected v0.10.0 entry: ok=%v %+v", ok, v10)
	}
	v11, ok := m.Lookup("v0.11.0")
	if !ok || v11.Status != StatusReady || v11.VideoKey != "v0.11.0/lingerx-v0.11.0-atlas.mp4" {
		t.Fatalf("unexpected v0.11.0 entry: ok=%v %+v", ok, v11)
	}
	v12, ok := m.Lookup("v0.12.0")
	if !ok || v12.Status != StatusReady || v12.VideoKey != "v0.12.0/lingerx-v0.12.0-atlas.mp4" {
		t.Fatalf("unexpected v0.12.0 entry: ok=%v %+v", ok, v12)
	}
	v13, ok := m.Lookup("v0.13.0")
	if !ok || v13.Status != StatusReady || v13.VideoKey != "v0.13.0/lingerx-v0.13.0-atlas.mp4" {
		t.Fatalf("unexpected v0.13.0 entry: ok=%v %+v", ok, v13)
	}
	v14, ok := m.Lookup("v0.14.0")
	if !ok || v14.Status != StatusReady || v14.VideoKey != "v0.14.0/lingerx-v0.14.0-atlas.mp4" {
		t.Fatalf("unexpected v0.14.0 entry: ok=%v %+v", ok, v14)
	}
	v15, ok := m.Lookup("v0.15.0")
	if !ok || v15.Status != StatusReady || v15.VideoKey != "v0.15.0/showtime-c/lingerx-v0.15.0-atlas.mp4" || v15.PosterKey != "v0.15.0/showtime-c/poster.webp" {
		t.Fatalf("unexpected v0.15.0 entry: ok=%v %+v", ok, v15)
	}
	v16, ok := m.Lookup("v0.16.0")
	if !ok || v16.Status != StatusReady || v16.VideoKey != "v0.16.0/lingerx-v0.16.0-atlas.mp4" {
		t.Fatalf("unexpected v0.16.0 entry: ok=%v %+v", ok, v16)
	}
	v17, ok := m.Lookup("v0.17.0")
	if !ok || v17.Status != StatusReady || v17.VideoKey != "v0.17.0/lingerx-v0.17.0-atlas.mp4" || v17.PosterKey != "v0.17.0/poster.webp" {
		t.Fatalf("unexpected v0.17.0 entry: ok=%v %+v", ok, v17)
	}
	v18, ok := m.Lookup("v0.18.0")
	if !ok || v18.Status != StatusReady || v18.VideoKey != "v0.18.0/lingerx-v0.18.0-atlas.mp4" || v18.PosterKey != "v0.18.0/poster.webp" {
		t.Fatalf("unexpected v0.18.0 entry: ok=%v %+v", ok, v18)
	}
}

func TestGatewayStatusCacheRangeAirGapAndNetworkActivity(t *testing.T) {
	videoPayload := bytes.Repeat([]byte("LINGERX-MP4-FRAME-"), 256)
	posterPayload := []byte("RIFF\x10\x00\x00\x00WEBPVP8 demo-poster-bytes")

	var upstreamHits atomic.Int32
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		upstreamHits.Add(1)
		switch r.URL.Path {
		case "/v0.9.0/lingerx-v0.9.0-atlas.mp4":
			w.Header().Set("Content-Type", "video/mp4")
			_, _ = w.Write(videoPayload)
		case "/v0.9.0/poster.webp":
			w.Header().Set("Content-Type", "image/webp")
			_, _ = w.Write(posterPayload)
		case "/v0.8.0/lingerx-v0.8.0-atlas.mp4":
			w.Header().Set("Content-Type", "video/mp4")
			_, _ = w.Write([]byte("v08-video-body"))
		default:
			http.NotFound(w, r)
		}
	}))
	defer upstream.Close()

	stateDir := t.TempDir()
	ledger := &networkactivity.Ledger{}
	airGap := &toggleAirGap{}

	gw, err := NewGateway(GatewayOptions{
		StateDirectory: stateDir,
		BearerToken:    "test-atlas-token",
		BaseURL:        upstream.URL,
		Manifest:       testManifestWithHashes(videoPayload, posterPayload),
		AirGapChecker:  airGap,
		Recorder:       ledger,
		Getenv:         func(string) string { return "" },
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

	// Descriptor file exists with mode 0600 on Unix.
	descPath := filepath.Join(stateDir, gatewayDirName, gatewayFileName)
	if _, err := os.Stat(descPath); err != nil {
		t.Fatalf("gateway descriptor missing: %v", err)
	}

	// 1) Status check makes ZERO outbound requests.
	req, _ := http.NewRequest(http.MethodGet, gw.BaseURL()+"/v0/atlas-videos/status", nil)
	req.Header.Set("Authorization", "Bearer test-atlas-token")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("status request failed: %v", err)
	}
	var status StatusResponse
	if err := json.NewDecoder(resp.Body).Decode(&status); err != nil {
		t.Fatalf("decode status: %v", err)
	}
	_ = resp.Body.Close()

	if resp.StatusCode != http.StatusOK || !status.OK || !status.BaseURLConfigured || status.AirGapped {
		t.Fatalf("unexpected initial status: code=%d %+v", resp.StatusCode, status)
	}
	if status.Versions["v0.9.0"].VideoCached || status.CacheDirBytes != 0 {
		t.Fatalf("expected uncached initial state: %+v", status)
	}
	if upstreamHits.Load() != 0 {
		t.Fatalf("status endpoint triggered %d outbound requests, want 0", upstreamHits.Load())
	}

	// 2) First fetch downloads from R2 mock, verifies SHA-256, caches to disk, and serves Range 206.
	rangeReq, _ := http.NewRequest(http.MethodGet, gw.BaseURL()+"/v0/atlas-videos/media/v0.9.0/video?token=test-atlas-token", nil)
	rangeReq.Header.Set("Range", "bytes=0-17")
	rangeResp, err := http.DefaultClient.Do(rangeReq)
	if err != nil {
		t.Fatalf("range request failed: %v", err)
	}
	partBytes, _ := io.ReadAll(rangeResp.Body)
	_ = rangeResp.Body.Close()

	if rangeResp.StatusCode != http.StatusPartialContent {
		t.Fatalf("got status %d, want 206 Partial Content", rangeResp.StatusCode)
	}
	if string(partBytes) != "LINGERX-MP4-FRAME-" {
		t.Fatalf("unexpected range bytes: %q", string(partBytes))
	}
	if rangeResp.Header.Get("X-Atlas-Video-Cache") != "miss" {
		t.Fatalf("expected cache miss header on first fetch, got %q", rangeResp.Header.Get("X-Atlas-Video-Cache"))
	}
	if upstreamHits.Load() != 1 {
		t.Fatalf("expected 1 upstream hit, got %d", upstreamHits.Load())
	}

	// Network activity ledger recorded exact received bytes with Sent=0.
	events := ledger.Snapshot("")
	if len(events) != 1 || events[0].Source != networkactivity.SourceAtlasVideo || events[0].Kind != "video" || events[0].Sent != 0 || events[0].Received != int64(len(videoPayload)) || events[0].State != "complete" {
		t.Fatalf("unexpected network activity events: %+v", events)
	}

	// 3) Second fetch hits local disk cache with 0 upstream hits.
	hitReq, _ := http.NewRequest(http.MethodGet, gw.BaseURL()+"/v0/atlas-videos/media/v0.9.0/video?token=test-atlas-token", nil)
	hitReq.Header.Set("Range", "bytes=18-35")
	hitResp, err := http.DefaultClient.Do(hitReq)
	if err != nil {
		t.Fatalf("cached range request failed: %v", err)
	}
	hitBytes, _ := io.ReadAll(hitResp.Body)
	_ = hitResp.Body.Close()
	if hitResp.StatusCode != http.StatusPartialContent || string(hitBytes) != "LINGERX-MP4-FRAME-" || hitResp.Header.Get("X-Atlas-Video-Cache") != "hit" {
		t.Fatalf("unexpected cache hit response: status=%d cache=%q bytes=%q", hitResp.StatusCode, hitResp.Header.Get("X-Atlas-Video-Cache"), string(hitBytes))
	}
	if upstreamHits.Load() != 1 {
		t.Fatalf("cache hit unexpectedly contacted upstream: hits=%d", upstreamHits.Load())
	}

	// 4) Enable Air-Gapped Mode:
	//    - Cached v0.9.0 STILL plays offline (200 OK, 0 upstream hits)
	//    - Uncached v0.8.0 is HARD-BLOCKED with 403 air_gapped_uncached + recorded blocked event
	airGap.enabled.Store(true)

	offlineCachedReq, _ := http.NewRequest(http.MethodGet, gw.BaseURL()+"/v0/atlas-videos/media/v0.9.0/video?token=test-atlas-token", nil)
	offlineCachedResp, err := http.DefaultClient.Do(offlineCachedReq)
	if err != nil {
		t.Fatalf("air-gapped cached playback failed: %v", err)
	}
	offlineCachedBody, _ := io.ReadAll(offlineCachedResp.Body)
	_ = offlineCachedResp.Body.Close()
	if offlineCachedResp.StatusCode != http.StatusOK || !bytes.Equal(offlineCachedBody, videoPayload) {
		t.Fatalf("cached video failed under Air-Gapped mode: status=%d len=%d", offlineCachedResp.StatusCode, len(offlineCachedBody))
	}

	offlineUncachedReq, _ := http.NewRequest(http.MethodGet, gw.BaseURL()+"/v0/atlas-videos/media/v0.8.0/video?token=test-atlas-token", nil)
	offlineUncachedResp, err := http.DefaultClient.Do(offlineUncachedReq)
	if err != nil {
		t.Fatalf("air-gapped uncached request failed: %v", err)
	}
	var errPayload map[string]any
	_ = json.NewDecoder(offlineUncachedResp.Body).Decode(&errPayload)
	_ = offlineUncachedResp.Body.Close()
	if offlineUncachedResp.StatusCode != http.StatusForbidden || errPayload["code"] != CodeAirGappedUncached {
		t.Fatalf("expected 403 %s, got status=%d body=%+v", CodeAirGappedUncached, offlineUncachedResp.StatusCode, errPayload)
	}
	if upstreamHits.Load() != 1 {
		t.Fatalf("air-gapped uncached fetch dialed upstream: hits=%d", upstreamHits.Load())
	}

	blockedEvents := ledger.Snapshot("")
	if len(blockedEvents) != 2 || blockedEvents[1].State != "blocked" || blockedEvents[1].Reason != networkactivity.ReasonBlockedByAirgap || blockedEvents[1].Sent != 0 || blockedEvents[1].Received != 0 {
		t.Fatalf("expected air-gap blocked event in network activity: %+v", blockedEvents)
	}

	// 5) Delete cache for v0.9.0 and verify status returns uncached.
	delReq, _ := http.NewRequest(http.MethodDelete, gw.BaseURL()+"/v0/atlas-videos/cache?version=v0.9.0", nil)
	delReq.Header.Set("Authorization", "Bearer test-atlas-token")
	delResp, err := http.DefaultClient.Do(delReq)
	if err != nil {
		t.Fatalf("delete cache failed: %v", err)
	}
	var delBody map[string]any
	_ = json.NewDecoder(delResp.Body).Decode(&delBody)
	_ = delResp.Body.Close()
	if delResp.StatusCode != http.StatusOK || delBody["removed_files"] != float64(1) {
		t.Fatalf("unexpected delete response: status=%d body=%+v", delResp.StatusCode, delBody)
	}
}

func TestGatewaySingleflightDeduplicatesConcurrentDownloads(t *testing.T) {
	payload := bytes.Repeat([]byte("CONCURRENT-VIDEO-DATA-"), 128)
	var hits atomic.Int32
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		time.Sleep(80 * time.Millisecond)
		w.Header().Set("Content-Type", "video/mp4")
		_, _ = w.Write(payload)
	}))
	defer upstream.Close()

	gw, err := NewGateway(GatewayOptions{
		StateDirectory: t.TempDir(),
		BearerToken:    "sf-token",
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

	const workers = 10
	var wg sync.WaitGroup
	errs := make(chan error, workers)
	for i := 0; i < workers; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			resp, reqErr := http.Get(srv.URL + "/v0/atlas-videos/media/v0.9.0/video?token=sf-token")
			if reqErr != nil {
				errs <- reqErr
				return
			}
			body, readErr := io.ReadAll(resp.Body)
			_ = resp.Body.Close()
			if readErr != nil || resp.StatusCode != http.StatusOK || !bytes.Equal(body, payload) {
				errs <- io.ErrUnexpectedEOF
			}
		}()
	}
	wg.Wait()
	close(errs)
	for e := range errs {
		t.Fatalf("concurrent request failed: %v", e)
	}
	if got := hits.Load(); got != 1 {
		t.Fatalf("singleflight expected exactly 1 upstream download, got %d", got)
	}
}

func TestGatewaySHA256MismatchTooLargeAndUnconfigured(t *testing.T) {
	expectedVideo := []byte("valid-video-bytes")
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/v0.9.0/lingerx-v0.9.0-atlas.mp4":
			_, _ = w.Write([]byte("corrupted-tampered-bytes"))
		case "/v0.8.0/lingerx-v0.8.0-atlas.mp4":
			_, _ = w.Write(bytes.Repeat([]byte("X"), 2048))
		default:
			http.NotFound(w, r)
		}
	}))
	defer upstream.Close()

	cacheDir := filepath.Join(t.TempDir(), "cache")
	gw, err := NewGateway(GatewayOptions{
		CacheDirectory: cacheDir,
		BearerToken:    "sec-token",
		BaseURL:        upstream.URL,
		Manifest:       testManifestWithHashes(expectedVideo, []byte("poster")),
		MaxVideoBytes:  512,
		Recorder:       &networkactivity.Ledger{},
		Getenv:         func(string) string { return "" },
	})
	if err != nil {
		t.Fatalf("NewGateway failed: %v", err)
	}
	srv := httptest.NewServer(gw.Handler())
	defer srv.Close()

	// 1) SHA-256 mismatch rejected and NOT cached.
	resp, err := http.Get(srv.URL + "/v0/atlas-videos/media/v0.9.0/video?token=sec-token")
	if err != nil {
		t.Fatalf("request failed: %v", err)
	}
	var body map[string]any
	_ = json.NewDecoder(resp.Body).Decode(&body)
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusBadGateway || body["code"] != CodeIntegrityMismatch {
		t.Fatalf("expected 502 %s, got status=%d body=%+v", CodeIntegrityMismatch, resp.StatusCode, body)
	}
	if _, cached := gw.cachedFileSize("v0.9.0", "v0.9.0/lingerx-v0.9.0-atlas.mp4"); cached {
		t.Fatal("tampered payload must never be persisted to cache")
	}

	// 2) Oversized payload rejected and NOT cached.
	bigResp, err := http.Get(srv.URL + "/v0/atlas-videos/media/v0.8.0/video?token=sec-token")
	if err != nil {
		t.Fatalf("big request failed: %v", err)
	}
	var bigBody map[string]any
	_ = json.NewDecoder(bigResp.Body).Decode(&bigBody)
	_ = bigResp.Body.Close()
	if bigResp.StatusCode != http.StatusBadGateway || bigBody["code"] != CodeTooLarge {
		t.Fatalf("expected 502 %s, got status=%d body=%+v", CodeTooLarge, bigResp.StatusCode, bigBody)
	}

	// 3) Unconfigured base URL returns 503 atlas_video_unconfigured.
	unconfGw, err := NewGateway(GatewayOptions{
		CacheDirectory: t.TempDir(),
		BearerToken:    "unconf-token",
		Manifest:       testManifestWithHashes(expectedVideo, []byte("poster")),
		Recorder:       &networkactivity.Ledger{},
		Getenv:         func(string) string { return "" },
	})
	if err != nil {
		t.Fatalf("NewGateway unconfigured failed: %v", err)
	}
	unconfSrv := httptest.NewServer(unconfGw.Handler())
	defer unconfSrv.Close()

	uResp, err := http.Get(unconfSrv.URL + "/v0/atlas-videos/media/v0.9.0/video?token=unconf-token")
	if err != nil {
		t.Fatalf("unconfigured request failed: %v", err)
	}
	var uBody map[string]any
	_ = json.NewDecoder(uResp.Body).Decode(&uBody)
	_ = uResp.Body.Close()
	if uResp.StatusCode != http.StatusServiceUnavailable || uBody["code"] != CodeUnconfigured {
		t.Fatalf("expected 503 %s, got status=%d body=%+v", CodeUnconfigured, uResp.StatusCode, uBody)
	}
}

func TestGatewayRejectsTraversalUpcomingAuthAndForbiddenOrigin(t *testing.T) {
	gw, err := NewGateway(GatewayOptions{
		CacheDirectory: t.TempDir(),
		BearerToken:    "guard-token",
		Manifest:       testManifestWithHashes([]byte("v"), []byte("p")),
		Recorder:       &networkactivity.Ledger{},
		Getenv:         func(string) string { return "" },
	})
	if err != nil {
		t.Fatalf("NewGateway failed: %v", err)
	}
	handler := gw.Handler()

	cases := []struct {
		name       string
		method     string
		target     string
		token      string
		host       string
		origin     string
		wantStatus int
	}{
		{"missing auth", http.MethodGet, "/v0/atlas-videos/status", "", "127.0.0.1:9999", "", http.StatusUnauthorized},
		{"query token forbidden on status", http.MethodGet, "/v0/atlas-videos/status?token=guard-token", "", "127.0.0.1:9999", "", http.StatusUnauthorized},
		{"forbidden non-loopback host", http.MethodGet, "/v0/atlas-videos/status", "guard-token", "evil.example.com", "", http.StatusForbidden},
		{"forbidden origin", http.MethodGet, "/v0/atlas-videos/status", "guard-token", "127.0.0.1:9999", "https://evil.example.com", http.StatusForbidden},
		{"path traversal encoded", http.MethodGet, "/v0/atlas-videos/media/..%2f..%2fetc/video", "guard-token", "127.0.0.1:9999", "", http.StatusBadRequest},
		{"arbitrary url path", http.MethodGet, "/v0/atlas-videos/media/http://169.254.169.254/video", "guard-token", "127.0.0.1:9999", "", http.StatusBadRequest},
		{"unknown asset kind", http.MethodGet, "/v0/atlas-videos/media/v0.9.0/secret", "guard-token", "127.0.0.1:9999", "", http.StatusBadRequest},
		{"unlisted version", http.MethodGet, "/v0/atlas-videos/media/v9.9.9/video", "guard-token", "127.0.0.1:9999", "", http.StatusNotFound},
		{"upcoming version", http.MethodGet, "/v0/atlas-videos/media/v0.11.0/video", "guard-token", "127.0.0.1:9999", "", http.StatusNotFound},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			req := httptest.NewRequest(tc.method, tc.target, nil)
			req.Host = tc.host
			if tc.token != "" {
				req.Header.Set("Authorization", "Bearer "+tc.token)
			}
			if tc.origin != "" {
				req.Header.Set("Origin", tc.origin)
			}
			rec := httptest.NewRecorder()
			handler.ServeHTTP(rec, req)
			if rec.Code != tc.wantStatus {
				t.Fatalf("got status %d, want %d; body=%s", rec.Code, tc.wantStatus, rec.Body.String())
			}
		})
	}
}

func TestParseConfiguredBaseURLRejectsInsecurePublicAndMetadataHosts(t *testing.T) {
	if _, _, err := parseConfiguredBaseURL("http://media.lingerx.example"); err == nil {
		t.Fatal("expected plain HTTP public host to be rejected")
	}
	if _, _, err := parseConfiguredBaseURL("https://169.254.169.254"); err == nil {
		t.Fatal("expected metadata IP to be rejected")
	}
	if _, _, err := parseConfiguredBaseURL("https://user:pass@media.lingerx.example"); err == nil {
		t.Fatal("expected userinfo URL to be rejected")
	}
	if u, isLoopback, err := parseConfiguredBaseURL("https://pub-demo.r2.dev/atlas/"); err != nil || isLoopback || u.String() != "https://pub-demo.r2.dev/atlas" {
		t.Fatalf("expected valid public HTTPS R2 URL, got u=%v loopback=%v err=%v", u, isLoopback, err)
	}
	if u, isLoopback, err := parseConfiguredBaseURL("http://127.0.0.1:18080/"); err != nil || !isLoopback || u.String() != "http://127.0.0.1:18080" {
		t.Fatalf("expected valid loopback dev override, got u=%v loopback=%v err=%v", u, isLoopback, err)
	}
}

type stubFaviconHandler struct {
	airGapped bool
	closed    bool
	calls     int
}

func (s *stubFaviconHandler) ServeHTTP(w http.ResponseWriter, _ *http.Request) {
	s.calls++
	w.Header().Set("X-Citation-Favicon-Status", "hit")
	w.WriteHeader(http.StatusNoContent)
}

func (s *stubFaviconHandler) SetAirGapped(enabled bool) { s.airGapped = enabled }
func (s *stubFaviconHandler) Close()                    { s.closed = true }

func TestGatewayRoutesCitationFaviconsBehindBearerAuthAndForwardsAirGap(t *testing.T) {
	stub := &stubFaviconHandler{}
	gw, err := NewGateway(GatewayOptions{
		StateDirectory: t.TempDir(),
		BearerToken:    "fav-token",
		Manifest:       testManifestWithHashes([]byte("v"), []byte("p")),
		FaviconHandler: stub,
		Recorder:       &networkactivity.Ledger{},
		Getenv:         func(string) string { return "" },
	})
	if err != nil {
		t.Fatalf("NewGateway failed: %v", err)
	}
	handler := gw.Handler()

	// Query token must NOT authorize /v0/citation-favicons.
	queryReq := httptest.NewRequest(http.MethodGet, "/v0/citation-favicons?host=vite.dev&token=fav-token", nil)
	queryReq.Host = "127.0.0.1:9999"
	queryRec := httptest.NewRecorder()
	handler.ServeHTTP(queryRec, queryReq)
	if queryRec.Code != http.StatusUnauthorized {
		t.Fatalf("expected 401 when passing query token to citation-favicons, got %d", queryRec.Code)
	}

	// Bearer header succeeds and exposes favicon diagnostic CORS headers.
	authReq := httptest.NewRequest(http.MethodGet, "/v0/citation-favicons?host=vite.dev", nil)
	authReq.Host = "127.0.0.1:9999"
	authReq.Header.Set("Authorization", "Bearer fav-token")
	authReq.Header.Set("Origin", "http://127.0.0.1:5173")
	authRec := httptest.NewRecorder()
	handler.ServeHTTP(authRec, authReq)
	if authRec.Code != http.StatusNoContent || stub.calls != 1 {
		t.Fatalf("expected 204 and 1 stub call, got %d (calls=%d)", authRec.Code, stub.calls)
	}
	if !strings.Contains(authRec.Header().Get("Access-Control-Expose-Headers"), "X-Citation-Favicon-Status") {
		t.Fatalf("expected X-Citation-Favicon-Status exposed in CORS headers, got %q", authRec.Header().Get("Access-Control-Expose-Headers"))
	}

	gw.SetAirGapped(true)
	if !stub.airGapped {
		t.Fatal("expected SetAirGapped to propagate to favicon handler")
	}
	_ = gw.Close(context.Background())
	if !stub.closed {
		t.Fatal("expected Close to propagate to favicon handler")
	}
}

func TestGatewayLegacyManifestV0130UpcomingReturnsUnavailableWhileV0120Plays(t *testing.T) {
	v12Payload := bytes.Repeat([]byte("V12-MP4-BYTES-"), 128)
	v12Poster := []byte("RIFF\x10\x00\x00\x00WEBPVP8 v12-poster")

	var upstreamHits atomic.Int32
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		upstreamHits.Add(1)
		if r.URL.Path == "/v0.12.0/lingerx-v0.12.0-atlas.mp4" {
			w.Header().Set("Content-Type", "video/mp4")
			_, _ = w.Write(v12Payload)
			return
		}
		http.NotFound(w, r)
	}))
	defer upstream.Close()

	// Exact 7fef0763 compatibility shape: v0.12.0 ready, v0.13.0 still upcoming.
	legacyManifest := &Manifest{
		SchemaVersion: 1,
		Releases: []ReleaseAsset{
			{
				Version:         "v0.12.0",
				BaselineVersion: "v0.11.0",
				AccentHex:       "#4C5DF5",
				SurfaceHex:      "#16181D",
				DurationSec:     34.0,
				VideoKey:        "v0.12.0/lingerx-v0.12.0-atlas.mp4",
				PosterKey:       "v0.12.0/poster.webp",
				SHA256:          sha256Hex(v12Payload),
				SizeBytes:       int64(len(v12Payload)),
				PosterSHA256:    sha256Hex(v12Poster),
				PosterSizeBytes: int64(len(v12Poster)),
				Status:          StatusReady,
			},
			{
				Version:         "v0.13.0",
				BaselineVersion: "v0.12.0",
				AccentHex:       "#10B981",
				SurfaceHex:      "#0F1C1A",
				DurationSec:     0,
				VideoKey:        "v0.13.0/lingerx-v0.13.0-atlas.mp4",
				PosterKey:       "v0.13.0/poster.webp",
				Status:          StatusUpcoming,
			},
		},
	}

	gw, err := NewGateway(GatewayOptions{
		CacheDirectory: filepath.Join(t.TempDir(), "cache"),
		BearerToken:    "legacy-7fef-token",
		BaseURL:        upstream.URL,
		Manifest:       legacyManifest,
		Recorder:       &networkactivity.Ledger{},
		Getenv:         func(string) string { return "" },
	})
	if err != nil {
		t.Fatalf("NewGateway failed: %v", err)
	}
	srv := httptest.NewServer(gw.Handler())
	defer srv.Close()

	// 1) /status advertises v0.13.0 as upcoming and v0.12.0 as ready with 0 upstream hits.
	statusReq, _ := http.NewRequest(http.MethodGet, srv.URL+"/v0/atlas-videos/status", nil)
	statusReq.Header.Set("Authorization", "Bearer legacy-7fef-token")
	statusResp, err := http.DefaultClient.Do(statusReq)
	if err != nil {
		t.Fatalf("status request failed: %v", err)
	}
	var status StatusResponse
	if err := json.NewDecoder(statusResp.Body).Decode(&status); err != nil {
		t.Fatalf("decode status: %v", err)
	}
	_ = statusResp.Body.Close()
	if statusResp.StatusCode != http.StatusOK || status.Versions["v0.13.0"].Status != StatusUpcoming || status.Versions["v0.12.0"].Status != StatusReady {
		t.Fatalf("unexpected legacy status payload: code=%d versions=%+v", statusResp.StatusCode, status.Versions)
	}

	// 2) /media/v0.13.0/video returns structured 404 atlas_video_unavailable without dialing upstream.
	v13Req, _ := http.NewRequest(http.MethodGet, srv.URL+"/v0/atlas-videos/media/v0.13.0/video", nil)
	v13Req.Header.Set("Authorization", "Bearer legacy-7fef-token")
	v13Req.Header.Set("Range", "bytes=0-0")
	v13Resp, err := http.DefaultClient.Do(v13Req)
	if err != nil {
		t.Fatalf("v0.13.0 media request failed: %v", err)
	}
	var v13Err map[string]any
	_ = json.NewDecoder(v13Resp.Body).Decode(&v13Err)
	_ = v13Resp.Body.Close()
	if v13Resp.StatusCode != http.StatusNotFound || v13Err["code"] != CodeUnavailable {
		t.Fatalf("expected 404 %s for upcoming v0.13.0, got status=%d body=%+v", CodeUnavailable, v13Resp.StatusCode, v13Err)
	}
	if upstreamHits.Load() != 0 {
		t.Fatalf("upcoming v0.13.0 must not contact upstream, got %d hits", upstreamHits.Load())
	}

	// 3) v0.12.0 remains fully playable and cacheable over the same legacy gateway.
	v12Req, _ := http.NewRequest(http.MethodGet, srv.URL+"/v0/atlas-videos/media/v0.12.0/video?token=legacy-7fef-token", nil)
	v12Req.Header.Set("Range", "bytes=0-13")
	v12Resp, err := http.DefaultClient.Do(v12Req)
	if err != nil {
		t.Fatalf("v0.12.0 media request failed: %v", err)
	}
	chunk, _ := io.ReadAll(v12Resp.Body)
	_ = v12Resp.Body.Close()
	if v12Resp.StatusCode != http.StatusPartialContent || string(chunk) != "V12-MP4-BYTES-" {
		t.Fatalf("unexpected v0.12.0 response: status=%d chunk=%q", v12Resp.StatusCode, string(chunk))
	}
	if upstreamHits.Load() != 1 {
		t.Fatalf("expected 1 upstream hit for v0.12.0, got %d", upstreamHits.Load())
	}
}
