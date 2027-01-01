package multimodal

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels"
)

func TestMFluxSecurityVersionParsingEdgeCases(t *testing.T) {
	t.Parallel()

	cases := []struct {
		raw       string
		wantOK    bool
		minTarget string
		wantGE    bool
	}{
		// mflux v0.25.0 boundaries
		{raw: "0.25.0", wantOK: true, minTarget: MinMFluxV025Version, wantGE: true},
		{raw: "v0.25.0", wantOK: true, minTarget: MinMFluxV025Version, wantGE: true},
		{raw: "v.0.25.0", wantOK: true, minTarget: MinMFluxV025Version, wantGE: true},
		{raw: "V.0.25.1", wantOK: true, minTarget: MinMFluxV025Version, wantGE: true},
		{raw: "0.25.0.post1", wantOK: true, minTarget: MinMFluxV025Version, wantGE: true},
		{raw: "0.25.0.dev1", wantOK: true, minTarget: MinMFluxV025Version, wantGE: false},
		{raw: "0.25.0dev1", wantOK: true, minTarget: MinMFluxV025Version, wantGE: false},
		{raw: "0.25.0rc1", wantOK: true, minTarget: MinMFluxV025Version, wantGE: false},
		{raw: "0.24.9", wantOK: true, minTarget: MinMFluxV025Version, wantGE: false},
		{raw: "0.23.2", wantOK: true, minTarget: MinMFluxV025Version, wantGE: false},

		// Pillow >= 13.0.0 boundaries (GHSA-5x8w-8jj5-q52h)
		{raw: "13.0.0", wantOK: true, minTarget: MinMFluxPillowVersion, wantGE: true},
		{raw: "13.0.0.post1", wantOK: true, minTarget: MinMFluxPillowVersion, wantGE: true},
		{raw: "13.1.0", wantOK: true, minTarget: MinMFluxPillowVersion, wantGE: true},
		{raw: "13.0.0rc1", wantOK: true, minTarget: MinMFluxPillowVersion, wantGE: false},
		{raw: "13.0.0-rc.1", wantOK: true, minTarget: MinMFluxPillowVersion, wantGE: false},
		{raw: "13.0.0a1", wantOK: true, minTarget: MinMFluxPillowVersion, wantGE: false},
		{raw: "13.0.0b2", wantOK: true, minTarget: MinMFluxPillowVersion, wantGE: false},
		{raw: "12.9.9", wantOK: true, minTarget: MinMFluxPillowVersion, wantGE: false},
		{raw: "12.1.0", wantOK: true, minTarget: MinMFluxPillowVersion, wantGE: false},

		// Python >= 3.11 boundaries
		{raw: "3.11", wantOK: true, minTarget: MinMFluxPythonVersion, wantGE: true},
		{raw: "3.11.0", wantOK: true, minTarget: MinMFluxPythonVersion, wantGE: true},
		{raw: "3.12.4", wantOK: true, minTarget: MinMFluxPythonVersion, wantGE: true},
		{raw: "3.11.0rc1", wantOK: true, minTarget: MinMFluxPythonVersion, wantGE: false},
		{raw: "3.10.15", wantOK: true, minTarget: MinMFluxPythonVersion, wantGE: false},
		{raw: "3.10.14", wantOK: true, minTarget: MinMFluxPythonVersion, wantGE: false},

		// Malformed / adversarial strings
		{raw: "", wantOK: false},
		{raw: "unknown", wantOK: false},
		{raw: "v..0.25.0", wantOK: false},
		{raw: "0.25.0;rm -rf /", wantOK: false},
		{raw: "13.0.0\x00", wantOK: false},
		{raw: "-1.0.0", wantOK: false},
		{raw: "999999999999999999999.0.0", wantOK: false},
		{raw: "13.0.0..1", wantOK: false},
		{raw: "13.0.0+bad;meta", wantOK: false},
		{raw: "13.0.0 foo", wantOK: false},
		{raw: "13.0.0\n", wantOK: false},
	}

	for _, tc := range cases {
		t.Run(tc.raw, func(t *testing.T) {
			v, ok := ParseMFluxVersion(tc.raw)
			if ok != tc.wantOK {
				t.Fatalf("ParseMFluxVersion(%q) ok=%v (val=%+v), want %v", tc.raw, ok, v, tc.wantOK)
			}
			if !tc.wantOK {
				return
			}
			ge, parsed := VersionAtLeast(tc.raw, tc.minTarget)
			if !parsed || ge != tc.wantGE {
				t.Fatalf("VersionAtLeast(%q, %q) = (%v, %v), want (%v, true)", tc.raw, tc.minTarget, ge, parsed, tc.wantGE)
			}
		})
	}

	// Verify strict release-stage ordering: dev < a < b < pre < rc < final < post.
	ordered := []string{"13.0.0.dev1", "13.0.0a1", "13.0.0b1", "13.0.0pre1", "13.0.0rc1", "13.0.0", "13.0.0.post1"}
	for i := 0; i < len(ordered)-1; i++ {
		a, okA := ParseMFluxVersion(ordered[i])
		b, okB := ParseMFluxVersion(ordered[i+1])
		if !okA || !okB {
			t.Fatalf("failed to parse ordered pair %q, %q", ordered[i], ordered[i+1])
		}
		if a.Compare(b) >= 0 || b.Compare(a) <= 0 {
			t.Fatalf("expected %q < %q, got cmp(a,b)=%d cmp(b,a)=%d", ordered[i], ordered[i+1], a.Compare(b), b.Compare(a))
		}
	}
}

func TestMFluxPillowAndPythonSecurityFloorFailClosed(t *testing.T) {
	t.Parallel()
	exe, err := os.Executable()
	if err != nil {
		t.Fatalf("os.Executable: %v", err)
	}

	blockedCases := []struct {
		name           string
		probe          MFluxRuntimeProbe
		requireStrict  bool
		wantSentinel   error
		wantCode       string
		wantAdvisoryID string
		wantPillowVuln bool
	}{
		{
			name: "pillow_12_1_0_vulnerable",
			probe: MFluxRuntimeProbe{
				MFluxVersion:  "0.25.0",
				PythonVersion: "3.12.8",
				PillowVersion: "12.1.0",
				Source:        "injected",
			},
			wantSentinel:   ErrMFluxPillowVulnerable,
			wantCode:       CodeMFluxPillowVulnerable,
			wantAdvisoryID: MFluxPillowAdvisoryID,
			wantPillowVuln: true,
		},
		{
			name: "pillow_12_9_9_vulnerable",
			probe: MFluxRuntimeProbe{
				MFluxVersion:  "0.25.0",
				PythonVersion: "3.11.0",
				PillowVersion: "12.9.9",
				Source:        "injected",
			},
			wantSentinel:   ErrMFluxPillowVulnerable,
			wantCode:       CodeMFluxPillowVulnerable,
			wantAdvisoryID: MFluxPillowAdvisoryID,
			wantPillowVuln: true,
		},
		{
			name: "pillow_13_0_0rc1_prerelease_blocked",
			probe: MFluxRuntimeProbe{
				MFluxVersion:  "0.25.0",
				PythonVersion: "3.12.0",
				PillowVersion: "13.0.0rc1",
				Source:        "injected",
			},
			wantSentinel:   ErrMFluxPillowVulnerable,
			wantCode:       CodeMFluxPillowVulnerable,
			wantAdvisoryID: MFluxPillowAdvisoryID,
			wantPillowVuln: true,
		},
		{
			name: "python_3_10_14_too_old",
			probe: MFluxRuntimeProbe{
				MFluxVersion:  "0.25.0",
				PythonVersion: "3.10.14",
				PillowVersion: "13.0.0",
				Source:        "injected",
			},
			wantSentinel:   ErrMFluxPythonTooOld,
			wantCode:       CodeMFluxPythonTooOld,
			wantAdvisoryID: MFluxPythonFloorAdvisoryID,
			wantPillowVuln: false,
		},
		{
			name: "strict_mode_blocks_unverified_runtime",
			probe: MFluxRuntimeProbe{
				Source: "unknown",
			},
			requireStrict:  true,
			wantSentinel:   ErrMFluxSecurityFloorBlocked,
			wantCode:       CodeMFluxSecurityFloorBlocked,
			wantAdvisoryID: MFluxRuntimeUnverifiedAdvisoryID,
			wantPillowVuln: false,
		},
		{
			name: "corrupt_pillow_version_fails_closed",
			probe: MFluxRuntimeProbe{
				MFluxVersion:  "0.25.0",
				PythonVersion: "3.12.0",
				PillowVersion: "not-a-semver",
				Source:        "injected",
			},
			wantSentinel:   ErrMFluxPillowVulnerable,
			wantCode:       CodeMFluxPillowVulnerable,
			wantAdvisoryID: MFluxPillowAdvisoryID,
			wantPillowVuln: true,
		},
	}

	for _, tc := range blockedCases {
		t.Run(tc.name, func(t *testing.T) {
			llm := &fakeLLMController{
				models: []LoadedModelInfo{
					{ID: "gpt-oss-20b-MXFP4-Q8", Engine: localmodels.EngineOMLX, MemoryBytes: giBFloat(13.7), State: "loaded"},
				},
			}
			arb := NewMemoryArbiter(ArbiterConfig{
				HostTotalMemoryBytes: 24 * giB,
				PinnedBytes:          DefaultPinnedReserveBytes,
				LLM:                  llm,
			})
			adapter, err := NewMFluxAdapter(MFluxConfig{
				BinaryPath:                   exe,
				Arbiter:                      arb,
				RequireVerifiedSecurityFloor: tc.requireStrict,
				Env:                          withFakeGoRaceSlice([]string{"LINGER_TEST_MFLUX_HELPER=1"}),
				RuntimeProbe: func(context.Context, string) (MFluxRuntimeProbe, error) {
					return tc.probe, nil
				},
				RequestTimeout: 5 * time.Second,
			})
			if err != nil {
				t.Fatalf("NewMFluxAdapter: %v", err)
			}
			defer func() { _ = adapter.Close(context.Background()) }()

			st := adapter.Status()
			if st.SecurityFloorOK == nil || *st.SecurityFloorOK {
				t.Fatalf("expected security_floor_ok=false in Status(), got %+v", st)
			}
			gotPillowVuln := st.PillowVulnerable != nil && *st.PillowVulnerable
			if gotPillowVuln != tc.wantPillowVuln {
				t.Fatalf("status.PillowVulnerable = %v, want %v", gotPillowVuln, tc.wantPillowVuln)
			}
			foundAdv := false
			for _, adv := range st.SecurityAdvisories {
				if adv.ID == tc.wantAdvisoryID {
					foundAdv = true
				}
			}
			if !foundAdv {
				t.Fatalf("expected advisory %q in %+v", tc.wantAdvisoryID, st.SecurityAdvisories)
			}

			_, genErr := adapter.Generate(t.Context(), ImageGenerateRequest{
				Model:  PresetFlux2Klein4BID,
				Prompt: "must block before unloading LLM",
			})
			if !errors.Is(genErr, ErrMFluxSecurityFloorBlocked) || !errors.Is(genErr, tc.wantSentinel) {
				t.Fatalf("Generate() err = %v, want ErrMFluxSecurityFloorBlocked & %v", genErr, tc.wantSentinel)
			}
			var floorErr *MFluxSecurityFloorError
			if !errors.As(genErr, &floorErr) || floorErr.Code != tc.wantCode || floorErr.AdvisoryID != tc.wantAdvisoryID {
				t.Fatalf("unexpected MFluxSecurityFloorError: %+v", floorErr)
			}
			if len(llm.unloadedIDs()) != 0 {
				t.Fatalf("security-floor block must NEVER evict loaded LLM, got unloaded=%v", llm.unloadedIDs())
			}
		})
	}
}

func TestMFluxSecurityManifestProbeAndSymlinkRejection(t *testing.T) {
	t.Parallel()

	// 1. Valid managed venv manifest at <root>/multimodal/mflux/.installed.json is read via *os.Root.
	root := t.TempDir()
	engineRoot := filepath.Join(root, "multimodal", "mflux")
	binDir := filepath.Join(engineRoot, "venv", "bin")
	if err := os.MkdirAll(binDir, 0o700); err != nil {
		t.Fatalf("mkdir binDir: %v", err)
	}
	binPath := filepath.Join(binDir, MFluxFlux2CLI)
	if err := os.WriteFile(binPath, []byte("#!/bin/sh\nexit 0\n"), 0o700); err != nil {
		t.Fatalf("write fake binary: %v", err)
	}
	manifestBytes, _ := json.Marshal(map[string]any{
		"engine_id":      "mflux",
		"version":        "0.25.0",
		"python_version": "3.12.7",
		"pillow_version": "13.0.1",
	})
	manifestPath := filepath.Join(engineRoot, ".installed.json")
	if err := os.WriteFile(manifestPath, manifestBytes, 0o600); err != nil {
		t.Fatalf("write manifest: %v", err)
	}

	probe := defaultProbeMFluxRuntime(t.Context(), binPath, nil)
	if probe.Source != "manifest" || probe.MFluxVersion != "0.25.0" || probe.PythonVersion != "3.12.7" || probe.PillowVersion != "13.0.1" {
		t.Fatalf("unexpected manifest probe: %+v", probe)
	}
	floor := EvaluateMFluxSecurityFloor(probe, true)
	if !floor.OK || !floor.MFluxV025Supported || floor.PillowVulnerable {
		t.Fatalf("expected healthy verified floor from manifest, got %+v", floor)
	}

	// 2. Symlinked .installed.json must be rejected cleanly (fail safe, zero traversal).
	if runtime.GOOS != "windows" {
		outside := filepath.Join(t.TempDir(), "outside.json")
		if err := os.WriteFile(outside, manifestBytes, 0o600); err != nil {
			t.Fatalf("write outside manifest: %v", err)
		}
		_ = os.Remove(manifestPath)
		if err := os.Symlink(outside, manifestPath); err != nil {
			t.Fatalf("symlink manifest: %v", err)
		}
		if _, ok := readManagedMFluxManifestProbe(binPath); ok {
			t.Fatal("readManagedMFluxManifestProbe accepted symlinked .installed.json")
		}
	}

	// 3. Real Go binary (os.Executable) returns unknown without spawning itself.
	exe, err := os.Executable()
	if err != nil {
		t.Fatalf("os.Executable: %v", err)
	}
	binProbe := defaultProbeMFluxRuntime(t.Context(), exe, nil)
	if binProbe.Source != "unknown" {
		t.Fatalf("expected unknown probe for compiled Go test binary, got %+v", binProbe)
	}

	// 4. Status JSON roundtrip exposes all Track B -> Track A additive fields cleanly.
	adapter, err := NewMFluxAdapter(MFluxConfig{
		BinaryPath:           binPath,
		HostTotalMemoryBytes: 24 * giB,
		RuntimeProbe: func(context.Context, string) (MFluxRuntimeProbe, error) {
			return MFluxRuntimeProbe{
				MFluxVersion:  "0.25.0",
				PythonVersion: "3.12.7",
				PillowVersion: "13.0.1",
				Source:        "injected",
			}, nil
		},
	})
	if err != nil {
		t.Fatalf("NewMFluxAdapter: %v", err)
	}
	raw, err := json.Marshal(adapter.Status())
	if err != nil {
		t.Fatalf("marshal MFluxStatus: %v", err)
	}
	var doc map[string]any
	if err := json.Unmarshal(raw, &doc); err != nil {
		t.Fatalf("unmarshal MFluxStatus: %v", err)
	}
	for _, key := range []string{
		"mflux_version",
		"python_version",
		"pillow_version",
		"security_floor_ok",
		"prequantized_supported",
		"recommended_quant_tier",
		"small_text_encoder_default",
		"supported_frontier_models",
		"capabilities",
	} {
		if _, exists := doc[key]; !exists {
			t.Fatalf("missing additive contract key %q in MFluxStatus JSON: %s", key, string(raw))
		}
	}
	if !strings.Contains(string(raw), PresetQwenImage21ID) || !strings.Contains(string(raw), PresetIris3BID) {
		t.Fatalf("expected frontier presets %q and %q in status JSON: %s", PresetQwenImage21ID, PresetIris3BID, string(raw))
	}

	// 5. Real #! Python script shebang probe + cache reuse + mtime invalidation.
	if runtime.GOOS != "windows" {
		shebangDir := t.TempDir()
		counterFile := filepath.Join(shebangDir, "probe_calls.txt")
		fakePy := filepath.Join(shebangDir, "python3")
		fakePyScript := "#!/bin/sh\n" +
			"printf 'x' >> " + counterFile + "\n" +
			"printf '{\"python\":\"3.12.9\",\"mflux\":\"0.25.0\",\"pillow\":\"13.1.0\"}\\n'\n"
		if err := os.WriteFile(fakePy, []byte(fakePyScript), 0o700); err != nil {
			t.Fatalf("write fake python3: %v", err)
		}
		mfluxScript := filepath.Join(shebangDir, MFluxFlux2CLI)
		if err := os.WriteFile(mfluxScript, []byte("#!"+fakePy+"\n# stub\n"), 0o700); err != nil {
			t.Fatalf("write mflux script: %v", err)
		}

		now := time.Date(2027, 1, 1, 12, 0, 0, 0, time.UTC)
		shebangAdapter, err := NewMFluxAdapter(MFluxConfig{
			BinaryPath: mfluxScript,
			Now:        func() time.Time { return now },
		})
		if err != nil {
			t.Fatalf("NewMFluxAdapter shebang: %v", err)
		}
		p1, err := shebangAdapter.probeRuntimeForBinary(t.Context(), mfluxScript)
		if err != nil || p1.Source != "venv_python" || p1.MFluxVersion != "0.25.0" || p1.PythonVersion != "3.12.9" || p1.PillowVersion != "13.1.0" {
			t.Fatalf("first shebang probe = (%+v, %v)", p1, err)
		}
		// Second probe within TTL hits cache without re-executing fakePy.
		p2, err := shebangAdapter.probeRuntimeForBinary(t.Context(), mfluxScript)
		if err != nil || p2 != p1 {
			t.Fatalf("cached shebang probe = (%+v, %v), want %+v", p2, err, p1)
		}
		callsRaw, _ := os.ReadFile(counterFile)
		if len(callsRaw) != 1 {
			t.Fatalf("expected 1 probe invocation due to cache hit, got %d", len(callsRaw))
		}
		// Advancing clock past TTL re-probes cleanly.
		now = now.Add(defaultMFluxProbeCacheTTL + time.Second)
		if _, err := shebangAdapter.probeRuntimeForBinary(t.Context(), mfluxScript); err != nil {
			t.Fatalf("post-TTL shebang probe: %v", err)
		}
		callsRaw, _ = os.ReadFile(counterFile)
		if len(callsRaw) != 2 {
			t.Fatalf("expected 2 probe invocations after TTL expiry, got %d", len(callsRaw))
		}
	}
}
