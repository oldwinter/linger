package localmedia

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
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

	// Exercise descriptor-file discovery.
	descPath := filepath.Join(t.TempDir(), "gateway.json")
	descBytes, _ := json.Marshal(map[string]string{"url": daemonSrv.URL, "token": token})
	if err := os.WriteFile(descPath, descBytes, 0o600); err != nil {
		t.Fatalf("write descriptor: %v", err)
	}

	svc := NewService(Config{
		GatewayDescriptorFile: descPath,
		HTTPClient:            daemonSrv.Client(),
	})

	models, err := svc.ListModels(t.Context(), "")
	if err != nil {
		t.Fatalf("ListModels: %v", err)
	}
	if !models.Available || !models.Installed || len(models.Models) != 2 || models.Models[0].UnitPrice != 0 {
		t.Fatalf("unexpected ListModels response: %+v", models)
	}

	scopeA := OwnerScope{TenantID: "tenant_a", AgentID: "agent_a", ComputerID: "comp_1"}
	scopeB := OwnerScope{TenantID: "tenant_b", AgentID: "agent_b", ComputerID: "comp_1"}
	scopeSameTenantOtherAgent := OwnerScope{TenantID: "tenant_a", AgentID: "agent_other", ComputerID: "comp_1"}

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
		GatewayURL:   "http://169.254.169.254:8080",
		GatewayToken: "tok",
	})
	_, err := ssrfSvc.GenerateImage(t.Context(), OwnerScope{TenantID: "t1", AgentID: "a1"}, GenerateImageRequest{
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
		GatewayURL:   notInstalledSrv.URL,
		GatewayToken: "tok",
		HTTPClient:   notInstalledSrv.Client(),
	})
	_, err = svc.GenerateImage(t.Context(), OwnerScope{TenantID: "t1", AgentID: "a1"}, GenerateImageRequest{
		Model:  PresetZImageTurbo,
		Prompt: "fox",
	})
	if !errors.Is(err, ErrNotInstalled) {
		t.Fatalf("expected ErrNotInstalled, got %v", err)
	}
}
