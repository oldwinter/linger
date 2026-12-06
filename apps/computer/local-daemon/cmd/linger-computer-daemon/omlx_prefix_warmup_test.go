package main

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	lingercontext "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/context"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"
)

func TestOMLXPrefixWarmupRunner24GBWarmsMetaOnlyWithMinimalPrefix(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/conn/static-prefixes/v1" {
			http.NotFound(w, r)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"version":                    1,
			"marker":                     lingercontext.StaticPrefixEndMarker,
			"minimal_max_context_tokens": 64 * 1024,
			"compact_max_context_tokens": 128 * 1024,
			"prefixes": map[string]any{
				"meta": map[string]any{
					"full":    "META-FULL",
					"compact": "META-COMPACT",
					"minimal": "META-MINIMAL",
				},
				"alter_ego": map[string]any{
					"full":    "ALTER-FULL",
					"compact": "ALTER-COMPACT",
					"minimal": "ALTER-MINIMAL",
				},
			},
		})
	}))
	defer server.Close()

	type call struct {
		file          string
		content       string
		contextWindow int
		localEngine   string
		taskID        string
	}
	runWithMemory := func(t *testing.T, poolBytes uint64, contextTokens uint64) []call {
		t.Helper()
		var calls []call
		runner := &omlxPrefixWarmupRunner{
			ContentURL: func() string { return server.URL + "/conn" },
			PiInstallation: func() (lingercontext.ProviderInstallation, bool) {
				return lingercontext.ProviderInstallation{ExecutablePath: "/usr/local/bin/pi"}, true
			},
			ManagedMCPExtension:  "/opt/tools/pi-mcp.mjs",
			ToolGuide:            "ToolGuide",
			TeamHubCLI:           true,
			HTTPClient:           server.Client(),
			HostTotalMemoryBytes: poolBytes,
			RunWarmup: func(_ context.Context, profile native.Profile, _ string, instructionsFile, _ string, _ json.RawMessage, opts ...native.PiOMLXWarmupOptions) error {
				raw, err := os.ReadFile(instructionsFile)
				if err != nil {
					return err
				}
				cw := 0
				if len(opts) > 0 {
					cw = opts[0].ContextWindow
				}
				calls = append(calls, call{
					file:          filepath.Base(instructionsFile),
					content:       string(raw),
					contextWindow: cw,
					localEngine:   profile.LocalEngine,
					taskID:        profile.TaskID,
				})
				return nil
			},
		}
		done, err := runner.Warmup(t.Context(), localmodels.PrefixWarmupTarget{
			ModelID:        "qwen3.5-9b",
			PiModel:        "localmodels-lib-omlx-qwen/Qwen3.5-9B-oQ4e",
			Engine:         localmodels.EngineOMLX,
			WarmupMode:     localmodels.PrefixWarmupModeOMLXPrefill,
			Pool:           "unified",
			PoolTotalBytes: poolBytes,
			ContextTokens:  contextTokens,
		})
		if err != nil || !done {
			t.Fatalf("Warmup = (%v, %v), want (true, nil)", done, err)
		}
		return calls
	}

	// 24 GiB unified memory with 64K window warms ONLY linger-meta using minimal prefix.
	calls24 := runWithMemory(t, 24<<30, 64*1024)
	if len(calls24) != 1 {
		t.Fatalf("24GB warmup calls = %d, want 1 (linger-meta only)", len(calls24))
	}
	if calls24[0].file != "linger-meta.md" || !strings.HasPrefix(calls24[0].content, "META-MINIMAL") || calls24[0].contextWindow != 64*1024 || calls24[0].localEngine != localmodels.EngineOMLX || calls24[0].taskID != "prefix-warmup:linger-meta" {
		t.Fatalf("unexpected 24GB warmup call: %+v", calls24[0])
	}

	// 64 GiB unified memory with 128K window warms both linger-meta and linger-alter-ego with compact prefix.
	calls64 := runWithMemory(t, 64<<30, 128*1024)
	if len(calls64) != 2 {
		t.Fatalf("64GB warmup calls = %d, want 2 (meta + alter-ego)", len(calls64))
	}
	if calls64[0].file != "linger-meta.md" || !strings.HasPrefix(calls64[0].content, "META-COMPACT") || calls64[0].localEngine != localmodels.EngineOMLX || calls64[0].taskID != "prefix-warmup:linger-meta" {
		t.Fatalf("unexpected 64GB meta call: %+v", calls64[0])
	}
	if calls64[1].file != "linger-alter-ego.md" || !strings.HasPrefix(calls64[1].content, "ALTER-COMPACT") || calls64[1].localEngine != localmodels.EngineOMLX || calls64[1].taskID != "prefix-warmup:linger-alter-ego" {
		t.Fatalf("unexpected 64GB alter-ego call: %+v", calls64[1])
	}
}

func TestResolveLocalModelsIdleUnloadTTL(t *testing.T) {
	if got := resolveLocalModelsIdleUnloadTTL(nil, 24<<30, "darwin"); got != 10*time.Minute {
		t.Fatalf("24GB darwin default TTL = %v, want 10m", got)
	}
	if got := resolveLocalModelsIdleUnloadTTL(nil, 64<<30, "darwin"); got != 0 {
		t.Fatalf("64GB darwin default TTL = %v, want 0", got)
	}
	if got := resolveLocalModelsIdleUnloadTTL(nil, 24<<30, "linux"); got != 0 {
		t.Fatalf("linux default TTL = %v, want 0", got)
	}
	if got := resolveLocalModelsIdleUnloadTTL(map[string]string{"LINGER_LOCALMODELS_IDLE_UNLOAD_TTL": "off"}, 24<<30, "darwin"); got != 0 {
		t.Fatalf("explicit off TTL = %v, want 0", got)
	}
	if got := resolveLocalModelsIdleUnloadTTL(map[string]string{"LINGER_LOCALMODELS_IDLE_UNLOAD_TTL": "5m"}, 64<<30, "linux"); got != 5*time.Minute {
		t.Fatalf("explicit 5m TTL = %v, want 5m", got)
	}
	if got := resolveLocalModelsIdleUnloadTTL(map[string]string{"LINGER_LOCALMODELS_IDLE_UNLOAD_TTL": "300"}, 64<<30, "linux"); got != 5*time.Minute {
		t.Fatalf("explicit 300s TTL = %v, want 5m", got)
	}
}
