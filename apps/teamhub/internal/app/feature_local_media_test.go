package app

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"sync/atomic"
	"testing"

	"github.com/gin-gonic/gin"
	"github.com/jackc/pgx/v5"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentauth"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentcredential"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/config"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/localmedia"
	agentapi "github.com/simplexai-labs/linger/contracts-go/teamhubagentapi"
)

type stubLocalMediaAuthorizer struct {
	byToken map[string]agentauth.Authorization
}

func (s stubLocalMediaAuthorizer) Authorize(_ context.Context, token, action string) (agentauth.Authorization, error) {
	if action != "generate_local_media" {
		return agentauth.Authorization{}, agentauth.ErrForbidden
	}
	auth, ok := s.byToken[token]
	if !ok {
		return agentauth.Authorization{}, agentauth.ErrCredentialInvalid
	}
	return auth, nil
}

func (s stubLocalMediaAuthorizer) AuthorizeInTx(ctx context.Context, _ pgx.Tx, token, action string) (agentauth.Authorization, error) {
	return s.Authorize(ctx, token, action)
}

var testLocalMediaPNG = []byte{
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

func TestLocalMediaRoutesAuthPlacementAndRelay(t *testing.T) {
	t.Parallel()
	const daemonToken = "daemon-local-media-secret"
	daemonSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer "+daemonToken {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/v1/local-media/models":
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"available":        true,
				"installed":        true,
				"idle_ttl_seconds": 60,
			})
		case r.Method == http.MethodPost && r.URL.Path == "/v1/local-media/images/generations":
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(localmedia.JobResponse{
				RequestID:       "limg_d1",
				Model:           localmedia.PresetFlux2Klein4B,
				Status:          "completed",
				Width:           1024,
				Height:          1024,
				Steps:           4,
				SizeBytes:       len(testLocalMediaPNG),
				SHA256:          "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
				ContentType:     "image/png",
				ArtifactID:      "lart_d1",
				ArbiterStrategy: "soft_yield",
				YieldReason:     "yielded_to_modality:image",
			})
		case r.Method == http.MethodGet && r.URL.Path == "/v1/local-media/jobs/limg_d1":
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(localmedia.JobResponse{
				RequestID:   "limg_d1",
				Model:       localmedia.PresetFlux2Klein4B,
				Status:      "completed",
				ArtifactID:  "lart_d1",
				ContentType: "image/png",
				SizeBytes:   len(testLocalMediaPNG),
			})
		case r.Method == http.MethodGet && r.URL.Path == "/v1/local-media/artifacts/lart_d1":
			w.Header().Set("Content-Type", "image/png")
			_, _ = w.Write(testLocalMediaPNG)
		default:
			http.NotFound(w, r)
		}
	}))
	defer daemonSrv.Close()

	authz := stubLocalMediaAuthorizer{
		byToken: map[string]agentauth.Authorization{
			"th_agent_alice": {
				Principal: &agentcredential.Principal{
					TenantID:                 "tenant_1",
					AgentID:                  "agent_alice",
					AgentActorID:             "actor_alice",
					AgentType:                "anotherme",
					UserArtifactOwnerActorID: "owner_1",
				},
			},
			"th_agent_bob": {
				Principal: &agentcredential.Principal{
					TenantID:                 "tenant_2",
					AgentID:                  "agent_bob",
					AgentActorID:             "actor_bob",
					AgentType:                "general",
					UserArtifactOwnerActorID: "owner_2",
				},
			},
			"th_agent_unplaced": {
				Principal: &agentcredential.Principal{
					TenantID:     "tenant_1",
					AgentID:      "agent_cloud",
					AgentActorID: "actor_cloud",
					AgentType:    "general",
				},
			},
		},
	}

	app := &App{
		logger:    slog.New(slog.NewTextHandler(io.Discard, nil)),
		agentAuth: authz,
		localMedia: localmedia.NewService(localmedia.Config{
			GatewayURL:        daemonSrv.URL,
			GatewayToken:      daemonToken,
			GatewayComputerID: "comp_1",
			HTTPClient:        daemonSrv.Client(),
		}),
		localMediaPlacement: func(_ context.Context, tenantID, agentActorID string) (string, string, error) {
			switch agentActorID {
			case "actor_alice":
				return "comp_1", "owner_1", nil
			case "actor_bob":
				return "comp_1", "owner_2", nil
			default:
				return "", "", pgx.ErrNoRows
			}
		},
	}

	engine := gin.New()
	engine.Use(func(c *gin.Context) { c.Set("request_id", "req-local-media-test") })
	app.registerLocalMediaRoutes(engine)

	// 1. Missing Bearer token -> 401.
	unauthRec := httptest.NewRecorder()
	unauthReq := httptest.NewRequest(http.MethodPost, "/api/agent/v1/computer/local-media/models", nil)
	engine.ServeHTTP(unauthRec, unauthReq)
	if unauthRec.Code != http.StatusUnauthorized {
		t.Fatalf("unauth status = %d, want 401", unauthRec.Code)
	}

	// 2. Agent not placed on a Local Computer -> 403 OPERATION_FORBIDDEN.
	unplacedRec := httptest.NewRecorder()
	unplacedReq := httptest.NewRequest(http.MethodPost, "/api/agent/v1/computer/local-media/models", nil)
	unplacedReq.Header.Set("Authorization", "Bearer th_agent_unplaced")
	engine.ServeHTTP(unplacedRec, unplacedReq)
	if unplacedRec.Code != http.StatusForbidden {
		t.Fatalf("unplaced status = %d, want 403", unplacedRec.Code)
	}
	assertAgentAPIError(t, unplacedRec, agentapi.AgentApiErrorCodeOperationForbidden)

	// 3. Alice lists models -> 200 with zero unitPrice presets.
	modelsRec := httptest.NewRecorder()
	modelsReq := httptest.NewRequest(http.MethodPost, "/api/agent/v1/computer/local-media/models", bytes.NewReader([]byte(`{}`)))
	modelsReq.Header.Set("Authorization", "Bearer th_agent_alice")
	modelsReq.Header.Set("Content-Type", "application/json")
	engine.ServeHTTP(modelsRec, modelsReq)
	if modelsRec.Code != http.StatusOK {
		t.Fatalf("models status = %d body=%s", modelsRec.Code, modelsRec.Body.String())
	}

	// 4. Alice generates an edited image via multipart/form-data -> 200 with opaque TeamHub artifact path.
	var mp bytes.Buffer
	mw := multipart.NewWriter(&mp)
	_ = mw.WriteField("model", localmedia.PresetFlux2Klein4B)
	_ = mw.WriteField("prompt", "snowy fox portrait")
	part, _ := mw.CreateFormFile("image", "still.png")
	_, _ = part.Write(testLocalMediaPNG)
	_ = mw.Close()

	genRec := httptest.NewRecorder()
	genReq := httptest.NewRequest(http.MethodPost, "/api/agent/v1/computer/local-media/images/generations", &mp)
	genReq.Header.Set("Authorization", "Bearer th_agent_alice")
	genReq.Header.Set("Content-Type", mw.FormDataContentType())
	engine.ServeHTTP(genRec, genReq)
	if genRec.Code != http.StatusOK {
		t.Fatalf("generate status = %d body=%s", genRec.Code, genRec.Body.String())
	}
	var job localmedia.JobResponse
	if err := json.Unmarshal(genRec.Body.Bytes(), &job); err != nil {
		t.Fatalf("decode job: %v", err)
	}
	if job.ArtifactPath == "" || job.RequestID == "" {
		t.Fatalf("expected artifact_path and request_id, got %+v", job)
	}

	// 5. Alice downloads her generated artifact -> 200 with exact PNG bytes.
	artRec := httptest.NewRecorder()
	artReq := httptest.NewRequest(http.MethodGet, job.ArtifactPath, nil)
	artReq.Header.Set("Authorization", "Bearer th_agent_alice")
	engine.ServeHTTP(artRec, artReq)
	if artRec.Code != http.StatusOK || !bytes.Equal(artRec.Body.Bytes(), testLocalMediaPNG) {
		t.Fatalf("alice download status=%d len=%d", artRec.Code, artRec.Body.Len())
	}

	// 6. Bob (different tenant) attempting to read Alice's job or artifact -> 404 NOT_FOUND.
	bobJobRec := httptest.NewRecorder()
	bobJobReq := httptest.NewRequest(http.MethodPost, "/api/agent/v1/computer/local-media/jobs/"+job.RequestID, nil)
	bobJobReq.Header.Set("Authorization", "Bearer th_agent_bob")
	engine.ServeHTTP(bobJobRec, bobJobReq)
	if bobJobRec.Code != http.StatusNotFound {
		t.Fatalf("cross-tenant job status = %d, want 404", bobJobRec.Code)
	}

	bobArtRec := httptest.NewRecorder()
	bobArtReq := httptest.NewRequest(http.MethodGet, job.ArtifactPath, nil)
	bobArtReq.Header.Set("Authorization", "Bearer th_agent_bob")
	engine.ServeHTTP(bobArtRec, bobArtReq)
	if bobArtRec.Code != http.StatusNotFound {
		t.Fatalf("cross-tenant artifact status = %d, want 404", bobArtRec.Code)
	}
}

var testLocalMediaMP4 = []byte{
	0x00, 0x00, 0x00, 0x18,
	'f', 't', 'y', 'p',
	'i', 's', 'o', 'm',
	0x00, 0x00, 0x02, 0x00,
	'i', 's', 'o', 'm', 'm', 'p', '4', '1',
}

func TestLocalMediaVideoRouteAsyncPollAndDownload(t *testing.T) {
	t.Parallel()
	const daemonToken = "daemon-local-video-secret"
	daemonSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer "+daemonToken {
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
			_ = json.NewEncoder(w).Encode(localmedia.JobResponse{
				RequestID:       "lvid_d1",
				Modality:        "video",
				Model:           localmedia.PresetWan21T2V13B,
				Status:          "queued",
				Width:           832,
				Height:          480,
				FPS:             16,
				DurationSeconds: 3,
				ArbiterStrategy: "exclusive_lease",
			})
		case r.Method == http.MethodGet && r.URL.Path == "/v1/local-media/jobs/lvid_d1":
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(localmedia.JobResponse{
				RequestID:       "lvid_d1",
				Modality:        "video",
				Model:           localmedia.PresetWan21T2V13B,
				Status:          "completed",
				SizeBytes:       len(testLocalMediaMP4),
				ContentType:     "video/mp4",
				ArtifactID:      "lart_v1",
				ArbiterStrategy: "exclusive_lease",
				YieldReason:     "yielded_to_modality:video",
			})
		case r.Method == http.MethodGet && r.URL.Path == "/v1/local-media/artifacts/lart_v1":
			w.Header().Set("Content-Type", "video/mp4")
			_, _ = w.Write(testLocalMediaMP4)
		default:
			http.NotFound(w, r)
		}
	}))
	defer daemonSrv.Close()

	authz := stubLocalMediaAuthorizer{
		byToken: map[string]agentauth.Authorization{
			"th_agent_alice": {
				Principal: &agentcredential.Principal{
					TenantID:                 "tenant_1",
					AgentID:                  "agent_alice",
					AgentActorID:             "actor_alice",
					AgentType:                "anotherme",
					UserArtifactOwnerActorID: "owner_1",
				},
			},
		},
	}

	app := &App{
		logger:    slog.New(slog.NewTextHandler(io.Discard, nil)),
		agentAuth: authz,
		localMedia: localmedia.NewService(localmedia.Config{
			GatewayURL:        daemonSrv.URL,
			GatewayToken:      daemonToken,
			GatewayComputerID: "comp_1",
			HTTPClient:        daemonSrv.Client(),
		}),
		localMediaPlacement: func(_ context.Context, _, _ string) (string, string, error) {
			return "comp_1", "owner_1", nil
		},
	}

	engine := gin.New()
	engine.Use(func(c *gin.Context) { c.Set("request_id", "req-local-video-test") })
	app.registerLocalMediaRoutes(engine)

	// 1. List video presets.
	listRec := httptest.NewRecorder()
	listReq := httptest.NewRequest(http.MethodPost, "/api/agent/v1/computer/local-media/models", bytes.NewReader([]byte(`{"output_type":"video"}`)))
	listReq.Header.Set("Authorization", "Bearer th_agent_alice")
	listReq.Header.Set("Content-Type", "application/json")
	engine.ServeHTTP(listRec, listReq)
	if listRec.Code != http.StatusOK {
		t.Fatalf("video models status = %d body=%s", listRec.Code, listRec.Body.String())
	}

	// 2. Reject 14B OOM video model with 409 OPERATION_FORBIDDEN.
	oomRec := httptest.NewRecorder()
	oomReq := httptest.NewRequest(http.MethodPost, "/api/agent/v1/computer/local-media/videos/generations", bytes.NewReader([]byte(`{"model":"wan2.1-t2v-14b","prompt":"snow"}`)))
	oomReq.Header.Set("Authorization", "Bearer th_agent_alice")
	oomReq.Header.Set("Content-Type", "application/json")
	engine.ServeHTTP(oomRec, oomReq)
	if oomRec.Code != http.StatusConflict {
		t.Fatalf("14b video status = %d, want 409", oomRec.Code)
	}

	for _, tc := range []struct {
		daemonCode string
		want       agentapi.AgentApiErrorCode
	}{
		{"LOCAL_MEDIA_NOT_INSTALLED", agentapi.AgentApiErrorCodeProviderUnavailable},
		{"LOCAL_MEDIA_UNAVAILABLE", agentapi.AgentApiErrorCodeDependencyUnavailable},
	} {
		t.Run(tc.daemonCode, func(t *testing.T) {
			var upstreamCalls atomic.Int64
			gateway := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
				upstreamCalls.Add(1)
				w.WriteHeader(http.StatusServiceUnavailable)
				_ = json.NewEncoder(w).Encode(gin.H{"error": gin.H{"code": tc.daemonCode}})
			}))
			defer gateway.Close()
			original := app.localMedia
			defer func() { app.localMedia = original }()
			app.localMedia = localmedia.NewService(localmedia.Config{
				GatewayURL:        gateway.URL,
				GatewayToken:      daemonToken,
				GatewayComputerID: "comp_1",
				HTTPClient:        gateway.Client(),
			})
			rec := httptest.NewRecorder()
			req := httptest.NewRequest(http.MethodPost, "/api/agent/v1/computer/local-media/videos/generations", bytes.NewReader([]byte(`{"model":"wan2.1-t2v-1.3b","prompt":"snow"}`)))
			req.Header.Set("Authorization", "Bearer th_agent_alice")
			req.Header.Set("Content-Type", "application/json")
			engine.ServeHTTP(rec, req)
			if got := upstreamCalls.Load(); got != 1 {
				t.Fatalf("video submit triggered %d upstream calls, want 1", got)
			}
			var got agentapi.AgentApiErrorEnvelope
			if rec.Code != http.StatusServiceUnavailable || json.Unmarshal(rec.Body.Bytes(), &got) != nil || got.Error.Code != tc.want {
				t.Fatalf("video submit = %d %s, want 503 %s", rec.Code, rec.Body, tc.want)
			}
		})
	}

	// 3. Submit Wan2.1-T2V-1.3B async video job -> 202 Accepted.
	genRec := httptest.NewRecorder()
	genReq := httptest.NewRequest(http.MethodPost, "/api/agent/v1/computer/local-media/videos/generations", bytes.NewReader([]byte(`{"model":"wan2.1-t2v-1.3b","prompt":"misty pine forest"}`)))
	genReq.Header.Set("Authorization", "Bearer th_agent_alice")
	genReq.Header.Set("Content-Type", "application/json")
	engine.ServeHTTP(genRec, genReq)
	if genRec.Code != http.StatusAccepted {
		t.Fatalf("video generate status = %d body=%s", genRec.Code, genRec.Body.String())
	}
	var queued localmedia.JobResponse
	if err := json.Unmarshal(genRec.Body.Bytes(), &queued); err != nil {
		t.Fatalf("decode queued video job: %v", err)
	}
	if queued.RequestID == "" || queued.Status != "queued" {
		t.Fatalf("unexpected queued job: %+v", queued)
	}

	// 4. Poll job -> completed with opaque TeamHub artifact path.
	pollRec := httptest.NewRecorder()
	pollReq := httptest.NewRequest(http.MethodPost, "/api/agent/v1/computer/local-media/jobs/"+queued.RequestID, nil)
	pollReq.Header.Set("Authorization", "Bearer th_agent_alice")
	engine.ServeHTTP(pollRec, pollReq)
	if pollRec.Code != http.StatusOK {
		t.Fatalf("poll video job status = %d body=%s", pollRec.Code, pollRec.Body.String())
	}
	var done localmedia.JobResponse
	if err := json.Unmarshal(pollRec.Body.Bytes(), &done); err != nil {
		t.Fatalf("decode completed video job: %v", err)
	}
	if done.Status != "completed" || done.ArtifactPath == "" {
		t.Fatalf("unexpected completed video job: %+v", done)
	}

	// 5. Download MP4 artifact.
	artRec := httptest.NewRecorder()
	artReq := httptest.NewRequest(http.MethodGet, done.ArtifactPath, nil)
	artReq.Header.Set("Authorization", "Bearer th_agent_alice")
	engine.ServeHTTP(artRec, artReq)
	if artRec.Code != http.StatusOK || !bytes.Equal(artRec.Body.Bytes(), testLocalMediaMP4) {
		t.Fatalf("video artifact download status=%d len=%d", artRec.Code, artRec.Body.Len())
	}
}

func TestLocalMediaRoutesSecurityGuards(t *testing.T) {
	t.Parallel()
	const daemonToken = "daemon-sec-secret"
	busySrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusTooManyRequests)
		_, _ = w.Write([]byte(`{"error":{"code":"LOCAL_MEDIA_BUSY","message":"Too many pending video jobs"}}`))
	}))
	defer busySrv.Close()

	authz := stubLocalMediaAuthorizer{
		byToken: map[string]agentauth.Authorization{
			"th_agent_alice": {
				Principal: &agentcredential.Principal{
					TenantID:                 "tenant_1",
					AgentID:                  "agent_alice",
					AgentActorID:             "actor_alice",
					AgentType:                "anotherme",
					UserArtifactOwnerActorID: "owner_1",
				},
			},
			"th_agent_empty_comp": {
				Principal: &agentcredential.Principal{
					TenantID:                 "tenant_1",
					AgentID:                  "agent_empty",
					AgentActorID:             "actor_empty",
					AgentType:                "general",
					UserArtifactOwnerActorID: "owner_1",
				},
			},
		},
	}

	app := &App{
		logger:    slog.New(slog.NewTextHandler(io.Discard, nil)),
		agentAuth: authz,
		localMedia: localmedia.NewService(localmedia.Config{
			GatewayURL:        busySrv.URL,
			GatewayToken:      daemonToken,
			GatewayComputerID: "comp_1",
			HTTPClient:        busySrv.Client(),
		}),
		localMediaPlacement: func(_ context.Context, _, agentActorID string) (string, string, error) {
			if agentActorID == "actor_empty" {
				return "", "owner_1", nil
			}
			return "comp_1", "owner_1", nil
		},
	}

	engine := gin.New()
	engine.Use(func(c *gin.Context) { c.Set("request_id", "req-local-media-sec-test") })
	app.registerLocalMediaRoutes(engine)

	// 1. Empty computerID placement must fail closed with 403.
	emptyCompRec := httptest.NewRecorder()
	emptyCompReq := httptest.NewRequest(http.MethodPost, "/api/agent/v1/computer/local-media/models", bytes.NewReader([]byte(`{}`)))
	emptyCompReq.Header.Set("Authorization", "Bearer th_agent_empty_comp")
	emptyCompReq.Header.Set("Content-Type", "application/json")
	engine.ServeHTTP(emptyCompRec, emptyCompReq)
	if emptyCompRec.Code != http.StatusForbidden {
		t.Fatalf("empty computerID status = %d, want 403", emptyCompRec.Code)
	}

	// 2. Multipart part-flood (> localMediaMaxMultipartParts) rejected with 400.
	var flood bytes.Buffer
	mw := multipart.NewWriter(&flood)
	for range localMediaMaxMultipartParts + 2 {
		_ = mw.WriteField("spam", "x")
	}
	_ = mw.Close()
	floodRec := httptest.NewRecorder()
	floodReq := httptest.NewRequest(http.MethodPost, "/api/agent/v1/computer/local-media/images/generations", &flood)
	floodReq.Header.Set("Authorization", "Bearer th_agent_alice")
	floodReq.Header.Set("Content-Type", mw.FormDataContentType())
	engine.ServeHTTP(floodRec, floodReq)
	if floodRec.Code != http.StatusBadRequest {
		t.Fatalf("multipart flood status = %d, want 400", floodRec.Code)
	}

	// 3. Multipart guidance=NaN rejected with 400.
	var nanMP bytes.Buffer
	nanW := multipart.NewWriter(&nanMP)
	_ = nanW.WriteField("prompt", "fox")
	_ = nanW.WriteField("guidance", "NaN")
	_ = nanW.Close()
	nanRec := httptest.NewRecorder()
	nanReq := httptest.NewRequest(http.MethodPost, "/api/agent/v1/computer/local-media/images/generations", &nanMP)
	nanReq.Header.Set("Authorization", "Bearer th_agent_alice")
	nanReq.Header.Set("Content-Type", nanW.FormDataContentType())
	engine.ServeHTTP(nanRec, nanReq)
	if nanRec.Code != http.StatusBadRequest {
		t.Fatalf("NaN guidance multipart status = %d, want 400", nanRec.Code)
	}

	// 4. Daemon HTTP 429 LOCAL_MEDIA_BUSY maps to HTTP 429 PROVIDER_RATE_LIMITED.
	busyRec := httptest.NewRecorder()
	busyReq := httptest.NewRequest(http.MethodPost, "/api/agent/v1/computer/local-media/videos/generations", bytes.NewReader([]byte(`{"model":"wan2.1-t2v-1.3b","prompt":"snow"}`)))
	busyReq.Header.Set("Authorization", "Bearer th_agent_alice")
	busyReq.Header.Set("Content-Type", "application/json")
	engine.ServeHTTP(busyRec, busyReq)
	if busyRec.Code != http.StatusTooManyRequests {
		t.Fatalf("busy status = %d, want 429 body=%s", busyRec.Code, busyRec.Body.String())
	}
	assertAgentAPIError(t, busyRec, agentapi.AgentApiErrorCodeProviderRateLimited)
}

func TestLocalMediaRoutesComputerBindingFailClosed(t *testing.T) {
	t.Parallel()
	const daemonToken = "daemon-binding-secret"
	var upstreamCalls atomic.Int64
	daemonSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		upstreamCalls.Add(1)
		if r.Header.Get("Authorization") != "Bearer "+daemonToken {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/v1/local-media/models":
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"available": true,
				"installed": true,
				"video":     map[string]any{"installed": true, "running": false},
			})
		case r.Method == http.MethodPost && r.URL.Path == "/v1/local-media/images/generations":
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(localmedia.JobResponse{
				RequestID:   "limg_owner_a",
				Model:       localmedia.PresetFlux2Klein4B,
				Status:      "completed",
				ArtifactID:  "lart_owner_a",
				ContentType: "image/png",
				SizeBytes:   len(testLocalMediaPNG),
			})
		case r.Method == http.MethodPost && r.URL.Path == "/v1/local-media/videos/generations":
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusAccepted)
			_ = json.NewEncoder(w).Encode(localmedia.JobResponse{
				RequestID: "lvid_owner_a",
				Modality:  "video",
				Model:     localmedia.PresetWan21T2V13B,
				Status:    "queued",
			})
		case r.Method == http.MethodGet && r.URL.Path == "/v1/local-media/jobs/limg_owner_a":
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(localmedia.JobResponse{
				RequestID:  "limg_owner_a",
				Model:      localmedia.PresetFlux2Klein4B,
				Status:     "completed",
				ArtifactID: "lart_owner_a",
			})
		case r.Method == http.MethodGet && r.URL.Path == "/v1/local-media/artifacts/lart_owner_a":
			w.Header().Set("Content-Type", "image/png")
			_, _ = w.Write(testLocalMediaPNG)
		default:
			http.NotFound(w, r)
		}
	}))
	defer daemonSrv.Close()

	descPath := filepath.Join(t.TempDir(), "gateway.json")
	writeDesc := func(doc map[string]string) {
		raw, err := json.Marshal(doc)
		if err != nil {
			t.Fatalf("marshal descriptor: %v", err)
		}
		if err := os.WriteFile(descPath, raw, 0o600); err != nil {
			t.Fatalf("write descriptor: %v", err)
		}
	}
	writeDesc(map[string]string{
		"url":         daemonSrv.URL,
		"token":       daemonToken,
		"computer_id": "comp_owner_A",
	})

	authz := stubLocalMediaAuthorizer{
		byToken: map[string]agentauth.Authorization{
			"th_agent_owner_a": {
				Principal: &agentcredential.Principal{
					TenantID:                 "tenant_A",
					AgentID:                  "agent_A",
					AgentActorID:             "actor_A",
					AgentType:                "anotherme",
					UserArtifactOwnerActorID: "owner_A",
				},
			},
			"th_agent_remote_b": {
				Principal: &agentcredential.Principal{
					TenantID:                 "tenant_B",
					AgentID:                  "agent_B",
					AgentActorID:             "actor_B",
					AgentType:                "general",
					UserArtifactOwnerActorID: "owner_B",
				},
			},
		},
	}

	app := &App{
		logger:    slog.New(slog.NewTextHandler(io.Discard, nil)),
		agentAuth: authz,
		localMedia: localmedia.NewService(localmedia.Config{
			GatewayDescriptorFile: descPath,
			HTTPClient:            daemonSrv.Client(),
		}),
		localMediaPlacement: func(_ context.Context, _, agentActorID string) (string, string, error) {
			if agentActorID == "actor_A" {
				return "comp_owner_A", "owner_A", nil
			}
			return "comp_remote_B", "owner_B", nil
		},
	}

	engine := gin.New()
	engine.Use(func(c *gin.Context) { c.Set("request_id", "req-local-media-binding-test") })
	app.registerLocalMediaRoutes(engine)

	// 1. Owner A on comp_owner_A succeeds on image generation and produces real job & artifact IDs.
	genRec := httptest.NewRecorder()
	genReq := httptest.NewRequest(http.MethodPost, "/api/agent/v1/computer/local-media/images/generations", bytes.NewReader([]byte(`{"prompt":"owner a lamp"}`)))
	genReq.Header.Set("Authorization", "Bearer th_agent_owner_a")
	genReq.Header.Set("Content-Type", "application/json")
	engine.ServeHTTP(genRec, genReq)
	if genRec.Code != http.StatusOK {
		t.Fatalf("owner A generate status = %d body=%s", genRec.Code, genRec.Body.String())
	}
	var ownerJob localmedia.JobResponse
	if err := json.Unmarshal(genRec.Body.Bytes(), &ownerJob); err != nil {
		t.Fatalf("decode owner A job: %v", err)
	}

	// 2. Remote B on comp_remote_B fails closed with 503 dependency_unavailable and 0 upstream calls
	//    across ALL 5 local-media routes.
	assertAllRoutesFailClosed := func(token string) {
		t.Helper()
		upstreamCalls.Store(0)
		requests := []struct {
			name   string
			method string
			path   string
			body   string
		}{
			{"models_image", http.MethodPost, "/api/agent/v1/computer/local-media/models", `{"output_type":"image"}`},
			{"models_video", http.MethodPost, "/api/agent/v1/computer/local-media/models", `{"output_type":"video"}`},
			{"images", http.MethodPost, "/api/agent/v1/computer/local-media/images/generations", `{"prompt":"probe"}`},
			{"videos", http.MethodPost, "/api/agent/v1/computer/local-media/videos/generations", `{"model":"wan2.1-t2v-1.3b","prompt":"probe"}`},
			{"jobs", http.MethodPost, "/api/agent/v1/computer/local-media/jobs/" + ownerJob.RequestID, ``},
			{"artifacts", http.MethodGet, ownerJob.ArtifactPath, ``},
		}
		for _, tc := range requests {
			var bodyReader io.Reader
			if tc.body != "" {
				bodyReader = bytes.NewReader([]byte(tc.body))
			}
			rec := httptest.NewRecorder()
			req := httptest.NewRequest(tc.method, tc.path, bodyReader)
			req.Header.Set("Authorization", "Bearer "+token)
			if tc.body != "" {
				req.Header.Set("Content-Type", "application/json")
			}
			engine.ServeHTTP(rec, req)
			if rec.Code != http.StatusServiceUnavailable {
				t.Fatalf("%s (%s) status = %d, want 503 body=%s", tc.name, token, rec.Code, rec.Body.String())
			}
			assertAgentAPIError(t, rec, agentapi.AgentApiErrorCodeDependencyUnavailable)
		}
		if got := upstreamCalls.Load(); got != 0 {
			t.Fatalf("token %s triggered %d upstream calls on computer mismatch, want 0", token, got)
		}
	}

	assertAllRoutesFailClosed("th_agent_remote_b")

	// 3. Unbound descriptor (missing computer_id) fails closed even for owner A with 0 upstream calls.
	writeDesc(map[string]string{
		"url":   daemonSrv.URL,
		"token": daemonToken,
	})
	assertAllRoutesFailClosed("th_agent_owner_a")
}

func TestLocalMediaRoutesStaticGatewayComputerIDWiringAndFailClosed(t *testing.T) {
	t.Parallel()
	const daemonToken = "daemon-static-binding-secret"
	var upstreamCalls atomic.Int64
	daemonSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		upstreamCalls.Add(1)
		if r.Header.Get("Authorization") != "Bearer "+daemonToken {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/v1/local-media/models":
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"available": true,
				"installed": true,
				"video":     map[string]any{"installed": true, "running": false},
			})
		case r.Method == http.MethodPost && r.URL.Path == "/v1/local-media/images/generations":
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(localmedia.JobResponse{
				RequestID:   "limg_static_a",
				Model:       localmedia.PresetFlux2Klein4B,
				Status:      "completed",
				ArtifactID:  "lart_static_a",
				ContentType: "image/png",
				SizeBytes:   len(testLocalMediaPNG),
			})
		case r.Method == http.MethodPost && r.URL.Path == "/v1/local-media/videos/generations":
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusAccepted)
			_ = json.NewEncoder(w).Encode(localmedia.JobResponse{
				RequestID: "lvid_static_a",
				Modality:  "video",
				Model:     localmedia.PresetWan21T2V13B,
				Status:    "queued",
			})
		case r.Method == http.MethodGet && r.URL.Path == "/v1/local-media/jobs/limg_static_a":
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(localmedia.JobResponse{
				RequestID:  "limg_static_a",
				Model:      localmedia.PresetFlux2Klein4B,
				Status:     "completed",
				ArtifactID: "lart_static_a",
			})
		case r.Method == http.MethodGet && r.URL.Path == "/v1/local-media/artifacts/lart_static_a":
			w.Header().Set("Content-Type", "image/png")
			_, _ = w.Write(testLocalMediaPNG)
		default:
			http.NotFound(w, r)
		}
	}))
	defer daemonSrv.Close()

	authz := stubLocalMediaAuthorizer{
		byToken: map[string]agentauth.Authorization{
			"th_agent_owner_a": {
				Principal: &agentcredential.Principal{
					TenantID:                 "tenant_A",
					AgentID:                  "agent_A",
					AgentActorID:             "actor_A",
					AgentType:                "anotherme",
					UserArtifactOwnerActorID: "owner_A",
				},
			},
			"th_agent_remote_b": {
				Principal: &agentcredential.Principal{
					TenantID:                 "tenant_B",
					AgentID:                  "agent_B",
					AgentActorID:             "actor_B",
					AgentType:                "general",
					UserArtifactOwnerActorID: "owner_B",
				},
			},
		},
	}

	buildEngine := func(gatewayComputerID string) *gin.Engine {
		t.Helper()
		app := &App{
			logger:    slog.New(slog.NewTextHandler(io.Discard, nil)),
			agentAuth: authz,
			localMediaPlacement: func(_ context.Context, _, agentActorID string) (string, string, error) {
				if agentActorID == "actor_A" {
					return "comp_owner_A", "owner_A", nil
				}
				return "comp_remote_B", "owner_B", nil
			},
		}
		app.registerLocalMedia(config.Config{
			LocalMedia: config.LocalMediaConfig{
				GatewayURL:        daemonSrv.URL,
				GatewayToken:      daemonToken,
				GatewayComputerID: gatewayComputerID,
			},
		}, Deps{})
		engine := gin.New()
		engine.Use(func(c *gin.Context) { c.Set("request_id", "req-local-media-static-binding-test") })
		app.registerLocalMediaRoutes(engine)
		return engine
	}

	// 1. registerLocalMedia wires GatewayComputerID so matching owner A succeeds.
	boundEngine := buildEngine("comp_owner_A")
	genRec := httptest.NewRecorder()
	genReq := httptest.NewRequest(http.MethodPost, "/api/agent/v1/computer/local-media/images/generations", bytes.NewReader([]byte(`{"prompt":"wired static test"}`)))
	genReq.Header.Set("Authorization", "Bearer th_agent_owner_a")
	genReq.Header.Set("Content-Type", "application/json")
	boundEngine.ServeHTTP(genRec, genReq)
	if genRec.Code != http.StatusOK {
		t.Fatalf("wired matching owner A status = %d body=%s", genRec.Code, genRec.Body.String())
	}
	var ownerJob localmedia.JobResponse
	if err := json.Unmarshal(genRec.Body.Bytes(), &ownerJob); err != nil {
		t.Fatalf("decode wired owner A job: %v", err)
	}
	if ownerJob.RequestID == "" || ownerJob.ArtifactPath == "" {
		t.Fatalf("expected request_id and artifact_path, got %+v", ownerJob)
	}

	assertAllRoutes503ZeroCalls := func(label string, engine *gin.Engine, token string) {
		t.Helper()
		upstreamCalls.Store(0)
		requests := []struct {
			name   string
			method string
			path   string
			body   string
		}{
			{"models_image", http.MethodPost, "/api/agent/v1/computer/local-media/models", `{"output_type":"image"}`},
			{"models_video", http.MethodPost, "/api/agent/v1/computer/local-media/models", `{"output_type":"video"}`},
			{"images", http.MethodPost, "/api/agent/v1/computer/local-media/images/generations", `{"prompt":"probe"}`},
			{"videos", http.MethodPost, "/api/agent/v1/computer/local-media/videos/generations", `{"model":"wan2.1-t2v-1.3b","prompt":"probe"}`},
			{"jobs", http.MethodPost, "/api/agent/v1/computer/local-media/jobs/" + ownerJob.RequestID, ``},
			{"artifacts", http.MethodGet, ownerJob.ArtifactPath, ``},
		}
		for _, tc := range requests {
			var bodyReader io.Reader
			if tc.body != "" {
				bodyReader = bytes.NewReader([]byte(tc.body))
			}
			rec := httptest.NewRecorder()
			req := httptest.NewRequest(tc.method, tc.path, bodyReader)
			req.Header.Set("Authorization", "Bearer "+token)
			if tc.body != "" {
				req.Header.Set("Content-Type", "application/json")
			}
			engine.ServeHTTP(rec, req)
			if rec.Code != http.StatusServiceUnavailable {
				t.Fatalf("%s/%s status = %d, want 503 body=%s", label, tc.name, rec.Code, rec.Body.String())
			}
			assertAgentAPIError(t, rec, agentapi.AgentApiErrorCodeDependencyUnavailable)
		}
		if got := upstreamCalls.Load(); got != 0 {
			t.Fatalf("%s triggered %d upstream calls, want 0", label, got)
		}
	}

	// 2. Remote B against comp_owner_A fails closed with 503 dependency_unavailable and 0 upstream calls.
	assertAllRoutes503ZeroCalls("mismatched_remote_b", boundEngine, "th_agent_remote_b")

	// 3. Static GatewayURL with empty GatewayComputerID fails closed for owner A with 0 upstream calls.
	assertAllRoutes503ZeroCalls("empty_gateway_computer_id", buildEngine(""), "th_agent_owner_a")

	// 4. Static GatewayURL with whitespace-only GatewayComputerID fails closed for owner A with 0 upstream calls.
	assertAllRoutes503ZeroCalls("whitespace_gateway_computer_id", buildEngine("   \t\n "), "th_agent_owner_a")
}
