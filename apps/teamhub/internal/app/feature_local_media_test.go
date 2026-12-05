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
	"testing"

	"github.com/gin-gonic/gin"
	"github.com/jackc/pgx/v5"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentauth"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentcredential"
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
	gin.SetMode(gin.TestMode)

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
			GatewayURL:   daemonSrv.URL,
			GatewayToken: daemonToken,
			HTTPClient:   daemonSrv.Client(),
		}),
		localMediaPlacement: func(_ context.Context, tenantID, agentActorID string) (string, string, error) {
			switch agentActorID {
			case "actor_alice":
				return "comp_1", "owner_1", nil
			case "actor_bob":
				return "comp_2", "owner_2", nil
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
