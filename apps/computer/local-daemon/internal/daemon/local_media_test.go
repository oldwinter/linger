package daemon

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels/multimodal"
	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

var testPNGBytes = []byte{
	0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A,
	0x00, 0x00, 0x00, 0x0D, 0x49, 0x48, 0x44, 0x52,
	0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
	0x08, 0x06, 0x00, 0x00, 0x00, 0x1F, 0x15, 0xC4,
	0x89, 0x00, 0x00, 0x00, 0x0A, 0x49, 0x44, 0x41,
	0x54, 0x78, 0x9C, 0x63, 0x00, 0x01, 0x00, 0x00,
	0x05, 0x00, 0x01, 0x0D, 0x0A, 0x2D, 0xB4, 0x00,
	0x00, 0x00, 0x00, 0x49, 0x45, 0x4E, 0x44, 0xAE,
	0x42, 0x60, 0x82,
}

func TestLocalMediaGatewayEndToEndWithMockMFlux(t *testing.T) {
	t.Parallel()
	mockMFlux := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/v1/images/generations":
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"data": []map[string]string{
					{"b64_json": base64.StdEncoding.EncodeToString(testPNGBytes)},
				},
			})
		case "/v1/images/edits":
			if err := r.ParseMultipartForm(4 << 20); err != nil {
				http.Error(w, err.Error(), http.StatusBadRequest)
				return
			}
			f, _, err := r.FormFile("image")
			if err != nil {
				http.Error(w, "missing image", http.StatusBadRequest)
				return
			}
			_, _ = io.ReadAll(f)
			_ = f.Close()
			w.Header().Set("Content-Type", "image/png")
			_, _ = w.Write(testPNGBytes)
		default:
			http.NotFound(w, r)
		}
	}))
	defer mockMFlux.Close()

	arbiter := multimodal.NewMemoryArbiter(multimodal.ArbiterConfig{
		HostTotalMemoryBytes: 24 << 30,
		PinnedBytes:          multimodal.DefaultPinnedReserveBytes,
	})
	mflux, err := multimodal.NewMFluxAdapter(multimodal.MFluxConfig{
		BaseURL:    mockMFlux.URL,
		HTTPClient: mockMFlux.Client(),
		Arbiter:    arbiter,
	})
	if err != nil {
		t.Fatalf("NewMFluxAdapter: %v", err)
	}

	stateDir := t.TempDir()
	svc, err := NewLocalMediaService(LocalMediaOptions{
		Arbiter:        arbiter,
		MFlux:          mflux,
		StateDirectory: stateDir,
		MaxCachedBytes: 256,
	})
	if err != nil {
		t.Fatalf("NewLocalMediaService: %v", err)
	}
	if err := svc.Start(); err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer func() {
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		_ = svc.Close(ctx)
	}()

	descPath := filepath.Join(stateDir, localMediaGatewayDirName, localMediaGatewayFileName)
	rawDesc, err := os.ReadFile(descPath)
	if err != nil {
		t.Fatalf("read gateway descriptor: %v", err)
	}
	var desc LocalMediaGatewayDescriptor
	if err := json.Unmarshal(rawDesc, &desc); err != nil {
		t.Fatalf("decode gateway descriptor: %v", err)
	}
	if desc.URL != svc.GatewayURL() || desc.Token != svc.BearerToken() || desc.Token == "" {
		t.Fatalf("unexpected gateway descriptor: %+v", desc)
	}

	client := &http.Client{Timeout: 5 * time.Second}

	// Unauthenticated request must fail with 401.
	resp, err := client.Get(desc.URL + "/v1/local-media/models")
	if err != nil {
		t.Fatalf("unauth models GET: %v", err)
	}
	_, _ = io.Copy(io.Discard, resp.Body)
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("unauth status = %d, want 401", resp.StatusCode)
	}

	// Authenticated models query succeeds.
	req, _ := http.NewRequestWithContext(t.Context(), http.MethodGet, desc.URL+"/v1/local-media/models", nil)
	req.Header.Set("Authorization", "Bearer "+desc.Token)
	resp, err = client.Do(req)
	if err != nil {
		t.Fatalf("models GET: %v", err)
	}
	_, _ = io.Copy(io.Discard, resp.Body)
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("models status = %d, want 200", resp.StatusCode)
	}

	// JSON generation succeeds and returns artifact_id without raw image bytes in control frames.
	genPayload := []byte(`{"model":"z-image-turbo","prompt":"minimalist sunset logo","width":1024,"height":1024}`)
	genReq, _ := http.NewRequestWithContext(t.Context(), http.MethodPost, desc.URL+"/v1/local-media/images/generations", bytes.NewReader(genPayload))
	genReq.Header.Set("Authorization", "Bearer "+desc.Token)
	genReq.Header.Set("Content-Type", "application/json")
	genResp, err := client.Do(genReq)
	if err != nil {
		t.Fatalf("generate POST: %v", err)
	}
	if genResp.StatusCode != http.StatusOK {
		body, _ := io.ReadAll(genResp.Body)
		_ = genResp.Body.Close()
		t.Fatalf("generate status = %d body=%s", genResp.StatusCode, string(body))
	}
	var job LocalMediaJobRecord
	decodeErr := json.NewDecoder(genResp.Body).Decode(&job)
	_ = genResp.Body.Close()
	if decodeErr != nil {
		t.Fatalf("decode generate job: %v", decodeErr)
	}
	if job.Status != "completed" || job.ArtifactID == "" || job.RequestID == "" || job.Model != multimodal.PresetZImageTurboID {
		t.Fatalf("unexpected job record: %+v", job)
	}

	// Job lookup returns the stored job record.
	jobReq, _ := http.NewRequestWithContext(t.Context(), http.MethodGet, desc.URL+"/v1/local-media/jobs/"+job.RequestID, nil)
	jobReq.Header.Set("Authorization", "Bearer "+desc.Token)
	jobResp, err := client.Do(jobReq)
	if err != nil {
		t.Fatalf("job GET: %v", err)
	}
	_, _ = io.Copy(io.Discard, jobResp.Body)
	_ = jobResp.Body.Close()
	if jobResp.StatusCode != http.StatusOK {
		t.Fatalf("job GET status = %d, want 200", jobResp.StatusCode)
	}

	// Artifact download returns exact PNG bytes with nosniff + no-store headers.
	artReq, _ := http.NewRequestWithContext(t.Context(), http.MethodGet, desc.URL+"/v1/local-media/artifacts/"+job.ArtifactID, nil)
	artReq.Header.Set("Authorization", "Bearer "+desc.Token)
	artResp, err := client.Do(artReq)
	if err != nil {
		t.Fatalf("artifact GET: %v", err)
	}
	gotBytes, _ := io.ReadAll(artResp.Body)
	_ = artResp.Body.Close()
	if artResp.StatusCode != http.StatusOK || !bytes.Equal(gotBytes, testPNGBytes) {
		t.Fatalf("artifact status=%d len=%d, want 200 len=%d", artResp.StatusCode, len(gotBytes), len(testPNGBytes))
	}
	if artResp.Header.Get("X-Content-Type-Options") != "nosniff" {
		t.Fatalf("expected nosniff header, got %q", artResp.Header.Get("X-Content-Type-Options"))
	}

	// Multipart edit request with flux2-klein-4b also succeeds.
	var mp bytes.Buffer
	mw := multipart.NewWriter(&mp)
	_ = mw.WriteField("model", multimodal.PresetFlux2Klein4BID)
	_ = mw.WriteField("prompt", "recolor warm gold")
	part, _ := mw.CreateFormFile("image", "source.png")
	_, _ = part.Write(testPNGBytes)
	_ = mw.Close()

	editReq, _ := http.NewRequestWithContext(t.Context(), http.MethodPost, desc.URL+"/v1/local-media/images/generations", &mp)
	editReq.Header.Set("Authorization", "Bearer "+desc.Token)
	editReq.Header.Set("Content-Type", mw.FormDataContentType())
	editResp, err := client.Do(editReq)
	if err != nil {
		t.Fatalf("multipart edit POST: %v", err)
	}
	_, _ = io.Copy(io.Discard, editResp.Body)
	_ = editResp.Body.Close()
	if editResp.StatusCode != http.StatusOK {
		t.Fatalf("multipart edit status = %d, want 200", editResp.StatusCode)
	}
	client.CloseIdleConnections()

	// LocalAiController exposes lightweight local_media_status & local_media_models.
	ctrl := NewLocalAiController("comp-1")
	ctrl.SetLocalMedia(svc)
	statusMap, err := ctrl.Execute("local_media_status", nil)
	if err != nil {
		t.Fatalf("local_media_status: %v", err)
	}
	if avail, _ := statusMap["available"].(bool); !avail {
		t.Fatalf("expected local_media_status available=true, got %+v", statusMap)
	}

	// Close removes gateway.json cleanly.
	closeCtx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	if err := svc.Close(closeCtx); err != nil {
		t.Fatalf("Close: %v", err)
	}
	if _, err := os.Stat(descPath); !os.IsNotExist(err) {
		t.Fatalf("expected gateway.json removed on Close, stat err=%v", err)
	}
}

func TestLocalMediaServiceRejectsNonLoopbackBind(t *testing.T) {
	t.Parallel()
	if _, err := NewLocalMediaService(LocalMediaOptions{
		ListenAddress: "0.0.0.0:19999",
	}); err == nil {
		t.Fatal("expected non-loopback bind address to be rejected")
	}
}

var testMP4Bytes = []byte{
	0x00, 0x00, 0x00, 0x18,
	'f', 't', 'y', 'p',
	'i', 's', 'o', 'm',
	0x00, 0x00, 0x02, 0x00,
	'i', 's', 'o', 'm', 'm', 'p', '4', '1',
	0x00, 0x00, 0x00, 0x0C,
	'm', 'o', 'o', 'v',
	0x00, 0x00, 0x00, 0x01,
	0x00, 0x00, 0x00, 0x0C,
	'm', 'd', 'a', 't',
	0x01, 0x02, 0x03, 0x04,
}

func TestLocalMediaAsyncVideoGenerationLifecycleAnd14BGuard(t *testing.T) {
	t.Parallel()
	mockWan := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/v1/videos/generations" {
			http.NotFound(w, r)
			return
		}
		time.Sleep(30 * time.Millisecond)
		w.Header().Set("Content-Type", "video/mp4")
		_, _ = w.Write(testMP4Bytes)
	}))
	defer mockWan.Close()

	arbiter := multimodal.NewMemoryArbiter(multimodal.ArbiterConfig{
		HostTotalMemoryBytes: 24 << 30,
		PinnedBytes:          multimodal.DefaultPinnedReserveBytes,
	})
	wan, err := multimodal.NewWanVideoAdapter(multimodal.WanVideoConfig{
		BaseURL:    mockWan.URL,
		HTTPClient: mockWan.Client(),
		Arbiter:    arbiter,
	})
	if err != nil {
		t.Fatalf("NewWanVideoAdapter: %v", err)
	}

	svc, err := NewLocalMediaService(LocalMediaOptions{
		Arbiter:        arbiter,
		WanVideo:       wan,
		StateDirectory: t.TempDir(),
	})
	if err != nil {
		t.Fatalf("NewLocalMediaService: %v", err)
	}
	if err := svc.Start(); err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer func() {
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		_ = svc.Close(ctx)
	}()

	client := &http.Client{Timeout: 5 * time.Second}

	// 14B OOM video model must be rejected synchronously with 409 MEMORY_BUDGET_EXCEEDED.
	oomReq, _ := http.NewRequestWithContext(
		t.Context(),
		http.MethodPost,
		svc.GatewayURL()+"/v1/local-media/videos/generations",
		bytes.NewReader([]byte(`{"model":"wan2.1-t2v-14b","prompt":"snowy pine forest"}`)),
	)
	oomReq.Header.Set("Authorization", "Bearer "+svc.BearerToken())
	oomReq.Header.Set("Content-Type", "application/json")
	oomResp, err := client.Do(oomReq)
	if err != nil {
		t.Fatalf("14b video POST: %v", err)
	}
	_ = oomResp.Body.Close()
	if oomResp.StatusCode != http.StatusConflict {
		t.Fatalf("14b video status = %d, want 409", oomResp.StatusCode)
	}

	// Valid Wan2.1-T2V-1.3B job returns 202 Accepted asynchronously.
	genReq, _ := http.NewRequestWithContext(
		t.Context(),
		http.MethodPost,
		svc.GatewayURL()+"/v1/local-media/videos/generations",
		bytes.NewReader([]byte(`{"model":"wan2.1-t2v-1.3b","prompt":"snowy pine forest","duration_seconds":2}`)),
	)
	genReq.Header.Set("Authorization", "Bearer "+svc.BearerToken())
	genReq.Header.Set("Content-Type", "application/json")
	genResp, err := client.Do(genReq)
	if err != nil {
		t.Fatalf("video POST: %v", err)
	}
	var queued LocalMediaJobRecord
	if err := json.NewDecoder(genResp.Body).Decode(&queued); err != nil {
		t.Fatalf("decode queued video job: %v", err)
	}
	_ = genResp.Body.Close()
	if genResp.StatusCode != http.StatusAccepted || queued.RequestID == "" || queued.Status != "queued" || queued.ArbiterStrategy != multimodal.StrategyExclusiveLease {
		t.Fatalf("unexpected async video response status=%d job=%+v", genResp.StatusCode, queued)
	}

	// Poll GET /v1/local-media/jobs/{id} until completed.
	var completed LocalMediaJobRecord
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		pollReq, _ := http.NewRequestWithContext(t.Context(), http.MethodGet, svc.GatewayURL()+"/v1/local-media/jobs/"+queued.RequestID, nil)
		pollReq.Header.Set("Authorization", "Bearer "+svc.BearerToken())
		pollResp, err := client.Do(pollReq)
		if err != nil {
			t.Fatalf("poll video job: %v", err)
		}
		_ = json.NewDecoder(pollResp.Body).Decode(&completed)
		_ = pollResp.Body.Close()
		if completed.Status == "completed" {
			break
		}
		if completed.Status == "failed" {
			t.Fatalf("video job failed unexpectedly: %+v", completed)
		}
		time.Sleep(15 * time.Millisecond)
	}
	if completed.Status != "completed" || completed.ArtifactID == "" || completed.ContentType != "video/mp4" {
		t.Fatalf("expected completed video job with artifact_id, got %+v", completed)
	}

	// Download generated MP4 bytes via artifact endpoint.
	artReq, _ := http.NewRequestWithContext(t.Context(), http.MethodGet, svc.GatewayURL()+"/v1/local-media/artifacts/"+completed.ArtifactID, nil)
	artReq.Header.Set("Authorization", "Bearer "+svc.BearerToken())
	artResp, err := client.Do(artReq)
	if err != nil {
		t.Fatalf("video artifact GET: %v", err)
	}
	got, _ := io.ReadAll(artResp.Body)
	_ = artResp.Body.Close()
	if artResp.StatusCode != http.StatusOK || !bytes.Equal(got, testMP4Bytes) {
		t.Fatalf("video artifact status=%d len=%d", artResp.StatusCode, len(got))
	}
}

func TestLocalMediaGatewaySecurityBoundaries(t *testing.T) {
	t.Parallel()
	// 1. Refuse symlinked local-media state directory on Start.
	outsideDir := t.TempDir()
	symlinkStateDir := t.TempDir()
	if err := os.Symlink(outsideDir, filepath.Join(symlinkStateDir, localMediaGatewayDirName)); err != nil {
		t.Fatalf("symlink: %v", err)
	}
	symlinkSvc, err := NewLocalMediaService(LocalMediaOptions{
		StateDirectory: symlinkStateDir,
	})
	if err != nil {
		t.Fatalf("NewLocalMediaService symlink: %v", err)
	}
	if err := symlinkSvc.Start(); err == nil {
		_ = symlinkSvc.Close(context.Background())
		t.Fatal("expected Start() to refuse symlinked local-media directory")
	}
	if _, statErr := os.Stat(filepath.Join(outsideDir, localMediaGatewayFileName)); !os.IsNotExist(statErr) {
		t.Fatalf("gateway.json must not be written through symlink, statErr=%v", statErr)
	}

	// 2. Host/Origin DNS-rebinding & CSRF guard, multipart part-flood cap, and async video queue 429 cap.
	releaseVideo := make(chan struct{})
	mockWan := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		select {
		case <-releaseVideo:
		case <-r.Context().Done():
			return
		}
		w.Header().Set("Content-Type", "video/mp4")
		_, _ = w.Write(testMP4Bytes)
	}))
	defer mockWan.Close()

	wan, err := multimodal.NewWanVideoAdapter(multimodal.WanVideoConfig{
		BaseURL:    mockWan.URL,
		HTTPClient: mockWan.Client(),
	})
	if err != nil {
		t.Fatalf("NewWanVideoAdapter: %v", err)
	}
	svc, err := NewLocalMediaService(LocalMediaOptions{
		WanVideo:            wan,
		StateDirectory:      t.TempDir(),
		MaxPendingVideoJobs: 1,
	})
	if err != nil {
		t.Fatalf("NewLocalMediaService: %v", err)
	}
	if err := svc.Start(); err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer func() {
		close(releaseVideo)
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		_ = svc.Close(ctx)
	}()

	client := &http.Client{Timeout: 5 * time.Second}

	// Cross-origin Origin header -> 403.
	originReq, _ := http.NewRequestWithContext(t.Context(), http.MethodGet, svc.GatewayURL()+"/v1/local-media/models", nil)
	originReq.Header.Set("Authorization", "Bearer "+svc.BearerToken())
	originReq.Header.Set("Origin", "https://evil.example")
	originResp, err := client.Do(originReq)
	if err != nil {
		t.Fatalf("origin request: %v", err)
	}
	_ = originResp.Body.Close()
	if originResp.StatusCode != http.StatusForbidden {
		t.Fatalf("cross-origin status = %d, want 403", originResp.StatusCode)
	}

	// Non-loopback Host header (DNS rebinding) -> 403.
	hostReq, _ := http.NewRequestWithContext(t.Context(), http.MethodGet, svc.GatewayURL()+"/v1/local-media/models", nil)
	hostReq.Host = "evil.example:8080"
	hostReq.Header.Set("Authorization", "Bearer "+svc.BearerToken())
	hostResp, err := client.Do(hostReq)
	if err != nil {
		t.Fatalf("host request: %v", err)
	}
	_ = hostResp.Body.Close()
	if hostResp.StatusCode != http.StatusForbidden {
		t.Fatalf("non-loopback Host status = %d, want 403", hostResp.StatusCode)
	}

	// Multipart part-flood (>32 parts) -> 400.
	var floodBuf bytes.Buffer
	mw := multipart.NewWriter(&floodBuf)
	for range localMediaMaxMultipartParts + 2 {
		_ = mw.WriteField("extra", "x")
	}
	_ = mw.Close()
	floodReq, _ := http.NewRequestWithContext(t.Context(), http.MethodPost, svc.GatewayURL()+"/v1/local-media/images/generations", &floodBuf)
	floodReq.Header.Set("Authorization", "Bearer "+svc.BearerToken())
	floodReq.Header.Set("Content-Type", mw.FormDataContentType())
	floodResp, err := client.Do(floodReq)
	if err != nil {
		t.Fatalf("flood request: %v", err)
	}
	_ = floodResp.Body.Close()
	if floodResp.StatusCode != http.StatusBadRequest {
		t.Fatalf("multipart flood status = %d, want 400", floodResp.StatusCode)
	}

	// Async video queue cap (MaxPendingVideoJobs=1): first succeeds (202), second returns 429 LOCAL_MEDIA_BUSY.
	firstVidReq, _ := http.NewRequestWithContext(
		t.Context(),
		http.MethodPost,
		svc.GatewayURL()+"/v1/local-media/videos/generations",
		bytes.NewReader([]byte(`{"model":"wan2.1-t2v-1.3b","prompt":"snowy cedar"}`)),
	)
	firstVidReq.Header.Set("Authorization", "Bearer "+svc.BearerToken())
	firstVidReq.Header.Set("Content-Type", "application/json")
	firstVidResp, err := client.Do(firstVidReq)
	if err != nil {
		t.Fatalf("first video request: %v", err)
	}
	_ = firstVidResp.Body.Close()
	if firstVidResp.StatusCode != http.StatusAccepted {
		t.Fatalf("first video status = %d, want 202", firstVidResp.StatusCode)
	}

	secondVidReq, _ := http.NewRequestWithContext(
		t.Context(),
		http.MethodPost,
		svc.GatewayURL()+"/v1/local-media/videos/generations",
		bytes.NewReader([]byte(`{"model":"wan2.1-t2v-1.3b","prompt":"another video"}`)),
	)
	secondVidReq.Header.Set("Authorization", "Bearer "+svc.BearerToken())
	secondVidReq.Header.Set("Content-Type", "application/json")
	secondVidResp, err := client.Do(secondVidReq)
	if err != nil {
		t.Fatalf("second video request: %v", err)
	}
	_ = secondVidResp.Body.Close()
	if secondVidResp.StatusCode != http.StatusTooManyRequests {
		t.Fatalf("second video status = %d, want 429", secondVidResp.StatusCode)
	}
}

func TestResolveDefaultLocalMediaDiscoversHomeLocalBinWithoutPath(t *testing.T) {
	fakeHome := t.TempDir()
	localBin := filepath.Join(fakeHome, ".local", "bin")
	if err := os.MkdirAll(localBin, 0o755); err != nil {
		t.Fatalf("mkdir .local/bin: %v", err)
	}
	suffix := ""
	if runtime.GOOS == "windows" {
		suffix = ".exe"
	}
	for _, name := range []string{
		multimodal.MFluxFlux2CLI,
		multimodal.MFluxFlux2EditCLI,
		multimodal.MFluxZImageTurboCLI,
		multimodal.WanVideoGenerateCLI,
	} {
		binPath := filepath.Join(localBin, name+suffix)
		if err := os.WriteFile(binPath, []byte("#!/bin/sh\nexit 0\n"), 0o755); err != nil {
			t.Fatalf("write stub %s: %v", name, err)
		}
	}
	t.Setenv("HOME", fakeHome)
	t.Setenv("USERPROFILE", fakeHome)
	t.Setenv("PATH", t.TempDir())
	t.Setenv("LINGER_LOCAL_MEDIA_MFLUX_BIN", "")
	t.Setenv("LINGER_LOCAL_MEDIA_WAN_BIN", "")

	svc := resolveDefaultLocalMedia(nil, t.TempDir(), nil)
	if svc == nil {
		t.Fatal("expected resolveDefaultLocalMedia to return a service")
	}
	defer func() {
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		_ = svc.Close(ctx)
	}()

	payload := svc.StatusPayload()
	if installed, _ := payload["installed"].(bool); !installed {
		t.Fatalf("expected mflux installed=true via ~/.local/bin fallback, got %+v", payload)
	}
	avail, _ := payload["preset_availability"].(map[string]bool)
	if !avail[multimodal.PresetFlux2Klein4BID] || !avail[multimodal.PresetFlux2Klein4BID+":edit"] || !avail[multimodal.PresetZImageTurboID] {
		t.Fatalf("expected all mflux presets available via ~/.local/bin, got %+v", avail)
	}
	videoMap, _ := payload["video"].(map[string]any)
	if videoInstalled, _ := videoMap["installed"].(bool); !videoInstalled {
		t.Fatalf("expected Wan2.1 video installed=true via ~/.local/bin fallback, got %+v", videoMap)
	}
}

func TestLocalMediaManageActionViaLocalAiController(t *testing.T) {
	t.Parallel()
	stateDir := t.TempDir()
	homeDir := t.TempDir()
	var omlxRunning bool
	var omlxActions []string

	mgr, err := multimodal.NewManager(multimodal.ManagerConfig{
		StateDirectory:           stateDir,
		HomeDirectory:            homeDir,
		AllowUnsupportedPlatform: true,
	})
	if err != nil {
		t.Fatalf("NewManager: %v", err)
	}
	svc, err := NewLocalMediaService(LocalMediaOptions{
		StateDirectory: stateDir,
		Manager:        mgr,
	})
	if err != nil {
		t.Fatalf("NewLocalMediaService: %v", err)
	}
	defer func() {
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		_ = svc.Close(ctx)
	}()

	svc.SetOMLXController(
		func() bool { return omlxRunning },
		func(_ context.Context, action string) error {
			omlxActions = append(omlxActions, action)
			switch action {
			case "start":
				omlxRunning = true
			case "stop":
				omlxRunning = false
			}
			return nil
		},
	)

	ctrl := NewLocalAiController("comp-test")
	ctrl.SetLocalMedia(svc)

	statusMap, err := ctrl.Execute("local_media_status", nil)
	if err != nil {
		t.Fatalf("local_media_status: %v", err)
	}
	if managed, _ := statusMap["management_available"].(bool); !managed {
		t.Fatalf("expected management_available=true, got %+v", statusMap)
	}
	engines, ok := statusMap["managed_engines"].([]multimodal.ManagedEngineStatus)
	if !ok || len(engines) != 6 {
		t.Fatalf("expected 6 managed engines, got %T %+v", statusMap["managed_engines"], statusMap["managed_engines"])
	}
	models, ok := statusMap["managed_models"].([]multimodal.ManagedModelStatus)
	if !ok || len(models) != 14 {
		t.Fatalf("expected 14 managed models, got %T %+v", statusMap["managed_models"], statusMap["managed_models"])
	}

	startRes, err := ctrl.Execute("local_media_manage", json.RawMessage(`{"target_type":"engine","target_id":"omlx","action":"start"}`))
	if err != nil {
		t.Fatalf("local_media_manage start: %v", err)
	}
	if accepted, _ := startRes["accepted"].(bool); !accepted || !omlxRunning {
		t.Fatalf("expected start accepted and omlxRunning=true, got res=%+v running=%v", startRes, omlxRunning)
	}

	if _, err := ctrl.Execute("local_media_manage", json.RawMessage(`{"target_type":"model","target_id":"wan2.1-14b","action":"download"}`)); err == nil {
		t.Fatal("expected unsupported 14B model action to be rejected")
	}
	if len(omlxActions) != 1 || omlxActions[0] != "start" {
		t.Fatalf("unexpected omlx actions: %+v", omlxActions)
	}
}

func TestLocalMediaServiceAudioLeaseDedupStrictCancelAndHubAirgapCode(t *testing.T) {
	t.Parallel()
	stateDir := t.TempDir()
	arb := multimodal.NewMemoryArbiter(multimodal.ArbiterConfig{
		HostTotalMemoryBytes: 24 << 30,
		SafeBudgetBytes:      16 << 30,
		PinnedBytes:          1 << 30,
	})
	svc, err := NewLocalMediaService(LocalMediaOptions{
		Arbiter:        arb,
		StateDirectory: stateDir,
	})
	if err != nil {
		t.Fatalf("NewLocalMediaService: %v", err)
	}
	if err := svc.Start(); err != nil {
		t.Fatalf("Start: %v", err)
	}
	t.Cleanup(func() { _ = svc.Close(context.Background()) })

	// 1. P1-6: Active MLX Audio lease + audioMemoryProbe MUST NOT double count!
	const qwenAsrBytes uint64 = 3_400_000_000
	svc.SetAudioMemoryProbe(func() (uint64, []string) {
		return qwenAsrBytes, []string{multimodal.ModelIDQwen3ASR8Bit}
	})
	lease, err := arb.Acquire(context.Background(), multimodal.LeaseRequest{
		Modality:           multimodal.ModalityAudio,
		ModelID:            multimodal.ModelIDQwen3ASR8Bit,
		EstimatedPeakBytes: qwenAsrBytes,
	})
	if err != nil {
		t.Fatalf("Acquire audio lease: %v", err)
	}
	defer lease.Release()

	payload := svc.StatusPayloadContext(context.Background())
	gotArb, ok := payload["arbiter"].(multimodal.ArbiterStatus)
	if !ok {
		t.Fatalf("expected multimodal.ArbiterStatus, got %T", payload["arbiter"])
	}
	if gotArb.AudioResidentBytes != qwenAsrBytes || gotArb.ActiveMultimodalBytes != 0 || !gotArb.ResidentMemoryEstimated {
		t.Fatalf("expected single-counted AudioResidentBytes=%d ActiveMultimodalBytes=0 ResidentMemoryEstimated=true, got %+v", qwenAsrBytes, gotArb)
	}

	// 2. P1-1: Unknown JSON fields in RemoveCustomModel fail closed with INVALID_REQUEST.
	if _, err := svc.RemoveCustomModel(context.Background(), json.RawMessage(`{"model_id":"custom-demo-id","bogus_cancel_typo":true}`)); err == nil {
		t.Fatal("expected unknown field in RemoveCustomModel payload to fail closed")
	}
}

func TestLocalAiControllerOperationIDDeduplicationAndSeqSafety(t *testing.T) {
	t.Parallel()
	stateDir := t.TempDir()
	ctrl := NewLocalAiController("comp-idem")
	ctrl.SetStateDir(stateDir)

	var accelChangeCount int
	var accelValues []bool
	ctrl.SetOnHardwareAccelChange(func(enabled bool) {
		accelChangeCount++
		accelValues = append(accelValues, enabled)
	})

	// 1. op1 sets enabled=false with seq=100; exact replay with same operation_id returns cached result with 0 extra hook invocations.
	rawOp1 := json.RawMessage(`{"enabled":false,"seq":100,"operation_id":"op-daemon-1"}`)
	res1, err := ctrl.Execute("hardware_accel_set", rawOp1)
	if err != nil {
		t.Fatalf("op1 first execute: %v", err)
	}
	if enabled, _ := res1["enabled"].(bool); enabled {
		t.Fatalf("expected enabled=false, got %+v", res1)
	}
	res1Replay, err := ctrl.Execute("hardware_accel_set", rawOp1)
	if err != nil {
		t.Fatalf("op1 replay execute: %v", err)
	}
	if enabled, _ := res1Replay["enabled"].(bool); enabled {
		t.Fatalf("expected cached enabled=false, got %+v", res1Replay)
	}
	if accelChangeCount != 1 {
		t.Fatalf("expected exactly 1 hardware accel change callback for deduplicated op1, got %d", accelChangeCount)
	}

	// 2. Same operation_id with different params MUST fail closed with conflict.
	if _, err := ctrl.Execute("hardware_accel_set", json.RawMessage(`{"enabled":true,"seq":100,"operation_id":"op-daemon-1"}`)); err == nil {
		t.Fatal("expected idempotency conflict for same operation_id with different enabled value")
	}

	// 3. op2 sets enabled=true with seq=200 -> replaying stale op1 (seq=100) MUST NOT overwrite disk or fire false callback!
	res2, err := ctrl.Execute("hardware_accel_set", json.RawMessage(`{"enabled":true,"seq":200,"operation_id":"op-daemon-2"}`))
	if err != nil {
		t.Fatalf("op2 execute: %v", err)
	}
	if enabled, _ := res2["enabled"].(bool); !enabled {
		t.Fatalf("expected enabled=true, got %+v", res2)
	}
	_, err = ctrl.Execute("hardware_accel_set", rawOp1)
	if err != nil {
		t.Fatalf("op1 stale replay execute: %v", err)
	}
	persisted := multimodal.GetHardwareAccel(stateDir)
	if !persisted.Enabled || persisted.Seq != 200 {
		t.Fatalf("stale op1 replay clobbered newer state! got %+v", persisted)
	}
	if len(accelValues) != 2 || accelValues[0] != false || accelValues[1] != true {
		t.Fatalf("unexpected callback sequence: %v", accelValues)
	}
}

func TestP1_9DaemonCacheCapacityProtectsRemoveReceiptsAndCapsConcurrentFlood(t *testing.T) {
	t.Parallel()
	// 1. Exact TestR3DaemonAtCapacity reproduction:
	// Record a destructive remove receipt ("confirm-1"), fill cache to 512 AND
	// add 20 more non-protected entries -> replaying "confirm-1" MUST hit cached
	// receipt without re-executing destructive deletion!
	var clockMu sync.Mutex
	now := time.Date(2026, 12, 22, 10, 0, 0, 0, time.UTC)
	cache := &daemonOpIdempotencyCache{
		now: func() time.Time {
			clockMu.Lock()
			defer clockMu.Unlock()
			return now
		},
	}

	var removeExecutions atomic.Int32
	removePayload := multimodal.CustomModelRemoveRequest{
		ModelID: "custom-demo",
		Mode:    "remove",
	}
	resRm, err := cache.Execute(context.Background(), "local_custom_models_remove", "confirm-1", removePayload, func() (map[string]any, error) {
		removeExecutions.Add(1)
		return map[string]any{"id": "custom-demo", "removed": true, "deleted_files": true}, nil
	})
	if err != nil || resRm["removed"] != true {
		t.Fatalf("initial confirm-1 remove failed: res=%+v err=%v", resRm, err)
	}

	// Fill remaining 511 slots + 25 overflow non-protected entries (total 536 sequential ops).
	for i := 0; i < daemonOpIdemMaxEntries+24; i++ {
		_, fillErr := cache.Execute(context.Background(), "hardware_accel_set", fmt.Sprintf("fill-%d", i), map[string]any{"enabled": true, "seq": i + 1}, func() (map[string]any, error) {
			return map[string]any{"enabled": true, "seq": i + 1}, nil
		})
		if fillErr != nil {
			t.Fatalf("fill #%d failed: %v", i, fillErr)
		}
	}

	cache.mu.Lock()
	if len(cache.entries) > daemonOpIdemMaxEntries {
		t.Fatalf("cache exceeded maxEntries: %d > %d", len(cache.entries), daemonOpIdemMaxEntries)
	}
	cache.mu.Unlock()

	// Replay confirm-1: MUST hit protected remove receipt and NEVER execute callback a second time!
	resRmReplay, err := cache.Execute(context.Background(), "local_custom_models_remove", "confirm-1", removePayload, func() (map[string]any, error) {
		removeExecutions.Add(1)
		return map[string]any{"id": "custom-demo", "removed": true, "deleted_files": true}, nil
	})
	if err != nil || resRmReplay["removed"] != true {
		t.Fatalf("confirm-1 replay at capacity failed: res=%+v err=%v", resRmReplay, err)
	}
	if got := removeExecutions.Load(); got != 1 {
		t.Fatalf("confirm-1 was evicted at capacity and re-executed destructive remove! executions=%d", got)
	}

	// 2. Exact TestR3DaemonFlood: 532 concurrent distinct IDs MUST stay strictly <= 512 during & after!
	const floodOverflow = 20
	const floodTotal = daemonOpIdemMaxEntries + floodOverflow
	floodCache := &daemonOpIdempotencyCache{}
	// Every goroutine signals reached once before release is closed: either it
	// entered fn() (admitted=true, held in-flight until release closes) or
	// Execute returned immediately (admitted=false). Waiting for all 532
	// goroutines ensures the 20 overflow attempts contend against 512 actively
	// in-flight slots instead of racing after release allows evicting completed
	// non-protected entries.
	reached := make(chan bool, floodTotal)
	release := make(chan struct{})
	var succeeded, rejected atomic.Int32
	var wg sync.WaitGroup
	for i := 0; i < floodTotal; i++ {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			admitted := false
			_, execErr := floodCache.Execute(context.Background(), "hardware_accel_set", fmt.Sprintf("flood-%d", idx), idx, func() (map[string]any, error) {
				admitted = true
				reached <- true
				<-release
				return map[string]any{"idx": idx}, nil
			})
			if !admitted {
				defer func() { reached <- false }()
			}
			if execErr == nil {
				succeeded.Add(1)
				return
			}
			var mmErr *multimodal.ManagerActionError
			if errors.As(execErr, &mmErr) && mmErr.Code == "IDEMPOTENCY_STORE_FULL" {
				rejected.Add(1)
				return
			}
			t.Errorf("unexpected flood error for idx=%d: %v", idx, execErr)
		}(i)
	}
	// Wait until all 532 goroutines have either occupied an in-flight slot or
	// been rejected while all 512 slots remain actively in-flight.
	var admittedCount, settledEarlyCount int
	barrierTimer := time.NewTimer(10 * time.Second)
	defer barrierTimer.Stop()
	for i := 0; i < floodTotal; i++ {
		select {
		case admitted := <-reached:
			if admitted {
				admittedCount++
			} else {
				settledEarlyCount++
			}
		case <-barrierTimer.C:
			close(release)
			wg.Wait()
			t.Fatalf("timed out waiting for flood barrier: admitted=%d settledEarly=%d total=%d", admittedCount, settledEarlyCount, floodTotal)
		}
	}
	floodCache.mu.Lock()
	inFlightLen := len(floodCache.entries)
	floodCache.mu.Unlock()
	if inFlightLen != daemonOpIdemMaxEntries {
		close(release)
		wg.Wait()
		t.Fatalf("concurrent flood in-flight capacity mismatch: got %d, want %d", inFlightLen, daemonOpIdemMaxEntries)
	}
	if admittedCount != daemonOpIdemMaxEntries || settledEarlyCount != floodOverflow {
		close(release)
		wg.Wait()
		t.Fatalf("expected %d admitted and %d early rejections at barrier, got admitted=%d settledEarly=%d", daemonOpIdemMaxEntries, floodOverflow, admittedCount, settledEarlyCount)
	}
	close(release)
	wg.Wait()

	if succeeded.Load() != daemonOpIdemMaxEntries || rejected.Load() != floodOverflow {
		t.Fatalf("expected %d succeeded and %d IDEMPOTENCY_STORE_FULL, got succeeded=%d rejected=%d", daemonOpIdemMaxEntries, floodOverflow, succeeded.Load(), rejected.Load())
	}
	floodCache.mu.Lock()
	afterLen := len(floodCache.entries)
	floodCache.mu.Unlock()
	if afterLen > daemonOpIdemMaxEntries {
		t.Fatalf("cache remained over capacity after flood: %d > %d", afterLen, daemonOpIdemMaxEntries)
	}

	// 3. 128 concurrent identical IDs execute exactly once.
	sameCache := &daemonOpIdempotencyCache{}
	var sameCalls atomic.Int32
	var sameWG sync.WaitGroup
	for i := 0; i < 128; i++ {
		sameWG.Add(1)
		go func() {
			defer sameWG.Done()
			_, e := sameCache.Execute(context.Background(), "hardware_accel_set", "same-op", true, func() (map[string]any, error) {
				time.Sleep(10 * time.Millisecond)
				sameCalls.Add(1)
				return map[string]any{"enabled": true}, nil
			})
			if e != nil {
				t.Errorf("same-op concurrent error: %v", e)
			}
		}()
	}
	sameWG.Wait()
	if sameCalls.Load() != 1 {
		t.Fatalf("128 concurrent identical IDs executed %d times, want 1", sameCalls.Load())
	}

	// 4. After 15m TTL expiry, protected remove receipt expires cleanly.
	clockMu.Lock()
	now = now.Add(daemonOpIdemTTL + time.Second)
	clockMu.Unlock()
	_, err = cache.Execute(context.Background(), "local_custom_models_remove", "confirm-1", removePayload, func() (map[string]any, error) {
		removeExecutions.Add(1)
		return map[string]any{"id": "custom-demo", "removed": true}, nil
	})
	if err != nil || removeExecutions.Load() != 2 {
		t.Fatalf("expected expired receipt to re-execute cleanly after TTL, err=%v executions=%d", err, removeExecutions.Load())
	}
}

func TestLocalMediaServicePinnedRetrievalResidencyFourStates(t *testing.T) {
	t.Parallel()
	stateDir := t.TempDir()
	var omlxRunning bool
	var scrapedSnap localmodels.EngineTelemetrySnapshot
	var scrapeErr error

	svc, err := NewLocalMediaService(LocalMediaOptions{
		StateDirectory:   stateDir,
		OMLXRunningProbe: func() bool { return omlxRunning },
		EngineTelemetryScraper: func(context.Context) (localmodels.EngineTelemetrySnapshot, error) {
			return scrapedSnap, scrapeErr
		},
	})
	if err != nil {
		t.Fatalf("NewLocalMediaService: %v", err)
	}
	t.Cleanup(func() { _ = svc.Close(context.Background()) })

	// 1. Disabled / stopped oMLX: static reserve stays 1.3 GiB, live resident is measured 0.
	omlxRunning = false
	payload := svc.StatusPayloadContext(context.Background())
	arb, ok := payload["arbiter"].(multimodal.ArbiterStatus)
	if !ok {
		t.Fatalf("expected ArbiterStatus, got %T", payload["arbiter"])
	}
	if arb.PinnedBytes != multimodal.DefaultPinnedReserveBytes {
		t.Fatalf("expected static reserve PinnedBytes=%d, got %d", multimodal.DefaultPinnedReserveBytes, arb.PinnedBytes)
	}
	if arb.PinnedResidentBytes == nil || *arb.PinnedResidentBytes != 0 {
		t.Fatalf("expected measured 0 pinned_resident_bytes when oMLX stopped, got %v", arb.PinnedResidentBytes)
	}
	if arb.PinnedResidentBasis != multimodal.PinnedResidentBasisMeasured {
		t.Fatalf("expected basis=measured when oMLX confirmed stopped, got %q", arb.PinnedResidentBasis)
	}

	// 2. Partial measured resident: oMLX running with only qwen3-embedding-0.6b loaded.
	omlxRunning = true
	scrapedSnap = localmodels.EngineTelemetrySnapshot{
		Available: true,
		OMLX: &localmodels.EngineOMLXRuntimeStatus{
			Running:                 true,
			Healthy:                 true,
			RetrievalTelemetryKnown: true,
			LoadedRetrievalBytes:    750_000_000,
			LoadedRetrievalMeasured: true,
			LoadedRetrievalModels:   []string{"qwen3-embedding-0.6b"},
		},
	}
	payload = svc.StatusPayloadContext(context.Background())
	arb = payload["arbiter"].(multimodal.ArbiterStatus)
	if arb.PinnedResidentBytes == nil || *arb.PinnedResidentBytes != 750_000_000 {
		t.Fatalf("expected partial measured resident 750MB, got %v", arb.PinnedResidentBytes)
	}
	if arb.PinnedResidentBasis != multimodal.PinnedResidentBasisMeasured {
		t.Fatalf("expected basis=measured, got %q", arb.PinnedResidentBasis)
	}
	if len(arb.PinnedActiveModels) != 1 || arb.PinnedActiveModels[0] != "qwen3-embedding-0.6b" {
		t.Fatalf("unexpected active retrieval models: %+v", arb.PinnedActiveModels)
	}

	// 3. Estimated resident when oMLX exposes loaded flag without actual byte size.
	scrapedSnap.OMLX.LoadedRetrievalMeasured = false
	scrapedSnap.OMLX.LoadedRetrievalBytes = multimodal.DefaultPinnedReserveBytes
	scrapedSnap.OMLX.LoadedRetrievalModels = []string{"qwen3-embedding-0.6b", "qwen3-reranker-0.6b"}
	payload = svc.StatusPayloadContext(context.Background())
	arb = payload["arbiter"].(multimodal.ArbiterStatus)
	if arb.PinnedResidentBytes == nil || *arb.PinnedResidentBytes != multimodal.DefaultPinnedReserveBytes {
		t.Fatalf("expected estimated resident bytes, got %v", arb.PinnedResidentBytes)
	}
	if arb.PinnedResidentBasis != multimodal.PinnedResidentBasisEstimated {
		t.Fatalf("expected basis=estimated, got %q", arb.PinnedResidentBasis)
	}

	// 4. Telemetry missing / unavailable when oMLX is running but scrape fails.
	scrapeErr = errors.New("probe timeout")
	payload = svc.StatusPayloadContext(context.Background())
	arb = payload["arbiter"].(multimodal.ArbiterStatus)
	if arb.PinnedResidentBytes != nil {
		t.Fatalf("expected nil pinned_resident_bytes when telemetry unavailable, got %d", *arb.PinnedResidentBytes)
	}
	if arb.PinnedResidentBasis != multimodal.PinnedResidentBasisUnavailable {
		t.Fatalf("expected basis=unavailable, got %q", arb.PinnedResidentBasis)
	}

	// Idle ONNX worker reports 0 retrieval and 0 non-retrieval resident memory.
	if b, models := svc.ONNXRetrievalResidentMemory(); b != 0 || len(models) != 0 {
		t.Fatalf("expected idle ONNX retrieval 0, got %d %+v", b, models)
	}
	if b := svc.ONNXNonRetrievalResidentMemory(); b != 0 {
		t.Fatalf("expected idle ONNX non-retrieval 0, got %d", b)
	}

	// 5. Loaded oMLX model with missing size retains model ID while reporting unavailable.
	scrapeErr = nil
	scrapedSnap = localmodels.EngineTelemetrySnapshot{
		Available: true,
		OMLX: &localmodels.EngineOMLXRuntimeStatus{
			Configured:              true,
			Running:                 true,
			Healthy:                 true,
			RetrievalTelemetryKnown: false,
			LoadedRetrievalModels:   []string{"e"},
		},
	}
	payload = svc.StatusPayloadContext(context.Background())
	arb = payload["arbiter"].(multimodal.ArbiterStatus)
	if arb.PinnedResidentBytes != nil || arb.PinnedResidentBasis != multimodal.PinnedResidentBasisUnavailable {
		t.Fatalf("expected unavailable on missing size, got bytes=%v basis=%q", arb.PinnedResidentBytes, arb.PinnedResidentBasis)
	}
	if len(arb.PinnedActiveModels) != 1 || arb.PinnedActiveModels[0] != "e" {
		t.Fatalf("expected model ID 'e' retained, got %+v", arb.PinnedActiveModels)
	}

	// 6. Health timeout is NOT treated as confirmed stopped (even if omlxRunning probe returns false).
	omlxRunning = false
	scrapedSnap = localmodels.EngineTelemetrySnapshot{
		Available: false,
		OMLX: &localmodels.EngineOMLXRuntimeStatus{
			Configured: true,
			Running:    true,
			Healthy:    false,
			Reason:     "timeout",
		},
	}
	payload = svc.StatusPayloadContext(context.Background())
	arb = payload["arbiter"].(multimodal.ArbiterStatus)
	if arb.PinnedResidentBytes != nil || arb.PinnedResidentBasis != multimodal.PinnedResidentBasisUnavailable {
		t.Fatalf("expected unavailable on health timeout, got bytes=%v basis=%q", arb.PinnedResidentBytes, arb.PinnedResidentBasis)
	}

	// 7. Reconciling ONNX-only retrieval + OCR and mixed oMLX + ONNX retrieval in one authoritative model.
	onnxEmbedBytes := uint64(750_000_000)
	onnxOCRBytes := uint64(512 << 20)
	onnxMixed := multimodal.ONNXResidentMemoryBreakdown{
		TotalBytes:         onnxEmbedBytes + onnxOCRBytes,
		ActiveModels:       []string{multimodal.ONNXModelEmbeddingID, multimodal.ONNXModelOCRID},
		RetrievalBytes:     onnxEmbedBytes,
		RetrievalModels:    []string{multimodal.ONNXModelEmbeddingID},
		NonRetrievalBytes:  onnxOCRBytes,
		NonRetrievalModels: []string{multimodal.ONNXModelOCRID},
	}

	// 7a. ONNX-only retrieval + OCR with oMLX confirmed stopped.
	scrapedSnap = localmodels.EngineTelemetrySnapshot{
		OMLX: &localmodels.EngineOMLXRuntimeStatus{
			Configured: true,
			Running:    false,
			Reason:     localmodels.OMLXHealthReasonUnreachable,
		},
	}
	rec, _, _ := svc.reconcilePinnedRetrievalResidency(context.Background(), nil, onnxMixed)
	if rec.ResidentBytes == nil || *rec.ResidentBytes != onnxEmbedBytes || rec.Basis != multimodal.PinnedResidentBasisEstimated || rec.ONNXOverlapBytes != onnxEmbedBytes || rec.ONNXUnclaimedBytes != 0 {
		t.Fatalf("ONNX-only reconciliation mismatch: %+v", rec)
	}
	if len(rec.ActiveModels) != 1 || rec.ActiveModels[0] != multimodal.ONNXModelEmbeddingID {
		t.Fatalf("unexpected ONNX-only models: %+v", rec.ActiveModels)
	}

	// 7b. Mixed oMLX reranker (measured) + ONNX embedding (estimated) -> combined estimated + explicit overlap.
	omlxRerankBytes := uint64(645_864_371)
	scrapedSnap = localmodels.EngineTelemetrySnapshot{
		Available: true,
		OMLX: &localmodels.EngineOMLXRuntimeStatus{
			Configured:              true,
			Running:                 true,
			Healthy:                 true,
			RetrievalTelemetryKnown: true,
			LoadedRetrievalBytes:    omlxRerankBytes,
			LoadedRetrievalMeasured: true,
			LoadedRetrievalModels:   []string{"qwen3-reranker-0.6b"},
		},
	}
	rec, _, _ = svc.reconcilePinnedRetrievalResidency(context.Background(), nil, onnxMixed)
	wantCombined := omlxRerankBytes + onnxEmbedBytes
	if rec.ResidentBytes == nil || *rec.ResidentBytes != wantCombined || rec.Basis != multimodal.PinnedResidentBasisEstimated || rec.ONNXOverlapBytes != onnxEmbedBytes || rec.ONNXUnclaimedBytes != 0 {
		t.Fatalf("mixed reconciliation mismatch: %+v want=%d", rec, wantCombined)
	}
	if len(rec.ActiveModels) != 2 || rec.ActiveModels[0] != multimodal.ONNXModelEmbeddingID || rec.ActiveModels[1] != "qwen3-reranker-0.6b" {
		t.Fatalf("unexpected mixed active models: %+v", rec.ActiveModels)
	}

	// 7c. Mixed ONNX embedding + OCR with unsized loaded oMLX reranker -> unavailable,
	// zero overlap deducted (full ONNX kept in ONNX bucket) and valid model IDs retained.
	scrapedSnap = localmodels.EngineTelemetrySnapshot{
		Available: true,
		OMLX: &localmodels.EngineOMLXRuntimeStatus{
			Configured:              true,
			Running:                 true,
			Healthy:                 true,
			RetrievalTelemetryKnown: false,
			LoadedRetrievalModels:   []string{"qwen3-reranker-0.6b"},
		},
	}
	rec, _, _ = svc.reconcilePinnedRetrievalResidency(context.Background(), nil, onnxMixed)
	if rec.ResidentBytes != nil || rec.Basis != multimodal.PinnedResidentBasisUnavailable || rec.ONNXOverlapBytes != 0 || rec.ONNXUnclaimedBytes != onnxEmbedBytes {
		t.Fatalf("mixedNoSize reconciliation mismatch: %+v", rec)
	}
	if len(rec.ActiveModels) != 2 || rec.ActiveModels[0] != multimodal.ONNXModelEmbeddingID || rec.ActiveModels[1] != "qwen3-reranker-0.6b" {
		t.Fatalf("unexpected mixedNoSize active models: %+v", rec.ActiveModels)
	}

	// 7d. Truncated /health EOF (read_error) -> unavailable, NEVER measured 0.
	scrapedSnap = localmodels.EngineTelemetrySnapshot{
		OMLX: &localmodels.EngineOMLXRuntimeStatus{
			Configured: true,
			Running:    true,
			Healthy:    false,
			Reason:     "read_error",
		},
	}
	rec, _, _ = svc.reconcilePinnedRetrievalResidency(context.Background(), nil, onnxMixed)
	if rec.ResidentBytes != nil || rec.Basis != multimodal.PinnedResidentBasisUnavailable || rec.ONNXOverlapBytes != 0 || rec.ONNXUnclaimedBytes != onnxEmbedBytes {
		t.Fatalf("read_error reconciliation mismatch: %+v", rec)
	}
}

func TestLocalMediaOCRStatusSkipsUnrelatedTelemetry(t *testing.T) {
	svc, err := NewLocalMediaService(LocalMediaOptions{
		EngineTelemetryScraper: func(context.Context) (localmodels.EngineTelemetrySnapshot, error) {
			t.Error("OCR status must not trigger engine telemetry")
			return localmodels.EngineTelemetrySnapshot{}, nil
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	defer svc.Close(context.Background())
	rec := httptest.NewRecorder()
	svc.handleModels(rec, httptest.NewRequest(http.MethodGet, "/v1/local-media/status?scope=ocr", nil))
	var payload map[string]json.RawMessage
	if err := json.Unmarshal(rec.Body.Bytes(), &payload); err != nil || len(payload) != 1 || payload["ocr"] == nil {
		t.Fatalf("expected only OCR status, got %d fields, err=%v", len(payload), err)
	}
}

func TestLocalMediaOCRStatusUsesActiveModelsMembership(t *testing.T) {
	// 1. Unit check: shared ONNX worker running after embedding alone MUST NOT
	// mark OCR as loaded or running; only OCR membership in ActiveModels does.
	oxRunning := multimodal.ONNXStatus{
		Installed:      true,
		OCRInstalled:   true,
		Running:        true,
		ActiveProvider: "CoreMLExecutionProvider",
		OCRModel:       multimodal.ONNXModelOCRID,
	}
	embOnly := localMediaOCRStatus(oxRunning, multimodal.ONNXResidentMemoryBreakdown{
		TotalBytes:      750_000_000,
		ActiveModels:    []string{multimodal.ONNXModelEmbeddingID},
		RetrievalBytes:  750_000_000,
		RetrievalModels: []string{multimodal.ONNXModelEmbeddingID},
	})
	if loaded, _ := embOnly["loaded"].(bool); loaded {
		t.Fatalf("embedding-only ONNX worker must not mark OCR loaded: %+v", embOnly)
	}
	if running, _ := embOnly["running"].(bool); running {
		t.Fatalf("embedding-only ONNX worker must not mark OCR running: %+v", embOnly)
	}

	ocrActive := localMediaOCRStatus(oxRunning, multimodal.ONNXResidentMemoryBreakdown{
		TotalBytes:         750_000_000 + (512 << 20),
		ActiveModels:       []string{multimodal.ONNXModelEmbeddingID, multimodal.ONNXModelOCRID},
		RetrievalBytes:     750_000_000,
		RetrievalModels:    []string{multimodal.ONNXModelEmbeddingID},
		NonRetrievalBytes:  512 << 20,
		NonRetrievalModels: []string{multimodal.ONNXModelOCRID},
	})
	if loaded, _ := ocrActive["loaded"].(bool); !loaded {
		t.Fatalf("active OCR model in breakdown must mark OCR loaded: %+v", ocrActive)
	}
	if running, _ := ocrActive["running"].(bool); !running {
		t.Fatalf("active OCR model in breakdown must mark OCR running: %+v", ocrActive)
	}

	// 2. End-to-end check with a stub shared ONNX worker: embedding warms the
	// shared worker without inflating OCR loaded status; OCR inference then flips it.
	pythonPath, lookErr := exec.LookPath("python3")
	if lookErr != nil {
		t.Skip("python3 unavailable for end-to-end ONNX worker test")
	}

	root := t.TempDir()
	stateDir := filepath.Join(root, "state")
	baseDir := filepath.Join(root, "models")
	toolsDir := filepath.Join(root, "tools")
	modDir := filepath.Join(root, "mod")

	pkgDir := filepath.Join(modDir, "localmodels_multimodal", "workers")
	if err := os.MkdirAll(pkgDir, 0o700); err != nil {
		t.Fatalf("mkdir workers: %v", err)
	}
	for _, initFile := range []string{
		filepath.Join(modDir, "localmodels_multimodal", "__init__.py"),
		filepath.Join(pkgDir, "__init__.py"),
	} {
		if err := os.WriteFile(initFile, nil, 0o600); err != nil {
			t.Fatalf("write init %s: %v", initFile, err)
		}
	}
	stubServer := `
import argparse, hmac, json, os, signal, sys, threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

parser = argparse.ArgumentParser()
parser.add_argument("--host", default="127.0.0.1")
parser.add_argument("--port", type=int, default=0)
parser.add_argument("--models-root", required=True)
parser.add_argument("--state-dir", default="")
parser.add_argument("--hardware-accel-mode", default="auto")
args = parser.parse_args()
TOKEN = os.environ.get("LINGER_ONNX_AUTH_TOKEN", "")

class Handler(BaseHTTPRequestHandler):
    def log_message(self, *a):
        return
    def _send(self, status, payload):
        body = json.dumps(payload).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)
    def _auth(self):
        got = self.headers.get("Authorization", "")
        if not got.startswith("Bearer ") or not hmac.compare_digest(got[7:], TOKEN):
            self._send(401, {"error": {"code": "UNAUTHENTICATED", "message": "bad token"}})
            return False
        return True
    def do_POST(self):
        if not self._auth():
            return
        length = int(self.headers.get("Content-Length", "0"))
        _ = self.rfile.read(length)
        if self.path == "/v1/embeddings":
            self._send(200, {
                "object": "list",
                "model": "qwen3-embedding-0.6b-onnx",
                "provider": "CPUExecutionProvider",
                "data": [{"object": "embedding", "index": 0, "embedding": [1.0, 0.0]}],
            })
            return
        if self.path == "/v1/ocr":
            self._send(200, {
                "text": "OK",
                "lines": [{"text": "OK", "confidence": 0.99, "box": [[0,0],[1,0],[1,1],[0,1]]}],
                "latency_ms": 5,
                "provider": "CPUExecutionProvider",
                "model": "pp-ocrv6-medium",
            })
            return
        self._send(404, {"error": {"code": "NOT_FOUND", "message": "not found"}})

srv = ThreadingHTTPServer((args.host, args.port), Handler)
srv.daemon_threads = True
def stop(*_a):
    threading.Thread(target=srv.shutdown, daemon=True).start()
signal.signal(signal.SIGTERM, stop)
signal.signal(signal.SIGINT, stop)
sys.stdout.write(json.dumps({"event": "ready", "host": args.host, "port": srv.server_address[1], "provider": "CPUExecutionProvider"}) + "\n")
sys.stdout.flush()
try:
    srv.serve_forever(poll_interval=0.05)
finally:
    srv.server_close()
`
	if err := os.WriteFile(filepath.Join(pkgDir, "onnx_server.py"), []byte(stubServer), 0o600); err != nil {
		t.Fatalf("write stub onnx_server.py: %v", err)
	}

	onnxRoot := filepath.Join(baseDir, "multimodal", multimodal.ONNXEngineID)
	embDir := filepath.Join(onnxRoot, "Qwen3-Embedding-0.6B-ONNX", "onnx")
	if err := os.MkdirAll(embDir, 0o700); err != nil {
		t.Fatalf("mkdir embDir: %v", err)
	}
	if err := os.WriteFile(filepath.Join(embDir, "model_int8.onnx"), []byte("emb"), 0o600); err != nil {
		t.Fatalf("write emb model: %v", err)
	}
	ocrDir := filepath.Join(onnxRoot, "PP-OCRv6-medium-ONNX")
	detDir := filepath.Join(ocrDir, "det")
	recDir := filepath.Join(ocrDir, "rec")
	if err := os.MkdirAll(detDir, 0o700); err != nil {
		t.Fatalf("mkdir detDir: %v", err)
	}
	if err := os.MkdirAll(recDir, 0o700); err != nil {
		t.Fatalf("mkdir recDir: %v", err)
	}
	files := map[string][]byte{
		filepath.Join(detDir, "inference.onnx"): []byte("det-weights"),
		filepath.Join(detDir, "inference.yml"):  []byte("Global:\n  model_name: PP-OCRv6_medium_det\n"),
		filepath.Join(recDir, "inference.onnx"): []byte("rec-weights"),
		filepath.Join(recDir, "inference.yml"):  []byte("PostProcess:\n  character_dict:\n  - A\n"),
	}
	sha := func(p string) (string, int) {
		b := files[p]
		sum := sha256.Sum256(b)
		return hex.EncodeToString(sum[:]), len(b)
	}
	for p, content := range files {
		if err := os.WriteFile(p, content, 0o600); err != nil {
			t.Fatalf("write %s: %v", p, err)
		}
	}
	detOnnxSHA, detOnnxSize := sha(filepath.Join(detDir, "inference.onnx"))
	detYmlSHA, detYmlSize := sha(filepath.Join(detDir, "inference.yml"))
	recOnnxSHA, recOnnxSize := sha(filepath.Join(recDir, "inference.onnx"))
	recYmlSHA, recYmlSize := sha(filepath.Join(recDir, "inference.yml"))
	detBytes := detOnnxSize + detYmlSize
	recBytes := recOnnxSize + recYmlSize
	manifestBytes, _ := json.Marshal(map[string]any{
		"schema_version": 2,
		"file_count":     4,
		"bytes_total":    detBytes + recBytes,
		"artifacts": []map[string]any{
			{
				"repo_id":     "PaddlePaddle/PP-OCRv6_medium_det_onnx",
				"subdir":      "det",
				"revision":    "main",
				"file_count":  2,
				"bytes_total": detBytes,
				"files": []map[string]any{
					{"path": "inference.onnx", "size": detOnnxSize, "sha256": detOnnxSHA},
					{"path": "inference.yml", "size": detYmlSize, "sha256": detYmlSHA},
				},
			},
			{
				"repo_id":     "PaddlePaddle/PP-OCRv6_medium_rec_onnx",
				"subdir":      "rec",
				"revision":    "main",
				"file_count":  2,
				"bytes_total": recBytes,
				"files": []map[string]any{
					{"path": "inference.onnx", "size": recOnnxSize, "sha256": recOnnxSHA},
					{"path": "inference.yml", "size": recYmlSize, "sha256": recYmlSHA},
				},
			},
		},
	})
	if err := os.WriteFile(filepath.Join(ocrDir, ".complete.json"), manifestBytes, 0o600); err != nil {
		t.Fatalf("write OCR manifest: %v", err)
	}

	adapter, err := multimodal.NewONNXAdapter(multimodal.ONNXConfig{
		StateDirectory:  stateDir,
		BaseDirectory:   baseDir,
		ToolsDirectory:  toolsDir,
		PythonPath:      pythonPath,
		ModuleDirectory: modDir,
		IdleTTL:         30 * time.Second,
	})
	if err != nil {
		t.Fatalf("NewONNXAdapter: %v", err)
	}
	svc, err := NewLocalMediaService(LocalMediaOptions{
		StateDirectory: stateDir,
		ONNX:           adapter,
	})
	if err != nil {
		_ = adapter.Close(context.Background())
		t.Fatalf("NewLocalMediaService: %v", err)
	}
	defer func() {
		ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer cancel()
		_ = svc.Close(ctx)
	}()

	queryOCRStatus := func() (installed, loaded, running bool) {
		t.Helper()
		rec := httptest.NewRecorder()
		svc.handleModels(rec, httptest.NewRequest(http.MethodGet, "/v1/local-media/status?scope=ocr", nil))
		if rec.Code != http.StatusOK {
			t.Fatalf("scope=ocr status=%d body=%s", rec.Code, rec.Body.String())
		}
		var doc struct {
			OCR struct {
				Installed bool `json:"installed"`
				Loaded    bool `json:"loaded"`
				Running   bool `json:"running"`
			} `json:"ocr"`
		}
		if err := json.Unmarshal(rec.Body.Bytes(), &doc); err != nil {
			t.Fatalf("decode scope=ocr: %v", err)
		}
		return doc.OCR.Installed, doc.OCR.Loaded, doc.OCR.Running
	}

	// Start embedding on the shared ONNX worker first.
	proxyURL, proxyToken, err := adapter.StartRetrievalProxy()
	if err != nil {
		t.Fatalf("StartRetrievalProxy: %v", err)
	}
	embReq, _ := http.NewRequestWithContext(t.Context(), http.MethodPost, proxyURL+"/v1/embeddings", bytes.NewReader([]byte(`{"input":["hello"]}`)))
	embReq.Header.Set("Authorization", "Bearer "+proxyToken)
	embReq.Header.Set("Content-Type", "application/json")
	embResp, err := http.DefaultClient.Do(embReq)
	if err != nil {
		t.Fatalf("POST /v1/embeddings: %v", err)
	}
	_, _ = io.ReadAll(embResp.Body)
	_ = embResp.Body.Close()
	if embResp.StatusCode != http.StatusOK {
		t.Fatalf("embeddings status=%d, want 200", embResp.StatusCode)
	}
	if !adapter.Status().Running {
		t.Fatal("expected shared ONNX worker running after embedding call")
	}

	// Embedding alone MUST NOT mark OCR as loaded or running.
	installed, loaded, running := queryOCRStatus()
	if !installed || loaded || running {
		t.Fatalf("after embedding-only load: got installed=%v loaded=%v running=%v, want true/false/false", installed, loaded, running)
	}

	// Running OCR MUST flip OCR status to loaded=true and running=true.
	ocrRec := httptest.NewRecorder()
	ocrReq := httptest.NewRequest(http.MethodPost, "/v1/local-media/ocr", bytes.NewReader(testPNGBytes))
	ocrReq.Header.Set("Content-Type", "image/png")
	svc.handleOCR(ocrRec, ocrReq)
	if ocrRec.Code != http.StatusOK {
		t.Fatalf("POST /v1/local-media/ocr status=%d body=%s", ocrRec.Code, ocrRec.Body.String())
	}
	installed, loaded, running = queryOCRStatus()
	if !installed || !loaded || !running {
		t.Fatalf("after OCR inference: got installed=%v loaded=%v running=%v, want true/true/true", installed, loaded, running)
	}
}

func TestLocalMediaMemoryArbiterPublishesSeam4CYieldAndResumeSignalFile(t *testing.T) {
	t.Parallel()

	stateDir := t.TempDir()
	svc, err := NewLocalMediaService(LocalMediaOptions{
		StateDirectory: stateDir,
	})
	if err != nil {
		t.Fatalf("NewLocalMediaService: %v", err)
	}
	defer func() {
		ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer cancel()
		_ = svc.Close(ctx)
	}()

	var sinkCount atomic.Int32
	svc.SetArbiterEventSink(func(multimodal.ArbiterEvent) {
		sinkCount.Add(1)
	})

	signalPath := filepath.Join(stateDir, "local-models", localmodels.MemoryArbiterSignalFilename)
	waitEvent := func(wantKind string, wantYielded bool) localmodels.MemoryArbiterYieldEvent {
		t.Helper()
		deadline := time.Now().Add(95 * time.Millisecond)
		for time.Now().Before(deadline) {
			if raw, readErr := os.ReadFile(signalPath); readErr == nil && len(raw) > 0 {
				var ev localmodels.MemoryArbiterYieldEvent
				if json.Unmarshal(raw, &ev) == nil && ev.Kind == wantKind && ev.MemoryArbiterYielded == wantYielded {
					return ev
				}
			}
			time.Sleep(time.Millisecond)
		}
		t.Fatalf("timed out (>95ms) waiting for kind=%s yielded=%v in %s", wantKind, wantYielded, signalPath)
		return localmodels.MemoryArbiterYieldEvent{}
	}

	lease, err := svc.Arbiter().AcquireExclusive(context.Background(), multimodal.LeaseRequest{
		Modality:           multimodal.ModalityVideo,
		ModelID:            "wan2.1-t2v-1.3b",
		EstimatedPeakBytes: 4 << 30,
	})
	if err != nil {
		t.Fatalf("AcquireExclusive: %v", err)
	}
	yieldEv := waitEvent(localmodels.MemoryArbiterEventKindYield, true)
	if yieldEv.EventSeq != 1 || sinkCount.Load() != 1 {
		t.Fatalf("unexpected yield event=%+v sinkCount=%d", yieldEv, sinkCount.Load())
	}

	lease.Release()
	resumeEv := waitEvent(localmodels.MemoryArbiterEventKindResume, false)
	if resumeEv.EventSeq != 2 || resumeEv.Generation != yieldEv.Generation {
		t.Fatalf("unexpected resume event=%+v (yield=%+v)", resumeEv, yieldEv)
	}
}

func TestLocalMediaMFluxPrequantQwenIrisAndOfflineZeroEviction(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX stub binary test")
	}
	t.Parallel()

	tmp := t.TempDir()
	qwenBin := filepath.Join(tmp, multimodal.MFluxQwenImage21CLI)
	irisBin := filepath.Join(tmp, multimodal.MFluxIris3BCLI)
	for _, p := range []string{qwenBin, irisBin} {
		if err := os.WriteFile(p, []byte("#!/bin/sh\nexit 0\n"), 0o700); err != nil {
			t.Fatalf("write stub %s: %v", p, err)
		}
	}

	var unloadCount atomic.Int32
	llmCtrl := multimodal.NewSnapshotLLMController(
		func() *wire.LocalModelsSnapshot {
			return &wire.LocalModelsSnapshot{
				Available: true,
				Models: []wire.LocalModel{
					{ID: "resident-20b-llm", Engine: localmodels.EngineOMLX, State: "loaded", MemoryBytes: 14 << 30},
				},
			}
		},
		func(context.Context, string) error {
			unloadCount.Add(1)
			return nil
		},
	)
	arb := multimodal.NewMemoryArbiter(multimodal.ArbiterConfig{
		HostTotalMemoryBytes: 24 << 30,
		SafeBudgetBytes:      multimodal.Default24GBSafeBudgetBytes,
		PinnedBytes:          multimodal.DefaultPinnedReserveBytes,
		LLM:                  llmCtrl,
	})
	defer arb.Close()

	mfluxAdapter, err := multimodal.NewMFluxAdapter(multimodal.MFluxConfig{
		LookPath: func(file string) (string, error) {
			switch file {
			case multimodal.MFluxQwenImage21CLI:
				return qwenBin, nil
			case multimodal.MFluxIris3BCLI:
				return irisBin, nil
			default:
				return "", errors.New("not found")
			}
		},
		Arbiter:                      arb,
		HostTotalMemoryBytes:         24 << 30,
		RequireVerifiedSecurityFloor: true,
		RuntimeProbe: func(context.Context, string) (multimodal.MFluxRuntimeProbe, error) {
			return multimodal.MFluxRuntimeProbe{
				MFluxVersion:  "0.25.0",
				PythonVersion: "3.12.8",
				PillowVersion: "13.0.0",
				Source:        "injected",
			}, nil
		},
		CachePreflight: func(context.Context, string, multimodal.MFluxCachePreflightRequest) (multimodal.MFluxCachePreflightResult, error) {
			return multimodal.MFluxCachePreflightResult{
				Source:                  multimodal.MFluxCachePreflightSource,
				HuggingFaceHubAvailable: true,
				OfflineCacheReady:       false,
				Reason:                  "not_cached_locally",
			}, nil
		},
	})
	if err != nil {
		t.Fatalf("NewMFluxAdapter: %v", err)
	}

	svc, err := NewLocalMediaService(LocalMediaOptions{
		Arbiter:        arb,
		MFlux:          mfluxAdapter,
		StateDirectory: t.TempDir(),
	})
	if err != nil {
		t.Fatalf("NewLocalMediaService: %v", err)
	}
	if err := svc.Start(); err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer func() {
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		_ = svc.Close(ctx)
	}()

	client := &http.Client{Timeout: 5 * time.Second}

	// 1. GET /v1/local-media/status exposes additive Track B->A metadata for qwen-image-2.1 and iris-3b.
	stReq, _ := http.NewRequestWithContext(t.Context(), http.MethodGet, svc.GatewayURL()+"/v1/local-media/status", nil)
	stReq.Header.Set("Authorization", "Bearer "+svc.BearerToken())
	stResp, err := client.Do(stReq)
	if err != nil {
		t.Fatalf("GET status: %v", err)
	}
	stRaw, _ := io.ReadAll(stResp.Body)
	_ = stResp.Body.Close()
	if stResp.StatusCode != http.StatusOK {
		t.Fatalf("status HTTP = %d body=%s", stResp.StatusCode, string(stRaw))
	}
	stBody := string(stRaw)
	for _, want := range []string{
		`"id":"qwen-image-2.1"`,
		`"supports_small_text_encoder":true`,
		`"small_text_encoder_active":true`,
		`"small_text_encoder_savings_gb":15.4`,
		`"id":"iris-3b"`,
		`"no_vae":true`,
		`"default_steps":4`,
		`"cache_preflight_source":"huggingface_hub_local_files_only"`,
	} {
		if !strings.Contains(stBody, want) {
			t.Fatalf("status missing %s in payload: %s", want, stBody)
		}
	}

	// 2. POST /v1/local-media/images/generations with local_files_only=true fails
	// with HTTP 503 image_offline_cache_miss and 0 LLM evictions.
	genReq, _ := http.NewRequestWithContext(
		t.Context(),
		http.MethodPost,
		svc.GatewayURL()+"/v1/local-media/images/generations",
		bytes.NewReader([]byte(`{"model":"qwen-image-2.1","prompt":"offline check","local_files_only":true}`)),
	)
	genReq.Header.Set("Authorization", "Bearer "+svc.BearerToken())
	genReq.Header.Set("Content-Type", "application/json")
	genResp, err := client.Do(genReq)
	if err != nil {
		t.Fatalf("POST generate: %v", err)
	}
	genRaw, _ := io.ReadAll(genResp.Body)
	_ = genResp.Body.Close()
	if genResp.StatusCode != http.StatusServiceUnavailable || !strings.Contains(string(genRaw), multimodal.CodeImageOfflineCacheMiss) {
		t.Fatalf("offline miss = (%d, %s), want 503 %s", genResp.StatusCode, string(genRaw), multimodal.CodeImageOfflineCacheMiss)
	}
	if unloadCount.Load() != 0 {
		t.Fatalf("offline miss evicted resident LLM %d times, want 0", unloadCount.Load())
	}
}
