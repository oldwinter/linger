package app

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gin-gonic/gin"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentruntimestate"
	"github.com/simplexai-labs/linger/contracts-go/teamhubagentapi"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

func TestLocalCustomModelsPublicHandlersAuthzAirgapTimeoutAndBuiltinProtection(t *testing.T) {
	var lastAction string
	var lastPayload map[string]any
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body struct {
			Action  string         `json:"action"`
			Payload map[string]any `json:"payload"`
		}
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			http.Error(w, "bad json", http.StatusBadRequest)
			return
		}
		lastAction = body.Action
		lastPayload = body.Payload

		switch body.Action {
		case "local_custom_models_list":
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"result": map[string]any{
					"models": []map[string]any{
						{
							"id":                      "custom-user-onnx",
							"name":                    "User ONNX",
							"origin":                  "local_import",
							"category":                "embedding",
							"format":                  "onnx",
							"engine":                  "onnx-runtime",
							"local_path":              "/Users/demo/models/bge-onnx",
							"estimated_disk_bytes":    1024,
							"disk_bytes":              1024,
							"state":                   "installed",
							"installed":               true,
							"can_remove":              true,
							"deletes_files_on_remove": false,
						},
					},
				},
			})
		case "local_custom_models_probe":
			if body.Payload["repo_id"] == "airgap/blocked" {
				w.Header().Set("Content-Type", "application/json")
				w.WriteHeader(http.StatusConflict)
				_ = json.NewEncoder(w).Encode(map[string]any{
					"error": map[string]any{
						"code":    "AIRGAP_BLOCKED",
						"message": "Air-Gapped Mode is active.",
					},
				})
				return
			}
			if body.Payload["repo_id"] == "slow/timeout" {
				w.Header().Set("Content-Type", "application/json")
				w.WriteHeader(http.StatusGatewayTimeout)
				_ = json.NewEncoder(w).Encode(map[string]any{
					"error": map[string]any{
						"code":    "LOCAL_AI_CONTROL_TIMEOUT",
						"message": "Probe timed out.",
					},
				})
				return
			}
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"result": map[string]any{
					"repo_id":              body.Payload["repo_id"],
					"source":               "huggingface",
					"suggested_id":         "custom-baai-bge-m3-onnx",
					"suggested_name":       "bge-m3-onnx",
					"detected_format":      "onnx",
					"suggested_category":   "embedding",
					"suggested_engine":     "onnx-runtime",
					"estimated_disk_bytes": 524288000,
					"estimated_peak_bytes": 681574400,
					"file_count":           4,
					"weight_file_count":    1,
					"has_weights":          true,
					"fit":                  "comfortable",
				},
			})
		case "local_custom_models_install":
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"result": map[string]any{
					"accepted": true,
					"model": map[string]any{
						"id":                      "custom-user-dir",
						"name":                    "User Local Dir",
						"origin":                  "local_import",
						"category":                "asr",
						"format":                  "onnx",
						"engine":                  "sherpa-onnx",
						"local_path":              body.Payload["local_path"],
						"estimated_disk_bytes":    4096,
						"disk_bytes":              4096,
						"state":                   "installed",
						"installed":               true,
						"can_remove":              true,
						"deletes_files_on_remove": false,
					},
					"models": []map[string]any{},
				},
			})
		case "local_custom_models_remove":
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"result": map[string]any{
					"id":            body.Payload["model_id"],
					"origin":        "local_import",
					"removed":       true,
					"deleted_files": false,
					"models":        []map[string]any{},
				},
			})
		case "local_models_hub_search":
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"result": map[string]any{
					"query":             body.Payload["query"],
					"hub":               body.Payload["hub"],
					"format":            body.Payload["format"],
					"modality":          body.Payload["modality"],
					"platform":          "darwin",
					"arch":              "arm64",
					"supported_formats": []string{"mlx", "gguf", "onnx", "sherpa-onnx"},
					"results":           []map[string]any{},
					"warnings":          []map[string]any{},
				},
			})
		default:
			http.Error(w, "unexpected action", http.StatusBadRequest)
		}
	}))
	defer upstream.Close()

	application := newLocalAiLabTestApp(upstream.URL, "secret-token")
	now := time.Now().UTC()
	stubLocalAiLabAccess(t, map[string]agentruntimestate.LocalComputer{
		"comp_1": {
			ComputerID: "comp_1",
			Status:     "online",
			LastSeenAt: &now,
			Owner: agentruntimestate.LocalComputerOwner{
				TenantID:     "ten_1",
				OwnerActorID: "actor_owner",
			},
		},
	}, "acct_owner")

	ownerSession := localAiTestSessionFor("acct_owner", "actor_owner", "ten_1")
	otherSession := localAiTestSessionFor("acct_other", "actor_other", "ten_1")
	params := gin.Params{{Key: "tenantId", Value: "ten_1"}, {Key: "computerId", Value: "comp_1"}}

	// 1. Non-owner is strictly denied (403/404).
	cDenied, recDenied := localAiTestContextWithSession(http.MethodGet, "/v0/tenants/ten_1/local-computers/comp_1/local-models/custom", nil, params, otherSession)
	application.listLocalComputerCustomModels(cDenied)
	if recDenied.Code != http.StatusForbidden && recDenied.Code != http.StatusNotFound {
		t.Fatalf("expected non-owner rejection, got %d", recDenied.Code)
	}

	// 2. Owner list returns projected custom models.
	cList, recList := localAiTestContextWithSession(http.MethodGet, "/v0/tenants/ten_1/local-computers/comp_1/local-models/custom", nil, params, ownerSession)
	application.listLocalComputerCustomModels(cList)
	if recList.Code != http.StatusOK {
		t.Fatalf("list expected 200, got %d: %s", recList.Code, recList.Body.String())
	}
	var listResp httpapi.LocalCustomModelListResponse
	if err := json.Unmarshal(recList.Body.Bytes(), &listResp); err != nil {
		t.Fatal(err)
	}
	if len(listResp.Models) != 1 || listResp.Models[0].Id != "custom-user-onnx" || listResp.Models[0].Origin != httpapi.LocalCustomModelOriginLocalImport {
		t.Fatalf("unexpected custom list response: %+v", listResp)
	}

	// 3. Probe: rejects bad repo_id with 400, passes through 409 AIRGAP_BLOCKED and 504 timeout, succeeds on valid repo.
	cBadRepo, recBadRepo := localAiTestContextWithSession(http.MethodPost, "/v0/tenants/ten_1/local-computers/comp_1/local-models/custom/probe", map[string]any{"repo_id": "https://evil.test/a/b"}, params, ownerSession)
	application.probeLocalComputerCustomModel(cBadRepo)
	if recBadRepo.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 for URL repo_id, got %d", recBadRepo.Code)
	}

	cAirgap, recAirgap := localAiTestContextWithSession(http.MethodPost, "/v0/tenants/ten_1/local-computers/comp_1/local-models/custom/probe", map[string]any{"repo_id": "airgap/blocked"}, params, ownerSession)
	application.probeLocalComputerCustomModel(cAirgap)
	if recAirgap.Code != http.StatusConflict {
		t.Fatalf("expected 409 AIRGAP_BLOCKED, got %d: %s", recAirgap.Code, recAirgap.Body.String())
	}

	cTimeout, recTimeout := localAiTestContextWithSession(http.MethodPost, "/v0/tenants/ten_1/local-computers/comp_1/local-models/custom/probe", map[string]any{"repo_id": "slow/timeout"}, params, ownerSession)
	application.probeLocalComputerCustomModel(cTimeout)
	if recTimeout.Code != http.StatusGatewayTimeout {
		t.Fatalf("expected 504 timeout passthrough, got %d: %s", recTimeout.Code, recTimeout.Body.String())
	}

	cProbe, recProbe := localAiTestContextWithSession(http.MethodPost, "/v0/tenants/ten_1/local-computers/comp_1/local-models/custom/probe", map[string]any{"repo_id": "BAAI/bge-m3-onnx", "source": "huggingface"}, params, ownerSession)
	application.probeLocalComputerCustomModel(cProbe)
	if recProbe.Code != http.StatusOK {
		t.Fatalf("expected 200 probe, got %d: %s", recProbe.Code, recProbe.Body.String())
	}
	var probeResp httpapi.LocalCustomModelProbeResponse
	if err := json.Unmarshal(recProbe.Body.Bytes(), &probeResp); err != nil {
		t.Fatal(err)
	}
	if probeResp.DetectedFormat != "onnx" || probeResp.SuggestedEngine != "onnx-runtime" || !probeResp.HasWeights {
		t.Fatalf("unexpected probe response: %+v", probeResp)
	}

	// 4. Local import works and built-in model IDs are protected on install & remove.
	cBuiltin, recBuiltin := localAiTestContextWithSession(http.MethodPost, "/v0/tenants/ten_1/local-computers/comp_1/local-models/custom", map[string]any{
		"mode":       "local_import",
		"local_path": "/Users/demo/models",
		"model_id":   "pp-ocrv6-medium",
	}, params, ownerSession)
	application.installLocalComputerCustomModel(cBuiltin)
	if recBuiltin.Code != http.StatusConflict {
		t.Fatalf("expected 409 BUILTIN_MODEL_PROTECTED on install, got %d", recBuiltin.Code)
	}

	cImport, recImport := localAiTestContextWithSession(http.MethodPost, "/v0/tenants/ten_1/local-computers/comp_1/local-models/custom", map[string]any{
		"mode":       "local_import",
		"local_path": "/Users/demo/models/asr",
		"category":   "asr",
		"model_id":   "custom-user-dir",
	}, params, ownerSession)
	application.installLocalComputerCustomModel(cImport)
	if recImport.Code != http.StatusOK {
		t.Fatalf("expected 200 local_import, got %d: %s", recImport.Code, recImport.Body.String())
	}

	rmParamsBuiltin := append(append(gin.Params{}, params...), gin.Param{Key: "modelId", Value: "lx-kokoro-v1.1-multi"})
	cRmBuiltin, recRmBuiltin := localAiTestContextWithSession(http.MethodDelete, "/v0/tenants/ten_1/local-computers/comp_1/local-models/custom/lx-kokoro-v1.1-multi", nil, rmParamsBuiltin, ownerSession)
	application.removeLocalComputerCustomModel(cRmBuiltin)
	if recRmBuiltin.Code != http.StatusConflict {
		t.Fatalf("expected 409 BUILTIN_MODEL_PROTECTED on remove, got %d", recRmBuiltin.Code)
	}

	rmParamsCustom := append(append(gin.Params{}, params...), gin.Param{Key: "modelId", Value: "custom-user-dir"})
	cRm, recRm := localAiTestContextWithSession(http.MethodDelete, "/v0/tenants/ten_1/local-computers/comp_1/local-models/custom/custom-user-dir", nil, rmParamsCustom, ownerSession)
	application.removeLocalComputerCustomModel(cRm)
	if recRm.Code != http.StatusOK {
		t.Fatalf("expected 200 custom remove, got %d: %s", recRm.Code, recRm.Body.String())
	}

	// 5. Hub search forwards modality + onnx/sherpa-onnx formats cleanly.
	cHub, recHub := localAiTestContextWithSession(http.MethodGet, "/v0/tenants/ten_1/local-computers/comp_1/local-models/hub-search?q=kokoro&format=sherpa-onnx&modality=tts", nil, params, ownerSession)
	application.searchLocalModelsHub(cHub)
	if recHub.Code != http.StatusOK {
		t.Fatalf("expected 200 hub search with modality=tts&format=sherpa-onnx, got %d: %s", recHub.Code, recHub.Body.String())
	}
	if lastAction != "local_models_hub_search" || lastPayload["modality"] != "tts" || lastPayload["format"] != "sherpa-onnx" {
		t.Fatalf("hub search did not forward modality/format: action=%q payload=%+v", lastAction, lastPayload)
	}
}

func TestProjectLocalMultimodalStatusViewAudioEnginesAndMemoryPoolBreakdown(t *testing.T) {
	t.Parallel()

	view := projectLocalMultimodalStatusView("comp_1", true, map[string]any{
		"available":            true,
		"management_available": true,
		"platform_supported":   true,
		"arbiter": map[string]any{
			"safe_budget_bytes":       int64(18 * 1024 * 1024 * 1024),
			"host_total_memory_bytes": int64(24 * 1024 * 1024 * 1024),
			"pinned_bytes":            int64(512 * 1024 * 1024),
			"loaded_llm_bytes":        int64(4 * 1024 * 1024 * 1024),
			"active_multimodal_bytes": int64(0),
			"onnx_resident_bytes":     int64(256 * 1024 * 1024),
			"audio_resident_bytes":    int64(384 * 1024 * 1024),
			"onnx_active_models":      []any{"pp-ocrv6-medium"},
			"audio_active_models":     []any{"lx-kokoro-v1.1-multi"},
		},
		"managed_engines": []any{
			map[string]any{"id": "sherpa-onnx", "name": "Sherpa-ONNX", "modality": "audio", "state": "installed", "origin": "managed", "installed": true},
			map[string]any{"id": "mlx-audio", "name": "MLX Audio", "modality": "audio", "state": "absent", "origin": "none", "installed": false},
		},
		"managed_models": []any{
			map[string]any{"id": "lx-kokoro-v1.1-multi", "name": "Kokoro 82M", "engine": "sherpa-onnx", "modality": "audio", "role": "tts", "state": "installed", "origin": "managed", "installed": true},
		},
		"custom_models": []any{
			map[string]any{"id": "custom-bge-m3", "name": "BGE M3 Custom", "origin": "remote", "category": "embedding", "format": "onnx", "engine": "onnx-runtime", "state": "installed", "installed": true, "can_remove": true},
		},
	})

	if view.Arbiter == nil || view.Arbiter.OnnxResidentBytes == nil || *view.Arbiter.OnnxResidentBytes != 256*1024*1024 {
		t.Fatalf("expected onnx_resident_bytes=256MiB, got %+v", view.Arbiter)
	}
	if view.Arbiter.AudioResidentBytes == nil || *view.Arbiter.AudioResidentBytes != 384*1024*1024 {
		t.Fatalf("expected audio_resident_bytes=384MiB, got %+v", view.Arbiter)
	}
	if view.Engines == nil || len(*view.Engines) != 2 {
		t.Fatalf("expected 2 audio engines projected, got %+v", view.Engines)
	}
	if view.Models == nil || len(*view.Models) != 1 || (*view.Models)[0].Id != "lx-kokoro-v1.1-multi" {
		t.Fatalf("expected sherpa-onnx audio model projected, got %+v", view.Models)
	}
	if view.CustomModels == nil || len(*view.CustomModels) != 1 || (*view.CustomModels)[0].Id != "custom-bge-m3" {
		t.Fatalf("expected custom_models projected in multimodal status, got %+v", view.CustomModels)
	}
	if !validMultimodalActionRequest("engine", "sherpa-onnx", "install") || !validMultimodalActionRequest("model", "lx-qwen3-asr-1.7b-8bit", "download") {
		t.Fatal("expected Phase 3 audio engines and models to pass validMultimodalActionRequest")
	}
}

func TestAgentModelsP4EndpointsAccelMultimodalAndCustom(t *testing.T) {
	t.Parallel()

	fakeDaemon := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body struct {
			Action  string         `json:"action"`
			Payload map[string]any `json:"payload"`
		}
		_ = json.NewDecoder(r.Body).Decode(&body)
		w.Header().Set("Content-Type", "application/json")
		switch body.Action {
		case "hardware_accel_get", "hardware_accel_set":
			enabled := true
			if v, ok := body.Payload["enabled"].(bool); ok {
				enabled = v
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"result": map[string]any{
					"enabled":             enabled,
					"detected_backend":    "metal",
					"effective_backend":   map[bool]string{true: "metal", false: "cpu"}[enabled],
					"available_providers": []string{"metal", "coreml", "cpu"},
					"device_label":        "Apple Silicon",
				},
			})
		case "local_media_status":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"result": map[string]any{
					"available": true,
					"arbiter": map[string]any{
						"onnx_resident_bytes":  int64(128 * 1024 * 1024),
						"audio_resident_bytes": int64(64 * 1024 * 1024),
					},
					"managed_engines": []map[string]any{
						{"id": "sherpa-onnx", "name": "Sherpa-ONNX", "modality": "audio", "state": "installed", "origin": "managed", "installed": true},
					},
					"managed_models": []map[string]any{
						{"id": "lx-kokoro-v1.1-multi", "name": "Kokoro 82M", "engine": "sherpa-onnx", "modality": "audio", "state": "installed", "origin": "managed", "installed": true, "disk_bytes": int64(100)},
					},
				},
			})
		case "local_custom_models_list":
			_ = json.NewEncoder(w).Encode(map[string]any{"result": map[string]any{"models": []map[string]any{}}})
		case "local_custom_models_probe":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"result": map[string]any{
					"repo_id":              body.Payload["repo_id"],
					"source":               "huggingface",
					"suggested_id":         "custom-demo",
					"suggested_name":       "demo",
					"detected_format":      "onnx",
					"suggested_category":   "asr",
					"suggested_engine":     "sherpa-onnx",
					"estimated_disk_bytes": 1000,
					"estimated_peak_bytes": 1200,
					"file_count":           2,
					"weight_file_count":    1,
					"has_weights":          true,
				},
			})
		case "local_custom_models_install":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"result": map[string]any{
					"accepted": true,
					"model": map[string]any{
						"id":                      "custom-local-1",
						"name":                    "Local 1",
						"origin":                  "local_import",
						"category":                "asr",
						"format":                  "onnx",
						"engine":                  "sherpa-onnx",
						"local_path":              body.Payload["local_path"],
						"disk_bytes":              2048,
						"state":                   "installed",
						"installed":               true,
						"can_remove":              true,
						"deletes_files_on_remove": false,
					},
				},
			})
		default:
			http.Error(w, "unknown action", http.StatusBadRequest)
		}
	}))
	defer fakeDaemon.Close()

	application, cards := newW1ATestApp(t, &fakeW1AComputers{}, nil)
	application.cfg.NodeServicesURL = fakeDaemon.URL
	application.cfg.NodeServicesInternalToken = "test-internal-token"

	// 1. Accel get & set.
	recAccelGet := invokeAgentJSON(application.getAgentModelsAccel, http.MethodGet, "/api/agent/v1/models/accel", nil)
	if recAccelGet.Code != http.StatusOK {
		t.Fatalf("accel get failed: %d %s", recAccelGet.Code, recAccelGet.Body.String())
	}
	recAccelSet := invokeAgentJSON(application.setAgentModelsAccel, http.MethodPut, "/api/agent/v1/models/accel", map[string]any{"enabled": false})
	if recAccelSet.Code != http.StatusOK {
		t.Fatalf("accel set failed: %d %s", recAccelSet.Code, recAccelSet.Body.String())
	}
	var accelResp teamhubagentapi.AgentModelsAccelResponse
	if err := json.Unmarshal(recAccelSet.Body.Bytes(), &accelResp); err != nil {
		t.Fatal(err)
	}
	if accelResp.Enabled || accelResp.EffectiveBackend != "cpu" {
		t.Fatalf("unexpected accel set response: %+v", accelResp)
	}

	// 2. Multimodal list + install/remove confirmation cards.
	recMM := invokeAgentJSON(application.listAgentMultimodalModels, http.MethodGet, "/api/agent/v1/models/multimodal", nil)
	if recMM.Code != http.StatusOK {
		t.Fatalf("multimodal list failed: %d %s", recMM.Code, recMM.Body.String())
	}
	var mmResp teamhubagentapi.AgentModelsMultimodalListResponse
	if err := json.Unmarshal(recMM.Body.Bytes(), &mmResp); err != nil {
		t.Fatal(err)
	}
	if !mmResp.Available || len(mmResp.Engines) != 1 || len(mmResp.Models) != 1 || mmResp.OnnxResidentBytes == nil || *mmResp.OnnxResidentBytes != 128*1024*1024 {
		t.Fatalf("unexpected multimodal list response: %+v", mmResp)
	}

	recMMInstall := invokeAgentJSON(application.installAgentMultimodalModel, http.MethodPost, "/api/agent/v1/models/multimodal/install", map[string]any{"target_id": "lx-kokoro-v1.1-multi"})
	if recMMInstall.Code != http.StatusOK {
		t.Fatalf("multimodal install confirm failed: %d %s", recMMInstall.Code, recMMInstall.Body.String())
	}
	recMMRemove := invokeAgentJSON(application.removeAgentMultimodalModel, http.MethodPost, "/api/agent/v1/models/multimodal/remove", map[string]any{"target_id": "sherpa-onnx"})
	if recMMRemove.Code != http.StatusOK {
		t.Fatalf("multimodal remove confirm failed: %d %s", recMMRemove.Code, recMMRemove.Body.String())
	}

	// 3. Custom list, probe, import, install (confirm), remove (confirm).
	if rec := invokeAgentJSON(application.listAgentCustomModels, http.MethodGet, "/api/agent/v1/models/custom", nil); rec.Code != http.StatusOK {
		t.Fatalf("custom list failed: %d %s", rec.Code, rec.Body.String())
	}
	if rec := invokeAgentJSON(application.probeAgentCustomModel, http.MethodPost, "/api/agent/v1/models/custom/probe", map[string]any{"repo_id": "demo/asr-onnx"}); rec.Code != http.StatusOK {
		t.Fatalf("custom probe failed: %d %s", rec.Code, rec.Body.String())
	}
	if rec := invokeAgentJSON(application.importAgentCustomModel, http.MethodPost, "/api/agent/v1/models/custom/import", map[string]any{"local_path": "/tmp/my-asr", "category": "asr"}); rec.Code != http.StatusOK {
		t.Fatalf("custom import failed: %d %s", rec.Code, rec.Body.String())
	}
	if rec := invokeAgentJSON(application.installAgentCustomModel, http.MethodPost, "/api/agent/v1/models/custom/install", map[string]any{"repo_id": "demo/asr-onnx"}); rec.Code != http.StatusOK {
		t.Fatalf("custom install confirm failed: %d %s", rec.Code, rec.Body.String())
	}
	if rec := invokeAgentJSON(application.removeAgentCustomModel, http.MethodPost, "/api/agent/v1/models/custom/remove", map[string]any{"model_id": "custom-local-1"}); rec.Code != http.StatusOK {
		t.Fatalf("custom remove confirm failed: %d %s", rec.Code, rec.Body.String())
	}
	if len(*cards) != 4 {
		t.Fatalf("expected 4 confirmation cards (2 multimodal + 2 custom), got %d", len(*cards))
	}
}

func TestP1CancelFieldIdempotencyAndAgentErrorContracts(t *testing.T) {
	// 1. P1-1: Public DELETE .../custom/:id?cancel=true sends mode="cancel" + cancel_only=true (never ambiguous "cancel").
	var seenRemovePayload map[string]any
	cancelUpstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body struct {
			Action  string         `json:"action"`
			Payload map[string]any `json:"payload"`
		}
		_ = json.NewDecoder(r.Body).Decode(&body)
		seenRemovePayload = body.Payload
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"result": map[string]any{
				"id":                body.Payload["model_id"],
				"origin":            "remote",
				"removed":           false,
				"deleted_files":     false,
				"cancelled":         false,
				"already_installed": true,
				"models":            []map[string]any{},
			},
		})
	}))
	defer cancelUpstream.Close()

	pubApp := newLocalAiLabTestApp(cancelUpstream.URL, "secret-token")
	now := time.Now().UTC()
	stubLocalAiLabAccess(t, map[string]agentruntimestate.LocalComputer{
		"comp_cancel": {
			ComputerID: "comp_cancel",
			Status:     "online",
			LastSeenAt: &now,
			Owner: agentruntimestate.LocalComputerOwner{
				TenantID:     "ten_1",
				OwnerActorID: "actor_owner",
			},
		},
	}, "acct_owner")

	ownerSession := localAiTestSessionFor("acct_owner", "actor_owner", "ten_1")
	rmParams := gin.Params{
		{Key: "tenantId", Value: "ten_1"},
		{Key: "computerId", Value: "comp_cancel"},
		{Key: "modelId", Value: "custom-completed-onnx"},
	}
	cCancel, recCancel := localAiTestContextWithSession(
		http.MethodDelete,
		"/v0/tenants/ten_1/local-computers/comp_cancel/local-models/custom/custom-completed-onnx?cancel=true",
		nil,
		rmParams,
		ownerSession,
	)
	pubApp.removeLocalComputerCustomModel(cCancel)
	if recCancel.Code != http.StatusOK {
		t.Fatalf("cancel expected 200, got %d: %s", recCancel.Code, recCancel.Body.String())
	}
	if seenRemovePayload["mode"] != "cancel" || seenRemovePayload["cancel_only"] != true {
		t.Fatalf("expected mode=cancel and cancel_only=true, got %+v", seenRemovePayload)
	}
	if _, hasAmbiguous := seenRemovePayload["cancel"]; hasAmbiguous {
		t.Fatalf("must not send ambiguous 'cancel' field, got %+v", seenRemovePayload)
	}
	var cancelResp httpapi.LocalCustomModelRemoveResponse
	if err := json.Unmarshal(recCancel.Body.Bytes(), &cancelResp); err != nil {
		t.Fatal(err)
	}
	if cancelResp.Removed || cancelResp.DeletedFiles || cancelResp.AlreadyInstalled == nil || !*cancelResp.AlreadyInstalled {
		t.Fatalf("expected removed=false deleted_files=false already_installed=true, got %+v", cancelResp)
	}

	// 2. P1-9: operation_id atomic idempotency dedupe + conflict + failure retry + stale replay never overwrites newer state.
	var (
		accelDispatches  atomic.Int32
		importDispatches atomic.Int32
		failNextImport   atomic.Bool
		liveAccelMu      sync.Mutex
		liveAccelEnabled = true
	)
	idemUpstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body struct {
			Action  string         `json:"action"`
			Payload map[string]any `json:"payload"`
		}
		_ = json.NewDecoder(r.Body).Decode(&body)
		w.Header().Set("Content-Type", "application/json")
		switch body.Action {
		case "hardware_accel_set":
			time.Sleep(40 * time.Millisecond)
			accelDispatches.Add(1)
			enabled, _ := body.Payload["enabled"].(bool)
			liveAccelMu.Lock()
			liveAccelEnabled = enabled
			liveAccelMu.Unlock()
			_ = json.NewEncoder(w).Encode(map[string]any{
				"result": map[string]any{
					"enabled":             enabled,
					"detected_backend":    "metal",
					"effective_backend":   map[bool]string{true: "metal", false: "cpu"}[enabled],
					"available_providers": []string{"metal", "cpu"},
					"device_label":        "Apple Silicon",
				},
			})
		case "local_custom_models_install":
			importDispatches.Add(1)
			if failNextImport.Swap(false) {
				w.WriteHeader(http.StatusServiceUnavailable)
				_ = json.NewEncoder(w).Encode(map[string]any{
					"error": map[string]any{"code": "SERVICE_UNAVAILABLE", "message": "temporary busy"},
				})
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"result": map[string]any{
					"accepted": true,
					"model": map[string]any{
						"id":                      "custom-idem-1",
						"name":                    "Idem Local",
						"origin":                  "local_import",
						"category":                "asr",
						"format":                  "onnx",
						"engine":                  "sherpa-onnx",
						"local_path":              body.Payload["local_path"],
						"disk_bytes":              1024,
						"state":                   "installed",
						"installed":               true,
						"can_remove":              true,
						"deletes_files_on_remove": false,
					},
				},
			})
		case "hardware_accel_get":
			w.WriteHeader(http.StatusGatewayTimeout)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"error": map[string]any{"code": "LOCAL_AI_CONTROL_TIMEOUT", "message": "hardware_accel_get timed out"},
			})
		case "local_custom_models_probe":
			if body.Payload["repo_id"] == "airgap/blocked" {
				w.WriteHeader(http.StatusConflict)
				_ = json.NewEncoder(w).Encode(map[string]any{
					"error": map[string]any{"code": "AIRGAP_BLOCKED", "message": "Air-Gapped Mode active"},
				})
				return
			}
			w.WriteHeader(http.StatusGatewayTimeout)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"error": map[string]any{"code": "LOCAL_MEDIA_TIMEOUT", "message": "probe timed out"},
			})
		}
	}))
	defer idemUpstream.Close()

	agentApp, _ := newW1ATestApp(t, &fakeW1AComputers{}, nil)
	agentApp.cfg.NodeServicesURL = idemUpstream.URL
	agentApp.cfg.NodeServicesInternalToken = "test-internal-token"

	// Concurrent replay of accel set(op1, false) dispatches upstream ONCE.
	var wg sync.WaitGroup
	codes := make([]int, 3)
	for i := 0; i < 3; i++ {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			rec := invokeAgentJSON(agentApp.setAgentModelsAccel, http.MethodPut, "/api/agent/v1/models/accel", map[string]any{
				"enabled":      false,
				"operation_id": "op-accel-1",
			})
			codes[idx] = rec.Code
		}(i)
	}
	wg.Wait()
	for idx, code := range codes {
		if code != http.StatusOK {
			t.Fatalf("concurrent accel replay #%d got %d, want 200", idx, code)
		}
	}
	if got := accelDispatches.Load(); got != 1 {
		t.Fatalf("expected exactly 1 upstream dispatch for 3 identical concurrent op-accel-1 calls, got %d", got)
	}

	// Same op-accel-1 with DIFFERENT params -> 409 idempotency_conflict.
	recConflict := invokeAgentJSON(agentApp.setAgentModelsAccel, http.MethodPut, "/api/agent/v1/models/accel", map[string]any{
		"enabled":      true,
		"operation_id": "op-accel-1",
	})
	if recConflict.Code != http.StatusConflict {
		t.Fatalf("expected 409 idempotency_conflict, got %d: %s", recConflict.Code, recConflict.Body.String())
	}

	// New op-accel-2 sets enabled=true -> then replaying old op-accel-1 MUST NOT overwrite live true!
	recOp2 := invokeAgentJSON(agentApp.setAgentModelsAccel, http.MethodPut, "/api/agent/v1/models/accel", map[string]any{
		"enabled":      true,
		"operation_id": "op-accel-2",
	})
	if recOp2.Code != http.StatusOK {
		t.Fatalf("op-accel-2 failed: %d", recOp2.Code)
	}
	recStaleReplay := invokeAgentJSON(agentApp.setAgentModelsAccel, http.MethodPut, "/api/agent/v1/models/accel", map[string]any{
		"enabled":      false,
		"operation_id": "op-accel-1",
	})
	if recStaleReplay.Code != http.StatusOK {
		t.Fatalf("stale replay of op-accel-1 failed: %d", recStaleReplay.Code)
	}
	if got := accelDispatches.Load(); got != 2 {
		t.Fatalf("replaying stale op-accel-1 must not call upstream again; dispatches=%d", got)
	}
	liveAccelMu.Lock()
	stillEnabled := liveAccelEnabled
	liveAccelMu.Unlock()
	if !stillEnabled {
		t.Fatal("stale replay of op-accel-1 overwrote live enabled=true state!")
	}

	// custom import: failure releases claim so retry succeeds, then replay deduplicates and param mismatch 409s.
	failNextImport.Store(true)
	recFail := invokeAgentJSON(agentApp.importAgentCustomModel, http.MethodPost, "/api/agent/v1/models/custom/import", map[string]any{
		"local_path":   "/tmp/dir-a",
		"operation_id": "op-imp-1",
	})
	if recFail.Code != http.StatusServiceUnavailable {
		t.Fatalf("expected initial failure 503, got %d", recFail.Code)
	}
	recRetry := invokeAgentJSON(agentApp.importAgentCustomModel, http.MethodPost, "/api/agent/v1/models/custom/import", map[string]any{
		"local_path":   "/tmp/dir-a",
		"operation_id": "op-imp-1",
	})
	if recRetry.Code != http.StatusOK {
		t.Fatalf("expected retry after failure to succeed, got %d: %s", recRetry.Code, recRetry.Body.String())
	}
	recReplayImp := invokeAgentJSON(agentApp.importAgentCustomModel, http.MethodPost, "/api/agent/v1/models/custom/import", map[string]any{
		"local_path":   "/tmp/dir-a",
		"operation_id": "op-imp-1",
	})
	if recReplayImp.Code != http.StatusOK || importDispatches.Load() != 2 {
		t.Fatalf("expected replay 200 without 3rd dispatch, code=%d dispatches=%d", recReplayImp.Code, importDispatches.Load())
	}
	recImpConflict := invokeAgentJSON(agentApp.importAgentCustomModel, http.MethodPost, "/api/agent/v1/models/custom/import", map[string]any{
		"local_path":   "/tmp/dir-b",
		"operation_id": "op-imp-1",
	})
	if recImpConflict.Code != http.StatusConflict {
		t.Fatalf("expected 409 idempotency_conflict on changed local_path, got %d", recImpConflict.Code)
	}

	// 3. P1-10: Online hardware_accel_get 504 MUST return 504 (never fake 200), and probe preserves 504 + 409 AIRGAP_BLOCKED.
	recAccelTimeout := invokeAgentJSON(agentApp.getAgentModelsAccel, http.MethodGet, "/api/agent/v1/models/accel", nil)
	if recAccelTimeout.Code != http.StatusGatewayTimeout {
		t.Fatalf("expected 504 on online hardware_accel_get timeout (never fake 200), got %d: %s", recAccelTimeout.Code, recAccelTimeout.Body.String())
	}

	recProbeAirgap := invokeAgentJSON(agentApp.probeAgentCustomModel, http.MethodPost, "/api/agent/v1/models/custom/probe", map[string]any{
		"repo_id": "airgap/blocked",
	})
	if recProbeAirgap.Code != http.StatusConflict {
		t.Fatalf("expected 409 on airgap probe, got %d: %s", recProbeAirgap.Code, recProbeAirgap.Body.String())
	}
	var airgapEnv teamhubagentapi.AgentApiErrorEnvelope
	if err := json.Unmarshal(recProbeAirgap.Body.Bytes(), &airgapEnv); err != nil {
		t.Fatal(err)
	}
	if airgapEnv.Error.Code != teamhubagentapi.AgentApiErrorCodeOperationForbidden ||
		airgapEnv.Error.Details == nil || airgapEnv.Error.Details.Reason == nil ||
		*airgapEnv.Error.Details.Reason != teamhubagentapi.AgentApiErrorDetailsReasonAirgapBlocked {
		t.Fatalf("expected operation_forbidden with reason=AIRGAP_BLOCKED, got %+v", airgapEnv.Error)
	}

	recProbeTimeout := invokeAgentJSON(agentApp.probeAgentCustomModel, http.MethodPost, "/api/agent/v1/models/custom/probe", map[string]any{
		"repo_id": "slow/repo",
	})
	if recProbeTimeout.Code != http.StatusGatewayTimeout {
		t.Fatalf("expected 504 on probe timeout, got %d: %s", recProbeTimeout.Code, recProbeTimeout.Body.String())
	}

	// 4. P2-2: HUB_SEARCH_TIMEOUT always maps to 504 even when upstream wrapper status was 502/503.
	if got := mapLocalGatewayErrorStatus(http.StatusBadGateway, "HUB_SEARCH_TIMEOUT"); got != http.StatusGatewayTimeout {
		t.Fatalf("expected mapLocalGatewayErrorStatus(502, HUB_SEARCH_TIMEOUT) = 504, got %d", got)
	}
}

func TestP1_9LostAckTimeoutDoesNotOverwriteNewerSettingAndVadSanitization(t *testing.T) {
	var (
		mu             sync.Mutex
		accelHistory   []bool
		accelSeqs      []int64
		accelOpIDs     []string
		accelMode      = "timeout_after_apply"
		importHistory  []string
		importOpIDs    []string
		failNextImport atomic.Bool
	)
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body struct {
			Action  string         `json:"action"`
			Payload map[string]any `json:"payload"`
		}
		_ = json.NewDecoder(r.Body).Decode(&body)
		w.Header().Set("Content-Type", "application/json")
		switch body.Action {
		case "hardware_accel_set":
			enabled, _ := body.Payload["enabled"].(bool)
			seq := parseHardwareAccelRawSeq(body.Payload)
			opID, _ := body.Payload["operation_id"].(string)
			mu.Lock()
			accelHistory = append(accelHistory, enabled)
			accelSeqs = append(accelSeqs, seq)
			accelOpIDs = append(accelOpIDs, opID)
			mode := accelMode
			if mode == "timeout_after_apply" {
				accelMode = "ok"
			}
			mu.Unlock()
			if mode == "timeout_after_apply" {
				w.WriteHeader(http.StatusGatewayTimeout)
				_ = json.NewEncoder(w).Encode(map[string]any{
					"error": map[string]any{"code": "LOCAL_AI_CONTROL_TIMEOUT", "message": "lost ack after apply"},
				})
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"result": map[string]any{
					"enabled":             enabled,
					"seq":                 seq,
					"detected_backend":    "metal",
					"effective_backend":   map[bool]string{true: "metal", false: "cpu"}[enabled],
					"available_providers": []string{"metal", "cpu"},
					"device_label":        "Apple Silicon",
				},
			})
		case "local_custom_models_install":
			localPath, _ := body.Payload["local_path"].(string)
			opID, _ := body.Payload["operation_id"].(string)
			mu.Lock()
			importHistory = append(importHistory, localPath)
			importOpIDs = append(importOpIDs, opID)
			mu.Unlock()
			if failNextImport.Swap(false) {
				w.WriteHeader(http.StatusGatewayTimeout)
				_ = json.NewEncoder(w).Encode(map[string]any{
					"error": map[string]any{"code": "LOCAL_MEDIA_TIMEOUT", "message": "import lost ack"},
				})
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"result": map[string]any{
					"accepted": true,
					"model": map[string]any{
						"id":                      "custom-lost-ack",
						"name":                    "Lost Ack Local",
						"origin":                  "local_import",
						"category":                "asr",
						"format":                  "onnx",
						"engine":                  "sherpa-onnx",
						"local_path":              localPath,
						"disk_bytes":              1024,
						"state":                   "installed",
						"installed":               true,
						"can_remove":              true,
						"deletes_files_on_remove": false,
					},
				},
			})
		}
	}))
	defer upstream.Close()

	agentApp, _ := newW1ATestApp(t, &fakeW1AComputers{}, nil)
	agentApp.cfg.NodeServicesURL = upstream.URL
	agentApp.cfg.NodeServicesInternalToken = "test-internal-token"

	// 1. Exact TestReviewLostAck: op1(false) applies upstream then returns 504 ->
	// op2(true) succeeds -> replaying op1(false) MUST NOT dispatch a 3rd write or allocate a larger seq!
	rec1 := invokeAgentJSON(agentApp.setAgentModelsAccel, http.MethodPut, "/api/agent/v1/models/accel", map[string]any{
		"enabled":      false,
		"operation_id": "op-lost-1",
	})
	if rec1.Code != http.StatusGatewayTimeout {
		t.Fatalf("op1 expected 504, got %d: %s", rec1.Code, rec1.Body.String())
	}

	rec2 := invokeAgentJSON(agentApp.setAgentModelsAccel, http.MethodPut, "/api/agent/v1/models/accel", map[string]any{
		"enabled":      true,
		"operation_id": "op-lost-2",
	})
	if rec2.Code != http.StatusOK {
		t.Fatalf("op2 expected 200, got %d: %s", rec2.Code, rec2.Body.String())
	}

	// Conflicting payload on uncertain op1 MUST still return 409 idempotency_conflict.
	rec1Conflict := invokeAgentJSON(agentApp.setAgentModelsAccel, http.MethodPut, "/api/agent/v1/models/accel", map[string]any{
		"enabled":      true,
		"operation_id": "op-lost-1",
	})
	if rec1Conflict.Code != http.StatusConflict {
		t.Fatalf("conflicting replay of uncertain op1 expected 409, got %d", rec1Conflict.Code)
	}

	// Exact replay of superseded uncertain op1 MUST return preserved 504 with ZERO upstream dispatch!
	rec1Replay := invokeAgentJSON(agentApp.setAgentModelsAccel, http.MethodPut, "/api/agent/v1/models/accel", map[string]any{
		"enabled":      false,
		"operation_id": "op-lost-1",
	})
	if rec1Replay.Code != http.StatusGatewayTimeout {
		t.Fatalf("superseded uncertain op1 replay expected preserved 504, got %d: %s", rec1Replay.Code, rec1Replay.Body.String())
	}
	mu.Lock()
	gotHistory := append([]bool(nil), accelHistory...)
	gotSeqs := append([]int64(nil), accelSeqs...)
	mu.Unlock()
	if len(gotHistory) != 2 || gotHistory[0] != false || gotHistory[1] != true {
		t.Fatalf("superseded op1 replay clobbered newer op2! upstream history=%v, want [false true]", gotHistory)
	}
	if len(gotSeqs) != 2 || gotSeqs[1] <= gotSeqs[0] {
		t.Fatalf("unexpected seq progression: %v", gotSeqs)
	}

	// 2. Unsuperseded lost-ack reconciliation: op3(false) times out with seq3 -> immediate retry BEFORE any newer op
	// MUST reuse the EXACT SAME seq3 and operation_id="op-lost-3" (never allocating a larger seq)!
	mu.Lock()
	accelMode = "timeout_after_apply"
	mu.Unlock()
	rec3Fail := invokeAgentJSON(agentApp.setAgentModelsAccel, http.MethodPut, "/api/agent/v1/models/accel", map[string]any{
		"enabled":      false,
		"operation_id": "op-lost-3",
	})
	if rec3Fail.Code != http.StatusGatewayTimeout {
		t.Fatalf("op3 initial expected 504, got %d", rec3Fail.Code)
	}
	rec3Reconcile := invokeAgentJSON(agentApp.setAgentModelsAccel, http.MethodPut, "/api/agent/v1/models/accel", map[string]any{
		"enabled":      false,
		"operation_id": "op-lost-3",
	})
	if rec3Reconcile.Code != http.StatusOK {
		t.Fatalf("op3 unsuperseded reconciliation expected 200, got %d: %s", rec3Reconcile.Code, rec3Reconcile.Body.String())
	}
	mu.Lock()
	if len(accelSeqs) != 4 || accelSeqs[3] != accelSeqs[2] {
		t.Fatalf("unsuperseded reconciliation allocated a new seq! seqs=%v", accelSeqs)
	}
	if accelOpIDs[2] != "op-lost-3" || accelOpIDs[3] != "op-lost-3" {
		t.Fatalf("expected operation_id forwarded on both attempts, got %v", accelOpIDs)
	}
	mu.Unlock()

	// 3. Custom import lost-ack: op-ci-1 times out (504) -> op-ci-2 succeeds -> replaying op-ci-1 MUST NOT re-dispatch!
	failNextImport.Store(true)
	recImp1 := invokeAgentJSON(agentApp.importAgentCustomModel, http.MethodPost, "/api/agent/v1/models/custom/import", map[string]any{
		"local_path":   "/tmp/lost-ack-1",
		"operation_id": "op-ci-1",
	})
	if recImp1.Code != http.StatusGatewayTimeout {
		t.Fatalf("op-ci-1 expected 504, got %d", recImp1.Code)
	}
	recImp2 := invokeAgentJSON(agentApp.importAgentCustomModel, http.MethodPost, "/api/agent/v1/models/custom/import", map[string]any{
		"local_path":   "/tmp/lost-ack-2",
		"operation_id": "op-ci-2",
	})
	if recImp2.Code != http.StatusOK {
		t.Fatalf("op-ci-2 expected 200, got %d", recImp2.Code)
	}
	recImp1Replay := invokeAgentJSON(agentApp.importAgentCustomModel, http.MethodPost, "/api/agent/v1/models/custom/import", map[string]any{
		"local_path":   "/tmp/lost-ack-1",
		"operation_id": "op-ci-1",
	})
	if recImp1Replay.Code != http.StatusGatewayTimeout {
		t.Fatalf("superseded op-ci-1 replay expected preserved 504, got %d: %s", recImp1Replay.Code, recImp1Replay.Body.String())
	}
	mu.Lock()
	if len(importHistory) != 2 || importOpIDs[0] != "op-ci-1" || importOpIDs[1] != "op-ci-2" {
		t.Fatalf("superseded op-ci-1 re-dispatched! history=%v opIDs=%v", importHistory, importOpIDs)
	}
	mu.Unlock()
}

func TestP1_9CapacityProtectionUncertainNotEvictedAndEpochsReclaimed(t *testing.T) {
	t.Parallel()
	// 1. Exact TestR3AtCapacity / TestR3HttpSequence reproduction:
	// old(false) times out (504, uncertain), then 4095 other completed entries fill
	// the 4096-entry store to exact capacity. Retrying old(false) MUST hit the
	// preserved 504 WITHOUT self-eviction, 0 new dispatch, 0 new seq. Even adding
	// additional brand-new true IDs beyond 4096 MUST NOT evict unexpired old(false)!
	var (
		mu           sync.Mutex
		accelHistory []bool
		accelSeqs    []int64
		failFirst    atomic.Bool
	)
	failFirst.Store(true)
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body struct {
			Action  string         `json:"action"`
			Payload map[string]any `json:"payload"`
		}
		_ = json.NewDecoder(r.Body).Decode(&body)
		w.Header().Set("Content-Type", "application/json")
		if body.Action != "hardware_accel_set" {
			w.WriteHeader(http.StatusNotFound)
			return
		}
		enabled, _ := body.Payload["enabled"].(bool)
		seq := parseHardwareAccelRawSeq(body.Payload)
		mu.Lock()
		accelHistory = append(accelHistory, enabled)
		accelSeqs = append(accelSeqs, seq)
		mu.Unlock()
		if failFirst.Swap(false) {
			w.WriteHeader(http.StatusGatewayTimeout)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"error": map[string]any{"code": "LOCAL_AI_CONTROL_TIMEOUT", "message": "lost ack"},
			})
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]any{
			"result": map[string]any{
				"enabled":             enabled,
				"seq":                 seq,
				"detected_backend":    "metal",
				"effective_backend":   map[bool]string{true: "metal", false: "cpu"}[enabled],
				"available_providers": []string{"metal", "cpu"},
				"device_label":        "Apple Silicon",
			},
		})
	}))
	defer upstream.Close()

	agentApp, _ := newW1ATestApp(t, &fakeW1AComputers{}, nil)
	agentApp.cfg.NodeServicesURL = upstream.URL
	agentApp.cfg.NodeServicesInternalToken = "test-internal-token"

	// Step A: old(false) applies upstream then returns 504 (uncertain).
	recOld := invokeAgentJSON(agentApp.setAgentModelsAccel, http.MethodPut, "/api/agent/v1/models/accel", map[string]any{
		"enabled":      false,
		"operation_id": "op-old-false",
	})
	if recOld.Code != http.StatusGatewayTimeout {
		t.Fatalf("old(false) expected 504, got %d", recOld.Code)
	}

	// Step B: Newer op sets enabled=true via real HTTP handler.
	recNew := invokeAgentJSON(agentApp.setAgentModelsAccel, http.MethodPut, "/api/agent/v1/models/accel", map[string]any{
		"enabled":      true,
		"operation_id": "op-true-1",
	})
	if recNew.Code != http.StatusOK {
		t.Fatalf("op-true-1 expected 200, got %d", recNew.Code)
	}

	// Step C: Fill the remaining 4094 slots with completed entries so total == 4096 (exact capacity).
	scopeKey := localModelOpScopeKey("tenant_w1a", "comp_w1a", "models_accel_set")
	for i := 2; i <= localModelOpIdemMaxEntries-1; i++ {
		k := fmt.Sprintf("tenant_w1a|actor_agent|comp_w1a|models_accel_set|op-fill-%d", i)
		c, _, _, conflict, err := agentApp.localModelOpIdem.Claim(
			context.Background(),
			k,
			scopeKey,
			hashLocalModelOpPayload(struct {
				Enabled bool `json:"enabled"`
			}{Enabled: true}),
			0,
		)
		if err != nil || conflict || c == nil {
			t.Fatalf("fill #%d failed: err=%v conflict=%v", i, err, conflict)
		}
		if _, err := c.Commit(http.StatusOK, map[string]any{"ok": true}); err != nil {
			t.Fatalf("commit #%d: %v", i, err)
		}
	}
	agentApp.localModelOpIdem.mu.Lock()
	filledCount := len(agentApp.localModelOpIdem.entries)
	agentApp.localModelOpIdem.mu.Unlock()
	if filledCount != localModelOpIdemMaxEntries {
		t.Fatalf("expected exact capacity %d, got %d", localModelOpIdemMaxEntries, filledCount)
	}

	// Step D: Immediately retry old(false) at exact capacity -> MUST hit preserved 504 without self-evicting!
	recRetryAtCap := invokeAgentJSON(agentApp.setAgentModelsAccel, http.MethodPut, "/api/agent/v1/models/accel", map[string]any{
		"enabled":      false,
		"operation_id": "op-old-false",
	})
	if recRetryAtCap.Code != http.StatusGatewayTimeout {
		t.Fatalf("retry old(false) at capacity expected 504, got %d: %s", recRetryAtCap.Code, recRetryAtCap.Body.String())
	}

	// Step E: Add 10 brand-new true ops BEYOND 4096 -> MUST evict only oldest completed entries, NEVER old(false)!
	for i := 0; i < 10; i++ {
		recExtra := invokeAgentJSON(agentApp.setAgentModelsAccel, http.MethodPut, "/api/agent/v1/models/accel", map[string]any{
			"enabled":      true,
			"operation_id": fmt.Sprintf("op-beyond-cap-%d", i),
		})
		if recExtra.Code != http.StatusOK {
			t.Fatalf("extra op #%d expected 200, got %d", i, recExtra.Code)
		}
	}
	recRetryAfterFlood := invokeAgentJSON(agentApp.setAgentModelsAccel, http.MethodPut, "/api/agent/v1/models/accel", map[string]any{
		"enabled":      false,
		"operation_id": "op-old-false",
	})
	if recRetryAfterFlood.Code != http.StatusGatewayTimeout {
		t.Fatalf("retry old(false) after beyond-capacity flood expected 504, got %d: %s", recRetryAfterFlood.Code, recRetryAfterFlood.Body.String())
	}

	mu.Lock()
	// History must be: [false (initial 504), true (op-true-1), true x 10 (extra)] = 12 dispatches, NEVER ending with false!
	if len(accelHistory) != 12 || accelHistory[0] != false || accelHistory[len(accelHistory)-1] != true {
		t.Fatalf("unexpected upstream history after capacity stress: len=%d history=%v", len(accelHistory), accelHistory)
	}
	for i := 1; i < len(accelHistory); i++ {
		if !accelHistory[i] {
			t.Fatalf("old(false) leaked past capacity check at index %d: %v", i, accelHistory)
		}
	}
	if len(accelSeqs) != 12 {
		t.Fatalf("expected 12 seqs, got %d", len(accelSeqs))
	}
	mu.Unlock()

	agentApp.localModelOpIdem.mu.Lock()
	if len(agentApp.localModelOpIdem.entries) > localModelOpIdemMaxEntries {
		t.Fatalf("entries exceeded hard cap: %d > %d", len(agentApp.localModelOpIdem.entries), localModelOpIdemMaxEntries)
	}
	agentApp.localModelOpIdem.mu.Unlock()

	// 2. All in-flight over-capacity rate limiting + idle scope epoch reclamation on TTL expiry.
	var clockMu sync.Mutex
	now := time.Date(2026, 12, 22, 10, 0, 0, 0, time.UTC)
	store := &localModelOpIdempotencyStore{
		maxEntries: 8,
		now: func() time.Time {
			clockMu.Lock()
			defer clockMu.Unlock()
			return now
		},
	}

	// Claim 8 concurrent in-flight keys -> 9th MUST fail with errLocalModelOpIdemStoreFull (never exceed cap=8).
	claims := make([]*localModelOpIdemClaim, 0, 8)
	for i := 0; i < 8; i++ {
		cl, _, _, _, err := store.Claim(context.Background(), fmt.Sprintf("k-%d", i), fmt.Sprintf("scope-%d", i), hashLocalModelOpPayload(i), 0)
		if err != nil {
			t.Fatalf("claim %d failed: %v", i, err)
		}
		claims = append(claims, cl)
	}
	if _, _, _, _, err := store.Claim(context.Background(), "k-overflow", "scope-overflow", hashLocalModelOpPayload(999), 0); !errors.Is(err, errLocalModelOpIdemStoreFull) {
		t.Fatalf("expected errLocalModelOpIdemStoreFull when all 8 slots are in-flight, got %v", err)
	}
	for _, cl := range claims {
		if _, err := cl.Commit(http.StatusOK, map[string]any{"ok": true}); err != nil {
			t.Fatalf("commit: %v", err)
		}
	}
	store.mu.Lock()
	if len(store.entries) != 8 || len(store.epochs) != 8 {
		t.Fatalf("expected 8 entries and 8 epochs, got entries=%d epochs=%d", len(store.entries), len(store.epochs))
	}
	store.mu.Unlock()

	// Advance past 15-minute TTL -> idle scopes MUST be reclaimed from epochs & scopeRefCounts!
	clockMu.Lock()
	now = now.Add(localModelOpIdemTTL + time.Second)
	clockMu.Unlock()
	freshClaim, _, _, _, err := store.Claim(context.Background(), "k-fresh", "scope-fresh", hashLocalModelOpPayload("fresh"), 0)
	if err != nil {
		t.Fatalf("fresh claim after TTL failed: %v", err)
	}
	_, _ = freshClaim.Commit(http.StatusOK, map[string]any{"ok": true})
	store.mu.Lock()
	if len(store.entries) != 1 || len(store.epochs) != 1 || len(store.scopeRefCounts) != 1 {
		t.Fatalf("idle epochs leaked after TTL expiry: entries=%d epochs=%d refCounts=%d",
			len(store.entries), len(store.epochs), len(store.scopeRefCounts))
	}
	store.mu.Unlock()
}
