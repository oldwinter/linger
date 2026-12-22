package localmodels

import (
	"context"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync/atomic"
	"testing"

	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

func TestSanitizeByokDisplayName(t *testing.T) {
	if got := SanitizeByokDisplayName("  My DeepSeek V3 \n\t "); got != "My DeepSeek V3" {
		t.Fatalf("SanitizeByokDisplayName = %q, want %q", got, "My DeepSeek V3")
	}
	if got := SanitizeByokDisplayName("   \r\n "); got != "" {
		t.Fatalf("whitespace-only display name = %q, want empty", got)
	}
	longUnicode := strings.Repeat("\u6a21", 80)
	got := SanitizeByokDisplayName(longUnicode)
	if len([]rune(got)) != MaxByokDisplayNameRunes {
		t.Fatalf("capped rune len = %d, want %d", len([]rune(got)), MaxByokDisplayNameRunes)
	}
}

func TestSaveLoadAndAttachByokAliasIsolationAndCompat(t *testing.T) {
	stateDir := t.TempDir()
	creds := ByokCredentials{
		Protocol: "openai-chat",
		BaseURL:  "https://relay.example.com",
		Path:     "/v1",
		Endpoint: "/chat/completions",
		APIKey:   "sk-secret-key-do-not-expose",
		ModelID:  "deepseek-ai/DeepSeek-V3-0324",
	}

	// Backward compat: when byok-alias.json is absent, returns empty & falls back to ModelID.
	if got := LoadByokAlias(stateDir, &creds); got != "" {
		t.Fatalf("absent alias = %q, want empty", got)
	}
	if got := ByokDisplayLabel(stateDir, &creds); got != creds.ModelID {
		t.Fatalf("fallback label = %q, want %q", got, creds.ModelID)
	}

	// Save alias with surrounding whitespace & verify 0600 permissions + no secret stored.
	if err := SaveByokAlias(stateDir, creds, "  Team Primary DeepSeek V3  "); err != nil {
		t.Fatalf("SaveByokAlias: %v", err)
	}
	aliasPath := filepath.Join(stateDir, byokAliasFileName)
	raw, err := os.ReadFile(aliasPath)
	if err != nil {
		t.Fatalf("read alias file: %v", err)
	}
	if strings.Contains(string(raw), creds.APIKey) {
		t.Fatalf("alias file leaked API key: %s", string(raw))
	}
	if runtime.GOOS != "windows" {
		info, _ := os.Stat(aliasPath)
		if perm := info.Mode().Perm(); perm != 0o600 {
			t.Fatalf("alias file perm = %04o, want 0600", perm)
		}
	}

	// Matching credentials resolve the alias, while real ModelID remains untouched.
	summary := AttachByokDisplayName(stateDir, &creds, ByokSummaryFrom(&creds))
	if summary.DisplayName != "Team Primary DeepSeek V3" {
		t.Fatalf("summary.DisplayName = %q, want %q", summary.DisplayName, "Team Primary DeepSeek V3")
	}
	if summary.ModelID != creds.ModelID {
		t.Fatalf("summary.ModelID mutated to %q, must remain real model id %q", summary.ModelID, creds.ModelID)
	}

	// Changing ModelID or BaseURL must NOT inherit stale alias.
	differentModel := creds
	differentModel.ModelID = "openai/gpt-4.1"
	if got := LoadByokAlias(stateDir, &differentModel); got != "" {
		t.Fatalf("stale alias bled onto different model: %q", got)
	}

	// Clearing with empty/whitespace removes alias file cleanly.
	if err := SaveByokAlias(stateDir, creds, "   "); err != nil {
		t.Fatalf("clear alias: %v", err)
	}
	if got := LoadByokAlias(stateDir, &creds); got != "" {
		t.Fatalf("cleared alias = %q, want empty", got)
	}
}

func strPtr(s string) *string { return &s }

func TestApplyByokAliasOnlySkipsUpstreamProbeAndPreservesManualConcurrency(t *testing.T) {
	var upstreamHits atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		upstreamHits.Add(1)
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"id":"chatcmpl-1","object":"chat.completion","choices":[{"index":0,"message":{"role":"assistant","content":"ok"},"finish_reason":"stop"}]}`))
	}))
	defer srv.Close()

	stateDir := t.TempDir()
	ms := NewModelSource(ModelSourceOptions{
		StateDirectory: stateDir,
		HTTPClient:     srv.Client(),
		OneShot:        true,
	})
	defer ms.Close()

	manualConc := uint64(4)
	reuseKey := true
	initialInput := &wire.ByokConfigInput{
		Protocol:    "openai-chat",
		BaseURL:     srv.URL,
		Path:        "/v1",
		Endpoint:    "/chat/completions",
		APIKey:      "sk-test-key",
		ModelID:     "vendor/very-long-model-id",
		DisplayName: strPtr("Initial Alias"),
		Concurrency: &manualConc,
	}

	// First save probes upstream and stores manual concurrency=4 and initial alias.
	status1, err := ms.Apply(context.Background(), ModelSourceApply{
		Mode:    "byok",
		Runtime: "pi",
		Byok:    initialInput,
	})
	if err != nil {
		t.Fatalf("initial Apply: %v", err)
	}
	if status1.Byok.DisplayName != "Initial Alias" {
		t.Fatalf("initial status.Byok = %+v", status1.Byok)
	}
	if status1.Byok.Concurrency == nil || *status1.Byok.Concurrency != 4 {
		t.Fatalf("initial concurrency = %v, want 4", status1.Byok.Concurrency)
	}
	hitsAfterInitial := upstreamHits.Load()
	if hitsAfterInitial == 0 {
		t.Fatal("expected initial BYOK save to probe upstream")
	}

	// Alias-only edit (same endpoint/model/saved key, concurrency omitted) MUST NOT
	// hit upstream again AND MUST preserve manual concurrency=4!
	status2, err := ms.Apply(context.Background(), ModelSourceApply{
		Mode:    "byok",
		Runtime: "pi",
		Byok: &wire.ByokConfigInput{
			Protocol:      "openai-chat",
			BaseURL:       srv.URL,
			Path:          "/v1",
			Endpoint:      "/chat/completions",
			ReuseSavedKey: &reuseKey,
			ModelID:       "vendor/very-long-model-id",
			DisplayName:   strPtr("Renamed Alias"),
		},
	})
	if err != nil {
		t.Fatalf("alias-only Apply: %v", err)
	}
	if upstreamHits.Load() != hitsAfterInitial {
		t.Fatalf("alias-only edit probed upstream! hits=%d, want %d", upstreamHits.Load(), hitsAfterInitial)
	}
	if status2.Byok.DisplayName != "Renamed Alias" {
		t.Fatalf("renamed status.Byok = %+v, want DisplayName=Renamed Alias", status2.Byok)
	}
	if status2.Byok.ModelID != "vendor/very-long-model-id" {
		t.Fatalf("ModelID mutated to %q", status2.Byok.ModelID)
	}
	if status2.Byok.Concurrency == nil || *status2.Byok.Concurrency != 4 {
		t.Fatalf("manual concurrency was reset! got %v, want 4", status2.Byok.Concurrency)
	}
	loaded, err := LoadByokCredentials(stateDir)
	if err != nil || loaded == nil || loaded.Concurrency != 4 {
		t.Fatalf("persisted byok.json concurrency = %+v (err=%v), want 4", loaded, err)
	}

	// Idempotent SET: retrying the exact same alias MUST still use the fast path
	// with 0 upstream probes and preserve manual concurrency=4.
	hitsBeforeIdempotentSet := upstreamHits.Load()
	status2b, err := ms.Apply(context.Background(), ModelSourceApply{
		Mode:    "byok",
		Runtime: "pi",
		Byok: &wire.ByokConfigInput{
			Protocol:      "openai-chat",
			BaseURL:       srv.URL,
			Path:          "/v1",
			Endpoint:      "/chat/completions",
			ReuseSavedKey: &reuseKey,
			ModelID:       "vendor/very-long-model-id",
			DisplayName:   strPtr("Renamed Alias"),
		},
	})
	if err != nil {
		t.Fatalf("idempotent same-alias Apply: %v", err)
	}
	if upstreamHits.Load() != hitsBeforeIdempotentSet {
		t.Fatalf("idempotent same-alias Apply triggered %d upstream probes, want 0", upstreamHits.Load()-hitsBeforeIdempotentSet)
	}
	if status2b.Byok.DisplayName != "Renamed Alias" {
		t.Fatalf("idempotent same-alias DisplayName = %q, want %q", status2b.Byok.DisplayName, "Renamed Alias")
	}
	if status2b.Byok.Concurrency == nil || *status2b.Byok.Concurrency != 4 {
		t.Fatalf("idempotent same-alias Apply reset manual concurrency! got %v, want 4", status2b.Byok.Concurrency)
	}

	// Tri-state KEEP: CLI/non-alias apply omitting DisplayName (nil) MUST preserve
	// existing alias "Renamed Alias" even when updating context_window!
	newCtx := uint64(65536)
	status3, err := ms.Apply(context.Background(), ModelSourceApply{
		Mode:    "byok",
		Runtime: "pi",
		Byok: &wire.ByokConfigInput{
			Protocol:      "openai-chat",
			BaseURL:       srv.URL,
			Path:          "/v1",
			Endpoint:      "/chat/completions",
			ReuseSavedKey: &reuseKey,
			ModelID:       "vendor/very-long-model-id",
			DisplayName:   nil,
			ContextWindow: &newCtx,
			Concurrency:   &manualConc,
		},
	})
	if err != nil {
		t.Fatalf("CLI omitted-alias Apply: %v", err)
	}
	if status3.Byok.DisplayName != "Renamed Alias" {
		t.Fatalf("omitted DisplayName cleared existing alias! got %q, want %q", status3.Byok.DisplayName, "Renamed Alias")
	}

	// Tri-state CLEAR: explicit empty string "" MUST clear the alias via the fast
	// path with 0 upstream probes and preserve manual concurrency=4!
	hitsBeforeClear := upstreamHits.Load()
	status4, err := ms.Apply(context.Background(), ModelSourceApply{
		Mode:    "byok",
		Runtime: "pi",
		Byok: &wire.ByokConfigInput{
			Protocol:      "openai-chat",
			BaseURL:       srv.URL,
			Path:          "/v1",
			Endpoint:      "/chat/completions",
			ReuseSavedKey: &reuseKey,
			ModelID:       "vendor/very-long-model-id",
			DisplayName:   strPtr(""),
		},
	})
	if err != nil {
		t.Fatalf("explicit clear Apply: %v", err)
	}
	if upstreamHits.Load() != hitsBeforeClear {
		t.Fatalf("explicit clear triggered %d upstream probes, want 0", upstreamHits.Load()-hitsBeforeClear)
	}
	if status4.Byok.DisplayName != "" {
		t.Fatalf("explicit clear left DisplayName = %q, want empty", status4.Byok.DisplayName)
	}
	if status4.Byok.Concurrency == nil || *status4.Byok.Concurrency != 4 {
		t.Fatalf("explicit clear reset manual concurrency! got %v, want 4", status4.Byok.Concurrency)
	}

	// Idempotent CLEAR: explicit "" when alias is ALREADY empty MUST also stay on
	// the zero-probe fast path and preserve manual concurrency=4!
	hitsBeforeIdempotentClear := upstreamHits.Load()
	status5, err := ms.Apply(context.Background(), ModelSourceApply{
		Mode:    "byok",
		Runtime: "pi",
		Byok: &wire.ByokConfigInput{
			Protocol:      "openai-chat",
			BaseURL:       srv.URL,
			Path:          "/v1",
			Endpoint:      "/chat/completions",
			ReuseSavedKey: &reuseKey,
			ModelID:       "vendor/very-long-model-id",
			DisplayName:   strPtr(""),
		},
	})
	if err != nil {
		t.Fatalf("idempotent empty clear Apply: %v", err)
	}
	if upstreamHits.Load() != hitsBeforeIdempotentClear {
		t.Fatalf("idempotent empty clear triggered %d upstream probes, want 0", upstreamHits.Load()-hitsBeforeIdempotentClear)
	}
	if status5.Byok.DisplayName != "" {
		t.Fatalf("idempotent empty clear DisplayName = %q, want empty", status5.Byok.DisplayName)
	}
	if status5.Byok.Concurrency == nil || *status5.Byok.Concurrency != 4 {
		t.Fatalf("idempotent empty clear reset manual concurrency! got %v, want 4", status5.Byok.Concurrency)
	}
}

func TestApplyByokAliasOnlyPreservesEmptyAndCustomEndpointsWithZeroProbes(t *testing.T) {
	for _, tc := range []struct {
		name           string
		initialPath    string
		initialEndpt   string
		renamePath     string
		renameEndpoint string
	}{
		{
			name:           "empty endpoint with full suffix path preserved verbatim",
			initialPath:    "/v1/chat/completions",
			initialEndpt:   "",
			renamePath:     "/v1/chat/completions",
			renameEndpoint: "",
		},
		{
			name:           "empty endpoint even when client splits RequestURL equivalently",
			initialPath:    "/v1/chat/completions",
			initialEndpt:   "",
			renamePath:     "/v1",
			renameEndpoint: "/chat/completions",
		},
		{
			name:           "custom non-standard endpoint preserved verbatim",
			initialPath:    "/api",
			initialEndpt:   "/custom-chat",
			renamePath:     "/api",
			renameEndpoint: "/custom-chat",
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var upstreamHits atomic.Int32
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				upstreamHits.Add(1)
				w.Header().Set("Content-Type", "application/json")
				_, _ = w.Write([]byte(`{"id":"chatcmpl-1","object":"chat.completion","choices":[{"index":0,"message":{"role":"assistant","content":"ok"},"finish_reason":"stop"}]}`))
			}))
			defer srv.Close()

			stateDir := t.TempDir()
			ms := NewModelSource(ModelSourceOptions{
				StateDirectory: stateDir,
				HTTPClient:     srv.Client(),
				OneShot:        true,
			})
			defer ms.Close()

			manualConc := uint64(4)
			reuseKey := true
			_, err := ms.Apply(context.Background(), ModelSourceApply{
				Mode:    "byok",
				Runtime: "pi",
				Byok: &wire.ByokConfigInput{
					Protocol:    "openai-chat",
					BaseURL:     srv.URL,
					Path:        tc.initialPath,
					Endpoint:    tc.initialEndpt,
					APIKey:      "sk-test-key",
					ModelID:     "vendor/custom-model",
					DisplayName: strPtr("Before Rename"),
					Concurrency: &manualConc,
				},
			})
			if err != nil {
				t.Fatalf("initial Apply: %v", err)
			}
			hitsAfterInitial := upstreamHits.Load()
			if hitsAfterInitial == 0 {
				t.Fatal("expected initial probe")
			}

			renamed, err := ms.Apply(context.Background(), ModelSourceApply{
				Mode:    "byok",
				Runtime: "pi",
				Byok: &wire.ByokConfigInput{
					Protocol:      "openai-chat",
					BaseURL:       srv.URL,
					Path:          tc.renamePath,
					Endpoint:      tc.renameEndpoint,
					ReuseSavedKey: &reuseKey,
					ModelID:       "vendor/custom-model",
					DisplayName:   strPtr("After Rename"),
				},
			})
			if err != nil {
				t.Fatalf("rename Apply: %v", err)
			}
			if upstreamHits.Load() != hitsAfterInitial {
				t.Fatalf("rename triggered %d extra upstream probes, want 0", upstreamHits.Load()-hitsAfterInitial)
			}
			if renamed.Byok.DisplayName != "After Rename" {
				t.Fatalf("DisplayName = %q, want After Rename", renamed.Byok.DisplayName)
			}
			if renamed.Byok.Concurrency == nil || *renamed.Byok.Concurrency != 4 {
				t.Fatalf("Concurrency = %v, want 4", renamed.Byok.Concurrency)
			}
			loaded, err := LoadByokCredentials(stateDir)
			if err != nil || loaded == nil {
				t.Fatalf("LoadByokCredentials: %v", err)
			}
			if loaded.Path != tc.initialPath || loaded.Endpoint != tc.initialEndpt || loaded.Concurrency != 4 {
				t.Fatalf("persisted creds mutated: path=%q endpoint=%q conc=%d", loaded.Path, loaded.Endpoint, loaded.Concurrency)
			}
		})
	}
}
