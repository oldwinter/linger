package daemon

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"io"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels/multimodal"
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
	defer func() { _ = resp.Body.Close() }()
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
	defer func() { _ = genResp.Body.Close() }()
	if genResp.StatusCode != http.StatusOK {
		body, _ := io.ReadAll(genResp.Body)
		t.Fatalf("generate status = %d body=%s", genResp.StatusCode, string(body))
	}
	var job LocalMediaJobRecord
	if err := json.NewDecoder(genResp.Body).Decode(&job); err != nil {
		t.Fatalf("decode generate job: %v", err)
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
	_ = editResp.Body.Close()
	if editResp.StatusCode != http.StatusOK {
		t.Fatalf("multipart edit status = %d, want 200", editResp.StatusCode)
	}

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
}

func TestLocalMediaAsyncVideoGenerationLifecycleAnd14BGuard(t *testing.T) {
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
