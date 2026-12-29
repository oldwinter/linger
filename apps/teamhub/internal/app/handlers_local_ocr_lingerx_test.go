package app

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/jackc/pgx/v5"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentauth"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentcredential"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentruntimestate"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/config"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/localmedia"
	agentapi "github.com/simplexai-labs/linger/contracts-go/teamhubagentapi"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

var ocrTestPNGBytes = []byte{
	0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A,
	0x00, 0x00, 0x00, 0x0D, 'I', 'H', 'D', 'R',
}

func TestRunLocalComputerOcrAndMultimodalONNXProjection(t *testing.T) {
	var (
		lastAction  string
		lastPayload map[string]any
	)
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body struct {
			Action  string         `json:"action"`
			Payload map[string]any `json:"payload"`
		}
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		lastAction = body.Action
		lastPayload = body.Payload
		w.Header().Set("Content-Type", "application/json")
		switch body.Action {
		case "local_ocr":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"result": map[string]any{
					"text": "LingerX Local OCR 2026",
					"lines": []map[string]any{
						{
							"text":       "LingerX Local OCR 2026",
							"confidence": 0.996,
							"box":        [][]float64{{12, 16}, {320, 16}, {320, 48}, {12, 48}},
						},
					},
					"latency_ms": 218.4,
					"provider":   "CoreMLExecutionProvider",
					"model":      "pp-ocrv6-medium",
				},
			})
		case "local_media_status":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"result": map[string]any{
					"available":            true,
					"management_available": true,
					"platform_supported":   true,
					"ocr": map[string]any{
						"installed":       true,
						"engine_ready":    true,
						"model_installed": true,
						"running":         true,
						"active_provider": "CoreMLExecutionProvider",
						"model":           "pp-ocrv6-medium",
					},
					"managed_engines": []map[string]any{
						{
							"id":                       "onnx-runtime",
							"name":                     "ONNX Runtime",
							"modality":                 "onnx",
							"state":                    "installed",
							"origin":                   "managed",
							"installed":                true,
							"running":                  true,
							"supported":                true,
							"can_install":              false,
							"can_uninstall":            true,
							"supports_service_control": false,
						},
					},
					"managed_models": []map[string]any{
						{
							"id":                       "pp-ocrv6-medium",
							"name":                     "PP-OCRv6 Medium (ONNX)",
							"engine":                   "onnx-runtime",
							"modality":                 "ocr",
							"role":                     "ocr",
							"license":                  "Apache-2.0",
							"quantization":             "FP32 ONNX",
							"repo_id":                  "PaddlePaddle/PP-OCRv6_medium_det_onnx",
							"upstream_repo_id":         "PaddlePaddle/PP-OCRv6_medium_det_onnx + PaddlePaddle/PP-OCRv6_medium_rec_onnx",
							"artifacts_count":          2,
							"estimated_disk_bytes":     146800640,
							"estimated_peak_bytes":     671088640,
							"disk_bytes":               145000000,
							"state":                    "installed",
							"origin":                   "managed",
							"installed":                true,
							"can_download":             false,
							"can_remove":               true,
							"resident":                 false,
							"supports_edit":            false,
							"requires_exclusive_lease": false,
						},
					},
				},
			})
		default:
			_ = json.NewEncoder(w).Encode(map[string]any{
				"result": map[string]any{"accepted": true, "status": map[string]any{"available": true}},
			})
		}
	}))
	defer upstream.Close()

	application := newLocalAiLabTestApp(upstream.URL, "secret-token")
	now := time.Now().UTC()
	stubLocalAiLabAccess(t, map[string]agentruntimestate.LocalComputer{
		"comp_online": {
			ComputerID: "comp_online",
			Status:     "online",
			LastSeenAt: &now,
			Owner:      agentruntimestate.LocalComputerOwner{TenantID: "tenant_space", OwnerActorID: "actor_alice"},
		},
		"comp_offline": {
			ComputerID: "comp_offline",
			Status:     "offline",
			Owner:      agentruntimestate.LocalComputerOwner{TenantID: "tenant_space", OwnerActorID: "actor_alice"},
		},
	}, "account_alice")

	params := gin.Params{{Key: "tenantId", Value: "tenant_space"}, {Key: "computerId", Value: "comp_online"}}

	// 1. Valid base64 PNG succeeds and returns structured lines + provider.
	c, rec := localAiTestContext(
		http.MethodPost,
		"/v0/tenants/tenant_space/local-computers/comp_online/local-models/ocr",
		map[string]any{
			"image_base64": "data:image/png;base64," + base64.StdEncoding.EncodeToString(ocrTestPNGBytes),
		},
		params,
	)
	application.runLocalComputerOcr(c)
	if rec.Code != http.StatusOK {
		t.Fatalf("ocr status=%d want 200 (body=%s)", rec.Code, rec.Body.String())
	}
	if lastAction != "local_ocr" || lastPayload["mime_type"] != "image/png" || lastPayload["model"] != "pp-ocrv6-medium" {
		t.Fatalf("unexpected upstream dispatch action=%q payload=%+v", lastAction, lastPayload)
	}
	var ocrResp httpapi.LocalOcrResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &ocrResp); err != nil {
		t.Fatalf("unmarshal ocr resp: %v", err)
	}
	if ocrResp.Text != "LingerX Local OCR 2026" || len(ocrResp.Lines) != 1 || ocrResp.Provider != "CoreMLExecutionProvider" {
		t.Fatalf("unexpected ocr response: %+v", ocrResp)
	}

	// 2. Non-image payload is rejected with 400 before dispatching upstream.
	lastAction = ""
	c, rec = localAiTestContext(
		http.MethodPost,
		"/v0/tenants/tenant_space/local-computers/comp_online/local-models/ocr",
		map[string]any{
			"image_base64": base64.StdEncoding.EncodeToString([]byte("plain text not image")),
		},
		params,
	)
	application.runLocalComputerOcr(c)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("invalid mime status=%d want 400 (body=%s)", rec.Code, rec.Body.String())
	}
	if lastAction != "" {
		t.Fatalf("expected no upstream dispatch on invalid image, got %q", lastAction)
	}

	// 3. Offline computer returns 503.
	offlineParams := gin.Params{{Key: "tenantId", Value: "tenant_space"}, {Key: "computerId", Value: "comp_offline"}}
	c, rec = localAiTestContext(
		http.MethodPost,
		"/v0/tenants/tenant_space/local-computers/comp_offline/local-models/ocr",
		map[string]any{"image_base64": base64.StdEncoding.EncodeToString(ocrTestPNGBytes)},
		offlineParams,
	)
	application.runLocalComputerOcr(c)
	if rec.Code != http.StatusServiceUnavailable {
		t.Fatalf("offline status=%d want 503 (body=%s)", rec.Code, rec.Body.String())
	}

	// 4. Multimodal status projects onnx-runtime engine, pp-ocrv6-medium model, and ocr status block.
	c, rec = localAiTestContext(
		http.MethodGet,
		"/v0/tenants/tenant_space/local-computers/comp_online/local-models/multimodal-status",
		nil,
		params,
	)
	application.getLocalComputerMultimodalStatus(c)
	if rec.Code != http.StatusOK {
		t.Fatalf("status=%d want 200 (body=%s)", rec.Code, rec.Body.String())
	}
	var statusView httpapi.LocalMultimodalStatusView
	if err := json.Unmarshal(rec.Body.Bytes(), &statusView); err != nil {
		t.Fatalf("unmarshal status view: %v", err)
	}
	if statusView.Ocr == nil || !statusView.Ocr.Installed || statusView.Ocr.ActiveProvider == nil || *statusView.Ocr.ActiveProvider != "CoreMLExecutionProvider" {
		t.Fatalf("unexpected projected ocr status: %+v", statusView.Ocr)
	}
	if statusView.Engines == nil || len(*statusView.Engines) != 1 || (*statusView.Engines)[0].Id != httpapi.LocalMultimodalEngineViewIdOnnxRuntime {
		t.Fatalf("unexpected projected engines: %+v", statusView.Engines)
	}
	if statusView.Models == nil || len(*statusView.Models) != 1 || (*statusView.Models)[0].Id != "pp-ocrv6-medium" || (*statusView.Models)[0].Modality != httpapi.LocalMultimodalModelViewModalityOcr {
		t.Fatalf("unexpected projected models: %+v", statusView.Models)
	}

	// 5. Multimodal actions allowlist accepts onnx-runtime and the 3 ONNX models.
	for _, tc := range [][3]string{
		{"engine", "onnx-runtime", "install"},
		{"engine", "onnx-runtime", "uninstall"},
		{"model", "qwen3-embedding-0.6b-onnx", "download"},
		{"model", "qwen3-reranker-0.6b-onnx", "download"},
		{"model", "pp-ocrv6-medium", "download"},
	} {
		if !validMultimodalActionRequest(tc[0], tc[1], tc[2]) {
			t.Fatalf("expected validMultimodalActionRequest(%q, %q, %q) = true", tc[0], tc[1], tc[2])
		}
	}
	if validMultimodalActionRequest("engine", "onnx-runtime", "start") {
		t.Fatalf("onnx-runtime should not allow explicit start action")
	}
}

func TestRunAgentLocalOcrMultipartAndAuth(t *testing.T) {
	t.Parallel()
	daemon := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost || r.URL.Path != "/v1/local-media/ocr" {
			http.NotFound(w, r)
			return
		}
		if r.Header.Get("Authorization") != "Bearer daemon-secret" {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"text": "Agent OCR OK",
			"lines": []map[string]any{
				{
					"text":       "Agent OCR OK",
					"confidence": 0.99,
					"box":        [][]float64{{0, 0}, {100, 0}, {100, 20}, {0, 20}},
				},
			},
			"latency_ms": 95.0,
			"provider":   "CPUExecutionProvider",
			"model":      "pp-ocrv6-medium",
		})
	}))
	defer daemon.Close()

	stubAuth := &stubLocalOcrAgentAuth{
		token: "th_agent_ocr_ok",
		auth: agentauth.Authorization{
			Principal: &agentcredential.Principal{
				TenantID:     "tenant_1",
				AgentID:      "agent_1",
				AgentActorID: "actor_agent_1",
				AgentType:    "general",
			},
		},
	}
	application := &App{
		cfg:       config.Config{},
		agentAuth: stubAuth,
		localMedia: localmedia.NewService(localmedia.Config{
			GatewayURL:        daemon.URL,
			GatewayToken:      "daemon-secret",
			GatewayComputerID: "comp_local_1",
		}),
		localMediaPlacement: func(_ context.Context, tenantID, agentActorID string) (string, string, error) {
			if tenantID == "tenant_1" && agentActorID == "actor_agent_1" {
				return "comp_local_1", "actor_owner_1", nil
			}
			return "", "", nil
		},
	}

	engine := gin.New()
	engine.Use(func(c *gin.Context) { c.Set("request_id", "req-local-ocr-test") })
	engine.POST("/api/agent/v1/computer/local-ocr", application.agentAPITarget, application.runAgentLocalOcr)

	// 1. Unauthenticated request returns 401.
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodPost, "/api/agent/v1/computer/local-ocr", nil)
	engine.ServeHTTP(rec, req)
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("unauth status=%d want 401 (body=%s)", rec.Code, rec.Body.String())
	}

	// 2. Multipart image upload succeeds.
	var mp bytes.Buffer
	mw := multipart.NewWriter(&mp)
	_ = mw.WriteField("model", "pp-ocrv6-medium")
	part, err := mw.CreateFormFile("image", "sample.png")
	if err != nil {
		t.Fatalf("create form file: %v", err)
	}
	_, _ = part.Write(ocrTestPNGBytes)
	_ = mw.Close()

	rec = httptest.NewRecorder()
	req = httptest.NewRequest(http.MethodPost, "/api/agent/v1/computer/local-ocr", &mp)
	req.Header.Set("Authorization", "Bearer th_agent_ocr_ok")
	req.Header.Set("Content-Type", mw.FormDataContentType())
	engine.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("multipart ocr status=%d want 200 (body=%s)", rec.Code, rec.Body.String())
	}
	if stubAuth.lastAction != "run_local_ocr" {
		t.Fatalf("action=%q want run_local_ocr", stubAuth.lastAction)
	}
	var out localmedia.OCRResult
	if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil {
		t.Fatalf("decode agent ocr output: %v", err)
	}
	if out.Text != "Agent OCR OK" || out.Provider != "CPUExecutionProvider" {
		t.Fatalf("unexpected agent ocr output: %+v", out)
	}

	// 3. Unknown model ID rejected with HTTP 400 (never echoed).
	badModelBody, _ := json.Marshal(map[string]any{
		"image_base64": base64.StdEncoding.EncodeToString(ocrTestPNGBytes),
		"model":        "alternative-ocr",
	})
	rec = httptest.NewRecorder()
	req = httptest.NewRequest(http.MethodPost, "/api/agent/v1/computer/local-ocr", bytes.NewReader(badModelBody))
	req.Header.Set("Authorization", "Bearer th_agent_ocr_ok")
	req.Header.Set("Content-Type", "application/json")
	engine.ServeHTTP(rec, req)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("unknown model status=%d want 400 (body=%s)", rec.Code, rec.Body.String())
	}
}

func TestRunAgentLocalOcrStrictMultiComputerRoutingAndErrorCodes(t *testing.T) {
	t.Parallel()
	var (
		stateMu              sync.Mutex
		localACalls          int
		localAMode           = "not_installed"
		runnerTargetComputer string
		runnerMode           string
	)
	setRunnerMode := func(m string) {
		stateMu.Lock()
		runnerMode = m
		stateMu.Unlock()
	}
	setLocalAMode := func(m string) {
		stateMu.Lock()
		localAMode = m
		stateMu.Unlock()
	}
	getLocalACalls := func() int {
		stateMu.Lock()
		defer stateMu.Unlock()
		return localACalls
	}
	getRunnerTarget := func() string {
		stateMu.Lock()
		defer stateMu.Unlock()
		return runnerTargetComputer
	}

	localADaemon := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		stateMu.Lock()
		localACalls++
		mode := localAMode
		stateMu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		if mode == "body_stall" {
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`{"text":"partial`))
			if flusher, ok := w.(http.Flusher); ok {
				flusher.Flush()
			}
			select {
			case <-time.After(320 * time.Millisecond):
			case <-r.Context().Done():
			}
			return
		}
		if mode == "airgap" {
			// Deliberately unrelated prose (no "airgap" keyword) to verify structured code propagation.
			w.WriteHeader(http.StatusConflict)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"error": map[string]any{
					"code":    "AIRGAP_BLOCKED",
					"message": "Request declined by host policy.",
				},
			})
			return
		}
		// Simulate local computer A lacking PP-OCRv6 weights (503).
		w.WriteHeader(http.StatusServiceUnavailable)
		_ = json.NewEncoder(w).Encode(map[string]any{
			"error": map[string]any{
				"code":    "LOCAL_MEDIA_NOT_INSTALLED",
				"message": "Computer A does not have PP-OCRv6 installed.",
			},
		})
	}))
	defer localADaemon.Close()

	runnerGateway := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		// Path: /v1/tenants/{t}/owners/{o}/local-computers/{computerId}/local-ai-control
		parts := strings.Split(strings.Trim(r.URL.Path, "/"), "/")
		stateMu.Lock()
		if len(parts) >= 7 {
			runnerTargetComputer = parts[6]
		}
		mode := runnerMode
		stateMu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		switch mode {
		case "airgap":
			// Deliberately unrelated prose (no "airgap" keyword) to verify structured code propagation.
			w.WriteHeader(http.StatusConflict)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"error": map[string]any{
					"code":    "AIRGAP_BLOCKED",
					"message": "Policy refused operation on remote computer.",
				},
			})
			return
		case "not_installed":
			w.WriteHeader(http.StatusServiceUnavailable)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"error": map[string]any{
					"code":    "LOCAL_MEDIA_NOT_INSTALLED",
					"message": "PP-OCRv6 not installed on computer B.",
				},
			})
			return
		case "timeout":
			w.WriteHeader(http.StatusGatewayTimeout)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"error": map[string]any{
					"code":    "LOCAL_MEDIA_TIMEOUT",
					"message": "OCR timed out on computer B.",
				},
			})
			return
		case "control_timeout":
			w.WriteHeader(http.StatusGatewayTimeout)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"error": map[string]any{
					"code":    "LOCAL_AI_CONTROL_TIMEOUT",
					"message": "Runner control request timed out.",
				},
			})
			return
		case "generic_504":
			w.WriteHeader(http.StatusGatewayTimeout)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"error": map[string]any{
					"code":    "UPSTREAM_TIMEOUT",
					"message": "Upstream timed out.",
				},
			})
			return
		case "hub_search_504":
			w.WriteHeader(http.StatusGatewayTimeout)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"error": map[string]any{
					"code":    "HUB_SEARCH_TIMEOUT",
					"message": "Hub search timed out.",
				},
			})
			return
		case "svc_unavail_504":
			w.WriteHeader(http.StatusGatewayTimeout)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"error": map[string]any{
					"code":    "SERVICE_UNAVAILABLE",
					"message": "Gateway timed out while awaiting service.",
				},
			})
			return
		case "slow_120ms":
			select {
			case <-time.After(120 * time.Millisecond):
			case <-r.Context().Done():
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"result": map[string]any{
					"text":       "Slow Remote OCR",
					"lines":      []any{},
					"latency_ms": 120.0,
					"provider":   "CPUExecutionProvider",
					"model":      localmedia.DefaultOCRModel,
				},
			})
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]any{
			"result": map[string]any{
				"text":       "Remote Computer B OCR",
				"lines":      []any{},
				"latency_ms": 140.0,
				"provider":   "CPUExecutionProvider",
				"model":      localmedia.DefaultOCRModel,
			},
		})
	}))
	defer runnerGateway.Close()

	descPath := filepath.Join(t.TempDir(), "gateway.json")
	if err := os.WriteFile(descPath, []byte(`{"url":"`+localADaemon.URL+`","token":"tok-a","computer_id":"comp_local_A"}`), 0o600); err != nil {
		t.Fatalf("write gateway.json: %v", err)
	}

	stubAuth := &stubLocalOcrAgentAuth{
		token: "th_agent_multi_ok",
		auth: agentauth.Authorization{
			Principal: &agentcredential.Principal{
				TenantID:     "tenant_1",
				AgentID:      "agent_1",
				AgentActorID: "actor_agent_1",
				AgentType:    "general",
			},
		},
	}
	placedComputer := "comp_remote_B"
	application := &App{
		cfg: config.Config{
			NodeServicesURL:           runnerGateway.URL,
			NodeServicesInternalToken: "internal-secret",
		},
		agentAuth:  stubAuth,
		localMedia: localmedia.NewService(localmedia.Config{GatewayDescriptorFile: descPath}),
		localMediaPlacement: func(_ context.Context, _ string, _ string) (string, string, error) {
			return placedComputer, "actor_owner_1", nil
		},
	}

	engine := gin.New()
	engine.Use(func(c *gin.Context) { c.Set("request_id", "req-local-ocr-multi") })
	engine.POST("/api/agent/v1/computer/local-ocr", application.agentAPITarget, application.runAgentLocalOcr)

	smallJSON, _ := json.Marshal(map[string]any{
		"image_base64": base64.StdEncoding.EncodeToString(ocrTestPNGBytes),
	})

	// 1. Target computer B routes strictly to computer B via Runner Gateway (local A is NEVER touched even though A lacks weights).
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodPost, "/api/agent/v1/computer/local-ocr", bytes.NewReader(smallJSON))
	req.Header.Set("Authorization", "Bearer th_agent_multi_ok")
	req.Header.Set("Content-Type", "application/json")
	engine.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("remote B status=%d want 200 (body=%s)", rec.Code, rec.Body.String())
	}
	if getLocalACalls() != 0 {
		t.Fatalf("local computer A MUST NOT be called for target computer B, calls=%d", getLocalACalls())
	}
	if getRunnerTarget() != "comp_remote_B" {
		t.Fatalf("runnerTargetComputer=%q want comp_remote_B", getRunnerTarget())
	}
	var out localmedia.OCRResult
	if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil || out.Text != "Remote Computer B OCR" {
		t.Fatalf("unexpected remote B response: err=%v out=%+v", err, out)
	}

	// 2. Remote computer B with image > 2.5 MiB returns clear HTTP 413 transfer ceiling error and NEVER touches local A.
	bigImg := make([]byte, localmedia.MaxOCRControlPlaneImageBytes+1024)
	copy(bigImg, ocrTestPNGBytes)
	bigJSON, _ := json.Marshal(map[string]any{
		"image_base64": base64.StdEncoding.EncodeToString(bigImg),
	})
	rec = httptest.NewRecorder()
	req = httptest.NewRequest(http.MethodPost, "/api/agent/v1/computer/local-ocr", bytes.NewReader(bigJSON))
	req.Header.Set("Authorization", "Bearer th_agent_multi_ok")
	req.Header.Set("Content-Type", "application/json")
	engine.ServeHTTP(rec, req)
	if rec.Code != http.StatusRequestEntityTooLarge {
		t.Fatalf("remote B oversized status=%d want 413 (body=%s)", rec.Code, rec.Body.String())
	}
	if getLocalACalls() != 0 {
		t.Fatalf("local computer A MUST NOT be called for oversized remote B request, calls=%d", getLocalACalls())
	}

	// 3. Structured status code & details.reason preservation over Runner Gateway:
	//    AIRGAP_BLOCKED=409 (+ details.reason="AIRGAP_BLOCKED"), NOT_INSTALLED=503,
	//    LOCAL_MEDIA_TIMEOUT/LOCAL_AI_CONTROL_TIMEOUT/generic 504 = 504.
	for _, tc := range []struct {
		mode       string
		wantStatus int
		wantReason string
	}{
		{"airgap", http.StatusConflict, "AIRGAP_BLOCKED"},
		{"not_installed", http.StatusServiceUnavailable, ""},
		{"timeout", http.StatusGatewayTimeout, ""},
		{"control_timeout", http.StatusGatewayTimeout, ""},
		{"generic_504", http.StatusGatewayTimeout, ""},
		{"hub_search_504", http.StatusGatewayTimeout, ""},
		{"svc_unavail_504", http.StatusGatewayTimeout, ""},
	} {
		setRunnerMode(tc.mode)
		rec = httptest.NewRecorder()
		req = httptest.NewRequest(http.MethodPost, "/api/agent/v1/computer/local-ocr", bytes.NewReader(smallJSON))
		req.Header.Set("Authorization", "Bearer th_agent_multi_ok")
		req.Header.Set("Content-Type", "application/json")
		engine.ServeHTTP(rec, req)
		if rec.Code != tc.wantStatus {
			t.Fatalf("runner mode %s status=%d want %d (body=%s)", tc.mode, rec.Code, tc.wantStatus, rec.Body.String())
		}
		if tc.wantReason != "" {
			var errEnv struct {
				Error struct {
					Code    string `json:"code"`
					Details *struct {
						Reason string `json:"reason"`
					} `json:"details"`
				} `json:"error"`
			}
			if err := json.Unmarshal(rec.Body.Bytes(), &errEnv); err != nil {
				t.Fatalf("runner mode %s decode error body: %v (body=%s)", tc.mode, err, rec.Body.String())
			}
			if errEnv.Error.Code != "operation_forbidden" || errEnv.Error.Details == nil || errEnv.Error.Details.Reason != tc.wantReason {
				t.Fatalf("runner mode %s expected operation_forbidden + details.reason=%q, got %+v (body=%s)", tc.mode, tc.wantReason, errEnv, rec.Body.String())
			}
		}
	}

	// 3b. Short client deadline (30ms) against slow 120ms Runner upstream MUST return HTTP 504 (not 503).
	setRunnerMode("slow_120ms")
	shortCtx, shortCancel := context.WithTimeout(context.Background(), 30*time.Millisecond)
	defer shortCancel()
	rec = httptest.NewRecorder()
	req = httptest.NewRequest(http.MethodPost, "/api/agent/v1/computer/local-ocr", bytes.NewReader(smallJSON)).WithContext(shortCtx)
	req.Header.Set("Authorization", "Bearer th_agent_multi_ok")
	req.Header.Set("Content-Type", "application/json")
	engine.ServeHTTP(rec, req)
	if rec.Code != http.StatusGatewayTimeout {
		t.Fatalf("short deadline against slow runner status=%d want 504 (body=%s)", rec.Code, rec.Body.String())
	}

	// 4. Target computer A hits local computer A directly and surfaces A's 503 LOCAL_MEDIA_NOT_INSTALLED (without misrouting).
	placedComputer = "comp_local_A"
	setRunnerMode("")
	setLocalAMode("not_installed")
	rec = httptest.NewRecorder()
	req = httptest.NewRequest(http.MethodPost, "/api/agent/v1/computer/local-ocr", bytes.NewReader(smallJSON))
	req.Header.Set("Authorization", "Bearer th_agent_multi_ok")
	req.Header.Set("Content-Type", "application/json")
	engine.ServeHTTP(rec, req)
	if rec.Code != http.StatusServiceUnavailable || getLocalACalls() != 1 {
		t.Fatalf("local A missing weights status=%d calls=%d, want (503, 1) (body=%s)", rec.Code, getLocalACalls(), rec.Body.String())
	}

	// 5. Direct loopback path on computer A returning AIRGAP_BLOCKED with unrelated prose preserves 409 + details.reason="AIRGAP_BLOCKED".
	setLocalAMode("airgap")
	rec = httptest.NewRecorder()
	req = httptest.NewRequest(http.MethodPost, "/api/agent/v1/computer/local-ocr", bytes.NewReader(smallJSON))
	req.Header.Set("Authorization", "Bearer th_agent_multi_ok")
	req.Header.Set("Content-Type", "application/json")
	engine.ServeHTTP(rec, req)
	if rec.Code != http.StatusConflict {
		t.Fatalf("direct local A airgap status=%d want 409 (body=%s)", rec.Code, rec.Body.String())
	}
	var directErrEnv struct {
		Error struct {
			Code    string `json:"code"`
			Details *struct {
				Reason string `json:"reason"`
			} `json:"details"`
		} `json:"error"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &directErrEnv); err != nil {
		t.Fatalf("direct local A airgap decode error body: %v", err)
	}
	if directErrEnv.Error.Code != "operation_forbidden" || directErrEnv.Error.Details == nil || directErrEnv.Error.Details.Reason != "AIRGAP_BLOCKED" {
		t.Fatalf("direct local A airgap expected operation_forbidden + details.reason=AIRGAP_BLOCKED, got %+v (body=%s)", directErrEnv, rec.Body.String())
	}

	// 6. Direct loopback path on computer A: 200 OK + partial flushed JSON + 320ms stall under 150ms deadline MUST return HTTP 504 (not 502).
	setLocalAMode("body_stall")
	bodyStallCtx, bodyStallCancel := context.WithTimeout(context.Background(), 150*time.Millisecond)
	defer bodyStallCancel()
	rec = httptest.NewRecorder()
	req = httptest.NewRequest(http.MethodPost, "/api/agent/v1/computer/local-ocr", bytes.NewReader(smallJSON)).WithContext(bodyStallCtx)
	req.Header.Set("Authorization", "Bearer th_agent_multi_ok")
	req.Header.Set("Content-Type", "application/json")
	engine.ServeHTTP(rec, req)
	if rec.Code != http.StatusGatewayTimeout {
		t.Fatalf("direct local A body read timeout status=%d want 504 (body=%s)", rec.Code, rec.Body.String())
	}
}

func TestRunAgentLocalOcrStaticGatewayRequiresMatchingComputerID(t *testing.T) {
	t.Parallel()
	var (
		mu    sync.Mutex
		calls int
	)
	daemon := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		mu.Lock()
		calls++
		mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"text":       "Should Not Run",
			"lines":      []any{},
			"latency_ms": 5.0,
			"provider":   "CPUExecutionProvider",
			"model":      localmedia.DefaultOCRModel,
		})
	}))
	defer daemon.Close()

	stubAuth := &stubLocalOcrAgentAuth{
		token: "th_agent_ocr_static",
		auth: agentauth.Authorization{
			Principal: &agentcredential.Principal{
				TenantID:     "tenant_1",
				AgentID:      "agent_1",
				AgentActorID: "actor_agent_1",
				AgentType:    "general",
			},
		},
	}

	payload, _ := json.Marshal(map[string]any{
		"image_base64": base64.StdEncoding.EncodeToString(ocrTestPNGBytes),
	})

	for name, boundID := range map[string]string{
		"empty":      "",
		"whitespace": "  \t\n ",
		"mismatched": "comp_other",
	} {
		t.Run(name, func(t *testing.T) {
			app := &App{
				cfg:       config.Config{},
				agentAuth: stubAuth,
				localMediaPlacement: func(_ context.Context, _, _ string) (string, string, error) {
					return "comp_local_1", "actor_owner_1", nil
				},
			}
			app.registerLocalMedia(config.Config{
				LocalMedia: config.LocalMediaConfig{
					GatewayURL:        daemon.URL,
					GatewayToken:      "daemon-secret",
					GatewayComputerID: boundID,
				},
			}, Deps{})

			engine := gin.New()
			engine.Use(func(c *gin.Context) { c.Set("request_id", "req-local-ocr-static-guard") })
			engine.POST("/api/agent/v1/computer/local-ocr", app.agentAPITarget, app.runAgentLocalOcr)

			rec := httptest.NewRecorder()
			req := httptest.NewRequest(http.MethodPost, "/api/agent/v1/computer/local-ocr", bytes.NewReader(payload))
			req.Header.Set("Authorization", "Bearer th_agent_ocr_static")
			req.Header.Set("Content-Type", "application/json")
			engine.ServeHTTP(rec, req)
			if rec.Code != http.StatusServiceUnavailable {
				t.Fatalf("static OCR (%s) status = %d, want 503 (body=%s)", name, rec.Code, rec.Body.String())
			}
			assertAgentAPIError(t, rec, agentapi.AgentApiErrorCodeDependencyUnavailable)
		})
	}
	mu.Lock()
	gotCalls := calls
	mu.Unlock()
	if gotCalls != 0 {
		t.Fatalf("static OCR daemon received %d calls for unbound/mismatched GatewayComputerID, want 0", gotCalls)
	}

	// Positive check: matching GatewayComputerID wired via registerLocalMedia reaches static daemon.
	matchedApp := &App{
		cfg:       config.Config{},
		agentAuth: stubAuth,
		localMediaPlacement: func(_ context.Context, _, _ string) (string, string, error) {
			return "comp_local_1", "actor_owner_1", nil
		},
	}
	matchedApp.registerLocalMedia(config.Config{
		LocalMedia: config.LocalMediaConfig{
			GatewayURL:        daemon.URL,
			GatewayToken:      "daemon-secret",
			GatewayComputerID: "comp_local_1",
		},
	}, Deps{})
	matchedEngine := gin.New()
	matchedEngine.Use(func(c *gin.Context) { c.Set("request_id", "req-local-ocr-static-ok") })
	matchedEngine.POST("/api/agent/v1/computer/local-ocr", matchedApp.agentAPITarget, matchedApp.runAgentLocalOcr)

	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodPost, "/api/agent/v1/computer/local-ocr", bytes.NewReader(payload))
	req.Header.Set("Authorization", "Bearer th_agent_ocr_static")
	req.Header.Set("Content-Type", "application/json")
	matchedEngine.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("static OCR (matching) status = %d, want 200 (body=%s)", rec.Code, rec.Body.String())
	}
	mu.Lock()
	gotCalls = calls
	mu.Unlock()
	if gotCalls != 1 {
		t.Fatalf("static OCR daemon received %d calls for matching GatewayComputerID, want 1", gotCalls)
	}
}

type stubLocalOcrAgentAuth struct {
	token      string
	auth       agentauth.Authorization
	lastAction string
}

func (s *stubLocalOcrAgentAuth) Authorize(_ context.Context, rawToken, action string) (agentauth.Authorization, error) {
	s.lastAction = action
	if rawToken != s.token {
		return agentauth.Authorization{}, agentauth.ErrCredentialInvalid
	}
	return s.auth, nil
}

func (s *stubLocalOcrAgentAuth) AuthorizeInTx(ctx context.Context, _ pgx.Tx, rawToken, action string) (agentauth.Authorization, error) {
	return s.Authorize(ctx, rawToken, action)
}
