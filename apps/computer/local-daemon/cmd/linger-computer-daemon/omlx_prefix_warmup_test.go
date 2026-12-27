package main

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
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
		prompt        string
		localEngine   string
		taskID        string
	}
	runWithModel := func(t *testing.T, modelID, piModel string, poolBytes uint64, contextTokens uint64) []call {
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
				prompt := ""
				if len(opts) > 0 {
					cw = opts[0].ContextWindow
					prompt = opts[0].Prompt
				}
				calls = append(calls, call{
					file:          filepath.Base(instructionsFile),
					content:       string(raw),
					contextWindow: cw,
					prompt:        prompt,
					localEngine:   profile.LocalEngine,
					taskID:        profile.TaskID,
				})
				return nil
			},
		}
		done, err := runner.Warmup(t.Context(), localmodels.PrefixWarmupTarget{
			ModelID:        modelID,
			PiModel:        piModel,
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

	// Non-GDN model on 24 GiB unified memory warms ONLY linger-meta once with minimal prefix
	// and never emits PolyStrata's StaticPrefixEndMarker.
	calls24 := runWithModel(t, "gemma-4-26b", "localmodels-lib-omlx-gemma/Gemma-4-26B-4bit", 24<<30, 64*1024)
	if len(calls24) != 1 {
		t.Fatalf("24GB non-GDN warmup calls = %d, want 1 (linger-meta only)", len(calls24))
	}
	if strings.Contains(calls24[0].content, lingercontext.StaticPrefixEndMarker) {
		t.Fatalf("oMLX warmup instructions leaked StaticPrefixEndMarker: %q", calls24[0].content)
	}
	if calls24[0].file != "linger-meta.md" || !strings.HasPrefix(calls24[0].content, "META-MINIMAL") || calls24[0].contextWindow != 64*1024 || calls24[0].prompt != "" || calls24[0].localEngine != localmodels.EngineOMLX || calls24[0].taskID != "prefix-warmup:linger-meta" {
		t.Fatalf("unexpected 24GB non-GDN warmup call: %+v", calls24[0])
	}

	// Non-GDN model on 64 GiB unified memory warms both linger-meta and linger-alter-ego once with compact prefix.
	calls64 := runWithModel(t, "gemma-4-26b", "localmodels-lib-omlx-gemma/Gemma-4-26B-4bit", 64<<30, 128*1024)
	if len(calls64) != 2 {
		t.Fatalf("64GB non-GDN warmup calls = %d, want 2 (meta + alter-ego)", len(calls64))
	}
	if strings.Contains(calls64[0].content, lingercontext.StaticPrefixEndMarker) || strings.Contains(calls64[1].content, lingercontext.StaticPrefixEndMarker) {
		t.Fatalf("64GB oMLX warmup instructions leaked StaticPrefixEndMarker")
	}
	if calls64[0].file != "linger-meta.md" || !strings.HasPrefix(calls64[0].content, "META-COMPACT") || calls64[0].localEngine != localmodels.EngineOMLX || calls64[0].taskID != "prefix-warmup:linger-meta" {
		t.Fatalf("unexpected 64GB meta call: %+v", calls64[0])
	}
	if calls64[1].file != "linger-alter-ego.md" || !strings.HasPrefix(calls64[1].content, "ALTER-COMPACT") || calls64[1].localEngine != localmodels.EngineOMLX || calls64[1].taskID != "prefix-warmup:linger-alter-ego" {
		t.Fatalf("unexpected 64GB alter-ego call: %+v", calls64[1])
	}

	// CD-10: Hybrid GDN model (Qwen3.5) sends two forked requests ("a" and "b")
	// sharing the identical static system prefix so oMLX snapshots at len(system).
	gdn24 := runWithModel(t, "qwen3.5-9b", "localmodels-lib-omlx-qwen/Qwen3.5-9B-oQ4e", 24<<30, 32*1024)
	if len(gdn24) != 2 {
		t.Fatalf("24GB Qwen3.5 GDN warmup calls = %d, want 2 forked turns for linger-meta", len(gdn24))
	}
	if gdn24[0].prompt != "a" || gdn24[1].prompt != "b" {
		t.Fatalf("GDN forked prompts = (%q, %q), want (a, b)", gdn24[0].prompt, gdn24[1].prompt)
	}
	if gdn24[0].content != gdn24[1].content || !strings.HasPrefix(gdn24[0].content, "META-MINIMAL") || strings.Contains(gdn24[0].content, lingercontext.StaticPrefixEndMarker) {
		t.Fatalf("GDN forked turns must share identical marker-free META-MINIMAL prefix: %q", gdn24[0].content)
	}
	if gdn24[0].taskID != "prefix-warmup:linger-meta:a" || gdn24[1].taskID != "prefix-warmup:linger-meta:b" {
		t.Fatalf("unexpected GDN task IDs: %q, %q", gdn24[0].taskID, gdn24[1].taskID)
	}

	gdn64 := runWithModel(t, "qwen3.5-9b", "localmodels-lib-omlx-qwen/Qwen3.5-9B-oQ4e", 64<<30, 128*1024)
	if len(gdn64) != 4 {
		t.Fatalf("64GB Qwen3.5 GDN warmup calls = %d, want 4 (2 forked meta + 2 forked alter-ego)", len(gdn64))
	}
	if gdn64[2].file != "linger-alter-ego.md" || gdn64[2].prompt != "a" || gdn64[3].file != "linger-alter-ego.md" || gdn64[3].prompt != "b" {
		t.Fatalf("unexpected 64GB GDN alter-ego calls: %+v", gdn64[2:])
	}
}

func TestOMLXPrefixWarmupParitySkillsLocalMinimalAndDefaultEffort(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/conn/static-prefixes/v1" {
			http.NotFound(w, r)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"version":                          1,
			"marker":                           lingercontext.StaticPrefixEndMarker,
			"minimal_max_context_tokens":       32 * 1024,
			"local_minimal_max_context_tokens": 64 * 1024,
			"compact_max_context_tokens":       128 * 1024,
			"prefixes": map[string]any{
				"meta":      map[string]any{"full": "META-FULL", "compact": "META-COMPACT", "minimal": "META-MINIMAL"},
				"alter_ego": map[string]any{"full": "ALTER-FULL", "compact": "ALTER-COMPACT", "minimal": "ALTER-MINIMAL"},
			},
		})
	}))
	defer server.Close()

	contextViewsDir := t.TempDir()
	writeSkill := func(viewName, skillName, desc string) {
		t.Helper()
		dir := filepath.Join(contextViewsDir, viewName, "workspace", ".agents", "skills", skillName)
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatal(err)
		}
		content := "---\nname: " + skillName + "\ndescription: " + desc + "\n---\nBody\n"
		if err := os.WriteFile(filepath.Join(dir, "SKILL.md"), []byte(content), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	wantSkills := []native.PiSkillEntry{
		{Name: "alpha", Hint: "Alpha workflow"},
		{Name: "beta", Hint: "Beta workflow"},
	}
	for _, view := range []string{"view-a", "view-b"} {
		for _, s := range wantSkills {
			writeSkill(view, s.Name, s.Hint+".")
		}
	}
	writeSkill("view-b", "extra-only", "Extra skill.")

	const piModel = "localmodels-lib-omlx-qwen/Qwen3.5-9B-oQ4e"
	cache := native.NewPinnedMinimalSkillsCache()
	staleGen := cache.Reserve(piModel)
	cache.Commit(piModel, staleGen, []native.PiSkillEntry{{Name: "stale", Hint: "Stale"}})

	var seenContents []string
	var seenOpts []native.PiOMLXWarmupOptions
	var failRun bool
	runner := &omlxPrefixWarmupRunner{
		ContentURL: func() string { return server.URL + "/conn" },
		PiInstallation: func() (lingercontext.ProviderInstallation, bool) {
			return lingercontext.ProviderInstallation{ExecutablePath: "/usr/local/bin/pi"}, true
		},
		ManagedMCPExtension:  "/opt/tools/pi-mcp.mjs",
		ToolGuide:            "ToolGuide",
		TeamHubCLI:           true,
		ContextViewsDir:      contextViewsDir,
		PinnedSkills:         cache,
		HTTPClient:           server.Client(),
		HostTotalMemoryBytes: 24 << 30,
		RunWarmup: func(_ context.Context, _ native.Profile, _ string, instructionsFile, model string, _ json.RawMessage, opts ...native.PiOMLXWarmupOptions) error {
			if got := cache.Get(model); got != nil {
				t.Fatalf("PinnedSkills should be cleared while oMLX warmup runs, got %#v", got)
			}
			raw, err := os.ReadFile(instructionsFile)
			if err != nil {
				return err
			}
			seenContents = append(seenContents, string(raw))
			if len(opts) > 0 {
				seenOpts = append(seenOpts, opts[0])
			}
			if failRun {
				return errors.New("omlx prefill failed")
			}
			return nil
		},
	}

	target := localmodels.PrefixWarmupTarget{
		ModelID:        "qwen3.5-9b",
		PiModel:        piModel,
		Engine:         localmodels.EngineOMLX,
		WarmupMode:     localmodels.PrefixWarmupModeOMLXPrefill,
		Pool:           "unified",
		PoolTotalBytes: 24 << 30,
		ContextTokens:  48 * 1024, // > 32K minimal_max, <= 64K local_minimal_max
		Efforts:        []string{"none", "low", "high"},
		DefaultEffort:  "low",
	}
	done, err := runner.Warmup(t.Context(), target)
	if err != nil || !done {
		t.Fatalf("Warmup = (%t, %v), want (true, nil)", done, err)
	}
	if len(seenContents) != 2 || len(seenOpts) != 2 {
		t.Fatalf("expected 2 forked GDN calls, got contents=%d opts=%d", len(seenContents), len(seenOpts))
	}

	baseGuides := lingercontext.PiDaemonStaticGuides(nil, "ToolGuide", "", true, true, true, false)
	wantGuides := append(append([]string(nil), baseGuides...), native.FormatPiMinimalSkillIndex(wantSkills))
	wantPrompt := lingercontext.AssembleOMLXWarmupSystemPrompt("META-MINIMAL", wantGuides)
	for i, content := range seenContents {
		if strings.Contains(content, lingercontext.StaticPrefixEndMarker) {
			t.Fatalf("call[%d] leaked StaticPrefixEndMarker", i)
		}
		if content != wantPrompt {
			t.Fatalf("call[%d] prompt mismatch:\ngot =%q\nwant=%q", i, content, wantPrompt)
		}
	}
	if seenOpts[0].ContextWindow != 48*1024 || seenOpts[0].Effort != "low" || seenOpts[0].Prompt != "a" || seenOpts[0].DisableMicroPrefix {
		t.Fatalf("unexpected opts[0]: %+v", seenOpts[0])
	}
	if seenOpts[1].ContextWindow != 48*1024 || seenOpts[1].Effort != "low" || seenOpts[1].Prompt != "b" || seenOpts[1].DisableMicroPrefix {
		t.Fatalf("unexpected opts[1]: %+v", seenOpts[1])
	}
	if got := cache.Get(piModel); !reflect.DeepEqual(got, wantSkills) {
		t.Fatalf("committed PinnedSkills = %#v, want %#v", got, wantSkills)
	}

	// Failed warmup clears PinnedSkills and does not commit.
	seenContents = nil
	seenOpts = nil
	failRun = true
	if done, err := runner.Warmup(t.Context(), target); err == nil || done {
		t.Fatalf("failing Warmup = (%t, %v), want (false, err)", done, err)
	}
	if got := cache.Get(piModel); got != nil {
		t.Fatalf("PinnedSkills after failure = %#v, want nil", got)
	}

	// DisableMicroPrefix skips <skills> pinning on 48K (>16K legacy threshold) and forwards flag.
	seenContents = nil
	seenOpts = nil
	failRun = false
	runner.DisableMicroPrefix = true
	if done, err := runner.Warmup(t.Context(), target); err != nil || !done {
		t.Fatalf("DisableMicroPrefix Warmup = (%t, %v), want (true, nil)", done, err)
	}
	if strings.Contains(seenContents[0], "<skills>") {
		t.Fatalf("DisableMicroPrefix=true on 48K unexpectedly embedded <skills>: %q", seenContents[0])
	}
	if !seenOpts[0].DisableMicroPrefix {
		t.Fatalf("DisableMicroPrefix was not forwarded in PiOMLXWarmupOptions: %+v", seenOpts[0])
	}
	if got := cache.Get(piModel); got != nil {
		t.Fatalf("PinnedSkills with DisableMicroPrefix on 48K = %#v, want nil", got)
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

func TestOMLXPrefixWarmupRunnerWindowsGitBashParity(t *testing.T) {
	var seenQueries []string
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/conn/static-prefixes/v1" {
			http.NotFound(w, r)
			return
		}
		seenQueries = append(seenQueries, r.URL.RawQuery)
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"version":                    1,
			"marker":                     lingercontext.StaticPrefixEndMarker,
			"compact_max_context_tokens": 128 * 1024,
			"prefixes": map[string]any{
				"meta":      map[string]any{"full": "META-FULL", "compact": "META-COMPACT"},
				"alter_ego": map[string]any{"full": "ALTER-FULL", "compact": "ALTER-COMPACT"},
			},
		})
	}))
	defer server.Close()

	const bashPath = `C:\Linger\resources\runtime\git-bash\bin\bash.exe`
	type capturedCall struct {
		bashPath string
		content  string
	}
	var report *bool
	var calls []capturedCall

	runner := &omlxPrefixWarmupRunner{
		ContentURL: func() string { return server.URL + "/conn" },
		PiInstallation: func() (lingercontext.ProviderInstallation, bool) {
			return lingercontext.ProviderInstallation{ExecutablePath: "/usr/local/bin/pi"}, true
		},
		ManagedMCPExtension:  "/opt/tools/pi-mcp.mjs",
		ToolGuide:            "ToolGuide",
		HostEnvironmentGuide: lingercontext.WindowsHostEnvironmentGuide,
		TeamHubCLI:           true,
		WindowsGitBashPath:   bashPath,
		WindowsGitBashReport: func() *bool { return report },
		HTTPClient:           server.Client(),
		HostTotalMemoryBytes: 24 << 30,
		goos:                 "windows",
		RunWarmup: func(_ context.Context, profile native.Profile, _ string, instructionsFile, _ string, _ json.RawMessage, _ ...native.PiOMLXWarmupOptions) error {
			raw, err := os.ReadFile(instructionsFile)
			if err != nil {
				return err
			}
			calls = append(calls, capturedCall{
				bashPath: profile.WindowsGitBashPath,
				content:  string(raw),
			})
			return nil
		},
	}

	target := localmodels.PrefixWarmupTarget{
		ModelID:        "gemma-4-26b",
		PiModel:        "localmodels-lib-omlx-gemma/Gemma-4-26B-4bit",
		Engine:         localmodels.EngineOMLX,
		WarmupMode:     localmodels.PrefixWarmupModeOMLXPrefill,
		Pool:           "unified",
		PoolTotalBytes: 24 << 30,
		ContextTokens:  128 * 1024,
	}

	// 1. Unnegotiated report (nil): omits query param, disables Git Bash path and uses PowerShell-only guides.
	if done, err := runner.Warmup(t.Context(), target); err != nil || !done {
		t.Fatalf("unnegotiated Warmup = (%t, %v), want (true, nil)", done, err)
	}
	// 2. Negotiated false: passes windows_git_bash=0, clears profile path and uses PowerShell-only guides.
	disabled := false
	report = &disabled
	if done, err := runner.Warmup(t.Context(), target); err != nil || !done {
		t.Fatalf("windows_git_bash=0 Warmup = (%t, %v), want (true, nil)", done, err)
	}
	// 3. Negotiated true: passes windows_git_bash=1, forwards profile path and emits dual-shell + bash host guides.
	enabled := true
	report = &enabled
	if done, err := runner.Warmup(t.Context(), target); err != nil || !done {
		t.Fatalf("windows_git_bash=1 Warmup = (%t, %v), want (true, nil)", done, err)
	}
	// 4. Nil WindowsGitBashReport callback with non-empty path falls back to windows_git_bash=1.
	runner.WindowsGitBashReport = nil
	if done, err := runner.Warmup(t.Context(), target); err != nil || !done {
		t.Fatalf("direct-path Warmup = (%t, %v), want (true, nil)", done, err)
	}

	wantQueries := []string{"", "windows_git_bash=0", "windows_git_bash=1", "windows_git_bash=1"}
	if !reflect.DeepEqual(seenQueries, wantQueries) {
		t.Fatalf("static-prefixes/v1 queries = %q, want %q", seenQueries, wantQueries)
	}
	if len(calls) != 4 {
		t.Fatalf("calls = %d, want 4", len(calls))
	}

	wantPSPrompt := lingercontext.AssembleOMLXWarmupSystemPrompt(
		"META-COMPACT",
		lingercontext.PiDaemonStaticGuidesForGOOS("windows", nil, "ToolGuide", lingercontext.WindowsHostEnvironmentGuide, true, true, true, false),
	)
	wantDualPrompt := lingercontext.AssembleOMLXWarmupSystemPrompt(
		"META-COMPACT",
		lingercontext.PiDaemonStaticGuidesForGOOS("windows", nil, "ToolGuide", lingercontext.WindowsHostEnvironmentGuide, true, true, true, true),
	)

	for _, idx := range []int{0, 1} {
		if calls[idx].bashPath != "" {
			t.Fatalf("calls[%d].bashPath = %q, want empty", idx, calls[idx].bashPath)
		}
		if calls[idx].content != wantPSPrompt {
			t.Fatalf("calls[%d] PowerShell prompt mismatch:\ngot =%q\nwant=%q", idx, calls[idx].content, wantPSPrompt)
		}
		if strings.Contains(calls[idx].content, "Shell on Windows: you have two shell tools") {
			t.Fatalf("calls[%d] unexpectedly emitted dual-shell guide when windows_git_bash disabled", idx)
		}
	}
	for _, idx := range []int{2, 3} {
		if calls[idx].bashPath != bashPath {
			t.Fatalf("calls[%d].bashPath = %q, want %q", idx, calls[idx].bashPath, bashPath)
		}
		if calls[idx].content != wantDualPrompt {
			t.Fatalf("calls[%d] dual-shell prompt mismatch:\ngot =%q\nwant=%q", idx, calls[idx].content, wantDualPrompt)
		}
		if !strings.Contains(calls[idx].content, "Shell on Windows: you have two shell tools") {
			t.Fatalf("calls[%d] missing Windows dual-shell guide: %q", idx, calls[idx].content)
		}
		if !strings.Contains(calls[idx].content, "Your shell runs Bash on Windows") {
			t.Fatalf("calls[%d] missing Windows Git Bash host environment guide: %q", idx, calls[idx].content)
		}
	}

	// Production path (goos == "") still propagates negotiated query param and WindowsGitBashPath.
	seenQueries = nil
	calls = nil
	runner.goos = ""
	runner.WindowsGitBashReport = func() *bool { return report }
	report = &enabled
	if done, err := runner.Warmup(t.Context(), target); err != nil || !done {
		t.Fatalf("host-GOOS Warmup = (%t, %v), want (true, nil)", done, err)
	}
	if len(seenQueries) != 1 || seenQueries[0] != "windows_git_bash=1" || len(calls) != 1 || calls[0].bashPath != bashPath {
		t.Fatalf("host-GOOS parity mismatch: queries=%q calls=%+v", seenQueries, calls)
	}
}
