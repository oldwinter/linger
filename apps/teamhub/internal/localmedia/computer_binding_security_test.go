package localmedia

import (
	"bytes"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"sync/atomic"
	"testing"
)

func newCountingMockLocalMediaServer(t *testing.T, token string, calls *atomic.Int64) *httptest.Server {
	t.Helper()
	return httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		if r.Header.Get("Authorization") != "Bearer "+token {
			w.WriteHeader(http.StatusUnauthorized)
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
				"video": map[string]any{
					"installed": true,
					"running":   false,
				},
			})
		case r.Method == http.MethodPost && r.URL.Path == "/v1/local-media/images/generations":
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(JobResponse{
				RequestID:   "limg_owner_a_1",
				Model:       PresetFlux2Klein4B,
				Status:      "completed",
				Width:       1024,
				Height:      1024,
				Steps:       4,
				SizeBytes:   len(samplePNG),
				ContentType: "image/png",
				ArtifactID:  "lart_owner_a_img",
			})
		case r.Method == http.MethodPost && r.URL.Path == "/v1/local-media/videos/generations":
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusAccepted)
			_ = json.NewEncoder(w).Encode(JobResponse{
				RequestID:       "lvid_owner_a_1",
				Modality:        "video",
				Model:           PresetWan21T2V13B,
				Status:          "queued",
				Width:           832,
				Height:          480,
				FPS:             16,
				DurationSeconds: 3,
			})
		case r.Method == http.MethodGet && r.URL.Path == "/v1/local-media/jobs/limg_owner_a_1":
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(JobResponse{
				RequestID:   "limg_owner_a_1",
				Model:       PresetFlux2Klein4B,
				Status:      "completed",
				ArtifactID:  "lart_owner_a_img",
				ContentType: "image/png",
				SizeBytes:   len(samplePNG),
			})
		case r.Method == http.MethodGet && r.URL.Path == "/v1/local-media/jobs/lvid_owner_a_1":
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(JobResponse{
				RequestID:   "lvid_owner_a_1",
				Modality:    "video",
				Model:       PresetWan21T2V13B,
				Status:      "completed",
				ArtifactID:  "lart_owner_a_vid",
				ContentType: "video/mp4",
				SizeBytes:   len(sampleMP4),
			})
		case r.Method == http.MethodGet && r.URL.Path == "/v1/local-media/artifacts/lart_owner_a_img":
			w.Header().Set("Content-Type", "image/png")
			_, _ = w.Write(samplePNG)
		case r.Method == http.MethodGet && r.URL.Path == "/v1/local-media/artifacts/lart_owner_a_vid":
			w.Header().Set("Content-Type", "video/mp4")
			_, _ = w.Write(sampleMP4)
		case r.Method == http.MethodPost && r.URL.Path == "/v1/local-media/ocr":
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"text":       "Owner A OCR",
				"lines":      []any{},
				"latency_ms": 10.0,
				"provider":   "CPUExecutionProvider",
				"model":      DefaultOCRModel,
			})
		default:
			http.NotFound(w, r)
		}
	}))
}

func assertAllMethodsFailClosedWithComputerMismatch(
	t *testing.T,
	svc *Service,
	scope OwnerScope,
	jobID string,
	artifactID string,
	calls *atomic.Int64,
) {
	t.Helper()
	calls.Store(0)

	if _, err := svc.ListModels(t.Context(), scope, ""); !errors.Is(err, ErrComputerMismatch) {
		t.Fatalf("ListModels(%+v) err = %v, want ErrComputerMismatch", scope, err)
	}
	if _, err := svc.ListModelsByType(t.Context(), scope, "image", ""); !errors.Is(err, ErrComputerMismatch) {
		t.Fatalf("ListModelsByType(image, %+v) err = %v, want ErrComputerMismatch", scope, err)
	}
	if _, err := svc.ListModelsByType(t.Context(), scope, "video", ""); !errors.Is(err, ErrComputerMismatch) {
		t.Fatalf("ListModelsByType(video, %+v) err = %v, want ErrComputerMismatch", scope, err)
	}
	if _, err := svc.GenerateImage(t.Context(), scope, GenerateImageRequest{
		Model:  PresetFlux2Klein4B,
		Prompt: "cross-computer probe",
	}); !errors.Is(err, ErrComputerMismatch) {
		t.Fatalf("GenerateImage(%+v) err = %v, want ErrComputerMismatch", scope, err)
	}
	if _, err := svc.GenerateVideo(t.Context(), scope, GenerateVideoRequest{
		Model:  PresetWan21T2V13B,
		Prompt: "cross-computer video probe",
	}); !errors.Is(err, ErrComputerMismatch) {
		t.Fatalf("GenerateVideo(%+v) err = %v, want ErrComputerMismatch", scope, err)
	}
	if _, err := svc.GetJob(t.Context(), scope, jobID); !errors.Is(err, ErrComputerMismatch) {
		t.Fatalf("GetJob(%+v, %q) err = %v, want ErrComputerMismatch", scope, jobID, err)
	}
	if _, err := svc.DownloadArtifact(t.Context(), scope, artifactID); !errors.Is(err, ErrComputerMismatch) {
		t.Fatalf("DownloadArtifact(%+v, %q) err = %v, want ErrComputerMismatch", scope, artifactID, err)
	}
	if _, err := svc.RunOCR(t.Context(), scope, OCRRequest{ImageBytes: samplePNG}); !errors.Is(err, ErrComputerMismatch) {
		t.Fatalf("RunOCR(%+v) err = %v, want ErrComputerMismatch", scope, err)
	}
	if got := calls.Load(); got != 0 {
		t.Fatalf("upstream mock gateway received %d requests on ErrComputerMismatch, want 0", got)
	}
}

func writeGatewayDescriptor(t *testing.T, descPath string, doc map[string]string) {
	t.Helper()
	raw, err := json.Marshal(doc)
	if err != nil {
		t.Fatalf("marshal descriptor: %v", err)
	}
	if err := os.WriteFile(descPath, raw, 0o600); err != nil {
		t.Fatalf("write descriptor %q: %v", descPath, err)
	}
}

func TestComputerBindingFailClosedAcrossAllLocalMediaMethods(t *testing.T) {
	const token = "binding-sec-token"
	var upstreamCalls atomic.Int64
	srv := newCountingMockLocalMediaServer(t, token, &upstreamCalls)
	defer srv.Close()

	descPath := filepath.Join(t.TempDir(), "gateway.json")
	writeGatewayDescriptor(t, descPath, map[string]string{
		"url":         srv.URL,
		"token":       token,
		"computer_id": "comp_owner_A",
	})

	svc := NewService(Config{
		GatewayDescriptorFile: descPath,
		HTTPClient:            srv.Client(),
	})

	scopeA := OwnerScope{TenantID: "tenant_A", AgentID: "agent_A", ComputerID: "comp_owner_A"}
	scopeB := OwnerScope{TenantID: "tenant_B", AgentID: "agent_B", ComputerID: "comp_remote_B"}

	// 1. Matching computer_id succeeds across all 5 methods plus ListModels and RunOCR.
	imgModels, err := svc.ListModelsByType(t.Context(), scopeA, "image", "")
	if err != nil || !imgModels.Available || !imgModels.Installed {
		t.Fatalf("matching ListModelsByType(image) = %+v, err=%v", imgModels, err)
	}
	vidModels, err := svc.ListModelsByType(t.Context(), scopeA, "video", "")
	if err != nil || !vidModels.Available || !vidModels.Installed {
		t.Fatalf("matching ListModelsByType(video) = %+v, err=%v", vidModels, err)
	}
	imgJob, err := svc.GenerateImage(t.Context(), scopeA, GenerateImageRequest{
		Model:  PresetFlux2Klein4B,
		Prompt: "studio ceramic mug",
	})
	if err != nil || imgJob.RequestID == "" || imgJob.ArtifactID == "" {
		t.Fatalf("matching GenerateImage = %+v, err=%v", imgJob, err)
	}
	gotImgJob, err := svc.GetJob(t.Context(), scopeA, imgJob.RequestID)
	if err != nil || gotImgJob.ArtifactID != imgJob.ArtifactID {
		t.Fatalf("matching GetJob(image) = %+v, err=%v", gotImgJob, err)
	}
	imgArt, err := svc.DownloadArtifact(t.Context(), scopeA, imgJob.ArtifactID)
	if err != nil || imgArt.ContentType != "image/png" || !bytes.Equal(imgArt.Data, samplePNG) {
		t.Fatalf("matching DownloadArtifact(image) ct=%q len=%d err=%v", imgArt.ContentType, len(imgArt.Data), err)
	}
	vidJob, err := svc.GenerateVideo(t.Context(), scopeA, GenerateVideoRequest{
		Model:  PresetWan21T2V13B,
		Prompt: "pine forest breeze",
	})
	if err != nil || vidJob.RequestID == "" {
		t.Fatalf("matching GenerateVideo = %+v, err=%v", vidJob, err)
	}
	vidDone, err := svc.GetJob(t.Context(), scopeA, vidJob.RequestID)
	if err != nil || vidDone.Status != "completed" || vidDone.ArtifactID == "" {
		t.Fatalf("matching GetJob(video) = %+v, err=%v", vidDone, err)
	}
	vidArt, err := svc.DownloadArtifact(t.Context(), scopeA, vidDone.ArtifactID)
	if err != nil || vidArt.ContentType != "video/mp4" || !bytes.Equal(vidArt.Data, sampleMP4) {
		t.Fatalf("matching DownloadArtifact(video) ct=%q len=%d err=%v", vidArt.ContentType, len(vidArt.Data), err)
	}
	if upstreamCalls.Load() == 0 {
		t.Fatal("expected legitimate comp_owner_A calls to reach mock gateway")
	}

	// 2. Co-located gateway.json bound to comp_owner_A + caller on comp_remote_B:
	//    ALL methods fail closed with ErrComputerMismatch and 0 upstream requests.
	assertAllMethodsFailClosedWithComputerMismatch(t, svc, scopeB, imgJob.RequestID, imgJob.ArtifactID, &upstreamCalls)

	// Even if scopeB had a stale in-memory job/artifact binding, GetJob and DownloadArtifact
	// must still fail closed with ErrComputerMismatch and 0 upstream requests.
	svc.recordOwnership(scopeB, "lmjob_stale_remote_b", "limg_owner_a_1", "lmart_stale_remote_b", "lart_owner_a_img")
	assertAllMethodsFailClosedWithComputerMismatch(t, svc, scopeB, "lmjob_stale_remote_b", "lmart_stale_remote_b", &upstreamCalls)

	// 3. Same computer (comp_owner_A) but different tenant/agent still gets ErrNotFound
	//    on GetJob and DownloadArtifact with 0 upstream requests.
	upstreamCalls.Store(0)
	scopeOtherTenantSameComp := OwnerScope{TenantID: "tenant_B", AgentID: "agent_B", ComputerID: "comp_owner_A"}
	if _, err := svc.GetJob(t.Context(), scopeOtherTenantSameComp, imgJob.RequestID); !errors.Is(err, ErrNotFound) {
		t.Fatalf("same-computer cross-tenant GetJob err = %v, want ErrNotFound", err)
	}
	if _, err := svc.DownloadArtifact(t.Context(), scopeOtherTenantSameComp, imgJob.ArtifactID); !errors.Is(err, ErrNotFound) {
		t.Fatalf("same-computer cross-tenant DownloadArtifact err = %v, want ErrNotFound", err)
	}
	if upstreamCalls.Load() != 0 {
		t.Fatalf("same-computer cross-tenant probe hit upstream %d times, want 0", upstreamCalls.Load())
	}

	// 4. Unbound gateway.json (missing computer_id) fails closed with ErrComputerMismatch
	//    and 0 upstream requests for EVERY caller, including comp_owner_A.
	writeGatewayDescriptor(t, descPath, map[string]string{
		"url":   srv.URL,
		"token": token,
	})
	assertAllMethodsFailClosedWithComputerMismatch(t, svc, scopeA, imgJob.RequestID, imgJob.ArtifactID, &upstreamCalls)
	assertAllMethodsFailClosedWithComputerMismatch(t, svc, scopeB, imgJob.RequestID, imgJob.ArtifactID, &upstreamCalls)

	// 5. Unbound gateway.json with blank/whitespace computer_id also fails closed.
	writeGatewayDescriptor(t, descPath, map[string]string{
		"url":         srv.URL,
		"token":       token,
		"computer_id": "   \t ",
	})
	assertAllMethodsFailClosedWithComputerMismatch(t, svc, scopeA, imgJob.RequestID, imgJob.ArtifactID, &upstreamCalls)

	// 6. Dynamic descriptor rebinding to comp_owner_C blocks comp_owner_A's existing job/artifact.
	writeGatewayDescriptor(t, descPath, map[string]string{
		"url":         srv.URL,
		"token":       token,
		"computer_id": "comp_owner_C",
	})
	assertAllMethodsFailClosedWithComputerMismatch(t, svc, scopeA, imgJob.RequestID, imgJob.ArtifactID, &upstreamCalls)

	// 7. Empty or whitespace scope.ComputerID fails closed even when descriptor is bound.
	writeGatewayDescriptor(t, descPath, map[string]string{
		"url":         srv.URL,
		"token":       token,
		"computer_id": "comp_owner_A",
	})
	scopeEmptyComp := OwnerScope{TenantID: "tenant_A", AgentID: "agent_A", ComputerID: "   "}
	assertAllMethodsFailClosedWithComputerMismatch(t, svc, scopeEmptyComp, imgJob.RequestID, imgJob.ArtifactID, &upstreamCalls)
}

func TestComputerBindingEnforcesConfigGatewayComputerIDAndUnconfiguredFallback(t *testing.T) {
	const token = "cfg-binding-token"
	var upstreamCalls atomic.Int64
	srv := newCountingMockLocalMediaServer(t, token, &upstreamCalls)
	defer srv.Close()

	scopeA := OwnerScope{TenantID: "tenant_A", AgentID: "agent_A", ComputerID: "comp_owner_A"}
	scopeB := OwnerScope{TenantID: "tenant_B", AgentID: "agent_B", ComputerID: "comp_remote_B"}
	scopeEmptyComp := OwnerScope{TenantID: "tenant_A", AgentID: "agent_A"}

	// 1. Explicit GatewayURL + GatewayComputerID rejects comp_remote_B and empty ComputerID with 0 upstream calls.
	cfgBoundSvc := NewService(Config{
		GatewayURL:        srv.URL,
		GatewayToken:      token,
		GatewayComputerID: "comp_owner_A",
		HTTPClient:        srv.Client(),
	})

	imgJob, err := cfgBoundSvc.GenerateImage(t.Context(), scopeA, GenerateImageRequest{
		Model:  PresetFlux2Klein4B,
		Prompt: "matching static config",
	})
	if err != nil || imgJob.RequestID == "" || imgJob.ArtifactID == "" {
		t.Fatalf("matching GatewayComputerID GenerateImage = %+v, err=%v", imgJob, err)
	}
	if _, err := cfgBoundSvc.ListModelsByType(t.Context(), scopeA, "image", ""); err != nil {
		t.Fatalf("matching GatewayComputerID ListModelsByType: %v", err)
	}
	if _, err := cfgBoundSvc.GetJob(t.Context(), scopeA, imgJob.RequestID); err != nil {
		t.Fatalf("matching GatewayComputerID GetJob: %v", err)
	}
	if _, err := cfgBoundSvc.DownloadArtifact(t.Context(), scopeA, imgJob.ArtifactID); err != nil {
		t.Fatalf("matching GatewayComputerID DownloadArtifact: %v", err)
	}

	assertAllMethodsFailClosedWithComputerMismatch(t, cfgBoundSvc, scopeB, imgJob.RequestID, imgJob.ArtifactID, &upstreamCalls)
	assertAllMethodsFailClosedWithComputerMismatch(t, cfgBoundSvc, scopeEmptyComp, imgJob.RequestID, imgJob.ArtifactID, &upstreamCalls)

	// 2. GatewayDescriptorFile + GatewayComputerID rejects mismatched scope even before reading descriptor.
	descPath := filepath.Join(t.TempDir(), "gateway.json")
	writeGatewayDescriptor(t, descPath, map[string]string{
		"url":         srv.URL,
		"token":       token,
		"computer_id": "comp_remote_B",
	})
	dualBoundSvc := NewService(Config{
		GatewayDescriptorFile: descPath,
		GatewayComputerID:     "comp_owner_A",
		HTTPClient:            srv.Client(),
	})
	assertAllMethodsFailClosedWithComputerMismatch(t, dualBoundSvc, scopeB, imgJob.RequestID, imgJob.ArtifactID, &upstreamCalls)
	assertAllMethodsFailClosedWithComputerMismatch(t, dualBoundSvc, scopeA, imgJob.RequestID, imgJob.ArtifactID, &upstreamCalls)

	// 3. Unconfigured service returns built-in catalog for valid scope.ComputerID on ListModelsByType,
	//    but still fails closed with ErrComputerMismatch when scope.ComputerID is empty.
	unconfiguredSvc := NewService(Config{})
	catalog, err := unconfiguredSvc.ListModelsByType(t.Context(), scopeA, "image", "")
	if err != nil {
		t.Fatalf("unconfigured ListModelsByType(valid scope) err = %v, want nil", err)
	}
	if catalog.Available || catalog.Warning == "" || len(catalog.Models) == 0 {
		t.Fatalf("unexpected unconfigured catalog response: %+v", catalog)
	}
	if _, err := unconfiguredSvc.ListModelsByType(t.Context(), scopeEmptyComp, "image", ""); !errors.Is(err, ErrComputerMismatch) {
		t.Fatalf("unconfigured ListModelsByType(empty ComputerID) err = %v, want ErrComputerMismatch", err)
	}
}

func TestStaticGatewayURLRequiresNonBlankMatchingGatewayComputerID(t *testing.T) {
	const token = "static-binding-token"
	var upstreamCalls atomic.Int64
	srv := newCountingMockLocalMediaServer(t, token, &upstreamCalls)
	defer srv.Close()

	descPath := filepath.Join(t.TempDir(), "gateway.json")
	writeGatewayDescriptor(t, descPath, map[string]string{
		"url":         srv.URL,
		"token":       token,
		"computer_id": "comp_owner_A",
	})

	scopeA := OwnerScope{TenantID: "tenant_A", AgentID: "agent_A", ComputerID: "comp_owner_A"}
	scopeB := OwnerScope{TenantID: "tenant_B", AgentID: "agent_B", ComputerID: "comp_remote_B"}

	cases := []struct {
		name              string
		gatewayComputerID string
		descriptorFile    string
		scope             OwnerScope
	}{
		{
			name:              "empty GatewayComputerID",
			gatewayComputerID: "",
			scope:             scopeA,
		},
		{
			name:              "whitespace-only GatewayComputerID",
			gatewayComputerID: "  \t\r\n ",
			scope:             scopeA,
		},
		{
			name:              "mismatched GatewayComputerID",
			gatewayComputerID: "comp_other_C",
			scope:             scopeA,
		},
		{
			name:              "remote caller against bound static URL",
			gatewayComputerID: "comp_owner_A",
			scope:             scopeB,
		},
		{
			name:              "static URL with empty GatewayComputerID does not fall through to descriptor",
			gatewayComputerID: "",
			descriptorFile:    descPath,
			scope:             scopeA,
		},
		{
			name:              "static URL with whitespace GatewayComputerID does not fall through to descriptor",
			gatewayComputerID: "   \t ",
			descriptorFile:    descPath,
			scope:             scopeA,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			svc := NewService(Config{
				GatewayURL:            srv.URL,
				GatewayToken:          token,
				GatewayComputerID:     tc.gatewayComputerID,
				GatewayDescriptorFile: tc.descriptorFile,
				HTTPClient:            srv.Client(),
			})
			// Seed stale ownership to ensure GetJob and DownloadArtifact still fail closed
			// before checking ownership or contacting the upstream daemon.
			svc.recordOwnership(tc.scope, "lmjob_static_seed", "limg_owner_a_1", "lmart_static_seed", "lart_owner_a_img")
			assertAllMethodsFailClosedWithComputerMismatch(t, svc, tc.scope, "lmjob_static_seed", "lmart_static_seed", &upstreamCalls)
		})
	}

	// Padded matching GatewayComputerID is trimmed and allows matching caller placement.
	upstreamCalls.Store(0)
	paddedSvc := NewService(Config{
		GatewayURL:        srv.URL,
		GatewayToken:      token,
		GatewayComputerID: "  comp_owner_A \t ",
		HTTPClient:        srv.Client(),
	})
	if _, err := paddedSvc.ListModelsByType(t.Context(), scopeA, "image", ""); err != nil {
		t.Fatalf("padded matching GatewayComputerID ListModelsByType err = %v", err)
	}
	if _, err := paddedSvc.RunOCR(t.Context(), scopeA, OCRRequest{ImageBytes: samplePNG}); err != nil {
		t.Fatalf("padded matching GatewayComputerID RunOCR err = %v", err)
	}
	if upstreamCalls.Load() != 2 {
		t.Fatalf("padded matching GatewayComputerID upstreamCalls = %d, want 2", upstreamCalls.Load())
	}
}
