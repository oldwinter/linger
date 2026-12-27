package localmodels

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func readRawPiModelJSON(t *testing.T, piDir, providerID string) map[string]any {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join(piDir, "models.json"))
	if err != nil {
		t.Fatalf("read models.json: %v", err)
	}
	var doc struct {
		Providers map[string]struct {
			Models []map[string]any `json:"models"`
		} `json:"providers"`
	}
	if err := json.Unmarshal(raw, &doc); err != nil {
		t.Fatalf("unmarshal models.json: %v", err)
	}
	provider, ok := doc.Providers[providerID]
	if !ok || len(provider.Models) == 0 {
		t.Fatalf("provider %q missing or empty in models.json: %s", providerID, raw)
	}
	return provider.Models[0]
}

func assertRawCompatLoopbackStreaming(t *testing.T, model map[string]any, wantSupportsDeveloperRole bool, wantSupportsUsageInStreaming bool) {
	t.Helper()
	rawCompat, hasCompat := model["compat"]
	if !hasCompat {
		t.Fatalf("model compat omitted, want supportsDeveloperRole=%v supportsUsageInStreaming=%v", wantSupportsDeveloperRole, wantSupportsUsageInStreaming)
	}
	compatMap, ok := rawCompat.(map[string]any)
	if !ok {
		t.Fatalf("model compat = %T (%#v), want JSON object", rawCompat, rawCompat)
	}
	gotDev, ok := compatMap["supportsDeveloperRole"].(bool)
	if !ok || gotDev != wantSupportsDeveloperRole {
		t.Fatalf("model compat.supportsDeveloperRole = %#v, want %v", compatMap["supportsDeveloperRole"], wantSupportsDeveloperRole)
	}
	gotUsage, ok := compatMap["supportsUsageInStreaming"].(bool)
	if !ok || gotUsage != wantSupportsUsageInStreaming {
		t.Fatalf("model compat.supportsUsageInStreaming = %#v, want %v", compatMap["supportsUsageInStreaming"], wantSupportsUsageInStreaming)
	}
	if len(compatMap) != 2 {
		t.Fatalf("model compat = %#v, want only supportsDeveloperRole and supportsUsageInStreaming", compatMap)
	}
}

func assertRawCompatSupportsDeveloperRole(t *testing.T, model map[string]any, wantCompat bool, wantSupportsDeveloperRole bool) {
	t.Helper()
	rawCompat, hasCompat := model["compat"]
	if !wantCompat {
		if hasCompat {
			t.Fatalf("model compat = %#v, want omitted", rawCompat)
		}
		return
	}
	if !hasCompat {
		t.Fatalf("model compat omitted, want supportsDeveloperRole=%v", wantSupportsDeveloperRole)
	}
	compatMap, ok := rawCompat.(map[string]any)
	if !ok {
		t.Fatalf("model compat = %T (%#v), want JSON object", rawCompat, rawCompat)
	}
	got, ok := compatMap["supportsDeveloperRole"].(bool)
	if !ok || got != wantSupportsDeveloperRole {
		t.Fatalf("model compat.supportsDeveloperRole = %#v, want %v", compatMap["supportsDeveloperRole"], wantSupportsDeveloperRole)
	}
	if len(compatMap) != 1 {
		t.Fatalf("model compat = %#v, want only supportsDeveloperRole", compatMap)
	}
}

func TestWriteByokPiProfileCompat(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct {
		name                 string
		protocol             string
		baseURL              string
		path                 string
		endpoint             string
		piBaseURL            string
		piAPI                string
		modelID              string
		wantCompat           bool
		wantUsageInStreaming bool
	}{
		{
			name:       "alibaba bailian openai-completions disables developer role",
			protocol:   "openai-chat",
			baseURL:    "https://dashscope.aliyuncs.com",
			path:       "/compatible-mode/v1",
			endpoint:   "/chat/completions",
			piBaseURL:  "https://dashscope.aliyuncs.com/compatible-mode/v1",
			piAPI:      "openai-completions",
			modelID:    "qwen4-35b-a3b",
			wantCompat: true,
		},
		{
			name:       "third-party openai-compatible provider disables developer role",
			protocol:   "openai-chat",
			baseURL:    "https://api.siliconflow.cn",
			path:       "/v1",
			endpoint:   "/chat/completions",
			piBaseURL:  "https://api.siliconflow.cn/v1",
			piAPI:      "openai-completions",
			modelID:    "Qwen/Qwen3-32B",
			wantCompat: true,
		},
		{
			name:                 "loopback self-hosted or path-proxied openai-completions disables developer role",
			protocol:             "openai-chat",
			baseURL:              "http://127.0.0.1:8000",
			path:                 "/v1",
			endpoint:             "/chat/completions",
			piBaseURL:            "http://127.0.0.1:8000/v1",
			piAPI:                "openai-completions",
			modelID:              "local-qwen",
			wantCompat:           true,
			wantUsageInStreaming: true,
		},
		{
			name:       "host spoof containing api.openai.com as prefix disables developer role",
			protocol:   "openai-chat",
			baseURL:    "https://api.openai.com.example.com",
			path:       "/v1",
			endpoint:   "/chat/completions",
			piBaseURL:  "https://api.openai.com.example.com/v1",
			piAPI:      "openai-completions",
			modelID:    "proxy-model",
			wantCompat: true,
		},
		{
			name:       "path containing api.openai.com on third-party host disables developer role",
			protocol:   "openai-chat",
			baseURL:    "https://gateway.example.com",
			path:       "/api.openai.com/v1",
			endpoint:   "/chat/completions",
			piBaseURL:  "https://gateway.example.com/api.openai.com/v1",
			piAPI:      "openai-completions",
			modelID:    "proxy-model",
			wantCompat: true,
		},
		{
			name:       "official openai preserves built-in compat",
			protocol:   "openai-chat",
			baseURL:    "https://api.openai.com",
			path:       "/v1",
			endpoint:   "/chat/completions",
			piBaseURL:  "https://api.openai.com/v1",
			piAPI:      "openai-completions",
			modelID:    "gpt-5",
			wantCompat: false,
		},
		{
			name:       "official openai uppercase with port and trailing dot preserves built-in compat",
			protocol:   "openai-chat",
			baseURL:    "https://API.OPENAI.COM.:443",
			path:       "/v1",
			endpoint:   "/chat/completions",
			piBaseURL:  "https://API.OPENAI.COM.:443/v1",
			piAPI:      "openai-completions",
			modelID:    "o3",
			wantCompat: false,
		},
		{
			name:       "openrouter preserves pi built-in per-model compat",
			protocol:   "openai-chat",
			baseURL:    "https://openrouter.ai",
			path:       "/api/v1",
			endpoint:   "/chat/completions",
			piBaseURL:  "https://openrouter.ai/api/v1",
			piAPI:      "openai-completions",
			modelID:    "openai/o3",
			wantCompat: false,
		},
		{
			name:       "openai-responses omits compat even for third-party host",
			protocol:   "openai-responses",
			baseURL:    "https://dashscope.aliyuncs.com",
			path:       "/compatible-mode/v1",
			endpoint:   "/responses",
			piBaseURL:  "https://dashscope.aliyuncs.com/compatible-mode/v1",
			piAPI:      "openai-responses",
			modelID:    "qwen4-max",
			wantCompat: false,
		},
		{
			name:       "anthropic-messages omits compat",
			protocol:   "anthropic",
			baseURL:    "https://proxy.example.com",
			path:       "/v1",
			endpoint:   "/messages",
			piBaseURL:  "https://proxy.example.com",
			piAPI:      "anthropic-messages",
			modelID:    "claude-sonnet-4-5",
			wantCompat: false,
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			stateDir := t.TempDir()
			piDir, _, err := WriteByokPiProfile(stateDir, ByokCredentials{
				Protocol:      tc.protocol,
				BaseURL:       tc.baseURL,
				Path:          tc.path,
				Endpoint:      tc.endpoint,
				APIKey:        "sk-test",
				ModelID:       tc.modelID,
				ContextWindow: 131072,
			}, tc.piBaseURL, tc.piAPI)
			if err != nil {
				t.Fatalf("WriteByokPiProfile: %v", err)
			}
			model := readRawPiModelJSON(t, piDir, byokPiProviderID)
			if tc.wantUsageInStreaming {
				assertRawCompatLoopbackStreaming(t, model, false, true)
			} else {
				assertRawCompatSupportsDeveloperRole(t, model, tc.wantCompat, false)
			}
		})
	}

	t.Run("remote BYOK behind loopback Airlock proxy does not set supportsUsageInStreaming", func(t *testing.T) {
		stateDir := t.TempDir()
		creds := ByokCredentials{
			Protocol:      "openai-chat",
			BaseURL:       "https://api.example.com",
			Path:          "/v1",
			Endpoint:      "/chat/completions",
			APIKey:        "sk-test",
			ModelID:       "remote-model",
			ContextWindow: 131072,
		}
		proxyURL := "http://127.0.0.1:41234/p/0123456789abcdef/v1"
		piDir, _, err := WriteByokPiProfile(stateDir, creds, proxyURL, "openai-completions")
		if err != nil {
			t.Fatalf("WriteByokPiProfile: %v", err)
		}
		model := readRawPiModelJSON(t, piDir, byokPiProviderID)
		assertRawCompatSupportsDeveloperRole(t, model, true, false)
		compatMap, _ := model["compat"].(map[string]any)
		if _, hasUsage := compatMap["supportsUsageInStreaming"]; hasUsage {
			t.Fatalf("remote BYOK behind loopback proxy unexpectedly set supportsUsageInStreaming: %#v", compatMap)
		}
	})

	t.Run("explicit supportsUsageInStreaming=false on same remote BYOK endpoint is preserved across syncs", func(t *testing.T) {
		stateDir := t.TempDir()
		piDir := ManagedPiDir(stateDir)
		if err := os.MkdirAll(piDir, 0o700); err != nil {
			t.Fatal(err)
		}
		creds := ByokCredentials{
			Protocol:      "openai-chat",
			BaseURL:       "https://api.example.com",
			Path:          "/v1",
			Endpoint:      "/chat/completions",
			APIKey:        "sk-test",
			ModelID:       "remote-no-stream-usage",
			ContextWindow: 131072,
		}
		piBaseURL := "https://api.example.com/v1"
		if _, _, err := WriteByokPiProfile(stateDir, creds, piBaseURL, "openai-completions"); err != nil {
			t.Fatalf("initial WriteByokPiProfile: %v", err)
		}
		modelsPath := filepath.Join(piDir, "models.json")
		rawBytes, err := os.ReadFile(modelsPath)
		if err != nil {
			t.Fatal(err)
		}
		var doc map[string]any
		if err := json.Unmarshal(rawBytes, &doc); err != nil {
			t.Fatal(err)
		}
		providers := doc["providers"].(map[string]any)
		byokProv := providers[byokPiProviderID].(map[string]any)
		models := byokProv["models"].([]any)
		modelObj := models[0].(map[string]any)
		compat := modelObj["compat"].(map[string]any)
		compat["supportsUsageInStreaming"] = false
		updated, err := json.MarshalIndent(doc, "", "  ")
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(modelsPath, updated, 0o600); err != nil {
			t.Fatal(err)
		}
		managedPiModelsCache.invalidate(modelsPath)

		if !managedPiMatchesByok(stateDir, creds, piBaseURL, "openai-completions") {
			t.Fatal("managedPiMatchesByok = false on same endpoint with explicit supportsUsageInStreaming=false, want true")
		}
		if _, _, err := SyncByokProviderOnly(stateDir, creds, piBaseURL, "openai-completions"); err != nil {
			t.Fatalf("SyncByokProviderOnly: %v", err)
		}
		afterModel := readRawPiModelJSON(t, piDir, byokPiProviderID)
		afterCompat, _ := afterModel["compat"].(map[string]any)
		if got, ok := afterCompat["supportsUsageInStreaming"].(bool); !ok || got {
			t.Fatalf("supportsUsageInStreaming = %#v, want explicit false preserved", afterCompat["supportsUsageInStreaming"])
		}

		// Rotating across ephemeral Airlock loopback proxy URLs (new port & token),
		// removing the proxy entry on Daemon shutdown, restarting on a fresh proxy
		// URL, and toggling back to direct must preserve supportsUsageInStreaming=false
		// by stable real upstream identity.
		proxyURL1 := "http://127.0.0.1:41001/p/aaaa1111bbbb2222cccc3333dddd4444/v1"
		if _, _, err := WriteByokPiProfile(stateDir, creds, proxyURL1, "openai-completions"); err != nil {
			t.Fatalf("WriteByokPiProfile(proxyURL1): %v", err)
		}
		if !managedPiMatchesByok(stateDir, creds, proxyURL1, "openai-completions") {
			t.Fatal("managedPiMatchesByok(proxyURL1) = false, want true")
		}
		p1Compat, _ := readRawPiModelJSON(t, piDir, byokPiProviderID)["compat"].(map[string]any)
		if got, ok := p1Compat["supportsUsageInStreaming"].(bool); !ok || got {
			t.Fatalf("proxyURL1 supportsUsageInStreaming = %#v, want false", p1Compat["supportsUsageInStreaming"])
		}

		proxyURL2 := "http://127.0.0.1:41002/p/eeee5555ffff66667777888899990000/v1"
		if _, _, err := WriteByokPiProfile(stateDir, creds, proxyURL2, "openai-completions"); err != nil {
			t.Fatalf("WriteByokPiProfile(proxyURL2): %v", err)
		}
		p2Compat, _ := readRawPiModelJSON(t, piDir, byokPiProviderID)["compat"].(map[string]any)
		if got, ok := p2Compat["supportsUsageInStreaming"].(bool); !ok || got {
			t.Fatalf("proxyURL2 supportsUsageInStreaming = %#v, want false", p2Compat["supportsUsageInStreaming"])
		}

		if err := SaveByokCredentials(stateDir, creds); err != nil {
			t.Fatalf("SaveByokCredentials: %v", err)
		}
		if err := RemoveProxyByokPiProvider(stateDir); err != nil {
			t.Fatalf("RemoveProxyByokPiProvider: %v", err)
		}
		// Switching to subscription mode removes the proxy entry and rebuilds
		// direct localmodels-byok via SyncLocalPiProfileWithUserHome: it must
		// retain supportsUsageInStreaming=false for the same real upstream.
		if _, _, err := SyncLocalPiProfileWithUserHome(stateDir, "", nil, ""); err != nil {
			t.Fatalf("SyncLocalPiProfileWithUserHome after RemoveProxyByokPiProvider: %v", err)
		}
		rebuiltDirectCompat, _ := readRawPiModelJSON(t, piDir, byokPiProviderID)["compat"].(map[string]any)
		if got, ok := rebuiltDirectCompat["supportsUsageInStreaming"].(bool); !ok || got {
			t.Fatalf("subscription-rebuilt direct supportsUsageInStreaming = %#v, want false", rebuiltDirectCompat["supportsUsageInStreaming"])
		}

		// Even if an intermediate models.json entry omits supportsUsageInStreaming
		// (nil, not explicitly true), restarting Airlock on the same real upstream
		// must NOT delete the stored disable bit.
		rawDoc, err := os.ReadFile(modelsPath)
		if err != nil {
			t.Fatalf("read models.json before Airlock restart: %v", err)
		}
		var omittedParsed map[string]any
		if err := json.Unmarshal(rawDoc, &omittedParsed); err != nil {
			t.Fatalf("unmarshal models.json before Airlock restart: %v", err)
		}
		omittedProvs := omittedParsed["providers"].(map[string]any)
		omittedByok := omittedProvs[byokPiProviderID].(map[string]any)
		omittedModels := omittedByok["models"].([]any)
		omittedModel := omittedModels[0].(map[string]any)
		delete(omittedModel["compat"].(map[string]any), "supportsUsageInStreaming")
		omittedEncoded, err := json.MarshalIndent(omittedParsed, "", "  ")
		if err != nil {
			t.Fatalf("marshal models.json before Airlock restart: %v", err)
		}
		if err := os.WriteFile(modelsPath, omittedEncoded, 0o600); err != nil {
			t.Fatalf("write models.json before Airlock restart: %v", err)
		}

		proxyURL3 := "http://127.0.0.1:41003/p/11112222333344445555666677778888/v1"
		if _, _, err := WriteByokPiProfile(stateDir, creds, proxyURL3, "openai-completions"); err != nil {
			t.Fatalf("WriteByokPiProfile(proxyURL3 after Airlock restart): %v", err)
		}
		p3Compat, _ := readRawPiModelJSON(t, piDir, byokPiProviderID)["compat"].(map[string]any)
		if got, ok := p3Compat["supportsUsageInStreaming"].(bool); !ok || got {
			t.Fatalf("proxyURL3 after Airlock restart supportsUsageInStreaming = %#v, want false", p3Compat["supportsUsageInStreaming"])
		}

		// Only an explicit supportsUsageInStreaming=true on the same upstream
		// clears the stored disable override.
		rawDoc, err = os.ReadFile(modelsPath)
		if err != nil {
			t.Fatalf("read models.json for explicit enable: %v", err)
		}
		var enabledParsed map[string]any
		if err := json.Unmarshal(rawDoc, &enabledParsed); err != nil {
			t.Fatalf("unmarshal models.json for explicit enable: %v", err)
		}
		enabledProvs := enabledParsed["providers"].(map[string]any)
		enabledByok := enabledProvs[byokPiProviderID].(map[string]any)
		enabledModels := enabledByok["models"].([]any)
		enabledModel := enabledModels[0].(map[string]any)
		enabledModel["compat"].(map[string]any)["supportsUsageInStreaming"] = true
		enabledEncoded, err := json.MarshalIndent(enabledParsed, "", "  ")
		if err != nil {
			t.Fatalf("marshal models.json for explicit enable: %v", err)
		}
		if err := os.WriteFile(modelsPath, enabledEncoded, 0o600); err != nil {
			t.Fatalf("write models.json for explicit enable: %v", err)
		}
		proxyURL4 := "http://127.0.0.1:41005/p/22223333444455556666777788889999/v1"
		if _, _, err := WriteByokPiProfile(stateDir, creds, proxyURL4, "openai-completions"); err != nil {
			t.Fatalf("WriteByokPiProfile(proxyURL4 after explicit enable): %v", err)
		}
		p4Compat, _ := readRawPiModelJSON(t, piDir, byokPiProviderID)["compat"].(map[string]any)
		if _, exists := p4Compat["supportsUsageInStreaming"]; exists {
			t.Fatalf("proxyURL4 after explicit enable still had supportsUsageInStreaming = %#v, want cleared", p4Compat["supportsUsageInStreaming"])
		}

		// Re-disable creds upstream before checking isolation against a distinct upstream.
		rawDoc, err = os.ReadFile(modelsPath)
		if err != nil {
			t.Fatalf("read models.json to re-disable: %v", err)
		}
		var redisableParsed map[string]any
		if err := json.Unmarshal(rawDoc, &redisableParsed); err != nil {
			t.Fatalf("unmarshal models.json to re-disable: %v", err)
		}
		redisableProvs := redisableParsed["providers"].(map[string]any)
		redisableByok := redisableProvs[byokPiProviderID].(map[string]any)
		redisableModels := redisableByok["models"].([]any)
		redisableModel := redisableModels[0].(map[string]any)
		redisableModel["compat"].(map[string]any)["supportsUsageInStreaming"] = false
		redisableEncoded, err := json.MarshalIndent(redisableParsed, "", "  ")
		if err != nil {
			t.Fatalf("marshal models.json to re-disable: %v", err)
		}
		if err := os.WriteFile(modelsPath, redisableEncoded, 0o600); err != nil {
			t.Fatalf("write models.json to re-disable: %v", err)
		}
		if _, _, err := WriteByokPiProfile(stateDir, creds, proxyURL4, "openai-completions"); err != nil {
			t.Fatalf("WriteByokPiProfile(re-disable): %v", err)
		}

		// Switching to a different real remote upstream must NOT inherit the old upstream's false bit.
		otherCreds := creds
		otherCreds.BaseURL = "https://other-provider.example.com"
		otherProxyURL := "http://127.0.0.1:41004/p/9999aaaabbbbccccddddeeeeffff0000/v1"
		if _, _, err := WriteByokPiProfile(stateDir, otherCreds, otherProxyURL, "openai-completions"); err != nil {
			t.Fatalf("WriteByokPiProfile(otherCreds): %v", err)
		}
		otherCompat, _ := readRawPiModelJSON(t, piDir, byokPiProviderID)["compat"].(map[string]any)
		if _, exists := otherCompat["supportsUsageInStreaming"]; exists {
			t.Fatalf("different upstream inherited stale supportsUsageInStreaming = %#v", otherCompat["supportsUsageInStreaming"])
		}
	})
}

func TestSyncLocalPiProfileCompatAndByokPreservation(t *testing.T) {
	t.Parallel()
	stateDir := t.TempDir()
	byokCreds := ByokCredentials{
		Protocol:      "openai-chat",
		BaseURL:       "https://dashscope.aliyuncs.com",
		Path:          "/compatible-mode/v1",
		Endpoint:      "/chat/completions",
		APIKey:        "sk-bailian",
		ModelID:       "qwen4-35b-a3b",
		ContextWindow: 131072,
	}
	if _, _, err := WriteByokPiProfile(stateDir, byokCreds, "https://dashscope.aliyuncs.com/compatible-mode/v1", "openai-completions"); err != nil {
		t.Fatalf("WriteByokPiProfile: %v", err)
	}

	specs := []DirectPiModelSpec{
		{
			Provider:      "localmodels-lib-qwen",
			Model:         "qwen3-8b",
			PiModel:       "localmodels-lib-qwen/qwen3-8b",
			Name:          "Qwen3 8B",
			API:           "openai-completions",
			BaseURL:       "http://127.0.0.1:18080/v1",
			ContextTokens: 65536,
			Efforts:       []string{"low", "medium", "high"},
			DefaultEffort: "medium",
		},
		{
			Provider:      "localmodels-lib-default-api",
			Model:         "llama-8b",
			PiModel:       "localmodels-lib-default-api/llama-8b",
			Name:          "Llama 8B",
			BaseURL:       "http://127.0.0.1:18081/v1",
			ContextTokens: 32768,
		},
		{
			Provider:      "localmodels-lib-responses",
			Model:         "resp-model",
			PiModel:       "localmodels-lib-responses/resp-model",
			Name:          "Responses Model",
			API:           "openai-responses",
			BaseURL:       "http://127.0.0.1:18082/v1",
			ContextTokens: 32768,
		},
	}

	piDir, _, err := SyncLocalPiProfile(stateDir, specs, "")
	if err != nil {
		t.Fatalf("SyncLocalPiProfile: %v", err)
	}

	assertRawCompatLoopbackStreaming(t, readRawPiModelJSON(t, piDir, "localmodels-lib-qwen"), false, true)
	assertRawCompatLoopbackStreaming(t, readRawPiModelJSON(t, piDir, "localmodels-lib-default-api"), false, true)
	assertRawCompatSupportsDeveloperRole(t, readRawPiModelJSON(t, piDir, "localmodels-lib-responses"), false, false)
	// Existing BYOK compat must survive SyncLocalPiProfile round-trip.
	assertRawCompatSupportsDeveloperRole(t, readRawPiModelJSON(t, piDir, byokPiProviderID), true, false)
}

func TestEnsureGatewayRewritesStaleModelsJSONMissingCompat(t *testing.T) {
	t.Parallel()
	stateDir := t.TempDir()
	creds := ByokCredentials{
		Schema:        byokCredentialsSchema,
		Protocol:      "openai-chat",
		BaseURL:       "https://dashscope.aliyuncs.com",
		Path:          "/compatible-mode/v1",
		Endpoint:      "/chat/completions",
		APIKey:        "sk-bailian",
		ModelID:       "qwen4-35b-a3b",
		ContextWindow: 131072,
		KeySaved:      true,
	}
	if err := SaveByokCredentials(stateDir, creds); err != nil {
		t.Fatal(err)
	}
	piDir := ManagedPiDir(stateDir)
	writeModelSourceJSON(t, stateDir, map[string]any{
		"schema":        modelSourceSchema,
		"mode":          "byok",
		"runtime":       "pi",
		"runtime_model": "localmodels-byok/qwen4-35b-a3b",
		"model_label":   "qwen4-35b-a3b",
		"gateway_url":   nil,
		"environment":   map[string]string{"PI_CODING_AGENT_DIR": piDir},
	})
	// Simulate an existing pre-fix models.json entry lacking compat.
	staleEntry := buildByokProviderEntry(creds, "https://dashscope.aliyuncs.com/compatible-mode/v1", "openai-completions")
	staleEntry.Models[0].Compat = nil
	if err := writePrivateJSON(filepath.Join(piDir, "models.json"), piModelsFile{
		Providers: map[string]piProviderEntry{byokPiProviderID: staleEntry},
	}); err != nil {
		t.Fatal(err)
	}

	if managedPiMatchesByok(stateDir, creds, "https://dashscope.aliyuncs.com/compatible-mode/v1", "openai-completions") {
		t.Fatal("managedPiMatchesByok = true for stale models.json missing compat, want false")
	}

	ms := NewModelSource(ModelSourceOptions{StateDirectory: stateDir})
	defer ms.Close()
	if err := ms.EnsureGateway(t.Context(), "pi"); err != nil {
		t.Fatalf("EnsureGateway: %v", err)
	}

	assertRawCompatSupportsDeveloperRole(t, readRawPiModelJSON(t, piDir, byokPiProviderID), true, false)
	if !managedPiMatchesByok(stateDir, creds, "https://dashscope.aliyuncs.com/compatible-mode/v1", "openai-completions") {
		t.Fatal("managedPiMatchesByok = false after EnsureGateway rewrite, want true")
	}
}

func TestManagedPiMatchesLocalSpecDetectsMissingCompat(t *testing.T) {
	t.Parallel()
	stateDir := t.TempDir()
	spec := DirectPiModelSpec{
		Provider:      "localmodels-lib-qwen",
		Model:         "qwen3-8b",
		PiModel:       "localmodels-lib-qwen/qwen3-8b",
		Name:          "Qwen3 8B",
		API:           "openai-completions",
		BaseURL:       "http://127.0.0.1:18080/v1",
		ContextTokens: 65536,
		Efforts:       []string{"low", "medium", "high"},
	}
	piDir := ManagedPiDir(stateDir)
	if err := writePrivateJSON(filepath.Join(piDir, "models.json"), piModelsFile{
		Providers: map[string]piProviderEntry{
			spec.Provider: {
				BaseURL: spec.BaseURL,
				API:     spec.API,
				APIKey:  defaultDirectAPIKey,
				Models: []piModelEntry{
					{ID: spec.Model, Name: spec.Name, Reasoning: true},
				},
			},
		},
	}); err != nil {
		t.Fatal(err)
	}

	if managedPiMatchesLocalSpec(stateDir, spec) {
		t.Fatal("managedPiMatchesLocalSpec = true for stale local models.json missing compat, want false")
	}
	if _, _, err := SyncLocalPiProfile(stateDir, []DirectPiModelSpec{spec}, ""); err != nil {
		t.Fatalf("SyncLocalPiProfile: %v", err)
	}
	assertRawCompatLoopbackStreaming(t, readRawPiModelJSON(t, piDir, spec.Provider), false, true)
	if managedPiMatchesLocalSpec(t.TempDir(), spec) {
		t.Fatal("managedPiMatchesLocalSpec = true for unrelated empty stateDir, want false")
	}
	if !managedPiMatchesLocalSpec(stateDir, spec) {
		t.Fatal("managedPiMatchesLocalSpec = false after SyncLocalPiProfile, want true")
	}
}

func TestPiMaxTokensDefaultAndTinyContextClamp(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct {
		contextWindow uint64
		want          uint64
	}{
		{contextWindow: 0, want: 16384},
		{contextWindow: 1, want: 1},
		{contextWindow: 1024, want: 512},
		{contextWindow: 4096, want: 2048},
		{contextWindow: 8192, want: 4096},
		{contextWindow: 12288, want: 6144},
		{contextWindow: 16384, want: 8192},
		{contextWindow: 24576, want: 8192},
		{contextWindow: 32768, want: 8192},
		{contextWindow: 65536, want: 16384},
		{contextWindow: 131072, want: 32768},
		{contextWindow: 262144, want: 32768},
	} {
		got := piMaxTokens(tc.contextWindow)
		if got != tc.want {
			t.Fatalf("piMaxTokens(%d) = %d, want %d", tc.contextWindow, got, tc.want)
		}
		if tc.contextWindow >= 2 && got > tc.contextWindow/2 {
			t.Fatalf("piMaxTokens(%d) = %d exceeds half of contextWindow", tc.contextWindow, got)
		}
	}
}

func TestManagedPiProfileUpgradesLegacyMaxTokensAndPreservesOverridesAndByok(t *testing.T) {
	t.Parallel()
	stateDir := t.TempDir()
	piDir := ManagedPiDir(stateDir)
	modelsPath := filepath.Join(piDir, "models.json")

	spec24k := DirectPiModelSpec{
		Provider:      "localmodels-lib-inkling",
		Model:         "Inkling-2-Mini-UD-Q4_K_M",
		PiModel:       "localmodels-lib-inkling/Inkling-2-Mini-UD-Q4_K_M",
		Name:          "Inkling 2 Mini",
		API:           "openai-completions",
		BaseURL:       "http://127.0.0.1:18199/v1",
		ContextTokens: 24576,
		Vision:        true,
		Efforts:       []string{"low", "medium", "high"},
		DefaultEffort: "medium",
	}
	specManual := DirectPiModelSpec{
		Provider:      "localmodels-lib-custom-cap",
		Model:         "qwen-custom",
		PiModel:       "localmodels-lib-custom-cap/qwen-custom",
		Name:          "Qwen Custom",
		API:           "openai-completions",
		BaseURL:       "http://127.0.0.1:18200/v1",
		ContextTokens: 24576,
		Efforts:       []string{"low", "medium"},
		DefaultEffort: "low",
	}

	seedJSON := `{
  "providers": {
    "localmodels-lib-inkling": {
      "baseUrl": "http://127.0.0.1:18199/v1",
      "api": "openai-completions",
      "apiKey": "localmodels-direct",
      "headers": {"Connection": "close", "X-User-Header": "keep-header"},
      "modelOverrides": {"Inkling-2-Mini-UD-Q4_K_M": {"samplingParams": {"temperature": 0.2}}},
      "models": [{
        "id": "Inkling-2-Mini-UD-Q4_K_M",
        "name": "Inkling 2 Mini",
        "reasoning": true,
        "thinkingLevelMap": {"off": null, "minimal": null, "low": "low", "medium": "medium", "high": "high", "xhigh": null, "max": null},
        "input": ["text", "image"],
        "contextWindow": 24576,
        "maxTokens": 4096,
        "customModelNote": "keep-model-note",
        "compat": {"supportsDeveloperRole": false}
      }]
    },
    "localmodels-lib-custom-cap": {
      "baseUrl": "http://127.0.0.1:18200/v1",
      "api": "openai-completions",
      "apiKey": "localmodels-direct",
      "headers": {"Connection": "close"},
      "models": [{
        "id": "qwen-custom",
        "name": "Qwen Custom",
        "reasoning": true,
        "thinkingLevelMap": {"off": null, "minimal": null, "low": "low", "medium": "medium", "high": null, "xhigh": null, "max": null},
        "input": ["text"],
        "contextWindow": 24576,
        "maxTokens": 5120,
        "compat": {"supportsDeveloperRole": false, "supportsUsageInStreaming": true}
      }]
    },
    "localmodels-byok": {
      "baseUrl": "https://api.example.com/v1",
      "api": "openai-completions",
      "apiKey": "sk-remote",
      "modelOverrides": {"remote-24k": {"samplingParams": {"top_p": 0.95}}},
      "models": [{
        "id": "remote-24k",
        "name": "remote-24k",
        "reasoning": true,
        "input": ["text", "image"],
        "contextWindow": 24576,
        "maxTokens": 6144,
        "compat": {"supportsDeveloperRole": false}
      }]
    },
    "ollama-user": {
      "baseUrl": "http://127.0.0.1:11434/v1",
      "api": "openai-completions",
      "apiKey": "ollama",
      "customTag": "keep-me",
      "models": [{"id": "llama3.2", "contextWindow": 16384, "maxTokens": 2048}]
    }
  }
}`
	if err := os.MkdirAll(piDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(modelsPath, []byte(seedJSON), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := writeManagedPiSettings(piDir, piSettingsFile{
		DefaultProvider:      spec24k.Provider,
		DefaultModel:         spec24k.Model,
		DefaultThinkingLevel: "medium",
		ModelThinkingLevels: map[string]string{
			spec24k.PiModel:    "medium",
			specManual.PiModel: "low",
		},
	}); err != nil {
		t.Fatal(err)
	}

	if managedPiMatchesLocalSpec(stateDir, spec24k) {
		t.Fatal("managedPiMatchesLocalSpec = true on stale maxTokens=4096 entry, want false")
	}
	if !managedPiMatchesLocalSpec(stateDir, specManual) {
		t.Fatal("managedPiMatchesLocalSpec = false on valid manual maxTokens=5120 override, want true")
	}

	// Increase specManual contextWindow from 24576 to 32768; manual maxTokens=5120 must survive.
	specManual32k := specManual
	specManual32k.ContextTokens = 32768
	if _, _, err := SyncLocalPiProfile(stateDir, []DirectPiModelSpec{spec24k, specManual32k}, ""); err != nil {
		t.Fatalf("SyncLocalPiProfile: %v", err)
	}

	inklingModel := readRawPiModelJSON(t, piDir, spec24k.Provider)
	if got := inklingModel["maxTokens"]; got != float64(8192) {
		t.Fatalf("upgraded Inkling maxTokens = %v, want 8192", got)
	}
	if got := inklingModel["customModelNote"]; got != "keep-model-note" {
		t.Fatalf("custom model field lost during upgrade: %#v", inklingModel)
	}
	manualModel := readRawPiModelJSON(t, piDir, specManual32k.Provider)
	if got := manualModel["maxTokens"]; got != float64(5120) {
		t.Fatalf("manual maxTokens=5120 reset across contextWindow 24576->32768: got %v, want 5120", got)
	}
	if got := manualModel["contextWindow"]; got != float64(32768) {
		t.Fatalf("manual model contextWindow = %v, want 32768", got)
	}
	// Remote BYOK model maxTokens=6144 must NOT be touched by local sync.
	byokModel := readRawPiModelJSON(t, piDir, byokPiProviderID)
	if got := byokModel["maxTokens"]; got != float64(6144) {
		t.Fatalf("remote BYOK maxTokens mutated by local sync: got %v, want 6144", got)
	}

	rawAfter, err := os.ReadFile(modelsPath)
	if err != nil {
		t.Fatal(err)
	}
	var rawDoc struct {
		Providers map[string]map[string]any `json:"providers"`
	}
	if err := json.Unmarshal(rawAfter, &rawDoc); err != nil {
		t.Fatal(err)
	}
	overrides, ok := rawDoc.Providers[spec24k.Provider]["modelOverrides"].(map[string]any)
	inklingOverride, _ := overrides["Inkling-2-Mini-UD-Q4_K_M"].(map[string]any)
	samplingOverride, _ := inklingOverride["samplingParams"].(map[string]any)
	if !ok || samplingOverride["temperature"] != float64(0.2) {
		t.Fatalf("managed provider lost modelOverrides: %#v", rawDoc.Providers[spec24k.Provider])
	}
	if headers, ok := rawDoc.Providers[spec24k.Provider]["headers"].(map[string]any); !ok || headers["X-User-Header"] != "keep-header" || headers["Connection"] != "close" {
		t.Fatalf("managed provider headers not merged: %#v", rawDoc.Providers[spec24k.Provider]["headers"])
	}
	if gotTag := rawDoc.Providers["ollama-user"]["customTag"]; gotTag != "keep-me" {
		t.Fatalf("custom user provider lost customTag: %#v", rawDoc.Providers["ollama-user"])
	}

	// WriteByokPiProfile must keep BYOK 24k default at 6144 while preserving BYOK modelOverrides.
	creds := ByokCredentials{
		Schema:        byokCredentialsSchema,
		Protocol:      "openai-chat",
		BaseURL:       "https://api.example.com",
		Path:          "/v1",
		Endpoint:      "/chat/completions",
		APIKey:        "sk-remote",
		ModelID:       "remote-24k",
		ContextWindow: 24576,
		KeySaved:      true,
	}
	if _, _, err := WriteByokPiProfile(stateDir, creds, "https://api.example.com/v1", "openai-completions"); err != nil {
		t.Fatalf("WriteByokPiProfile: %v", err)
	}
	if got := readRawPiModelJSON(t, piDir, byokPiProviderID)["maxTokens"]; got != float64(6144) {
		t.Fatalf("BYOK 24k maxTokens = %v, want 6144", got)
	}
	if !managedPiMatchesByok(stateDir, creds, "https://api.example.com/v1", "openai-completions") {
		t.Fatal("managedPiMatchesByok = false after WriteByokPiProfile")
	}
	rawAfterByok, err := os.ReadFile(modelsPath)
	if err != nil {
		t.Fatal(err)
	}
	var byokRawDoc struct {
		Providers map[string]map[string]any `json:"providers"`
	}
	if err := json.Unmarshal(rawAfterByok, &byokRawDoc); err != nil {
		t.Fatal(err)
	}
	byokOverrides, _ := byokRawDoc.Providers[byokPiProviderID]["modelOverrides"].(map[string]any)
	remoteOverride, _ := byokOverrides["remote-24k"].(map[string]any)
	remoteSampling, _ := remoteOverride["samplingParams"].(map[string]any)
	if remoteSampling["top_p"] != float64(0.95) {
		t.Fatalf("BYOK modelOverrides lost after WriteByokPiProfile: %#v", byokRawDoc.Providers[byokPiProviderID])
	}
}

func TestSyncLocalPiProfilePreservesOversizedAndCorruptedModelsJSON(t *testing.T) {
	t.Parallel()
	stateDir := t.TempDir()
	piDir := ManagedPiDir(stateDir)
	modelsPath := filepath.Join(piDir, "models.json")
	if err := os.MkdirAll(piDir, 0o700); err != nil {
		t.Fatal(err)
	}
	spec := DirectPiModelSpec{
		Provider:      "localmodels-lib-inkling",
		Model:         "Inkling-2-Mini-UD-Q4_K_M",
		PiModel:       "localmodels-lib-inkling/Inkling-2-Mini-UD-Q4_K_M",
		BaseURL:       "http://127.0.0.1:18199/v1",
		ContextTokens: 24576,
	}
	creds := ByokCredentials{
		Schema:        byokCredentialsSchema,
		Protocol:      "openai-chat",
		BaseURL:       "https://api.example.com",
		Path:          "/v1",
		Endpoint:      "/chat/completions",
		APIKey:        "sk-test",
		ModelID:       "byok-24k",
		ContextWindow: 24576,
		KeySaved:      true,
	}

	// 1. Valid >512 KiB models.json (513 KiB) must not be truncated or overwritten.
	padding := strings.Repeat("a", 513*1024)
	oversized := `{"providers":{"custom-user":{"baseUrl":"http://127.0.0.1:11434/v1","api":"openai-completions","apiKey":"ollama","pad":"` + padding + `","models":[{"id":"m1"}]}}}`
	if err := os.WriteFile(modelsPath, []byte(oversized), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, _, err := SyncLocalPiProfile(stateDir, []DirectPiModelSpec{spec}, ""); err == nil {
		t.Fatal("SyncLocalPiProfile succeeded on >512 KiB models.json, want error")
	}
	if _, _, err := WriteByokPiProfile(stateDir, creds, "https://api.example.com/v1", "openai-completions"); err == nil {
		t.Fatal("WriteByokPiProfile succeeded on >512 KiB models.json, want error")
	}
	if err := RemoveProxyByokPiProvider(stateDir); err == nil {
		t.Fatal("RemoveProxyByokPiProvider succeeded on >512 KiB models.json, want error")
	}
	gotOversized, err := os.ReadFile(modelsPath)
	if err != nil || string(gotOversized) != oversized {
		t.Fatalf("oversized models.json was modified (len=%d, want %d)", len(gotOversized), len(oversized))
	}

	// 2. Corrupted JSON must fail closed and preserve exact original bytes.
	corrupted := `{"providers":{"custom-user":{"models":[`
	if err := os.WriteFile(modelsPath, []byte(corrupted), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, _, err := SyncLocalPiProfile(stateDir, []DirectPiModelSpec{spec}, ""); err == nil {
		t.Fatal("SyncLocalPiProfile succeeded on corrupted models.json, want error")
	}
	gotCorrupted, err := os.ReadFile(modelsPath)
	if err != nil || string(gotCorrupted) != corrupted {
		t.Fatalf("corrupted models.json was overwritten: %q", string(gotCorrupted))
	}
}

func TestEnsureDiskPiProfileSyncedConcurrentUpsertPreservesOtherLoadedModels(t *testing.T) {
	t.Parallel()
	stateDir := t.TempDir()
	piDir := ManagedPiDir(stateDir)
	modelsPath := filepath.Join(piDir, "models.json")
	if err := os.MkdirAll(piDir, 0o700); err != nil {
		t.Fatal(err)
	}

	specA := DirectPiModelSpec{
		Provider:      "localmodels-lib-model-a",
		Model:         "model-a",
		PiModel:       "localmodels-lib-model-a/model-a",
		BaseURL:       "http://127.0.0.1:18101/v1",
		ContextTokens: 24576,
		Efforts:       []string{"low", "medium"},
		DefaultEffort: "low",
	}
	specB := DirectPiModelSpec{
		Provider:      "localmodels-lib-model-b",
		Model:         "model-b",
		PiModel:       "localmodels-lib-model-b/model-b",
		BaseURL:       "http://127.0.0.1:18102/v1",
		ContextTokens: 32768,
		Efforts:       []string{"low", "high"},
		DefaultEffort: "high",
	}

	// Seed models.json with stale maxTokens=4096 for model A so EnsureLoaded(A) triggers an upgrade.
	staleSeed := `{
  "providers": {
    "localmodels-lib-model-a": {
      "baseUrl": "http://127.0.0.1:18101/v1",
      "api": "openai-completions",
      "apiKey": "localmodels-direct",
      "headers": {"Connection": "close"},
      "models": [{
        "id": "model-a",
        "name": "model-a",
        "reasoning": true,
        "thinkingLevelMap": {"off": null, "minimal": null, "low": "low", "medium": "medium", "high": null, "xhigh": null, "max": null},
        "input": ["text"],
        "contextWindow": 24576,
        "maxTokens": 4096,
        "compat": {"supportsDeveloperRole": false}
      }]
    }
  }
}`
	if err := os.WriteFile(modelsPath, []byte(staleSeed), 0o600); err != nil {
		t.Fatal(err)
	}

	enteredSync := make(chan struct{})
	releaseSync := make(chan struct{})
	lib := &Library{
		toolHandle:  NewToolHandle(&Tool{StateDirectory: stateDir}),
		diskEngines: make(map[string]string),
		healthURLs:  make(map[string]cachedHealthEndpoint),
		withPiSettingsSync: func(fn func()) {
			close(enteredSync)
			<-releaseSync
			fn()
		},
	}

	done := make(chan struct{})
	go func() {
		defer close(done)
		_, gen := lib.stopState()
		lib.ensureDiskPiProfileSynced(nil, specA, gen)
	}()

	<-enteredSync
	// While EnsureLoaded(A) is paused holding only {A}, another sync records {A, B}.
	lib.mu.Lock()
	lib.specs = []DirectPiModelSpec{specA, specB}
	lib.specGen++
	lib.mu.Unlock()
	if _, _, err := SyncLocalPiProfile(stateDir, []DirectPiModelSpec{specA, specB}, specB.PiModel); err != nil {
		t.Fatalf("concurrent SyncLocalPiProfile({A,B}): %v", err)
	}
	close(releaseSync)
	<-done

	providers := readManagedPiModels(piDir)
	if _, hasA := providers[specA.Provider]; !hasA {
		t.Fatalf("provider A missing after concurrent upsert: %+v", providers)
	}
	if _, hasB := providers[specB.Provider]; !hasB {
		t.Fatalf("provider B deleted by stale EnsureLoaded(A) upsert: %+v", providers)
	}
	if gotA := providers[specA.Provider].Models[0].MaxTokens; gotA != 8192 {
		t.Fatalf("model A maxTokens = %d, want 8192", gotA)
	}
	if gotB := providers[specB.Provider].Models[0].MaxTokens; gotB != 8192 {
		t.Fatalf("model B maxTokens = %d, want 8192", gotB)
	}
	settings := readManagedPiSettings(piDir)
	if settings.ModelThinkingLevels[specB.PiModel] != "high" {
		t.Fatalf("model B thinking level lost during concurrent A upsert: %+v", settings.ModelThinkingLevels)
	}
}

func TestWriteByokPiProfileIsolatesHeadersAcrossEndpointSwitch(t *testing.T) {
	t.Parallel()
	stateDir := t.TempDir()
	piDir := ManagedPiDir(stateDir)
	modelsPath := filepath.Join(piDir, "models.json")
	if err := os.MkdirAll(piDir, 0o700); err != nil {
		t.Fatal(err)
	}

	seedOldEndpoint := `{
  "providers": {
    "localmodels-byok": {
      "baseUrl": "https://old.example.com/v1",
      "api": "openai-completions",
      "apiKey": "sk-old",
      "authHeader": false,
      "headers": {
        "Authorization": "Bearer old-endpoint-token",
        "X-Custom-Auth": "old-gateway-secret"
      },
      "modelOverrides": {
        "byok-model": {
          "headers": {"X-Override-Secret": "old-override-token"},
          "samplingParams": {"temperature": 0.1}
        }
      },
      "models": [{
        "id": "byok-model",
        "name": "byok-model",
        "baseUrl": "https://old.example.com/v1",
        "headers": {"X-Model-Secret": "old-model-token"},
        "input": ["text"],
        "contextWindow": 65536,
        "maxTokens": 16384
      }]
    }
  }
}`
	if err := os.WriteFile(modelsPath, []byte(seedOldEndpoint), 0o600); err != nil {
		t.Fatal(err)
	}

	newCreds := ByokCredentials{
		Schema:        byokCredentialsSchema,
		Protocol:      "openai-chat",
		BaseURL:       "https://new.example.com",
		Path:          "/v1",
		Endpoint:      "/chat/completions",
		APIKey:        "sk-new",
		ModelID:       "byok-model",
		ContextWindow: 65536,
		KeySaved:      true,
	}
	if _, _, err := WriteByokPiProfile(stateDir, newCreds, "https://new.example.com/v1", "openai-completions"); err != nil {
		t.Fatalf("WriteByokPiProfile switch endpoint: %v", err)
	}

	rawSwitched, err := os.ReadFile(modelsPath)
	if err != nil {
		t.Fatal(err)
	}
	switchedText := string(rawSwitched)
	for _, leaked := range []string{"old-endpoint-token", "old-gateway-secret", "old-override-token", "old-model-token", "old.example.com", "authHeader"} {
		if strings.Contains(switchedText, leaked) {
			t.Fatalf("endpoint switch leaked %q into new models.json:\n%s", leaked, switchedText)
		}
	}

	var doc struct {
		Providers map[string]map[string]any `json:"providers"`
	}
	if err := json.Unmarshal(rawSwitched, &doc); err != nil {
		t.Fatal(err)
	}
	byokProv := doc.Providers[byokPiProviderID]
	if _, hasHeaders := byokProv["headers"]; hasHeaders {
		t.Fatalf("expected provider headers cleared on endpoint switch, got %#v", byokProv["headers"])
	}
	ov, _ := byokProv["modelOverrides"].(map[string]any)
	modelOv, _ := ov["byok-model"].(map[string]any)
	sampling, _ := modelOv["samplingParams"].(map[string]any)
	if sampling["temperature"] != float64(0.1) {
		t.Fatalf("non-auth modelOverrides lost on endpoint switch: %#v", byokProv["modelOverrides"])
	}

	// Same-endpoint updates (including trailing-slash normalization) preserve custom headers on that endpoint.
	byokProv["headers"] = map[string]any{"X-Same-Endpoint": "keep-same-header"}
	docBytes, err := json.MarshalIndent(doc, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(modelsPath, docBytes, 0o600); err != nil {
		t.Fatal(err)
	}
	newCreds.APIKey = "sk-rotated"
	if _, _, err := WriteByokPiProfile(stateDir, newCreds, "https://new.example.com/v1/", "openai-completions"); err != nil {
		t.Fatalf("WriteByokPiProfile same endpoint: %v", err)
	}
	rawSame, err := os.ReadFile(modelsPath)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(rawSame), "keep-same-header") {
		t.Fatalf("same-endpoint custom header dropped: %s", string(rawSame))
	}
}

func TestEnsureDiskPiProfileSyncedSkipsStalePortAfterReload(t *testing.T) {
	t.Parallel()
	stateDir := t.TempDir()
	piDir := ManagedPiDir(stateDir)
	modelsPath := filepath.Join(piDir, "models.json")
	if err := os.MkdirAll(piDir, 0o700); err != nil {
		t.Fatal(err)
	}

	specOldPort := DirectPiModelSpec{
		Provider:      "localmodels-lib-model-a",
		Model:         "model-a",
		PiModel:       "localmodels-lib-model-a/model-a",
		BaseURL:       "http://127.0.0.1:18101/v1",
		ContextTokens: 24576,
	}
	specNewPort := DirectPiModelSpec{
		Provider:      "localmodels-lib-model-a",
		Model:         "model-a",
		PiModel:       "localmodels-lib-model-a/model-a",
		BaseURL:       "http://127.0.0.1:18199/v1",
		ContextTokens: 24576,
	}

	staleSeed := `{
  "providers": {
    "localmodels-lib-model-a": {
      "baseUrl": "http://127.0.0.1:18101/v1",
      "api": "openai-completions",
      "apiKey": "localmodels-direct",
      "models": [{
        "id": "model-a",
        "name": "model-a",
        "input": ["text"],
        "contextWindow": 24576,
        "maxTokens": 4096
      }]
    }
  }
}`
	if err := os.WriteFile(modelsPath, []byte(staleSeed), 0o600); err != nil {
		t.Fatal(err)
	}

	enteredSync := make(chan struct{})
	releaseSync := make(chan struct{})
	lib := &Library{
		toolHandle:  NewToolHandle(&Tool{StateDirectory: stateDir}),
		diskEngines: make(map[string]string),
		healthURLs:  make(map[string]cachedHealthEndpoint),
		withPiSettingsSync: func(fn func()) {
			close(enteredSync)
			<-releaseSync
			fn()
		},
	}

	done := make(chan struct{})
	go func() {
		defer close(done)
		_, gen := lib.stopState()
		lib.ensureDiskPiProfileSynced(nil, specOldPort, gen)
	}()

	<-enteredSync
	// Same model reloads on port 18199 while the 18101 profile sync is waiting.
	lib.mu.Lock()
	lib.specs = []DirectPiModelSpec{specNewPort}
	lib.specGen++
	lib.mu.Unlock()
	if _, _, err := SyncLocalPiProfile(stateDir, []DirectPiModelSpec{specNewPort}, specNewPort.PiModel); err != nil {
		t.Fatalf("SyncLocalPiProfile(newPort): %v", err)
	}
	close(releaseSync)
	<-done

	providers := readManagedPiModels(piDir)
	if gotBase := providers[specNewPort.Provider].BaseURL; gotBase != "http://127.0.0.1:18199/v1" {
		t.Fatalf("stale EnsureLoaded overwrote reloaded port: baseUrl = %q, want http://127.0.0.1:18199/v1", gotBase)
	}
}

func TestSyncLocalPiProfilePreservesExact64BitIntegers(t *testing.T) {
	t.Parallel()
	stateDir := t.TempDir()
	piDir := ManagedPiDir(stateDir)
	modelsPath := filepath.Join(piDir, "models.json")
	if err := os.MkdirAll(piDir, 0o700); err != nil {
		t.Fatal(err)
	}

	seed := `{
  "customRevision": 9007199254740993,
  "providers": {
    "ollama-user": {
      "baseUrl": "http://127.0.0.1:11434/v1",
      "api": "openai-completions",
      "apiKey": "ollama",
      "exactProviderTag": 9007199254740993,
      "models": [{"id": "llama3.2", "exactModelTag": 9007199254740993}]
    },
    "localmodels-lib-inkling": {
      "baseUrl": "http://127.0.0.1:18199/v1",
      "api": "openai-completions",
      "apiKey": "localmodels-direct",
      "exactManagedTag": 9007199254740993,
      "models": [{
        "id": "Inkling-2-Mini-UD-Q4_K_M",
        "exactInnerTag": 9007199254740993,
        "input": ["text"],
        "contextWindow": 24576,
        "maxTokens": 4096
      }]
    }
  }
}`
	if err := os.WriteFile(modelsPath, []byte(seed), 0o600); err != nil {
		t.Fatal(err)
	}

	spec := DirectPiModelSpec{
		Provider:      "localmodels-lib-inkling",
		Model:         "Inkling-2-Mini-UD-Q4_K_M",
		PiModel:       "localmodels-lib-inkling/Inkling-2-Mini-UD-Q4_K_M",
		BaseURL:       "http://127.0.0.1:18199/v1",
		ContextTokens: 24576,
	}
	if _, _, err := SyncLocalPiProfile(stateDir, []DirectPiModelSpec{spec}, ""); err != nil {
		t.Fatalf("SyncLocalPiProfile: %v", err)
	}

	rawAfter, err := os.ReadFile(modelsPath)
	if err != nil {
		t.Fatal(err)
	}
	afterText := string(rawAfter)
	if strings.Contains(afterText, "9007199254740992") {
		t.Fatalf("64-bit integer lost precision via float64 rounding:\n%s", afterText)
	}
	if got := strings.Count(afterText, "9007199254740993"); got != 5 {
		t.Fatalf("expected all 5 exact integer occurrences preserved, got %d:\n%s", got, afterText)
	}
}

func TestSyncLocalPiProfileWriterNeverExceedsReaderSizeLimit(t *testing.T) {
	t.Parallel()
	stateDir := t.TempDir()
	piDir := ManagedPiDir(stateDir)
	modelsPath := filepath.Join(piDir, "models.json")
	if err := os.MkdirAll(piDir, 0o700); err != nil {
		t.Fatal(err)
	}

	// Build a compact models.json (~100 KiB) whose pretty-printed indentation alone exceeds 512 KiB.
	elems := strings.Repeat("0,", 49900) + "0"
	compactSeed := `{"providers":{"ollama-user":{"baseUrl":"http://127.0.0.1:11434/v1","api":"openai-completions","apiKey":"ollama","customWeights":[` + elems + `],"models":[{"id":"llama3.2"}]}}}`
	if len(compactSeed) > 120*1024 {
		t.Fatalf("compactSeed unexpectedly large: %d bytes", len(compactSeed))
	}
	var checkAny map[string]any
	if err := json.Unmarshal([]byte(compactSeed), &checkAny); err != nil {
		t.Fatal(err)
	}
	indentedCheck, err := json.MarshalIndent(checkAny, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	if int64(len(indentedCheck)) <= maxPiModelsFileBytes {
		t.Fatalf("test fixture indented size = %d, expected > %d", len(indentedCheck), maxPiModelsFileBytes)
	}

	if err := os.WriteFile(modelsPath, []byte(compactSeed), 0o600); err != nil {
		t.Fatal(err)
	}

	spec := DirectPiModelSpec{
		Provider:      "localmodels-lib-inkling",
		Model:         "Inkling-2-Mini-UD-Q4_K_M",
		PiModel:       "localmodels-lib-inkling/Inkling-2-Mini-UD-Q4_K_M",
		BaseURL:       "http://127.0.0.1:18199/v1",
		ContextTokens: 24576,
	}
	// Two consecutive syncs verify the first write produces a file the second sync can still read.
	for round := 1; round <= 2; round++ {
		if _, _, err := SyncLocalPiProfile(stateDir, []DirectPiModelSpec{spec}, ""); err != nil {
			t.Fatalf("SyncLocalPiProfile round %d failed: %v", round, err)
		}
	}
	written, err := os.ReadFile(modelsPath)
	if err != nil {
		t.Fatal(err)
	}
	if int64(len(written)) > maxPiModelsFileBytes {
		t.Fatalf("written models.json = %d bytes, exceeds reader limit %d", len(written), maxPiModelsFileBytes)
	}
	if !strings.Contains(string(written), `"ollama-user"`) || !strings.Contains(string(written), `"localmodels-lib-inkling"`) {
		t.Fatalf("written compact models.json missing expected providers")
	}
}

func TestRefreshPiProfileSyncNotCanceledByEnsureLoadedAndFencedByStopAll(t *testing.T) {
	t.Parallel()
	// 1. Concurrent ensureDiskPiProfileSynced(A) during Refresh must neither cancel
	// Refresh's SyncLocalPiProfile (which prunes unloaded B) nor resurrect B into l.specs.
	fake := newFakeTool(t)
	stateDir := fake.tool.StateDirectory
	piDir := ManagedPiDir(stateDir)

	specA := DirectPiModelSpec{
		Provider:      "localmodels-lib-model-a",
		Model:         "model-a",
		PiModel:       "localmodels-lib-model-a/model-a",
		BaseURL:       "http://127.0.0.1:18101/v1",
		ContextTokens: 24576,
	}
	specB := DirectPiModelSpec{
		Provider:      "localmodels-lib-model-b",
		Model:         "model-b",
		PiModel:       "localmodels-lib-model-b/model-b",
		BaseURL:       "http://127.0.0.1:18102/v1",
		ContextTokens: 24576,
	}
	if _, _, err := SyncLocalPiProfile(stateDir, []DirectPiModelSpec{specA, specB}, specA.PiModel); err != nil {
		t.Fatal(err)
	}

	loadedRowA := model("model-a:Q4_K_M", "loaded")
	loadedRowA["pi_model"] = specA.PiModel
	loadedRowA["endpoint"] = map[string]any{
		"base_url": specA.BaseURL,
		"model":    specA.Model,
		"api":      "openai-completions",
	}
	idleRowB := model("model-b:Q4_K_M", "idle")
	idleRowB["pi_model"] = specB.PiModel
	fake.write("status.json", status(loadedRowA, idleRowB))

	refreshEntered := make(chan struct{})
	releaseRefresh := make(chan struct{})
	var pauseOnce bool
	lib := New(Options{
		Tool:             &fake.tool,
		Environment:      map[string]string{"LOCALMODELS_FAKE_TOOL": "1", "GORACE": "atexit_sleep_ms=0", "PYTHONHOME": "/elsewhere", "PATH": os.Getenv("PATH")},
		JobDirectory:     filepath.Join(t.TempDir(), "jobs"),
		ProgressInterval: time.Second,
		WithPiSettingsSync: func(fn func()) {
			if !pauseOnce {
				pauseOnce = true
				close(refreshEntered)
				<-releaseRefresh
			}
			fn()
		},
	})
	t.Cleanup(lib.Close)

	refreshDone := make(chan struct{})
	go func() {
		defer close(refreshDone)
		lib.Refresh(context.Background())
	}()

	<-refreshEntered
	// Simulate concurrent EnsureLoaded(A) carrying a pre-unload disk scan that still listed B.
	staleRecords := []diskModelRecord{
		{ID: "model-a:Q4_K_M", State: "loaded", PiModel: specA.PiModel, ServedModel: "model-a", BaseURL: specA.BaseURL, ContextTokens: 24576, PiSpec: &specA},
		{ID: "model-b:Q4_K_M", State: "loaded", PiModel: specB.PiModel, ServedModel: "model-b", BaseURL: specB.BaseURL, ContextTokens: 24576, PiSpec: &specB},
	}
	_, gen := lib.stopState()
	lib.ensureDiskPiProfileSynced(staleRecords, specA, gen)
	close(releaseRefresh)
	<-refreshDone

	providers := readManagedPiModels(piDir)
	if _, hasA := providers[specA.Provider]; !hasA {
		t.Fatalf("expected loaded model A in models.json, got %+v", providers)
	}
	if _, hasB := providers[specB.Provider]; hasB {
		t.Fatalf("unloaded model B survived Refresh because ensureDiskPiProfileSynced bumped specGen: %+v", providers)
	}
	for _, s := range lib.Specs() {
		if s.Provider == specB.Provider {
			t.Fatalf("stale disk record resurrected unloaded model B in Library.Specs(): %+v", lib.Specs())
		}
	}

	// 2. StopAll (stopGen++ and resetStateAfterStop) while Refresh is paused must fence Refresh from re-writing stopped models.
	stopFake := newFakeTool(t)
	stopStateDir := stopFake.tool.StateDirectory
	stopPiDir := ManagedPiDir(stopStateDir)
	stopFake.write("status.json", status(loadedRowA))

	stopRefreshEntered := make(chan struct{})
	releaseStopRefresh := make(chan struct{})
	var pausedStop bool
	stopLib := New(Options{
		Tool:             &stopFake.tool,
		Environment:      map[string]string{"LOCALMODELS_FAKE_TOOL": "1", "GORACE": "atexit_sleep_ms=0", "PYTHONHOME": "/elsewhere", "PATH": os.Getenv("PATH")},
		JobDirectory:     filepath.Join(t.TempDir(), "jobs2"),
		ProgressInterval: time.Second,
		WithPiSettingsSync: func(fn func()) {
			if !pausedStop {
				pausedStop = true
				close(stopRefreshEntered)
				<-releaseStopRefresh
			}
			fn()
		},
	})
	t.Cleanup(stopLib.Close)

	stopRefreshDone := make(chan struct{})
	go func() {
		defer close(stopRefreshDone)
		stopLib.Refresh(context.Background())
	}()

	<-stopRefreshEntered
	// Simulate StopAll completing (bumping stopGen, returning stoppingCount to 0, and clearing state).
	stopLib.mu.Lock()
	stopLib.stopGen++
	stopLib.stoppingCount = 0
	stopLib.mu.Unlock()
	stopLib.resetStateAfterStop(stopStateDir)
	close(releaseStopRefresh)
	<-stopRefreshDone

	afterStopProviders := readManagedPiModels(stopPiDir)
	if _, hasA := afterStopProviders[specA.Provider]; hasA {
		t.Fatalf("Refresh overwrote StopAll and restored stopped model A in models.json: %+v", afterStopProviders)
	}
	if gotSpecs := stopLib.Specs(); len(gotSpecs) != 0 {
		t.Fatalf("Refresh restored stopped specs after StopAll: %+v", gotSpecs)
	}
}

func TestBuildByokProviderEntryDisablesOffWhenSupportedEffortsExcludeNone(t *testing.T) {
	t.Parallel()
	entry := buildByokProviderEntry(ByokCredentials{
		ModelID:          "demo",
		SupportedEfforts: []string{"low", "high"},
		ThinkingControl:  piThinkingControlReasoningEffortNone,
	}, "http://localhost:8000/v1", "openai-completions")
	levels := entry.Models[0].ThinkingLevelMap
	if off, present := levels["off"]; !present || off != nil {
		t.Fatalf("expected explicit null for unsupported off, got %v", levels)
	}
}

func TestWriteByokPiProfileSupportedEfforts(t *testing.T) {
	t.Parallel()
	dir := t.TempDir()
	creds := ByokCredentials{
		Protocol: "openai-chat", BaseURL: "http://localhost:8000", Path: "/v1",
		Endpoint: "/chat/completions", ModelID: "demo", ContextWindow: 65536,
		ThinkingControl: piThinkingControlNone,
	}
	base, api := creds.BaseURL+creds.Path, "openai-completions"
	piDir, _, err := WriteByokPiProfile(dir, creds, base, api)
	if err != nil {
		t.Fatal(err)
	}
	creds.SupportedEfforts = []string{"none", "low", "high", "xhigh"}
	if managedPiMatchesByok(dir, creds, base, api) {
		t.Fatal("legacy thinking levels matched the newly discovered efforts")
	}
	if _, _, err := WriteByokPiProfile(dir, creds, base, api); err != nil {
		t.Fatal(err)
	}
	model := readRawPiModelJSON(t, piDir, byokPiProviderID)
	levels, _ := model["thinkingLevelMap"].(map[string]any)
	if model["reasoning"] != true || levels["off"] != "none" || levels["low"] != "low" ||
		levels["high"] != "high" || levels["xhigh"] != "xhigh" {
		t.Fatalf("unexpected reasoning projection %v", model)
	}
	for _, level := range []string{"minimal", "medium", "max"} {
		if value, present := levels[level]; !present || value != nil {
			t.Errorf("unsupported level %q must be explicitly null in %v", level, levels)
		}
	}
	if !managedPiMatchesByok(dir, creds, base, api) {
		t.Fatal("updated profile does not match discovered efforts")
	}
	creds.SupportedEfforts = []string{"off"}
	if _, _, err := WriteByokPiProfile(dir, creds, base, api); err != nil {
		t.Fatal(err)
	}
	model = readRawPiModelJSON(t, piDir, byokPiProviderID)
	levels, _ = model["thinkingLevelMap"].(map[string]any)
	if model["reasoning"] != true || levels["off"] != "none" {
		t.Fatalf("Pi cannot send explicit none with %v", model)
	}
	for _, level := range piThinkingLevels {
		if value, present := levels[level]; !present || value != nil {
			t.Fatalf("unexpected enabled level %q in %v", level, levels)
		}
	}
}

func TestWriteByokPiProfileThinkingControl(t *testing.T) {
	t.Parallel()
	t.Run("reasoning_effort_none sets thinkingLevelMap.off without extra compat", func(t *testing.T) {
		stateDir := t.TempDir()
		creds := ByokCredentials{
			Protocol:        "openai-chat",
			BaseURL:         "http://192.168.10.118:18100",
			Path:            "/v1",
			Endpoint:        "/chat/completions",
			APIKey:          "sk-local",
			ModelID:         "inkling-2-mini",
			ContextWindow:   65536,
			ThinkingControl: piThinkingControlReasoningEffortNone,
		}
		piDir, _, err := WriteByokPiProfile(stateDir, creds, "http://192.168.10.118:18100/v1", "openai-completions")
		if err != nil {
			t.Fatalf("WriteByokPiProfile: %v", err)
		}
		model := readRawPiModelJSON(t, piDir, byokPiProviderID)
		assertRawCompatSupportsDeveloperRole(t, model, true, false)
		levelMap, ok := model["thinkingLevelMap"].(map[string]any)
		if !ok {
			t.Fatalf("thinkingLevelMap = %#v, want object", model["thinkingLevelMap"])
		}
		if got, ok := levelMap["off"].(string); !ok || got != "none" {
			t.Fatalf("thinkingLevelMap.off = %#v, want \"none\"", levelMap["off"])
		}
		if got, ok := levelMap["high"].(string); !ok || got != "high" {
			t.Fatalf("thinkingLevelMap.high = %#v, want \"high\"", levelMap["high"])
		}
		if !managedPiMatchesByok(stateDir, creds, "http://192.168.10.118:18100/v1", "openai-completions") {
			t.Fatal("managedPiMatchesByok = false after WriteByokPiProfile, want true")
		}
		// Missing thinking_control on disk must not match once off="none" is expected.
		staleCreds := creds
		staleCreds.ThinkingControl = piThinkingControlNone
		if managedPiMatchesByok(stateDir, staleCreds, "http://192.168.10.118:18100/v1", "openai-completions") {
			t.Fatal("managedPiMatchesByok = true when ThinkingControl differs, want false")
		}
	})

	t.Run("qwen_chat_template sets compat.thinkingFormat and disables supportsReasoningEffort", func(t *testing.T) {
		stateDir := t.TempDir()
		creds := ByokCredentials{
			Protocol:         "openai-chat",
			BaseURL:          "http://192.168.10.118:18101",
			Path:             "/v1",
			Endpoint:         "/chat/completions",
			APIKey:           "sk-local",
			ModelID:          "qwen3-8b",
			ContextWindow:    65536,
			ThinkingControl:  piThinkingControlQwenChatTemplate,
			SupportedEfforts: []string{"none", "low", "high"},
		}
		piDir, _, err := WriteByokPiProfile(stateDir, creds, "http://192.168.10.118:18101/v1", "openai-completions")
		if err != nil {
			t.Fatalf("WriteByokPiProfile: %v", err)
		}
		model := readRawPiModelJSON(t, piDir, byokPiProviderID)
		compatMap, ok := model["compat"].(map[string]any)
		if !ok {
			t.Fatalf("compat = %#v, want object", model["compat"])
		}
		if got, _ := compatMap["supportsDeveloperRole"].(bool); got {
			t.Fatalf("compat.supportsDeveloperRole = %#v, want false", compatMap["supportsDeveloperRole"])
		}
		if got, ok := compatMap["supportsReasoningEffort"].(bool); !ok || got {
			t.Fatalf("compat.supportsReasoningEffort = %#v, want false", compatMap["supportsReasoningEffort"])
		}
		if got, _ := compatMap["thinkingFormat"].(string); got != "qwen-chat-template" {
			t.Fatalf("compat.thinkingFormat = %#v, want qwen-chat-template", compatMap["thinkingFormat"])
		}
		levelMap, _ := model["thinkingLevelMap"].(map[string]any)
		if _, hasOff := levelMap["off"]; hasOff {
			t.Fatalf("thinkingLevelMap.off = %#v, want omitted for qwen-chat-template", levelMap["off"])
		}
		if !managedPiMatchesByok(stateDir, creds, "http://192.168.10.118:18101/v1", "openai-completions") {
			t.Fatal("managedPiMatchesByok = false after WriteByokPiProfile, want true")
		}

		// Preserve an unmanaged user compat key while clearing managed qwen-chat-template keys
		// when ThinkingControl transitions from qwen_chat_template to none.
		modelsPath := filepath.Join(piDir, "models.json")
		rawDoc, err := os.ReadFile(modelsPath)
		if err != nil {
			t.Fatalf("read models.json: %v", err)
		}
		var doc map[string]any
		if err := json.Unmarshal(rawDoc, &doc); err != nil {
			t.Fatalf("unmarshal models.json: %v", err)
		}
		providersMap := doc["providers"].(map[string]any)
		byokProv := providersMap[byokPiProviderID].(map[string]any)
		byokModel := byokProv["models"].([]any)[0].(map[string]any)
		byokModel["compat"].(map[string]any)["maxTokensField"] = "max_tokens"
		updatedRaw, err := json.MarshalIndent(doc, "", "  ")
		if err != nil {
			t.Fatalf("marshal models.json: %v", err)
		}
		if err := os.WriteFile(modelsPath, updatedRaw, 0o600); err != nil {
			t.Fatalf("write models.json: %v", err)
		}

		noneCreds := creds
		noneCreds.ThinkingControl = piThinkingControlNone
		noneCreds.SupportedEfforts = nil
		if managedPiMatchesByok(stateDir, noneCreds, "http://192.168.10.118:18101/v1", "openai-completions") {
			t.Fatal("managedPiMatchesByok = true when ThinkingControl transitioned from qwen_chat_template to none")
		}
		if _, _, err := WriteByokPiProfile(stateDir, noneCreds, "http://192.168.10.118:18101/v1", "openai-completions"); err != nil {
			t.Fatalf("WriteByokPiProfile(none): %v", err)
		}
		model = readRawPiModelJSON(t, piDir, byokPiProviderID)
		compatMap, ok = model["compat"].(map[string]any)
		if !ok {
			t.Fatalf("compat after none = %#v, want object", model["compat"])
		}
		if got, _ := compatMap["supportsDeveloperRole"].(bool); got {
			t.Fatalf("compat.supportsDeveloperRole = %#v, want false", compatMap["supportsDeveloperRole"])
		}
		if _, hasEffort := compatMap["supportsReasoningEffort"]; hasEffort {
			t.Fatalf("compat.supportsReasoningEffort = %#v, want cleared after transition to none", compatMap["supportsReasoningEffort"])
		}
		if _, hasFormat := compatMap["thinkingFormat"]; hasFormat {
			t.Fatalf("compat.thinkingFormat = %#v, want cleared after transition to none", compatMap["thinkingFormat"])
		}
		if got, _ := compatMap["maxTokensField"].(string); got != "max_tokens" {
			t.Fatalf("unmanaged compat.maxTokensField = %#v, want preserved \"max_tokens\"", compatMap["maxTokensField"])
		}
		if !managedPiMatchesByok(stateDir, noneCreds, "http://192.168.10.118:18101/v1", "openai-completions") {
			t.Fatal("managedPiMatchesByok = false after WriteByokPiProfile(none), want true")
		}
	})
}

func TestSyncLocalPiProfileThinkingControlAndPreservation(t *testing.T) {
	t.Parallel()
	t.Run("local_without_none_keeps_off_disabled_and_preserves_qwen_template", func(t *testing.T) {
		stateDir := t.TempDir()
		spec := DirectPiModelSpec{
			Provider:        "localmodels-lib-inkling",
			Model:           "inkling-2-mini",
			PiModel:         "localmodels-lib-inkling/inkling-2-mini",
			Name:            "Inkling 2 Mini",
			API:             "openai-completions",
			BaseURL:         "http://127.0.0.1:18080/v1",
			ContextTokens:   65536,
			Efforts:         []string{"low", "medium", "high"},
			ThinkingControl: piThinkingControlReasoningEffortNone,
		}
		piDir, _, err := SyncLocalPiProfile(stateDir, []DirectPiModelSpec{spec}, "")
		if err != nil {
			t.Fatalf("SyncLocalPiProfile: %v", err)
		}
		model := readRawPiModelJSON(t, piDir, spec.Provider)
		levelMap, _ := model["thinkingLevelMap"].(map[string]any)
		if off, hasOff := levelMap["off"]; !hasOff || off != nil {
			t.Fatalf("thinkingLevelMap.off = %#v (present=%v), want null when local efforts omit none", off, hasOff)
		}
		if !managedPiMatchesLocalSpec(stateDir, spec) {
			t.Fatal("managedPiMatchesLocalSpec = false after SyncLocalPiProfile, want true")
		}

		// Qwen chat-template thinking control is preserved across unknown ("") resyncs
		// and cleared on explicit ThinkingControl="none", while off remains null.
		qwenSpec := spec
		qwenSpec.ThinkingControl = piThinkingControlQwenChatTemplate
		if _, _, err := SyncLocalPiProfile(stateDir, []DirectPiModelSpec{qwenSpec}, ""); err != nil {
			t.Fatalf("SyncLocalPiProfile(qwen): %v", err)
		}
		model = readRawPiModelJSON(t, piDir, spec.Provider)
		compatMap, _ := model["compat"].(map[string]any)
		if got, _ := compatMap["thinkingFormat"].(string); got != "qwen-chat-template" {
			t.Fatalf("compat.thinkingFormat = %#v, want qwen-chat-template", compatMap["thinkingFormat"])
		}
		levelMap, _ = model["thinkingLevelMap"].(map[string]any)
		if off, hasOff := levelMap["off"]; !hasOff || off != nil {
			t.Fatalf("thinkingLevelMap.off = %#v (present=%v), want null when local efforts omit none", off, hasOff)
		}

		unknownSpec := spec
		unknownSpec.ThinkingControl = ""
		if !managedPiMatchesLocalSpec(stateDir, unknownSpec) {
			t.Fatal("managedPiMatchesLocalSpec = false for unknown ThinkingControl matching existing qwen-chat-template, want true")
		}
		if _, _, err := SyncLocalPiProfile(stateDir, []DirectPiModelSpec{unknownSpec}, ""); err != nil {
			t.Fatalf("SyncLocalPiProfile(unknown): %v", err)
		}
		model = readRawPiModelJSON(t, piDir, spec.Provider)
		compatMap, _ = model["compat"].(map[string]any)
		if got, _ := compatMap["thinkingFormat"].(string); got != "qwen-chat-template" {
			t.Fatalf("compat.thinkingFormat lost on empty ThinkingControl resync: %#v", compatMap["thinkingFormat"])
		}

		noneSpec := spec
		noneSpec.ThinkingControl = piThinkingControlNone
		if managedPiMatchesLocalSpec(stateDir, noneSpec) {
			t.Fatal("managedPiMatchesLocalSpec = true when explicit ThinkingControl=none differs from qwen-chat-template, want false")
		}
		if _, _, err := SyncLocalPiProfile(stateDir, []DirectPiModelSpec{noneSpec}, ""); err != nil {
			t.Fatalf("SyncLocalPiProfile(none): %v", err)
		}
		model = readRawPiModelJSON(t, piDir, spec.Provider)
		compatMap, _ = model["compat"].(map[string]any)
		if _, hasFormat := compatMap["thinkingFormat"]; hasFormat {
			t.Fatalf("compat.thinkingFormat = %#v, want cleared after explicit ThinkingControl=none", compatMap["thinkingFormat"])
		}
		levelMap, _ = model["thinkingLevelMap"].(map[string]any)
		if off, hasOff := levelMap["off"]; !hasOff || off != nil {
			t.Fatalf("thinkingLevelMap.off = %#v (present=%v), want null after explicit ThinkingControl=none", off, hasOff)
		}
	})

	t.Run("local_with_explicit_none_honors_thinking_control", func(t *testing.T) {
		stateDir := t.TempDir()
		spec := DirectPiModelSpec{
			Provider:        "localmodels-lib-legacy",
			Model:           "legacy-none",
			PiModel:         "localmodels-lib-legacy/legacy-none",
			Name:            "Legacy None",
			API:             "openai-completions",
			BaseURL:         "http://127.0.0.1:18081/v1",
			ContextTokens:   65536,
			Efforts:         []string{"none", "low", "medium", "high"},
			ThinkingControl: piThinkingControlReasoningEffortNone,
		}
		piDir, _, err := SyncLocalPiProfile(stateDir, []DirectPiModelSpec{spec}, "")
		if err != nil {
			t.Fatalf("SyncLocalPiProfile: %v", err)
		}
		model := readRawPiModelJSON(t, piDir, spec.Provider)
		levelMap, _ := model["thinkingLevelMap"].(map[string]any)
		if got, _ := levelMap["off"].(string); got != "none" {
			t.Fatalf("thinkingLevelMap.off = %#v, want \"none\"", levelMap["off"])
		}

		qwenSpec := spec
		qwenSpec.ThinkingControl = piThinkingControlQwenChatTemplate
		if _, _, err := SyncLocalPiProfile(stateDir, []DirectPiModelSpec{qwenSpec}, ""); err != nil {
			t.Fatalf("SyncLocalPiProfile(qwen): %v", err)
		}
		model = readRawPiModelJSON(t, piDir, spec.Provider)
		levelMap, _ = model["thinkingLevelMap"].(map[string]any)
		if _, hasOff := levelMap["off"]; hasOff {
			t.Fatalf("thinkingLevelMap.off = %#v, want omitted for qwen-chat-template", levelMap["off"])
		}

		unknownSpec := spec
		unknownSpec.ThinkingControl = ""
		if !managedPiMatchesLocalSpec(stateDir, unknownSpec) {
			t.Fatal("managedPiMatchesLocalSpec = false for unknown ThinkingControl matching existing qwen-chat-template, want true")
		}
		if _, _, err := SyncLocalPiProfile(stateDir, []DirectPiModelSpec{unknownSpec}, ""); err != nil {
			t.Fatalf("SyncLocalPiProfile(unknown): %v", err)
		}
		model = readRawPiModelJSON(t, piDir, spec.Provider)
		levelMap, _ = model["thinkingLevelMap"].(map[string]any)
		if _, hasOff := levelMap["off"]; hasOff {
			t.Fatalf("thinkingLevelMap.off appeared after unknown resync: %#v", levelMap["off"])
		}

		noneSpec := spec
		noneSpec.ThinkingControl = piThinkingControlNone
		if _, _, err := SyncLocalPiProfile(stateDir, []DirectPiModelSpec{noneSpec}, ""); err != nil {
			t.Fatalf("SyncLocalPiProfile(none): %v", err)
		}
		model = readRawPiModelJSON(t, piDir, spec.Provider)
		levelMap, _ = model["thinkingLevelMap"].(map[string]any)
		if got, _ := levelMap["off"].(string); got != "none" {
			t.Fatalf("thinkingLevelMap.off = %#v, want \"none\" when efforts explicitly declares none", levelMap["off"])
		}
	})
}

func TestPiModelsSchemaRepairHealsLegacyZeroMaxTokensAndPreservesCustomFields(t *testing.T) {
	// Reads deltas on package-global managedPiModelsCache.loads, so keep sequential.
	stateDir := t.TempDir()
	piDir := ManagedPiDir(stateDir)
	modelsPath := filepath.Join(piDir, "models.json")
	if err := os.MkdirAll(piDir, 0o700); err != nil {
		t.Fatal(err)
	}

	spec := DirectPiModelSpec{
		Provider:      "localmodels-lib-spark-x2-6-4b-q4km-q4-k-m",
		Model:         "Spark-X2.6-4B-Q4_K_M",
		PiModel:       "localmodels-lib-spark-x2-6-4b-q4km-q4-k-m/Spark-X2.6-4B-Q4_K_M",
		Name:          "Spark-X2.6 4B (Q4_K_M)",
		API:           "openai-completions",
		BaseURL:       "http://127.0.0.1:18100/v1",
		ContextTokens: 65536,
		Efforts:       []string{"low", "high"},
		DefaultEffort: "low",
	}

	// Seed models.json with a valid local model alongside a legacy third-party
	// provider containing Pi 1.5.2 schema-invalid fields (maxTokens: 0,
	// contextWindow: 0, name: "", input: null, empty model id, invalid override)
	// and exact 64-bit integer tags.
	poisoned := `{
  "providers": {
    "localmodels-lib-spark-x2-6-4b-q4km-q4-k-m": {
      "baseUrl": "http://127.0.0.1:18100/v1",
      "api": "openai-completions",
      "apiKey": "localmodels-direct",
      "models": [{
        "id": "Spark-X2.6-4B-Q4_K_M",
        "name": "Spark-X2.6 4B (Q4_K_M)",
        "reasoning": true,
        "thinkingLevelMap": {"off": null, "minimal": null, "low": "low", "medium": null, "high": "high", "xhigh": null, "max": null},
        "input": ["text"],
        "contextWindow": 65536,
        "maxTokens": 16384,
        "cost": {"input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0},
        "compat": {"supportsDeveloperRole": false, "supportsUsageInStreaming": true}
      }]
    },
    "magpie": {
      "baseUrl": "http://127.0.0.1:3425/v1",
      "api": "openai-completions",
      "apiKey": "magpie-key",
      "modelOverrides": {
        "auto/claude-opus-5-5": {
          "name": "",
          "maxTokens": 0,
          "contextWindow": 0,
          "input": null
        }
      },
      "models": [
        {
          "id": "auto/deepseek-v4.1-flash",
          "name": "DeepSeek",
          "contextWindow": 1048576,
          "maxTokens": 384000
        },
        {
          "id": "auto/claude-opus-5-5",
          "name": "Claude Opus 5.5",
          "contextWindow": 300000,
          "maxTokens": 0,
          "exactTag": 9007199254740993
        },
        {
          "id": "broken-optional-fields",
          "name": "",
          "api": "",
          "baseUrl": "",
          "input": null,
          "contextWindow": 0,
          "maxTokens": -1
        },
        {
          "id": "",
          "name": "missing-id"
        }
      ]
    },
    "ollama-user": {
      "baseUrl": "http://127.0.0.1:11434/v1",
      "api": "openai-completions",
      "apiKey": "ollama",
      "exactProviderTag": 9007199254740993,
      "models": [{"id": "llama3.2"}]
    }
  }
}`
	if err := os.WriteFile(modelsPath, []byte(poisoned), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := writeManagedPiSettings(piDir, piSettingsFile{
		DefaultProvider:      spec.Provider,
		DefaultModel:         spec.Model,
		DefaultThinkingLevel: "low",
		ModelThinkingLevels:  map[string]string{spec.PiModel: "low"},
	}); err != nil {
		t.Fatal(err)
	}

	if managedPiMatchesLocalSpec(stateDir, spec) {
		t.Fatal("managedPiMatchesLocalSpec = true on models.json with schema-invalid maxTokens=0, want false")
	}

	repaired, err := RepairManagedPiModels(stateDir)
	if err != nil {
		t.Fatalf("RepairManagedPiModels: %v", err)
	}
	if !repaired {
		t.Fatal("RepairManagedPiModels = false on poisoned models.json, want true")
	}
	// Second call must be a cached no-op.
	loadsBefore := managedPiModelsCache.loads.Load()
	repairedAgain, err := RepairManagedPiModels(stateDir)
	if err != nil {
		t.Fatalf("RepairManagedPiModels (second): %v", err)
	}
	if repairedAgain {
		t.Fatal("RepairManagedPiModels (second) = true on clean models.json, want false")
	}
	if !managedPiMatchesLocalSpec(stateDir, spec) {
		t.Fatal("managedPiMatchesLocalSpec = false after RepairManagedPiModels, want true")
	}
	if got := managedPiModelsCache.loads.Load() - loadsBefore; got > 1 {
		t.Fatalf("expected at most 1 cache load after repair, got %d", got)
	}
	// Repeat check must stay completely cached.
	loadsAfterWarm := managedPiModelsCache.loads.Load()
	if !managedPiMatchesLocalSpec(stateDir, spec) {
		t.Fatal("managedPiMatchesLocalSpec (cached) = false, want true")
	}
	if got := managedPiModelsCache.loads.Load() - loadsAfterWarm; got != 0 {
		t.Fatalf("expected 0 cache loads on warm managedPiMatchesLocalSpec, got %d", got)
	}

	rawAfter, err := os.ReadFile(modelsPath)
	if err != nil {
		t.Fatal(err)
	}
	afterText := string(rawAfter)
	if strings.Contains(afterText, "9007199254740992") {
		t.Fatalf("64-bit integer lost precision during repair:\n%s", afterText)
	}
	if got := strings.Count(afterText, "9007199254740993"); got != 2 {
		t.Fatalf("expected both 64-bit integer tags preserved, got %d:\n%s", got, afterText)
	}
	var parsed struct {
		Providers map[string]map[string]any `json:"providers"`
	}
	if err := json.Unmarshal(rawAfter, &parsed); err != nil {
		t.Fatalf("repaired models.json invalid JSON: %v", err)
	}
	magpie := parsed.Providers["magpie"]
	magpieModels, _ := magpie["models"].([]any)
	if len(magpieModels) != 3 {
		t.Fatalf("magpie models count = %d, want 3 (empty-id model dropped): %#v", len(magpieModels), magpieModels)
	}
	m0 := magpieModels[0].(map[string]any)
	if m0["maxTokens"] != float64(384000) {
		t.Fatalf("magpie[0].maxTokens = %#v, want 384000", m0["maxTokens"])
	}
	m1 := magpieModels[1].(map[string]any)
	if _, hasMax := m1["maxTokens"]; hasMax {
		t.Fatalf("magpie[1] still has maxTokens=%#v, want omitted", m1["maxTokens"])
	}
	if m1["contextWindow"] != float64(300000) {
		t.Fatalf("magpie[1].contextWindow = %#v, want 300000", m1["contextWindow"])
	}
	m2 := magpieModels[2].(map[string]any)
	for _, stripped := range []string{"name", "api", "baseUrl", "input", "contextWindow", "maxTokens"} {
		if _, exists := m2[stripped]; exists {
			t.Fatalf("magpie[2] still has invalid %q=%#v, want omitted", stripped, m2[stripped])
		}
	}
	overrides := magpie["modelOverrides"].(map[string]any)
	ov := overrides["auto/claude-opus-5-5"].(map[string]any)
	for _, stripped := range []string{"name", "maxTokens", "contextWindow", "input"} {
		if _, exists := ov[stripped]; exists {
			t.Fatalf("modelOverrides still has invalid %q=%#v, want omitted", stripped, ov[stripped])
		}
	}

	// Verify ModelSource.ReconcileOnStartup repairs poisoned models.json in local mode without BYOK.
	startupStateDir := t.TempDir()
	startupPiDir := ManagedPiDir(startupStateDir)
	if err := os.MkdirAll(startupPiDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := WriteModelSourceState(startupStateDir, storedModelSourceFile{
		Schema:       modelSourceSchema,
		Mode:         "local",
		Runtime:      "pi",
		RuntimeModel: spec.PiModel,
		Environment:  map[string]string{"PI_CODING_AGENT_DIR": startupPiDir},
	}); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(startupPiDir, "models.json"), []byte(poisoned), 0o600); err != nil {
		t.Fatal(err)
	}
	ms := NewModelSource(ModelSourceOptions{StateDirectory: startupStateDir})
	ms.ReconcileOnStartup(t.Context())
	startupRaw, err := os.ReadFile(filepath.Join(startupPiDir, "models.json"))
	if err != nil {
		t.Fatal(err)
	}
	if piModelsRawNeedsSchemaRepair(startupRaw) {
		t.Fatalf("ReconcileOnStartup left poisoned models.json unrepaired:\n%s", startupRaw)
	}

	// Verify RemoveExternalGatewayPiProvider preserves exact 64-bit ints and heals invalid fields.
	gwStateDir := t.TempDir()
	gwPiDir := ManagedPiDir(gwStateDir)
	if err := os.MkdirAll(gwPiDir, 0o700); err != nil {
		t.Fatal(err)
	}
	gwSeed := `{
  "providers": {
    "extgw-magpie": {
      "baseUrl": "http://127.0.0.1:49999/v1",
      "api": "openai-completions",
      "apiKey": "extgw-key",
      "models": [{"id": "m1", "contextWindow": 128000, "maxTokens": 8192}]
    },
    "magpie": {
      "baseUrl": "http://127.0.0.1:3425/v1",
      "api": "openai-completions",
      "apiKey": "magpie-key",
      "models": [{"id": "auto/claude-opus-5-5", "contextWindow": 300000, "maxTokens": 0, "exactTag": 9007199254740993}]
    }
  }
}`
	if err := os.WriteFile(filepath.Join(gwPiDir, "models.json"), []byte(gwSeed), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := RemoveExternalGatewayPiProvider(gwStateDir, nil); err != nil {
		t.Fatalf("RemoveExternalGatewayPiProvider: %v", err)
	}
	gwAfter, err := os.ReadFile(filepath.Join(gwPiDir, "models.json"))
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(gwAfter), `"extgw-magpie"`) {
		t.Fatalf("RemoveExternalGatewayPiProvider did not remove extgw-magpie:\n%s", gwAfter)
	}
	if !strings.Contains(string(gwAfter), "9007199254740993") || piModelsRawNeedsSchemaRepair(gwAfter) {
		t.Fatalf("RemoveExternalGatewayPiProvider did not preserve 64-bit tag or repair maxTokens=0:\n%s", gwAfter)
	}

	// Verify piModelEntry struct marshaling never emits zero maxTokens/contextWindow or null input.
	entryBytes, err := json.Marshal(piModelEntry{ID: "minimal-model"})
	if err != nil {
		t.Fatal(err)
	}
	entryJSON := string(entryBytes)
	for _, forbidden := range []string{`"maxTokens":0`, `"contextWindow":0`, `"input":null`, `"name":""`} {
		if strings.Contains(entryJSON, forbidden) {
			t.Fatalf("piModelEntry marshaled invalid field %s: %s", forbidden, entryJSON)
		}
	}
}
