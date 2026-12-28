package localmedia

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"math"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"testing"
	"time"
)

var samplePNG = []byte{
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

func TestServiceRoundTripAndTenantIsolation(t *testing.T) {
	const token = "secret-loopback-token"
	daemonSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer "+token {
			http.Error(w, `{"error":{"code":"UNAUTHENTICATED","message":"bad token"}}`, http.StatusUnauthorized)
			return
		}
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/v1/local-media/models":
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"available":        true,
				"installed":        true,
				"running":          false,
				"idle_ttl_seconds": 60,
				"arbiter":          map[string]any{"safe_budget_bytes": 16642998272},
			})
		case r.Method == http.MethodPost && r.URL.Path == "/v1/local-media/images/generations":
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(JobResponse{
				RequestID:       "limg_daemon_1",
				Model:           PresetFlux2Klein4B,
				Status:          "completed",
				Width:           1024,
				Height:          1024,
				Steps:           4,
				SizeBytes:       len(samplePNG),
				SHA256:          "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
				ContentType:     "image/png",
				ArtifactID:      "lart_daemon_1",
				ArbiterStrategy: "soft_yield",
				YieldedModels:   []string{"gpt-oss-20b-MXFP4-Q8"},
				YieldReason:     "yielded_to_modality:image",
			})
		case r.Method == http.MethodGet && r.URL.Path == "/v1/local-media/jobs/limg_daemon_1":
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(JobResponse{
				RequestID:   "limg_daemon_1",
				Model:       PresetFlux2Klein4B,
				Status:      "completed",
				ArtifactID:  "lart_daemon_1",
				ContentType: "image/png",
				SizeBytes:   len(samplePNG),
			})
		case r.Method == http.MethodGet && r.URL.Path == "/v1/local-media/artifacts/lart_daemon_1":
			w.Header().Set("Content-Type", "image/png")
			_, _ = w.Write(samplePNG)
		default:
			http.NotFound(w, r)
		}
	}))
	defer daemonSrv.Close()

	// Exercise descriptor-file discovery bound to comp_1.
	descPath := filepath.Join(t.TempDir(), "gateway.json")
	descBytes, _ := json.Marshal(map[string]string{
		"url":         daemonSrv.URL,
		"token":       token,
		"computer_id": "comp_1",
	})
	if err := os.WriteFile(descPath, descBytes, 0o600); err != nil {
		t.Fatalf("write descriptor: %v", err)
	}

	svc := NewService(Config{
		GatewayDescriptorFile: descPath,
		HTTPClient:            daemonSrv.Client(),
	})

	scopeA := OwnerScope{TenantID: "tenant_a", AgentID: "agent_a", ComputerID: "comp_1"}
	scopeB := OwnerScope{TenantID: "tenant_b", AgentID: "agent_b", ComputerID: "comp_1"}
	scopeSameTenantOtherAgent := OwnerScope{TenantID: "tenant_a", AgentID: "agent_other", ComputerID: "comp_1"}

	models, err := svc.ListModels(t.Context(), scopeA, "")
	if err != nil {
		t.Fatalf("ListModels: %v", err)
	}
	if !models.Available || !models.Installed || len(models.Models) != 2 || models.Models[0].UnitPrice != 0 {
		t.Fatalf("unexpected ListModels response: %+v", models)
	}

	job, err := svc.GenerateImage(t.Context(), scopeA, GenerateImageRequest{
		Model:               PresetFlux2Klein4B,
		Prompt:              "studio photo of a wooden desk lamp",
		ReferenceImageBytes: samplePNG,
	})
	if err != nil {
		t.Fatalf("GenerateImage: %v", err)
	}
	if job.Status != "completed" || job.ArtifactID == "" || job.RequestID == "limg_daemon_1" {
		t.Fatalf("expected opaque TeamHub-scoped IDs, got %+v", job)
	}

	// Same owner can query job and download artifact.
	gotJob, err := svc.GetJob(t.Context(), scopeA, job.RequestID)
	if err != nil || gotJob.ArtifactID != job.ArtifactID {
		t.Fatalf("GetJob(scopeA) = %+v, err=%v", gotJob, err)
	}
	art, err := svc.DownloadArtifact(t.Context(), scopeA, job.ArtifactID)
	if err != nil || art.ContentType != "image/png" || !bytes.Equal(art.Data, samplePNG) {
		t.Fatalf("DownloadArtifact(scopeA) ct=%q len=%d err=%v", art.ContentType, len(art.Data), err)
	}

	// Cross-tenant and cross-agent callers must receive ErrNotFound.
	if _, err := svc.GetJob(t.Context(), scopeB, job.RequestID); !errors.Is(err, ErrNotFound) {
		t.Fatalf("cross-tenant GetJob err = %v, want ErrNotFound", err)
	}
	if _, err := svc.DownloadArtifact(t.Context(), scopeB, job.ArtifactID); !errors.Is(err, ErrNotFound) {
		t.Fatalf("cross-tenant DownloadArtifact err = %v, want ErrNotFound", err)
	}
	if _, err := svc.DownloadArtifact(t.Context(), scopeSameTenantOtherAgent, job.ArtifactID); !errors.Is(err, ErrNotFound) {
		t.Fatalf("cross-agent DownloadArtifact err = %v, want ErrNotFound", err)
	}
}

func TestServiceRejectsNonLoopbackSSRFAndPropagatesNotInstalled(t *testing.T) {
	ssrfSvc := NewService(Config{
		GatewayURL:        "http://169.254.169.254:8080",
		GatewayToken:      "tok",
		GatewayComputerID: "comp_1",
	})
	_, err := ssrfSvc.GenerateImage(t.Context(), OwnerScope{TenantID: "t1", AgentID: "a1", ComputerID: "comp_1"}, GenerateImageRequest{
		Model:  PresetFlux2Klein4B,
		Prompt: "fox",
	})
	if !errors.Is(err, ErrUnavailable) {
		t.Fatalf("non-loopback SSRF error = %v, want ErrUnavailable", err)
	}

	// Missing mflux error maps cleanly to ErrNotInstalled with hint preserved.
	notInstalledSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.Copy(io.Discard, r.Body)
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusServiceUnavailable)
		_, _ = w.Write([]byte(`{"error":{"code":"LOCAL_MEDIA_NOT_INSTALLED","message":"Install mflux with uv tool install mflux"}}`))
	}))
	defer notInstalledSrv.Close()

	svc := NewService(Config{
		GatewayURL:        notInstalledSrv.URL,
		GatewayToken:      "tok",
		GatewayComputerID: "comp_1",
		HTTPClient:        notInstalledSrv.Client(),
	})
	_, err = svc.GenerateImage(t.Context(), OwnerScope{TenantID: "t1", AgentID: "a1", ComputerID: "comp_1"}, GenerateImageRequest{
		Model:  PresetZImageTurbo,
		Prompt: "fox",
	})
	if !errors.Is(err, ErrNotInstalled) {
		t.Fatalf("expected ErrNotInstalled, got %v", err)
	}
}

var sampleMP4 = []byte{
	0x00, 0x00, 0x00, 0x18,
	'f', 't', 'y', 'p',
	'i', 's', 'o', 'm',
	0x00, 0x00, 0x02, 0x00,
	'i', 's', 'o', 'm', 'm', 'p', '4', '1',
}

func TestServiceAsyncVideoJobLazyArtifactBindingAnd14BGuard(t *testing.T) {
	const token = "video-loopback-secret"
	var pollCount int
	daemonSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer "+token {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/v1/local-media/models":
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"available": true,
				"installed": true,
				"video": map[string]any{
					"installed": true,
					"running":   false,
				},
			})
		case r.Method == http.MethodPost && r.URL.Path == "/v1/local-media/videos/generations":
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusAccepted)
			_ = json.NewEncoder(w).Encode(JobResponse{
				RequestID:       "lvid_daemon_1",
				Modality:        "video",
				Model:           PresetWan21T2V13B,
				Status:          "queued",
				Width:           832,
				Height:          480,
				FPS:             16,
				DurationSeconds: 3,
				ArbiterStrategy: "exclusive_lease",
			})
		case r.Method == http.MethodGet && r.URL.Path == "/v1/local-media/jobs/lvid_daemon_1":
			pollCount++
			w.Header().Set("Content-Type", "application/json")
			if pollCount == 1 {
				_ = json.NewEncoder(w).Encode(JobResponse{
					RequestID:       "lvid_daemon_1",
					Modality:        "video",
					Model:           PresetWan21T2V13B,
					Status:          "running",
					ArbiterStrategy: "exclusive_lease",
				})
				return
			}
			_ = json.NewEncoder(w).Encode(JobResponse{
				RequestID:       "lvid_daemon_1",
				Modality:        "video",
				Model:           PresetWan21T2V13B,
				Status:          "completed",
				Width:           832,
				Height:          480,
				FPS:             16,
				DurationSeconds: 3,
				SizeBytes:       len(sampleMP4),
				ContentType:     "video/mp4",
				ArtifactID:      "lart_vid_1",
				ArbiterStrategy: "exclusive_lease",
				YieldReason:     "yielded_to_modality:video",
			})
		case r.Method == http.MethodGet && r.URL.Path == "/v1/local-media/artifacts/lart_vid_1":
			w.Header().Set("Content-Type", "video/mp4")
			_, _ = w.Write(sampleMP4)
		default:
			http.NotFound(w, r)
		}
	}))
	defer daemonSrv.Close()

	svc := NewService(Config{
		GatewayURL:        daemonSrv.URL,
		GatewayToken:      token,
		GatewayComputerID: "comp_1",
		HTTPClient:        daemonSrv.Client(),
	})

	scopeA := OwnerScope{TenantID: "tenant_a", AgentID: "agent_a", ComputerID: "comp_1"}
	scopeB := OwnerScope{TenantID: "tenant_b", AgentID: "agent_b", ComputerID: "comp_1"}

	// ListModelsByType("video") returns zero-cost Wan2.1-T2V-1.3B preset.
	videoModels, err := svc.ListModelsByType(t.Context(), scopeA, "video", "")
	if err != nil {
		t.Fatalf("ListModelsByType(video): %v", err)
	}
	if !videoModels.Available || !videoModels.Installed || len(videoModels.Models) != 1 || videoModels.Models[0].ModelID != PresetWan21T2V13B || videoModels.Models[0].UnitPrice != 0 {
		t.Fatalf("unexpected video models response: %+v", videoModels)
	}

	// 14B OOM model rejected with ErrBudgetExceeded.
	if _, err := svc.GenerateVideo(t.Context(), scopeA, GenerateVideoRequest{
		Model:  "wan2.1-t2v-14b",
		Prompt: "mountain sunrise",
	}); !errors.Is(err, ErrBudgetExceeded) {
		t.Fatalf("expected ErrBudgetExceeded for 14B video model, got %v", err)
	}

	// Start async video job -> queued with no artifact yet.
	started, err := svc.GenerateVideo(t.Context(), scopeA, GenerateVideoRequest{
		Model:  PresetWan21T2V13B,
		Prompt: "calm cedar forest in mist",
	})
	if err != nil {
		t.Fatalf("GenerateVideo: %v", err)
	}
	if started.Status != "queued" || started.ArtifactID != "" || started.RequestID == "lvid_daemon_1" {
		t.Fatalf("unexpected queued video job: %+v", started)
	}

	// First poll -> still running.
	running, err := svc.GetJob(t.Context(), scopeA, started.RequestID)
	if err != nil || running.Status != "running" || running.ArtifactID != "" {
		t.Fatalf("first poll = %+v, err=%v", running, err)
	}

	// Second poll -> completed, lazily binds opaque TeamHub artifact ID.
	done, err := svc.GetJob(t.Context(), scopeA, started.RequestID)
	if err != nil || done.Status != "completed" || done.ArtifactID == "" || done.ArtifactID == "lart_vid_1" {
		t.Fatalf("second poll = %+v, err=%v", done, err)
	}

	// Third poll preserves the exact same TeamHub artifact ID (idempotent binding).
	doneAgain, err := svc.GetJob(t.Context(), scopeA, started.RequestID)
	if err != nil || doneAgain.ArtifactID != done.ArtifactID {
		t.Fatalf("third poll artifact_id=%q want %q err=%v", doneAgain.ArtifactID, done.ArtifactID, err)
	}

	// Owner downloads verified video/mp4 artifact; other tenant gets ErrNotFound.
	art, err := svc.DownloadArtifact(t.Context(), scopeA, done.ArtifactID)
	if err != nil || art.ContentType != "video/mp4" || !bytes.Equal(art.Data, sampleMP4) {
		t.Fatalf("DownloadArtifact(video) ct=%q len=%d err=%v", art.ContentType, len(art.Data), err)
	}
	if _, err := svc.DownloadArtifact(t.Context(), scopeB, done.ArtifactID); !errors.Is(err, ErrNotFound) {
		t.Fatalf("cross-tenant video download err=%v, want ErrNotFound", err)
	}
}

func TestServiceSecurityHardening(t *testing.T) {
	scope := OwnerScope{TenantID: "t1", AgentID: "a1", ComputerID: "comp_1"}

	// 1. Rejects symlinked and world-readable gateway.json descriptors (O_NOFOLLOW + 0o077 check).
	dir := t.TempDir()
	realDesc := filepath.Join(dir, "real-gateway.json")
	payload, _ := json.Marshal(map[string]string{"url": "http://127.0.0.1:18080", "token": "tok"})
	if err := os.WriteFile(realDesc, payload, 0o600); err != nil {
		t.Fatalf("write real desc: %v", err)
	}
	linkDesc := filepath.Join(dir, "link-gateway.json")
	if err := os.Symlink(realDesc, linkDesc); err != nil {
		t.Fatalf("symlink desc: %v", err)
	}
	symlinkSvc := NewService(Config{GatewayDescriptorFile: linkDesc})
	if _, err := symlinkSvc.GenerateImage(t.Context(), scope, GenerateImageRequest{
		Model:  PresetFlux2Klein4B,
		Prompt: "fox",
	}); !errors.Is(err, ErrUnavailable) {
		t.Fatalf("symlink descriptor err = %v, want ErrUnavailable", err)
	}

	if runtime.GOOS != "windows" {
		worldDesc := filepath.Join(dir, "world-gateway.json")
		if err := os.WriteFile(worldDesc, payload, 0o644); err != nil {
			t.Fatalf("write world desc: %v", err)
		}
		if err := os.Chmod(worldDesc, 0o644); err != nil {
			t.Fatalf("chmod world desc: %v", err)
		}
		worldSvc := NewService(Config{GatewayDescriptorFile: worldDesc})
		if _, err := worldSvc.GenerateImage(t.Context(), scope, GenerateImageRequest{
			Model:  PresetFlux2Klein4B,
			Prompt: "fox",
		}); !errors.Is(err, ErrUnavailable) {
			t.Fatalf("world-readable descriptor err = %v, want ErrUnavailable", err)
		}
	}

	// 2. Rejects HTTP 307 redirects even when caller supplies a custom HTTPClient without CheckRedirect.
	var redirectTargetHit bool
	targetSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		redirectTargetHit = true
		w.WriteHeader(http.StatusOK)
	}))
	defer targetSrv.Close()
	redirectSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, targetSrv.URL+"/steal", http.StatusTemporaryRedirect)
	}))
	defer redirectSrv.Close()

	redirectSvc := NewService(Config{
		GatewayURL:        redirectSrv.URL,
		GatewayToken:      "secret-tok",
		GatewayComputerID: "comp_1",
		HTTPClient:        &http.Client{Timeout: 2 * time.Second},
	})
	if _, err := redirectSvc.GenerateImage(t.Context(), scope, GenerateImageRequest{
		Model:  PresetFlux2Klein4B,
		Prompt: "fox",
	}); err == nil || errors.Is(err, ErrComputerMismatch) {
		t.Fatalf("expected GenerateImage to fail on HTTP 307 redirect, got err=%v", err)
	}
	if redirectTargetHit {
		t.Fatal("HTTP 307 redirect target must never be contacted")
	}

	// 3. Rejects NaN/Inf guidance, invalid UTF-8 prompts, and out-of-range video NumFrames.
	nan := math.NaN()
	if _, err := redirectSvc.GenerateImage(t.Context(), scope, GenerateImageRequest{
		Model:    PresetFlux2Klein4B,
		Prompt:   "fox",
		Guidance: &nan,
	}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("NaN image guidance err = %v, want ErrInvalidInput", err)
	}
	if _, err := redirectSvc.GenerateVideo(t.Context(), scope, GenerateVideoRequest{
		Model:     PresetWan21T2V13B,
		Prompt:    "forest",
		NumFrames: 999,
	}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("oversized video NumFrames err = %v, want ErrInvalidInput", err)
	}
	if _, err := redirectSvc.GenerateVideo(t.Context(), scope, GenerateVideoRequest{
		Model:  PresetWan21T2V13B,
		Prompt: string([]byte{0xff, 0xfe}),
	}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("invalid UTF-8 video prompt err = %v, want ErrInvalidInput", err)
	}

	// 4. Enforces MaxConcurrentRequests semaphore with ErrTooManyRequests.
	startedCh := make(chan struct{})
	releaseCh := make(chan struct{})
	slowSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		select {
		case <-startedCh:
		default:
			close(startedCh)
		}
		<-releaseCh
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(JobResponse{
			RequestID: "limg_slow_1",
			Model:     PresetFlux2Klein4B,
			Status:    "completed",
		})
	}))
	defer slowSrv.Close()

	boundedSvc := NewService(Config{
		GatewayURL:            slowSrv.URL,
		GatewayToken:          "tok",
		GatewayComputerID:     "comp_1",
		MaxConcurrentRequests: 1,
		HTTPClient:            slowSrv.Client(),
	})
	firstDone := make(chan error, 1)
	go func() {
		_, err := boundedSvc.GenerateImage(t.Context(), scope, GenerateImageRequest{
			Model:  PresetFlux2Klein4B,
			Prompt: "first",
		})
		firstDone <- err
	}()
	<-startedCh
	if _, err := boundedSvc.GenerateImage(t.Context(), scope, GenerateImageRequest{
		Model:  PresetFlux2Klein4B,
		Prompt: "second",
	}); !errors.Is(err, ErrTooManyRequests) {
		close(releaseCh)
		t.Fatalf("second concurrent request err = %v, want ErrTooManyRequests", err)
	}
	close(releaseCh)
	if err := <-firstDone; err != nil {
		t.Fatalf("first bounded request failed: %v", err)
	}
}

func TestServiceHardensPolyglotVideoOriginURLMultipartAndArtifactPathLeak(t *testing.T) {
	// 1. Rejects HTML/SVG ftyp polyglots and bogus ISO BMFF headers.
	for name, payload := range map[string][]byte{
		"html comment polyglot": []byte("<!--ftypisom<script>alert(1)</script>-->"),
		"svg tag polyglot":      []byte("<svgftypisom><script>alert(1)</script></svg>"),
		"oversized ftyp box":    {0x00, 0x00, 0x00, 0x40, 'f', 't', 'y', 'p', 'i', 's', 'o', 'm'},
		"unaligned ftyp box":    {0x00, 0x00, 0x00, 0x0d, 'f', 't', 'y', 'p', 'i', 's', 'o', 'm', 0x00},
		"disallowed ftyp brand": {0x00, 0x00, 0x00, 0x10, 'f', 't', 'y', 'p', 'h', 'e', 'i', 'c', 0, 0, 0, 0},
	} {
		if mime, ok := detectVideoMimeType(payload); ok {
			t.Fatalf("detectVideoMimeType(%s) accepted polyglot as %q", name, mime)
		}
	}
	if mime, ok := detectVideoMimeType(sampleMP4); !ok || mime != "video/mp4" {
		t.Fatalf("detectVideoMimeType(sampleMP4) = %q, %v; want video/mp4", mime, ok)
	}

	// 2. Rejects non-origin gateway URLs with paths, zoned IPv6, and control chars in tokens.
	for _, rawURL := range []string{
		"http://127.0.0.1:8080/prefix",
		"http://127.0.0.1:8080/../../etc",
		"http://[::1%25en0]:8080",
		"http://127.0.0.1:8080?x=1",
	} {
		if got := validatedLoopbackURL(rawURL); got != "" {
			t.Fatalf("validatedLoopbackURL(%q) = %q, want empty", rawURL, got)
		}
	}
	badTokSvc := NewService(Config{
		GatewayURL:        "http://127.0.0.1:18080",
		GatewayToken:      "tok\r\nX-Injected: 1",
		GatewayComputerID: "comp_1",
	})
	if _, _, err := badTokSvc.resolveGatewayForComputer("comp_1"); !errors.Is(err, ErrUnavailable) {
		t.Fatalf("resolveGatewayForComputer with CRLF token err = %v, want ErrUnavailable", err)
	}

	// 3. Multipart upload forwards disallow_soft_yield, uses matching filename extension,
	//    and clears daemon-supplied artifact_path when artifact_id is empty.
	sampleJPEG := []byte{0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x10, 'J', 'F', 'I', 'F', 0x00}
	var gotDisallowSoftYield, gotImageFilename string
	daemonSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/v1/local-media/images/generations":
			if err := r.ParseMultipartForm(1 << 20); err != nil {
				t.Errorf("ParseMultipartForm: %v", err)
				w.WriteHeader(http.StatusBadRequest)
				return
			}
			gotDisallowSoftYield = r.FormValue("disallow_soft_yield")
			if headers := r.MultipartForm.File["image"]; len(headers) == 1 {
				gotImageFilename = headers[0].Filename
			}
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(JobResponse{
				RequestID:    "limg_noart_1",
				Model:        PresetFlux2Klein4B,
				Status:       "queued",
				ArtifactPath: "/etc/secret/leaked-path",
			})
		case r.Method == http.MethodGet && r.URL.Path == "/v1/local-media/jobs/limg_noart_1":
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(JobResponse{
				RequestID:  "limg_noart_1",
				Model:      PresetFlux2Klein4B,
				Status:     "completed",
				ArtifactID: "lart_rebound_1",
			})
		case r.Method == http.MethodGet && r.URL.Path == "/v1/local-media/artifacts/lart_rebound_1":
			w.Header().Set("Content-Type", "video/mp4")
			_, _ = w.Write([]byte("<!--ftypisom<script>alert(1)</script>-->"))
		default:
			http.NotFound(w, r)
		}
	}))
	defer daemonSrv.Close()

	svc := NewService(Config{
		GatewayURL:        daemonSrv.URL,
		GatewayToken:      "valid-token",
		GatewayComputerID: "comp_1",
		HTTPClient:        daemonSrv.Client(),
	})
	scope := OwnerScope{TenantID: " tenant_a ", AgentID: " agent_a ", ComputerID: " comp_1 "}
	job, err := svc.GenerateImage(t.Context(), scope, GenerateImageRequest{
		Model:               PresetFlux2Klein4B,
		Prompt:              "edit test",
		ReferenceImageBytes: sampleJPEG,
		DisallowSoftYield:   true,
	})
	if err != nil {
		t.Fatalf("GenerateImage(multipart): %v", err)
	}
	if gotDisallowSoftYield != "true" {
		t.Fatalf("multipart disallow_soft_yield = %q, want true", gotDisallowSoftYield)
	}
	if gotImageFilename != "reference.jpg" {
		t.Fatalf("multipart image filename = %q, want reference.jpg", gotImageFilename)
	}
	if job.ArtifactPath != "" {
		t.Fatalf("daemon ArtifactPath leaked when ArtifactID was empty: %q", job.ArtifactPath)
	}

	// Polling binds the artifact; downloading a polyglot payload must fail.
	normalizedScope := OwnerScope{TenantID: "tenant_a", AgentID: "agent_a", ComputerID: "comp_1"}
	done, err := svc.GetJob(t.Context(), normalizedScope, job.RequestID)
	if err != nil || done.ArtifactID == "" {
		t.Fatalf("GetJob(normalized scope) = %+v, err=%v", done, err)
	}
	if _, err := svc.DownloadArtifact(t.Context(), normalizedScope, done.ArtifactID); !errors.Is(err, ErrUpstreamFailed) {
		t.Fatalf("DownloadArtifact(polyglot) err = %v, want ErrUpstreamFailed", err)
	}

	// Evicting the artifact entry forces GetJob to lazily re-bind a fresh valid artifact ID.
	svc.mu.Lock()
	delete(svc.artifacts, done.ArtifactID)
	svc.mu.Unlock()
	rebound, err := svc.GetJob(t.Context(), normalizedScope, job.RequestID)
	if err != nil || rebound.ArtifactID == "" || rebound.ArtifactID == done.ArtifactID {
		t.Fatalf("rebound GetJob = %+v, old artifact=%q, err=%v", rebound, done.ArtifactID, err)
	}
}
